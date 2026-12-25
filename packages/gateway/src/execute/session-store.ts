/**
 * The stored OpenCode database of a repository's channel. Every turn starts from the copy in the object store and ends
 * by saving it back, under the repository lock. A repository has one bound channel, so the key is per repository, under
 * the gateway's own identity and so apart from the Action's copy.
 *
 * The save is always conditional on what the restore found, so it cannot replace a copy this turn did not read. A turn
 * starts empty only when the store answered that nothing is there.
 */

import type {CoordinationConfig, Result, SessionStoreBase} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'
import type {WorkspaceClient} from '../workspace-api/client.js'

import {mkdtemp, rm, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {
  DB_V2_MAIN_BASENAME,
  err,
  ok,
  readLock,
  syncSessionsFromStore,
  syncSessionsToStore,
  toSessionStoreBase,
} from '@fro-bot/runtime'

import {toRuntimeLogger} from './runtime-logger.js'

export const SESSIONS_UNREADABLE_REPLY = 'This channel’s conversations can’t be read right now. Please try again.'
export const SESSION_NOT_SAVED_REPLY = 'This turn’s session wasn’t saved.'

/** Bounds a save: the store upload has no timeout of its own, and the lock is held until the save ends. */
const SAVE_LIMIT_MS = 10 * 60_000

export interface SessionStoreRun {
  readonly repo: string
  readonly runId: string
}

export interface RestoredSession {
  /** What the store held: the condition of the save. */
  readonly base: SessionStoreBase
  /** A database was uploaded to the workspace, so the start must use it. */
  readonly uploaded: boolean
}

export interface SessionStore {
  readonly restore: (
    run: SessionStoreRun,
    signal: AbortSignal,
  ) => Promise<Result<RestoredSession, 'unreadable' | 'cancelled'>>
  /** Fetch the stopped server's database and store it on `base`. `false`: the stored copy is unchanged. */
  readonly save: (
    run: SessionStoreRun & {readonly acquisitionToken: string},
    base: SessionStoreBase,
    shutdown?: AbortSignal,
  ) => Promise<boolean>
}

export interface SessionStoreOptions {
  readonly coordinationConfig: CoordinationConfig
  readonly identity: string
  readonly upload: WorkspaceClient['uploadOpencodeDatabase']
  readonly download: WorkspaceClient['downloadOpencodeDatabase']
  readonly stop: WorkspaceClient['stopOpencode']
  readonly logger: GatewayLogger
}

interface TempFiles {
  /** Where the store functions look for the database: beside this path. */
  readonly storage: string
  readonly database: string
}

/** Run `work` on a private directory that is removed when it ends, however it ends. */
async function withTempFiles<T>(work: (files: TempFiles) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), 'fro-bot-session-'))
  try {
    return await work({
      storage: path.join(directory, 'storage'),
      database: path.join(directory, DB_V2_MAIN_BASENAME),
    })
  } finally {
    await rm(directory, {recursive: true, force: true}).catch(() => undefined)
  }
}

/** `undefined` as soon as `signal` aborts; the work is left to end by itself. */
export async function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  const aborted = new Promise<undefined>(resolve => {
    if (signal?.aborted === true) resolve(undefined)
    else signal?.addEventListener('abort', () => resolve(undefined), {once: true})
  })
  return Promise.race([aborted, work])
}

export function createSessionStore(options: SessionStoreOptions): SessionStore {
  const {coordinationConfig, identity, upload, download, stop, logger} = options
  const {storeAdapter, storeConfig} = coordinationConfig
  const storeLogger = toRuntimeLogger(logger)

  return {
    restore: async ({repo, runId}, signal) => {
      const started = Date.now()
      const work = withTempFiles<Result<RestoredSession, 'unreadable' | 'cancelled'>>(async files => {
        const found = await syncSessionsFromStore(
          storeAdapter,
          storeConfig,
          identity,
          repo,
          files.storage,
          storeLogger,
          signal,
        )
        const base = toSessionStoreBase({
          objectStoreRead: found.mainDbRestored ? 'restored' : found.mainDbFailed ? 'failed' : 'empty',
          objectStoreEtag: found.mainDbEtag,
        })
        if (base === undefined) return err('unreadable')
        const restoreMs = Date.now() - started
        if (base.kind === 'empty') {
          logger.info({repo, runId, restoreMs}, 'session-store: nothing stored yet')
          return ok({base, uploaded: false})
        }
        if (signal.aborted) return err('cancelled')
        const {size} = await stat(files.database)
        const sent = await upload(runId, files.database)
        // No server will start on what may have arrived, and only a stop removes it. Sent once the upload has ended: a
        // stop that overtook it could arrive before the workspace has the file. So a cancel never aborts the upload.
        if (sent.success === false || signal.aborted) await stop(runId)
        if (sent.success === false) {
          logger.warn({repo, runId, size, cause: sent.error.kind}, 'session-store: upload to the workspace failed')
          return err('unreadable')
        }
        const uploadMs = Date.now() - started - restoreMs
        logger.info({repo, runId, size, restoreMs, uploadMs}, 'session-store: restored')
        return ok({base, uploaded: true})
      }).catch((error: unknown) => {
        logger.warn(
          {repo, runId, err: error instanceof Error ? error.name : typeof error},
          'session-store: restore threw',
        )
        return err('unreadable' as const)
      })
      return (await unlessAborted(work, signal)) ?? err('cancelled')
    },

    save: async ({repo, runId, acquisitionToken}, base, shutdown) => {
      const limit = AbortSignal.timeout(SAVE_LIMIT_MS)
      const signal = shutdown === undefined ? limit : AbortSignal.any([limit, shutdown])
      const work = withTempFiles(async files => {
        const started = Date.now()
        const received = await download(runId, files.database)
        if (received.success === false) {
          logger.warn({repo, runId, cause: received.error.kind}, 'session-store: download from the workspace failed')
          return false
        }
        const downloadMs = Date.now() - started
        // Checked last, right before the write: a save that was given up or overtaken must not write.
        const lock = await readLock(coordinationConfig, repo, 'repo', signal)
        const held = lock.success ? lock.data?.record : undefined
        if (signal.aborted || held?.run_id !== runId || held.acquisition_token !== acquisitionToken) {
          logger.warn({repo, runId}, 'session-store: the lock is no longer held — not saving')
          return false
        }
        const {uploaded, conflicted} = await syncSessionsToStore(
          storeAdapter,
          storeConfig,
          identity,
          repo,
          files.storage,
          storeLogger,
          base,
          signal,
        )
        const saveMs = Date.now() - started - downloadMs
        logger.info(
          {repo, runId, size: received.data, downloadMs, saveMs, saved: uploaded === 1, conflicted: conflicted > 0},
          'session-store: save ended',
        )
        return uploaded === 1
      }).catch((error: unknown) => {
        logger.warn({repo, runId, err: error instanceof Error ? error.name : typeof error}, 'session-store: save threw')
        return false
      })
      return (await unlessAborted(work, signal)) === true
    },
  }
}
