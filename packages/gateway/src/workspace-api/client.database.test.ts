/** The database calls, against a real local HTTP server: what they stream is what the other side gets. */

import type {IncomingMessage, ServerResponse} from 'node:http'
import type {AddressInfo} from 'node:net'

import {Buffer} from 'node:buffer'
import {existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {buffer} from 'node:stream/consumers'
import {gzipSync} from 'node:zlib'

import {MAX_SESSION_DATABASE_BYTES} from '@fro-bot/runtime'
import {afterEach, describe, expect, it} from 'vitest'

import {createWorkspaceClient, type WorkspaceClient} from './client.js'

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface Fake {
  readonly client: WorkspaceClient
  readonly dir: string
  readonly requests: string[]
}

async function workspace(handle: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>): Promise<Fake> {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    // eslint-disable-next-line no-void
    void handle(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-db-'))
  cleanups.push(async () => {
    rmSync(dir, {recursive: true, force: true})
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const {port} = server.address() as AddressInfo
  return {client: createWorkspaceClient({baseUrl: `http://127.0.0.1:${port}`, token: 't'}), dir, requests}
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, {'content-type': 'application/json'}).end(JSON.stringify(body))
}

describe('uploadOpencodeDatabase', () => {
  it('streams the file with its length', async () => {
    const received: {length?: string; bytes?: Buffer} = {}
    const fake = await workspace(async (req, res) => {
      received.length = req.headers['content-length']
      received.bytes = await buffer(req)
      json(res, 200, {ok: true, size: received.bytes.length})
    })
    const file = path.join(fake.dir, 'opencode.db')
    writeFileSync(file, Buffer.alloc(3_000_000, 3))

    const result = await fake.client.uploadOpencodeDatabase('run-1', file)

    expect(result).toEqual({success: true, data: undefined})
    expect(fake.requests).toEqual(['PUT /opencode/database/run-1 Bearer t'])
    expect(received.length).toBe('3000000')
    expect(received.bytes).toEqual(readFileSync(file))
  })

  it('refuses a file over the limit without sending it', async () => {
    const fake = await workspace((_req, res) => json(res, 200, {ok: true}))
    const file = path.join(fake.dir, 'opencode.db')
    writeFileSync(file, '')
    truncateSync(file, MAX_SESSION_DATABASE_BYTES + 1)

    expect(await fake.client.uploadOpencodeDatabase('run-1', file)).toEqual({
      success: false,
      error: {kind: 'too-large'},
    })
    expect(fake.requests).toEqual([])
  })

  it.each([
    [413, {kind: 'too-large'}],
    [400, {kind: 'transfer-failed', reason: 'http 400'}],
  ])('reports a refusal with status %i', async (status, error) => {
    const fake = await workspace(async (req, res) => {
      await buffer(req)
      json(res, status, {ok: false})
    })
    const file = path.join(fake.dir, 'opencode.db')
    writeFileSync(file, 'bytes')

    expect(await fake.client.uploadOpencodeDatabase('run-1', file)).toEqual({success: false, error})
  })

  it('reports a file it cannot read', async () => {
    const fake = await workspace((_req, res) => json(res, 200, {ok: true}))

    const result = await fake.client.uploadOpencodeDatabase('run-1', path.join(fake.dir, 'absent.db'))

    expect(result).toEqual({success: false, error: {kind: 'transfer-failed', reason: 'ENOENT'}})
  })
})

describe('downloadOpencodeDatabase', () => {
  const bytes = Buffer.alloc(2_000_000, 5)
  const headers = {'content-type': 'application/octet-stream', 'content-length': String(bytes.length)}

  it('writes the file, checks its length and then removes the remote copy', async () => {
    const fake = await workspace((req, res) => {
      if (req.method === 'POST') return json(res, 200, {ok: true, server: 'none'})
      res.writeHead(200, headers).end(bytes)
    })
    const file = path.join(fake.dir, 'opencode.db')

    const result = await fake.client.downloadOpencodeDatabase('run-1', file)

    expect(result).toEqual({success: true, data: bytes.length})
    expect(readFileSync(file)).toEqual(bytes)
    expect(fake.requests).toEqual(['GET /opencode/database/run-1 Bearer t', 'POST /opencode/stop Bearer t'])
  })

  it('leaves nothing and removes nothing when cut off, and can be repeated', async () => {
    let attempts = 0
    const fake = await workspace((req, res) => {
      if (req.method === 'POST') return json(res, 200, {ok: true, server: 'none'})
      attempts += 1
      res.writeHead(200, headers)
      if (attempts > 1) res.end(bytes)
      else res.write(bytes.subarray(0, 1000), () => res.destroy())
    })
    const file = path.join(fake.dir, 'opencode.db')

    const first = await fake.client.downloadOpencodeDatabase('run-1', file)

    expect(first).toEqual({success: false, error: {kind: 'transfer-failed', reason: 'network-error'}})
    expect(readdirSync(fake.dir)).toEqual([])
    expect(fake.requests.filter(request => request.startsWith('POST'))).toEqual([])

    expect(await fake.client.downloadOpencodeDatabase('run-1', file)).toEqual({success: true, data: bytes.length})
    expect(existsSync(file)).toBe(true)
  })

  it.each([
    [404, {}, {kind: 'transfer-failed', reason: 'http 404'}],
    [500, {}, {kind: 'transfer-failed', reason: 'http 500'}],
    [200, {'content-length': String(MAX_SESSION_DATABASE_BYTES + 1)}, {kind: 'too-large'}],
    [200, {'transfer-encoding': 'chunked'}, {kind: 'transfer-failed', reason: 'length-mismatch'}],
  ])('refuses status %i with headers %j', async (status, extra, error) => {
    const fake = await workspace((_req, res) => {
      res.writeHead(status, extra).write('x')
    })

    const result = await fake.client.downloadOpencodeDatabase('run-1', path.join(fake.dir, 'opencode.db'))

    expect(result).toEqual({success: false, error})
    expect(readdirSync(fake.dir)).toEqual([])
  })

  it('refuses a body whose size is not the declared one, as when something in between encoded it', async () => {
    const encoded = gzipSync(bytes)
    const fake = await workspace((_req, res) => {
      res.writeHead(200, {'content-encoding': 'gzip', 'content-length': String(encoded.length)}).end(encoded)
    })

    const result = await fake.client.downloadOpencodeDatabase('run-1', path.join(fake.dir, 'opencode.db'))

    expect(result).toEqual({success: false, error: {kind: 'transfer-failed', reason: 'length-mismatch'}})
    expect(readdirSync(fake.dir)).toEqual([])
  })

  it('reports a destination it cannot write', async () => {
    const fake = await workspace((_req, res) => {
      res.writeHead(200, headers).end(bytes)
    })

    const result = await fake.client.downloadOpencodeDatabase('run-1', path.join(fake.dir, 'absent', 'opencode.db'))

    expect(result).toEqual({success: false, error: {kind: 'transfer-failed', reason: 'ENOENT'}})
  })
})

describe('stopOpencodeKeepingDatabase', () => {
  it.each([
    [{available: true, size: 10}],
    [{available: false, reason: 'missing'}],
    [{available: false, reason: 'damaged'}],
    [{available: false, reason: 'not-clean'}],
    [{available: false, reason: 'too-large'}],
  ])('asks to keep the database and reports %j', async database => {
    let body = ''
    const fake = await workspace(async (req, res) => {
      body = (await buffer(req)).toString()
      json(res, 200, {ok: true, server: 'stopped', database})
    })

    const result = await fake.client.stopOpencodeKeepingDatabase('run-1')

    expect(JSON.parse(body)).toEqual({runId: 'run-1', keepDatabase: true})
    expect(result).toEqual({success: true, data: {server: 'stopped', database}})
  })

  it('keeps the news that the workspace is shutting down', async () => {
    const answers = [
      {status: 200, body: {ok: true, server: 'stopped', database: {available: false, reason: 'missing'}}},
      {status: 500, body: {ok: false, error: 'exit-unconfirmed'}},
    ]
    const fake = await workspace((_req, res) => {
      const answer = answers.shift() as (typeof answers)[number]
      json(res, answer.status, {...answer.body, shuttingDown: true})
    })

    expect(await fake.client.stopOpencodeKeepingDatabase('run-1')).toEqual({
      success: true,
      data: {server: 'shutting-down', database: {available: false, reason: 'missing'}},
    })
    expect(await fake.client.stopOpencodeKeepingDatabase('run-1')).toEqual({
      success: false,
      error: {kind: 'exit-unconfirmed', shuttingDown: true},
    })
  })

  it.each([
    [200, {ok: true, server: 'stopped'}, {kind: 'parse-error'}],
    [200, {ok: true, server: 'stopped', database: {available: false, reason: 'other'}}, {kind: 'parse-error'}],
    [200, {ok: true, server: 'stopped', database: {available: true}}, {kind: 'parse-error'}],
    [500, {ok: false, error: 'exit-unconfirmed'}, {kind: 'exit-unconfirmed'}],
  ])('does not take status %i body %j for a kept database', async (status, body, error) => {
    const fake = await workspace((_req, res) => json(res, status, body))

    expect(await fake.client.stopOpencodeKeepingDatabase('run-1')).toEqual({success: false, error})
  })
})
