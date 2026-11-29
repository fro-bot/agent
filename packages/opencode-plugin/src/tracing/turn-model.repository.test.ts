/** One repository per trace: asked once when the trace's first span is built, and carried by every span of the trace. */

import {describe, expect, it} from 'vitest'

import {recordedFixtures} from './turn-model.fixtures.js'
import {replay} from './turn-model.testing.js'

const fixtures = Object.entries(recordedFixtures).map(([name, fixture]) => [name, fixture.observations] as const)

describe('the repository of a trace', () => {
  it.each(fixtures)(
    'is asked once per trace, for its root session, and is the same on every span (%s)',
    (_name, observations) => {
      // #given a lookup whose answer is different every time it is asked
      const asked: string[] = []
      const {records} = replay(observations, {
        repositoryOf: root => {
          asked.push(root)
          return `acme/repo-${asked.length}`
        },
      })

      // #then each trace has exactly one value, and the lookup ran once for it, with that trace's root session
      const traces = new Set(records.map(record => record.traceId))
      expect(records.length).toBeGreaterThan(0)
      expect(asked).toHaveLength(traces.size)
      for (const traceId of traces) {
        const inTrace = records.filter(record => record.traceId === traceId)
        expect(new Set(inTrace.map(record => record.repository)).size).toBe(1)
        expect(new Set(inTrace.map(record => record.rootSessionId)).size).toBe(1)
        expect(asked).toContain(inTrace[0]?.rootSessionId)
      }
    },
  )

  it('stays unset for the whole trace when the answer was not ready at the first span, and arrives later', () => {
    // #given a lookup that has no answer the first time and one afterwards, as a discovery that finishes mid-trace
    let calls = 0
    const {records} = replay(recordedFixtures['subagent-nested']?.observations ?? [], {
      repositoryOf: () => {
        calls += 1
        return calls === 1 ? undefined : 'acme/late'
      },
    })

    // #then no span of the trace carries it: a trace is never half labelled
    expect(records.length).toBeGreaterThan(1)
    expect(records.every(record => record.repository === undefined)).toBe(true)
  })

  it('carries the answer to every span of the trace when it was ready at the first span, whatever it says later', () => {
    // #given a lookup that answers once and then something else
    let calls = 0
    const {records} = replay(recordedFixtures['subagent-nested']?.observations ?? [], {
      repositoryOf: () => {
        calls += 1
        return calls === 1 ? 'acme/first' : 'acme/other'
      },
    })

    // #then
    expect(records.length).toBeGreaterThan(1)
    expect(records.every(record => record.repository === 'acme/first')).toBe(true)
  })

  it('leaves the repository unset, and still emits every span, when the lookup throws', () => {
    // #given
    const observations = recordedFixtures['subagent-nested']?.observations ?? []
    const expected = replay(observations).records.length
    const {records} = replay(observations, {
      repositoryOf: () => {
        throw new Error('disk on fire')
      },
    })

    // #then
    expect(records).toHaveLength(expected)
    expect(records.every(record => record.repository === undefined)).toBe(true)
  })

  it('is unset when the model has no lookup, as in Action mode', () => {
    const {records} = replay(recordedFixtures['text-turn']?.observations ?? [])
    expect(records.length).toBeGreaterThan(0)
    expect(records.every(record => record.repository === undefined)).toBe(true)
  })
})
