/** What the run holder does with databases: start on an uploaded one, and hand one back after a stop that asks. */

import type {AddressInfo} from 'node:net'
import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime/workspace-v2'
import type {DatabaseStore} from './database-store.js'
import type {OpencodeRunsV2, OpencodeRunsV2Options} from './opencode-server-v2.js'
import type {Logger} from './types.js'

import {Buffer} from 'node:buffer'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {DatabaseSync} from 'node:sqlite'
import {buffer} from 'node:stream/consumers'

import {serve} from '@hono/node-server'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {createDatabaseStore} from './database-store.js'
import {createOpencodeRunsV2, prepareRunDatabase} from './opencode-server-v2.js'
import {createApp} from './server.js'

type StartServer = NonNullable<NonNullable<OpencodeRunsV2Options['deps']>['startServer']>

const logger: Logger = {info: () => undefined, warn: () => undefined, error: () => undefined}
const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function database(file: string): Buffer {
  const db = new DatabaseSync(file)
  db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY); INSERT OR IGNORE INTO kv VALUES ('kept')")
  db.close()
  return readFileSync(file)
}

interface Harness {
  readonly runs: OpencodeRunsV2
  readonly root: string
  /** Server requests and shutdowns, in order. */
  readonly events: string[]
  /** The database each server started on, or undefined for an empty directory. */
  readonly startedOn: (Buffer | undefined)[]
  readonly exit: () => void
  readonly dbBase: string
}

async function harness(
  options: {
    /** Answers the session routes. Default: one old session and 50 recent ones. */
    readonly sessions?: (pathname: string, init?: RequestInit) => Promise<Response>
    readonly databases?: (store: DatabaseStore) => DatabaseStore
    readonly pruneTimeoutMs?: number
    /** What a shutdown reports; anything but 0 is a server that had died when the stop reached it. */
    readonly exitCode?: number
    readonly onKeysRemoved?: () => void
  } = {},
): Promise<Harness> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ws-rundb-'))
  cleanups.push(() => rmSync(root, {recursive: true, force: true}))
  const reposRoot = path.join(root, 'repos')
  for (const name of ['widget', 'gadget']) mkdirSync(path.join(reposRoot, 'acme', name), {recursive: true})
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  const dbBase = path.join(root, 'db')
  const events: string[] = []
  const startedOn: (Buffer | undefined)[] = []
  let exit = (): void => undefined
  const now = Date.now()
  const listed = [now - 40 * 86_400_000, ...Array.from({length: 50}, () => now)].map((updated, index) => ({
    id: `ses_${index}`,
    projectID: 'prj_1',
    location: {directory: '/w'},
    title: 't',
    time: {created: updated, updated},
  }))
  const sessions =
    options.sessions ??
    (async (pathname: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return new Response(null, {status: 204})
      return Response.json({data: pathname.includes('archived=true') ? [] : listed})
    })

  const startServer: StartServer = async startOptions => {
    const file = startOptions.env?.OPENCODE_DB as string
    startedOn.push(existsSync(file) ? readFileSync(file) : undefined)
    database(file)
    let resolveExit: () => void = () => undefined
    const exited = new Promise<{code: number; signal: null}>(resolve => {
      resolveExit = () => resolve({code: 0, signal: null})
    })
    exit = resolveExit
    const handle: OpenCodeV2ServerHandle = {
      url: 'http://127.0.0.1:1',
      pid: 1,
      directory: startOptions.directory,
      fetch: async (pathname, init) => {
        if (pathname === '/api/session/active') return Response.json({data: {}})
        if (pathname === '/api/agent') {
          return Response.json({
            data: [{id: 'build', permissions: [{action: 'external_directory', resource: '*', effect: 'ask'}]}],
          })
        }
        events.push(`${init?.method ?? 'GET'} ${pathname.split('?')[0]}`)
        return sessions(pathname, init)
      },
      authorizationHeader: () => 'Basic x',
      exited,
      registerOwnedSession: () => undefined,
      shutdown: async () => {
        events.push('shutdown')
        resolveExit()
        return {
          interrupts: {stopped: [], notRunning: [], unconfirmed: []},
          exit: {outcome: 'graceful', code: options.exitCode ?? 0, signal: null},
        }
      },
      endStdin: async () => undefined,
    }
    return {success: true, data: handle}
  }

  const store = createDatabaseStore({logger, baseDir: path.join(root, 'transfer'), uid, gid})
  const runs = createOpencodeRunsV2({
    rootDir: reposRoot,
    logger,
    statusRef: {status: 'starting'},
    ...(options.pruneTimeoutMs === undefined ? {} : {pruneTimeoutMs: options.pruneTimeoutMs}),
    deps: {
      startServer,
      verifyRules: async () => ({success: true, data: {checkedAgents: ['build']}}),
      prepareDatabase: async () => prepareRunDatabase({baseDir: dbBase, uid, gid}),
      clearLeftovers: async () => undefined,
      readAuthBlob: () => null,
      readSpawnConfig: () => ({authenticatedProviders: []}),
      prepareKeyFiles: async () => ({
        success: true,
        data: {keyFiles: {}, remove: async () => options.onKeysRemoved?.()},
      }),
      resolveBundledSkillsDirs: async () => [],
      databases: options.databases?.(store) ?? store,
    },
  })
  await runs.open()
  cleanups.push(async () => runs.close())
  return {runs, root, events, startedOn, exit: () => exit(), dbBase}
}

