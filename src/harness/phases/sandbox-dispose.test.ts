import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {disposeSandboxes} from './sandbox-dispose.fixture.js'

const made: string[] = []

/** A directory with a file in it, standing in for a sandbox root with its plugin cache. */
function fakeRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sandbox-dispose-test-'))
  made.push(root)
  mkdirSync(path.join(root, 'home', 'cache'), {recursive: true})
  writeFileSync(path.join(root, 'home', 'cache', 'plugin.js'), 'x')
  return root
}

const fakeHandle = (shutdown: () => Promise<void>) => ({shutdown: vi.fn(shutdown)})
const fakeProvider = (stop: () => Promise<void> = async () => {}) => ({stop: vi.fn(stop)})

/** What `promise` rejected with, or `undefined` when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

describe('disposeSandboxes', () => {
  afterEach(() => {
    for (const root of made.splice(0)) rmSync(root, {recursive: true, force: true})
  })

  it('removes every root and surfaces the errors when one shutdown rejects and another hangs', async () => {
    // #given three servers: one fine, one that rejects, one that never settles, and three sandbox roots
    const roots = [fakeRoot(), fakeRoot(), fakeRoot()]
    const rejection = new Error('shutdown exploded')
    const healthy = fakeHandle(async () => {})
    const rejecting = fakeHandle(async () => {
      throw rejection
    })
    const hanging = fakeHandle(async () => new Promise<void>(() => {}))
    const provider = fakeProvider()

    // #when the run is disposed with a short per-handle timeout
    const disposal = disposeSandboxes({
      handles: [rejecting, hanging, healthy],
      providers: [provider],
      roots,
      timeoutMs: 50,
    })

    // #then no root survives, however the shutdowns went
    const error = await rejectionOf(disposal)
    for (const root of roots) expect(existsSync(root)).toBe(false)

    // #then the failures are surfaced together, rejection and timeout both
    expect(error).toBeInstanceOf(AggregateError)
    const {errors} = error as AggregateError
    expect(errors).toHaveLength(2)
    expect(errors).toContain(rejection)
    expect(errors.some(item => item instanceof Error && /timed out/i.test(item.message))).toBe(true)

    // #then every handle was asked to stop and the provider stopped
    expect(healthy.shutdown).toHaveBeenCalledOnce()
    expect(rejecting.shutdown).toHaveBeenCalledOnce()
    expect(hanging.shutdown).toHaveBeenCalledOnce()
    expect(provider.stop).toHaveBeenCalledOnce()
  }, 5_000)

  it('removes every root even when a provider fails to stop', async () => {
    // #given a provider whose stop rejects
    const roots = [fakeRoot(), fakeRoot()]
    const handle = fakeHandle(async () => {})
    const failing = fakeProvider(async () => {
      throw new Error('stop exploded')
    })

    // #when disposed
    const disposal = disposeSandboxes({handles: [handle], providers: [failing], roots, timeoutMs: 50})

    // #then the roots are gone and the failure is surfaced
    const error = await rejectionOf(disposal)
    for (const root of roots) expect(existsSync(root)).toBe(false)
    expect(error).toBeInstanceOf(AggregateError)
  }, 5_000)

  it('resolves and removes the roots when everything shuts down cleanly, tolerating a root that is already gone', async () => {
    // #given clean handles, a clean provider, one real root and one that no longer exists
    const root = fakeRoot()
    const gone = path.join(os.tmpdir(), 'sandbox-dispose-test-already-gone')
    const handle = fakeHandle(async () => {})
    const provider = fakeProvider()

    // #when disposed
    await disposeSandboxes({handles: [handle], providers: [provider], roots: [root, gone], timeoutMs: 50})

    // #then nothing is thrown and the root is removed
    expect(handle.shutdown).toHaveBeenCalledOnce()
    expect(provider.stop).toHaveBeenCalledOnce()
    expect(existsSync(root)).toBe(false)
  }, 5_000)
})
