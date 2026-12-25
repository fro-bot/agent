/** The stored database of a repository's channel, against an in-memory object store with real conditional writes. */

import type {CoordinationConfig} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {SessionStoreOptions} from './session-store.js'

import {Buffer} from 'node:buffer'
import {access, readFile, writeFile} from 'node:fs/promises'
import path from 'node:path'
import {err, getLockKey, ok} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'

import {createSessionStore} from './session-store.js'

const TOKEN = '11111111-1111-4111-8111-111111111111'
const OTHER_TOKEN = '22222222-2222-4222-8222-222222222222'
const RUN = {repo: 'acme/widget', runId: 'run-1'}
const LOCKED_RUN = {...RUN, acquisitionToken: TOKEN}
const KEY = 'state/discord-gateway/acme/widget/sessions-v2/opencode.db'

function precondition(): Error {
  return Object.assign(new Error('At least one of the pre-conditions you specified did not hold'), {
    name: 'PreconditionFailed',
  })
}

/** The store's session objects, with the conditional upload the real adapter has, and the lock record. */
function makeStore() {
  const objects = new Map<string, {data: string; etag: string}>()
  let version = 0
  const write = (key: string, data: string): void => {
    version += 1
    objects.set(key, {data, etag: `etag-${version}`})
  }
  const conditions: unknown[] = []
  const adapter = {
    list: vi.fn(async (prefix: string, _options?: {signal?: AbortSignal}) =>
      ok([...objects.keys()].filter(key => key.startsWith(prefix))),
    ),
    download: vi.fn(async (key: string, localPath: string, _options?: {signal?: AbortSignal}) => {
      const found = objects.get(key)
      if (found === undefined) return err(new Error('NoSuchKey'))
      await writeFile(localPath, found.data)
      return ok<{etag?: string}>({etag: found.etag})
    }),
    upload: vi.fn(async (...args: Parameters<CoordinationConfig['storeAdapter']['upload']>) => {
      const [key, localPath, condition] = args
      conditions.push(condition)
      const found = objects.get(key)
      if (condition?.ifNoneMatch === '*' && found !== undefined) return err(precondition())
      if (condition?.ifMatch !== undefined && condition.ifMatch !== found?.etag) return err(precondition())
      write(key, await readFile(localPath, 'utf8'))
      return ok(undefined)
    }),
    getObject: vi.fn(async (key: string) => {
      const found = objects.get(key)
      return found === undefined ? err(new Error('NoSuchKey')) : ok({...found})
    }),
    conditionalPut: vi.fn(),
    conditionalDelete: vi.fn(),
  }
  const config = {
    storeAdapter: adapter,
    storeConfig: {enabled: true, bucket: 'b', region: 'r', prefix: 'state'},
    lockTtlSeconds: 900,
  } as unknown as CoordinationConfig
  const lockKey = getLockKey(config, RUN.repo)
  if (!lockKey.success) throw lockKey.error
  const holdLock = (runId: string, token: string): void => {
    write(
      lockKey.data,
      JSON.stringify({
        repo: RUN.repo,
        holder_id: 'discord-gateway',
        surface: 'discord',
        acquired_at: new Date().toISOString(),
        ttl_seconds: 900,
        run_id: runId,
        acquisition_token: token,
      }),
    )
  }
  holdLock(RUN.runId, TOKEN)
  return {adapter, config, objects, write, holdLock, conditions}
}

function makeSessionStore(overrides: Partial<SessionStoreOptions> = {}) {
  const store = makeStore()
  const uploaded: string[] = []
  const directories: string[] = []
  const upload = vi.fn<SessionStoreOptions['upload']>(async (_runId, file) => {
    directories.push(path.dirname(file))
    uploaded.push(await readFile(file, 'utf8'))
    return ok(undefined)
  })
  const download = vi.fn<SessionStoreOptions['download']>(async (_runId, file) => {
    directories.push(path.dirname(file))
    await writeFile(file, 'after-the-turn')
    return ok(Buffer.byteLength('after-the-turn'))
  })
  const stop = vi.fn<SessionStoreOptions['stop']>(async () => ok('none'))
  const logger: GatewayLogger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
  const sessions = createSessionStore({
    coordinationConfig: store.config,
    identity: 'discord-gateway',
    upload,
    download,
    stop,
    logger,
    ...overrides,
  })
  const exists = async (directory: string): Promise<boolean> =>
    access(directory).then(
      () => true,
      () => false,
    )
  return {...store, sessions, upload, download, stop, uploaded, directories, logger, exists}
}

const signal = (): AbortSignal => new AbortController().signal

