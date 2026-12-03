import type {Scrubber} from './scrub.js'

/**
 * The telemetry session id, `<owner>/<repo>:<logical key>`, built by the Action from the repository slug and its own logical key.
 * It is exported verbatim, never redacted: the scrubber's name/value rule reads a repository like `tokentoilet` followed by `:`
 * as a credential assignment. The grammar is the guard, checked where the Action builds the id: a GitHub owner, a GitHub
 * repository name, a key of `[\w.-]`, at most 200 characters. At export, `exportableSessionId` also drops an id that holds a
 * registered literal or matches any other scrub rule; an id that is dropped has no session.
 */
const TRACE_SESSION_ID = /^[A-Z0-9-]{1,39}\/[\w.-]{1,100}:[\w.-]+$/i

const TRACE_SESSION_ID_MAX_CHARS = 200

/** Whether `value` is a session id the Action could have built, and so may be exported without scrubbing. */
export function isTraceSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= TRACE_SESSION_ID_MAX_CHARS && TRACE_SESSION_ID.test(value)
}

/**
 * `value` when it may be exported as the session id, else `undefined`: it matches the grammar, and the scrubber, with its
 * name/value rule left out, neither changes it nor finds a registered literal in it. Call it at export, so a literal learned
 * since the id was built counts. A scrubber with no `scrubIdentifier` applies its full `scrub`.
 */
export function exportableSessionId(value: unknown, scrubber: Scrubber): string | undefined {
  if (!isTraceSessionId(value)) return undefined
  const result = (scrubber.scrubIdentifier ?? scrubber.scrub)(value)
  return result.ok && result.text === value && scrubber.survived?.(value) !== true ? value : undefined
}
