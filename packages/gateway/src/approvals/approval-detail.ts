/**
 * Approval detail bounding helper.
 *
 * Applied at the SSE frame-build site before the value is serialised
 * into an ApprovalFrame. The parser (coordinator.ts) keeps raw values so the
 * Discord transport is unaffected.
 *
 * Guarantees:
 *  - Length-capped at APPROVAL_DETAIL_MAX_LENGTH (~4 KB).
 *  - No control characters (U+0000–U+001F, U+007F), so the value cannot inject
 *    ANSI escapes, newlines, or other hostile sequences into an SSE frame. A line
 *    break shows as " ⏎ " and a tab as a space, so lines and words stay apart.
 *  - JSON-safe: the result round-trips through JSON.stringify/parse unchanged
 *    (quotes and backslashes are left as-is; JSON.stringify handles them).
 */

/** Maximum byte/character length for a bounded approval detail value (~4 KB). */
export const APPROVAL_DETAIL_MAX_LENGTH = 4096

/**
 * Bound an approval detail value (command or filepath) for safe inclusion in
 * an SSE frame or JSON response.
 *
 * - Returns `undefined` when the input is `undefined` (or null-ish).
 * - Returns an empty string for an empty string input.
 * - Replaces each line break (`\r\n`, `\n` or `\r`) with " ⏎ " and each tab with a space.
 * - Removes every other control character (U+0000–U+001F inclusive, U+007F DEL).
 * - Truncates to `APPROVAL_DETAIL_MAX_LENGTH` characters after that conversion.
 *
 * The caller (frame-build site) is responsible for omitting the field when the
 * result is `undefined`.
 */
export function boundApprovalDetail(value: string | undefined): string | undefined {
  // Treat null-ish as absent (defensive — the type says string|undefined but
  // untrusted callers may pass null).
  if (value == null) return undefined

  const converted = convertControlCharacters(value)

  // Length-cap after conversion, which can lengthen the value.
  return converted.length > APPROVAL_DETAIL_MAX_LENGTH ? converted.slice(0, APPROVAL_DETAIL_MAX_LENGTH) : converted
}

function convertControlCharacters(value: string): string {
  return (
    value
      .replaceAll(/\r\n?|\n/g, ' ⏎ ')
      .replaceAll('\t', ' ')
      // eslint-disable-next-line no-control-regex
      .replaceAll(/[\u0000-\u001F\u007F]/g, '')
  )
}

/**
 * `true` when `boundApprovalDetail` cut the value by length, so part of what is being approved is hidden.
 * The length is measured after control characters are converted or removed.
 * That change alone hides nothing, so it does not count.
 */
export function isApprovalDetailTruncated(value: string | undefined): boolean {
  return value != null && convertControlCharacters(value).length > APPROVAL_DETAIL_MAX_LENGTH
}

/** `true` when any detail the operator frame shows for a request (`command`, `filepath`) was cut by length. */
export function isRequestDetailTruncated(request: {
  readonly command?: string | undefined
  readonly filepath?: string | undefined
}): boolean {
  return isApprovalDetailTruncated(request.command) || isApprovalDetailTruncated(request.filepath)
}

/** Discord's limit for an embed field: the card's Action cannot show more. */
export const APPROVAL_CARD_ACTION_MAX_LENGTH = 1024

/**
 * Who is shown enough of a request to approve it; anyone may reject it. `any` surface; only the `dashboard`, when the
 * card would clamp the Action but the frame carries the command or path whole; or `none`.
 */
export function approvableBy(request: {
  readonly title: string
  readonly command?: string | undefined
  readonly filepath?: string | undefined
}): 'any' | 'dashboard' | 'none' {
  if (isRequestDetailTruncated(request)) return 'none'
  if (request.title.length <= APPROVAL_CARD_ACTION_MAX_LENGTH) return 'any'
  // Anything else about a request is only in its title, which the dashboard is not sent.
  const inFrame = [request.command, request.filepath].some(value => (boundApprovalDetail(value) ?? '') !== '')
  return inFrame ? 'dashboard' : 'none'
}
