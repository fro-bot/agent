/**
 * The telemetry session id: `<owner>/<repo>:<logical key>`, built from the repository slug and the Action's own logical key
 * (`issue-42`, `pr-1793`, `dispatch-<run>-<job>`), never from free text. It is exported verbatim and never scrubbed: the
 * scrubber reads a repository like `tokentoilet` or `secret-santa` followed by `:` as a credential assignment, and would
 * redact the id (or merge conversations) for a value that holds no secret.
 *
 * What makes that safe is this grammar, checked wherever the id is accepted (the Action, and the plugin's export): GitHub's
 * owner charset and length, GitHub's repository charset and length, and a logical key that starts with one of the Action's
 * entity types (`LogicalSessionKey['entityType']`) and continues in `\w`, `.`, `-` (a job id carries underscores). A bare
 * credential in the key position (`ghp_…`) has no entity prefix and is refused. An id that does not match has no session: the
 * turn spans keep OpenCode's own. Nothing here hashes.
 *
 * The 200-character cap is the launcher's field limit (`TRACING_IDENTITY_FIELD_MAX_CHARS`). The pattern is ASCII-only, so an
 * ill-formed (lone surrogate) or control-character id never matches.
 */
const TRACE_SESSION_ID = /^[A-Za-z0-9-]{1,39}\/[\w.-]{1,100}:(?:discussion|dispatch|issue|pr|schedule)-[\w.-]+$/

const TRACE_SESSION_ID_MAX_CHARS = 200

/** Whether `value` is a session id the Action could have built, and so may be exported without scrubbing. */
export function isTraceSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= TRACE_SESSION_ID_MAX_CHARS && TRACE_SESSION_ID.test(value)
}
