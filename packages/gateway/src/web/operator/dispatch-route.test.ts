/** Tests for the authenticated workflow-dispatch route: POST /operator/dispatch. */

import type {RepoBinding} from '../../bindings/types.js'
import type {DispatchOutcome, DispatchWorkflow} from '../../github/dispatch.js'
import type {RepoKey} from '../../redaction/denylist.js'
import type {AuditLogger} from '../audit.js'
import type {DispatchRouteDeps} from './dispatch-route.js'
import type {LaunchRouteBindingsLookup} from './launch-route.js'
import {Hono} from 'hono'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {setOperatorRouteGuard} from '../operator-route.js'
import {buildDispatchRoute} from './dispatch-route.js'
import {createIdempotencyGuard} from './idempotency.js'

function makeBinding(overrides?: Partial<RepoBinding>): RepoBinding {
  return {
    owner: 'acme',
    repo: 'widget',
    channelId: 'channel-1',
    channelName: 'widget-dev',
    workspacePath: '/workspace/acme/widget',
    createdAt: '2026-01-01T00:00:00Z',
    createdByDiscordId: 'discord-user-1',
    databaseId: 42,
    nodeId: 'R_node_42',
    ...overrides,
  }
}

function makeSessionStore(overrides?: Partial<DispatchRouteDeps['sessionStore']>): DispatchRouteDeps['sessionStore'] {
  return {
    get: vi.fn(() => ({githubUserId: 1001, login: 'alice', issuedAt: 0})),
    ...overrides,
  }
}

function makeBindingsLookup(binding: RepoBinding | null = makeBinding()): LaunchRouteBindingsLookup {
  return {
    getBindingByRepo: vi.fn(async () => ({success: true as const, data: binding})),
  }
}

function makeDenylistCache(denied = false): DispatchRouteDeps['denylistCache'] {
  return {
    getDenylistState: vi.fn(async () => undefined),
    isRepoDenied: vi.fn((_key: RepoKey) => denied),
  }
}

function makeAuditLogger(): AuditLogger {
  return {info: vi.fn(), warn: vi.fn()}
}

function makeDeps(overrides?: Partial<DispatchRouteDeps>): DispatchRouteDeps {
  return {
    sessionStore: makeSessionStore(),
    bindingsLookup: makeBindingsLookup(),
    denylistCache: makeDenylistCache(),
    dispatchWorkflow: vi.fn(async () => ({outcome: 'accepted' as const, owner: 'acme', repo: 'widget'})),
    idempotencyGuard: createIdempotencyGuard(),
    auditLogger: makeAuditLogger(),
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    now: () => 0,
    perMinRateLimiter: {allow: () => true},
    perHrRateLimiter: {allow: () => true},
    ...overrides,
  }
}

function buildApp(deps: DispatchRouteDeps): Hono {
  const app = new Hono()
  setOperatorRouteGuard(app, async () => ({ok: true as const, githubUserId: 1001, sessionId: 'session-1'}))
  buildDispatchRoute(app, deps)
  return app
}

function buildAppWithGuardResult(
  guardResult:
    | {readonly ok: true; readonly githubUserId: number; readonly sessionId: string}
    | {readonly ok: false; readonly response: Response},
  deps: DispatchRouteDeps,
): Hono {
  const app = new Hono()
  setOperatorRouteGuard(app, async () => guardResult)
  buildDispatchRoute(app, deps)
  return app
}

