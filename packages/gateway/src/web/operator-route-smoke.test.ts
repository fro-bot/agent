/**
 * Tests for the operator-route-smoke diagnostic.
 *
 * Covers:
 *   - Happy path: all deps present → runOperatorRouteSmoke returns 0, all expected routes present.
 *   - Regression guard (non-vacuous): listBindings absent → GET /operator/repos absent → returns non-zero.
 *   - Regression guard: run-stream deps absent → GET /operator/runs/:runId/stream absent → returns non-zero.
 *   - GET /operator/runs needs both registries (waiting overlay): mounts and returns 200 with both, absent without either.
 *   - buildOperatorServerInputs parity: the helper produces deps that, fed to buildOperatorApp,
 *     mount the same full route set as production.
 *
 * BDD comments: #given / #when / #then.
 */

import {Buffer} from 'node:buffer'
import {Effect} from 'effect'
import {describe, expect, it, vi} from 'vitest'

import {buildOperatorServerInputs} from '../program.js'
import {loadAllowlistFromText} from './auth/allowlist.js'
import {SESSION_COOKIE_NAME} from './auth/session.js'
import {buildTestSessionStoreHarness, createTestSessionStore, mintTestSession} from './auth/test-session-store.js'
import {makeTrustedProxyIngressPolicy} from './ingress/policy.js'
import {parseTrustedProxyAddress} from './ingress/trusted-proxy-address.js'
import {EXPECTED_OPERATOR_ROUTES, runOperatorRouteSmoke} from './operator-route-smoke.js'
import {buildOperatorApp} from './server.js'

// ---------------------------------------------------------------------------
// Helpers — minimal stubs for buildOperatorServerInputs
// ---------------------------------------------------------------------------

function makeStubLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
}

function makeStubDenylistCache() {
  return {
    isPolicyAvailable: () => true,
    getDenylistState: async () => undefined,
    isRepoDenied: () => false,
  }
}

function makeStubBindingsStore() {
  return {
    createBinding: async () => ({success: false as const, error: new Error('stub')}),
    getBindingByRepo: async () => ({success: true as const, data: null}),
    getBindingByChannelId: async () => ({success: true as const, data: null}),
    listBindings: async () => ({success: true as const, data: []}),
  }
}

function makeStubRunObservationManager() {
  return {
    observe: async () => undefined,
    observeOutput: () => undefined,
    observeApproval: () => undefined,
    observeQuestion: () => undefined,
    subscribe: () => () => undefined,
    abortSubscription: () => undefined,
    shutdown: () => undefined,
  }
}

function makeStubRunIndex() {
  return {
    register: () => undefined,
    lookup: async () => undefined,
    listRunsForRepo: async () => [] as const,
  }
}

function makeStubApprovalRegistry() {
  return {
    handleDecision: async () => 'not-found' as const,
    describePendingForRun: () => [],
    hasPendingForScope: () => false,
  }
}

function makeStubQuestionRegistry() {
  return {
    decide: async () => ({kind: 'not-found' as const}),
    describePendingForRun: () => [],
    isClaimed: () => false,
    hasPendingForScope: () => false,
  }
}

function makeStubLaunchWorkDeps() {
  // Registration only checks `deps.launchWorkDeps !== undefined`; the actual
  // shape is not inspected at construction time.
  return {} as NonNullable<Parameters<typeof buildOperatorApp>[0]['launchWorkDeps']>
}

function makeStubDispatchWorkflow() {
  return async (owner: string, repo: string, _task: string) => ({outcome: 'accepted' as const, owner, repo})
}

function makeStubOperatorWebConfig() {
  const noopLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  return {
    bindHost: '127.0.0.1',
    bindPort: 18080,
    publicOrigin: 'https://operator.smoke.test',
    oauthClientId: 'stub-client-id',
    oauthClientSecret: 'stub-client-secret',
    oauthAllowedReturnPaths: ['/operator'] as readonly string[],
    oauthStateTtlMs: 10 * 60 * 1000,
    oauthMaxOutstandingAttemptsPerKey: 5,
    csrfSecret: Buffer.from('test-csrf-secret-32-bytes-long!!', 'utf8').toString('base64url'),
    allowlist: loadAllowlistFromText('42\n', noopLogger),
    // No port is ever bound and no real request is resolved in this
    // diagnostic parity test, so a single stub trusted-proxy peer is
    // sufficient to satisfy the (now required) ingressPolicy shape.
    ingressPolicy: makeTrustedProxyIngressPolicy([Effect.runSync(parseTrustedProxyAddress('10.0.0.1'))]),
  }
}

