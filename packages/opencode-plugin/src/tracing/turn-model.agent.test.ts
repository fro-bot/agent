/** The agent of tool spans and of title and compaction requests (fro-bot/agent#2403). */

import type {Observation} from './observation.js'

import {describe, expect, it} from 'vitest'

import {byCall, SES, STEP, turn} from './turn-model.conventions.testing.js'
import {replay} from './turn-model.testing.js'

describe('the agent of a tool span', () => {
  it('falls back to the owning session’s agent when the hook never fired', () => {
    // #given a refused call: no execute.before hook ran for it
    const records = turn([{id: 'c1', name: 'write', messageId: STEP, succeeded: false}])

    // #then the span still names the agent that owns the session
    expect(byCall(records, 'c1')?.agent).toBe('build')
  })

  it('prefers the agent the hook reported', () => {
    // #given a hook that names another agent
    const records = turn([{id: 'c1', name: 'read', messageId: STEP, succeeded: true, hookAgent: 'plan'}])

    // #then
    expect(byCall(records, 'c1')?.agent).toBe('plan')
  })

  it('prefers the agent of the request that asked for the call over the session’s first agent, when the session switched agents', () => {
    // #given one execution that ran a request as `build`, then switched to `plan`, whose call is refused before any hook runs
    let time = 0
    const at = (): number => (time += 1)
    const observations: Observation[] = [
      {kind: 'prompt', at: at(), sessionId: SES, messageId: 'm1', delivery: 'steer', content: 'hi'},
      {kind: 'inbox.enqueued', at: at(), sessionId: SES, inboxId: 'm1', item: 'user'},
      {kind: 'execution.started', at: at(), sessionId: SES},
      {kind: 'inbox.delivered', at: at(), sessionId: SES, inboxId: 'm1'},
    ]
    const request = (agent: string, step: string): void => {
      const hook = at()
      observations.push(
        {kind: 'request', at: hook, sessionId: SES, requestKind: 'primary', agent, model: 'm', provider: 'p'},
        {kind: 'step.started', at: at(), sessionId: SES, messageId: step, started: hook, agent},
      )
    }
    request('build', 's1')
    observations.push({
      kind: 'step.ended',
      at: at(),
      sessionId: SES,
      messageId: 's1',
      finish: 'stop',
      rawFinish: 'stop',
    })
    request('plan', 's2')
    observations.push(
      {kind: 'tool.named', at: at(), sessionId: SES, callId: 'c-plan', tool: 'write'},
      {kind: 'tool.called', at: at(), sessionId: SES, callId: 'c-plan', messageId: 's2', executed: false},
      {kind: 'tool.ended', at: at(), sessionId: SES, callId: 'c-plan', succeeded: false},
      {kind: 'step.ended', at: at(), sessionId: SES, messageId: 's2', finish: 'stop', rawFinish: 'stop'},
      {kind: 'execution.ended', at: at(), sessionId: SES, outcome: 'succeeded'},
    )

    // #when
    const refused = byCall(replay(observations).records, 'c-plan')

    // #then the span names the agent of the request that asked, not the session's first agent
    expect(refused?.agent).toBe('plan')
  })

  it('stays unset when neither the hook nor the session has an agent', () => {
    // #given a request that named no agent
    const records = turn([{id: 'c1', name: 'write', messageId: STEP, succeeded: false}], {agent: undefined})

    // #then nothing is guessed
    expect(byCall(records, 'c1')?.agent).toBeUndefined()
  })
})

