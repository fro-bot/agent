/**
 * Wire types for `POST /operator/dispatch` (contract 1.16.0).
 *
 * The route starts the Fro Bot GitHub Action in a bound repository. The gateway's GitHub App installation only
 * makes the dispatch request; the run it starts holds the target workflow's own credentials. The gateway sends only
 * `prompt`, so the target workflow's default `output-mode` applies.
 *
 * Status map (the handler only; the shared middleware can also answer 413 for a body over 64 KiB and 503 while the
 *   gateway is shutting down):
 *   - 200 {@link OperatorDispatchResponse}: every dispatcher outcome, including the ones that did not start a run.
 *     A refused dispatch is data, not an HTTP error: branch on `outcome.outcome`.
 *   - 400, 404, 429, 500 {@link OperatorDispatchErrorBody}: the uniform operator error envelope (`{error: string}`,
 *     see `OperatorError`) with the fixed reason strings below. A repo that is unbound, denylisted or whose policy is
 *     unavailable gets the same 404 as an unknown one.
 *   - The browser guard in front of the route adds its own coarse statuses (unauthenticated, forbidden, CSRF), as on
 *     every other write route; they are not dispatch-specific and are not modelled here.
 *
 * Every string in a response is untrusted text: render it inertly. `installUrl` comes from gateway configuration
 * (`GATEWAY_GITHUB_APP_INSTALL_URL`, not validated); check that it is an HTTPS URL before making it a link.
 */

/** Request body of `POST /operator/dispatch`. */
export interface OperatorDispatchRequest {
  /** `owner/repo`. Must resolve to a binding and must not be denylisted, or the answer is the uniform 404. */
  readonly repo: string
  /** The task text. Must contain a non-whitespace character. The gateway sends it to the workflow as `prompt`. */
  readonly task: string
  /**
   * Optional client-chosen key, scoped to the operator. While the gateway still holds the key, a repeat with the same
   * resolved repo and trimmed task replays the first accepted outcome, and a repeat with a different repo or task is
   * a 400. The gateway holds it in process memory for 10 minutes after the first accepted dispatch and forgets it on
   * eviction (10,000 entries) or restart; after that the same key can start a second run. Only an accepted outcome
   * is held; any other outcome releases the key. At most 256 UTF-16 code units; an empty string is the same as
   * omitting it.
   */
  readonly idempotencyKey?: string
}

/**
 * What the dispatcher did. A closed union keyed by `outcome`; it may grow in later MINOR versions, so a consumer
 * must treat an `outcome` it does not recognise as "not accepted" and never as a failure of the request.
 *
 * - `accepted`: GitHub took the dispatch. `runId` and `runUrl` are present when GitHub's response named the run;
 *   without them (GitHub's 204 no-details path) the acceptance is still real, and the consumer polls the repo's
 *   workflow runs to find the run. A missing `runId` is not a failure.
 * - `invalid-task`: the task text was refused before any GitHub call.
 * - `app-not-installed`, `missing-actions-permission`, `missing-permissions`: the GitHub App cannot dispatch;
 *   `installUrl` is where an owner can fix it.
 * - `repo-not-found`, `workflow-not-found`: GitHub could not find the repository or the Fro Bot workflow.
 * - `dispatch-rejected`: GitHub refused the dispatch.
 * - `github-unavailable`: GitHub could not be reached or answered with a server error. The dispatch request may have
 *   reached GitHub, which may have started the run even though the response was lost, and the key is released. Check
 *   the repo's workflow runs before retrying.
 */
export type OperatorDispatchOutcome =
  | {
      readonly outcome: 'accepted'
      readonly owner: string
      readonly repo: string
      readonly runId?: number
      readonly runUrl?: string
    }
  | {readonly outcome: 'invalid-task'}
  | {readonly outcome: 'app-not-installed'; readonly owner: string; readonly repo: string; readonly installUrl: string}
  | {
      readonly outcome: 'missing-actions-permission'
      readonly owner: string
      readonly repo: string
      readonly installUrl: string
    }
  | {
      readonly outcome: 'missing-permissions'
      readonly owner: string
      readonly repo: string
      readonly missingPermissions: readonly string[]
      readonly installUrl: string
    }
  | {readonly outcome: 'repo-not-found'; readonly owner: string; readonly repo: string}
  | {readonly outcome: 'workflow-not-found'; readonly owner: string; readonly repo: string}
  | {readonly outcome: 'dispatch-rejected'; readonly owner: string; readonly repo: string}
  | {readonly outcome: 'github-unavailable'; readonly owner: string; readonly repo: string}

/** Success body of `POST /operator/dispatch` (HTTP 200). */
export interface OperatorDispatchResponse {
  readonly outcome: OperatorDispatchOutcome
}

/**
 * Error bodies of `POST /operator/dispatch`. Each is an `OperatorError` with a fixed reason; none echoes input.
 *
 * - 400 `bad request`: the body is not a JSON object, `repo` is not a string in `owner/repo` form, `task` is missing
 *   or blank, or `idempotencyKey` is over the bound.
 * - 400 `idempotency key reuse with different request`: the key was already used with another repo or task.
 * - 404 `not-found`: the repo is unbound, denylisted or its policy is unavailable (one answer for all three), or the
 *   session is gone.
 * - 429 `rate limited`: over the per-operator limit (3 a minute, 10 an hour).
 * - 500 `internal error`: the dispatcher threw, or an idempotency outcome could not be replayed. The dispatch may or
 *   may not have happened, so check the repo's workflow runs before retrying.
 */
export type OperatorDispatchErrorBody =
  | {readonly error: 'bad request'}
  | {readonly error: 'idempotency key reuse with different request'}
  | {readonly error: 'not-found'}
  | {readonly error: 'rate limited'}
  | {readonly error: 'internal error'}