async function postDispatch(app: Hono, body?: unknown): Promise<Response> {
  return app.fetch(
    new Request('http://localhost/operator/dispatch', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  )
}

beforeEach(() => {
  vi.restoreAllMocks()
})

describe('POST /operator/dispatch — accepted outcome and audit', () => {
  it('returns the complete accepted outcome and emits a discriminant-only audit event', async () => {
    // #given
    const outcome: DispatchOutcome = {
      outcome: 'accepted',
      owner: 'acme',
      repo: 'widget',
      runId: 123,
      runUrl: 'https://github.com/acme/widget/actions/runs/123',
    }
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => outcome)
    const auditLogger = makeAuditLogger()
    const deps = makeDeps({dispatchWorkflow, auditLogger})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'secret task'})

    // #then
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({outcome})
    expect(dispatchWorkflow).toHaveBeenCalledWith('acme', 'widget', 'secret task')
    expect(auditLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'dispatch.completed',
        githubUserId: 1001,
        repoFullName: 'acme/widget',
        outcome: 'accepted',
        runId: 123,
      }),
      'audit: dispatch.completed',
    )
    const auditContext = vi.mocked(auditLogger.info).mock.calls[0]?.[0]
    if (auditContext === undefined) throw new Error('dispatch audit event was not emitted')
    expect(auditContext.correlationId).toMatch(/^[0-9a-f-]{36}$/)
    expect(auditContext.correlationId).not.toBe('session-1')
  })

  it('returns accepted without run details and omits runId from the audit event', async () => {
    // #given — GitHub accepted the dispatch but returned no workflow run details
    const outcome: DispatchOutcome = {outcome: 'accepted', owner: 'acme', repo: 'widget'}
    const auditLogger = makeAuditLogger()
    const deps = makeDeps({dispatchWorkflow: vi.fn(async () => outcome), auditLogger})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then — the no-run-details contract is a successful structured response
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({outcome})
    const auditContext = vi.mocked(auditLogger.info).mock.calls[0]?.[0]
    if (auditContext === undefined) throw new Error('dispatch audit event was not emitted')
    expect(auditContext).toMatchObject({kind: 'dispatch.completed', outcome: 'accepted'})
    expect(auditContext).not.toHaveProperty('runId')
  })
})

describe('POST /operator/dispatch — all structured outcomes', () => {
  const outcomes: readonly DispatchOutcome[] = [
    {outcome: 'accepted', owner: 'acme', repo: 'widget', runId: 1, runUrl: 'https://example.test/run/1'},
    {outcome: 'invalid-task'},
    {
      outcome: 'app-not-installed',
      owner: 'acme',
      repo: 'widget',
      installUrl: 'https://github.com/apps/fro-bot/install',
    },
    {outcome: 'missing-actions-permission', owner: 'acme', repo: 'widget', installUrl: 'https://example.test/install'},
    {
      outcome: 'missing-permissions',
      owner: 'acme',
      repo: 'widget',
      missingPermissions: ['actions:write'],
      installUrl: 'https://example.test/install',
    },
    {outcome: 'repo-not-found', owner: 'acme', repo: 'widget'},
    {outcome: 'workflow-not-found', owner: 'acme', repo: 'widget'},
    {outcome: 'dispatch-rejected', owner: 'acme', repo: 'widget'},
    {outcome: 'github-unavailable', owner: 'acme', repo: 'widget'},
  ]

  it.each(outcomes)('$outcome returns 200 with every outcome field preserved', async outcome => {
    // #given
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => outcome)
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then — one dispatch for the bound repo, whatever the outcome
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({outcome})
    expect(dispatchWorkflow).toHaveBeenCalledExactlyOnceWith('acme', 'widget', 'do work')
  })
})

