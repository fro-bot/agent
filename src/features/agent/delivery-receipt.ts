import type {Logger} from '../../shared/logger.js'
import {readTextNoFollow} from '@fro-bot/runtime'

/**
 * The delivery receipt: the file an `expect-delivery: infer` run writes, listing the GitHub items the agent says it
 * delivered. It is a claim from an untrusted writer. This module only reads and parses it; every URL is reduced to
 * integers and a kind, and the Action's own client queries the run's repository with those integers. A receipt URL is
 * never fetched as written.
 */

/** The most items a receipt may list. */
export const MAX_RECEIPT_ITEMS = 10
/** A receipt is a short list of URLs; anything larger is not one. */
const MAX_RECEIPT_BYTES = 16 * 1024

export type ReceiptTarget =
  /** `/issues/<n>`: a creation or a body edit. */
  | {readonly kind: 'issue'; readonly number: number}
  /** `/pull/<n>`: a creation only. */
  | {readonly kind: 'pull'; readonly number: number}
  /**
   * `#issuecomment-<id>`: a conversation comment whose parent is `number`. `parent` is the path kind the URL claimed
   * (`issues` or `pull`); the read-back must find the comment on that kind of parent, so a `/pull/12` URL cannot vouch
   * for a comment on issue #12.
   */
  | {
      readonly kind: 'issue-comment'
      readonly number: number
      readonly commentId: number
      readonly parent: 'issue' | 'pull'
    }
  /** `#discussion_r<id>`: a PR review comment on PR `number`. */
  | {readonly kind: 'review-comment'; readonly number: number; readonly commentId: number}

/** What a receipt URL must belong to: the run's server and repository. */
export interface ReceiptScope {
  readonly serverUrl: string
  readonly owner: string
  readonly repo: string
}

export type DeliveryReceipt =
  | {readonly status: 'targets'; readonly targets: readonly ReceiptTarget[]}
  | {readonly status: 'rejected'; readonly reason: 'not-delivered' | 'wrong-target'}

const PATH_PATTERN = /^\/([^/]+)\/([^/]+)\/(issues|pull)\/([1-9]\d*)$/
const ISSUE_COMMENT_FRAGMENT = /^issuecomment-([1-9]\d*)$/
const REVIEW_COMMENT_FRAGMENT = /^discussion_r([1-9]\d*)$/
// Whitespace and control characters: `new URL` strips some of them silently, which would let a mangled string parse.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARACTERS = /[\s\u0000-\u001F\u007F]/

function toSafeInteger(digits: string): number | null {
  const value = Number(digits)
  return Number.isSafeInteger(value) ? value : null
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value)
  } catch {
    return null
  }
}

/**
 * Reduces one receipt URL to a typed target, or `null` when it is not an item of the run's own repository. Accepts
 * `https://<server>/<owner>/<repo>/(issues|pull)/<n>`, optionally followed by GitHub's own comment anchors
 * `#issuecomment-<id>` or (on a PR) `#discussion_r<id>`. Host, owner and repo compare case-insensitively.
 */
export function parseReceiptUrl(raw: string, scope: ReceiptScope): ReceiptTarget | null {
  if (UNSAFE_CHARACTERS.test(raw) || raw.includes('?')) return null

  const hashIndex = raw.indexOf('#')
  const fragment = hashIndex === -1 ? null : raw.slice(hashIndex + 1)
  const url = parseUrl(hashIndex === -1 ? raw : raw.slice(0, hashIndex))
  const server = parseUrl(scope.serverUrl)
  if (url === null || server === null) return null
  if (url.protocol !== server.protocol || url.host.toLowerCase() !== server.host.toLowerCase()) return null
  if (url.username !== '' || url.password !== '') return null

  const match = PATH_PATTERN.exec(url.pathname)
  if (match === null) return null
  const [, owner = '', repo = '', section = '', digits = ''] = match
  if (owner.toLowerCase() !== scope.owner.toLowerCase() || repo.toLowerCase() !== scope.repo.toLowerCase()) return null

  const number = toSafeInteger(digits)
  if (number === null) return null
  const isPull = section === 'pull'

  if (fragment === null) return isPull ? {kind: 'pull', number} : {kind: 'issue', number}

  const issueComment = ISSUE_COMMENT_FRAGMENT.exec(fragment)
  if (issueComment !== null) {
    const commentId = toSafeInteger(issueComment[1] ?? '')
    return commentId === null ? null : {kind: 'issue-comment', number, commentId, parent: isPull ? 'pull' : 'issue'}
  }

  const reviewComment = REVIEW_COMMENT_FRAGMENT.exec(fragment)
  if (reviewComment !== null && isPull) {
    const commentId = toSafeInteger(reviewComment[1] ?? '')
    return commentId === null ? null : {kind: 'review-comment', number, commentId}
  }

  return null
}

/** Parses the receipt body: a JSON array of at most {@link MAX_RECEIPT_ITEMS} strings, or `null`. */
function parseReceiptList(text: string): readonly string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_RECEIPT_ITEMS) return null
  return parsed.every((item): item is string => typeof item === 'string') ? parsed : null
}

/**
 * Reads the receipt at `receiptPath` without following a symlink, within a size cap. A missing, empty, unreadable,
 * malformed or over-cap receipt is `not-delivered`. A receipt with any URL that is not an item of the run's own
 * repository is `wrong-target`, and the caller makes no API call for it. Nothing from the file is logged.
 */
export async function readDeliveryReceipt(
  receiptPath: string,
  scope: ReceiptScope,
  logger: Logger,
): Promise<DeliveryReceipt> {
  let text: string
  try {
    text = await readTextNoFollow(receiptPath, {maxBytes: MAX_RECEIPT_BYTES})
  } catch (error) {
    logger.debug('Delivery receipt could not be read', {code: (error as NodeJS.ErrnoException).code ?? 'unknown'})
    return {status: 'rejected', reason: 'not-delivered'}
  }

  const urls = parseReceiptList(text)
  if (urls === null) {
    logger.debug('Delivery receipt is not a bounded list of strings')
    return {status: 'rejected', reason: 'not-delivered'}
  }

  const targets: ReceiptTarget[] = []
  for (const url of urls) {
    const target = parseReceiptUrl(url, scope)
    if (target === null) {
      logger.debug('Delivery receipt lists an item outside this repository')
      return {status: 'rejected', reason: 'wrong-target'}
    }
    targets.push(target)
  }
  return {status: 'targets', targets}
}
