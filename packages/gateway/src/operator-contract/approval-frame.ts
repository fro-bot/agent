/**
 * Approval frame contract for the operator run-stream.
 *
 * Carries a pending tool-permission request to an operator subscribed to a
 * run's SSE stream. Two frame modes:
 *
 * - **Open frame** (`settled: false`): emitted when the engine raises a
 *   permission gate. The browser should display an approval prompt.
 * - **Settle/clear frame** (`settled: true`): emitted when the request is
 *   resolved (approved or rejected). The browser should dismiss the prompt.
 *
 * `command`, `filepath` and `target` are already bounded (length-capped +
 * control-char stripped) by the caller before the frame is built. The manager
 * does not re-bound them.
 */

// ---------------------------------------------------------------------------
// ApprovalRequestDetail — shared field shape (single source of truth)
// ---------------------------------------------------------------------------

/**
 * The shared field shape for an approval request detail.
 *
 * This is the single source of truth for the fields that appear in both the
 * open variant of `ApprovalFrameData` (SSE frame) and `PendingApprovalDTO`
 * (GET pending-approvals REST response). Defining it once prevents the two
 * surfaces from drifting when a new field is added.
 *
 * `command`, `filepath` and `target` are pre-bounded (length-capped +
 * control-char stripped) by the frame-build site before being placed here. A
 * cut value carries no marker; an approve of one the Discord card could not
 * show either answers `reject only`. None of them is redacted: they are what
 * the tool asked for, a URL's query included.
 */
export interface ApprovalRequestDetail {
  /** The unique request identifier — matches the registry entry. */
  readonly requestID: string
  /** Gate category, e.g. `bash`, `external_directory`, `edit`. */
  readonly permission: string
  /**
   * Bounded command string (for `bash` gates). Present only when the
   * engine supplied it and the value is non-empty after bounding.
   */
  readonly command?: string
  /**
   * Bounded filepath string (for `external_directory`/`edit` gates).
   * Present only when the engine supplied it and the value is non-empty
   * after bounding.
   */
  readonly filepath?: string
  /**
   * Bounded text of what any other request names: its patterns joined with
   * ", " (a web fetch's URL, a tool's resource, which can be just `*`). Present
   * only when the request has neither a command nor a filepath and the value
   * is non-empty after bounding.
   */
  readonly target?: string
}

// ---------------------------------------------------------------------------
// ApprovalFrameData — operator-facing approval frame payload
// ---------------------------------------------------------------------------

/**
 * Payload for an approval frame delivered over the operator run-stream.
 *
 * Open frames (`settled: false`) carry the full request detail so the browser
 * can render an approval prompt. Settle/clear frames (`settled: true`) carry
 * only `requestID` and `settled: true` so the browser can dismiss the prompt;
 * the other fields are absent on settle frames.
 *
 * `command`, `filepath` and `target` are pre-bounded (length-capped +
 * control-char stripped) by the frame-build site before being placed here.
 */
export type ApprovalFrameData =
  | (ApprovalRequestDetail & {
      /** Discriminant: false for open (pending) frames. */
      readonly settled: false
    })
  | {
      /** The unique request identifier — matches the registry entry. */
      readonly requestID: string
      /** Discriminant: true for settle/clear frames. */
      readonly settled: true
    }