describe('restoring a channel’s database', () => {
  it('starts empty only when the store answers that nothing is there', async () => {
    const h = makeSessionStore()

    await expect(h.sessions.restore(RUN, signal())).resolves.toEqual(ok({base: {kind: 'empty'}, uploaded: false}))
    expect(h.upload).not.toHaveBeenCalled()
  })

  it('uploads the stored copy to the workspace, remembers its version and leaves no temp files', async () => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')
    const etag = h.objects.get(KEY)?.etag

    const restored = await h.sessions.restore(RUN, signal())

    expect(restored).toEqual(ok({base: {kind: 'restored', etag}, uploaded: true}))
    expect(h.upload).toHaveBeenCalledExactlyOnceWith('run-1', expect.stringMatching(/opencode\.db$/))
    expect(h.uploaded).toEqual(['stored'])
    expect(await h.exists(h.directories[0] as string)).toBe(false)
  })

  it.each<[string, (h: ReturnType<typeof makeSessionStore>) => void]>([
    ['the listing fails or is incomplete', h => h.adapter.list.mockResolvedValue(err(new Error('truncated')) as never)],
    ['the download fails', h => h.adapter.download.mockResolvedValue(err(new Error('reset')))],
    ['the store reports no version', h => h.adapter.download.mockResolvedValue(ok({}))],
    ['the store throws', h => h.adapter.list.mockRejectedValue(new Error('boom'))],
    ['the workspace refuses the upload', h => h.upload.mockResolvedValue(err({kind: 'too-large'}))],
  ])('is unreadable, never empty, when %s', async (_label, arrange) => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')
    arrange(h)

    await expect(h.sessions.restore(RUN, signal())).resolves.toEqual(err('unreadable'))
  })

  it('ends at once when the run is cancelled, and still removes its files when the transfer ends', async () => {
    // #given a workspace upload that does not answer yet
    const answer = Promise.withResolvers<undefined>()
    let file = ''
    const upload = vi.fn<SessionStoreOptions['upload']>(async (_runId, filePath) => {
      file = filePath
      await answer.promise
      return ok(undefined)
    })
    const h = makeSessionStore({upload})
    h.write(KEY, 'stored')
    const cancel = new AbortController()
    const restoring = h.sessions.restore(RUN, cancel.signal)
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())

    // #when
    cancel.abort()

    // #then
    await expect(restoring).resolves.toEqual(err('cancelled'))
    answer.resolve(undefined)
    await vi.waitFor(async () => expect(await h.exists(path.dirname(file))).toBe(false))
  })

  it('leaves no copy in the workspace when cancelled mid-upload: the upload ends, then the run is stopped', async () => {
    // #given a workspace upload that does not answer yet
    const answer = Promise.withResolvers<undefined>()
    const upload = vi.fn<SessionStoreOptions['upload']>(async () => {
      await answer.promise
      return ok(undefined)
    })
    const h = makeSessionStore({upload})
    h.write(KEY, 'stored')
    const cancel = new AbortController()
    const restoring = h.sessions.restore(RUN, cancel.signal)
    await vi.waitFor(() => expect(upload).toHaveBeenCalled())

    // #when
    cancel.abort()
    await expect(restoring).resolves.toEqual(err('cancelled'))

    // #then a stop that overtook the upload could miss the file, so none is sent yet
    expect(h.stop).not.toHaveBeenCalled()
    answer.resolve(undefined)
    await vi.waitFor(() => expect(h.stop).toHaveBeenCalledExactlyOnceWith(RUN.runId))
  })

  it.each(['timeout', 'network-error'])('stops the run when the upload fails with no answer (%s)', async reason => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')
    h.upload.mockResolvedValue(err({kind: 'transfer-failed', reason}))

    await expect(h.sessions.restore(RUN, signal())).resolves.toEqual(err('unreadable'))
    expect(h.stop).toHaveBeenCalledExactlyOnceWith(RUN.runId)
  })

  it('does not stop a run whose upload arrived', async () => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')

    await h.sessions.restore(RUN, signal())

    expect(h.stop).not.toHaveBeenCalled()
  })

  it('does not upload once the run is already cancelled', async () => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')

    await expect(h.sessions.restore(RUN, AbortSignal.abort())).resolves.toEqual(err('cancelled'))
    expect(h.upload).not.toHaveBeenCalled()
  })
})

