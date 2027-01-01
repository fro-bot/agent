/**
 * Bounds a drain that only background shells hold, by the Action's rule (`src/features/agent/shell-grace-v2.ts`). After
 * the grace with nothing else to wait for, they are deleted, and the server's `error` notice wakes each owner for one
 * more turn. A shell whose notice does not come within `SHELL_CANCEL_NOTICE_MS` is settled, so the run ends on the
 * answer it has.
 */

import type {DirectoryObservation, OwnershipLedger, RemoteOpenCodeV2Client} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'

import {SHELL_CANCEL_NOTICE_MS, SHELL_GRACE_MS, shellIdFromLedgerKey, toErrorMessage} from '@fro-bot/runtime'

const DELETE_TIMEOUT_MS = 5_000

export function createShellGraceV2(options: {
  readonly graceMs: number
  readonly ledger: OwnershipLedger
  /** The shells confirmed as background: ledger key to the command as the thread shows it, `null` when it shows none. */
  readonly background: ReadonlyMap<string, string | null>
  /** Changes with any new work; `null` while the root has not finished or a turn is owed. */
  readonly idleStamp: () => string | null
  readonly observe: (signal: AbortSignal) => Promise<DirectoryObservation>
  readonly client: Pick<RemoteOpenCodeV2Client, 'deleteShell'>
  readonly directory: string
  /** Aborted when the run ends, is cancelled or loses its event stream: nothing is deleted after that. */
  readonly signal: AbortSignal
  readonly logger: GatewayLogger
  /** Posts one line to the thread. Does not throw. */
  readonly onNotice: ((content: string) => void) | undefined
}) {
  const {graceMs, ledger, background, idleStamp, observe, client, directory, signal, logger, onNotice} = options
  const stoppedAt = new Map<string, number>()
  let since: number | null = null
  let sinceStamp: string | null = null
  let looking = false

  /** The shells that are all the run waits for, or `null` when anything else is. */
  function waiting(): {readonly keys: readonly string[]; readonly stamp: string} | null {
    const idle = idleStamp()
    const keys = ledger.snapshot().flatMap(entry => (entry.state === 'settled' ? [] : [entry.sessionId]))
    if (idle === null || keys.length === 0 || !keys.every(key => background.has(key))) return null
    return {keys, stamp: `${idle}:${keys.join()}`}
  }

  async function stop(key: string): Promise<boolean> {
    // Held before the request: a reconcile pass can see the shell gone before the response arrives.
    stoppedAt.set(key, Date.now())
    const shellId = shellIdFromLedgerKey(key)
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(DELETE_TIMEOUT_MS)])
    const deleted = await client.deleteShell({directory, shellId, signal: bounded})
    if (deleted.success) return true
    logger.warn({shellId, error: deleted.error.kind}, 'run-core: background shell delete failed')
    stoppedAt.delete(key)
    return false
  }

  async function look(): Promise<void> {
    const before = waiting()
    if (before === null || before.stamp !== sinceStamp) since = null
    if (before === null) return
    sinceStamp = before.stamp
    since ??= Date.now()
    // Taken before the read: the reading that decides starts after the grace.
    const due = Date.now() - since >= graceMs
    const seen = await observe(signal)
    // An unreadable directory says nothing either way.
    if (signal.aborted || seen.kind === 'unreadable') return
    const shellIds = new Set(before.keys.map(shellIdFromLedgerKey))
    const onlyShells =
      seen.kind === 'active' &&
      seen.activity.activeSessionIds.length === 0 &&
      seen.activity.queuedInbox.length === 0 &&
      seen.activity.runningShellIds.every(id => shellIds.has(id))
    if (!onlyShells || waiting()?.stamp !== before.stamp) {
      since = null
      return
    }
    if (!due) return
    since = null
    logger.warn({shellIds: [...shellIds]}, 'run-core: stopping background shells that are all the run waits for')
    await Promise.all(
      before.keys.map(async key => {
        if (!(await stop(key))) return
        const command = background.get(key) ?? 'a background command'
        onNotice?.(`Stopped ${command}: it was the only thing left for ${SHELL_GRACE_MS / 60_000} minutes.`)
      }),
    )
  }

  return {
    /** Deleted, and its notice is still awaited: reconciliation must not settle its entry. */
    isAwaitingNotice: (key: string): boolean => Date.now() - (stoppedAt.get(key) ?? -Infinity) < SHELL_CANCEL_NOTICE_MS,
    /** One look, at most one at a time. */
    look: (): void => {
      for (const [key, at] of stoppedAt) {
        if (Date.now() - at < SHELL_CANCEL_NOTICE_MS) continue
        stoppedAt.delete(key)
        ledger.settle(key)
      }
      if (looking) return
      looking = true
      look()
        .catch((error: unknown) => {
          logger.warn({err: toErrorMessage(error)}, 'run-core: background shell check failed')
        })
        .finally(() => {
          looking = false
        })
    },
  }
}