const widget = (runId: string) => ({owner: 'acme', repo: 'widget', runId})
const keepDatabase = {keepDatabase: true}

/** A run whose server has died and been noticed. */
async function died(h: Harness): Promise<void> {
  await h.runs.start(widget('run-1'))
  h.exit()
  await vi.waitFor(() => expect(h.runs.target('run-1').kind).toBe('exited'))
}

async function upload(h: Harness, runId: string, bytes: Buffer): Promise<void> {
  const body = (async function* () {
    yield bytes
  })()
  expect(await h.runs.databases.receive(runId, body, bytes.length)).toEqual({ok: true, size: bytes.length})
}

async function downloaded(h: Harness, runId: string): Promise<Buffer | undefined> {
  const opened = await h.runs.databases.open(runId)
  return opened === undefined ? undefined : buffer(opened.stream)
}

const hang = async (_pathname: string, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)))

/** These tests start SQLite child processes, which is slow on a loaded or single-CPU machine. */
const SPAWN_TIMEOUT_MS = 30_000

describe('stopping a run and keeping its database', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it('prunes while the server is up, stops it, then offers the database and removes the run files', async () => {
    // #given a run with one session past retention
    const h = await harness()
    await h.runs.start(widget('run-1'))

    // #when
    const result = await h.runs.stop('run-1', keepDatabase)

    // #then
    expect(h.events).toEqual(['GET /api/session', 'GET /api/session', 'DELETE /api/session/ses_0', 'shutdown'])
    const bytes = await downloaded(h, 'run-1')
    expect(result).toEqual({ok: true, server: 'stopped', database: {available: true, size: bytes?.length}})
    expect(readdirSync(h.dbBase)).toEqual([])
  })

  it('answers a repeat of the stop with the same database', async () => {
    const h = await harness()
    await h.runs.start(widget('run-1'))
    const first = await h.runs.stop('run-1', keepDatabase)

    const again = await h.runs.stop('run-1', keepDatabase)

    expect(again).toEqual({...first, server: 'none'})
  })

  it.each([
    ['fails', {sessions: async () => Promise.reject(new Error('unreachable'))}],
    ['does not answer', {sessions: hang, pruneTimeoutMs: 100}],
  ])('keeps the database when pruning %s', async (_name, options) => {
    const h = await harness(options)
    await h.runs.start(widget('run-1'))

    expect(await h.runs.stop('run-1', keepDatabase)).toMatchObject({database: {available: true}})
  })

  it('answers a stop that does not ask once pruning’s bound ends, and removes what would have been kept', async () => {
    // #given a stop that keeps the database, held up in pruning
    const h = await harness({sessions: hang, pruneTimeoutMs: 200})
    await h.runs.start(widget('run-1'))
    const keeping = h.runs.stop('run-1', keepDatabase)

    // #when recovery or a forced release stops the same run
    const plain = await h.runs.stop('run-1')

    // #then it gets the usual answer, and nothing is left of the run
    expect(plain).toEqual({ok: true, server: 'stopped'})
    expect(await keeping).toMatchObject({database: {available: false, reason: 'missing'}})
    expect(await downloaded(h, 'run-1')).toBeUndefined()
  })

  it('does not make a stop that does not ask wait for the database to be prepared', async () => {
    const h = await harness({
      databases: store => ({
        ...store,
        keep: async () => new Promise(() => undefined),
        offer: async () => new Promise(() => undefined),
      }),
    })
    await h.runs.start(widget('run-1'))
    const keeping = h.runs.stop('run-1', keepDatabase)

    expect(await h.runs.stop('run-1')).toEqual({ok: true, server: 'stopped'})
    // and the repository is free once the process is gone
    expect(await h.runs.start(widget('run-2'))).toEqual({ok: true})
    // eslint-disable-next-line no-void
    void keeping
  })

  it('deletes everything when the stop does not ask', async () => {
    const h = await harness()
    await h.runs.start(widget('run-1'))

    const result = await h.runs.stop('run-1')

    expect(result).toEqual({ok: true, server: 'stopped'})
    expect(h.events).toEqual(['shutdown'])
    expect(readdirSync(h.dbBase)).toEqual([])
    expect(await h.runs.stop('run-1', keepDatabase)).toMatchObject({database: {available: false, reason: 'missing'}})
  })

  it('removes a kept database when a stop does not ask for it', async () => {
    const h = await harness()
    await h.runs.start(widget('run-1'))
    await h.runs.stop('run-1', keepDatabase)
    expect(await downloaded(h, 'run-1')).toBeDefined()

    expect(await h.runs.stop('run-1')).toEqual({ok: true, server: 'none'})

    expect(await downloaded(h, 'run-1')).toBeUndefined()
    expect(readdirSync(path.join(h.root, 'transfer'))).toEqual([])
  })

  it('offers the database of a server that the stop finds dead', async () => {
    const h = await harness({exitCode: 1})
    await h.runs.start(widget('run-1'))

    const result = await h.runs.stop('run-1', keepDatabase)

    const bytes = await downloaded(h, 'run-1')
    expect(result).toEqual({ok: true, server: 'exited', database: {available: true, size: bytes?.length}})
  })

  it('offers the database of a server that died on its own, without pruning', async () => {
    const h = await harness()
    await died(h)

    const result = await h.runs.stop('run-1', keepDatabase)

    const bytes = await downloaded(h, 'run-1')
    expect(result).toEqual({ok: true, server: 'exited', database: {available: true, size: bytes?.length}})
    // There is no server to ask: nothing is listed, deleted or shut down.
    expect(h.events).toEqual([])
    expect(readdirSync(h.dbBase)).toEqual([])
  })

  it('removes the key files as soon as a server dies, and leaves the database', async () => {
    let removed = 0
    const h = await harness({onKeysRemoved: () => (removed += 1)})

    await died(h)

    await vi.waitFor(() => expect(removed).toBe(1))
    expect(readdirSync(h.dbBase)).toHaveLength(1)
    await h.runs.stop('run-1', keepDatabase)
    expect(removed).toBe(1)
  })

  it('removes a dead server’s database at a stop that does not ask for it', async () => {
    const h = await harness()
    await died(h)

    expect(await h.runs.stop('run-1')).toEqual({ok: true, server: 'exited'})

    expect(readdirSync(h.dbBase)).toEqual([])
    expect(await downloaded(h, 'run-1')).toBeUndefined()
  })

  it('removes a database nobody downloaded at the next start for its repository only', async () => {
    const h = await harness()
    await h.runs.start(widget('run-1'))
    await h.runs.stop('run-1', keepDatabase)

    await h.runs.start({owner: 'acme', repo: 'gadget', runId: 'run-g'})
    expect(await downloaded(h, 'run-1')).toBeDefined()
    await h.runs.start(widget('run-2'))

    expect(await downloaded(h, 'run-1')).toBeUndefined()
  })

  it('removes the key files before the database is prepared, not after', async () => {
    // #given a database another connection has locked, so that preparing it waits
    let removed = 0
    const h = await harness({onKeysRemoved: () => (removed += 1)})
    await h.runs.start(widget('run-1'))
    const [directory] = readdirSync(h.dbBase)
    const holder = new DatabaseSync(path.join(h.dbBase, directory as string, 'opencode.db'))
    holder.exec('BEGIN EXCLUSIVE')
    let answered = false
    const keeping = h.runs.stop('run-1', keepDatabase).then(() => (answered = true))

    // #then they are gone while the stop still waits for the database
    await vi.waitFor(() => expect(removed).toBe(1))
    expect(answered).toBe(false)
    holder.close()
    await keeping
  })

  it('removes a dead server’s database when the next run takes the repository', async () => {
    const h = await harness()
    await died(h)
    const [dead] = readdirSync(h.dbBase)

    expect(await h.runs.start(widget('run-2'))).toEqual({ok: true})

    await vi.waitFor(() => expect(readdirSync(h.dbBase)).not.toContain(dead))
  })

  it('shuts down without waiting for a database being prepared', async () => {
    const h = await harness({sessions: hang, pruneTimeoutMs: 600_000})
    await h.runs.start(widget('run-1'))
    const keeping = h.runs.stop('run-1', keepDatabase)

    await h.runs.close()

    // nothing is prepared at all, and the answer says the service is closing
    expect(await keeping).toEqual({
      ok: true,
      server: 'stopped',
      database: {available: false, reason: 'missing'},
      shuttingDown: true,
    })
  })

  it('shuts down without waiting for a database already being prepared', async () => {
    // #given a database another connection has locked, so that cleaning it waits
    const h = await harness()
    await h.runs.start(widget('run-1'))
    const [directory] = readdirSync(h.dbBase)
    const holder = new DatabaseSync(path.join(h.dbBase, directory as string, 'opencode.db'))
    holder.exec('BEGIN EXCLUSIVE')
    const keeping = h.runs.stop('run-1', keepDatabase)
    await h.runs.stop('run-1')

    // #when
    const started = Date.now()
    await h.runs.close()
    const result = await keeping

    // #then
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result).toMatchObject({database: {available: false}})
    holder.close()
  })
})

