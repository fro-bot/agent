import type {DeliveryExpectation} from '@fro-bot/runtime'
import type {ReceiptScope, ReceiptTarget} from '../../features/agent/delivery-receipt.js'
import type {Octokit} from '../../services/github/types.js'
import type {Logger} from '../../shared/logger.js'
import {readDeliveryReceipt} from '../../features/agent/delivery-receipt.js'

/**
 * The delivery check for `model-gh` runs that declared `expect-delivery`. After the run, the Action reads each target back
 * with its own client and proves a write by the run's identity at or after the run's start. It makes no judgement about
 * content: `infer` proves only that the listed items are real writes.
 *
 * Identity is GraphQL `viewer` for the shared token. If it can't be resolved, every target is `unverifiable`: the
 * run never falls back to a guessed login. Receipt URLs are claims; only integers parsed from them reach a query, and an
 * invalid receipt makes no API call at all, `viewer` included.
 */

/** One budget for the identity lookup and every read. A target whose evidence isn't in by then is `unverifiable`. */
export const DELIVERY_CHECK_TIMEOUT_MS = 15_000
/** How many of an issue's most recent body edits are inspected. */
const EDIT_HISTORY_LIMIT = 20
const COMMENTS_PER_PAGE = 100
/** Bounds the paging for one target at 5,000 comments; reaching it without a match is `unverifiable`, not absent. */
const MAX_COMMENT_PAGES = 50

export type DeliveryFailureReason = 'wrong-target' | 'unverifiable' | 'not-delivered'
type TargetResult = 'verified' | DeliveryFailureReason
type CheckedKind = 'receipt' | 'comment' | 'update' | ReceiptTarget['kind']

export interface CheckedTarget {
  readonly kind: CheckedKind
  readonly result: TargetResult
}

export type DeliveryCheckResult =
  | {readonly passed: true; readonly targets: readonly CheckedTarget[]}
  | {readonly passed: false; readonly reason: DeliveryFailureReason; readonly targets: readonly CheckedTarget[]}

export interface DeliveryCheckParams {
  readonly octokit: Octokit
  /** The run's `owner/repo`. */
  readonly repository: string
  readonly serverUrl: string
  readonly expectation: Exclude<DeliveryExpectation, {readonly kind: 'off'}>
  /** Where the agent was told to write its receipt. Only `infer` reads it. */
  readonly receiptPath: string | null
  /** The run's start in epoch milliseconds. A write counts at or after this, rounded down to the second. */
  readonly startTime: number
  readonly logger: Logger
}

/** The result a run gets when it ended on a recoverable agent error: nothing was delivered, and nothing is read back. */
export const AGENT_ERROR_CHECK_RESULT: DeliveryCheckResult = {passed: false, reason: 'not-delivered', targets: []}

const REASON_PRECEDENCE: readonly DeliveryFailureReason[] = ['wrong-target', 'unverifiable', 'not-delivered']

function worstReason(results: readonly TargetResult[]): DeliveryFailureReason | null {
  return REASON_PRECEDENCE.find(reason => results.includes(reason)) ?? null
}

function conclude(targets: readonly CheckedTarget[]): DeliveryCheckResult {
  const reason = worstReason(targets.map(target => target.result))
  return reason === null ? {passed: true, targets} : {passed: false, reason, targets}
}

interface Deadline {
  readonly signal: AbortSignal
  /** Runs `read` unless the budget is already spent, and rejects once it runs out. */
  readonly guard: <T>(read: () => Promise<T>) => Promise<T>
  readonly dispose: () => void
}

function createDeadline(ms: number): Deadline {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('delivery check budget exhausted'))
    }, ms)
  })
  // Handled here so a budget that runs out between reads is not an unhandled rejection.
  expired.catch(() => undefined)
  return {
    signal: controller.signal,
    guard: async read => {
      if (controller.signal.aborted) throw new Error('delivery check budget exhausted')
      return Promise.race([read(), expired])
    },
    dispose: () => clearTimeout(timer),
  }
}

/** A definite "no such item" from the API: REST 404, or GraphQL errors that are all `NOT_FOUND`. */
function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  if ((error as {status?: unknown}).status === 404) return true
  const errors = (error as {errors?: unknown}).errors
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every(entry => (entry as {type?: unknown} | null)?.type === 'NOT_FOUND')
  )
}

