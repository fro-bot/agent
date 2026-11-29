/** The agent of tool spans and of title and compaction requests (fro-bot/agent#2403). */

import type {Observation} from './observation.js'
import type {TurnModelLimits} from './turn-model.js'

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

/**
 * The session ran `build` first, then a request as `plan` asked for a refused call (no hook fires). `lost` says when the loss
 * lands: after the call ended but before its step did (the span is held), or before the call ends (it is not).
 */
const replayPlanCallOf = (options: {
  readonly loss: 'none' | 'before-end' | 'after-end'
  readonly hookAgent?: string
  readonly sessionAgent?: string | undefined
  /** The asking request's tool list was captured, so the call gets an offered verdict. Default: yes. */
  readonly listCaptured?: boolean
  readonly limits?: Partial<TurnModelLimits>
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
      // A known tool list is what gives the call a verdict to hold the span for.
      content: options.listCaptured === false ? undefined : {tools: {read: {description: 'Read a file'}}},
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
  return byCall(replay(observations, options.limits === undefined ? {} : {limits: options.limits}).records, 'c-plan')
}

describe('the agent of a hookless call once its request’s binding turns uncertain (#683 item 1)', () => {
  it('keeps the asking request’s agent while its binding stays certain', () => {
    // #given no loss
    const refused = replayPlanCallOf({loss: 'none'})

    // #then the request that asked is the agent, as before
    expect(refused?.agent).toBe('plan')
  })

  it('falls back to the session’s agent when a loss lands before the held span is released', () => {
    // #given a hookless call whose request agent ('plan') and session agent ('build') differ, and a loss after the call ended and
    // before its step did: the span is held, then released with the binding uncertain
    const refused = replayPlanCallOf({loss: 'after-end'})

    // #then the copied request agent is not trusted: the session's agent stands, and the verdict is gone as before
    expect(refused?.agent).toBe('build')
    expect(refused?.offered).toBeUndefined()
  })

  it('falls back to the session’s agent when a loss lands while the call is still running', () => {
    // #given the same call, with the loss before it ends
    const refused = replayPlanCallOf({loss: 'before-end'})

    // #then
    expect(refused?.agent).toBe('build')
    expect(refused?.offered).toBeUndefined()
  })

  it.each(['after-end', 'before-end'] as const)(
    'prefers the before-hook agent over both when the loss lands %s',
    loss => {
      // #given a hook that named its own agent
      const refused = replayPlanCallOf({loss, hookAgent: 'review'})

      // #then the hook's agent is the call's own, whatever the binding did
      expect(refused?.agent).toBe('review')
    },
  )

  it.each(['after-end', 'before-end'] as const)(
    'leaves the agent unset when none but the request’s is known (%s)',
    loss => {
      // #given a session with no agent of its own and no hook: only the (now uncertain) request named one
      const refused = replayPlanCallOf({loss, sessionAgent: undefined})

      // #then nothing is guessed
      expect(refused?.agent).toBeUndefined()
    },
  )
})

describe('a provisional agent of a hookless call (round 1 of #2422)', () => {
  const replayCall = replayPlanCallOf

  it('is held with the span and dropped on a later loss even when the call has no offered verdict', () => {
    // #given a hookless call whose request's tool list was not captured (so there is no verdict to hold for), and a loss after the
    // call ended and before its step did
    const refused = replayCall({loss: 'after-end', listCaptured: false})

    // #then the request-derived agent did not survive the loss
    expect(refused?.offered).toBeUndefined()
    expect(refused?.agent).toBe('build')
  })

  it('keeps the request’s agent for that call when nothing is lost and the step settles', () => {
    // #given the same call, with no loss
    const refused = replayCall({loss: 'none', listCaptured: false})

    // #then the span was held until its step ended certain, and then trusted
    expect(refused?.agent).toBe('plan')
  })

  it.each([true, false])(
    'names the session’s agent, not the request’s, when the hold queue is full (list captured: %s)',
    listCaptured => {
      // #given no room to hold a span, and no loss at all
      const refused = replayCall({loss: 'none', listCaptured, limits: {maxHeldToolSpans: 0}})

      // #then the span could not wait for its request to settle, so it does not claim that request's agent
      expect(refused?.agent).toBe('build')
      expect(refused?.offered).toBeUndefined()
    },
  )

  it('names the before-hook agent when the queue is full, and none when nothing but the request knows one', () => {
    // #given a hook, then a session with no agent of its own
    const hooked = replayCall({loss: 'none', hookAgent: 'review', limits: {maxHeldToolSpans: 0}})
    const unknown = replayCall({loss: 'none', sessionAgent: undefined, limits: {maxHeldToolSpans: 0}})

    // #then
    expect(hooked?.agent).toBe('review')
    expect(unknown?.agent).toBeUndefined()
  })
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
