/**
 * Bounds a drain that only background shells hold, by the Action's rule (`src/features/agent/shell-grace-v2.ts`). After
 * the grace with nothing else to wait for, their jobs are cancelled, and the server's `cancelled` notice wakes each
 * owner for one more turn. A shell whose notice does not come within `SHELL_CANCEL_NOTICE_MS` is settled, so the run
 * ends on the answer it has. One whose cancel got no clear answer is only released, for reconciliation to decide: it
 * may still be running.
 */

import type {DirectoryObservation, OwnershipLedger, RemoteOpenCodeV2Client} from '@fro-bot/runtime'
import type {GatewayLogger} from '../discord/client.js'

import {SHELL_CANCEL_NOTICE_MS, SHELL_GRACE_MS, shellIdFromLedgerKey, toErrorMessage} from '@fro-bot/runtime'

const CANCEL_TIMEOUT_MS = 5_000

export function createShellGraceV2(options: {
  readonly graceMs: number
  readonly ledger: OwnershipLedger
  /** The shells confirmed as background: ledger key to the command as the thread shows it, `null` when it shows none. */
  readonly background: ReadonlyMap<string, string | null>
  /** Changes with any new work; `null` while the root has not finished or a turn is owed. */
  readonly idleStamp: () => string | null
  readonly observe: (signal: AbortSignal) => Promise<DirectoryObservation>
  readonly client: Pick<RemoteOpenCodeV2Client, 'cancelJob'>
  /** Aborted when the run ends, is cancelled or loses its event stream: nothing is stopped after that. */
  readonly signal: AbortSignal
  readonly logger: GatewayLogger
  /** Posts one line to the thread. Does not throw. */
  readonly onNotice: ((content: string) => void) | undefined
}) {
  const {graceMs, ledger, background, idleStamp, observe, client, signal, logger, onNotice} = options
  /** When each shell was cancelled, and whether the server said it did it. */
  const held = new Map<string, {readonly at: number; readonly confirmed: boolean}>()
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
    const at = Date.now()
    held.set(key, {at, confirmed: false})
    const shellId = shellIdFromLedgerKey(key)
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(CANCEL_TIMEOUT_MS)])
    const cancelled = await client.cancelJob({jobId: shellId, signal: bounded})
    if (cancelled.success) {
      held.set(key, {at, confirmed: true})
      return true
    }
    const {error} = cancelled
    logger.warn({shellId, error: error.kind}, 'run-core: background shell cancel failed')
    // Only a refusal proves nothing was cancelled. After a lost response, a timeout or a 5xx it may have been.
    if (error.kind === 'auth' || (error.kind === 'http' && error.status < 500)) held.delete(key)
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
    if (signal.aborted) return
    const shellIds = new Set(before.keys.map(shellIdFromLedgerKey))
    // A partial reading still shows what it did find.
    const otherWork =
      seen.kind !== 'quiescent' &&
      (seen.activity.activeSessionIds.length > 0 ||
        seen.activity.queuedInbox.length > 0 ||
        seen.activity.runningShellIds.some(id => !shellIds.has(id)))
    if (otherWork || seen.kind === 'quiescent' || waiting()?.stamp !== before.stamp) {
      since = null
      return
    }
    // An unreadable directory never stops anything.
    if (seen.kind === 'unreadable' || !due) return
    since = null
    // A shell that has already ended is reconciliation's to settle.
    const running = before.keys.filter(key => seen.activity.runningShellIds.includes(shellIdFromLedgerKey(key)))
    logger.warn(
      {shellIds: seen.activity.runningShellIds},
      'run-core: stopping background shells that are all the run waits for',
    )
    await Promise.all(
      running.map(async key => {
        if (!(await stop(key))) return
        const command = background.get(key) ?? 'a background command'
        onNotice?.(`Stopped ${command}: it was the only thing left for ${SHELL_GRACE_MS / 60_000} minutes.`)
      }),
    )
  }

  return {
    /** Cancelled, and its notice is still awaited: reconciliation must not settle its entry. */
    isAwaitingNotice: (key: string): boolean => Date.now() - (held.get(key)?.at ?? -Infinity) < SHELL_CANCEL_NOTICE_MS,
    /** One look, at most one at a time. */
    look: (): void => {
      for (const [key, {at, confirmed}] of held) {
        if (Date.now() - at < SHELL_CANCEL_NOTICE_MS) continue
        held.delete(key)
        if (confirmed) ledger.settle(key)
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
