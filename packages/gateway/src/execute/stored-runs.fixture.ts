/**
 * An in-memory object store with the store's ETag rules, for tests that run the real run-record code and read the
 * stored records back.
 */

import type {CoordinationConfig, RunState} from '@fro-bot/runtime'

import {err, ok} from '@fro-bot/runtime'
import {vi} from 'vitest'

export function makeStoredRuns() {
  const objects = new Map<string, {data: string; etag: string}>()
  let version = 0
  const config: CoordinationConfig = {
    storeAdapter: {
      upload: vi.fn(async () => ok(undefined)),
      download: vi.fn(async () => ok(undefined)),
      list: vi.fn(async (prefix: string) => ok([...objects.keys()].filter(key => key.startsWith(prefix)))),
      getObject: vi.fn(async (key: string) => {
        const found = objects.get(key)
        return found === undefined ? err(new Error('NoSuchKey')) : ok({...found})
      }),
      conditionalPut: vi.fn(async (key: string, data: string, options: {ifNoneMatch?: string; ifMatch?: string}) => {
        const found = objects.get(key)
        if (options.ifNoneMatch === '*' && found !== undefined) return err(new Error('precondition failed'))
        if (options.ifMatch !== undefined && options.ifMatch !== found?.etag) {
          return err(new Error('precondition failed'))
        }
        version += 1
        objects.set(key, {data, etag: `etag-${version}`})
        return ok({etag: `etag-${version}`})
      }),
    },
    storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }
  const records = (): RunState[] =>
    [...objects.entries()]
      .filter(([key]) => key.includes('/runs/'))
      .map(([, object]) => JSON.parse(object.data) as RunState)
  return {config, records}
}
