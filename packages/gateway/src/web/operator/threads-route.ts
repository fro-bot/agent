/**
 * `GET /operator/repos/:owner/:repo/threads` and `.../threads/:threadId/messages`: the bound channel's sessions, and
 * one of them. Wire shapes and statuses are in `operator-contract/threads.ts`.
 *
 * Both gate on the same repository access check as the other operator routes, so an unbound, denied or unavailable
 * repository and a thread of another channel all answer the same 404. Neither logs a name or any text.
 */

import type {Context, Hono} from 'hono'
import type {RepoBinding} from '../../bindings/types.js'
import type {ThreadRead, WebThreads} from '../../discord/web-threads.js'
import type {RateLimiter} from '../../http/rate-limit.js'
import type {DenylistCache} from '../../redaction/denylist.js'
import type {BindingsLookup} from '../../redaction/surface-gate.js'
import type {OperatorLogger} from '../server.js'

import {createRateLimiter} from '../../http/rate-limit.js'
import {OPERATOR_DISCORD_UNAVAILABLE} from '../../operator-contract/threads.js'
import {getOperatorAuthContext, registerOperatorRoute} from '../operator-route.js'
import {notFoundResponse, rateLimitedResponse} from '../safe-response.js'
import {resolveRepoAccess} from './route-helpers.js'

const THREADS_RATE_LIMIT_PER_MIN = 30
const THREADS_RATE_WINDOW_MS = 60_000
/** A Discord snowflake, and the list's cursor: a time and a thread id. */
const SNOWFLAKE = /^\d{1,20}$/
const LIST_CURSOR = /^\d{1,16}-\d{1,20}$/

export interface ThreadsRouteDeps {
  readonly bindingsLookup: BindingsLookup<RepoBinding>
  readonly denylistCache: Pick<DenylistCache, 'getDenylistState' | 'isRepoDenied'>
  readonly webThreads: Pick<WebThreads, 'list' | 'read'>
  readonly logger: OperatorLogger
  readonly now: () => number
  /** Operator-keyed, shared by both routes. Default: 30 a minute. */
  readonly perMinRateLimiter?: RateLimiter
}

export function buildThreadRoutes(app: Hono, deps: ThreadsRouteDeps): void {
  const limiter =
    deps.perMinRateLimiter ??
    createRateLimiter({limit: THREADS_RATE_LIMIT_PER_MIN, windowMs: THREADS_RATE_WINDOW_MS, clock: deps.now})

  /** The gates both routes share, then `read` against the server's own binding. */
  async function answer<T>(
    c: Context,
    cursor: RegExp,
    read: (binding: RepoBinding, before: string | undefined) => Promise<ThreadRead<T>>,
  ): Promise<Response> {
    const authCtx = getOperatorAuthContext(c)
    if (authCtx === undefined) return notFoundResponse(c)
    const {githubUserId} = authCtx
    if (limiter.allow(String(githubUserId)) === false) {
      deps.logger.warn({githubUserId, gate: 'rate-limited'}, 'threads: rate limited')
      return rateLimitedResponse(c)
    }
    const before = c.req.query('before')
    if (before !== undefined && !cursor.test(before)) return c.json({error: 'bad request'}, 400)

    const access = await resolveRepoAccess(c.req.param('owner') ?? '', c.req.param('repo') ?? '', deps)
    if (access.kind !== 'allowed') {
      deps.logger.warn({githubUserId, gate: `repo-${access.kind}`}, 'threads: denied')
      return notFoundResponse(c)
    }
    const result = await read(access.binding, before)
    if (result.kind === 'not-found') return notFoundResponse(c)
    if (result.kind === 'unavailable') {
      return c.json({error: 'unavailable', reason: OPERATOR_DISCORD_UNAVAILABLE}, 503)
    }
    c.header('Cache-Control', 'no-store, private')
    return c.json(result.data as object, 200)
  }

  registerOperatorRoute(app, 'GET', '/operator/repos/:owner/:repo/threads', async c =>
    answer(c, LIST_CURSOR, async (binding, before) => deps.webThreads.list({binding, before})),
  )

  registerOperatorRoute(app, 'GET', '/operator/repos/:owner/:repo/threads/:threadId/messages', async c =>
    answer(c, SNOWFLAKE, async (binding, before) => {
      const threadId = c.req.param('threadId') ?? ''
      return SNOWFLAKE.test(threadId) ? deps.webThreads.read({binding, threadId, before}) : {kind: 'not-found'}
    }),
  )
}
