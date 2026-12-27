/**
 * Session databases in transit between the gateway and a run's server: an upload waiting for its run to start, and a
 * stopped run's checked database waiting to be downloaded. A database is only ever streamed, never held in memory.
 *
 * SQLite runs as the agent uid, never in this process, and files the agent could have shaped are opened without
 * following links. A kept database is moved under a root-owned directory and checked there, read-only, so what is
 * offered is what was checked. A process that already holds it open can still write to it, which gains nothing: the
 * agent can write anything to its own database.
 */

import type {Readable} from 'node:stream'
import type {DatabaseOffer, DatabaseUnavailableReason, Logger} from './types.js'
import {chmod, chown, lstat, mkdir, mkdtemp, open, readdir, rename, rmdir, unlink} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import {addAbortSignal} from 'node:stream'
import {pipeline} from 'node:stream/promises'

import {
  MAX_SESSION_DATABASE_BYTES,
  openRegularFileNoFollow,
  openVerifiedReadStream,
  STORED_DATABASE_STATEMENTS,
} from '@fro-bot/runtime/workspace-v2'
import {spawnAgentScript} from './agent-walk.js'
import {AGENT_GID, AGENT_UID} from './identity.js'

export const WORKSPACE_DATABASE_TRANSFER_DIR = '/var/lib/workspace-agent/opencode-v2-transfer'

const SQLITE_TIMEOUT_MS = 60_000
/** A run's start claims its upload right after it arrives, so one still here after this long never will be. */
const UPLOAD_MAX_AGE_MS = 5 * 60_000
const DATABASE_FILE = 'opencode.db'

/**
 * With statements: run those whose table and column exist, then `quick_check` if a third argument asks for it. Closing
 * the only connection checkpoints the log. Without: `quick_check`, reading the one file and writing nothing. 11 and 26
 * are SQLite's "corrupt" and "not a database".
 */
const SQLITE_SCRIPT = `
const {DatabaseSync} = require('node:sqlite')
const {pathToFileURL} = require('node:url')
const [file, statements, check] = process.argv.slice(1)
let status = 'ok'
const quickCheck = db => {
  const rows = db.prepare('PRAGMA quick_check').all()
  if (rows.length !== 1 || rows[0].quick_check !== 'ok') status = 'damaged'
}
try {
  if (statements === undefined) {
    const url = pathToFileURL(file)
    url.searchParams.set('immutable', '1')
    quickCheck(new DatabaseSync(url, {readOnly: true}))
  } else {
    const db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('BEGIN IMMEDIATE')
    const has = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE ? IS NULL OR name = ?')
    for (const {table, column = null, sql} of JSON.parse(statements)) if (has.get(table, column, column)) db.exec(sql)
    db.exec('COMMIT')
    if (check !== undefined) quickCheck(db)
    db.close()
  }
} catch (error) {
  if (![11, 26].includes(error.errcode & 0xff)) throw error
  status = 'damaged'
}
process.stdout.write(status)
`

export interface DatabaseStoreOptions {
  readonly logger: Logger
  /** Root-owned. Default: `WORKSPACE_DATABASE_TRANSFER_DIR`. */
  readonly baseDir?: string
  /** The identity SQLite runs as and a restored database belongs to. Default: the agent's. */
  readonly uid?: number
  readonly gid?: number
  readonly maxBytes?: number
}

export type ReceiveDatabaseResult =
  | {readonly ok: true; readonly size: number}
  | {readonly ok: false; readonly error: 'too-large' | 'length-mismatch' | 'write-failed' | 'not-ready'}

export interface KeepDatabaseRequest {
  readonly runId: string
  /** `owner/repo`. */
  readonly repository: string
  /** The stopped server's database. */
  readonly databasePath: string
  /** Removes the run's files. Called once the database has been moved away, or cannot be. */
  readonly release: () => Promise<void>
}

export interface DatabaseStore {
  /** Stores a run's upload. Only a body of exactly `length` bytes is kept. */
  readonly receive: (runId: string, body: AsyncIterable<Uint8Array>, length: number) => Promise<ReceiveDatabaseResult>
  /** Moves the run's upload to `databasePath`, cleans and checks it. Throws when it could not be. */
  readonly restore: (runId: string, databasePath: string) => Promise<'none' | 'restored' | 'damaged'>
  /** Cleans, checks and moves a stopped database. Never rejects; `offer` answers the same from the call on. */
  readonly keep: (request: KeepDatabaseRequest) => Promise<DatabaseOffer>
  readonly offer: (runId: string) => Promise<DatabaseOffer>
  /** A kept database's bytes. Reading does not remove it. */
  readonly open: (runId: string) => Promise<{readonly stream: Readable; readonly size: number} | undefined>
  /** The run's upload and kept database. */
  readonly remove: (runId: string) => Promise<void>
  /** The kept databases of one repository. */
  readonly removeRepository: (repository: string) => Promise<void>
  /** Shutdown: ends transfers and stops waiting for a database being prepared. Files are removed at the next boot. */
  readonly close: () => void
}

