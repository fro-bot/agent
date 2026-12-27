import type {DatabaseStore, DatabaseStoreOptions} from './database-store.js'
import type {Logger} from './types.js'

import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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

const logger: Logger = {info: () => undefined, warn: () => undefined, error: () => undefined}
const roots: string[] = []
const stores: DatabaseStore[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
})

function setup(options: Partial<DatabaseStoreOptions> = {}): {root: string; base: string; store: DatabaseStore} {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ws-dbstore-'))
  roots.push(root)
  const base = path.join(root, 'transfer')
  const store = createDatabaseStore({
    logger,
    baseDir: base,
    uid: process.getuid?.(),
    gid: process.getgid?.(),
    ...options,
  })
  stores.push(store)
  return {root, base, store}
}

/** A run directory holding a database shaped like the parts of OpenCode's that are cleaned. */
function runDatabase(root: string, name = 'run'): string {
  const directory = path.join(root, name)
  mkdirSync(directory)
  const dbPath = path.join(directory, 'opencode.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_suspended INTEGER, resume_attempts INTEGER NOT NULL DEFAULT 0,
      doorbell INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE session_inbox (id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
    CREATE TABLE job (notification_id TEXT PRIMARY KEY);
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO session_v2 VALUES ('ses_a', 123, 2, 1);
    INSERT INTO session_inbox VALUES ('msg_1', 'ses_a');
    INSERT INTO job VALUES ('ntf_1');
    INSERT INTO kv VALUES ('job.background/1', '{}'), ('other', '{}');
  `)
  db.close()
  return dbPath
}

function rows(bytes: Buffer, root: string): Record<string, unknown> {
  const file = path.join(root, 'inspect.db')
  writeFileSync(file, bytes)
  const db = new DatabaseSync(file)
  try {
    return {
      sessions: db
        .prepare('SELECT time_suspended, resume_attempts, doorbell FROM session_v2')
        .all()
        .map(row => ({...row})),
      inbox: db.prepare('SELECT id FROM session_inbox').all().length,
      job: db.prepare('SELECT notification_id FROM job').all().length,
      kv: db
        .prepare('SELECT key FROM kv')
        .all()
        .map(row => row.key),
    }
  } finally {
    db.close()
  }
}

async function* chunks(...parts: readonly Buffer[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield part
}

async function upload(store: DatabaseStore, runId: string, bytes: Buffer): Promise<void> {
  expect(await store.receive(runId, chunks(bytes), bytes.length)).toEqual({ok: true, size: bytes.length})
}

async function keep(store: DatabaseStore, dbPath: string, runId = 'run-1', repository = 'acme/widget') {
  return store.keep({runId, repository, databasePath: dbPath, release: async () => undefined})
}

async function download(store: DatabaseStore, runId = 'run-1'): Promise<Buffer | undefined> {
  const opened = await store.open(runId)
  if (opened === undefined) return undefined
  const bytes = await buffer(opened.stream)
  expect(bytes).toHaveLength(opened.size)
  return bytes
}

/** Every file below the transfer directory. */
function transferFiles(base: string): string[] {
  if (!existsSync(base)) return []
  return readdirSync(base, {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
}

/** These tests start SQLite child processes, which is slow on a loaded or single-CPU machine. */
const SPAWN_TIMEOUT_MS = 30_000

describe('an uploaded database', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it('is what the run starts on, once, and leaves nothing behind', async () => {
    // #given a complete upload
    const {root, base, store} = setup()
    const bytes = readFileSync(runDatabase(root, 'source'))
    await upload(store, 'run-1', bytes)
    const target = path.join(root, 'opencode.db')

    // #when the run starts
    const first = await store.restore('run-1', target)

    // #then the database is in place, without what a server would resume or deliver, and the upload is gone
    expect(first).toBe('restored')
    expect(rows(readFileSync(target), root)).toEqual({
      sessions: [{time_suspended: null, resume_attempts: 0, doorbell: 0}],
      inbox: 0,
      job: 0,
      kv: ['other'],
    })
    expect(transferFiles(base)).toEqual([])
    expect(await store.restore('run-1', path.join(root, 'again.db'))).toBe('none')
  })

  it.each([
    ['ends early', async () => chunks(Buffer.from('half'))],
    ['is longer than declared', async () => chunks(Buffer.alloc(20))],
    [
      'breaks off',
      async () =>
        (async function* () {
          yield Buffer.from('half')
          throw new Error('aborted')
        })(),
    ],
  ])('is never used when the body %s', async (_name, body) => {
    // #given an upload that does not arrive whole
    const {root, base, store} = setup()

    // #when
    const result = await store.receive('run-1', await body(), 10)

    // #then it is refused, removed, and the start begins empty
    expect(result).toEqual({ok: false, error: 'length-mismatch'})
    expect(transferFiles(base)).toEqual([])
    expect(await store.restore('run-1', path.join(root, 'opencode.db'))).toBe('none')
  })

  it('is refused over the size limit without being written', async () => {
    const {base, store} = setup({maxBytes: 8})

    expect(await store.receive('run-1', chunks(Buffer.alloc(9)), 9)).toEqual({ok: false, error: 'too-large'})
    expect(transferFiles(base)).toEqual([])
  })

  it.each([
    ['is not a database', Buffer.from('not a database at all, only text. '.repeat(40))],
    ['has overwritten pages', undefined],
  ])('is reported as damaged when it %s', async (_name, garbage) => {
    const {root, store} = setup()
    const source = runDatabase(root, 'source')
    const bytes = garbage ?? Buffer.from(readFileSync(source)).fill(0x41, 4096)
    await upload(store, 'run-1', bytes)

    expect(await store.restore('run-1', path.join(root, 'opencode.db'))).toBe('damaged')
  })

  it('is removed by a later upload once no start has claimed it in time, and a fresh one stays', async () => {
    // #given two uploads nothing has claimed, one of them six minutes old when a third arrives
    vi.useFakeTimers({toFake: ['Date']})
    const {root, store} = setup()
    await upload(store, 'run-old', Buffer.from('old'))
    vi.setSystemTime(Date.now() + 4 * 60_000)
    await upload(store, 'run-fresh', Buffer.from('fresh'))
    vi.setSystemTime(Date.now() + 2 * 60_000)

    // #when
    await upload(store, 'run-new', Buffer.from('new'))

    // #then
    expect(await store.restore('run-old', path.join(root, 'old.db'))).toBe('none')
    expect(await store.restore('run-fresh', path.join(root, 'fresh.db'))).not.toBe('none')
    expect(await store.restore('run-new', path.join(root, 'new.db'))).not.toBe('none')
  })

  it('is not reported as damaged when it only cannot be cleaned: the restore fails', async () => {
    const {root, store} = setup()
    const source = runDatabase(root, 'source')
    const db = new DatabaseSync(source)
    db.exec("CREATE TRIGGER keep_jobs BEFORE DELETE ON job BEGIN SELECT RAISE(ABORT, 'no'); END")
    db.close()
    await upload(store, 'run-1', readFileSync(source))

    await expect(store.restore('run-1', path.join(root, 'opencode.db'))).rejects.toThrow('could not be checked')
  })

  it('is removed when its run is removed', async () => {
    const {base, store} = setup()
    await upload(store, 'run-1', Buffer.from('bytes'))

    await store.remove('run-1')

    expect(transferFiles(base)).toEqual([])
  })
})

describe('keeping a stopped run’s database', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it('hands back a copy without claims, unread messages, wake flags or jobs, and releases the run files', async () => {
    // #given a stopped database with all of them
    const {root, store} = setup()
    const dbPath = runDatabase(root)
    const release = vi.fn(async () => undefined)

    // #when
    const offer = await store.keep({runId: 'run-1', repository: 'acme/widget', databasePath: dbPath, release})

    // #then
    const bytes = await download(store)
    expect(offer).toEqual({available: true, size: bytes?.length})
    expect(release).toHaveBeenCalledTimes(1)
    expect(rows(bytes as Buffer, root)).toEqual({
      sessions: [{time_suspended: null, resume_attempts: 0, doorbell: 0}],
      inbox: 0,
      job: 0,
      kv: ['other'],
    })
  })

  it('accepts a database without the tables it cleans', async () => {
    const {root, store} = setup()
    const dbPath = path.join(root, 'opencode.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE something (x)')
    db.close()

    expect(await keep(store, dbPath)).toMatchObject({available: true})
  })

  it('keeps the database where no other user can reach it', async () => {
    const {root, base, store} = setup()

    await keep(store, runDatabase(root))

    for (const name of readdirSync(base)) expect(statSync(path.join(base, name)).mode & 0o077).toBe(0)
  })

  it('serves the checked bytes even if the run directory changes afterwards', async () => {
    const {root, store} = setup()
    const dbPath = runDatabase(root)
    await keep(store, dbPath)

    writeFileSync(dbPath, 'replaced by the agent')

    expect((await download(store))?.subarray(0, 15).toString()).toBe('SQLite format 3')
  })

  it.each([
    ['a symlink', (dbPath: string, elsewhere: string) => symlinkSync(elsewhere, dbPath)],
    ['a hard link', (dbPath: string, elsewhere: string) => linkSync(elsewhere, dbPath)],
    ['a directory', (dbPath: string) => mkdirSync(dbPath)],
    ['a FIFO', (dbPath: string) => execFileSync('mkfifo', [dbPath])],
  ])('refuses %s in place of the database, and leaves the other file alone', async (_name, plant) => {
    // #given the agent put something else where the database was
    const {root, store} = setup()
    const elsewhere = runDatabase(root, 'elsewhere')
    const before = readFileSync(elsewhere)
    const directory = path.join(root, 'run')
    mkdirSync(directory)
    const dbPath = path.join(directory, 'opencode.db')
    plant(dbPath, elsewhere)

    // #when
    const offer = await keep(store, dbPath)

    // #then
    expect(offer).toEqual({available: false, reason: 'damaged'})
    expect(await store.open('run-1')).toBeUndefined()
    expect(readFileSync(elsewhere)).toEqual(before)
  })

  it('reports nothing there when the run left no database', async () => {
    const {root, store} = setup()

    expect(await keep(store, path.join(root, 'opencode.db'))).toEqual({available: false, reason: 'missing'})
    expect(await store.offer('run-never-kept')).toEqual({available: false, reason: 'missing'})
  })

  it('reports a damaged database', async () => {
    const {root, store} = setup()
    const dbPath = path.join(root, 'opencode.db')
    writeFileSync(dbPath, 'not a database at all, only text. '.repeat(40))

    expect(await keep(store, dbPath)).toEqual({available: false, reason: 'damaged'})
  })

  it('offers nothing while a write-ahead log is left over', async () => {
    // #given another connection that keeps the log from being checkpointed away
    const {root, store} = setup()
    const dbPath = runDatabase(root)
    const holder = new DatabaseSync(dbPath)
    holder.exec("INSERT INTO kv VALUES ('late', '{}')")
    try {
      expect(await keep(store, dbPath)).toEqual({available: false, reason: 'not-clean'})
    } finally {
      holder.close()
    }
  })

  it('refuses a database over the size limit', async () => {
    const {root, base, store} = setup({maxBytes: 1024})

    expect(await keep(store, runDatabase(root))).toEqual({available: false, reason: 'too-large'})
    expect(transferFiles(base)).toEqual([])
  })

  it('serves a download again after one was cut off, until it is removed', async () => {
    // #given a kept database and a download that stopped part way
    const {root, base, store} = setup()
    await keep(store, runDatabase(root))
    const first = await store.open('run-1')
    first?.stream.destroy()

    // #when
    const bytes = await download(store)

    // #then
    expect(bytes?.length).toBeGreaterThan(0)
    await store.remove('run-1')
    expect(await download(store)).toBeUndefined()
    expect(transferFiles(base)).toEqual([])
  })

  it('keeps two repositories apart, also when they transfer at once', async () => {
    const {root, store} = setup()
    const marked = (name: string): string => {
      const dbPath = runDatabase(root, name)
      const db = new DatabaseSync(dbPath)
      db.prepare('INSERT INTO kv VALUES (?, NULL)').run(`marker-${name}`)
      db.close()
      return dbPath
    }
    const incoming = Buffer.alloc(300_000, 7)

    await Promise.all([
      keep(store, marked('widget'), 'run-w', 'acme/widget'),
      keep(store, marked('gadget'), 'run-g', 'acme/gadget'),
      upload(store, 'run-u', incoming),
    ])

    for (const [runId, own, other] of [
      ['run-w', 'marker-widget', 'marker-gadget'],
      ['run-g', 'marker-gadget', 'marker-widget'],
    ] as const) {
      const bytes = await download(store, runId)
      expect([bytes?.includes(own), bytes?.includes(other)]).toEqual([true, false])
    }
    await store.removeRepository('acme/widget')
    expect(await download(store, 'run-w')).toBeUndefined()
    expect(await download(store, 'run-g')).toBeDefined()
    expect(await store.restore('run-u', path.join(root, 'opencode.db'))).not.toBe('none')
  })

  it('does not hold up a shutdown', async () => {
    const {root, store} = setup()
    const offered = keep(store, runDatabase(root))

    store.close()

    expect(await offered).toEqual({available: false, reason: 'not-clean'})
  })
})
