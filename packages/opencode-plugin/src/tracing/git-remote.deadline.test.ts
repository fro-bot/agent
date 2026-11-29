import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {readOriginRemote} from './git-remote.js'

const opened = vi.hoisted(() => ({count: 0, slowCloseMs: 0}))

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      opened.count += 1
      const handle = await actual.open(...args)
      const close = handle.close.bind(handle)
      const delay = opened.slowCloseMs
      handle.close = async () => {
        await close()
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      }
      return handle
    },
  }
})

describe('readOriginRemote after its deadline', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'git-remote-deadline-'))
    opened.count = 0
    opened.slowCloseMs = 0
  })

  afterEach(() => {
    rmSync(root, {recursive: true, force: true})
  })

  it('starts no further open after a slow close crosses the deadline', async () => {
    // #given a checkout with an origin, and handle closes that finish late
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')
    opened.slowCloseMs = 80

    // #when it is read with a deadline the first close runs past
    const result = await readOriginRemote(root, performance.now() + 20)

    // #then it is a timeout, and only the first open was started
    expect(result).toEqual({kind: 'timeout'})
    expect(opened.count).toBe(1)
  })
})
