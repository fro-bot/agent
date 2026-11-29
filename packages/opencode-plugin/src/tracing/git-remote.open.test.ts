/** How discovery touches a path: one non-blocking, non-following open, a stat of that handle, and no read of anything but a plain file. */

import type {FileHandle} from 'node:fs/promises'

import {execFileSync} from 'node:child_process'
import {constants, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {createDiscoveryState, createRepositoryDiscovery, readOriginRemote, readRegularFile} from './git-remote.js'

/** Every handle the code under test opened, with its `read` watched. */
const handles: FileHandle[] = []

/** Where a test makes a filesystem call slow: the time each stage takes before or after the real call, and the flags the host lacks. */
interface Lag {
  after: Record<string, number>
  noFollow: number | undefined
}
const lag = vi.hoisted((): Lag => ({after: {}, noFollow: undefined}))
const pause = async (stage: string): Promise<void> => {
  const ms = lag.after[stage]
  if (ms !== undefined) await new Promise<void>(resolve => setTimeout(resolve, ms))
}

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    // A host without `O_NOFOLLOW` reads it as undefined (or 0).
    constants: new Proxy(
      {...actual.constants},
      {
        get: (target, key, receiver): unknown =>
          key === 'O_NOFOLLOW' && lag.noFollow !== undefined ? lag.noFollow : Reflect.get(target, key, receiver),
      },
    ),
  }
})

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // Checking a path and then opening it is a race: nothing may stat a path by name any more.
    lstat: vi.fn(actual.lstat),
    stat: vi.fn(actual.stat),
    realpath: vi.fn(async (...args: Parameters<typeof actual.realpath>) => {
      try {
        return await actual.realpath(...args)
      } finally {
        await pause('realpath')
      }
    }),
    open: vi.fn(async (...args: Parameters<typeof actual.open>) => {
      try {
        const handle = await actual.open(...args)
        const stat = handle.stat.bind(handle)
        const read = handle.read.bind(handle) as (...readArgs: unknown[]) => Promise<unknown>
        vi.spyOn(handle, 'stat').mockImplementation(async (...statArgs: Parameters<typeof stat>) => {
          try {
            return await stat(...statArgs)
          } finally {
            await pause('stat')
          }
        })
        vi.spyOn(handle, 'read').mockImplementation((async (...readArgs: unknown[]) => {
          try {
            return await read(...readArgs)
          } finally {
            await pause('read')
          }
        }) as typeof handle.read)
        vi.spyOn(handle, 'close')
        handles.push(handle)
        return handle
      } finally {
        await pause('open')
      }
    }),
  }
})

