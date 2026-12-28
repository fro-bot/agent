/**
 * Authenticated launch route: POST /operator/runs
 *
 * Allows an authenticated, allowlisted operator to launch agent work in a
 * chosen repo through the transport-neutral launchWork engine. The run is
 * recorded as surface:'web' and attributed to the operator's GitHub identity.
 *
 * Every launch is a turn in a thread of the bound channel: one it opens, or the one `threadId` names. The route
 * returns 202 {runId, threadId} after awaiting launchWork admission. Admission
 * is fast and bounded — launchWork returns after the run is admitted (or
 * rejected), not after the run completes. The gateway in-flight set owns the
 * immediate-run promise; the operator observes the run via the SSE run-stream
 * route (GET /operator/runs/:runId/stream).
 *
 * Gate ordering (all must pass before launchWork is called):
 *   1. Guard (browser/session/allowlist/CSRF) — installed by buildOperatorApp
 *   2. Operator rate limit (3/min, 10/hr, operator-keyed)
 *   3. Resolve session identity (display login for requester attribution)
 *   4. Parse and validate request body {repo, prompt, idempotencyKey?, threadId?}: types, owner/repo shape
 *   5. Prompt checks, BEFORE repo access: length cap (OPERATOR_LAUNCH_PROMPT_MAX_LENGTH, UTF-16 code
 *      units → 400 `prompt-too-long`), then empty fail-fast (→ 400 `prompt is required`). They depend on
 *      nothing the server owns, so a bound, unbound and denylisted repo all get the same answer and the
 *      prompt checks cannot be used to probe which repos exist.
 *   6. resolveRepoAccess — name validation, ONE server-owned binding read, then the
 *      denylist (never trust the client); anything but `allowed` → 404
 *   7. Per-operator idempotency guard (${githubUserId}:${clientKey}). A repeat gets the first launch's answer,
 *      waiting for it when it is still under way; a different request under the same key is a 400.
 *   8. Generate runId + reserve idempotency key (if present)
 *   9. Open the thread turn (503 while Discord is not connected, 404 for a thread not of the bound channel, 409 for a
 *      locked one), then await launchWork admission (returns LaunchAdmission, not the full run)
 *  10. On accepted: commit idempotency + return 202. Anything else: rollback idempotency + a coarse error
 *
 * Security invariants:
 *   - Server-owned repo resolution: client body names a repo; the server resolves
 *     the binding via getBindingByRepo. Client-supplied binding/path/owner is ignored.
 *   - A malformed owner/repo is denied with zero object-store calls.
 *   - Unbound, denylisted and store-unavailable repos return the same 404 body; no
 *     GitHub call is made and the operator's identity is never used against GitHub.
 *   - Per-operator idempotency: key is namespaced ${githubUserId}:${clientKey}
 *     so operator A cannot suppress operator B's launch.
 *   - No token/prompt/path/internal-id in responses or logs. Error logs record the error name, never
 *     the message (a parse error can quote a prompt-bearing record).
 *   - CSRF/Origin middleware covers this POST route (write route).
 *   - Rate limit is operator-keyed (not per-repo).
 */

import type {Hono} from 'hono'
import type {RepoBinding} from '../../bindings/types.js'
import type {WebThreads} from '../../discord/web-threads.js'
import type {RunMentionDeps} from '../../execute/run.js'
import type {RateLimiter} from '../../http/rate-limit.js'
import type {DenylistCache} from '../../redaction/denylist.js'
import type {DurableSessionStore} from '../auth/session.js'
import type {OperatorLogger} from '../server.js'
import type {IdempotencyGuard} from './idempotency.js'
import {createHash, randomUUID} from 'node:crypto'
import {parseRepoSlug} from '@fro-bot/runtime'
import {launchWork} from '../../execute/run.js'
import {createRateLimiter} from '../../http/rate-limit.js'
import {OPERATOR_DISCORD_UNAVAILABLE, OPERATOR_THREAD_CLOSED} from '../../operator-contract/index.js'
import {
  OPERATOR_LAUNCH_PROMPT_MAX_LENGTH,
  OPERATOR_LAUNCH_PROMPT_TOO_LONG,
} from '../../operator-contract/launch-prompt.js'
import {getOperatorAuthContext, registerOperatorRoute} from '../operator-route.js'
import {notFoundResponse, rateLimitedResponse} from '../safe-response.js'
import {IDEMPOTENCY_KEY_MAX_LENGTH, IDEMPOTENCY_MAX_ENTRIES, IDEMPOTENCY_TTL_MS} from './idempotency.js'
import {resolveRepoAccess} from './route-helpers.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** A Discord snowflake. */
const THREAD_ID_PATTERN = /^\d{1,20}$/