describe('saving a channel’s database', () => {
  it('creates the first copy only if there still is none, and removes its files', async () => {
    const h = makeSessionStore()

    await expect(h.sessions.save(LOCKED_RUN, {kind: 'empty'})).resolves.toBe(true)

    expect(h.conditions).toEqual([{ifNoneMatch: '*'}])
    expect(h.objects.get(KEY)?.data).toBe('after-the-turn')
    expect(await h.exists(h.directories[0] as string)).toBe(false)
  })

  it('replaces the copy it restored', async () => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')
    const etag = h.objects.get(KEY)?.etag as string

    await expect(h.sessions.save(LOCKED_RUN, {kind: 'restored', etag})).resolves.toBe(true)

    expect(h.conditions).toEqual([{ifMatch: etag}])
    expect(h.objects.get(KEY)?.data).toBe('after-the-turn')
  })

  it.each([{kind: 'empty'} as const, {kind: 'restored', etag: 'etag-gone'} as const])(
    'keeps the stored copy when another writer changed it since the restore (%o)',
    async base => {
      const h = makeSessionStore()
      h.write(KEY, 'newer')

      await expect(h.sessions.save(LOCKED_RUN, base)).resolves.toBe(false)
      expect(h.objects.get(KEY)?.data).toBe('newer')
    },
  )

  it.each<[string, (h: ReturnType<typeof makeSessionStore>) => void]>([
    ['another run holds the lock', h => h.holdLock('run-2', OTHER_TOKEN)],
    ['another acquisition holds the lock', h => h.holdLock('run-1', OTHER_TOKEN)],
    ['there is no lock', h => h.adapter.getObject.mockResolvedValue(err(new Error('NoSuchKey')))],
    ['the lock cannot be read', h => h.adapter.getObject.mockResolvedValue(err(new Error('503')))],
    ['the download fails', h => h.download.mockResolvedValue(err({kind: 'transfer-failed', reason: 'reset'}))],
  ])('writes nothing when %s', async (_label, arrange) => {
    const h = makeSessionStore()
    arrange(h)

    await expect(h.sessions.save(LOCKED_RUN, {kind: 'empty'})).resolves.toBe(false)
    expect(h.adapter.upload).not.toHaveBeenCalled()
  })

  it('is given up on shutdown without waiting, and writes nothing afterwards', async () => {
    // #given a download that does not answer yet
    const answer = Promise.withResolvers<undefined>()
    let file = ''
    const download = vi.fn<SessionStoreOptions['download']>(async (_runId, filePath) => {
      file = filePath
      await answer.promise
      await writeFile(filePath, 'late')
      return ok(4)
    })
    const h = makeSessionStore({download})
    const shutdown = new AbortController()
    const saving = h.sessions.save(LOCKED_RUN, {kind: 'empty'}, shutdown.signal)
    await vi.waitFor(() => expect(download).toHaveBeenCalled())

    // #when
    shutdown.abort()

    // #then
    await expect(saving).resolves.toBe(false)
    answer.resolve(undefined)
    await vi.waitFor(async () => expect(await h.exists(path.dirname(file))).toBe(false))
    expect(h.adapter.upload).not.toHaveBeenCalled()
  })

  it('logs sizes and times, never a path', async () => {
    const h = makeSessionStore()
    h.write(KEY, 'stored')

    await h.sessions.restore(RUN, signal())
    await h.sessions.save(LOCKED_RUN, {kind: 'restored', etag: h.objects.get(KEY)?.etag as string})

    const logged = JSON.stringify([vi.mocked(h.logger.info).mock.calls, vi.mocked(h.logger.warn).mock.calls])
    expect(logged).toContain('restoreMs')
    expect(logged).toContain('saveMs')
    expect(logged).toContain('downloadMs')
    expect(logged).not.toContain('opencode.db')
  })
})

/** A transfer that ends only when it is aborted, as the adapter's do with a signal. */
async function untilSignalled(signal: AbortSignal | undefined) {
  return new Promise<ReturnType<typeof err<Error>>>(resolve => {
    signal?.addEventListener('abort', () => resolve(err(new Error('aborted'))), {once: true})
  })
}

describe('giving up on a transfer', () => {
  it.each(['the save limit', 'a shutdown'])('aborts a hung upload at %s', async which => {
    // #given an upload that ends only when aborted
    const h = makeSessionStore()
    const limit = new AbortController()
    const shutdown = new AbortController()
    let signalled: AbortSignal | undefined
    h.adapter.upload.mockImplementation(async (_key, _path, _condition, options) => {
      signalled = options?.signal
      return untilSignalled(signalled)
    })
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(limit.signal)
    const saving = h.sessions.save(LOCKED_RUN, {kind: 'empty'}, shutdown.signal)
    await vi.waitFor(() => expect(signalled).toBeDefined())

    // #when
    if (which === 'a shutdown') shutdown.abort()
    else limit.abort()

    // #then
    await expect(saving).resolves.toBe(false)
    expect(signalled?.aborted).toBe(true)
    await vi.waitFor(async () => expect(await h.exists(h.directories[0] as string)).toBe(false))
    timeout.mockRestore()
  })

  it('aborts a hung download when the run is cancelled, and removes its files', async () => {
    // #given
    const h = makeSessionStore()
    h.write(KEY, 'stored')
    let file = ''
    h.adapter.download.mockImplementation(async (_key, localPath, options) => {
      file = localPath
      return untilSignalled(options?.signal)
    })
    const cancel = new AbortController()
    const restoring = h.sessions.restore(RUN, cancel.signal)
    await vi.waitFor(() => expect(file).not.toBe(''))

    // #when
    cancel.abort()

    // #then
    await expect(restoring).resolves.toEqual(err('cancelled'))
    await vi.waitFor(async () => expect(await h.exists(path.dirname(file))).toBe(false))
  })
})