/**
 * A definite "no such issue" from the GraphQL issue query: every error is `NOT_FOUND` and located at
 * exactly `repository.issue`. A `NOT_FOUND` on `repository`, on a field nested under the issue such as
 * `repository.issue.userContentEdits`, or with no path says nothing about the issue: the repository may be unreadable
 * to this token, so it proves no absence.
 */
function isIssueNotFound(error: unknown): boolean {
  if (!isNotFound(error)) return false
  const errors = (error as {errors?: unknown}).errors
  return (
    Array.isArray(errors) &&
    errors.every(entry => {
      const path = (entry as {path?: unknown} | null)?.path
      return Array.isArray(path) && path.length === 2 && path[0] === 'repository' && path[1] === 'issue'
    })
  )
}

/** Whole-second boundary: GitHub timestamps have one-second precision, so the start second itself counts. */
function atOrAfter(timestamp: string | null | undefined, startSecondMs: number): boolean {
  if (timestamp == null) return false
  const time = Date.parse(timestamp)
  return Number.isFinite(time) && time >= startSecondMs
}

function isLogin(candidate: string | null | undefined, viewer: string): boolean {
  return candidate != null && candidate.toLowerCase() === viewer.toLowerCase()
}

interface EditNode {
  readonly editedAt?: string | null
  readonly editor?: {readonly login?: string | null} | null
}

interface IssueEvidence {
  readonly author?: {readonly login?: string | null} | null
  readonly createdAt?: string | null
  readonly userContentEdits?: {readonly nodes?: readonly (EditNode | null)[] | null} | null
}

const ISSUE_EVIDENCE_QUERY = `query ($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    issue(number: $number) {
      author { login }
      createdAt
      userContentEdits(last: ${EDIT_HISTORY_LIMIT}) { nodes { editedAt editor { login } } }
    }
  }
}`

interface Verifier {
  readonly checkComments: (number: number) => Promise<TargetResult>
  readonly checkTarget: (target: ReceiptTarget) => Promise<TargetResult>
  readonly checkUpdate: (number: number) => Promise<TargetResult>
}