/** Per-operator launch rate limit: 3 requests per minute. */
const LAUNCH_RATE_LIMIT_PER_MIN = 3
const LAUNCH_RATE_WINDOW_MIN_MS = 60_000

/** Per-operator launch rate limit: 10 requests per hour. */
const LAUNCH_RATE_LIMIT_PER_HR = 10
const LAUNCH_RATE_WINDOW_HR_MS = 60 * 60_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Minimal binding store interface required by the launch route.
 */
export interface LaunchRouteBindingsLookup {
  readonly getBindingByRepo: (
    owner: string,
    repo: string,
  ) => Promise<
    {readonly success: true; readonly data: RepoBinding | null} | {readonly success: false; readonly error: Error}
  >
}

/** Dependencies for the launch route. */
export interface LaunchRouteDeps {
  /** Session store for identity retrieval. */
  readonly sessionStore: Pick<DurableSessionStore, 'get'>
  /** Binding store for server-owned repo resolution. */
  readonly bindingsLookup: LaunchRouteBindingsLookup
  /** Denylist cache: primed and consulted by resolveRepoAccess after the binding is found. */
  readonly denylistCache: Pick<DenylistCache, 'getDenylistState' | 'isRepoDenied'>
  /** Per-operator idempotency guard. */
  readonly idempotencyGuard: IdempotencyGuard
  /** Engine dependencies for launchWork. launchWork owns run index registration. */
  readonly launchWorkDeps: RunMentionDeps
  /** Structured logger. */
  readonly logger: OperatorLogger
  /** Injectable clock. */
  readonly now: () => number
  /**
   * Optional injectable per-minute rate limiter (operator-keyed).
   * When absent, a fresh limiter is created with LAUNCH_RATE_LIMIT_PER_MIN.
   */
  readonly perMinRateLimiter?: RateLimiter
  /**
   * Optional injectable per-hour rate limiter (operator-keyed).
   * When absent, a fresh limiter is created with LAUNCH_RATE_LIMIT_PER_HR.
   */
  readonly perHrRateLimiter?: RateLimiter
  /** The bound channel's threads: every web run is a turn in one. */
  readonly webThreads: Pick<WebThreads, 'openTurn'>
}

// ---------------------------------------------------------------------------
// Route builder
// ---------------------------------------------------------------------------

/** What a launch answers. */
interface LaunchAnswer {
  readonly status: 202 | 400 | 404 | 409 | 500 | 503
  readonly body: Readonly<Record<string, string>>
}

/**
 * The request an idempotency key is bound to, and its answer, held beside the guard's runId marker for the same
 * lifetime. A repeat waits for that answer, so two overlapping requests get one thread and the same reply.
 */
interface LaunchFingerprint {
  readonly fingerprint: string
  readonly expiresAt: number
  readonly answer: Promise<LaunchAnswer>
}

/**
 * What defines a launch: the repo as the stored binding spells it (so `Acme/Widget` and `acme/widget` are one repo)
 * and the prompt exactly as submitted (the run stores it as submitted, so a whitespace difference is a different
 * prompt). The key itself and the operator are already part of the map key.
 */
function fingerprintLaunchRequest(owner: string, repo: string, prompt: string, threadId: string | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify([owner, repo, prompt, threadId ?? null]), 'utf8')
    .digest('hex')
}

function pruneLaunchFingerprints(fingerprints: Map<string, LaunchFingerprint>, nowMs: number): void {
  for (const [key, entry] of fingerprints) {
    if (nowMs >= entry.expiresAt) fingerprints.delete(key)
  }
  while (fingerprints.size > IDEMPOTENCY_MAX_ENTRIES) {
    const oldestKey = fingerprints.keys().next().value
    if (oldestKey === undefined) return
    fingerprints.delete(oldestKey)
  }
}

