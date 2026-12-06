import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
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
