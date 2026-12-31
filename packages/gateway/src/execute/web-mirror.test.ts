import type {RunState} from '@fro-bot/runtime'

import {describe, expect, it, vi} from 'vitest'

import {createWebMirror, holdTerminal} from './web-mirror.js'

function mirror() {
  const frames: {text: string; final: boolean}[] = []
  const web = createWebMirror((text, options) => frames.push({text, final: options?.final === true}))
  return {web, frames}
}

describe('createWebMirror', () => {
  it('shows nothing until the turn is one the web asked for', () => {
    // #given a turn asked for in Discord
    const {web, frames} = mirror()

    // #when
    web.append('an answer')
    web.notice('a notice')
    web.finish()

    // #then
    expect(web.shown()).toBe(false)
    expect(frames).toEqual([])
  })

  it('streams the answer and the notices, and ends with all of it once', () => {
    // #given
    const {web, frames} = mirror()
    web.show()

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

  it('never lets a failing observer reach the run', () => {
    // #given
    const web = createWebMirror(() => {
      throw new Error('boom')
    })
    web.show()

    // #then
    expect(() => {
      web.append('x')
      web.notice('y')
      web.finish()
    }).not.toThrow()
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