/**
 * Register POST /operator/runs on the given Hono app.
 *
 * Must be called after setOperatorRouteGuard is installed in buildOperatorApp.
 * The guard runs first (browser/session/allowlist/CSRF); this handler runs only
 * if the guard allows the request.
 *
 * Response body: {runId, threadId} — the launched run, and the thread it is a turn in.
 * The operator subscribes to GET /operator/runs/:runId/stream to observe.
 */
export function buildLaunchRoute(app: Hono, deps: LaunchRouteDeps): void {
  // Per-operator rate limiters (operator-keyed, not socket-keyed).
  // Two windows: 3/min and 10/hr. Both must pass.
  const perMinLimiter =
    deps.perMinRateLimiter ??
    createRateLimiter({limit: LAUNCH_RATE_LIMIT_PER_MIN, windowMs: LAUNCH_RATE_WINDOW_MIN_MS, clock: deps.now})
  const perHrLimiter =
    deps.perHrRateLimiter ??
    createRateLimiter({limit: LAUNCH_RATE_LIMIT_PER_HR, windowMs: LAUNCH_RATE_WINDOW_HR_MS, clock: deps.now})

  // The guard stores only a runId per key. The request each key was first used for is held here, like dispatch
  // holds its fingerprints, so a reused key with a different request is a conflict and not an echo of a run that
  // never ran that request.
  const launchFingerprints = new Map<string, LaunchFingerprint>()

  registerOperatorRoute(app, 'POST', '/operator/runs', async c => {
    // The one 404 body, whether it is answered at once or repeated to an overlapping request.
    const respond = (answer: LaunchAnswer): Response =>
      answer.status === 404 ? notFoundResponse(c) : c.json(answer.body, answer.status)

    // ── Gate 1: Read authenticated context set by the guard ──────────────────
    // In production the guard always sets this; undefined is unreachable.
    // Return not-found as a safe fallback (no oracle — same shape as all denials).
    const authCtx = getOperatorAuthContext(c)
    if (authCtx === undefined) {
      deps.logger.warn({gate: 'no-auth-ctx'}, 'launch: denied')
      return notFoundResponse(c)
    }

    const {githubUserId, sessionId} = authCtx

    // ── Gate 2: Operator rate limit (operator-keyed, not socket-keyed) ───────
    // Two windows: 3/min and 10/hr. Both must pass.
    // Keyed on string(githubUserId) so the limit is per-operator, not per-repo.
    const operatorKey = String(githubUserId)
    if (perMinLimiter.allow(operatorKey) === false || perHrLimiter.allow(operatorKey) === false) {
      deps.logger.warn({githubUserId, gate: 'rate-limited'}, 'launch: rate limited')
      return rateLimitedResponse(c)
    }

    // ── Gate 3: Resolve session identity for the requester attribution ────
    const sessionEntry = deps.sessionStore.get(sessionId)
    if (sessionEntry === undefined) {
      deps.logger.warn({githubUserId, gate: 'no-session'}, 'launch: denied — session missing')
      return notFoundResponse(c)
    }

    // ── Gate 4: Parse and validate request body ──────────────────────────────
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — invalid JSON body')
      return c.json({error: 'bad request'}, 400)
    }

    // Reject non-plain-object bodies: null, arrays, and primitives all fail.
    // typeof [] === 'object', so Array.isArray check is required.
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — body is not a plain object')
      return c.json({error: 'bad request'}, 400)
    }

    const bodyObj = body as Record<string, unknown>
    const repoField = bodyObj.repo
    const promptField = bodyObj.prompt
    const idempotencyKeyField = bodyObj.idempotencyKey
    const threadIdField = bodyObj.threadId
    if (threadIdField !== undefined && (typeof threadIdField !== 'string' || !THREAD_ID_PATTERN.test(threadIdField))) {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — invalid threadId')
      return c.json({error: 'bad request'}, 400)
    }
    if (typeof idempotencyKeyField === 'string' && idempotencyKeyField.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — idempotency key is too long')
      return c.json({error: 'bad request'}, 400)
    }

    if (typeof repoField !== 'string' || repoField.trim().length === 0) {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — missing or empty repo field')
      return c.json({error: 'bad request'}, 400)
    }

    if (typeof promptField !== 'string') {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — missing prompt field')
      return c.json({error: 'bad request'}, 400)
    }

    // Parse owner/repo from the repo field with the shared slug contract (trimmed, one `/`, no whitespace, `#`,
    // `?`, `\` or control characters). The GitHub name rules are applied next, by `resolveRepoAccess`.
    const parsedRepo = parseRepoSlug(repoField)
    if (parsedRepo.success === false) {
      deps.logger.warn({githubUserId, gate: 'bad-body'}, 'launch: denied — repo field must be owner/repo format')
      return c.json({error: 'bad request'}, 400)
    }
    const {owner, repo} = parsedRepo.data

    const idempotencyKey =
      typeof idempotencyKeyField === 'string' && idempotencyKeyField.length > 0 ? idempotencyKeyField : undefined

    // ── Gate 5: Prompt checks (cap, then empty) — BEFORE repo access ─────────────
    // Nothing here depends on server-owned state, so the answer is identical for a bound, an unbound and a
    // denylisted repo. The cap counts UTF-16 code units (`.length`) and nothing is ever truncated.
    if (promptField.length > OPERATOR_LAUNCH_PROMPT_MAX_LENGTH) {
      deps.logger.warn({githubUserId, gate: OPERATOR_LAUNCH_PROMPT_TOO_LONG}, 'launch: denied — prompt too long')
      return c.json({error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG}, 400)
    }
    if (promptField.trim().length === 0) {
      deps.logger.warn({githubUserId, gate: 'empty-prompt'}, 'launch: denied — empty prompt')
      return c.json({error: 'prompt is required'}, 400)
    }

    // ── Gate 6: Repo access (bound AND not denylisted, fail-closed) ───────────
    // The server resolves the binding via getBindingByRepo (one read); client-supplied
    // binding/path/owner is ignored. A malformed name makes zero store calls. Unbound,
    // denylisted and store-unavailable repos share one 404 body; unbound and denylisted
    // also share one log label, so neither the response nor the log is an existence oracle.
    const access = await resolveRepoAccess(owner, repo, deps)
    if (access.kind !== 'allowed') {
      deps.logger.warn(
        {githubUserId, gate: access.kind === 'denied' ? 'repo-denied' : 'repo-unavailable'},
        'launch: denied — repo access',
      )
      return notFoundResponse(c)
    }
    const binding = access.binding
    // From here on the repo is identified by the stored binding's case, never by the request's: the request may
    // have spelled it differently (`Acme/Widget`), and the case must not leak into a channel id or a log field.
    const {owner: boundOwner, repo: boundRepo} = binding

    // ── Gate 7: Per-operator idempotency guard ────────────────────────────────
    // Key is namespaced: ${githubUserId}:${clientKey} so operator A cannot
    // suppress operator B's launch with the same client key.
    // check() returns the runId for BOTH reserved AND committed live entries —
    // a concurrent duplicate arriving while the first is reserved-not-committed
    // echoes the reserved runId and does NOT launch twice.
    const fingerprintKey = idempotencyKey === undefined ? undefined : `${githubUserId}:${idempotencyKey}`
    const fingerprint = fingerprintLaunchRequest(boundOwner, boundRepo, promptField, threadIdField)
    if (idempotencyKey !== undefined && fingerprintKey !== undefined) {
      const priorRunId = deps.idempotencyGuard.check(githubUserId, idempotencyKey)
      if (priorRunId !== undefined) {
        const prior = launchFingerprints.get(fingerprintKey)
        if (prior !== undefined && deps.now() < prior.expiresAt && prior.fingerprint !== fingerprint) {
          // Same key, different request: not a retry. Same status and body as dispatch.
          deps.logger.warn({githubUserId, gate: 'idempotency-conflict'}, 'launch: idempotency key reuse conflict')
          return c.json({error: 'idempotency key reuse with different request'}, 400)
        }
        // Duplicate within window — echo the prior runId, no double-launch. A live entry this route holds no
        // fingerprint for (evicted, or written by something else) keeps the echo.
        deps.logger.info({githubUserId, gate: 'idempotent'}, 'launch: idempotent — echoing prior runId')
        if (prior === undefined) return c.json({runId: priorRunId}, 202)
        return respond(await prior.answer)
      }
    }

    // ── Gate 8: Generate runId + reserve idempotency key ───────────────────
    // Reserved before anything is awaited, so a concurrent duplicate waits for this launch and starts none.
    const runId = randomUUID()
    const operator = {
      kind: 'web-operator' as const,
      githubUserId,
      login: sessionEntry.login,
      sessionCorrelationId: sessionId,
    }

    // ── Gate 9: Open the thread turn and await launchWork admission ────────
    // launchWork returns after ADMISSION (not after the run). The gateway in-flight set owns the run's promise.
    const launch = async (): Promise<LaunchAnswer> => {
      const logged = {githubUserId, owner: boundOwner, repo: boundRepo}
      try {
        const turn = await deps.webThreads.openTurn({
          binding,
          threadId: threadIdField,
          prompt: promptField,
          runId,
          operator,
        })
        if (turn.kind !== 'ready') {
          deps.logger.warn({...logged, gate: `thread-${turn.kind}`}, 'launch: rejected — thread')
          if (turn.kind === 'not-found') return {status: 404, body: {error: 'not-found'}}
          if (turn.kind === 'closed') return {status: 409, body: {error: 'conflict', reason: OPERATOR_THREAD_CLOSED}}
          return {status: 503, body: {error: 'unavailable', reason: OPERATOR_DISCORD_UNAVAILABLE}}
        }

        const admission = await launchWork(turn.request, deps.launchWorkDeps)
        if (admission.accepted === true) {
          deps.logger.info({...logged, runId: admission.runId}, 'launch: accepted')
          const threadId = turn.threadId()
          return {status: 202, body: {runId: admission.runId, ...(threadId === undefined ? {} : {threadId})}}
        }

        deps.logger.warn({...logged, gate: admission.reason}, 'launch: rejected')
        if (admission.reason === 'cap' || admission.reason === 'queue-full' || admission.reason === 'shutting-down') {
          return {status: 503, body: {error: 'unavailable'}}
        }
        if (admission.reason === 'thread-unavailable') {
          return {status: 503, body: {error: 'unavailable', reason: OPERATOR_DISCORD_UNAVAILABLE}}
        }
        // The route already enforces the prompt bounds above; launchWork re-checks them.
        if (admission.reason === OPERATOR_LAUNCH_PROMPT_TOO_LONG) {
          return {status: 400, body: {error: 'bad request', reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG}}
        }
        return {status: 400, body: {error: 'bad request'}}
      } catch (launchError: unknown) {
        // The error NAME only: a message can quote prompt-bearing record text.
        const name = launchError instanceof Error ? launchError.name : typeof launchError
        deps.logger.error({...logged, runId, err: name}, 'launch: launch threw — rolling back idempotency')
        return {status: 500, body: {error: 'internal error'}}
      }
    }

    if (idempotencyKey !== undefined) deps.idempotencyGuard.reserve(githubUserId, idempotencyKey, runId)
    const answer = launch()
    if (fingerprintKey !== undefined) {
      launchFingerprints.set(fingerprintKey, {fingerprint, expiresAt: deps.now() + IDEMPOTENCY_TTL_MS, answer})
      pruneLaunchFingerprints(launchFingerprints, deps.now())
    }

    const outcome = await answer
    if (idempotencyKey !== undefined) {
      // A refused or failed launch frees the key, so the operator can try again.
      if (outcome.status !== 202) {
        deps.idempotencyGuard.rollback(githubUserId, idempotencyKey)
      } else if (fingerprintKey !== undefined) {
        // Acceptance restarts the window, for the guard and the fingerprint alike.
        deps.idempotencyGuard.commit(githubUserId, idempotencyKey)
        launchFingerprints.set(fingerprintKey, {fingerprint, expiresAt: deps.now() + IDEMPOTENCY_TTL_MS, answer})
      }
    }
    return respond(outcome)
  })
}
