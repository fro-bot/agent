import type {CacheSaveResult} from './cache-save-result.js'

import {describe, expect, it} from 'vitest'

import {cacheSaveSpanResult} from './cache-save-span.js'

describe('cacheSaveSpanResult', () => {
  it.each(['cache-rejected', 'cache-error'] as const)(
    'records %s as succeeded with reason store-only when the object store persisted',
    outcome => {
      // #given the Actions cache write was rejected or errored but the store persisted
      const saved: CacheSaveResult = {cachePersisted: false, storePersisted: true, outcome}

      // #when
      const result = cacheSaveSpanResult(saved)

      // #then the state is durable, so the phase is not a failure and the detail stays in the reason
      expect(result).toEqual({outcome: 'succeeded', reason: 'store-only'})
    },
  )

  it.each(['cache-rejected', 'cache-error'] as const)('still records %s as failed when nothing persisted', outcome => {
    // #given neither backend persisted
    const saved: CacheSaveResult = {cachePersisted: false, storePersisted: false, outcome}

    // #when
    const result = cacheSaveSpanResult(saved)

    // #then
    expect(result).toEqual({outcome: 'failed', reason: outcome})
  })

  it('records a persisted cache write as succeeded', () => {
    // #given
    const saved: CacheSaveResult = {cachePersisted: true, storePersisted: false, outcome: 'persisted'}

    // #when / #then
    expect(cacheSaveSpanResult(saved)).toEqual({outcome: 'succeeded', reason: 'persisted'})
  })
})
