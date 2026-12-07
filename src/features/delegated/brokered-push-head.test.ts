import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createExecAdapter} from '../../services/setup/adapters.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {checkBrokeredPushWorkspaceHead} from './brokered-push-head.js'

function git(repoRoot: string, ...args: string[]): string {
  return execFileSync('git', args, {cwd: repoRoot, encoding: 'utf8', stdio: 'pipe'}).trim()
}

function commitFile(repoRoot: string, file: string, content: string, message: string): string {
  mkdirSync(path.dirname(path.join(repoRoot, file)), {recursive: true})
  writeFileSync(path.join(repoRoot, file), content, 'utf8')
  git(repoRoot, 'add', file)
  git(repoRoot, 'commit', '-m', message)
  return git(repoRoot, 'rev-parse', 'HEAD')
}

describe('checkBrokeredPushWorkspaceHead', () => {
  const logger = createMockLogger()
  let repoRoot: string
  let trustedHeadSha: string

  beforeEach(() => {
    vi.clearAllMocks()
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'brokered-push-head-test-'))
    git(repoRoot, 'init', '-b', 'main')
    git(repoRoot, 'config', 'user.name', 'Head Test')
    git(repoRoot, 'config', 'user.email', 'head@example.test')
    git(repoRoot, 'config', 'commit.gpgsign', 'false')
    git(repoRoot, 'config', 'merge.ff', 'false')
    commitFile(repoRoot, 'README.md', 'base\n', 'base')
    // The PR branch forks from main here; its head is the trusted head.
    git(repoRoot, 'switch', '-c', 'pr-branch')
    trustedHeadSha = commitFile(repoRoot, 'src/pr.ts', 'pr\n', 'pr head')
    // Meanwhile main moves on.
    git(repoRoot, 'switch', 'main')
    commitFile(repoRoot, 'docs/main-only.md', 'main\n', 'main moves on')
    git(repoRoot, 'switch', 'pr-branch')
  })

  afterEach(() => {
    rmSync(repoRoot, {recursive: true, force: true})
  })

  async function check() {
    return checkBrokeredPushWorkspaceHead(createExecAdapter(), trustedHeadSha, repoRoot, logger)
  }

  it('allows HEAD equal to the trusted head', async () => {
    // #given the workspace still sits on the trusted head

    // #when the workspace head is checked
    const result = await check()

    // #then it is allowed and the decision is logged with its facts
    expect(result).toEqual({success: true, data: {kind: 'ok'}})
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({
        headSha: trustedHeadSha,
        trustedHeadSha,
        trustedIsAncestor: true,
        mergeCount: 0,
        decision: 'allowed',
      }),
    )
  })

  it('allows one or two local commits on the trusted head', async () => {
    // #given the agent committed locally on top of the trusted head
    commitFile(repoRoot, 'src/one.ts', 'one\n', 'one')
    const headSha = commitFile(repoRoot, 'src/two.ts', 'two\n', 'two')

    // #when the workspace head is checked
    const result = await check()

    // #then the linear descendant is allowed
    expect(result).toEqual({success: true, data: {kind: 'ok'}})
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({headSha, trustedHeadSha, trustedIsAncestor: true, mergeCount: 0, decision: 'allowed'}),
    )
  })

  it('refuses after the branch was switched to main', async () => {
    // #given the agent ran `git checkout main`
    git(repoRoot, 'switch', 'main')
    const headSha = git(repoRoot, 'rev-parse', 'HEAD')

    // #when the workspace head is checked
    const result = await check()

    // #then the refusal names both SHAs and says nothing was pushed
    expect(result.success).toBe(true)
    expect(result.success && result.data.kind).toBe('moved')
    const reason = result.success && result.data.kind === 'moved' ? result.data.reason : ''
    expect(reason).toContain(headSha)
    expect(reason).toContain(trustedHeadSha)
    expect(reason).toContain('Nothing was pushed')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({headSha, trustedHeadSha, trustedIsAncestor: false, decision: 'refused'}),
    )
  })

  it('refuses after main was merged into the branch', async () => {
    // #given the agent committed locally, then merged main (always a merge commit)
    commitFile(repoRoot, 'src/one.ts', 'one\n', 'one')
    git(repoRoot, 'merge', 'main', '-m', 'merge main')

    // #when the workspace head is checked
    const result = await check()

    // #then trusted is still an ancestor, but the merge commit in the range refuses
    expect(result.success && result.data.kind).toBe('moved')
    expect(result.success && result.data.kind === 'moved' ? result.data.reason : '').toContain('merge commit')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({trustedIsAncestor: true, mergeCount: 1, decision: 'refused'}),
    )
  })

  it('refuses after the branch was rebased onto main', async () => {
    // #given the agent rebased the PR branch onto main, rewriting the trusted head
    git(repoRoot, 'rebase', 'main')

    // #when the workspace head is checked
    const result = await check()

    // #then the trusted head is no longer an ancestor
    expect(result.success && result.data.kind).toBe('moved')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({trustedIsAncestor: false, decision: 'refused'}),
    )
  })

  it('refuses a detached HEAD at an unrelated commit', async () => {
    // #given the agent ran `git checkout FETCH_HEAD` at a commit unrelated to the PR head
    git(repoRoot, 'switch', '--orphan', 'unrelated')
    const headSha = commitFile(repoRoot, 'other.txt', 'unrelated\n', 'unrelated root')
    git(repoRoot, 'checkout', '--detach', headSha)

    // #when the workspace head is checked
    const result = await check()

    // #then the unrelated commit is refused
    expect(result.success && result.data.kind).toBe('moved')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({headSha, trustedIsAncestor: false, decision: 'refused'}),
    )
  })

  it('refuses a merge stopped before its commit, although HEAD is still the trusted head', async () => {
    // #given a clean non-fast-forward merge of main that stopped before committing
    git(repoRoot, 'merge', '--no-commit', '--no-ff', 'main')
    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(trustedHeadSha)
    expect(readFileSync(path.join(repoRoot, 'docs/main-only.md'), 'utf8')).toBe('main\n')

    // #when the workspace head is checked
    const result = await check()

    // #then both ancestry checks pass, yet the in-progress merge refuses and is logged
    expect(result.success && result.data.kind).toBe('moved')
    expect(result.success && result.data.kind === 'moved' ? result.data.reason : '').toContain('merge')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({
        headSha: trustedHeadSha,
        trustedIsAncestor: true,
        mergeCount: 0,
        inProgress: ['MERGE_HEAD'],
        decision: 'refused',
      }),
    )
  })

  it('refuses a rebase stopped on a conflict', async () => {
    // #given a local commit that conflicts with main, rebased onto main and left stopped
    commitFile(repoRoot, 'docs/main-only.md', 'local\n', 'local conflicting edit')
    expect(() => git(repoRoot, 'rebase', 'main')).toThrow()

    // #when the workspace head is checked
    const result = await check()

    // #then the in-progress rebase is refused and named
    expect(result.success && result.data.kind).toBe('moved')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({inProgress: ['rebase-merge'], decision: 'refused'}),
    )
  })

  it('refuses a cherry-pick stopped on a conflict, although HEAD descends from the trusted head', async () => {
    // #given a local commit that conflicts with the commit being cherry-picked from main
    commitFile(repoRoot, 'docs/main-only.md', 'local\n', 'local conflicting edit')
    expect(() => git(repoRoot, 'cherry-pick', 'main')).toThrow()

    // #when the workspace head is checked
    const result = await check()

    // #then trusted is an ancestor with no merge commit, but the in-progress cherry-pick refuses
    expect(result.success && result.data.kind).toBe('moved')
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({
        trustedIsAncestor: true,
        mergeCount: 0,
        inProgress: ['CHERRY_PICK_HEAD'],
        decision: 'refused',
      }),
    )
  })

  it('allows a cherry-pick that was committed on top of the trusted head', async () => {
    // #given a clean cherry-pick of main's commit, completed
    git(repoRoot, 'cherry-pick', 'main')

    // #when the workspace head is checked
    const result = await check()

    // #then the merge-free descendant is allowed with no in-progress state
    expect(result).toEqual({success: true, data: {kind: 'ok'}})
    expect(logger.info).toHaveBeenCalledWith(
      'Brokered push workspace HEAD check',
      expect.objectContaining({inProgress: [], decision: 'allowed'}),
    )
  })

  it('finds the in-progress state from a linked worktree', async () => {
    // #given a linked worktree whose merge stopped before its commit
    const linked = path.join(repoRoot, '..', `${path.basename(repoRoot)}-linked`)
    git(repoRoot, 'worktree', 'add', '--detach', linked, trustedHeadSha)
    try {
      git(linked, 'merge', '--no-commit', '--no-ff', 'main')

      // #when the linked worktree is checked
      const result = await checkBrokeredPushWorkspaceHead(createExecAdapter(), trustedHeadSha, linked, logger)

      // #then the per-worktree MERGE_HEAD is found
      expect(result.success && result.data.kind).toBe('moved')
      expect(logger.info).toHaveBeenCalledWith(
        'Brokered push workspace HEAD check',
        expect.objectContaining({inProgress: ['MERGE_HEAD']}),
      )
    } finally {
      git(repoRoot, 'worktree', 'remove', '--force', linked)
    }
  })

  it('fails closed when HEAD cannot be read', async () => {
    // #given a directory that is not a git repository
    const notARepo = mkdtempSync(path.join(os.tmpdir(), 'brokered-push-head-norepo-'))
    try {
      // #when the workspace head is checked
      const result = await checkBrokeredPushWorkspaceHead(createExecAdapter(), trustedHeadSha, notARepo, logger)

      // #then it is an error, never an allow
      expect(result.success).toBe(false)
    } finally {
      rmSync(notARepo, {recursive: true, force: true})
    }
  })

  it('fails closed when the trusted head is not a known object', async () => {
    // #given a trusted SHA the repository has never seen, while HEAD is elsewhere
    const unknownSha = 'f'.repeat(40)

    // #when the workspace head is checked
    const result = await checkBrokeredPushWorkspaceHead(createExecAdapter(), unknownSha, repoRoot, logger)

    // #then the ancestry lookup error is returned rather than treated as an answer
    expect(result.success).toBe(false)
  })

  it('skips a malformed trusted head so reconstruction keeps its own bypass', async () => {
    // #given a trusted SHA that is not a full object id

    // #when the workspace head is checked
    const result = await checkBrokeredPushWorkspaceHead(createExecAdapter(), 'not-a-sha', repoRoot, logger)

    // #then the check allows and logs nothing about a decision
    expect(result).toEqual({success: true, data: {kind: 'ok'}})
    expect(logger.info).not.toHaveBeenCalled()
  })
})
