/**
 * Wire shapes of the thread surface (contract 1.17.0): a bound repository's Discord threads are its sessions. Each
 * run is one turn in a thread, whether it was asked for in Discord or with `POST /operator/runs`.
 *
 * The read routes answer `not-found` (404) for an unbound or denied repository and for a thread that is not the bound
 * channel's, `{error: 'unavailable', reason: 'discord-unavailable'}` (503) when Discord cannot be read (never an empty
 * page), 400 for a malformed cursor, and 429 when rate limited.
 *
 * Names, authors, text and attachment names are UNTRUSTED: consumers must render them inertly.
 */

/** The body of `POST /operator/runs`. */
export interface OperatorLaunchRequest {
  readonly repo: string
  readonly prompt: string
  readonly idempotencyKey?: string
  /** The thread to resume. Absent: the run opens a new one. */
  readonly threadId?: string
}

/**
 * The 202 of `POST /operator/runs`. Besides the statuses it had, the route answers 404 for a `threadId` that is not a
 * thread of the repository's channel, 409 `{reason: 'thread-closed'}` for a locked one, and 503
 * `{reason: 'discord-unavailable'}` while Discord is not connected or too slow (retry later; no run was recorded, and a
 * thread that opened too late says so).
 */
export interface OperatorLaunchResponse {
  /**
   * The run to follow. A launch into a thread whose turn is still waiting joins that turn, and answers with its run
   * id.
   */
  readonly runId: string
  readonly threadId: string
}

export const OPERATOR_DISCORD_UNAVAILABLE = 'discord-unavailable'
export const OPERATOR_THREAD_CLOSED = 'thread-closed'

export interface OperatorThreadSummary {
  readonly threadId: string
  readonly name: string
  /** ISO time of the newest message. */
  readonly lastActivityAt: string
  readonly archived: boolean
}

/** `GET /operator/repos/:owner/:repo/threads`: the channel's threads the bot is in, newest activity first. */
export interface OperatorThreadListResponse {
  readonly threads: readonly OperatorThreadSummary[]
  /** Pass as `before` for the next, older page. Absent on the last one. */
  readonly nextCursor?: string
  /** The channel has more archived threads than the gateway reads: the oldest are not listed. */
  readonly truncated?: true
}

export interface OperatorThreadMessage {
  readonly messageId: string
  /** A display name; for a prompt sent from the web, the operator's GitHub login. */
  readonly author: string
  /** Whether the bot wrote it. False for a web prompt, which the bot only posts. */
  readonly bot: boolean
  readonly sentAt: string
  /** May be empty, when the gateway may not read it or the message is only attachments. */
  readonly text: string
  /** File names only. A long answer is posted as a file, so its text is not here. */
  readonly attachments: readonly string[]
}

/**
 * `GET /operator/repos/:owner/:repo/threads/:threadId/messages`: one page, oldest first. The oldest page starts with
 * the channel message the thread was opened on, when there is one. Cards without text are left out.
 */
export interface OperatorThreadMessagesResponse {
  readonly threadId: string
  readonly name: string
  readonly archived: boolean
  readonly messages: readonly OperatorThreadMessage[]
  /** Pass as `before` for the next, older page. Absent on the oldest one. */
  readonly nextCursor?: string
}