describe('the agent of a hookless call once its request’s binding turns uncertain (#683 item 1)', () => {
  /**
   * The session ran `build` first, then a request as `plan` asked for a refused call (no hook fires). `lost` says when the loss
   * lands: after the call ended but before its step did (the span is held), or before the call ends (it is not).
   */
  const replayPlanCall = (options: {
    readonly loss: 'none' | 'before-end' | 'after-end'
    readonly hookAgent?: string
    readonly sessionAgent?: string | undefined
  }): ReturnType<typeof byCall> => {
    let time = 0
    const at = (): number => (time += 1)
    const sessionAgent = 'sessionAgent' in options ? options.sessionAgent : 'build'
    const observations: Observation[] = [
      {kind: 'prompt', at: at(), sessionId: SES, messageId: 'm1', delivery: 'steer', content: 'hi'},
      {kind: 'inbox.enqueued', at: at(), sessionId: SES, inboxId: 'm1', item: 'user'},
      {kind: 'execution.started', at: at(), sessionId: SES},
      {kind: 'inbox.delivered', at: at(), sessionId: SES, inboxId: 'm1'},
    ]
    const hook = at()
    // The session's first request names the session's agent; the second, which asks for the call, names another.
    observations.push(
      {
        kind: 'request',
        at: hook,
        sessionId: SES,
        requestKind: 'primary',
        agent: sessionAgent,
        model: 'm',
        provider: 'p',
      },
      {kind: 'step.started', at: at(), sessionId: SES, messageId: 's1', started: hook, agent: sessionAgent},
      {kind: 'step.ended', at: at(), sessionId: SES, messageId: 's1', finish: 'stop', rawFinish: 'stop'},
    )
    const second = at()
    observations.push(
      {
        kind: 'request',
        at: second,
        sessionId: SES,
        requestKind: 'primary',
        // With no session agent the request's hook names none either: only its step does, so only the (uncertain) binding knows.
        agent: sessionAgent === undefined ? undefined : 'plan',
        model: 'm',
        provider: 'p',
        // A known tool list is what holds the span for its verdict.
        content: {tools: {read: {description: 'Read a file'}}},
      },
      {kind: 'step.started', at: at(), sessionId: SES, messageId: 's2', started: second, agent: 'plan'},
      {kind: 'tool.named', at: at(), sessionId: SES, callId: 'c-plan', tool: 'write'},
      {kind: 'tool.called', at: at(), sessionId: SES, callId: 'c-plan', messageId: 's2', executed: false},
    )
    if (options.hookAgent !== undefined) {
      observations.push({
        kind: 'tool.before',
        at: at(),
        sessionId: SES,
        callId: 'c-plan',
        tool: 'write',
        agent: options.hookAgent,
        input: {},
      })
    }
    if (options.loss === 'before-end') observations.push({kind: 'loss', at: at(), sessionIds: [SES], reason: 'test'})
    observations.push({kind: 'tool.ended', at: at(), sessionId: SES, callId: 'c-plan', succeeded: false})
    if (options.loss === 'after-end') observations.push({kind: 'loss', at: at(), sessionIds: [SES], reason: 'test'})
    observations.push(
      {kind: 'step.ended', at: at(), sessionId: SES, messageId: 's2', finish: 'stop', rawFinish: 'stop'},
      {kind: 'execution.ended', at: at(), sessionId: SES, outcome: 'succeeded'},
    )
    return byCall(replay(observations).records, 'c-plan')
  }

  it('keeps the asking request’s agent while its binding stays certain', () => {
    // #given no loss
    const refused = replayPlanCall({loss: 'none'})

    // #then the request that asked is the agent, as before
    expect(refused?.agent).toBe('plan')
  })

  it('falls back to the session’s agent when a loss lands before the held span is released', () => {
    // #given a hookless call whose request agent ('plan') and session agent ('build') differ, and a loss after the call ended and
    // before its step did: the span is held, then released with the binding uncertain
    const refused = replayPlanCall({loss: 'after-end'})

    // #then the copied request agent is not trusted: the session's agent stands, and the verdict is gone as before
    expect(refused?.agent).toBe('build')
    expect(refused?.offered).toBeUndefined()
  })

  it('falls back to the session’s agent when a loss lands while the call is still running', () => {
    // #given the same call, with the loss before it ends
    const refused = replayPlanCall({loss: 'before-end'})

    // #then
    expect(refused?.agent).toBe('build')
    expect(refused?.offered).toBeUndefined()
  })

  it.each(['after-end', 'before-end'] as const)(
    'prefers the before-hook agent over both when the loss lands %s',
    loss => {
      // #given a hook that named its own agent
      const refused = replayPlanCall({loss, hookAgent: 'review'})

      // #then the hook's agent is the call's own, whatever the binding did
      expect(refused?.agent).toBe('review')
    },
  )

  it.each(['after-end', 'before-end'] as const)(
    'leaves the agent unset when none but the request’s is known (%s)',
    loss => {
      // #given a session with no agent of its own and no hook: only the (now uncertain) request named one
      const refused = replayPlanCall({loss, sessionAgent: undefined})

      // #then nothing is guessed
      expect(refused?.agent).toBeUndefined()
    },
  )
})

describe('requests that are not an agent’s', () => {
  it.each(['title', 'compaction'] as const)(
    'records no agent for a %s request, whose name is a framework constant',
    requestKind => {
      // #given a request of that kind that reports an agent name
      const observations: Observation[] = [
        {kind: 'prompt', at: 1, sessionId: SES, messageId: 'm1', delivery: 'steer', content: 'hi'},
        {kind: 'inbox.enqueued', at: 2, sessionId: SES, inboxId: 'm1', item: 'user'},
        {kind: 'execution.started', at: 3, sessionId: SES},
        {kind: 'inbox.delivered', at: 4, sessionId: SES, inboxId: 'm1'},
        {kind: 'request', at: 5, sessionId: SES, requestKind, agent: requestKind, model: 'm', provider: 'p'},
        {kind: 'execution.ended', at: 7, sessionId: SES, outcome: 'succeeded'},
      ]

      // #when it is replayed
      const chat = replay(observations).records.find(record => record.kind === 'chat')

      // #then the span has no agent: the request kind says what it is
      expect(chat).toMatchObject({kind: 'chat', requestKind})
      expect(chat?.agent).toBeUndefined()
    },
  )

  it('still records the agent of a primary request', () => {
    // #given a primary request
    const records = turn([])

    // #then
    expect(records.find(record => record.kind === 'chat')?.agent).toBe('build')
  })
})
