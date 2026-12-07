import type {Stats} from 'node:fs'
import type {FileHandle} from 'node:fs/promises'
import type {ExecAdapter} from '../../services/setup/types.js'

import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createExecAdapter} from '../../services/setup/adapters.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {reconstructChanges} from './reconstruct-changes.js'

vi.mock('node:fs/promises', () => ({
  lstat: vi.fn(),
  open: vi.fn(),
  readFile: vi.fn(),
}))

const TRUSTED_HEAD_SHA = 'a'.repeat(40)

function createMockExecAdapter(
  stdout = '',
  exitCode = 0,
  stderr = '',
  untrackedStdout = '',
  stageStdout = '',
  fileModeConfig: {readonly stdout: string; readonly exitCode: number} = {stdout: '', exitCode: 1},
): ExecAdapter {
  return {
    exec: vi.fn().mockResolvedValue(0),
    getExecOutput: vi.fn().mockImplementation(async (_command: string, args?: string[]) => {
      if (args?.includes('config') === true) {
        return {stdout: fileModeConfig.stdout, stderr: '', exitCode: fileModeConfig.exitCode}
      }
      if (args?.includes('--stage') === true) {
        return {stdout: stageStdout, stderr: '', exitCode: 0}
      }
      if (args?.includes('ls-files') === true) {
        return {stdout: untrackedStdout, stderr: '', exitCode: 0}
      }

      return {stdout, stderr, exitCode}
    }),
  }
}

function regularFileStats(): Stats {
  return {
    isFile: () => true,
    isSymbolicLink: () => false,
  } as Stats
}