describe('how discovery touches a path', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-open-'))
    handles.length = 0
    lag.after = {}
    lag.noFollow = undefined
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
    await expect(readOriginRemote(root)).resolves.toEqual({kind: 'found', url: 'https://github.com/acme/widget.git'})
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
    await expect(readOriginRemote(root, performance.now() - 1)).resolves.toEqual({kind: 'timeout'})
    expect(fsPromises.open).not.toHaveBeenCalled()
  })
  describe('one deadline, checked after every await and before anything is classified', () => {
    const REMOTE = 'https://github.com/acme/widget.git'
    const checkout = (): void => {
      mkdirSync(join(root, '.git'))
      writeFileSync(join(root, '.git', 'config'), `[remote "origin"]\n\turl = ${REMOTE}\n`)
    }
    const withBudget = (ms: number): number => performance.now() + ms

    it('finds the origin when every stage is slow but the deadline holds', async () => {
      checkout()
      lag.after = {realpath: 5, open: 5, stat: 5, read: 5}

      await expect(readOriginRemote(root, withBudget(2_000))).resolves.toEqual({kind: 'found', url: REMOTE})
    })

    it.each(['realpath', 'open', 'stat', 'read'])(
      'is a timeout, not a find, when the %s call returns after the deadline',
      async stage => {
        // #given a readable checkout and one stage that takes longer than the budget
        checkout()
        lag.after = {[stage]: 80}

        // #then what it read is not used
        await expect(readOriginRemote(root, withBudget(40))).resolves.toEqual({kind: 'timeout'})
      },
    )

    it('is a timeout, not an absence, when a failure arrives after the deadline', async () => {
      // #given a directory with no checkout, whose open of `.git` fails with ENOENT late
      lag.after = {open: 80}

      // #then the late failure is not classified as "there is no checkout here"
      await expect(readOriginRemote(root, withBudget(40))).resolves.toEqual({kind: 'timeout'})
    })

    it('is a timeout, not an absence, when the start directory fails to resolve after the deadline', async () => {
      lag.after = {realpath: 80}

      await expect(readOriginRemote(join(root, 'missing'), withBudget(40))).resolves.toEqual({kind: 'timeout'})
    })

    it('starts no further call on a handle once one has come back after the deadline', async () => {
      // #given a late open: the handle exists, and nothing may be asked of it
      checkout()
      lag.after = {open: 80}
      await expect(readOriginRemote(root, withBudget(40))).resolves.toEqual({kind: 'timeout'})
      expect(handles.length).toBeGreaterThan(0)
      for (const handle of handles) {
        expect(handle.stat).not.toHaveBeenCalled()
        expect(handle.read).not.toHaveBeenCalled()
      }

      // #and a late stat leaves the read unmade (the `.git` here is a pointer file, so its stat is followed by a read)
      const other = join(root, 'other')
      mkdirSync(other)
      writeFileSync(join(other, '.git'), `gitdir: ${join(root, '.git')}\n`)
      handles.length = 0
      lag.after = {stat: 80}
      await expect(readOriginRemote(other, withBudget(40))).resolves.toEqual({kind: 'timeout'})
      expect(handles).toHaveLength(1)
      for (const handle of handles) {
        expect(handle.stat).toHaveBeenCalledTimes(1)
        expect(handle.read).not.toHaveBeenCalled()
      }
    })

    it.each(['stat', 'read'])('closes the handle, once, even when %s ran past the deadline', async stage => {
      checkout()
      lag.after = {[stage]: 80}
      await readOriginRemote(root, withBudget(40))

      // #then the read has not settled before every descriptor it opened was closed
      expect(handles.length).toBeGreaterThan(0)
      for (const handle of handles) expect(handle.close).toHaveBeenCalledTimes(1)
    })

    it('holds the discovery slot until a stalled read has closed its handle', async () => {
      checkout()
      lag.after = {read: 120}
      const state = createDiscoveryState()
      const discovery = createRepositoryDiscovery({state, budgetMs: 40})
      const lookup = discovery.discover(root)

      // #when the budget has run out and the read is still in flight
      await new Promise<void>(resolve => setTimeout(resolve, 70))
      expect(state.busy).toBe(true)
      expect(discovery.discover(join(root, 'other'))).toBeUndefined()

      // #then the slot opens once it has really settled, with the result discarded
      for (let waited = 0; state.busy && waited < 3_000; waited += 10)
        await new Promise<void>(resolve => setTimeout(resolve, 10))
      expect(state.busy).toBe(false)
      expect(lookup?.()).toBeUndefined()
      expect(handles.length).toBeGreaterThan(0)
    })
  })

  describe('a host without the safe open flags', () => {
    it.each([0, undefined])('does no discovery at all when O_NOFOLLOW reads as %s', async value => {
      mkdirSync(join(root, '.git'))
      writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')
      lag.noFollow = value ?? 0
      const discovery = createRepositoryDiscovery({state: createDiscoveryState()})

      await expect(readOriginRemote(root)).resolves.toEqual({kind: 'absent'})
      expect(discovery.discover(root)).toBeUndefined()
      expect(fsPromises.open).not.toHaveBeenCalled()
    })
  })
})