describe('POST /operator/dispatch — gate ordering and errors', () => {
  it('returns the guard response before touching route dependencies', async () => {
    // #given
    const sessionStore = makeSessionStore()
    const bindingsLookup = makeBindingsLookup()
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const deps = makeDeps({sessionStore, bindingsLookup, dispatchWorkflow})
    const app = buildAppWithGuardResult(
      {ok: false, response: new Response(JSON.stringify({error: 'forbidden'}), {status: 403})},
      deps,
    )

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(403)
    expect(sessionStore.get).not.toHaveBeenCalled()
    expect(bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
    expect(dispatchWorkflow).not.toHaveBeenCalled()
  })

  it('returns coarse 404 when there is no authenticated operator context', async () => {
    // #given — route helper is intentionally mounted without a guard
    const deps = makeDeps()
    const app = new Hono()
    buildDispatchRoute(app, deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(404)
  })

  it('returns 404 for a denylisted binding, without dispatching or auditing', async () => {
    // #given
    const denylistCache = makeDenylistCache(true)
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const auditLogger = makeAuditLogger()
    const deps = makeDeps({denylistCache, dispatchWorkflow, auditLogger})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then — the denylist is consulted with the binding's keys; no dispatch, no audit event
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({error: 'not-found'})
    expect(denylistCache.isRepoDenied).toHaveBeenCalledExactlyOnceWith({databaseId: 42, nodeId: 'R_node_42'})
    expect(dispatchWorkflow).not.toHaveBeenCalled()
    expect(auditLogger.info).not.toHaveBeenCalled()
    expect(auditLogger.warn).not.toHaveBeenCalled()
  })

  it('uses the same bindings-only predicate for a write: a bound repo dispatches with one binding read', async () => {
    // #given
    const bindingsLookup = makeBindingsLookup()
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const deps = makeDeps({bindingsLookup, dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then — no write-level GitHub probe and no token accessor: one read, one dispatch
    expect(response.status).toBe(200)
    expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
    expect(dispatchWorkflow).toHaveBeenCalledOnce()
    expect(Object.keys(deps.sessionStore)).toEqual(['get'])
  })

  it('log context shares one denial label for unbound and denylisted repos and carries no owner/repo', async () => {
    // #given
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const unbound = makeDeps({logger, bindingsLookup: makeBindingsLookup(null)})
    const denied = makeDeps({logger, denylistCache: makeDenylistCache(true)})

    // #when
    await postDispatch(buildApp(unbound), {repo: 'acme/widget', task: 'do work'})
    await postDispatch(buildApp(denied), {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(logger.warn.mock.calls.map(call => call[0] as unknown)).toEqual([
      {githubUserId: 1001, gate: 'repo-denied'},
      {githubUserId: 1001, gate: 'repo-denied'},
    ])
  })

  it.each(['acme/..', 'acme/.', `acme/${'r'.repeat(101)}`, `${'o'.repeat(40)}/widget`, '-acme/widget'])(
    'returns 404 with zero binding reads for the malformed name %j',
    async repoName => {
      // #given
      const bindingsLookup = makeBindingsLookup()
      const dispatchWorkflow: DispatchWorkflow = vi.fn()
      const deps = makeDeps({bindingsLookup, dispatchWorkflow})
      const app = buildApp(deps)

      // #when
      const response = await postDispatch(app, {repo: repoName, task: 'do work'})

      // #then
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({error: 'not-found'})
      expect(bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
      expect(dispatchWorkflow).not.toHaveBeenCalled()
    },
  )

  it.each([
    'acme/a/b',
    'acme/widget/',
    'acme/widget#1',
    'acme/widget?x=1',
    String.raw`acme\widget`,
    'acme/a b',
    'acme/a\u0000b',
    'acme/a\u0007b',
    '/widget',
    'acme/',
    'noslash',
  ])('returns 400 with zero binding reads for the malformed shape %j', async repoField => {
    // #given (NUL and other control characters used to pass the parse and answer 404)
    const bindingsLookup = makeBindingsLookup()
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const app = buildApp(makeDeps({bindingsLookup, dispatchWorkflow}))

    // #when
    const response = await postDispatch(app, {repo: repoField, task: 'do work'})

    // #then
    expect(response.status).toBe(400)
    expect(bindingsLookup.getBindingByRepo).not.toHaveBeenCalled()
    expect(dispatchWorkflow).not.toHaveBeenCalled()
  })

  it('dispatches for a mixed-case request, looking up the lowercase key and using the stored case downstream (D1)', async () => {
    // #given a binding stored as acme/widget and a client that sends Acme/Widget
    const bindingsLookup = makeBindingsLookup()
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const auditLogger = makeAuditLogger()
    const app = buildApp(makeDeps({bindingsLookup, dispatchWorkflow, auditLogger}))

    // #when
    const response = await postDispatch(app, {repo: 'Acme/Widget', task: 'do work'})

    // #then
    expect(response.status).toBe(200)
    expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
    expect(dispatchWorkflow).toHaveBeenCalledExactlyOnceWith('acme', 'widget', 'do work')
    expect(JSON.stringify(vi.mocked(auditLogger.info).mock.calls)).not.toContain('Acme')
  })

  it('treats the same task for the same repo as one request whatever case the repo was sent in', async () => {
    // #given two requests with one idempotency key, differing only in the repo's case
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const app = buildApp(makeDeps({dispatchWorkflow}))

    // #when
    const first = await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'k1'})
    const second = await postDispatch(app, {repo: 'ACME/Widget', task: 'do work', idempotencyKey: 'k1'})

    // #then the second is the replay of the first, not a conflicting fingerprint
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(dispatchWorkflow).toHaveBeenCalledTimes(1)
  })

  it.each([' acme/widget', 'acme/widget ', '  acme/widget\n'])(
    'accepts the padded repo field %j, exactly as launch does',
    async repoField => {
      // #given
      const bindingsLookup = makeBindingsLookup()
      const app = buildApp(makeDeps({bindingsLookup}))

      // #when
      const response = await postDispatch(app, {repo: repoField, task: 'do work'})

      // #then
      expect(response.status).toBe(200)
      expect(bindingsLookup.getBindingByRepo).toHaveBeenCalledExactlyOnceWith('acme', 'widget')
    },
  )

  it('returns the uniform 404 when the binding lookup throws', async () => {
    // #given
    const bindingsLookup: LaunchRouteBindingsLookup = {
      getBindingByRepo: vi.fn(async () => {
        throw new Error('boom')
      }),
    }
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const deps = makeDeps({bindingsLookup, dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({error: 'not-found'})
    expect(dispatchWorkflow).not.toHaveBeenCalled()
  })

  it('returns the uniform 404 and makes no dispatch when the denylist cannot be read (fail closed)', async () => {
    // #given — the binding exists, but the policy source throws
    const denylistCache: DispatchRouteDeps['denylistCache'] = {
      getDenylistState: vi.fn(async () => {
        throw new Error('metadata unavailable')
      }),
      isRepoDenied: vi.fn(() => false),
    }
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const auditLogger = makeAuditLogger()
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const app = buildApp(makeDeps({denylistCache, dispatchWorkflow, auditLogger, logger}))

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({error: 'not-found'})
    expect(dispatchWorkflow).not.toHaveBeenCalled()
    expect(auditLogger.info).not.toHaveBeenCalled()
    expect(logger.warn.mock.calls.map(call => call[0] as unknown)).toEqual([
      {githubUserId: 1001, gate: 'repo-unavailable'},
    ])
  })

  it.each([
    {success: true as const, data: null},
    {success: false as const, error: new Error('lookup failed')},
  ])('returns 404 for a binding lookup failure: $success', async bindingResult => {
    // #given
    const bindingsLookup: LaunchRouteBindingsLookup = {
      getBindingByRepo: vi.fn(async () => bindingResult),
    }
    const dispatchWorkflow: DispatchWorkflow = vi.fn()
    const deps = makeDeps({bindingsLookup, dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(404)
    expect(dispatchWorkflow).not.toHaveBeenCalled()
  })

  it('same operator and idempotency key twice dispatches only once and replays the outcome', async () => {
    // #given
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
      runId: 456,
      runUrl: 'https://github.com/acme/widget/actions/runs/456',
    }))
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)

    // #when — retry the same network request with the same idempotency key
    const response1 = await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'retry-key'})
    const response2 = await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'retry-key'})

    // #then — one GitHub dispatch, with the same structured outcome replayed
    expect(response1.status).toBe(200)
    expect(response2.status).toBe(200)
    expect(await response2.json()).toEqual(await response1.clone().json())
    expect(dispatchWorkflow).toHaveBeenCalledOnce()
  })

  it('rejects same key reused for a different repo without dispatching or auditing', async () => {
    // #given
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const auditLogger = makeAuditLogger()
    // A real binding lookup returns the binding of the repo it was asked for; the idempotency fingerprint is
    // built from that stored binding, so the stub must echo the requested repo.
    const bindingsLookup: LaunchRouteBindingsLookup = {
      getBindingByRepo: vi.fn(async (owner: string, repo: string) => ({
        success: true as const,
        data: makeBinding({owner, repo}),
      })),
    }
    const deps = makeDeps({bindingsLookup, dispatchWorkflow, auditLogger})
    const app = buildApp(deps)

    // #when
    await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'repo-key'})
    const response = await postDispatch(app, {repo: 'acme/other', task: 'do work', idempotencyKey: 'repo-key'})

    // #then — the stored outcome is never projected onto a different repo
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'idempotency key reuse with different request'})
    expect(dispatchWorkflow).toHaveBeenCalledOnce()
    expect(vi.mocked(auditLogger.info)).toHaveBeenCalledOnce()
  })

  it('rejects same key reused for a different task without dispatching', async () => {
    // #given
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    await postDispatch(app, {repo: 'acme/widget', task: 'first task', idempotencyKey: 'task-key'})
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'second task', idempotencyKey: 'task-key'})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'idempotency key reuse with different request'})
    expect(dispatchWorkflow).toHaveBeenCalledOnce()
  })

  it('rejects an in-flight replay with a different payload instead of awaiting it', async () => {
    // #given — hold the first dispatch open after reservation
    let releaseDispatch: ((outcome: DispatchOutcome) => void) | undefined
    const dispatchWorkflow: DispatchWorkflow = vi.fn(
      async () =>
        new Promise<DispatchOutcome>(resolve => {
          releaseDispatch = resolve
        }),
    )
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)
    const firstResponse = postDispatch(app, {repo: 'acme/widget', task: 'first task', idempotencyKey: 'flight-key'})
    await vi.waitFor(() => expect(dispatchWorkflow).toHaveBeenCalledOnce())

    // #when — a different payload arrives while the first dispatch is in flight
    const secondResponse = await postDispatch(app, {
      repo: 'acme/widget',
      task: 'different task',
      idempotencyKey: 'flight-key',
    })

    // #then — mismatch is rejected immediately; it does not await or dispatch again
    expect(secondResponse.status).toBe(400)
    expect(await secondResponse.json()).toEqual({error: 'idempotency key reuse with different request'})
    expect(dispatchWorkflow).toHaveBeenCalledOnce()

    releaseDispatch?.({outcome: 'accepted', owner: 'acme', repo: 'widget'})
    expect((await firstResponse).status).toBe(200)
  })

  it('coalesces an in-flight replay with the same payload', async () => {
    // #given — hold one dispatch open after reservation
    let releaseDispatch: ((outcome: DispatchOutcome) => void) | undefined
    const dispatchWorkflow: DispatchWorkflow = vi.fn(
      async () =>
        new Promise<DispatchOutcome>(resolve => {
          releaseDispatch = resolve
        }),
    )
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)
    const firstResponse = postDispatch(app, {repo: 'acme/widget', task: 'same task', idempotencyKey: 'flight-key'})
    await vi.waitFor(() => expect(dispatchWorkflow).toHaveBeenCalledOnce())

    // #when — repeat the exact payload while the first request is in flight
    const secondResponse = postDispatch(app, {repo: 'acme/widget', task: 'same task', idempotencyKey: 'flight-key'})
    releaseDispatch?.({outcome: 'accepted', owner: 'acme', repo: 'widget'})

    // #then — both callers receive the one dispatch result
    expect((await firstResponse).status).toBe(200)
    expect((await secondResponse).status).toBe(200)
    expect(dispatchWorkflow).toHaveBeenCalledOnce()
  })

  it('replays the same key before the 10-minute window ends and dispatches again after it', async () => {
    // #given — one injected clock drives both the route and the idempotency guard
    let nowMs = 0
    const now = () => nowMs
    const dispatchWorkflow: DispatchWorkflow = vi.fn(async () => ({
      outcome: 'accepted' as const,
      owner: 'acme',
      repo: 'widget',
    }))
    const app = buildApp(makeDeps({dispatchWorkflow, now, idempotencyGuard: createIdempotencyGuard({now})}))
    const request = {repo: 'acme/widget', task: 'do work', idempotencyKey: 'window-key'}

    // #when — first dispatch, then a repeat one millisecond before the window ends, then one at its end
    const first = await postDispatch(app, request)
    nowMs = 10 * 60_000 - 1
    const beforeExpiry = await postDispatch(app, request)
    const callsInsideWindow = vi.mocked(dispatchWorkflow).mock.calls.length
    nowMs = 10 * 60_000
    const atExpiry = await postDispatch(app, request)

    // #then — the repeat inside the window replays; the one after it starts a second dispatch
    expect(first.status).toBe(200)
    expect(beforeExpiry.status).toBe(200)
    expect(callsInsideWindow).toBe(1)
    expect(atExpiry.status).toBe(200)
    expect(dispatchWorkflow).toHaveBeenCalledTimes(2)
  })

  it('rolls back when dispatch throws so an immediate retry dispatches again', async () => {
    // #given
    const dispatchWorkflow: DispatchWorkflow = vi
      .fn<DispatchWorkflow>()
      .mockRejectedValueOnce(new Error('GitHub request failed'))
      .mockResolvedValueOnce({outcome: 'accepted', owner: 'acme', repo: 'widget'})
    const idempotencyGuard = createIdempotencyGuard()
    const rollbackSpy = vi.spyOn(idempotencyGuard, 'rollback')
    const deps = makeDeps({dispatchWorkflow, idempotencyGuard})
    const app = buildApp(deps)

    // #when
    const firstResponse = await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'throw-key'})
    const secondResponse = await postDispatch(app, {repo: 'acme/widget', task: 'do work', idempotencyKey: 'throw-key'})

    // #then
    expect(firstResponse.status).toBe(500)
    expect(await firstResponse.json()).toEqual({error: 'internal error'})
    expect(secondResponse.status).toBe(200)
    expect(dispatchWorkflow).toHaveBeenCalledTimes(2)
    expect(rollbackSpy).toHaveBeenCalledOnce()
  })

  it('rolls back non-accepted outcomes so a failure can be retried with the same key', async () => {
    // #given — the first GitHub attempt is unavailable, then the retry succeeds
    const dispatchWorkflow: DispatchWorkflow = vi
      .fn<DispatchWorkflow>()
      .mockResolvedValueOnce({outcome: 'github-unavailable', owner: 'acme', repo: 'widget'})
      .mockResolvedValueOnce({outcome: 'accepted', owner: 'acme', repo: 'widget'})
    const deps = makeDeps({dispatchWorkflow})
    const app = buildApp(deps)

    // #when
    const firstResponse = await postDispatch(app, {
      repo: 'acme/widget',
      task: 'do work',
      idempotencyKey: 'failure-key',
    })
    const secondResponse = await postDispatch(app, {
      repo: 'acme/widget',
      task: 'do work',
      idempotencyKey: 'failure-key',
    })

    // #then — non-accepted results are not sticky
    expect(firstResponse.status).toBe(200)
    expect(secondResponse.status).toBe(200)
    expect(dispatchWorkflow).toHaveBeenCalledTimes(2)
  })

  it('returns 404 when the session is unavailable', async () => {
    // #given
    const sessionStore = makeSessionStore({get: vi.fn(() => undefined)})
    const deps = makeDeps({sessionStore})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(404)
  })

  it('returns 429 when the per-minute operator limit is exceeded', async () => {
    // #given
    const sessionStore = makeSessionStore()
    const deps = makeDeps({sessionStore, perMinRateLimiter: {allow: () => false}})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({error: 'rate limited'})
    expect(sessionStore.get).not.toHaveBeenCalled()
  })

  it('returns 429 when the per-hour operator limit is exceeded', async () => {
    // #given
    const perHrRateLimiter = {allow: vi.fn(() => false)}
    const deps = makeDeps({perHrRateLimiter})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({error: 'rate limited'})
    expect(perHrRateLimiter.allow).toHaveBeenCalledWith('1001')
  })

  it('short-circuits before consuming the hourly budget when the minute limit rejects', async () => {
    // #given
    const perMinRateLimiter = {allow: vi.fn(() => false)}
    const perHrRateLimiter = {allow: vi.fn(() => false)}
    const deps = makeDeps({perMinRateLimiter, perHrRateLimiter})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task: 'do work'})

    // #then
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({error: 'rate limited'})
    expect(perMinRateLimiter.allow).toHaveBeenCalledOnce()
    expect(perHrRateLimiter.allow).not.toHaveBeenCalled()
  })
})

