/** How discovery touches a path: one non-blocking, non-following open, a stat of that handle, and no read of anything but a plain file. */

import type {FileHandle} from 'node:fs/promises'

import {execFileSync} from 'node:child_process'
import {constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {readOriginRemote, readRegularFile} from './git-remote.js'

/** Every handle the code under test opened, with its `read` watched. */
const handles: FileHandle[] = []

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // Checking a path and then opening it is a race: nothing may stat a path by name any more.
    lstat: vi.fn(actual.lstat),
    stat: vi.fn(actual.stat),
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      vi.spyOn(handle, 'read')
      handles.push(handle)
      return handle
    }),
  }
})

describe('how discovery touches a path', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-open-'))
    handles.length = 0
    vi.mocked(fsPromises.open).mockClear()
    vi.mocked(fsPromises.lstat).mockClear()
    vi.mocked(fsPromises.stat).mockClear()
  })
  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  it('opens a regular file once, without blocking or following a link, and reads it through that handle', async () => {
    // #given
    const path = join(root, 'file')
    writeFileSync(path, 'hello')

    // #then
    await expect(readRegularFile(path, 1_024)).resolves.toEqual({text: 'hello', truncated: false})
    expect(fsPromises.open).toHaveBeenCalledTimes(1)
    const flags = vi.mocked(fsPromises.open).mock.calls[0]?.[1] as number
    expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK)
    expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW)
    expect(flags & (constants.O_WRONLY | constants.O_RDWR)).toBe(0)
    expect(handles[0]?.read).toHaveBeenCalledTimes(1)
  })

  it('never looks at a path by name: no lstat, no stat', async () => {
    // #given a checkout, read end to end
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')

    // #then
    await expect(readOriginRemote(root)).resolves.toBe('https://github.com/acme/widget.git')
    expect(fsPromises.lstat).not.toHaveBeenCalled()
    expect(fsPromises.stat).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('opens a named pipe without waiting and never reads it', async () => {
    // #given a named pipe
    const path = join(root, 'pipe')
    execFileSync('mkfifo', [path])

    // #when
    await expect(readRegularFile(path, 1_024)).resolves.toBeUndefined()

    // #then it was opened (non-blocking, so at once) and turned away on its handle's stat, unread
    expect(fsPromises.open).toHaveBeenCalledTimes(1)
    expect(handles[0]?.read).not.toHaveBeenCalled()
  })

  it('never reads a directory, and does not follow a symlink', async () => {
    // #given a directory and a link to a real file
    const directory = join(root, 'dir')
    mkdirSync(directory)
    writeFileSync(join(root, 'real'), 'secret')
    symlinkSync(join(root, 'real'), join(root, 'link'))

    // #then
    await expect(readRegularFile(directory, 1_024)).resolves.toBeUndefined()
    await expect(readRegularFile(join(root, 'link'), 1_024)).resolves.toBeUndefined()
    await expect(readRegularFile(join(root, 'missing'), 1_024)).resolves.toBeUndefined()
    for (const handle of handles) expect(handle.read).not.toHaveBeenCalled()
  })

  it('opens nothing once the budget is spent', async () => {
    // #given a readable checkout and a deadline already behind us
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')

    // #then
    await expect(readOriginRemote(root, performance.now() - 1)).resolves.toBeUndefined()
    expect(fsPromises.open).not.toHaveBeenCalled()
  })
})
