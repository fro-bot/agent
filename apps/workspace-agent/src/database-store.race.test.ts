/**
 * What the agent could do between the steps of keeping a database. The child process that runs SQLite is wrapped, so
 * the test can act as soon as cleaning has finished.
 */

import type {Logger} from './types.js'

import {existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {DatabaseSync} from 'node:sqlite'

import {afterEach, describe, expect, it, vi} from 'vitest'

import {createDatabaseStore} from './database-store.js'

const hooks = vi.hoisted(() => ({
  afterCleaning: undefined as (() => void) | undefined,
  identities: [] as (readonly [number | undefined, number | undefined])[],
}))

vi.mock('./agent-walk.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./agent-walk.js')>()
  const spawnAgentScript: typeof actual.spawnAgentScript = async (script, args, options) => {
    hooks.identities.push([options.uid, options.gid])
    // The requested identity is recorded; this process can only spawn as itself.
    const own = {...options, uid: process.getuid?.(), gid: process.getgid?.()}
    const outcome = await actual.spawnAgentScript(script, args, own)
    if (args.length === 2) hooks.afterCleaning?.()
    return outcome
  }
  return {...actual, spawnAgentScript}
})

const logger: Logger = {info: () => undefined, warn: () => undefined, error: () => undefined}
const roots: string[] = []

afterEach(() => {
  hooks.afterCleaning = undefined
  hooks.identities.length = 0
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
})

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ws-dbrace-'))
  roots.push(root)
  mkdirSync(path.join(root, 'run'))
  const databasePath = path.join(root, 'run', 'opencode.db')
  const elsewhere = path.join(root, 'elsewhere.db')
  for (const file of [databasePath, elsewhere]) {
    const db = new DatabaseSync(file)
    db.exec('CREATE TABLE t (x)')
    db.close()
  }
  const store = createDatabaseStore({logger, baseDir: path.join(root, 'transfer'), uid: 4242, gid: 4343})
  const keep = async () => store.keep({runId: 'run-1', repository: 'a/b', databasePath, release: async () => undefined})
  return {root, databasePath, elsewhere, keep}
}

/** These tests start SQLite child processes, which is slow on a loaded or single-CPU machine. */
const SPAWN_TIMEOUT_MS = 30_000

describe('keeping a database the agent changes while it is prepared', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it.each([
    ['a symlink', symlinkSync],
    ['a hard link', linkSync],
  ])('does not offer %s put in its place after cleaning', async (_name, plant) => {
    const {databasePath, elsewhere, keep} = setup()
    hooks.afterCleaning = () => {
      rmSync(databasePath)
      plant(elsewhere, databasePath)
    }

    expect(await keep()).toEqual({available: false, reason: 'damaged'})
  })

  it('does not walk a directory put in its place after cleaning', async () => {
    const {root, databasePath, keep} = setup()
    hooks.afterCleaning = () => {
      rmSync(databasePath)
      mkdirSync(databasePath)
      writeFileSync(path.join(databasePath, 'inside'), 'the agent can still write here')
    }

    expect(await keep()).toEqual({available: false, reason: 'damaged'})

    // Left for the boot sweep, when no agent process exists.
    const [moved] = readdirSync(path.join(root, 'transfer'))
    expect(existsSync(path.join(root, 'transfer', moved as string, 'opencode.db', 'inside'))).toBe(true)
  })

  it('runs SQLite once, as the identity it was given, never in the service', async () => {
    const {keep} = setup()

    expect(await keep()).toMatchObject({available: true})

    // Cleaning and checking are one step.
    expect(hooks.identities).toEqual([[4242, 4343]])
  })
})