function createVerifier(params: {
  readonly octokit: Octokit
  readonly owner: string
  readonly repo: string
  readonly viewer: string
  readonly startSecondMs: number
  readonly deadline: Deadline
}): Verifier {
  const {octokit, owner, repo, viewer, startSecondMs, deadline} = params
  const request = {signal: deadline.signal}

  /** Maps whatever a read threw: an absent item is definite, anything else (including the budget) is unproven. */
  const settle = (error: unknown): TargetResult => (isNotFound(error) ? 'not-delivered' : 'unverifiable')

  /** An issue's creation and recent body edits, or `null` when the number is not an issue. Throws on a failed read. */
  async function readIssue(number: number): Promise<IssueEvidence | null> {
    try {
      const response = await deadline.guard(async () =>
        octokit.graphql<{readonly repository?: {readonly issue?: IssueEvidence | null} | null}>(ISSUE_EVIDENCE_QUERY, {
          owner,
          repo,
          number,
          request,
        }),
      )
      if (response.repository == null) throw new Error('repository is not readable')
      return response.repository.issue ?? null
    } catch (error) {
      if (isIssueNotFound(error)) return null
      // A repository-level or unlocated NOT_FOUND must stay unproven. `settle` reads any all-NOT_FOUND error as absence,
      // so it is rethrown as a plain error.
      if (isNotFound(error)) throw new Error('issue could not be resolved', {cause: error})
      throw error
    }
  }

  /**
   * The issue's body edits, without its creation entry. GitHub lists the creation as an `userContentEdits` node whose
   * `editedAt` is the issue's `createdAt` (probe, #2414), so counting it would let a creation stand in for an edit.
   * Matching the timestamp rather than "the oldest node" holds when the history is cut at the window, and only one node
   * is dropped so a real edit in the same second as the creation is kept (the creation is the one by the author).
   */
  const bodyEdits = (issue: IssueEvidence): readonly EditNode[] => {
    const nodes = (issue.userContentEdits?.nodes ?? []).filter((node): node is EditNode => node != null)
    const created = issue.createdAt == null ? Number.NaN : Date.parse(issue.createdAt)
    const atCreation = (node: EditNode): boolean => Date.parse(node.editedAt ?? '') === created
    const creation =
      nodes.find(node => atCreation(node) && isLogin(node.editor?.login, issue.author?.login ?? '')) ??
      nodes.find(atCreation)
    return nodes.filter(node => node !== creation)
  }

  const editedByViewer = (issue: IssueEvidence): boolean =>
    bodyEdits(issue).some(node => isLogin(node.editor?.login, viewer) && atOrAfter(node.editedAt, startSecondMs))

  async function checkComments(number: number): Promise<TargetResult> {
    try {
      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        const {data} = await deadline.guard(async () =>
          octokit.rest.issues.listComments({
            owner,
            repo,
            issue_number: number,
            per_page: COMMENTS_PER_PAGE,
            page,
            since: new Date(startSecondMs).toISOString(),
            request,
          }),
        )
        if (
          data.some(comment => isLogin(comment.user?.login, viewer) && atOrAfter(comment.created_at, startSecondMs))
        ) {
          return 'verified'
        }
        if (data.length < COMMENTS_PER_PAGE) return 'not-delivered'
      }
      return 'unverifiable'
    } catch (error) {
      return settle(error)
    }
  }

  /** What `number` is, from REST (a PR carries `pull_request`), or `unknown` when it can't be established. */
  async function parentKind(number: number): Promise<'issue' | 'pull' | 'unknown'> {
    try {
      const {data} = await deadline.guard(async () =>
        octokit.rest.issues.get({owner, repo, issue_number: number, request}),
      )
      return data.pull_request == null ? 'issue' : 'pull'
    } catch {
      return 'unknown'
    }
  }

  async function checkUpdate(number: number): Promise<TargetResult> {
    let issue: IssueEvidence | null
    try {
      issue = await readIssue(number)
    } catch {
      // The edit history can't be read. A comment still proves the update, but only on an issue: a PR never satisfies
      // `update:<n>`, so the parent's kind is confirmed first and an unknown kind proves nothing.
      if ((await parentKind(number)) !== 'issue') return 'unverifiable'
      return (await checkComments(number)) === 'verified' ? 'verified' : 'unverifiable'
    }
    // Not an issue (a PR, or nothing): neither an edit nor a comment counts.
    if (issue === null) return 'not-delivered'
    if (editedByViewer(issue)) return 'verified'
    return checkComments(number)
  }

  /** A listed comment's parent must be the number in its URL, so a same-repository comment elsewhere proves nothing. */
  const parentIs = (url: string | undefined, segment: 'issues' | 'pulls', number: number): boolean => {
    const match = new RegExp(String.raw`/${segment}/(\d+)$`, 'u').exec(url ?? '')
    return match !== null && Number(match[1]) === number
  }

  /**
   * The kind of parent a conversation comment sits on, from its `html_url`: GitHub shows a PR's comments under `/pull/<n>`
   * and an issue's under `/issues/<n>`, while `issue_url` is `/issues/<n>` for both. Anything else is `unknown`.
   */
  const htmlParentKind = (url: string | undefined): 'issue' | 'pull' | 'unknown' => {
    const section = /\/(issues|pull)\/\d+#issuecomment-\d+$/u.exec(url ?? '')?.[1]
    if (section === 'issues') return 'issue'
    return section === 'pull' ? 'pull' : 'unknown'
  }

  async function checkTarget(target: ReceiptTarget): Promise<TargetResult> {
    try {
      switch (target.kind) {
        case 'issue-comment': {
          const {data} = await deadline.guard(async () =>
            octokit.rest.issues.getComment({owner, repo, comment_id: target.commentId, request}),
          )
          return parentIs(data.issue_url, 'issues', target.number) &&
            htmlParentKind(data.html_url) === target.parent &&
            isLogin(data.user?.login, viewer) &&
            atOrAfter(data.created_at, startSecondMs)
            ? 'verified'
            : 'not-delivered'
        }
        case 'review-comment': {
          const {data} = await deadline.guard(async () =>
            octokit.rest.pulls.getReviewComment({owner, repo, comment_id: target.commentId, request}),
          )
          return parentIs(data.pull_request_url, 'pulls', target.number) &&
            isLogin(data.user?.login, viewer) &&
            atOrAfter(data.created_at, startSecondMs)
            ? 'verified'
            : 'not-delivered'
        }
        case 'pull': {
          // A PR counts only when created during the run. Editing an older PR's body proves nothing here.
          const {data} = await deadline.guard(async () =>
            octokit.rest.pulls.get({owner, repo, pull_number: target.number, request}),
          )
          return isLogin(data.user?.login, viewer) && atOrAfter(data.created_at, startSecondMs)
            ? 'verified'
            : 'not-delivered'
        }
        case 'issue': {
          // A creation or a body edit; a comment on it does not count.
          const issue = await readIssue(target.number)
          if (issue === null) return 'not-delivered'
          const created = isLogin(issue.author?.login, viewer) && atOrAfter(issue.createdAt, startSecondMs)
          return created || editedByViewer(issue) ? 'verified' : 'not-delivered'
        }
      }
    } catch (error) {
      return settle(error)
    }
  }

  return {checkComments, checkTarget, checkUpdate}
}

