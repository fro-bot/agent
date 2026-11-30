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

const fakeHandle = (shutdown: () => Promise<unknown>) => ({shutdown: vi.fn(shutdown)})
const fakeProvider = (stop: () => Promise<unknown> = async () => {}) => ({stop: vi.fn(stop)})
/** A rejection with no reason at all, the case a falsy-check on the caught value would swallow. */
const rejectWithNoReason = async (): Promise<never> =>
  // eslint-disable-next-line prefer-promise-reject-errors
  Promise.reject()
const hang = async (): Promise<void> => new Promise<void>(() => {})

/** What `promise` rejected with, or `undefined` when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

const SHORT = {serverTimeoutMs: 50, providerTimeoutMs: 50} as const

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
    const hanging = fakeHandle(hang)
    const provider = fakeProvider()

    // #when the run is disposed with a short per-handle timeout
    const disposal = disposeSandboxes({handles: [rejecting, hanging, healthy], providers: [provider], roots, ...SHORT})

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
    const disposal = disposeSandboxes({handles: [handle], providers: [failing], roots, ...SHORT})

    // #then the roots are gone and the failure is surfaced
    const error = await rejectionOf(disposal)
    for (const root of roots) expect(existsSync(root)).toBe(false)
    expect(error).toBeInstanceOf(AggregateError)
  }, 5_000)

  it('resolves and removes the roots when everything shuts down cleanly, tolerating a root that is already gone', async () => {
    // #given clean handles, a clean provider, one real root and a root this test created and already removed
    const root = fakeRoot()
    const gone = fakeRoot()
    rmSync(gone, {recursive: true, force: true})
    const handle = fakeHandle(async () => {})
    const provider = fakeProvider()

    // #when disposed
    await disposeSandboxes({handles: [handle], providers: [provider], roots: [root, gone], ...SHORT})

    // #then nothing is thrown and the root is removed
    expect(handle.shutdown).toHaveBeenCalledOnce()
    expect(provider.stop).toHaveBeenCalledOnce()
    expect(existsSync(root)).toBe(false)
  }, 5_000)

  it('keeps going after a hung provider and a failed removal, and keeps every original error', async () => {
    // #given a rejecting server, a hung provider, and a removal that fails for the first root only
    const roots = [fakeRoot(), fakeRoot(), fakeRoot()]
    const shutdownError = new Error('shutdown exploded')
    const removalError = new Error('EBUSY: cannot remove the first root')
    const remove = vi.fn((root: string): void => {
      if (root === roots[0]) throw removalError
      rmSync(root, {recursive: true, force: true})
    })
    const handle = fakeHandle(async () => {
      throw shutdownError
    })
    const hungProvider = fakeProvider(hang)

    // #when disposed
    const disposal = disposeSandboxes({handles: [handle], providers: [hungProvider], roots, remove, ...SHORT})
    const error = await rejectionOf(disposal)

    // #then removal was attempted for every root, and the later roots are gone
    expect(remove).toHaveBeenCalledTimes(3)
    expect(existsSync(roots[1] as string)).toBe(false)
    expect(existsSync(roots[2] as string)).toBe(false)

    // #then the shutdown error, the provider timeout and the removal error all survive, and the message does not claim a full cleanup
    expect(error).toBeInstanceOf(AggregateError)
    const {errors, message} = error as AggregateError
    expect(errors).toHaveLength(3)
    expect(errors).toContain(shutdownError)
    expect(errors).toContain(removalError)
    expect(errors.some(item => item instanceof Error && /provider stop.*timed out/i.test(item.message))).toBe(true)
    expect(message).toMatch(/attempted/)
    expect(message).not.toMatch(/every root was still removed/)
  }, 5_000)

  it('surfaces a rejection that carries no reason', async () => {
    // #given a server and a provider that reject with nothing
    const root = fakeRoot()
    const handle = fakeHandle(rejectWithNoReason)
    const provider = fakeProvider(rejectWithNoReason)

    // #when disposed
    const error = await rejectionOf(
      disposeSandboxes({handles: [handle], providers: [provider], roots: [root], ...SHORT}),
    )

    // #then both failures are in the aggregate, as undefined, and the root is still removed
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([undefined, undefined])
    expect(existsSync(root)).toBe(false)
  }, 5_000)

  it('gives a server shutdown a longer deadline than a provider stop', async () => {
    // #given a server that needs 150 ms and a provider that never answers
    const root = fakeRoot()
    const slow = fakeHandle(async () => new Promise<void>(resolve => setTimeout(resolve, 150)))
    const hungProvider = fakeProvider(hang)

    // #when the server deadline is 1 s and the provider's is 30 ms
    const error = await rejectionOf(
      disposeSandboxes({
        handles: [slow],
        providers: [hungProvider],
        roots: [root],
        serverTimeoutMs: 1_000,
        providerTimeoutMs: 30,
      }),
    )

    // #then only the provider timed out; the slow server was waited for
    expect(error).toBeInstanceOf(AggregateError)
    const {errors} = error as AggregateError
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toMatch(/provider stop.*timed out after 30 ms/i)
    expect(existsSync(root)).toBe(false)
  }, 5_000)
})
