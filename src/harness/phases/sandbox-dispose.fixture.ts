/**
 * Teardown for the real-binary V2 integration suites (`execute-v2.integration.test.ts`,
 * `system-policy.integration.test.ts`).
 *
 * A sandbox root can hold a plugin npm cache of about half a GiB, so removing the roots must not depend on every server
 * shutting down cleanly: a `shutdown()` that throws or hangs used to skip the removal and leak every sandbox of the run.
 */

import {rmSync} from 'node:fs'

export interface DisposeSandboxesOptions {
  readonly handles: readonly {readonly shutdown: () => Promise<unknown>}[]
  readonly providers: readonly {readonly stop: () => Promise<unknown>}[]
  /** Directories to remove: every sandbox root, plus anything shared across them (the plugin cache). */
  readonly roots: readonly string[]
  /**
   * Deadline for each server `shutdown()`. It must exceed the runtime's own shutdown budget (interrupt settle + exit +
   * kill confirm): the race stops waiting without cancelling, so a deadline inside that budget would let the roots be
   * removed under a server that is still exiting.
   */
  readonly serverTimeoutMs: number
  /** Deadline for each provider `stop()`. */
  readonly providerTimeoutMs: number
  /** Removes one root. Default: recursive, forced `rmSync`. A seam for a removal that fails. */
  readonly remove?: (root: string) => void
}

type Settled = {readonly failed: false} | {readonly failed: true; readonly error: unknown}

/**
 * Runs `step` and reports whether it rejected or ran past `timeoutMs`. Success is tracked apart from the reason, so a
 * rejection with no reason (`Promise.reject()`) still counts as a failure.
 */
async function settle(label: string, timeoutMs: number, step: () => Promise<unknown>): Promise<Settled> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    await Promise.race([Promise.resolve().then(step), timeout])
    return {failed: false}
  } catch (error) {
    return {failed: true, error}
  } finally {
    clearTimeout(timer)
  }
}

function collect(failures: unknown[], settled: readonly Settled[]): void {
  for (const outcome of settled) {
    if (outcome.failed) failures.push(outcome.error)
  }
}

const removeRecursively = (root: string): void => {
  rmSync(root, {recursive: true, force: true})
}

/**
 * Stops every server and provider, then attempts to remove every root, whatever happened before. Failures are collected
 * and thrown as one `AggregateError` after the removals, so they stay visible without leaving directories behind.
 */
export async function disposeSandboxes(options: DisposeSandboxesOptions): Promise<void> {
  const remove = options.remove ?? removeRecursively
  const failures: unknown[] = []
  try {
    collect(
      failures,
      await Promise.all(
        options.handles.map(async (handle, index) =>
          settle(`server shutdown #${index}`, options.serverTimeoutMs, async () => handle.shutdown()),
        ),
      ),
    )
    collect(
      failures,
      await Promise.all(
        options.providers.map(async (provider, index) =>
          settle(`provider stop #${index}`, options.providerTimeoutMs, async () => provider.stop()),
        ),
      ),
    )
  } finally {
    for (const root of options.roots) {
      try {
        remove(root)
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `Sandbox disposal had ${failures.length} failure(s); removal was attempted for all ${options.roots.length} root(s)`,
    )
  }
}
