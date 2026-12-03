/**
 * The telemetry session id, `<owner>/<repo>:<logical key>`, built by the Action from the repository slug and its own logical key.
 * It is exported verbatim, never scrubbed: the scrubber reads a repository like `tokentoilet` followed by `:` as a credential
 * assignment. This grammar is the guard, checked where the Action builds the id and where the plugin exports it: a GitHub owner,
 * a GitHub repository name, a key of `[\w.-]`, at most 200 characters. An id that does not match has no session.
 */
const TRACE_SESSION_ID = /^[A-Z0-9-]{1,39}\/[\w.-]{1,100}:[\w.-]+$/i

const TRACE_SESSION_ID_MAX_CHARS = 200

/** Whether `value` is a session id the Action could have built, and so may be exported without scrubbing. */
export function isTraceSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= TRACE_SESSION_ID_MAX_CHARS && TRACE_SESSION_ID.test(value)
}