describe('POST /operator/dispatch — malformed bodies', () => {
  it.each([null, [], {task: 'do work'}, {repo: 'acme/widget', task: ''}])('returns 400 for %j', async body => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, body)

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'bad request'})
  })

  it('returns 400 for a malformed repo name', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'not-a-repo', task: 'do work'})

    // #then
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({error: 'bad request'})
  })

  it('accepts the shared idempotency-key length boundary and rejects one character over', async () => {
    // #given
    const deps = makeDeps()
    const app = buildApp(deps)

    // #when
    const boundaryResponse = await postDispatch(app, {
      repo: 'acme/widget',
      task: 'do work',
      idempotencyKey: 'k'.repeat(256),
    })
    const overLimitResponse = await postDispatch(app, {
      repo: 'acme/widget',
      task: 'do work',
      idempotencyKey: 'k'.repeat(257),
    })

    // #then
    expect(boundaryResponse.status).toBe(200)
    expect(overLimitResponse.status).toBe(400)
    expect(await overLimitResponse.json()).toEqual({error: 'bad request'})
  })
})

describe('POST /operator/dispatch — security projections', () => {
  it('does not echo task text in the response or audit record', async () => {
    // #given
    const task = 'PROMPT_CONTENT secret operator task'
    const auditLogger = makeAuditLogger()
    const deps = makeDeps({auditLogger})
    const app = buildApp(deps)

    // #when
    const response = await postDispatch(app, {repo: 'acme/widget', task})
    const responseText = await response.text()
    const auditText = JSON.stringify(vi.mocked(auditLogger.info).mock.calls)

    // #then — task text and install URL are absent from the audit projection
    expect(responseText).not.toContain(task)
    expect(auditText).not.toContain(task)
    expect(auditText).not.toContain('installUrl')
    expect(auditText).not.toContain('PROMPT_CONTENT')
  })
})
