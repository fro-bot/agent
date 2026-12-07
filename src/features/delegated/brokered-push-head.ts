import type {Result} from '@bfra.me/es/result'
import type {ExecAdapter} from '../../services/setup/types.js'
import type {Logger} from '../../shared/logger.js'

import * as fs from 'node:fs/promises'
import {resolve} from 'node:path'
import {err, ok} from '@bfra.me/es/result'
import {runTrustedGit} from './trusted-git.js'

const SHA1_PATTERN = /^[0-9a-f]{40}$/i
/** Bound on each HEAD-check git call. A stalled git is killed (its process group), not abandoned. */
export const HEAD_CHECK_GIT_TIMEOUT_MS = 30_000

/**
 * Git's own markers of an operation stopped before it committed. Each one leaves HEAD where it was while the index and
 * the working tree hold the other side's changes, which reconstruction would publish as the agent's edits. Committed
 * results (a finished cherry-pick or revert) leave no marker and are judged by ancestry alone.
 */
const IN_PROGRESS_OPERATION_PATHS = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'rebase-merge',
  'rebase-apply',
] as const

export type BrokeredPushWorkspaceHeadOutcome = {readonly kind: 'ok'} | {readonly kind: 'moved'; readonly reason: string}

interface GitCompletion {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Refuse a brokered push whose workspace HEAD is not the trusted head or a merge-free descendant of it.
 *
 * Reconstruction diffs the working tree against the trusted head and never looks at HEAD, so a branch switch, a merge
 * of the default branch, or a rebase would turn unrelated changes into agent edits. Local commits on top of the trusted
 * head stay allowed: the trusted head must be an ancestor of HEAD and `trusted..HEAD` must hold no merge commit. A merge,
 * rebase, cherry-pick or revert stopped before its commit is refused too, because HEAD alone does not show it.
 *
 * Returns `moved` for a definite answer, an error when git could not give one (the caller fails closed), and `ok` for a
 * malformed trusted head so reconstruction keeps its own bypass for that case. Every other run logs its decision; the
 * merge count is `null` when HEAD is not a descendant, because the range is then not meaningful.
 */
export async function checkBrokeredPushWorkspaceHead(
  execAdapter: ExecAdapter,
  trustedHeadSha: string,
  repoRoot: string,
  logger: Logger,
): Promise<Result<BrokeredPushWorkspaceHeadOutcome, Error>> {
  if (SHA1_PATTERN.test(trustedHeadSha) === false) {
    return ok({kind: 'ok'})
  }

  const head = await runGit(execAdapter, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], repoRoot, 'read HEAD')
  if (head.success === false) return head
  const headSha = head.data.stdout.trim()
  if (SHA1_PATTERN.test(headSha) === false) {
    return err(new Error('Unable to read HEAD: git returned an unexpected object id'))
  }

  const inProgress = await findInProgressOperations(execAdapter, repoRoot)
  if (inProgress.success === false) return inProgress

  let trustedIsAncestor = headSha.toLowerCase() === trustedHeadSha.toLowerCase()
  if (trustedIsAncestor === false) {
    // Exit 0 is yes, 1 is a definite no; any other exit (unknown object, corrupt repository) is not an answer.
    const ancestry = await runGit(
      execAdapter,
      ['merge-base', '--is-ancestor', trustedHeadSha, 'HEAD'],
      repoRoot,
      'check that the trusted head is an ancestor of HEAD',
      [0, 1],
    )
    if (ancestry.success === false) return ancestry
    trustedIsAncestor = ancestry.data.exitCode === 0
  }

  let mergeCount: number | null = null
  if (trustedIsAncestor) {
    const merges = await runGit(
      execAdapter,
      ['rev-list', '--merges', '--count', `${trustedHeadSha}..HEAD`, '--'],
      repoRoot,
      'count merge commits since the trusted head',
    )
    if (merges.success === false) return merges
    const counted = Number(merges.data.stdout.trim())
    if (Number.isInteger(counted) === false || counted < 0) {
      return err(new Error('Unable to count merge commits since the trusted head: git returned an unexpected count'))
    }
    mergeCount = counted
  }

  const allowed = trustedIsAncestor && mergeCount === 0 && inProgress.data.length === 0
  logger.info('Brokered push workspace HEAD check', {
    headSha,
    trustedHeadSha,
    trustedIsAncestor,
    mergeCount,
    inProgress: inProgress.data,
    decision: allowed ? 'allowed' : 'refused',
  })
  if (allowed) return ok({kind: 'ok'})

  const causes: string[] = []
  if (trustedIsAncestor === false) {
    causes.push('the trusted head is not an ancestor of HEAD (branch switch, checkout of another commit, or rebase)')
  } else if (mergeCount !== 0) {
    causes.push(`${mergeCount} merge commit(s) sit between the trusted head and HEAD`)
  }
  if (inProgress.data.length > 0) {
    causes.push(`a merge, rebase, cherry-pick or revert is in progress (${inProgress.data.join(', ')})`)
  }
  return ok({
    kind: 'moved',
    reason: `The workspace is not the trusted pull request head ${trustedHeadSha} or a clean, merge-free descendant of it (HEAD ${headSha}): ${causes.join('; ')}. Nothing was pushed.`,
  })
}

/**
 * The in-progress operation markers present. Paths come from `git rev-parse --git-path`, so a linked worktree's own
 * `MERGE_HEAD` and rebase directories are found. Anything but "not there" fails closed.
 */
async function findInProgressOperations(execAdapter: ExecAdapter, repoRoot: string): Promise<Result<string[], Error>> {
  const action = 'look for an in-progress merge, rebase, cherry-pick or revert'
  const resolved = await runGit(
    execAdapter,
    ['rev-parse', ...IN_PROGRESS_OPERATION_PATHS.flatMap(name => ['--git-path', name])],
    repoRoot,
    action,
  )
  if (resolved.success === false) return resolved

  const paths = resolved.data.stdout.split('\n').filter(line => line !== '')
  if (paths.length !== IN_PROGRESS_OPERATION_PATHS.length) {
    return err(new Error(`Unable to ${action}: git returned an unexpected path list`))
  }

  const found: string[] = []
  for (const [index, name] of IN_PROGRESS_OPERATION_PATHS.entries()) {
    try {
      await fs.lstat(resolve(repoRoot, paths[index] ?? ''))
      found.push(name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return err(new Error(`Unable to ${action}: ${error instanceof Error ? error.message : String(error)}`))
      }
    }
  }
  return ok(found)
}

async function runGit(
  execAdapter: ExecAdapter,
  args: readonly string[],
  repoRoot: string,
  action: string,
  acceptedExitCodes: readonly number[] = [0],
): Promise<Result<GitCompletion, Error>> {
  const run = await runTrustedGit(execAdapter, args, repoRoot, {timeoutMs: HEAD_CHECK_GIT_TIMEOUT_MS})
  if (run.kind === 'timed-out') return err(new Error(`Unable to ${action}: git timed out`))
  if (run.kind === 'unavailable') return err(new Error(`Unable to ${action}: git was unavailable`))
  if (acceptedExitCodes.includes(run.exitCode) === false) {
    const detail = run.stderr.trim()
    return err(new Error(`Unable to ${action}: ${detail === '' ? `git exited ${run.exitCode}` : detail}`))
  }
  return ok({exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr})
}