// ---------------------------------------------------------------------------
// buildOperatorServerInputs parity test
// ---------------------------------------------------------------------------

describe('buildOperatorServerInputs — parity with production wiring', () => {
  it('produces deps that, fed to buildOperatorApp, mount the full operator route set', () => {
    // #given — all program-scoped instances present (mirrors production)
    const logger = makeStubLogger()
    const denylistCache = makeStubDenylistCache()
    const bindingsStore = makeStubBindingsStore()
    const runObservationManager = makeStubRunObservationManager()
    const runIndex = makeStubRunIndex()
    const approvalRegistry = makeStubApprovalRegistry()
    const questionRegistry = makeStubQuestionRegistry()
    const operatorWebConfig = makeStubOperatorWebConfig()

    // #when — build inputs via the shared helper
    const {deps, config} = buildOperatorServerInputs({
      logger,
      isShuttingDown: () => false,
      denylistCache,
      bindingsStore,
      runObservationManager,
      runIndex,
      approvalRegistry,
      questionRegistry,
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      sessionStore: buildTestSessionStoreHarness().store,
      operatorWebConfig,
    })

    // #and — build the app (no port bind)
    const app = buildOperatorApp(deps, config)

    // #then — extract unique logical routes
    const seen = new Set<string>()
    const routes = app.routes
      .map((r: {method: string; path: string}) => ({method: r.method, path: r.path}))
      .filter((r: {method: string; path: string}) => {
        if (r.method === 'ALL' && r.path === '/*') return false
        const key = `${r.method}:${r.path}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })

    const routeSet = new Set(routes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`))

    // All expected operator routes must be present
    expect(routeSet).toContain('GET:/operator/health')
    expect(routeSet).toContain('GET:/operator/auth/github/start')
    expect(routeSet).toContain('GET:/operator/auth/github/callback')
    expect(routeSet).toContain('POST:/operator/auth/logout')
    expect(routeSet).toContain('GET:/operator/session/csrf')
    expect(routeSet).toContain('GET:/operator/session')
    expect(routeSet).toContain('GET:/operator/repos')
    expect(routeSet).toContain('GET:/operator/runs')
    expect(routeSet).toContain('POST:/operator/runs')
    expect(routeSet).toContain('GET:/operator/runs/:runId/stream')
    expect(routeSet).toContain('GET:/operator/runs/:runId/approvals')
    expect(routeSet).toContain('POST:/operator/runs/:runId/approvals/:requestId/decision')
  })

  it('mounts GET /operator/runs and returns 200 with production-shaped deps', async () => {
    // #given — the production deps path with both registries present and a live session
    const sessionStore = await createTestSessionStore()
    const {deps, config} = buildOperatorServerInputs({
      logger: makeStubLogger(),
      isShuttingDown: () => false,
      denylistCache: makeStubDenylistCache(),
      bindingsStore: makeStubBindingsStore(),
      runObservationManager: makeStubRunObservationManager(),
      runIndex: makeStubRunIndex(),
      approvalRegistry: makeStubApprovalRegistry(),
      questionRegistry: makeStubQuestionRegistry(),
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      sessionStore,
      operatorWebConfig: makeStubOperatorWebConfig(),
    })
    const app = buildOperatorApp(deps, config)
    const sessionId = await mintTestSession(sessionStore, {githubUserId: 42, login: 'octocat'})

    // #when — the allowlisted operator lists runs
    const res = await app.fetch(
      new Request('http://localhost/operator/runs', {
        headers: {cookie: `${SESSION_COOKIE_NAME}=${sessionId}`, origin: 'https://operator.smoke.test'},
      }),
    )

    // #then — the route is mounted and answers
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({runs: []})
  })

  it('answers both listings 503 while the redaction policy is unavailable', async () => {
    // #given — the production deps path over a denylist cache whose policy is unavailable
    const sessionStore = await createTestSessionStore()
    const {deps, config} = buildOperatorServerInputs({
      logger: makeStubLogger(),
      isShuttingDown: () => false,
      denylistCache: {...makeStubDenylistCache(), isPolicyAvailable: () => false},
      bindingsStore: makeStubBindingsStore(),
      runObservationManager: makeStubRunObservationManager(),
      runIndex: makeStubRunIndex(),
      approvalRegistry: makeStubApprovalRegistry(),
      questionRegistry: makeStubQuestionRegistry(),
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      sessionStore,
      operatorWebConfig: makeStubOperatorWebConfig(),
    })
    const app = buildOperatorApp(deps, config)
    const sessionId = await mintTestSession(sessionStore, {githubUserId: 42, login: 'octocat'})
    const authed = {cookie: `${SESSION_COOKIE_NAME}=${sessionId}`, origin: 'https://operator.smoke.test'}

    // #when
    const repos = await app.fetch(new Request('http://localhost/operator/repos', {headers: authed}))
    const runs = await app.fetch(new Request('http://localhost/operator/runs', {headers: authed}))

    // #then — server.ts wires the cache's policy state into both routes' gate
    expect(repos.status).toBe(503)
    expect(await repos.json()).toEqual({error: 'redaction-policy-unavailable'})
    expect(runs.status).toBe(503)
    expect(await runs.json()).toEqual({error: 'redaction-policy-unavailable'})
  })

  it.each(['approvalRegistry', 'questionRegistry'] as const)(
    'omitting %s causes GET /operator/runs to be absent (the waiting overlay needs both registries)',
    registry => {
      // #given — production deps path with one registry omitted
      const {deps, config} = buildOperatorServerInputs({
        logger: makeStubLogger(),
        isShuttingDown: () => false,
        denylistCache: makeStubDenylistCache(),
        bindingsStore: makeStubBindingsStore(),
        runObservationManager: makeStubRunObservationManager(),
        runIndex: makeStubRunIndex(),
        approvalRegistry: registry === 'approvalRegistry' ? undefined : makeStubApprovalRegistry(),
        questionRegistry: registry === 'questionRegistry' ? undefined : makeStubQuestionRegistry(),
        launchWorkDeps: makeStubLaunchWorkDeps(),
        webThreads: {
          openTurn: async () => ({kind: 'unavailable' as const}),
          list: async () => ({kind: 'unavailable' as const}),
          read: async () => ({kind: 'unavailable' as const}),
        },
        dispatchWorkflow: makeStubDispatchWorkflow(),
        sessionStore: buildTestSessionStoreHarness().store,
        operatorWebConfig: makeStubOperatorWebConfig(),
      })

      // #when
      const app = buildOperatorApp(deps, config)

      // #then
      const routePaths = app.routes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`)
      expect(routePaths).not.toContain('GET:/operator/runs')
      expect(routePaths).toContain('POST:/operator/runs')
    },
  )

  it('threads operatorPush deps through to mount the push routes', () => {
    // #given — operatorPush deps present (mirrors a passed self-test)
    const logger = makeStubLogger()
    const denylistCache = makeStubDenylistCache()
    const bindingsStore = makeStubBindingsStore()
    const runObservationManager = makeStubRunObservationManager()
    const runIndex = makeStubRunIndex()
    const approvalRegistry = makeStubApprovalRegistry()
    const operatorWebConfig = makeStubOperatorWebConfig()

    // #when — build inputs via the shared helper with operatorPush present
    const {deps, config} = buildOperatorServerInputs({
      logger,
      isShuttingDown: () => false,
      denylistCache,
      bindingsStore,
      runObservationManager,
      runIndex,
      approvalRegistry,
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      operatorPush: {
        store: {
          subscribe: async () => ({
            success: true as const,
            data: {
              endpointHash: 'h',
              operatorId: 'op',
              active: true,
              keyVersion: '1',
              ownershipGeneration: 1,
              createdAt: 0,
              updatedAt: 0,
            },
          }),
          unsubscribe: async () => ({success: true as const, data: undefined}),
          listMetadataForOperator: async () => ({success: true as const, data: []}),
        },
        vapidPublicKeyInfo: {
          publicKey: 'BOb1EqJOpvFSxr2XOPIr82Ktdxl6AibGOAiPmrkjbsv0mpr9In09mLbskqVAgLPIDjb0UIb7mZpU0SJKWWsVazc',
          keyVersion: '1',
        },
      },
      sessionStore: buildTestSessionStoreHarness().store,
      operatorWebConfig,
    })

    // #then — the deps are threaded through unchanged
    expect(deps.operatorPushStore).toBeDefined()
    expect(deps.operatorPushVapidKeyInfo).toEqual({
      publicKey: 'BOb1EqJOpvFSxr2XOPIr82Ktdxl6AibGOAiPmrkjbsv0mpr9In09mLbskqVAgLPIDjb0UIb7mZpU0SJKWWsVazc',
      keyVersion: '1',
    })

    // #and — the push routes are mounted
    const app = buildOperatorApp(deps, config)
    const routePaths = app.routes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`)
    expect(routePaths).toContain('GET:/operator/push/vapid-key')
    expect(routePaths).toContain('POST:/operator/push/subscriptions')
    expect(routePaths).toContain('POST:/operator/push/subscriptions/unsubscribe')
    expect(routePaths).toContain('GET:/operator/push/subscriptions')
  })

  it('omitting operatorPush causes the push routes to be absent', () => {
    // #given — operatorPush omitted (simulates disabled/self-test-failed)
    const logger = makeStubLogger()
    const denylistCache = makeStubDenylistCache()
    const bindingsStore = makeStubBindingsStore()
    const runObservationManager = makeStubRunObservationManager()
    const runIndex = makeStubRunIndex()
    const approvalRegistry = makeStubApprovalRegistry()
    const operatorWebConfig = makeStubOperatorWebConfig()

    // #when
    const {deps, config} = buildOperatorServerInputs({
      logger,
      isShuttingDown: () => false,
      denylistCache,
      bindingsStore,
      runObservationManager,
      runIndex,
      approvalRegistry,
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      sessionStore: buildTestSessionStoreHarness().store,
      operatorWebConfig,
    })

    // #then — the push routes are NOT mounted
    const app = buildOperatorApp(deps, config)
    const routePaths = app.routes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`)
    expect(routePaths).not.toContain('GET:/operator/push/vapid-key')
    expect(routePaths).not.toContain('POST:/operator/push/subscriptions')
  })

  it('omitting listBindings from bindingsStore causes GET /operator/repos to be absent', () => {
    // #given — bindingsStore WITHOUT listBindings (a route gated on a missing dep is unmounted)
    const logger = makeStubLogger()
    const denylistCache = makeStubDenylistCache()
    // Deliberately omit listBindings from the store to simulate a missing dep
    const bindingsStoreWithoutList = {
      createBinding: async () => ({success: false as const, error: new Error('stub')}),
      getBindingByRepo: async () => ({success: true as const, data: null}),
      getBindingByChannelId: async () => ({success: true as const, data: null}),
      // listBindings intentionally absent
    }
    const runObservationManager = makeStubRunObservationManager()
    const runIndex = makeStubRunIndex()
    const approvalRegistry = makeStubApprovalRegistry()
    const operatorWebConfig = makeStubOperatorWebConfig()

    // #when — build inputs with a store that has no listBindings
    const {deps, config} = buildOperatorServerInputs({
      logger,
      isShuttingDown: () => false,
      denylistCache,
      bindingsStore: bindingsStoreWithoutList,
      runObservationManager,
      runIndex,
      approvalRegistry,
      launchWorkDeps: makeStubLaunchWorkDeps(),
      webThreads: {
        openTurn: async () => ({kind: 'unavailable' as const}),
        list: async () => ({kind: 'unavailable' as const}),
        read: async () => ({kind: 'unavailable' as const}),
      },
      dispatchWorkflow: makeStubDispatchWorkflow(),
      sessionStore: buildTestSessionStoreHarness().store,
      operatorWebConfig,
    })

    const app = buildOperatorApp(deps, config)

    // #then — GET /operator/repos is NOT registered (the gate checks deps.listBindings !== undefined)
    const seen = new Set<string>()
    const routes = app.routes
      .map((r: {method: string; path: string}) => ({method: r.method, path: r.path}))
      .filter((r: {method: string; path: string}) => {
        if (r.method === 'ALL' && r.path === '/*') return false
        const key = `${r.method}:${r.path}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })

    const routePaths = routes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`)
    expect(routePaths).not.toContain('GET:/operator/repos')
  })
})

// ---------------------------------------------------------------------------
// runOperatorRouteSmoke — happy path
// ---------------------------------------------------------------------------

describe('runOperatorRouteSmoke — happy path', () => {
  it('returns 0 when all expected operator routes are registered', async () => {
    // #given — no special setup needed; the smoke builds its own stubs internally

    // #when
    const exitCode = await runOperatorRouteSmoke()

    // #then — all routes present, exit 0
    expect(exitCode).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// runOperatorRouteSmoke — regression guard (non-vacuous)
// ---------------------------------------------------------------------------

describe('runOperatorRouteSmoke — regression guard (non-vacuous)', () => {
  it('expected route list is non-empty (guards against vacuous pass)', () => {
    // #given / #then — the expected-routes list must never be empty
    // An empty list would pass vacuously (zero missing routes) and provide no assurance.
    expect(EXPECTED_OPERATOR_ROUTES.length).toBeGreaterThan(0)
  })

  it('returns non-zero when GET /operator/repos is absent (listBindings omitted from bindingsStore)', async () => {
    // #given — a route gated on a missing dep is unmounted; the smoke must catch it
    const bindingsStoreWithoutList = {
      createBinding: async () => ({success: false as const, error: new Error('stub')}),
      getBindingByRepo: async () => ({success: true as const, data: null}),
      getBindingByChannelId: async () => ({success: true as const, data: null}),
      // listBindings intentionally absent
    }

    // #when — run the smoke with a store that has no listBindings
    const exitCode = await runOperatorRouteSmoke({
      bindingsStoreOverride: bindingsStoreWithoutList,
    })

    // #then — non-zero exit (route absent)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when POST /operator/runs is absent (launchWorkDeps omitted)', async () => {
    // #given — launchWorkDeps flows through buildOperatorServerInputs; omitting it
    // causes the helper to pass undefined to deps.launchWorkDeps, and server.ts
    // gates POST /operator/runs on that dep being present.
    // #when
    const exitCode = await runOperatorRouteSmoke({
      launchWorkDepsOverride: undefined,
    })

    // #then — non-zero exit (POST /operator/runs absent)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when run-stream route is absent (runObservationManager omitted)', async () => {
    // #given — runObservationManager flows through buildOperatorServerInputs; omitting it
    // causes the helper to pass undefined to deps.runObservationManager, and server.ts
    // gates GET /operator/runs/:runId/stream on that dep being present.
    // #when
    const exitCode = await runOperatorRouteSmoke({
      runObservationManagerOverride: undefined,
    })

    // #then — non-zero exit (GET /operator/runs/:runId/stream absent)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when approval routes are absent (approvalRegistryOverride: undefined)', async () => {
    // #given — approvalRegistry flows through buildOperatorServerInputs; passing
    // approvalRegistryOverride: undefined causes the helper to pass undefined to
    // deps.approvalRegistry, and server.ts gates the approval routes on that dep being present.
    // #when — route through runOperatorRouteSmoke with approvalRegistryOverride explicitly undefined
    const exitCode = await runOperatorRouteSmoke({
      approvalRegistryOverride: undefined,
    })

    // #then — non-zero exit (approval routes absent)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when question routes are absent (questionRegistryOverride: undefined)', async () => {
    // #given — questionRegistry flows through buildOperatorServerInputs; passing
    // questionRegistryOverride: undefined causes the helper to pass undefined to
    // deps.questionRegistry, and server.ts gates the question routes on that dep being present.
    // #when
    const exitCode = await runOperatorRouteSmoke({
      questionRegistryOverride: undefined,
    })

    // #then — non-zero exit (question routes absent from the inventory)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when GET /operator/runs is absent (runIndexOverride: undefined)', async () => {
    // #given — runIndex flows through buildOperatorServerInputs; passing
    // runIndexOverride: undefined causes the helper to pass undefined to
    // deps.runIndex, and server.ts gates GET /operator/runs on that dep being present.
    // #when
    const exitCode = await runOperatorRouteSmoke({
      runIndexOverride: undefined,
    })

    // #then — non-zero exit (GET /operator/runs absent)
    expect(exitCode).not.toBe(0)
  })

  it('returns non-zero when push routes are absent (operatorPushOverride: undefined)', async () => {
    // #given — operatorPush flows through buildOperatorServerInputs; passing
    // operatorPushOverride: undefined causes the helper to pass undefined to
    // deps.operatorPushStore/deps.operatorPushVapidKeyInfo, and server.ts gates
    // the /operator/push/* routes on both being present. Simulates a self-test
    // failure or push disabled.
    // #when
    const exitCode = await runOperatorRouteSmoke({
      operatorPushOverride: undefined,
    })

    // #then — non-zero exit (push routes absent)
    expect(exitCode).not.toBe(0)
  })
})