describe('starting a run on an uploaded database', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it('starts the server on it', async () => {
    const h = await harness()
    const bytes = database(path.join(h.root, 'source.db'))
    await upload(h, 'run-1', bytes)

    expect(await h.runs.start({...widget('run-1'), database: true})).toEqual({ok: true})

    expect(h.startedOn).toEqual([bytes])
  })

  it('begins empty without one, and after an upload that was cut off', async () => {
    const h = await harness()
    const body = (async function* () {
      yield Buffer.from('half')
    })()
    expect(await h.runs.databases.receive('run-1', body, 100)).toEqual({ok: false, error: 'length-mismatch'})

    expect(await h.runs.start(widget('run-1'))).toEqual({ok: true})

    expect(h.startedOn).toEqual([undefined])
  })

  it('refuses a start that expects one when there is none, before any server, and leaves nothing', async () => {
    // #given an upload the service no longer has, as after a restart between upload and start
    const h = await harness()

    // #when
    const result = await h.runs.start({...widget('run-1'), database: true})

    // #then
    expect(result).toEqual({ok: false, error: 'database-missing'})
    expect(h.startedOn).toEqual([])
    expect(readdirSync(h.dbBase)).toEqual([])
  })

  it('refuses a damaged one with its own failure, before any server, and leaves nothing', async () => {
    const h = await harness()
    await upload(h, 'run-1', Buffer.from('not a database at all, only text. '.repeat(40)))

    expect(await h.runs.start(widget('run-1'))).toEqual({ok: false, error: 'database-damaged'})

    expect(h.startedOn).toEqual([])
    expect(readdirSync(h.dbBase)).toEqual([])
  })

  it('drops an upload whose run is stopped before it starts', async () => {
    const h = await harness()
    writeFileSync(path.join(h.root, 'marker'), '')
    await upload(h, 'run-1', Buffer.from('bytes'))

    await h.runs.stop('run-1')

    expect(readdirSync(path.join(h.root, 'transfer'))).toEqual([])
  })

  it('refuses an upload once shutting down', async () => {
    const h = await harness()
    await h.runs.close()

    expect(await h.runs.databases.receive('run-1', (async function* () {})(), 1)).toEqual({
      ok: false,
      error: 'not-ready',
    })
  })
})