function createMockFileHandle(filePath: string): FileHandle {
  return {
    stat: vi.fn().mockImplementation(async () => fs.lstat(filePath)),
    readFile: vi.fn().mockImplementation(async () => fs.readFile(filePath)),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as FileHandle
}

function rawDiffEntry(oldMode: string, newMode: string, status: string, path: string): string {
  return `:${oldMode} ${newMode} ${'a'.repeat(40)} ${'b'.repeat(40)} ${status}\0${path}\0`
}

function populate(populatedPaths: readonly string[]): void {
  vi.mocked(fs.lstat).mockImplementation(async filePath => {
    const target = String(filePath)
    if (
      target.endsWith(`${path.sep}.git`) &&
      !populatedPaths.some(entry => target.endsWith(`${entry}${path.sep}.git`))
    ) {
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'})
    }
    return regularFileStats()
  })
}

describe('reconstructChanges', () => {
  const logger = createMockLogger()

  beforeEach(() => {
    vi.mocked(fs.lstat).mockReset()
    vi.mocked(fs.open).mockReset()
    vi.mocked(fs.readFile).mockReset()
    vi.mocked(fs.lstat).mockResolvedValue(regularFileStats())
    vi.mocked(fs.open).mockImplementation(async filePath => createMockFileHandle(String(filePath)))
  })

  it('maps added and modified workspace files to content changes', async () => {
    // #given a trusted anchor and a raw git diff containing an added and modified regular file
    const execAdapter = createMockExecAdapter(
      rawDiffEntry('000000', '100644', 'A', 'src/added.ts') + rawDiffEntry('100644', '100644', 'M', 'src/modified.ts'),
    )
    vi.mocked(fs.readFile).mockImplementation(async filePath => {
      const path = String(filePath)
      return path.endsWith('added.ts') ? Buffer.from('added content', 'utf8') : Buffer.from('modified content', 'utf8')
    })

    // #when the workspace is reconstructed against the trusted anchor
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then both file contents are returned without relying on the local branch or HEAD
    expect(result).toEqual({
      success: true,
      data: {
        kind: 'changes',
        changes: [
          {path: 'src/added.ts', content: 'added content', mode: '100644'},
          {path: 'src/modified.ts', content: 'modified content', mode: '100644'},
        ],
      },
    })
    expect(execAdapter.getExecOutput).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining([TRUSTED_HEAD_SHA]),
      expect.objectContaining({cwd: '/workspace'}),
    )
    const args = vi.mocked(execAdapter.getExecOutput).mock.calls[0]?.[1] ?? []
    expect(args).not.toContain('HEAD')
    expect(args).not.toContain('origin')
  })

  it('runs both reads through the trusted wrapper: hardened argv, replaced environment, no entering submodules', async () => {
    // #given a clean diff
    const execAdapter = createMockExecAdapter()

    // #when reconstructed
    await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then each call carries the global hardening, replaced env and the submodule/textconv/ext-diff restrictions
    const calls = vi.mocked(execAdapter.getExecOutput).mock.calls
    expect(calls).toHaveLength(2)
    for (const [, args, options] of calls) {
      expect(args?.slice(0, 5)).toEqual(['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null'])
      expect(options?.env).toMatchObject({GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0'})
    }
    const diffArgs = calls[0]?.[1] ?? []
    expect(diffArgs).toEqual(expect.arrayContaining(['--no-ext-diff', '--no-textconv', '--ignore-submodules=none']))
    expect(diffArgs).not.toContain('--ignore-submodules=dirty')
    // #and no gitlink lookup happens: behavior without isolation is exactly what it was
    expect(calls.some(([, args]) => args?.includes('--stage') === true)).toBe(false)
  })

  describe('with isolate-agent on', () => {
    const stage = (mode: string, file: string): string => `${mode} ${'c'.repeat(40)} 0\t${file}\0`

    it('keeps --ignore-submodules=dirty and reads the gitlinks from the index as data', async () => {
      // #given a clean diff, an index with a gitlink whose directory is empty (not populated)
      populate([])
      const execAdapter = createMockExecAdapter('', 0, '', '', stage('160000', 'vendor/lib'))

      // #when reconstructed under isolation
      const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger, {isolated: true})

      // #then it proceeds, the diff never enters a submodule, and the gitlinks came from ls-files --stage
      expect(result).toEqual({success: true, data: {kind: 'nothing-to-deliver'}})
      const calls = vi.mocked(execAdapter.getExecOutput).mock.calls
      const diffArgs = calls.find(([, args]) => args?.includes('diff') === true)?.[1] ?? []
      expect(diffArgs).toContain('--ignore-submodules=dirty')
      expect(diffArgs).not.toContain('--ignore-submodules=none')
      expect(calls.some(([, args]) => args?.includes('--stage') === true && args.includes('ls-files'))).toBe(true)
    })

    it('declines with a named reason, before any diff, when a gitlink is populated', async () => {
      // #given a gitlink whose directory holds a .git
      populate(['vendor/lib'])
      const execAdapter = createMockExecAdapter('', 0, '', '', stage('100644', 'a.txt') + stage('160000', 'vendor/lib'))

      // #when reconstructed under isolation
      const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger, {isolated: true})

      // #then the reason names the submodule and no diff ran
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('vendor/lib')
      expect(!result.success && result.error.message).toContain('populated')
      const calls = vi.mocked(execAdapter.getExecOutput).mock.calls
      expect(calls.some(([, args]) => args?.includes('diff') === true)).toBe(false)
    })

    it('fails loudly, never proceeding, when the index cannot be read', async () => {
      // #given an ls-files --stage failure
      const execAdapter = createMockExecAdapter()
      vi.mocked(execAdapter.getExecOutput).mockImplementation(async (_command: string, args?: string[]) =>
        args?.includes('--stage') === true
          ? {stdout: '', stderr: 'fatal: index file corrupt', exitCode: 128}
          : {stdout: '', stderr: '', exitCode: 0},
      )

      // #when
      const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger, {isolated: true})

      // #then
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('index file corrupt')
    })
  })

  it('represents deleted files without reading or dereferencing them', async () => {
    // #given a trusted anchor and a raw git diff containing a deleted regular file
    const execAdapter = createMockExecAdapter(rawDiffEntry('100644', '000000', 'D', 'src/removed.ts'))

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the deletion is represented explicitly and the deleted path is not read
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'src/removed.ts', deleted: true, mode: '100644'}]},
    })
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('returns an explicit nothing-to-deliver outcome for an empty net diff', async () => {
    // #given a clean workspace relative to the trusted anchor
    const execAdapter = createMockExecAdapter()

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then no empty change set is returned
    expect(result).toEqual({success: true, data: {kind: 'nothing-to-deliver'}})
  })

  it('encodes non-UTF-8 file content as base64', async () => {
    // #given an added regular file containing invalid UTF-8 bytes
    const execAdapter = createMockExecAdapter(rawDiffEntry('000000', '100644', 'A', 'src/binary.bin'))
    const binaryContent = Buffer.from([0xff, 0xfe, 0x00, 0x01])
    vi.mocked(fs.readFile).mockResolvedValue(binaryContent)

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the content uses the Git Data API's base64 convention
    expect(result).toEqual({
      success: true,
      data: {
        kind: 'changes',
        changes: [
          {path: 'src/binary.bin', content: binaryContent.toString('base64'), encoding: 'base64', mode: '100644'},
        ],
      },
    })
  })

  it('uses the trusted anchor for detached or alternate local history', async () => {
    // #given a diff produced against the trusted anchor even though local history is unrelated
    const execAdapter = createMockExecAdapter(rawDiffEntry('000000', '100644', 'A', 'src/alternate-history.ts'))
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('workspace content', 'utf8'))

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the net difference is preserved without consulting HEAD, origin, or branch metadata
    expect(result).toEqual({
      success: true,
      data: {
        kind: 'changes',
        changes: [{path: 'src/alternate-history.ts', content: 'workspace content', mode: '100644'}],
      },
    })
  })

  it('rejects symlink and gitlink entries before reading their paths', async () => {
    // #given a symlink and a gitlink represented by non-regular Git modes
    const execAdapter = createMockExecAdapter(
      rawDiffEntry('000000', '120000', 'A', 'src/link') + rawDiffEntry('000000', '160000', 'A', 'vendor/submodule'),
    )

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the untrusted entries are rejected and never dereferenced
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toContain('regular file')
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('rejects symlinks reported by the filesystem instead of dereferencing them', async () => {
    // #given a regular Git mode whose workspace path is actually a symlink
    const execAdapter = createMockExecAdapter(rawDiffEntry('000000', '100644', 'A', 'src/link'))
    vi.mocked(fs.lstat).mockResolvedValue({
      isFile: () => false,
      isSymbolicLink: () => true,
    } as Stats)

    // #when the workspace is reconstructed
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the symlink is rejected without reading its target
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toContain('regular file')
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('returns bypass for a missing or malformed trusted anchor', async () => {
    // #given an absent anchor
    const execAdapter = createMockExecAdapter()

    // #when reconstruction is attempted
    const missingResult = await reconstructChanges(execAdapter, '', '/workspace', logger)
    const malformedResult = await reconstructChanges(execAdapter, 'not-a-sha', '/workspace', logger)

    // #then both cases bypass without invoking Git
    expect(missingResult.success).toBe(true)
    expect(malformedResult.success).toBe(true)
    if (missingResult.success === false) throw new Error(missingResult.error.message)
    if (malformedResult.success === false) throw new Error(malformedResult.error.message)
    expect(missingResult.data.kind).toBe('bypass')
    expect(malformedResult.data.kind).toBe('bypass')
    if (missingResult.data.kind !== 'bypass') throw new Error('Expected missing anchor to bypass')
    if (malformedResult.data.kind !== 'bypass') throw new Error('Expected malformed anchor to bypass')
    expect(missingResult.data.reason.length).toBeGreaterThan(0)
    expect(malformedResult.data.reason.length).toBeGreaterThan(0)
    expect(execAdapter.getExecOutput).not.toHaveBeenCalled()
  })

  it('includes a workspace-only untracked allowlisted file as an addition', async () => {
    // #given a clean tracked diff and one untracked product file
    const execAdapter = createMockExecAdapter('', 0, '', 'src/new.ts\0')
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('new content', 'utf8'))

    // #when reconstruction runs against the trusted anchor
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the untracked file is delivered as a normal content addition
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'src/new.ts', content: 'new content', mode: '100644'}]},
    })
  })

  it('includes both tracked and untracked changes without duplicating a path', async () => {
    // #given tracked changes from the anchor plus an untracked file
    const execAdapter = createMockExecAdapter(
      rawDiffEntry('100644', '100644', 'M', 'src/modified.ts'),
      0,
      '',
      'src/new.ts\0src/modified.ts\0',
    )
    vi.mocked(fs.readFile).mockImplementation(async filePath => {
      const filePathString = String(filePath)
      return filePathString.endsWith('new.ts') ? Buffer.from('new content') : Buffer.from('modified content')
    })

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then both paths are represented once, with the tracked path winning deduplication
    expect(result).toEqual({
      success: true,
      data: {
        kind: 'changes',
        changes: [
          {path: 'src/modified.ts', content: 'modified content', mode: '100644'},
          {path: 'src/new.ts', content: 'new content', mode: '100644'},
        ],
      },
    })
  })

  it.each([
    ['an executable', 0o100755, '100755'],
    ['a regular file', 0o100644, '100644'],
  ])('takes the mode of an untracked file from the workspace file: %s', async (_label, onDiskMode, expectedMode) => {
    // #given an untracked file whose handle stat carries the on-disk mode
    const execAdapter = createMockExecAdapter('', 0, '', 'src/new-script.sh\0')
    vi.mocked(fs.lstat).mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
      mode: onDiskMode,
    } as Stats)
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('#!/bin/sh\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the addition carries the on-disk mode, not a constant
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'src/new-script.sh', content: '#!/bin/sh\n', mode: expectedMode}]},
    })
  })

  it('gives an untracked owner-executable file 100644 when core.fileMode is false', async () => {
    // #given git's effective core.fileMode is false and the untracked file has its owner execute bit
    const execAdapter = createMockExecAdapter('', 0, '', 'src/new-script.sh\0', '', {stdout: 'false\n', exitCode: 0})
    vi.mocked(fs.lstat).mockResolvedValue({isFile: () => true, isSymbolicLink: () => false, mode: 0o100755} as Stats)
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('#!/bin/sh\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the execute bit is ignored, as `git add` would ignore it
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'src/new-script.sh', content: '#!/bin/sh\n', mode: '100644'}]},
    })
    const configCall = vi.mocked(execAdapter.getExecOutput).mock.calls.find(([, args]) => args?.includes('config'))
    expect(configCall?.[1]).toEqual(expect.arrayContaining(['--type=bool', '--get', 'core.fileMode']))
  })

  it('trusts the execute bit when core.fileMode is true, and reads the setting once per reconstruction', async () => {
    // #given core.fileMode is true and two untracked executables
    const execAdapter = createMockExecAdapter('', 0, '', 'a.sh\0b.sh\0', '', {stdout: 'true\n', exitCode: 0})
    vi.mocked(fs.lstat).mockResolvedValue({isFile: () => true, isSymbolicLink: () => false, mode: 0o100755} as Stats)
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('x\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then both are 100755 and git config ran once
    expect(result.success && result.data.kind === 'changes' && result.data.changes.map(change => change.mode)).toEqual([
      '100755',
      '100755',
    ])
    const configCalls = vi.mocked(execAdapter.getExecOutput).mock.calls.filter(([, args]) => args?.includes('config'))
    expect(configCalls).toHaveLength(1)
  })

  it('does not read core.fileMode when nothing is untracked', async () => {
    // #given only a tracked change
    const execAdapter = createMockExecAdapter(rawDiffEntry('100755', '100755', 'M', 'run.sh'))
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('x\n', 'utf8'))

    // #when reconstruction runs
    await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then git config is not consulted
    const calls = vi.mocked(execAdapter.getExecOutput).mock.calls
    expect(calls.some(([, args]) => args?.includes('config'))).toBe(false)
  })

  it('fails when git cannot report core.fileMode', async () => {
    // #given an untracked file and a git config failure other than unset
    const execAdapter = createMockExecAdapter('', 0, '', 'a.sh\0', '', {stdout: '', exitCode: 128})

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then no mode is guessed
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toContain('core.fileMode')
    expect(fs.open).not.toHaveBeenCalled()
  })

  it('keeps 100755 on both sides of a modified executable', async () => {
    // #given a raw diff entry for a content change to a file that is executable on the trusted base
    const execAdapter = createMockExecAdapter(
      rawDiffEntry('100755', '100755', 'M', 'docs/scripts/transform-content.ts'),
    )
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('changed\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then it succeeds and the change keeps the executable mode
    expect(result).toEqual({
      success: true,
      data: {
        kind: 'changes',
        changes: [{path: 'docs/scripts/transform-content.ts', content: 'changed\n', mode: '100755'}],
      },
    })
  })

  it('accepts a new executable reported by the raw diff with mode 100755', async () => {
    // #given an added file git records as executable
    const execAdapter = createMockExecAdapter(rawDiffEntry('000000', '100755', 'A', 'scripts/new.sh'))
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('#!/bin/sh\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the addition is delivered as 100755
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'scripts/new.sh', content: '#!/bin/sh\n', mode: '100755'}]},
    })
  })

  it.each([
    ['gaining the executable bit', '100644', '100755'],
    ['losing the executable bit', '100755', '100644'],
  ])('reports a mode change as the new mode: %s', async (_label, oldMode, newMode) => {
    // #given a modified path whose raw diff shows differing modes
    const execAdapter = createMockExecAdapter(rawDiffEntry(oldMode, newMode, 'M', 'scripts/run.sh'))
    vi.mocked(fs.readFile).mockResolvedValue(Buffer.from('same content\n', 'utf8'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the change carries the mode git reports for the workspace file
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'scripts/run.sh', content: 'same content\n', mode: newMode}]},
    })
  })

  it('carries the mode of a deleted executable', async () => {
    // #given a deleted executable
    const execAdapter = createMockExecAdapter(rawDiffEntry('100755', '000000', 'D', 'scripts/old.sh'))

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the deletion keeps the mode the path had on the base
    expect(result).toEqual({
      success: true,
      data: {kind: 'changes', changes: [{path: 'scripts/old.sh', deleted: true, mode: '100755'}]},
    })
  })

  it.each([
    ['a regular file becoming a symlink', rawDiffEntry('100644', '120000', 'M', 'src/link')],
    ['an executable becoming a gitlink', rawDiffEntry('100755', '160000', 'M', 'vendor/lib')],
    ['a modified symlink', rawDiffEntry('120000', '120000', 'M', 'src/link')],
    ['a deleted gitlink', rawDiffEntry('160000', '000000', 'D', 'vendor/lib')],
    ['an added symlink', rawDiffEntry('000000', '120000', 'A', 'src/link')],
    ['a typechange', rawDiffEntry('100755', '100644', 'T', 'src/x')],
  ])('still rejects non-regular modes: %s', async (_label, stdout) => {
    // #given a raw diff entry that is not a regular file on at least one side
    const execAdapter = createMockExecAdapter(stdout)

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then it fails without touching the workspace
    expect(result.success).toBe(false)
    expect(fs.open).not.toHaveBeenCalled()
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('refuses a name-status entry, which carries no modes', async () => {
    // #given a diff in name-status form
    const execAdapter = createMockExecAdapter('M\0src/x.ts\0')

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then no mode is invented for it
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toContain('modes')
    expect(fs.open).not.toHaveBeenCalled()
  })

  it('rejects oversized regular files before reading their full contents', async () => {
    // #given an added regular file whose handle reports a size above the maximum
    const execAdapter = createMockExecAdapter(rawDiffEntry('000000', '100644', 'A', 'src/oversized.ts'))
    const readFile = vi.fn().mockRejectedValue(new Error('readFile should not be called'))
    const close = vi.fn().mockResolvedValue(undefined)
    const handle = {
      stat: vi.fn().mockResolvedValue({size: 6 * 1024 * 1024, isFile: () => true, mode: 0o644}),
      readFile,
      close,
    } as unknown as FileHandle
    vi.mocked(fs.open).mockResolvedValue(handle)

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the size limit is reported before the file contents are read
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toMatch(/exceeds maximum size/i)
    expect(readFile).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    [
      'missing path',
      ':000000 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb A\0',
    ],
    ['unsupported status', 'X\0src/x.ts\0'],
    [
      'invalid raw-entry field count',
      ':100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\0src/x.ts\0',
    ],
    ['incomplete entry', ':100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\0src/x.ts\0'],
  ])('returns an error for malformed raw diff output: %s without reading files', async (_label, stdout) => {
    // #given malformed raw diff output
    const execAdapter = createMockExecAdapter(stdout)

    // #when reconstruction parses the output
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then parsing fails before any workspace file is touched
    expect(result.success).toBe(false)
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('returns an error for a nonzero git diff exit without reading files', async () => {
    // #given git reports a diff failure
    const execAdapter = createMockExecAdapter('', 128, 'fatal: bad object')

    // #when reconstruction runs
    const result = await reconstructChanges(execAdapter, TRUSTED_HEAD_SHA, '/workspace', logger)

    // #then the command failure is returned directly
    expect(result.success).toBe(false)
    expect(result.success === false && result.error.message).toContain('fatal: bad object')
    expect(fs.lstat).not.toHaveBeenCalled()
    expect(fs.readFile).not.toHaveBeenCalled()
  })

  it('carries executable modes through a real repository: modified, mode-only, and new files', async () => {
    // #given a real repository whose anchor holds two executables and a regular file
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'reconstruct-changes-modes-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.name', 'Reconstruction Test'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.email', 'reconstruction@example.test'], {cwd: repoRoot})
      execFileSync('git', ['config', 'core.fileMode', 'true'], {cwd: repoRoot})
      writeFileSync(path.join(repoRoot, 'run.sh'), '#!/bin/sh\necho one\n', {mode: 0o755})
      writeFileSync(path.join(repoRoot, 'flip.sh'), '#!/bin/sh\necho flip\n', {mode: 0o755})
      writeFileSync(path.join(repoRoot, 'plain.txt'), 'plain\n', {mode: 0o644})
      execFileSync('git', ['add', '.'], {cwd: repoRoot})
      execFileSync('git', ['commit', '-m', 'anchor'], {cwd: repoRoot})
      const anchorSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repoRoot, encoding: 'utf8'}).trim()

      // #when the agent edits an executable, flips two modes, and adds an untracked executable
      writeFileSync(path.join(repoRoot, 'run.sh'), '#!/bin/sh\necho two\n')
      chmodSync(path.join(repoRoot, 'flip.sh'), 0o644)
      chmodSync(path.join(repoRoot, 'plain.txt'), 0o755)
      writeFileSync(path.join(repoRoot, 'new.sh'), '#!/bin/sh\necho new\n', {mode: 0o755})
      writeFileSync(path.join(repoRoot, 'new.txt'), 'new\n', {mode: 0o644})

      vi.mocked(fs.lstat).mockImplementation(async filePath => lstatSync(String(filePath)))
      vi.mocked(fs.readFile).mockImplementation(async filePath => readFileSync(String(filePath)))
      const result = await reconstructChanges(createExecAdapter(), anchorSha, repoRoot, logger)

      // #then every change carries the mode git sees for the workspace file
      expect(result).toEqual({
        success: true,
        data: {
          kind: 'changes',
          changes: [
            {path: 'flip.sh', content: '#!/bin/sh\necho flip\n', mode: '100644'},
            {path: 'plain.txt', content: 'plain\n', mode: '100755'},
            {path: 'run.sh', content: '#!/bin/sh\necho two\n', mode: '100755'},
            {path: 'new.sh', content: '#!/bin/sh\necho new\n', mode: '100755'},
            {path: 'new.txt', content: 'new\n', mode: '100644'},
          ],
        },
      })
    } finally {
      rmSync(repoRoot, {recursive: true, force: true})
    }
  })

  it('gives an untracked owner-executable file 100644 before and after `git add` when core.fileMode is false', async () => {
    // #given a real repository with core.fileMode=false
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'reconstruct-changes-filemode-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.name', 'Reconstruction Test'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.email', 'reconstruction@example.test'], {cwd: repoRoot})
      execFileSync('git', ['config', 'core.fileMode', 'false'], {cwd: repoRoot})
      writeFileSync(path.join(repoRoot, 'tracked.txt'), 'tracked\n')
      execFileSync('git', ['add', '.'], {cwd: repoRoot})
      execFileSync('git', ['commit', '-m', 'anchor'], {cwd: repoRoot})
      const anchorSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repoRoot, encoding: 'utf8'}).trim()
      writeFileSync(path.join(repoRoot, 'new.sh'), '#!/bin/sh\necho new\n', {mode: 0o755})
      chmodSync(path.join(repoRoot, 'new.sh'), 0o755)
      vi.mocked(fs.lstat).mockImplementation(async filePath => lstatSync(String(filePath)))
      vi.mocked(fs.readFile).mockImplementation(async filePath => readFileSync(String(filePath)))
      const expected = {
        success: true,
        data: {kind: 'changes', changes: [{path: 'new.sh', content: '#!/bin/sh\necho new\n', mode: '100644'}]},
      }

      // #when the file is reconstructed untracked, then again after the agent runs `git add`
      const untracked = await reconstructChanges(createExecAdapter(), anchorSha, repoRoot, logger)
      execFileSync('git', ['add', 'new.sh'], {cwd: repoRoot})
      const staged = await reconstructChanges(createExecAdapter(), anchorSha, repoRoot, logger)

      // #then the delivered mode does not depend on staging
      expect(untracked).toEqual(expected)
      expect(staged).toEqual(expected)
    } finally {
      rmSync(repoRoot, {recursive: true, force: true})
    }
  })

  it('uses only the trusted anchor in a real repository with diverged local history', async () => {
    // #given a real repository whose current branch has diverged from the trusted anchor
    const repoRoot = mkdtempSync(path.join(os.tmpdir(), 'reconstruct-changes-test-'))
    try {
      execFileSync('git', ['init', '-b', 'main'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.name', 'Reconstruction Test'], {cwd: repoRoot})
      execFileSync('git', ['config', 'user.email', 'reconstruction@example.test'], {cwd: repoRoot})
      mkdirSync(path.join(repoRoot, 'src'), {recursive: true})
      writeFileSync(path.join(repoRoot, 'src/tracked.ts'), 'anchor content\n', 'utf8')
      execFileSync('git', ['add', 'src/tracked.ts'], {cwd: repoRoot})
      execFileSync('git', ['commit', '-m', 'anchor'], {cwd: repoRoot})
      const anchorSha = execFileSync('git', ['rev-parse', 'HEAD'], {cwd: repoRoot, encoding: 'utf8'}).trim()

      execFileSync('git', ['switch', '-c', 'diverged'], {cwd: repoRoot})
      writeFileSync(path.join(repoRoot, 'src/tracked.ts'), 'diverged committed content\n', 'utf8')
      execFileSync('git', ['add', 'src/tracked.ts'], {cwd: repoRoot})
      execFileSync('git', ['commit', '-m', 'diverged'], {cwd: repoRoot})
      writeFileSync(path.join(repoRoot, 'src/untracked.ts'), 'workspace-only content\n', 'utf8')

      vi.mocked(fs.lstat).mockImplementation(async filePath => lstatSync(String(filePath)))
      vi.mocked(fs.readFile).mockImplementation(async filePath => readFileSync(String(filePath)))

      // #when reconstruction runs through the real Git exec adapter
      const result = await reconstructChanges(createExecAdapter(), anchorSha, repoRoot, logger)

      // #then only the net difference from the trusted anchor is returned
      expect(result).toEqual({
        success: true,
        data: {
          kind: 'changes',
          changes: [
            {path: 'src/tracked.ts', content: 'diverged committed content\n', mode: '100644'},
            {path: 'src/untracked.ts', content: 'workspace-only content\n', mode: '100644'},
          ],
        },
      })
    } finally {
      rmSync(repoRoot, {recursive: true, force: true})
    }
  })
})