interface Kept {
  readonly repository: string
  offer: Promise<DatabaseOffer>
  directory?: string
}

const MISSING: DatabaseOffer = {available: false, reason: 'missing'}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
}

function reasonFor(error: unknown): DatabaseUnavailableReason {
  const code = errorCode(error)
  if (code === 'EFBIG') return 'too-large'
  return code === 'ELOOP' || code === 'ENOTREG' ? 'damaged' : 'not-clean'
}

/**
 * Settles with `work`, or rejects as soon as `signal` aborts, whichever comes first. A response whose body stalls
 * after the headers arrived is covered even when the transport underneath ignores the signal.
 */
export async function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    signal.addEventListener('abort', onAbort, {once: true})
    if (signal.aborted) onAbort()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

export function createDatabaseStore(options: DatabaseStoreOptions): DatabaseStore {
  const {
    logger,
    baseDir = WORKSPACE_DATABASE_TRANSFER_DIR,
    uid = AGENT_UID,
    gid = AGENT_GID,
    maxBytes = MAX_SESSION_DATABASE_BYTES,
  } = options
  const closed = new AbortController()
  /** Uploads no start has claimed yet, by run id. */
  const uploads = new Map<string, {readonly directory: string; readonly arrivedAt: number}>()
  const kept = new Map<string, Kept>()

  /** A new directory only the service can enter, under a base the agent can pass through but not list. */
  const newDirectory = async (): Promise<string> => {
    await mkdir(baseDir, {recursive: true, mode: 0o711})
    // `mkdir` applies the umask; the mode the check needs is exact.
    await chmod(baseDir, 0o711)
    return mkdtemp(path.join(baseDir, 'db-'))
  }

  /** Never walked: what was moved in may turn out to be a directory the agent can still write to. */
  const discard = async (directory: string): Promise<void> => {
    try {
      for (const name of await readdir(directory)) await unlink(path.join(directory, name))
      await rmdir(directory)
    } catch (error) {
      logger.warn('database-store: could not remove a database', {code: errorCode(error)})
    }
  }

  const removeUpload = async (runId: string): Promise<void> => {
    const directory = uploads.get(runId)?.directory
    uploads.delete(runId)
    if (directory !== undefined) await discard(directory)
  }

  const removeKept = async (runId: string): Promise<void> => {
    const directory = kept.get(runId)?.directory
    kept.delete(runId)
    if (directory !== undefined) await discard(directory)
  }

  const runSqlite = async (args: readonly string[]): Promise<'ok' | 'damaged' | 'failed'> => {
    const outcome = await spawnAgentScript(SQLITE_SCRIPT, args, {uid, gid, timeoutMs: SQLITE_TIMEOUT_MS})
    if (outcome.kind !== 'ok') return 'failed'
    return outcome.stdout === 'ok' || outcome.stdout === 'damaged' ? outcome.stdout : 'failed'
  }

  /** A stopped database, cleaned, moved out of the agent's reach and checked there, or why there is none. */
  const prepare = async (
    databasePath: string,
  ): Promise<{readonly directory: string; readonly size: number} | DatabaseUnavailableReason> => {
    const source = await lstat(databasePath).catch((error: unknown) => {
      if (errorCode(error) === 'ENOENT') return undefined
      throw error
    })
    if (source === undefined || (source.isFile() && source.size === 0)) return 'missing'
    // Refused before SQLite opens it: a FIFO would hang it and a link would have it clean another file.
    if (!source.isFile() || source.nlink !== 1) return 'damaged'
    const cleaned = await runSqlite([databasePath, JSON.stringify(STORED_DATABASE_STATEMENTS)])
    if (cleaned !== 'ok') return cleaned === 'damaged' ? 'damaged' : 'not-clean'
    const log = await lstat(`${databasePath}-wal`).catch(() => undefined)
    if (log !== undefined && log.size > 0) return 'not-clean'

    // Moved out of the agent's directory first and looked at afterwards, so nothing can be swapped in between.
    const directory = await newDirectory()
    let usable = false
    try {
      const moved = path.join(directory, DATABASE_FILE)
      await rename(databasePath, moved)
      const handle = await openRegularFileNoFollow(moved, {maxBytes})
      let size: number
      try {
        const stats = await handle.stat()
        if (stats.nlink !== 1 || stats.size === 0) return 'damaged'
        size = stats.size
        await handle.chown(process.getuid?.() ?? 0, process.getgid?.() ?? 0)
        await handle.chmod(0o444)
      } finally {
        await handle.close()
      }
      // The check runs as the agent uid: it can reach this file and read it, and nothing else, until the check ends.
      await chmod(directory, 0o711)
      const checked = await runSqlite([moved])
      if (checked !== 'ok') return checked === 'damaged' ? 'damaged' : 'not-clean'
      await chmod(directory, 0o700)
      usable = true
      return {directory, size}
    } finally {
      if (!usable) await discard(directory)
    }
  }

  return {
    async receive(runId, body, length) {
      const stale = [...uploads].filter(([, upload]) => Date.now() - upload.arrivedAt > UPLOAD_MAX_AGE_MS)
      await Promise.all(stale.map(async ([id]) => removeUpload(id)))
      if (length > maxBytes) return {ok: false, error: 'too-large'}
      let directory: string | undefined
      try {
        directory = await newDirectory()
        const part = path.join(directory, 'upload.part')
        // Created before the transfer starts, so a failure at any point finds it to remove.
        const file = await open(part, 'wx', 0o600)
        let size = 0
        await pipeline(
          body,
          async function* counted(source: AsyncIterable<Uint8Array>) {
            for await (const chunk of source) {
              size += chunk.byteLength
              if (size > length) throw new Error('the body is longer than declared')
              yield chunk
            }
          },
          file.createWriteStream(),
          {signal: closed.signal},
        )
        if (size !== length) throw new Error('the body is shorter than declared')
        await rename(part, path.join(directory, DATABASE_FILE))
        await removeUpload(runId)
        uploads.set(runId, {directory, arrivedAt: Date.now()})
        return {ok: true, size}
      } catch (error) {
        if (directory !== undefined) await discard(directory)
        // A filesystem call failed; anything else is a body that did not arrive whole.
        const writeFailed = typeof error === 'object' && error !== null && 'syscall' in error
        logger.warn('database-store: upload not stored', {runId, code: errorCode(error)})
        return {ok: false, error: writeFailed ? 'write-failed' : 'length-mismatch'}
      }
    },

    async restore(runId, databasePath) {
      const directory = uploads.get(runId)?.directory
      if (directory === undefined) return 'none'
      uploads.delete(runId)
      try {
        const file = path.join(directory, DATABASE_FILE)
        // Handed over while still out of the agent's reach. `rename` replaces whatever was planted at the destination.
        await chown(file, uid, gid)
        await rename(file, databasePath)
        // Cleaned again, whatever was done to the stored copy since it was cleaned: the new server must have nothing to
        // resume or deliver.
        const checked = await runSqlite([databasePath, JSON.stringify(STORED_DATABASE_STATEMENTS), 'check'])
        if (checked === 'failed') throw new Error('the uploaded database could not be checked')
        return checked === 'ok' ? 'restored' : 'damaged'
      } finally {
        await discard(directory)
      }
    },

    async keep({runId, repository, databasePath, release}) {
      const entry: Kept = {repository, offer: Promise.resolve(MISSING)}
      kept.set(runId, entry)
      entry.offer = untilAborted(closed.signal, prepare(databasePath))
        .then(async (prepared): Promise<DatabaseOffer> => {
          if (typeof prepared === 'string') return {available: false, reason: prepared}
          // Removed while it was being prepared.
          if (kept.get(runId) !== entry) {
            await discard(prepared.directory)
            return MISSING
          }
          entry.directory = prepared.directory
          return {available: true, size: prepared.size}
        })
        .catch((error: unknown): DatabaseOffer => {
          logger.warn('database-store: could not keep a database', {runId, code: errorCode(error)})
          return {available: false, reason: reasonFor(error)}
        })
        .finally(release)
      return entry.offer
    },

    offer: async runId => kept.get(runId)?.offer ?? MISSING,

    async open(runId) {
      const entry = kept.get(runId)
      await entry?.offer
      if (entry?.directory === undefined || kept.get(runId) !== entry) return undefined
      const opened = await openVerifiedReadStream(path.join(entry.directory, DATABASE_FILE))
      addAbortSignal(closed.signal, opened.stream)
      return opened
    },

    async remove(runId) {
      await Promise.all([removeUpload(runId), removeKept(runId)])
    },

    async removeRepository(repository) {
      const runIds = [...kept].filter(([, entry]) => entry.repository === repository).map(([runId]) => runId)
      await Promise.all(runIds.map(removeKept))
    },

    close: () => closed.abort(),
  }
}
