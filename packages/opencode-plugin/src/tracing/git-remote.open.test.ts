/** How discovery touches a path: one non-blocking, non-following open, an fstat of that descriptor, and no read of anything but a plain file. */

import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs'
import {constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createRepositoryDiscovery, readOriginRemote, readRegularFile} from './git-remote.js'

/** What a test changes about the host: the `O_NOFOLLOW` flag it reports (a host without one reads it as undefined or 0). */
interface Host {
  noFollow: number | undefined
}
const host = vi.hoisted((): Host => ({noFollow: undefined}))

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    constants: new Proxy(
      {...actual.constants},
      {
        get: (target, key, receiver): unknown =>
          key === 'O_NOFOLLOW' && host.noFollow !== undefined ? host.noFollow : Reflect.get(target, key, receiver),
      },
    ),
    // Pass-through spies: the real call runs, and the test sees how it was made.
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    readSync: vi.fn(actual.readSync),
    closeSync: vi.fn(actual.closeSync),
    // Checking a path and then opening it is a race: nothing may stat a path by name.
    lstatSync: vi.fn(actual.lstatSync),
    statSync: vi.fn(actual.statSync),
    existsSync: vi.fn(actual.existsSync),
    accessSync: vi.fn(actual.accessSync),
  }
})

const GIT_CONFIG = '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n'

