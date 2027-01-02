/**
 * Offline operator-route registration diagnostic.
 *
 * Builds the operator Hono app via buildOperatorApp(deps, config) using the
 * same deps-construction path as production (buildOperatorServerInputs), then
 * asserts the expected route inventory is present in app.routes.
 *
 * This diagnostic catches the class of bug where a route is silently unmounted
 * because a required dep was not wired: a missing dep causes the route to be
 * absent from app.routes, which fails the assertion and returns a non-zero exit
 * code naming the absent route.
 *
 * No port is bound, no network is required, no real S3/Discord/GitHub credentials
 * are needed. The route mount gates only check dep presence/shape, not liveness.
 *
 * SECURITY: This module must NEVER be imported from any request handler, Discord
 * command, or HTTP route. It is an offline diagnostic only. Importing it from a
 * request path would violate the offline-only contract (it constructs stubs that
 * are not safe for production use).
 *
 * Exit codes:
 *   0 — all expected operator routes are registered
 *   1 — one or more expected routes are absent (names the missing routes)
 */

import type {ObjectStoreAdapter} from '@fro-bot/runtime'

import {Buffer} from 'node:buffer'
import {err, ok} from '@fro-bot/runtime'
import {Effect} from 'effect'
import {buildOperatorServerInputs} from '../program.js'
import {loadAllowlistFromText} from './auth/allowlist.js'
import {createSessionPersistence, deriveSessionRecordKey} from './auth/session-persistence.js'
import {createDurableSessionStore, DURABLE_SESSION_TTL_MS} from './auth/session.js'
import {makeTrustedProxyIngressPolicy} from './ingress/policy.js'
import {parseTrustedProxyAddress} from './ingress/trusted-proxy-address.js'
import {buildOperatorApp} from './server.js'

// ---------------------------------------------------------------------------
// Expected route inventory
//
// These are the exact method+path strings Hono records for the full operator
// route set when all deps are present. Verified against server.ts route
// registrations and the v1.5.0 drift-guard test in server.test.ts.
// ---------------------------------------------------------------------------

export const EXPECTED_OPERATOR_ROUTES: readonly {readonly method: string; readonly path: string}[] = [
  {method: 'GET', path: '/operator/health'},
  {method: 'GET', path: '/operator/auth/github/start'},
  {method: 'GET', path: '/operator/auth/github/callback'},
  {method: 'POST', path: '/operator/auth/logout'},
  {method: 'GET', path: '/operator/session/csrf'},
  {method: 'GET', path: '/operator/session'},
  {method: 'GET', path: '/operator/repos'},
  {method: 'GET', path: '/operator/repos/:owner/:repo/threads'},
  {method: 'GET', path: '/operator/repos/:owner/:repo/threads/:threadId/messages'},
  {method: 'GET', path: '/operator/runs'},
  {method: 'POST', path: '/operator/runs'},
  {method: 'POST', path: '/operator/dispatch'},
  {method: 'GET', path: '/operator/runs/:runId/stream'},
  {method: 'POST', path: '/operator/runs/:runId/approvals/:requestId/decision'},
  {method: 'GET', path: '/operator/runs/:runId/approvals'},
  {method: 'POST', path: '/operator/runs/:runId/questions/:requestId/decision'},
  {method: 'GET', path: '/operator/runs/:runId/questions'},
  {method: 'POST', path: '/operator/runs/:runId/cancel'},
  {method: 'GET', path: '/operator/push/vapid-key'},
  {method: 'POST', path: '/operator/push/subscriptions'},
  {method: 'POST', path: '/operator/push/subscriptions/unsubscribe'},
  {method: 'GET', path: '/operator/push/subscriptions'},
]

// ---------------------------------------------------------------------------
// Stub factories — realistic-but-offline instances for the diagnostic
// ---------------------------------------------------------------------------

function makeNoopLogger() {
  return {
    debug: (_ctx: Record<string, unknown>, _msg: string) => undefined,
    info: (_ctx: Record<string, unknown>, _msg: string) => undefined,
    warn: (_ctx: Record<string, unknown>, _msg: string) => undefined,
    error: (_ctx: Record<string, unknown>, _msg: string) => undefined,
  }
}

