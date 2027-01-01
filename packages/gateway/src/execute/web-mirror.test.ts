import type {RunState} from '@fro-bot/runtime'
import type {RunTask} from './run.js'

import {describe, expect, it, vi} from 'vitest'

import {makeStoredRuns} from './stored-runs.fixture.js'
import {closeDropped} from './waiting-line.js'
import {admitMirror, createWebMirror, endRun, holdTerminal, mirrorNotice} from './web-mirror.js'

function mirror() {
  const frames: {text: string; final: boolean}[] = []
  const web = createWebMirror((text, options) => frames.push({text, final: options?.final === true}))
  web.admit()
  return {web, frames}
}

describe('createWebMirror', () => {
  it('streams the answer and the notices, and ends with all of it once', () => {
    // #given
    const {web, frames} = mirror()

    // #when
    web.notice('Queued')
    web.append('the ')
    web.append('answer')
    web.notice('Not saved')
    web.finish()
    web.finish()

    // #then
    expect(frames).toEqual([
      {text: 'Queued', final: false},
      {text: '\n\nthe ', final: false},
      {text: 'answer', final: false},
      {text: '\n\nNot saved', final: false},
      {text: 'Queued\n\nthe answer\n\nNot saved', final: true},
    ])
  })

  it('publishes nothing until its run is admitted, and then what came before, in order', () => {
    // #given a turn with no record yet
    const frames: string[] = []
    const web = createWebMirror((text, options) => frames.push(options?.final === true ? `final: ${text}` : text))
    web.notice('first')
    web.append('second')
    web.finish()
    expect(frames).toEqual([])

    // #when
    web.admit()
    web.append(' third')
    web.finish()
    web.append('too late')

    // #then
    expect(frames).toEqual(['first', '\n\nsecond', ' third', 'final: first\n\nsecond third'])
  })

  it('never lets a failing observer reach the run', () => {
    // #given
    const web = createWebMirror(() => {
      throw new Error('boom')
    })
    web.admit()

    // #then
    expect(() => {
      web.append('x')
      web.notice('y')
      web.finish()
    }).not.toThrow()
  })
})

describe('endRun', () => {
  it('tells the thread, sends the final frame, and only then announces the status, once', async () => {
    // #given an admitted run
    const events: string[] = []
    admitMirror(
      'run-end',
      createWebMirror((text, options) => events.push(options?.final === true ? `final: ${text}` : text)),
    )

    // #when
    await endRun(
      'run-end',
      () => {
        events.push('status')
      },
      async () => mirrorNotice('run-end', 'notice'),
    )
    mirrorNotice('run-end', 'after the end')

    // #then
    expect(events).toEqual(['notice', 'final: notice', 'status'])
  })

  it('still ends the run when its thread cannot be told', async () => {
    // #given
    const announce = vi.fn()

    // #when
    const ending = endRun('run-untold', announce, async () => Promise.reject(new Error('no')))

    // #then
    await expect(ending).rejects.toThrow('no')
    expect(announce).toHaveBeenCalledOnce()
  })
})

describe('a dropped turn whose record cannot be written', () => {
  it('is let go of without a status', async () => {
    // #given a mirrored turn whose record the store does not have
    const published: string[] = []
    admitMirror(
      'run-unwritten',
      createWebMirror(text => published.push(text)),
    )
    const observe = vi.fn(async () => {})
    const task = {
      runId: 'run-unwritten',
      adoptionEtag: 'stale',
      threadId: 'thread',
      request: {binding: {owner: 'acme', repo: 'widget'}, replySink: {send: async () => undefined}},
    } as unknown as RunTask
    const logger = {debug: () => {}, info: () => {}, warn: () => {}, error: () => {}}

    // #when
    await closeDropped(
      {coordinationConfig: makeStoredRuns().config, identity: 'gateway', logger, runObserver: {observe}},
      [task],
      'dropped',
    )
    const before = [...published]
    mirrorNotice('run-unwritten', 'later')

    // #then
    expect(published).toEqual(before)
    expect(observe).not.toHaveBeenCalled()
  })
})

const state = (phase: RunState['phase']) => ({run_id: 'r', phase}) as RunState

describe('holdTerminal', () => {
  it('passes a running state at once and a terminal one only on release', async () => {
    // #given
    const observe = vi.fn(async () => {})
    const held = holdTerminal({observe})

    // #when
    await held.observe(state('EXECUTING'))
    await held.observe(state('COMPLETED'))

    // #then
    expect(observe).toHaveBeenCalledExactlyOnceWith(state('EXECUTING'))

    // #when
    await held.release()

    // #then
    expect(observe).toHaveBeenLastCalledWith(state('COMPLETED'))
  })

  it('passes everything once released', async () => {
    // #given
    const observe = vi.fn(async () => {})
    const held = holdTerminal({observe})
    await held.release()

    // #when
    await held.observe(state('FAILED'))

    // #then
    expect(observe).toHaveBeenCalledExactlyOnceWith(state('FAILED'))
  })
})
