import type {DispatchOutcome} from '../github/dispatch.js'
import type {
  OperatorDispatchErrorBody,
  OperatorDispatchOutcome,
  OperatorDispatchRequest,
  OperatorDispatchResponse,
  OperatorError,
} from './index.js'

import {describe, expect, expectTypeOf, it} from 'vitest'

describe('POST /operator/dispatch contract types', () => {
  it('the contract outcome is exactly the dispatcher outcome', () => {
    // #given the gateway's dispatcher outcome and the contract's wire outcome
    // #when compared at the type level (a compile error here means one side drifted)
    // #then they are the same type, so the route's `{outcome}` body is the contract shape by construction
    expectTypeOf<OperatorDispatchOutcome>().toEqualTypeOf<DispatchOutcome>()
  })

  it('every error body is an operator error', () => {
    // #given the dispatch error bodies
    // #when compared with the shared operator error envelope
    // #then each is assignable to it
    expectTypeOf<OperatorDispatchErrorBody>().toMatchTypeOf<OperatorError>()
  })

  it('accepts a request with and without an idempotency key', () => {
    // #given the two request shapes a client sends
    const bare: OperatorDispatchRequest = {repo: 'acme/widget', task: 'fix the build'}
    const keyed: OperatorDispatchRequest = {...bare, idempotencyKey: 'k-1'}

    // #when / #then the key is optional
    expect(bare.idempotencyKey).toBeUndefined()
    expect(keyed.idempotencyKey).toBe('k-1')
  })

  it('narrows the response on the outcome discriminant', () => {
    // #given an accepted response whose run was not named by GitHub
    const response: OperatorDispatchResponse = {outcome: {outcome: 'accepted', owner: 'acme', repo: 'widget'}}

    // #when narrowed
    const outcome = response.outcome
    const runId = outcome.outcome === 'accepted' ? outcome.runId : undefined

    // #then a missing run id is a real acceptance, not an error
    expect(outcome.outcome).toBe('accepted')
    expect(runId).toBeUndefined()
  })
})
