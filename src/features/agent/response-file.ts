import type {
  AgentContext,
  ParsedResponse,
  ResponseFileErrorReason,
  ResponseFilePathCandidates,
  ResponseSurface,
  TriggerContext,
} from '@fro-bot/runtime'
import type {Logger} from '../../shared/logger.js'
import * as path from 'node:path'
import process from 'node:process'
import {
  parseResponseFile,
  readTextNoFollow,
  RESPONSE_FILE_VERDICT_REJECTION_REASONS,
  RESPONSE_SURFACE_POLICIES,
} from '@fro-bot/runtime'
import {toErrorMessage} from '../../shared/errors.js'
import {isAuthorizedAssociation} from '../triggers/author-utils.js'
import {ALLOWED_ASSOCIATIONS} from '../triggers/types.js'

export type ResponseFileStatus = 'present' | 'absent' | 'unknown'

type ResponseSurfaceTriggerContext = Pick<TriggerContext, 'eventType'> & {
  readonly author?:
    | (Partial<NonNullable<TriggerContext['author']>> & {
        readonly association?: NonNullable<TriggerContext['author']>['association'] | undefined
      })
    | null
  readonly hasMention?: TriggerContext['hasMention'] | undefined
}

export function resolveResponseSurface(
  agentContext: Pick<AgentContext, 'issueType'>,
  triggerContext: ResponseSurfaceTriggerContext | null | undefined,
): ResponseSurface {
  if (triggerContext?.eventType === 'pull_request') return 'pr-review'
  if (triggerContext?.eventType === 'discussion_comment') return 'discussion-comment'
  // Routing is the primary authorization boundary; repeat its comment checks here so this resolver fails closed.
  const author = triggerContext?.author
  if (
    triggerContext?.eventType === 'issue_comment' &&
    agentContext.issueType === 'pr' &&
    author != null &&
    author.isBot === false &&
    typeof author.association === 'string' &&
    isAuthorizedAssociation(author.association, ALLOWED_ASSOCIATIONS) &&
    triggerContext.hasMention === true
  ) {
    return 'pr-review-permitted'
  }
  if (agentContext.issueType === 'pr') return 'pr-comment'
  return 'issue-comment'
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** A response file's name carries the run's nonce, so logs name only its directory. */
export function responsePathForLog(filePath: string): string {
  return path.join(path.dirname(filePath), '<filename-redacted>')
}

export function readErrorDetail(error: unknown, responseFilePaths: readonly string[]): string {
  return responseFilePaths.reduce(
    (detail, candidate) => detail.replaceAll(candidate, responsePathForLog(candidate)),
    toErrorMessage(error),
  )
}

/** Why a file that was read is no answer to post: the parser's reasons, and a review without its verdict. */
interface ResponseRejection {
  readonly reason: ResponseFileErrorReason | 'missing-verdict'
  readonly message: string
}

export type ResponseFileRead =
  | {
      readonly kind: 'accepted'
      readonly path: string
      readonly parsed: ParsedResponse
      /** Set when the text is kept without its verdict; `stray` is a well-formed one where the surface takes none. */
      readonly droppedVerdict?: {readonly reason: ResponseFileErrorReason; readonly stray: boolean}
    }
  | {readonly kind: 'rejected'; readonly path: string; readonly error: ResponseRejection}
  | {readonly kind: 'missing'; readonly error: unknown}
  | {readonly kind: 'unreadable'; readonly path: string; readonly error: unknown}

function bodyWithoutFrontmatter(raw: string): string | null {
  const delimiter = '---'
  if (raw.startsWith(delimiter) === false) return null

  const afterOpen = raw.slice(delimiter.length)
  const openNewlineIndex = afterOpen.indexOf('\n')
  if (openNewlineIndex === -1) return null

  const rest = afterOpen.slice(openNewlineIndex + 1)
  const closeDelimiter = `\n${delimiter}`
  const closeIndex = rest.indexOf(closeDelimiter)
  if (closeIndex === -1) return null

  const afterClose = rest.slice(closeIndex + closeDelimiter.length)
  const bodyStartMatch = /^[ \t]*\n/.exec(afterClose)
  if (bodyStartMatch == null) return null

  return afterClose.slice(bodyStartMatch[0].length)
}

/**
 * The response an attempt left behind, as delivery would post it. The overflow gate and delivery both decide from this,
 * so a run is never replayed over an answer that would have been posted. It logs nothing: each caller says its own.
 *
 * The primary path is read first, and a fallback only while every path before it is missing.
 */
export async function readResponseFile(
  responseFilePath: string,
  fallbackPaths: readonly string[],
  surface: ResponseSurface,
): Promise<ResponseFileRead> {
  const workspaceDir = process.env.GITHUB_WORKSPACE
  // Fallback paths are under the checkout, which the sandbox user can shape: no symlinked directory in the middle of one
  // may lead the read outside it.
  const within = workspaceDir === undefined || workspaceDir.length === 0 ? {} : {within: workspaceDir}
  let path = responseFilePath
  let raw: string | undefined
  let missing: unknown
  for (const candidate of [responseFilePath, ...fallbackPaths.filter(fallback => fallback !== responseFilePath)]) {
    try {
      raw = await readTextNoFollow(candidate, candidate === responseFilePath ? {} : within)
      path = candidate
      break
    } catch (error) {
      if (isMissingFileError(error) === false) return {kind: 'unreadable', path: candidate, error}
      missing = error
    }
  }
  if (raw === undefined) return {kind: 'missing', error: missing}

  const parsed = parseResponseFile(raw, {surface})
  if (parsed.success) {
    // Posting it as a comment would quietly turn a required review into one.
    if (parsed.data.verdict == null && RESPONSE_SURFACE_POLICIES[surface].verdictRequired) {
      const message = 'pull_request responses must carry a verdict frontmatter'
      return {kind: 'rejected', path, error: {reason: 'missing-verdict', message}}
    }
    return {kind: 'accepted', path, parsed: parsed.data}
  }

  const {reason} = parsed.error
  // Keep parseResponseFile strict for its other callers, but recover the already-validated prose rather than discarding
  // the turn. Two distinct recoveries, and the difference is load-bearing:
  //  - verdict-on-non-review: a well-formed verdict landed on a comment surface. Re-parse the file unchanged against the
  //    review surface, which RE-VALIDATES the verdict — a malformed one still fails here rather than being waved through.
  //  - a verdict the parser cannot accept on a verdict-optional surface: the verdict is already known bad, so strip the
  //    frontmatter and parse the remaining prose.
  const stray = reason === 'verdict-on-non-review'
  const verdictIsOptional = RESPONSE_SURFACE_POLICIES[surface].verdictRequired === false
  if (stray || (verdictIsOptional && RESPONSE_FILE_VERDICT_REJECTION_REASONS[reason] === true)) {
    const recoverable = stray ? raw : bodyWithoutFrontmatter(raw)
    const recovered =
      recoverable == null ? null : parseResponseFile(recoverable, {surface: stray ? 'pr-review' : surface})
    if (recovered?.success === true) {
      return {kind: 'accepted', path, parsed: {body: recovered.data.body}, droppedVerdict: {reason, stray}}
    }
  }
  return {kind: 'rejected', path, error: parsed.error}
}

export async function inspectResponseFile(
  responseFilePath: string | null | undefined,
  surface: ResponseSurface,
  logger: Logger,
  candidates?: ResponseFilePathCandidates | null,
): Promise<ResponseFileStatus> {
  if (responseFilePath == null) return 'absent'

  const read = await readResponseFile(responseFilePath, candidates?.fallbackPaths ?? [], surface)
  if (read.kind === 'accepted') return 'present'
  if (read.kind === 'missing') return 'absent'
  // Not knowing whether there is an answer is no reason to replay the run.
  if (read.kind === 'unreadable') {
    logger.warning('Response-file status is unknown; declining recovery', {
      responseFilePath: responsePathForLog(read.path),
      error: readErrorDetail(read.error, [responseFilePath, ...(candidates?.fallbackPaths ?? [])]),
    })
    return 'unknown'
  }

  logger.warning('Response file is not a valid deliverable; allowing recovery', {
    responseFilePath: responsePathForLog(read.path),
    reason: read.error.reason,
  })
  return 'absent'
}
