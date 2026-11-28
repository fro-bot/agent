/** What discovery does NOT touch: a path that is not a regular file is never opened, and a spent budget reads nothing. */

import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {readOriginRemote, readRegularFile} from './git-remote.js'

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {...actual, open: vi.fn(actual.open), lstat: vi.fn(actual.lstat)}
})

describe('what discovery leaves alone', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-open-'))
    vi.mocked(fsPromises.open).mockClear()
    vi.mocked(fsPromises.lstat).mockClear()
  })
  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  it.skipIf(process.platform === 'win32')('never opens a named pipe: the lstat refuses it first', async () => {
    // #given a named pipe
    const path = join(root, 'pipe')
    execFileSync('mkfifo', [path])

    // #when
    await expect(readRegularFile(path, 1_024)).resolves.toBeUndefined()

    // #then it was looked at and not opened
    expect(fsPromises.lstat).toHaveBeenCalledWith(path)
    expect(fsPromises.open).not.toHaveBeenCalled()
  })

  it('never opens a directory or a missing path', async () => {
    // #given
    const directory = join(root, 'dir')
    mkdirSync(directory)

    // #then
    await expect(readRegularFile(directory, 1_024)).resolves.toBeUndefined()
    await expect(readRegularFile(join(root, 'missing'), 1_024)).resolves.toBeUndefined()
    expect(fsPromises.open).not.toHaveBeenCalled()
  })

  it('opens a regular file, once', async () => {
    // #given
    const path = join(root, 'file')
    writeFileSync(path, 'hello')

    // #then
    await expect(readRegularFile(path, 1_024)).resolves.toEqual({text: 'hello', truncated: false})
    expect(fsPromises.open).toHaveBeenCalledTimes(1)
  })

  it('reads nothing once the budget is spent', async () => {
    // #given a readable checkout and a deadline already behind us
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')

    // #then neither a stat nor an open happened
    await expect(readOriginRemote(root, performance.now() - 1)).resolves.toBeUndefined()
    expect(fsPromises.lstat).not.toHaveBeenCalled()
    expect(fsPromises.open).not.toHaveBeenCalled()
  })
})
