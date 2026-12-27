/**
 * What the agent could do between the steps of keeping a database. The child process that runs SQLite is wrapped, so
 * the test can act as soon as cleaning has finished.
 */

import type {Readable} from 'node:stream'
import type {Logger} from './types.js'

import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {DatabaseSync} from 'node:sqlite'
import {buffer} from 'node:stream/consumers'

import {afterEach, describe, expect, it, vi} from 'vitest'

import {createDatabaseStore} from './database-store.js'

const hooks = vi.hoisted(() => ({
  afterCleaning: undefined as (() => void) | undefined,
  identities: [] as (readonly [number | undefined, number | undefined])[],
  /** The permissions of each file SQLite was given, as it was given it. */
  seen: [] as {file: number; directory: number; base: number}[],
}))

vi.mock('./agent-walk.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./agent-walk.js')>()
  const fs = await import('node:fs')
  const paths = await import('node:path')
  const mode = (target: string): number => fs.statSync(target).mode & 0o777
  const spawnAgentScript: typeof actual.spawnAgentScript = async (script, args, options) => {
    hooks.identities.push([options.uid, options.gid])
    const [file = ''] = args
    hooks.seen.push({
      file: mode(file),
      directory: mode(paths.dirname(file)),
      base: mode(paths.dirname(paths.dirname(file))),
    })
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
  hooks.seen.length = 0
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
})

function setup(identity: {readonly uid: number; readonly gid: number} = {uid: 4242, gid: 4343}) {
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
  const store = createDatabaseStore({logger, baseDir: path.join(root, 'transfer'), ...identity})
  const keep = async () => store.keep({runId: 'run-1', repository: 'a/b', databasePath, release: async () => undefined})
  return {root, databasePath, elsewhere, keep, store}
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

  it('checks the file that is offered: a damaged one put in its place after cleaning is refused', async () => {
    const {databasePath, keep} = setup()
    hooks.afterCleaning = () => {
      rmSync(databasePath)
      writeFileSync(databasePath, 'not a database at all, only text. '.repeat(40))
    }

    expect(await keep()).toEqual({available: false, reason: 'damaged'})
  })

  it('gives the next server no leftover work, also from a database swapped in after cleaning', async () => {
    // #given a valid database with an unread message and a job, put in place of the cleaned one. A restore hands the
    // file over to the identity it was given, so this one has to be the test's own
    const {root, databasePath, keep, store} = setup({uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0})
    hooks.afterCleaning = () => {
      rmSync(databasePath)
      const db = new DatabaseSync(databasePath)
      db.exec(`
        CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_suspended INTEGER, resume_attempts INTEGER, doorbell INTEGER);
        CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
        CREATE TABLE job (notification_id TEXT PRIMARY KEY);
        INSERT INTO session_v2 VALUES ('ses_a', NULL, 0, 0), ('ses_b', NULL, 0, 0);
        INSERT INTO session_inbox VALUES ('msg_1', 'ses_a');
        INSERT INTO job VALUES ('ntf_1');
      `)
      db.close()
    }

    // #when it goes the whole way: kept, downloaded, uploaded and restored for the next run
    expect(await keep()).toMatchObject({available: true})
    const opened = await store.open('run-1')
    const bytes = await buffer(opened?.stream as Readable)
    const body = (async function* () {
      yield bytes
    })()
    expect(await store.receive('run-2', body, bytes.length)).toMatchObject({ok: true})
    const restored = path.join(root, 'run', 'restored.db')
    expect(await store.restore('run-2', restored)).toBe('restored')

    // #then
    const db = new DatabaseSync(restored)
    const count = (table: string): unknown => db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n
    expect([count('session_inbox'), count('job')]).toEqual([0, 0])
    expect(
      db
        .prepare('SELECT id FROM session_v2 ORDER BY id')
        .all()
        .map(row => row.id),
    ).toEqual(['ses_a', 'ses_b'])
    db.close()
  })

  it('checks a read-only file the agent can reach but not list, replace or write', async () => {
    const {root, keep} = setup()

    expect(await keep()).toMatchObject({available: true})

    // The second step is the check. These modes are what let another uid open the file and do nothing else to it.
    const [, checked] = hooks.seen
    expect(checked).toEqual({file: 0o444, directory: 0o711, base: 0o711})
    const [kept] = readdirSync(path.join(root, 'transfer'))
    expect(statSync(path.join(root, 'transfer', kept as string)).mode & 0o777).toBe(0o700)
  })

  it('runs both SQLite steps as the identity it was given, never in the service', async () => {
    const {keep} = setup()

    expect(await keep()).toMatchObject({available: true})

    expect(hooks.identities).toEqual([
      [4242, 4343],
      [4242, 4343],
    ])
  })
})