/** The same item listed twice is read once. Identity is the parsed kind, number and comment id, not the URL text. */
function uniqueTargets(targets: readonly ReceiptTarget[]): readonly ReceiptTarget[] {
  const seen = new Set<string>()
  return targets.filter(target => {
    // The parent kind is part of the identity: `/issues/12#issuecomment-1` and `/pull/12#issuecomment-1` are different
    // claims, and merging them would let the correct one mask the wrong one.
    const key = [
      target.kind,
      target.number,
      'commentId' in target ? target.commentId : '',
      target.kind === 'issue-comment' ? target.parent : '',
    ].join(':')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

function checked(kind: CheckedKind, result: TargetResult): readonly CheckedTarget[] {
  return [{kind, result}]
}

/**
 * Reads the declared target (or every receipt item) back and decides whether the run delivered. Never throws: a failure
 * to read is `unverifiable`.
 */
export async function runDeliveryCheck(params: DeliveryCheckParams): Promise<DeliveryCheckResult> {
  const {octokit, expectation, receiptPath, startTime, logger} = params
  const [owner = '', repo = ''] = params.repository.split('/')
  const scope: ReceiptScope = {serverUrl: params.serverUrl, owner, repo}

  // The receipt first, with no API call: an invalid one never reaches `viewer` or any read.
  let receiptTargets: readonly ReceiptTarget[] = []
  if (expectation.kind === 'infer') {
    if (receiptPath === null) return conclude(checked('receipt', 'not-delivered'))
    const receipt = await readDeliveryReceipt(receiptPath, scope, logger)
    if (receipt.status === 'rejected') return conclude(checked('receipt', receipt.reason))
    receiptTargets = uniqueTargets(receipt.targets)
  }

  const kinds: readonly CheckedKind[] =
    expectation.kind === 'infer' ? receiptTargets.map(t => t.kind) : [expectation.kind]
  const deadline = createDeadline(DELIVERY_CHECK_TIMEOUT_MS)
  try {
    let viewer: string
    try {
      const response = await deadline.guard(async () =>
        octokit.graphql<{readonly viewer?: {readonly login?: string | null} | null}>('query { viewer { login } }', {
          request: {signal: deadline.signal},
        }),
      )
      viewer = response.viewer?.login ?? ''
    } catch {
      viewer = ''
    }
    if (viewer.length === 0) {
      logger.warning('Delivery check could not resolve the run identity')
      return conclude(kinds.map(kind => ({kind, result: 'unverifiable'})))
    }

    const verifier = createVerifier({
      octokit,
      owner,
      repo,
      viewer,
      startSecondMs: Math.floor(startTime / 1000) * 1000,
      deadline,
    })

    if (expectation.kind === 'comment') {
      return conclude(checked('comment', await verifier.checkComments(expectation.number)))
    }
    if (expectation.kind === 'update') {
      return conclude(checked('update', await verifier.checkUpdate(expectation.number)))
    }

    const results: CheckedTarget[] = []
    for (const target of receiptTargets) {
      results.push({kind: target.kind, result: await verifier.checkTarget(target)})
    }
    return conclude(results)
  } finally {
    deadline.dispose()
  }
}