/** An adapter that holds nothing: lists are empty, reads miss, writes fail. The smoke never loads the store. */
function makeEmptyObjectStoreAdapter(): ObjectStoreAdapter {
  const unsupported = async () => err(new Error('smoke stub: no object store'))
  return {
    upload: unsupported,
    download: unsupported,
    list: async () => ok([]),
    getObject: unsupported,
    conditionalPut: unsupported,
    conditionalDelete: unsupported,
  }
}

/**
 * The real durable session store over an empty stub adapter. It is never loaded: the route inventory only
 * checks that the dependency is present, and no request is served.
 */
function makeStubSessionStore(
  logger: ReturnType<typeof makeNoopLogger>,
  csrfSecret: string,
  allowlist: ReturnType<typeof loadAllowlistFromText>,
) {
  const clock = () => Date.now()
  return createDurableSessionStore({
    persistence: createSessionPersistence({
      adapter: makeEmptyObjectStoreAdapter(),
      logger,
      clock,
      macKey: deriveSessionRecordKey(Buffer.from(csrfSecret, 'base64url')),
      absoluteTtlMs: DURABLE_SESSION_TTL_MS,
    }),
    clock,
    logger,
    auditLogger: logger,
    allowlist,
  })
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

function makeStubCancelRunDeps() {
  // Registration only checks `deps.cancelRunDeps !== undefined`; the actual
  // shape is not inspected at construction time.
  return {} as NonNullable<Parameters<typeof buildOperatorApp>[0]['cancelRunDeps']>
}

function makeStubDispatchWorkflow() {
  return async (owner: string, repo: string, _task: string) => ({outcome: 'accepted' as const, owner, repo})
}

function makeStubLaunchWorkDeps() {
  // Registration only checks `deps.launchWorkDeps !== undefined`; the actual
  // shape is not inspected at construction time.
  return {} as NonNullable<Parameters<typeof buildOperatorApp>[0]['launchWorkDeps']>
}

function makeStubWebThreads(): NonNullable<Parameters<typeof buildOperatorServerInputs>[0]['webThreads']> {
  // Registration only checks that the dep is present; no route is called here.
  return {
    openTurn: async () => ({kind: 'unavailable' as const}),
    list: async () => ({kind: 'unavailable' as const}),
    read: async () => ({kind: 'unavailable' as const}),
  }
}

function makeStubOperatorPush(): NonNullable<Parameters<typeof buildOperatorServerInputs>[0]['operatorPush']> {
  return {
    store: {
      subscribe: async () =>
        ok({
          endpointHash: 'stub-hash',
          operatorId: 'stub-operator',
          active: true,
          keyVersion: '1',
          ownershipGeneration: 1,
          createdAt: 0,
          updatedAt: 0,
        }),
      unsubscribe: async () => ok(undefined),
      listMetadataForOperator: async () => ok([]),
    },
    vapidPublicKeyInfo: {
      publicKey: 'BOb1EqJOpvFSxr2XOPIr82Ktdxl6AibGOAiPmrkjbsv0mpr9In09mLbskqVAgLPIDjb0UIb7mZpU0SJKWWsVazc',
      keyVersion: '1',
    },
  }
}

// ---------------------------------------------------------------------------
// Options — allow test overrides for regression-guard tests
// ---------------------------------------------------------------------------

export interface OperatorRouteSmokeOptions {
  /**
   * Override the bindingsStore passed to buildOperatorServerInputs.
   * Used in regression-guard tests to simulate a store without listBindings.
   */
  readonly bindingsStoreOverride?: Parameters<typeof buildOperatorServerInputs>[0]['bindingsStore']
  /**
   * Override the runObservationManager passed to buildOperatorServerInputs.
   * Pass undefined to simulate a missing run-observation manager (run-stream absent).
   * Because runObservationManager is optional in BuildOperatorServerInputs, passing
   * undefined here flows through the helper and causes the run-stream route to be absent.
   */
  readonly runObservationManagerOverride?:
    Parameters<typeof buildOperatorServerInputs>[0]['runObservationManager'] | undefined
  /**
   * Override the launchWorkDeps passed to buildOperatorServerInputs.
   * Used in regression-guard tests to simulate a missing launch dep (POST /operator/runs absent).
   * When omitted, the default stub is used.
   */
  readonly launchWorkDepsOverride?: Parameters<typeof buildOperatorServerInputs>[0]['launchWorkDeps'] | undefined
  /**
   * Override the approvalRegistry passed to buildOperatorServerInputs.
   * Pass undefined to simulate a missing approval registry (approval routes absent).
   * Because approvalRegistry is optional in BuildOperatorServerInputs, passing
   * undefined here flows through the helper and causes the approval routes to be absent.
   */
  readonly approvalRegistryOverride?: Parameters<typeof buildOperatorServerInputs>[0]['approvalRegistry']
  /**
   * Override the questionRegistry passed to buildOperatorServerInputs.
   * Pass undefined to simulate a missing question registry (question routes absent).
   * Because questionRegistry is optional in BuildOperatorServerInputs, passing
   * undefined here flows through the helper and causes the question routes to be absent.
   */
  readonly questionRegistryOverride?: Parameters<typeof buildOperatorServerInputs>[0]['questionRegistry']
  /**
   * Override the runIndex passed to buildOperatorServerInputs.
   * Pass undefined to simulate a missing run index (GET /operator/runs absent).
   * Because runIndex is optional in BuildOperatorServerInputs, passing undefined here
   * flows through the helper and causes the runs listing route to be absent.
   */
  readonly runIndexOverride?: Parameters<typeof buildOperatorServerInputs>[0]['runIndex'] | undefined
  /**
   * Override the cancelRunDeps passed to buildOperatorServerInputs.
   * Pass undefined to simulate a missing cancel-run dep (cancel route absent).
   * Because cancelRunDeps is optional in BuildOperatorServerInputs, passing
   * undefined here flows through the helper and causes the cancel route to be absent.
   */
  readonly cancelRunDepsOverride?: Parameters<typeof buildOperatorServerInputs>[0]['cancelRunDeps'] | undefined
  /**
   * Override the operatorPush deps passed to buildOperatorServerInputs.
   * Pass undefined to simulate push disabled or a self-test failure (push
   * routes absent). When omitted, the default stub is used (push routes present).
   */
  readonly operatorPushOverride?: Parameters<typeof buildOperatorServerInputs>[0]['operatorPush'] | undefined
  /**
   * Whether to suppress log output. Defaults to false (logs to stdout).
   */
  readonly silent?: boolean
}

// ---------------------------------------------------------------------------
// Diagnostic runner
// ---------------------------------------------------------------------------

/**
 * Run the operator-route registration diagnostic.
 *
 * Builds the operator Hono app via the production deps-construction path
 * (buildOperatorServerInputs → buildOperatorApp), reads app.routes, and
 * asserts the expected operator route set is present.
 *
 * Returns an exit code:
 *   0 — all expected routes registered
 *   1 — one or more routes absent (logs which ones)
 *
 * Never calls process.exit — the caller decides.
 */
export async function runOperatorRouteSmoke(options?: OperatorRouteSmokeOptions): Promise<number> {
  const silent = options?.silent === true
  const log = (msg: string) => {
    if (silent === false) {
      // eslint-disable-next-line no-console
      console.log(msg)
    }
  }

  // Build a stub allowlist that authorizes a single numeric user ID.
  // The allowlist is required for the browser guard (and thus all privileged routes).
  const noopLogger = makeNoopLogger()
  const allowlist = loadAllowlistFromText('42\n', noopLogger)

  // Build a stub operator web config — values only need to pass the URL/host
  // validation in buildOperatorApp (publicOrigin must be https://).
  // No port is ever bound and no real request is ever resolved by this
  // diagnostic, so a single stub trusted-proxy peer is sufficient to satisfy
  // the (now required) ingressPolicy shape.
  const stubTrustedProxyPeer = Effect.runSync(parseTrustedProxyAddress('10.0.0.1'))
  const operatorWebConfig = {
    bindHost: '127.0.0.1',
    bindPort: 18080,
    publicOrigin: 'https://operator.smoke.test',
    oauthClientId: 'stub-client-id',
    oauthClientSecret: 'stub-client-secret',
    oauthAllowedReturnPaths: ['/operator'] as readonly string[],
    oauthStateTtlMs: 10 * 60 * 1000,
    oauthMaxOutstandingAttemptsPerKey: 5,
    csrfSecret: Buffer.from('operator-smoke-csrf-secret-32b!!', 'utf8').toString('base64url'),
    allowlist,
    ingressPolicy: makeTrustedProxyIngressPolicy([stubTrustedProxyPeer]),
  }

  // Resolve the bindingsStore — use the override if provided, else the default stub.
  const bindingsStore = options?.bindingsStoreOverride ?? makeStubBindingsStore()

  // Resolve the runObservationManager — use the override if provided.
  // When the override is explicitly undefined, the run-stream route will not register
  // because buildOperatorServerInputs passes it through to deps.runObservationManager,
  // and server.ts gates GET /operator/runs/:runId/stream on that dep being present.
  const hasRunObservationManagerOverride = options !== undefined && 'runObservationManagerOverride' in options
  const runObservationManager = hasRunObservationManagerOverride
    ? options.runObservationManagerOverride
    : makeStubRunObservationManager()

  // Resolve launchWorkDeps — use the override if provided, else the default stub.
  // When the override is explicitly undefined, POST /operator/runs will not register
  // because buildOperatorServerInputs passes it through to deps.launchWorkDeps,
  // and server.ts gates POST /operator/runs on that dep being present.
  const hasLaunchWorkDepsOverride = options !== undefined && 'launchWorkDepsOverride' in options
  const launchWorkDeps = hasLaunchWorkDepsOverride ? options.launchWorkDepsOverride : makeStubLaunchWorkDeps()

  // Resolve approvalRegistry — use the override if provided, else the default stub.
  // When the override is explicitly undefined, the approval routes will not register
  // because buildOperatorServerInputs passes it through to deps.approvalRegistry,
  // and server.ts gates the approval routes on that dep being present.
  const hasApprovalRegistryOverride = options !== undefined && 'approvalRegistryOverride' in options
  const approvalRegistry = hasApprovalRegistryOverride ? options.approvalRegistryOverride : makeStubApprovalRegistry()

  // Resolve questionRegistry — use the override if provided, else the default stub.
  // When the override is explicitly undefined, the question routes will not register
  // because buildOperatorServerInputs passes it through to deps.questionRegistry,
  // and server.ts gates the question routes on that dep being present.
  const hasQuestionRegistryOverride = options !== undefined && 'questionRegistryOverride' in options
  const questionRegistry = hasQuestionRegistryOverride ? options.questionRegistryOverride : makeStubQuestionRegistry()

  // Resolve runIndex — use the override if provided, else the default stub.
  // When the override is explicitly undefined, GET /operator/runs will not register
  // because buildOperatorServerInputs passes it through to deps.runIndex,
  // and server.ts gates GET /operator/runs on that dep being present.
  const hasRunIndexOverride = options !== undefined && 'runIndexOverride' in options
  const runIndex = hasRunIndexOverride ? options.runIndexOverride : makeStubRunIndex()

  // Resolve cancelRunDeps — use the override if provided, else the default stub.
  // When the override is explicitly undefined, POST /operator/runs/:runId/cancel
  // will not register because buildOperatorServerInputs passes it through to
  // deps.cancelRunDeps, and server.ts gates the cancel route on that dep being present.
  const hasCancelRunDepsOverride = options !== undefined && 'cancelRunDepsOverride' in options
  const cancelRunDeps = hasCancelRunDepsOverride ? options.cancelRunDepsOverride : makeStubCancelRunDeps()

  // Resolve operatorPush — use the override if provided, else the default stub.
  // When the override is explicitly undefined, the push routes will not register
  // because buildOperatorServerInputs passes it through to
  // deps.operatorPushStore/deps.operatorPushVapidKeyInfo, and server.ts gates
  // the push routes on both being present.
  const hasOperatorPushOverride = options !== undefined && 'operatorPushOverride' in options
  const operatorPush = hasOperatorPushOverride ? options.operatorPushOverride : makeStubOperatorPush()

  // Build the operator server inputs via the shared production helper.
  // This is the seam that makes the diagnostic catch wiring gaps: if a dep is
  // dropped from buildOperatorServerInputs, both production and this diagnostic
  // lose it, so the route assertion below fails.
  //
  // getBindingByRepo and launchWorkDeps flow through the helper (not injected
  // after) — so if a future edit drops either from the helper output, the route
  // assertion below catches it and the diagnostic exits non-zero.
  const {deps, config} = buildOperatorServerInputs({
    logger: noopLogger,
    isShuttingDown: () => false,
    denylistCache: makeStubDenylistCache(),
    bindingsStore,
    runObservationManager,
    runIndex,
    // approvalRegistry flows through the helper so the route gate in server.ts
    // sees the same value as production. When undefined (regression test), the
    // helper passes undefined to deps.approvalRegistry and the approval routes are absent.
    approvalRegistry,
    // questionRegistry flows through the helper like approvalRegistry. When undefined (regression
    // test), the helper passes undefined to deps.questionRegistry and the question routes are absent.
    questionRegistry,
    // cancelRunDeps flows through the helper so the route gate in server.ts
    // sees the same value as production. When undefined (regression test), the
    // helper passes undefined to deps.cancelRunDeps and the cancel route is absent.
    cancelRunDeps,
    // launchWorkDeps flows through the helper so the route gate in server.ts
    // sees the same value as production. When undefined (regression test), the
    // helper passes undefined to deps.launchWorkDeps and POST /operator/runs is absent.
    launchWorkDeps,
    webThreads: makeStubWebThreads(),
    dispatchWorkflow: makeStubDispatchWorkflow(),
    // operatorPush flows through the helper so the route gate in server.ts sees
    // the same value as production. When undefined (regression test), the helper
    // passes undefined to deps.operatorPushStore/deps.operatorPushVapidKeyInfo
    // and the /operator/push/* routes are absent.
    operatorPush,
    sessionStore: makeStubSessionStore(noopLogger, operatorWebConfig.csrfSecret, allowlist),
    operatorWebConfig,
  })

  // Build the app without binding a port.
  const app = buildOperatorApp(deps, config)

  // Extract unique logical routes (exclude global middleware ALL /* entries).
  const seen = new Set<string>()
  const registeredRoutes = app.routes
    .map((r: {method: string; path: string}) => ({method: r.method, path: r.path}))
    .filter((r: {method: string; path: string}) => {
      if (r.method === 'ALL' && r.path === '/*') return false
      const key = `${r.method}:${r.path}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })

  const registeredSet = new Set(registeredRoutes.map((r: {method: string; path: string}) => `${r.method}:${r.path}`))

  // Guard against an accidentally-emptied expected-routes list — an empty list
  // would pass vacuously (zero missing routes) and provide no assurance.
  if (EXPECTED_OPERATOR_ROUTES.length === 0) {
    log('operator-route-smoke: FAIL — EXPECTED_OPERATOR_ROUTES is empty (no routes to assert)')
    return 1
  }

  // Assert the expected route inventory.
  const missingRoutes = EXPECTED_OPERATOR_ROUTES.filter(r => registeredSet.has(`${r.method}:${r.path}`) === false)

  if (missingRoutes.length > 0) {
    for (const r of missingRoutes) {
      log(`operator-route-smoke: MISSING route ${r.method} ${r.path}`)
    }
    log(`operator-route-smoke: FAIL — ${missingRoutes.length} route(s) absent from app.routes`)
    return 1
  }

  log(`operator-route-smoke: all ${EXPECTED_OPERATOR_ROUTES.length} operator routes registered`)
  return 0
}