describe('how discovery touches a path', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-open-'))
    host.noFollow = undefined
    vi.mocked(fs.openSync).mockClear()
    vi.mocked(fs.fstatSync).mockClear()
    vi.mocked(fs.readSync).mockClear()
    vi.mocked(fs.closeSync).mockClear()
    vi.mocked(fs.lstatSync).mockClear()
    vi.mocked(fs.statSync).mockClear()
    vi.mocked(fs.existsSync).mockClear()
    vi.mocked(fs.accessSync).mockClear()
  })
  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  /** The descriptors the code under test opened, in order. */
  const opened = (): number[] =>
    vi
      .mocked(fs.openSync)
      .mock.results.filter(result => result.type === 'return')
      .map(result => result.value)

  it('opens a regular file once, without blocking or following a link, and reads it through that descriptor', () => {
    // #given
    const path = join(root, 'file')
    writeFileSync(path, 'hello')

    // #then
    expect(readRegularFile(path, 1_024)).toEqual({text: 'hello', truncated: false})
    expect(fs.openSync).toHaveBeenCalledTimes(1)
    const flags = vi.mocked(fs.openSync).mock.calls[0]?.[1] as number
    expect(flags & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK)
    expect(flags & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW)
    expect(flags & (constants.O_WRONLY | constants.O_RDWR)).toBe(0)
    const [descriptor] = opened()
    expect(fs.fstatSync).toHaveBeenCalledWith(descriptor)
    expect(vi.mocked(fs.readSync).mock.calls.every(call => call[0] === descriptor)).toBe(true)
  })

  it('never looks at a path by name: no lstat, no stat, no exists, no access', () => {
    // #given a checkout, read end to end
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), GIT_CONFIG)

    // #then
    expect(readOriginRemote(root)).toBe('https://github.com/acme/widget.git')
    expect(fs.lstatSync).not.toHaveBeenCalled()
    expect(fs.statSync).not.toHaveBeenCalled()
    expect(fs.existsSync).not.toHaveBeenCalled()
    expect(fs.accessSync).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')('opens a named pipe without waiting and never reads it', () => {
    // #given a named pipe
    const path = join(root, 'pipe')
    execFileSync('mkfifo', [path])

    // #when (a blocking open would hang here: this returning is the proof it was opened non-blocking)
    expect(readRegularFile(path, 1_024)).toBeUndefined()

    // #then it was opened once and turned away on its descriptor's fstat, unread
    expect(fs.openSync).toHaveBeenCalledTimes(1)
    expect(fs.readSync).not.toHaveBeenCalled()
  })

  it('never reads a directory, and does not follow a symlink', () => {
    // #given a directory and a link to a real file
    const directory = join(root, 'dir')
    mkdirSync(directory)
    writeFileSync(join(root, 'real'), 'secret')
    symlinkSync(join(root, 'real'), join(root, 'link'))

    // #then
    expect(readRegularFile(directory, 1_024)).toBeUndefined()
    expect(readRegularFile(join(root, 'link'), 1_024)).toBeUndefined()
    expect(readRegularFile(join(root, 'missing'), 1_024)).toBeUndefined()
    expect(fs.readSync).not.toHaveBeenCalled()
  })

  it('never asks for more than the bound and one byte, however large the file is', () => {
    // #given a file of 10 KiB and a bound of 1 KiB
    const path = join(root, 'big')
    writeFileSync(path, 'x'.repeat(10 * 1_024))

    // #when
    const content = readRegularFile(path, 1_024)

    // #then it says it was cut, and the reads together asked for at most bound + 1 bytes
    expect(content).toEqual({text: 'x'.repeat(1_024), truncated: true})
    const asked = vi.mocked(fs.readSync).mock.calls.reduce((sum, call) => sum + Number((call as unknown[])[3]), 0)
    expect(asked).toBeLessThanOrEqual(1_024 + 1)
  })

  it('reads a file that is exactly the bound whole, not cut', () => {
    const path = join(root, 'exact')
    writeFileSync(path, 'x'.repeat(1_024))

    expect(readRegularFile(path, 1_024)).toEqual({text: 'x'.repeat(1_024), truncated: false})
  })

  it('keeps reading when a read returns less than was asked, up to the bound', async () => {
    // #given a read that hands back three bytes at a time
    const path = join(root, 'slow')
    writeFileSync(path, 'abcdefghij')
    const actual = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(fs.readSync).mockImplementation(((
      descriptor: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) => actual.readSync(descriptor, buffer, offset, Math.min(length, 3), position)) as typeof fs.readSync)

    try {
      // #then the whole file is still read, and one past the bound is still seen
      expect(readRegularFile(path, 1_024)).toEqual({text: 'abcdefghij', truncated: false})
      expect(readRegularFile(path, 4)).toEqual({text: 'abcd', truncated: true})
    } finally {
      vi.mocked(fs.readSync).mockImplementation(actual.readSync)
    }
  })

  describe('every descriptor is closed, once, whatever happened to it', () => {
    it('after a read', () => {
      writeFileSync(join(root, 'file'), 'hello')
      readRegularFile(join(root, 'file'), 1_024)

      expect(vi.mocked(fs.closeSync).mock.calls.map(call => call[0])).toEqual(opened())
    })

    it('after a directory, a link or a pipe was turned away', () => {
      mkdirSync(join(root, 'dir'))
      writeFileSync(join(root, 'real'), 'x')
      symlinkSync(join(root, 'real'), join(root, 'link'))
      readRegularFile(join(root, 'dir'), 1_024)
      readRegularFile(join(root, 'link'), 1_024)
      if (process.platform !== 'win32') {
        execFileSync('mkfifo', [join(root, 'pipe')])
        readRegularFile(join(root, 'pipe'), 1_024)
      }

      // #then each open that gave a descriptor was closed (the refused link gave none)
      expect(vi.mocked(fs.closeSync).mock.calls.map(call => call[0])).toEqual(opened())
      expect(opened().length).toBeGreaterThan(0)
    })

    it('when the fstat throws', () => {
      writeFileSync(join(root, 'file'), 'hello')
      vi.mocked(fs.fstatSync).mockImplementationOnce(() => {
        throw new Error('fstat')
      })

      expect(readRegularFile(join(root, 'file'), 1_024)).toBeUndefined()
      expect(vi.mocked(fs.closeSync).mock.calls.map(call => call[0])).toEqual(opened())
    })

    it('when the read throws', () => {
      writeFileSync(join(root, 'file'), 'hello')
      vi.mocked(fs.readSync).mockImplementationOnce(() => {
        throw new Error('read')
      })

      expect(readRegularFile(join(root, 'file'), 1_024)).toBeUndefined()
      expect(vi.mocked(fs.closeSync).mock.calls.map(call => call[0])).toEqual(opened())
    })

    it('and a close that throws is not an error', () => {
      writeFileSync(join(root, 'file'), 'hello')
      vi.mocked(fs.closeSync).mockImplementationOnce(() => {
        throw new Error('close')
      })

      expect(readRegularFile(join(root, 'file'), 1_024)).toEqual({text: 'hello', truncated: false})
    })

    it('across a whole checkout read, every descriptor opened is closed', () => {
      mkdirSync(join(root, '.git'))
      writeFileSync(join(root, '.git', 'config'), GIT_CONFIG)

      expect(readOriginRemote(join(root))).toBe('https://github.com/acme/widget.git')
      expect(vi.mocked(fs.closeSync).mock.calls.map(call => call[0])).toEqual(opened())
    })
  })

  it('is no repository, not an error, when the starting directory cannot be resolved', () => {
    expect(readOriginRemote(join(root, 'missing', 'deeper'))).toBeUndefined()
    expect(fs.openSync).not.toHaveBeenCalled()
  })

  describe('a host without the safe open flags', () => {
    it.each([0, undefined])('does no discovery at all when O_NOFOLLOW reads as %s', value => {
      mkdirSync(join(root, '.git'))
      writeFileSync(join(root, '.git', 'config'), GIT_CONFIG)
      host.noFollow = value ?? 0

      expect(readOriginRemote(root)).toBeUndefined()
      expect(createRepositoryDiscovery().discover(root)).toBeUndefined()
      expect(fs.openSync).not.toHaveBeenCalled()
    })
  })
})