async function listen(h: Harness): Promise<string> {
  const app = createApp({opencodeRuns: h.runs, auth: {kind: 'disabled-for-tests'}})
  const server = serve({fetch: app.fetch, port: 0, hostname: '127.0.0.1'})
  await new Promise(resolve => server.once('listening', resolve))
  cleanups.push(async () => {
    if ('closeAllConnections' in server) server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Sends half of a declared body, then drops the connection. */
async function sendHalf(url: string): Promise<void> {
  const request = http.request(url, {method: 'PUT', headers: {'content-length': '200000'}})
  request.on('error', () => undefined)
  await new Promise<void>(resolve => request.write(Buffer.alloc(100_000, 1), () => resolve()))
  await new Promise(resolve => setTimeout(resolve, 100))
  request.destroy()
}

describe('the database routes over a real listener', {timeout: SPAWN_TIMEOUT_MS}, () => {
  it('never uses an upload that was cut off: the start that follows begins empty', async () => {
    const h = await harness()
    const base = await listen(h)

    await sendHalf(`${base}/opencode/database/run-1`)
    await vi.waitFor(() => expect(readdirSync(path.join(h.root, 'transfer'))).toEqual([]))
    expect(await h.runs.start(widget('run-1'))).toEqual({ok: true})

    expect(h.startedOn).toEqual([undefined])
  })

  it('takes an upload and gives the kept database back, again after a cut-off download', async () => {
    const h = await harness()
    const base = await listen(h)
    const source = path.join(h.root, 'source.db')
    const db = new DatabaseSync(source)
    db.exec('CREATE TABLE blobs (value BLOB); INSERT INTO blobs VALUES (zeroblob(5000000))')
    db.close()
    const bytes = readFileSync(source)

    const uploaded = await fetch(`${base}/opencode/database/run-1`, {method: 'PUT', body: bytes})
    expect(await h.runs.start({...widget('run-1'), database: true})).toEqual({ok: true})
    await h.runs.stop('run-1', keepDatabase)
    const cutOff = await fetch(`${base}/opencode/database/run-1`)
    await cutOff.body?.cancel()
    const download = await fetch(`${base}/opencode/database/run-1`)

    expect(uploaded.status).toBe(200)
    expect(h.startedOn).toEqual([bytes])
    const received = Buffer.from(await download.arrayBuffer())
    expect(received).toHaveLength(Number(download.headers.get('content-length')))
    expect(received.length).toBeGreaterThan(5_000_000)
  })
})
