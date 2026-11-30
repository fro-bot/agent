/**
 * Teardown for the real-binary V2 integration suites (`execute-v2.integration.test.ts`,
 * `system-policy.integration.test.ts`).
 *
 * A sandbox root can hold a plugin npm cache of about half a GiB, so removing the roots must not depend on every server
 * shutting down cleanly: a `shutdown()` that throws or hangs used to skip the removal and leak every sandbox of the run.
 */

import {rmSync} from 'node:fs'

const DEFAULT_STEP_TIMEOUT_MS = 15_000

export interface DisposeSandboxesOptions {
  readonly handles: readonly {readonly shutdown: () => Promise<unknown>}[]
  readonly providers: readonly {readonly stop: () => Promise<unknown>}[]
  /** Directories to remove: every sandbox root, plus anything shared across them (the plugin cache). */
  readonly roots: readonly string[]
  /** Bound on each `shutdown()` and each `stop()`. Default 15 s. */
  readonly timeoutMs?: number
}

/** Runs `step` and returns what it rejected with, or what it timed out with; `undefined` when it finished in time. */
async function settle(label: string, timeoutMs: number, step: () => Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs)
  })
  try {
    await Promise.race([Promise.resolve().then(step), timeout])
    return undefined
  } catch (error) {
    return error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Stops every server and provider, then removes every root, whatever happened before. Failures are collected and thrown
 * as one `AggregateError` after the removal, so they stay visible without leaving directories behind.
 */
export async function disposeSandboxes(options: DisposeSandboxesOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  const failures: unknown[] = []
  try {
    const shutdowns = await Promise.all(
      options.handles.map(async (handle, index) =>
        settle(`server shutdown #${index}`, timeoutMs, async () => handle.shutdown()),
      ),
    )
    failures.push(...shutdowns.filter(failure => failure !== undefined))
    const stops = await Promise.all(
      options.providers.map(async (provider, index) =>
        settle(`provider stop #${index}`, timeoutMs, async () => provider.stop()),
      ),
    )
    failures.push(...stops.filter(failure => failure !== undefined))
  } finally {
    for (const root of options.roots) {
      try {
        rmSync(root, {recursive: true, force: true})
      } catch (error) {
        failures.push(error)
      }
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `Sandbox disposal had ${failures.length} failure(s); every root was still removed`,
    )
  }
}
