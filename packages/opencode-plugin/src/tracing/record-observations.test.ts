import {describe, expect, it, vi} from 'vitest'

import {TASK_REUSE_REJECTION} from '../task-reuse-guard.js'
import {
  GUARD_REFUSAL_TEXT,
  locationKeyOf,
  observeEvent,
  observeHook,
  ownershipOf,
  registerObservers,
  reportStateOf,
  type LocationRef,
  type ObserverHost,
} from './record-observations.js'
import {createTurnModel, type SpanRecord} from './turn-model.js'
import {renderTrees, sequentialIds} from './turn-model.testing.js'

const SES = 'ses_abc'

const event = (type: string, data: Record<string, unknown>, created = 1_000): unknown => ({
  id: 'evt_1',
  created,
  type,
  data: {sessionID: SES, ...data},
})

const LOCATION_A: LocationRef = {directory: '/work/a'}
const LOCATION_B: LocationRef = {directory: '/work/b'}
/** An event as the server stamps it: the location of the instance that published it sits beside `data`. */
const stamped = (location: unknown, value: unknown): unknown => ({...(value as object), location})

describe('reportStateOf', () => {
  it('reads the state from the report header, not from metadata that says completed on an interim report', () => {
    // #given an interim report: the header says running, the metadata says completed
    const text =
      '<subagent sessionID="ses_1" state="running" description="mid">\nnotes\n\nBackground work still running:'

    // #when / #then the header wins
    expect(reportStateOf(text, {state: 'completed'})).toBe('running')
  })

  it.each([
    ['2.3.2 `<subagent …>`', '<subagent sessionID="ses_1" state="running" description="mid">\nnotes\n</subagent>'],
    [
      '2.4.1 `<background-result kind="subagent" …>`',
      '<background-result kind="subagent" sessionID="ses_1" state="running" description="mid">\nnotes\n</background-result>',
    ],
  ])('reads the header state from the %s form', (_form, text) => {
    // #given an interim report in either server version's header form, with metadata that says completed
    // #when / #then the header wins in both forms (2.4.1 used to fall back to the metadata `completed`)
    expect(reportStateOf(text, {state: 'completed'})).toBe('running')
  })

  it.each([
    ['a `<background-result>` header without a kind', '<background-result sessionID="ses_1" state="running">x'],
    ['a `<background-result>` of another kind', '<background-result kind="shell" id="sh_1" state="running">x'],
    [
      'a `<background-result>` of a kind that only starts with subagent',
      '<background-result kind="subagents" state="running">x',
    ],
    ['a `<background-result>` header with no state', '<background-result kind="subagent" sessionID="ses_1">x'],
    [
      'a `<background-result>` header that closes before the state',
      '<background-result kind="subagent">\n state="running"',
    ],
    ['a `<background-result>` header with an unterminated state', '<background-result kind="subagent" state="running'],
    ['text that merely contains a header later', 'x <background-result kind="subagent" state="running">'],
  ])('falls back to metadata for %s', (_label, text) => {
    // #given a header that is not a subagent report header
    // #when / #then the metadata decides, and nothing is invented without it
    expect(reportStateOf(text, {state: 'completed'})).toBe('completed')
    expect(reportStateOf(text, undefined)).toBeUndefined()
  })

  it('falls back to metadata when the text has no header, and to nothing when neither has a state', () => {
    // #given text that is not a subagent report
    // #when / #then
    expect(reportStateOf('plain text', {state: 'completed'})).toBe('completed')
    expect(reportStateOf(undefined, undefined)).toBeUndefined()
    expect(reportStateOf('<subagent ses_1>', {})).toBeUndefined()
  })

  it.each([
    ['<subagent sessionID="ses_1" description="x">'],
    ['<background-result kind="subagent" sessionID="ses_1" description="x">'],
  ])('looks only at the head of a huge report: %s', header => {
    // #given a state marker far past the header window, inside the body
    const text = `${header}\n${'a'.repeat(5000)} state="running"`

    // #when / #then the body is not read, so the metadata decides
    expect(reportStateOf(text, {state: 'completed'})).toBe('completed')
  })
})

describe('observeEvent', () => {
  it('reads a session creation for attribution only: it carries no directory, whatever its location says', () => {
    // #given session.created events with a location, without one, and with a malformed one
    const created = (data: Record<string, unknown>) => observeEvent(event('session.created', {...data}))

    // #then the observation holds who and what, never where
    expect(created({location: {directory: '/work/widget'}, parentID: 'ses_0', agent: 'build'})).toEqual({
      kind: 'session.created',
      at: 1_000,
      sessionId: SES,
      parentSessionId: 'ses_0',
      agent: 'build',
    })
    expect(created({})).toEqual({kind: 'session.created', at: 1_000, sessionId: SES})
    expect(created({location: 'nope'})).toEqual({kind: 'session.created', at: 1_000, sessionId: SES})
  })

  describe('the directory a step ran in', () => {
    /** A `session.step.started` with the server's envelope: `location` sits beside `data`, not inside it. */
    const step = (location: unknown): unknown => ({
      ...(event('session.step.started', {assistantMessageID: 'msg_1', started: 5, agent: 'build'}) as object),
      ...(location === undefined ? {} : {location}),
    })

    it('reads it from the envelope’s location, not from the event’s data', () => {
      // #given a step whose envelope says where it ran, and whose data names another directory
      const withData = {
        ...(step({directory: '/work/widget'}) as object),
        data: {sessionID: SES, assistantMessageID: 'msg_1', started: 5, location: {directory: '/elsewhere'}},
      }

      // #then
      expect(observeEvent(withData)).toMatchObject({kind: 'step.started', directory: '/work/widget'})
    })

    it('is absent when the envelope has no location', () => {
      expect(observeEvent(step(undefined))).toMatchObject({kind: 'step.started', directory: undefined})
    })

    it.each([
      ['a relative path', {directory: 'work/widget'}],
      ['a dot path', {directory: '.'}],
      ['an empty path', {directory: ''}],
      ['a path with a NUL', {directory: '/work/wid\0get'}],
      ['a path past the bound', {directory: `/${'a'.repeat(512)}`}],
      ['a number', {directory: 42}],
      ['a non-object location', 'nope'],
      ['a workspace-backed location', {directory: '/work/widget', workspaceID: 'wrk_1'}],
    ])('is absent for %s, and the step is still observed', (_name, location) => {
      expect(observeEvent(step(location))).toMatchObject({kind: 'step.started', sessionId: SES, directory: undefined})
    })

    it('keeps a path at the bound, and a location whose workspace is null or undefined', () => {
      const edge = `/${'a'.repeat(511)}`
      expect(observeEvent(step({directory: edge}))).toMatchObject({directory: edge})
      expect(observeEvent(step({directory: '/w', workspaceID: null}))).toMatchObject({directory: '/w'})
      expect(observeEvent(step({directory: '/w', workspaceID: undefined}))).toMatchObject({directory: '/w'})
    })

    it('is read from no other event: a location on any other kind yields no directory field', () => {
      const ended = {
        ...(event('session.step.ended', {assistantMessageID: 'msg_1', finish: 'stop'}) as object),
        location: {directory: '/work/widget'},
      }
      expect(observeEvent(ended)).not.toHaveProperty('directory')
    })
  })

  it('maps the events the model reads', () => {
    // #given / #when / #then
    expect(observeEvent(event('session.execution.started', {}))).toEqual({
      kind: 'execution.started',
      at: 1_000,
      sessionId: SES,
    })
    expect(observeEvent(event('session.execution.interrupted', {reason: 'user'}))).toMatchObject({
      kind: 'execution.ended',
      outcome: 'interrupted',
      reason: 'user',
    })
    expect(
      observeEvent(event('session.execution.failed', {error: {type: 'provider.internal', message: 'x', status: 503}})),
    ).toMatchObject({
      outcome: 'failed',
      error: {type: 'provider.internal', status: 503},
    })
    expect(
      observeEvent(
        event('session.step.ended', {
          assistantMessageID: 'msg_1',
          finish: 'stop',
          rawFinish: 'stop',
          tokens: {input: 70, output: 13, reasoning: 7, cache: {read: 30, write: 0}},
          cost: 0.5,
        }),
      ),
    ).toMatchObject({
      kind: 'step.ended',
      usage: {input: 70, output: 13, reasoning: 7, cacheRead: 30, cacheWrite: 0},
      cost: 0.5,
    })
    expect(observeEvent(event('session.text.ended', {assistantMessageID: 'msg_1', text: 'hello'}))).toMatchObject({
      kind: 'output',
      part: 'text',
      text: 'hello',
    })
    expect(observeEvent(event('session.renamed', {title: 'T'}))).toMatchObject({kind: 'title', title: 'T'})
    expect(observeEvent(event('session.usage.updated', {tokens: {input: 1, output: 1}}))).toMatchObject({kind: 'usage'})
  })

  it('carries the step’s own start time, the number the join reads, and nothing for a value that is not a finite number', () => {
    // #given step starts with a start time, with none, and with values that are not numbers
    const data = {sessionID: 's', assistantMessageID: 'a', agent: 'build', model: {id: 'm', providerID: 'p'}}

    // #then only a finite number is kept
    expect(observeEvent(event('session.step.started', {...data, started: 1_700_000_000_123}))).toMatchObject({
      kind: 'step.started',
      started: 1_700_000_000_123,
    })
    for (const started of [undefined, 'soon', Number.NaN, Number.POSITIVE_INFINITY, null, {}]) {
      const observed = observeEvent(event('session.step.started', {...data, started}))
      expect(observed).toMatchObject({kind: 'step.started', messageId: 'a'})
      expect((observed as {started?: unknown}).started).toBeUndefined()
    }
  })

  it.each([
    ['2.3.2', '<subagent sessionID="ses_c" state="running" description="d">x'],
    ['2.4.1', '<background-result kind="subagent" sessionID="ses_c" state="running" description="d">x'],
  ])('reads a subagent report (%s form) from the item, with the header state and the child id', (_version, text) => {
    // #given an interim report item
    const raw = event('session.inbox.enqueued', {
      inboxID: 'msg_9',
      item: {
        type: 'synthetic',
        payload: {text, metadata: {source: 'subagent', childID: 'ses_c', state: 'completed'}},
      },
    })

    // #when / #then
    expect(observeEvent(raw)).toMatchObject({
      kind: 'inbox.enqueued',
      item: 'synthetic',
      inboxId: 'msg_9',
      childSessionId: 'ses_c',
      reportState: 'running',
    })
  })

  it('reads the dispatch link from a tool event, and an error type from a failed one', () => {
    // #given
    const ok = observeEvent(
      event('session.tool.success', {
        assistantMessageID: 'm',
        id: 'call_1',
        metadata: {sessionID: 'ses_c', truncated: false},
      }),
    )
    const failed = observeEvent(
      event('session.tool.failed', {
        assistantMessageID: 'm',
        id: 'call_2',
        error: {type: 'permission.rejected', message: 'no'},
      }),
    )

    // #then
    expect(ok).toMatchObject({kind: 'tool.ended', succeeded: true, childSessionId: 'ses_c', truncated: false})
    expect(failed).toMatchObject({
      kind: 'tool.ended',
      succeeded: false,
      errorType: 'permission.rejected',
      message: 'no',
    })
  })

  it('names a call from the input-started event and opens it from the called event, with a snapshot of its arguments', () => {
    // #given the two events a tool call publishes before it runs (verified against v2.3.2 `publish-llm-event.ts`)
    const args = {path: 'README.md'}
    const named = observeEvent(
      event('session.tool.input.started', {assistantMessageID: 'm', id: 'call_1', name: 'read'}),
    )
    const called = observeEvent(
      event('session.tool.called', {assistantMessageID: 'm', id: 'call_1', input: args, executed: false}),
    )
    args.path = 'EDITED'

    // #then the name is known before the call, and the call carries the step, whether the provider ran it, and the arguments as they were
    expect(named).toEqual({
      kind: 'tool.named',
      at: 1000,
      sessionId: 'ses_abc',
      callId: 'call_1',
      tool: 'read',
    })
    expect(called).toMatchObject({
      kind: 'tool.called',
      callId: 'call_1',
      messageId: 'm',
      executed: false,
      input: {path: 'README.md'},
    })
  })

  it('marks a provider-executed call, and gives a call with no input an empty-object input', () => {
    // #given
    const called = observeEvent(
      event('session.tool.called', {assistantMessageID: 'm', id: 'call_2', input: {}, executed: true}),
    )

    // #then
    expect(called).toMatchObject({kind: 'tool.called', executed: true, input: {}})
  })

  it('carries a successful tool event’s content as a result snapshot, and a failed one none', () => {
    // #given
    const content = [{type: 'text', text: 'file body'}]
    const ok = observeEvent(
      event('session.tool.success', {
        assistantMessageID: 'm',
        id: 'call_1',
        content,
        metadata: {truncated: true},
        executed: false,
      }),
    )
    const failed = observeEvent(
      event('session.tool.failed', {
        assistantMessageID: 'm',
        id: 'call_2',
        error: {type: 'tool.execution', message: 'no'},
        executed: true,
      }),
    )
    content[0] = {type: 'text', text: 'EDITED'}

    // #then
    expect(ok).toMatchObject({
      kind: 'tool.ended',
      succeeded: true,
      executed: false,
      result: {content: [{type: 'text', text: 'file body'}], metadata: {truncated: true}},
    })
    expect(failed).toMatchObject({kind: 'tool.ended', succeeded: false, executed: true})
    expect(Reflect.get(failed ?? {}, 'result')).toBeUndefined()
  })

  it('keeps its copy of the guard’s refusal text equal to the guard’s', () => {
    // #given / #when / #then
    expect(GUARD_REFUSAL_TEXT).toBe(TASK_REUSE_REJECTION)
  })

  it('tags a failed call whose message is this plugin’s own reuse-guard refusal, and no other', () => {
    // #given the guard's fixed text, and a failure that merely resembles it
    const guard = observeEvent(
      event('session.tool.failed', {
        assistantMessageID: 'm',
        id: 'c1',
        error: {type: 'unknown', message: TASK_REUSE_REJECTION},
      }),
    )
    const other = observeEvent(
      event('session.tool.failed', {
        assistantMessageID: 'm',
        id: 'c2',
        error: {type: 'unknown', message: `${TASK_REUSE_REJECTION} `},
      }),
    )

    // #then
    expect(guard).toMatchObject({kind: 'tool.ended', succeeded: false, errorType: 'plugin.reuse-guard'})
    expect(other).toMatchObject({kind: 'tool.ended', errorType: 'unknown'})
  })

  it('yields no observation, and never throws, for a drifted or unrelated shape', () => {
    // #given payloads that lack a field, have the wrong type, or are not events
    const drifted: unknown[] = [
      undefined,
      null,
      'text',
      42,
      {},
      {type: 'session.step.ended', created: 1, data: {sessionID: SES}},
      {type: 'session.step.ended', created: 'late', data: {sessionID: SES, assistantMessageID: 'm'}},
      {type: 'session.inbox.enqueued', created: 1, data: {sessionID: SES, item: 'user'}},
      {type: 'session.tool.success', created: 1, data: {sessionID: SES}},
      event('session.text.delta', {delta: 'x'}),
      event('provider.updated', {}),
    ]

    // #when / #then
    for (const raw of drifted) expect(() => observeEvent(raw)).not.toThrow()
    expect(drifted.map(raw => observeEvent(raw))).toEqual(drifted.map(() => undefined))
  })
})

describe('observeHook', () => {
  it('maps the request hooks to request kinds with the content the span will carry', () => {
    // #given the four request hooks
    const payload = {
      sessionID: SES,
      agent: 'build',
      model: {id: 'gpt', providerID: 'openai'},
      system: [],
      messages: [],
      tools: {},
      options: {},
    }

    // #when / #then
    for (const [hook, kind] of [
      ['context', 'primary'],
      ['compaction', 'compaction'],
      ['title', 'title'],
      ['generate', 'generate'],
    ] as const) {
      expect(observeHook(`session.${hook}`, payload, 5)).toMatchObject({
        kind: 'request',
        requestKind: kind,
        agent: 'build',
        model: 'gpt',
        provider: 'openai',
        at: 5,
      })
    }
  })

  it('maps tool hooks, taking the child session id only from a subagent result', () => {
    // #given an after hook for a subagent and one for another tool with the same metadata shape
    const after = (tool: string): unknown => ({
      tool,
      sessionID: SES,
      id: 'call_1',
      agent: 'build',
      messageID: 'm',
      status: 'completed',
      result: {output: 'x', metadata: {sessionID: 'ses_child', status: 'running'}},
    })

    // #then
    expect(
      observeHook('tool.execute.before', {sessionID: SES, id: 'c', tool: 'read', messageID: 'msg_1', input: {}}, 1),
    ).toMatchObject({
      kind: 'tool.before',
      messageId: 'msg_1',
    })
    expect(observeHook('tool.execute.after', after('subagent'), 1)).toMatchObject({
      kind: 'tool.after',
      childSessionId: 'ses_child',
    })
    expect(observeHook('tool.execute.after', after('read'), 1)).toMatchObject({
      kind: 'tool.after',
      childSessionId: undefined,
    })
  })

  it('flags an interrupted tool from its error metadata', () => {
    // #given a failed after hook
    const raw = {
      tool: 'shell',
      sessionID: SES,
      id: 'c',
      agent: 'build',
      messageID: 'm',
      status: 'error',
      error: {_tag: 'Tool.Error', metadata: {interrupted: true}},
    }

    // #when / #then
    expect(observeHook('tool.execute.after', raw, 1)).toMatchObject({
      status: 'error',
      interrupted: true,
      result: undefined,
    })
  })

  it('reads a retry decision', () => {
    // #given
    const raw = {
      sessionID: SES,
      attempt: 2,
      error: {type: 'provider.internal', message: 'x', status: 503},
      decision: {retry: true, delay: 5},
    }

    // #then
    expect(observeHook('session.retry', raw, 1)).toMatchObject({
      kind: 'retry',
      attempt: 2,
      willRetry: true,
      error: {status: 503},
    })
  })

  it('yields nothing for a payload without a session id or an id it needs', () => {
    // #given / #then
    expect(observeHook('session.prompt', {messageID: 'm'}, 1)).toBeUndefined()
    expect(observeHook('session.prompt', {sessionID: SES}, 1)).toBeUndefined()
    expect(observeHook('tool.execute.before', {sessionID: SES, tool: 'read'}, 1)).toBeUndefined()
    expect(observeHook('session.unknown', {sessionID: SES}, 1)).toBeUndefined()
    expect(observeHook('session.prompt', 'nope', 1)).toBeUndefined()
  })
})

function fakeHost(location: LocationRef = LOCATION_A) {
  const sessionHooks = new Map<string, (event: unknown) => void>()
  const toolHooks = new Map<string, (event: unknown) => void>()
  const events: unknown[] = []
  let release: (() => void) | undefined
  const host = {
    location,
    session: {
      hook: vi.fn(async (name: string, callback: (event: unknown) => void) => {
        sessionHooks.set(name, callback)
      }),
    },
    tool: {
      hook: vi.fn(async (name: string, callback: (event: unknown) => void) => {
        toolHooks.set(name, callback)
      }),
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (const item of events) yield item
          await new Promise<void>(resolve => {
            release = resolve
          })
        },
      }),
    },
  }
  return {host: host as never, sessionHooks, toolHooks, events, release: () => release?.()}
}

describe('registerObservers', () => {
  it('registers every hook the model needs and passes observations on', async () => {
    // #given a host
    const {host, sessionHooks, toolHooks, events, release} = fakeHost()
    events.push(stamped(LOCATION_A, event('session.execution.started', {})))
    const seen: unknown[] = []

    // #when the observers register and the hooks and the event stream deliver
    const stop = await registerObservers(
      host,
      observation => seen.push(observation),
      () => 7,
    )
    sessionHooks.get('prompt')?.({sessionID: SES, messageID: 'm', prompt: {text: 'x'}, delivery: 'steer'})
    toolHooks.get('execute.before')?.({sessionID: SES, id: 'c', tool: 'read', input: {}})
    await new Promise(resolve => setTimeout(resolve, 5))
    stop()
    release()

    // #then all six session hooks and both tool hooks exist, and the observations arrived, with the hook clock
    expect([...sessionHooks.keys()].toSorted((a, b) => a.localeCompare(b))).toEqual([
      'compaction',
      'context',
      'generate',
      'prompt',
      'retry',
      'title',
    ])
    expect([...toolHooks.keys()].toSorted((a, b) => a.localeCompare(b))).toEqual(['execute.after', 'execute.before'])
    expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({kind: 'prompt', at: 7})]))
    expect(seen.map(item => (item as {kind: string}).kind).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'execution.started',
      'prompt',
      'tool.before',
    ])
  })

  it('stamps the directory of the location it serves on the prompt, request and retry hooks, and on no other observation', async () => {
    // #given an activation of a location with a directory
    const {host, sessionHooks, toolHooks, release} = fakeHost({directory: '/work/widget'})
    const seen: Record<string, unknown>[] = []
    await registerObservers(host, observation => seen.push(observation as unknown as Record<string, unknown>))

    // #when a prompt, a request, a retry, a title and a tool hook run
    sessionHooks.get('prompt')?.({sessionID: SES, messageID: 'm', prompt: {text: 'x'}})
    sessionHooks.get('context')?.({sessionID: SES, system: [], messages: [], tools: {}})
    sessionHooks.get('retry')?.({sessionID: SES, decision: {attempt: 1, willRetry: true, error: {type: 'x'}}})
    sessionHooks.get('title')?.({sessionID: SES, title: 't'})
    toolHooks.get('execute.before')?.({sessionID: SES, id: 'c', tool: 'read', input: {}})
    release()

    // #then the first three carry the directory, which the pipeline takes off, and the others none
    const byKind = Object.fromEntries(seen.map(item => [item.kind as string, item.directory]))
    expect(byKind.prompt).toBe('/work/widget')
    expect(byKind.request).toBe('/work/widget')
    expect(byKind.retry).toBe('/work/widget')
    expect(byKind.title).toBeUndefined()
    expect(byKind['tool.before']).toBeUndefined()
  })

  it.each([
    ['a workspace-backed location', {directory: '/work/widget', workspaceID: 'wrk_1'}],
    ['a relative one', {directory: 'work/widget'}],
  ])('stamps no directory for %s', async (_name, location) => {
    const {host, sessionHooks, release} = fakeHost(location)
    const seen: Record<string, unknown>[] = []
    await registerObservers(host, observation => seen.push(observation as unknown as Record<string, unknown>))

    sessionHooks.get('prompt')?.({sessionID: SES, messageID: 'm', prompt: {text: 'x'}})
    release()

    expect(seen).toHaveLength(1)
    expect(seen[0]?.directory).toBeUndefined()
  })

  it('never changes a hook payload and never lets a failing consumer reach the host', async () => {
    // #given a consumer that throws, and a payload
    const {host, sessionHooks, release} = fakeHost()
    await registerObservers(host, () => {
      throw new Error('consumer failed')
    })
    const payload = {sessionID: SES, messageID: 'm', prompt: {text: 'x'}, delivery: 'steer'}
    const before = structuredClone(payload)

    // #when the hook runs
    const result = sessionHooks.get('prompt')?.(payload)
    release()

    // #then it returns nothing, does not throw, and left the payload alone
    expect(result).toBeUndefined()
    expect(payload).toEqual(before)
  })
})

/** One server-wide event stream, as the host hands it to every activation: each subscriber sees every event. */
function sharedFeed() {
  const subscribers = new Set<(event: unknown) => void>()
  const subscribe: ObserverHost['event']['subscribe'] = options => ({
    async *[Symbol.asyncIterator]() {
      const queue: unknown[] = []
      let wake: (() => void) | undefined
      const push = (item: unknown): void => {
        queue.push(item)
        wake?.()
      }
      subscribers.add(push)
      options?.signal?.addEventListener('abort', () => wake?.())
      try {
        while (options?.signal?.aborted !== true) {
          const next = queue.shift()
          if (next === undefined) {
            await new Promise<void>(resolve => {
              wake = resolve
            })
            continue
          }
          yield next
        }
      } finally {
        subscribers.delete(push)
      }
    },
  })
  return {
    subscribe,
    publish: (item: unknown): void => {
      for (const push of subscribers) push(item)
    },
    subscriberCount: (): number => subscribers.size,
  }
}

/** A recorder for `location` on `feed`, with the hooks it registered and every observation it emitted. */
async function recorderOn(feed: ReturnType<typeof sharedFeed>, location: LocationRef) {
  const hooks = new Map<string, (event: unknown) => void>()
  const seen: {kind: string; sessionId: string}[] = []
  const host: ObserverHost = {
    location,
    session: {
      hook: async (name, callback) => {
        hooks.set(`session.${name}`, callback)
      },
    },
    tool: {
      hook: async (name, callback) => {
        hooks.set(`tool.${name}`, callback)
      },
    },
    event: {subscribe: feed.subscribe},
  }
  const stop = await registerObservers(host, observation => {
    seen.push({kind: observation.kind, sessionId: 'sessionId' in observation ? observation.sessionId : ''})
  })
  return {seen, stop, call: (name: string, payload: unknown) => hooks.get(name)?.(payload)}
}

const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

describe('a recorder only observes the sessions of its own location', () => {
  it('exports only its own session’s events when two locations share one event feed', async () => {
    // #given recorders for locations A and B on one feed, as one server with two projects open runs them
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    const b = await recorderOn(feed, LOCATION_B)

    // #when each location's session publishes a turn, stamped with its location, and both recorders see both
    for (const [session, location] of [
      ['ses_a', LOCATION_A],
      ['ses_b', LOCATION_B],
    ] as const) {
      feed.publish(stamped(location, event('session.inbox.delivered', {sessionID: session, inboxID: 'msg_1'})))
      // The server leaves the execution lifecycle unstamped (it publishes it outside any location).
      feed.publish(event('session.execution.started', {sessionID: session}))
      feed.publish(stamped(location, event('session.tool.called', {sessionID: session, id: 'call_1'})))
      feed.publish(event('session.execution.succeeded', {sessionID: session}))
    }
    await settle()
    a.stop()
    b.stop()

    // #then each recorder observed its own session alone, lifecycle included, and nothing of the other's
    const turn = (session: string) => [
      {kind: 'inbox.delivered', sessionId: session},
      {kind: 'execution.started', sessionId: session},
      {kind: 'tool.called', sessionId: session},
      {kind: 'execution.ended', sessionId: session},
    ]
    expect(a.seen).toEqual(turn('ses_a'))
    expect(b.seen).toEqual(turn('ses_b'))
  })

  it('treats one directory in two workspaces as two locations', async () => {
    // #given two recorders on the same directory in different workspaces
    const feed = sharedFeed()
    const plain = await recorderOn(feed, {directory: '/work/a'})
    const one = await recorderOn(feed, {directory: '/work/a', workspaceID: 'wrk_1'})
    const two = await recorderOn(feed, {directory: '/work/a', workspaceID: 'wrk_2'})

    // #when a session of each publishes
    feed.publish(stamped({directory: '/work/a'}, event('session.execution.started', {sessionID: 'ses_plain'})))
    feed.publish(
      stamped({directory: '/work/a', workspaceID: 'wrk_1'}, event('session.execution.started', {sessionID: 'ses_1'})),
    )
    feed.publish(
      stamped({directory: '/work/a', workspaceID: 'wrk_2'}, event('session.execution.started', {sessionID: 'ses_2'})),
    )
    await settle()

    // #then each took its own
    expect(plain.seen.map(item => item.sessionId)).toEqual(['ses_plain'])
    expect(one.seen.map(item => item.sessionId)).toEqual(['ses_1'])
    expect(two.seen.map(item => item.sessionId)).toEqual(['ses_2'])
  })

  it('keeps an owned event that only arrives on the bus, with no hook behind it', async () => {
    // #given a recorder and an event of its location that no hook ever reported
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)

    // #when
    feed.publish(stamped(LOCATION_A, event('session.tool.success', {sessionID: 'ses_a', id: 'call_9'})))
    await settle()

    // #then it is observed
    expect(a.seen).toEqual([{kind: 'tool.ended', sessionId: 'ses_a'}])
  })

  it('drops an event whose ownership cannot be established', async () => {
    // #given a recorder, and a session it knows is its own through one hook call
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    a.call('session.prompt', {sessionID: 'ses_a', messageID: 'm', prompt: {text: 'x'}, delivery: 'steer'})
    a.seen.length = 0

    // #when unstamped events arrive for a session it has never seen, and events with a malformed location arrive
    feed.publish(event('session.execution.failed', {sessionID: 'ses_unknown'}))
    feed.publish(stamped('nope', event('session.execution.started', {sessionID: 'ses_a'})))
    feed.publish(stamped({workspaceID: 'wrk_1'}, event('session.execution.started', {sessionID: 'ses_a'})))
    // #and an unstamped event of the session it does know
    feed.publish(event('session.execution.started', {sessionID: 'ses_a'}))
    await settle()

    // #then only the known session's unstamped event is taken
    expect(a.seen).toEqual([{kind: 'execution.started', sessionId: 'ses_a'}])
  })

  it('reads a creation’s ownership from its payload, and matches a directory however it is written', async () => {
    // #given a recorder
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)

    // #when a creation is stamped elsewhere but names this location, one is the reverse, and a step has a trailing slash
    feed.publish(
      stamped(LOCATION_B, event('session.created', {sessionID: 'ses_own', location: {directory: '/work/a'}})),
    )
    feed.publish(
      stamped(LOCATION_A, event('session.created', {sessionID: 'ses_foreign', location: {directory: '/work/b'}})),
    )
    feed.publish(stamped({directory: '/work/a/'}, event('session.execution.started', {sessionID: 'ses_slash'})))
    await settle()

    // #then
    expect(a.seen.map(item => item.sessionId)).toEqual(['ses_own', 'ses_slash'])
  })

  it('stops while the subscription is pending: it ends at once and observes nothing more', async () => {
    // #given a recorder with no event to read, so its subscription waits on `next()`
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    await settle()
    expect(feed.subscriberCount()).toBe(1)

    // #when it stops, with nothing published to wake it
    a.stop()
    await settle()

    // #then the subscription ended on its own, without waiting for another event
    expect(feed.subscriberCount()).toBe(0)

    // #when events and hooks arrive late
    feed.publish(stamped(LOCATION_A, event('session.execution.started', {sessionID: 'ses_a'})))
    a.call('session.prompt', {sessionID: 'ses_a', messageID: 'm', prompt: {text: 'late'}, delivery: 'steer'})
    a.call('tool.execute.before', {sessionID: 'ses_a', id: 'c', tool: 'read', input: {}})
    await settle()

    // #then nothing more was observed
    expect(a.seen).toEqual([])
  })
})

describe('a session’s ownership follows the session', () => {
  /** `session.moved` as the server publishes it: the destination is in the payload; the envelope may name the source. */
  const moved = (session: string, to: LocationRef, envelope?: LocationRef): unknown => {
    const item = event('session.moved', {sessionID: session, location: to, projectID: 'prj_1'})
    return envelope === undefined ? item : stamped(envelope, item)
  }
  const started = (session: string): unknown => event('session.execution.started', {sessionID: session})
  const ended = (session: string): unknown => event('session.execution.succeeded', {sessionID: session})
  const kinds = (recorder: {seen: {kind: string}[]}): string[] => recorder.seen.map(item => item.kind)

  it('moves a session idle from one location to another: the destination gets the next execution, the source no second root', async () => {
    // #given recorders for A and B, and a session created in A that has run one execution
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    const b = await recorderOn(feed, LOCATION_B)
    feed.publish(
      stamped(LOCATION_A, event('session.created', {sessionID: 'ses_m', location: LOCATION_A, projectID: 'prj_1'})),
    )
    feed.publish(started('ses_m'))
    feed.publish(ended('ses_m'))

    // #when it moves to B while idle, and runs again with an unstamped start and end
    feed.publish(moved('ses_m', LOCATION_B, LOCATION_A))
    feed.publish(started('ses_m'))
    feed.publish(ended('ses_m'))
    await settle()

    // #then A has only the first execution, and B only the second
    expect(kinds(a)).toEqual(['session.created', 'execution.started', 'execution.ended'])
    expect(kinds(b)).toEqual(['execution.started', 'execution.ended'])
  })

  it('lets a session that moves away mid-execution settle the open trace, and nothing after it', async () => {
    // #given a session of A with an execution under way
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    const b = await recorderOn(feed, LOCATION_B)
    a.call('session.prompt', {sessionID: 'ses_m', messageID: 'm', prompt: {text: 'x'}, delivery: 'steer'})
    feed.publish(started('ses_m'))
    await settle()
    a.seen.length = 0

    // #when the runner moves it to B at a step boundary, the same execution ends, and a later one starts
    feed.publish(moved('ses_m', LOCATION_B))
    feed.publish(event('session.usage.updated', {sessionID: 'ses_m'}))
    feed.publish(ended('ses_m'))
    feed.publish(started('ses_m'))
    feed.publish(ended('ses_m'))
    await settle()

    // #then A saw the end of the execution it had open, and neither the usage update nor the next execution
    expect(kinds(a)).toEqual(['execution.ended'])
    expect(kinds(b)).toEqual(['usage', 'execution.ended', 'execution.started', 'execution.ended'])
  })

  it('takes a session back when it moves to this location', async () => {
    // #given a session that left A for B
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    feed.publish(stamped(LOCATION_A, event('session.inbox.delivered', {sessionID: 'ses_m', inboxID: 'i'})))
    feed.publish(moved('ses_m', LOCATION_B))
    await settle()
    a.seen.length = 0

    // #when it moves back
    feed.publish(moved('ses_m', LOCATION_A))
    feed.publish(started('ses_m'))
    await settle()

    // #then A observes its next execution
    expect(kinds(a)).toEqual(['execution.started'])
  })

  it('lets go of a session that is deleted', async () => {
    // #given a session of A
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    feed.publish(stamped(LOCATION_A, event('session.inbox.delivered', {sessionID: 'ses_m', inboxID: 'i'})))
    feed.publish(started('ses_m'))
    await settle()
    a.seen.length = 0

    // #when it is deleted, and an unstamped event of that id arrives
    feed.publish(event('session.deleted', {sessionID: 'ses_m'}))
    feed.publish(started('ses_m'))
    await settle()

    // #then nothing more is observed
    expect(a.seen).toEqual([])
  })
})

/** A recorder whose observations feed its own turn model, as the pipeline does. */
async function modelRecorder(feed: ReturnType<typeof sharedFeed>, location: LocationRef) {
  const model = createTurnModel({ids: sequentialIds()})
  const records: SpanRecord[] = []
  let clock = 1_000
  const hooks = new Map<string, (event: unknown) => void>()
  const host = {
    location,
    session: {
      hook: async (name: string, callback: (event: unknown) => void) => {
        hooks.set(`session.${name}`, callback)
      },
    },
    tool: {hook: async () => {}},
    event: {subscribe: feed.subscribe},
  }
  const stop = await registerObservers(
    host,
    observation => {
      records.push(...model.observe(observation))
    },
    () => (clock += 1),
  )
  return {
    model,
    records,
    stop,
    call: (name: string, payload: unknown) => hooks.get(name)?.(payload),
    tick: () => (clock += 1),
  }
}

describe('a moved session finishes the generation it had in flight', () => {
  const moved = (session: string, to: LocationRef): unknown =>
    event('session.moved', {sessionID: session, location: to, projectID: 'prj_1'})
  const usage = (session: string, created: number): unknown =>
    event('session.usage.updated', {sessionID: session}, created)
  const generateHook = {
    agent: 'build',
    model: {id: 'm', providerID: 'p'},
    system: [{type: 'text', text: 'system'}],
    messages: [{id: 'm1', role: 'user', content: [{type: 'text', text: 'hi'}]}],
    tools: {},
  }

  it('exports the source’s generation as a successful trace when the session moved before its usage arrived', async () => {
    // #given a standalone generation in A, and a session that moves to B while it is in flight
    const feed = sharedFeed()
    const a = await modelRecorder(feed, LOCATION_A)
    a.call('session.generate', {sessionID: 'ses_g', ...generateHook})
    feed.publish(moved('ses_g', LOCATION_B))
    await settle()

    // #when its completion arrives, unstamped as the server publishes it
    feed.publish(usage('ses_g', a.tick()))
    await settle()

    // #then A settled it as one successful standalone trace, and has nothing left open
    expect(renderTrees(a.records)).toMatch(/invoke_agent build \[root ses_g\] ok standalone=generate/)
    expect(renderTrees(a.records)).toMatch(/chat generate ok/)
    expect(a.model.flush(a.tick())).toEqual([])
  })

  it('never reopens a trace in the source for a later turn in the destination', async () => {
    // #given the same, settled
    const feed = sharedFeed()
    const a = await modelRecorder(feed, LOCATION_A)
    a.call('session.generate', {sessionID: 'ses_g', ...generateHook})
    feed.publish(moved('ses_g', LOCATION_B))
    feed.publish(usage('ses_g', a.tick()))
    await settle()
    const settled = a.records.length

    // #when a turn then runs in B: its enqueue is stamped B, its lifecycle and usage are not
    feed.publish(
      stamped(
        LOCATION_B,
        event('session.inbox.enqueued', {sessionID: 'ses_g', inboxID: 'i2', item: {type: 'user'}}, a.tick()),
      ),
    )
    feed.publish(event('session.execution.started', {sessionID: 'ses_g'}, a.tick()))
    feed.publish(usage('ses_g', a.tick()))
    feed.publish(event('session.execution.succeeded', {sessionID: 'ses_g'}, a.tick()))
    feed.publish(usage('ses_g', a.tick()))
    await settle()

    // #then A exported nothing more and holds nothing open
    expect(a.records).toHaveLength(settled)
    expect(a.model.flush(a.tick())).toEqual([])
  })

  it('behaves as before for a move with no generation in flight: the source takes no usage', async () => {
    // #given a session of A that moves while idle
    const feed = sharedFeed()
    const a = await recorderOn(feed, LOCATION_A)
    feed.publish(stamped(LOCATION_A, event('session.inbox.delivered', {sessionID: 'ses_g', inboxID: 'i'})))
    feed.publish(moved('ses_g', LOCATION_B))
    await settle()
    a.seen.length = 0

    // #when usage arrives
    feed.publish(usage('ses_g', 5_000))
    await settle()

    // #then A takes none of it
    expect(a.seen).toEqual([])
  })
})

describe('locationKeyOf and ownershipOf', () => {
  it('names a location by its normalized directory and workspace, and nothing else', () => {
    // #then
    expect(locationKeyOf({directory: '/work/a/'})).toBe(locationKeyOf({directory: '/work/a'}))
    expect(locationKeyOf({directory: '/work/a', workspaceID: null})).toBe(locationKeyOf({directory: '/work/a'}))
    expect(locationKeyOf({directory: '/work/a', workspaceID: 'w'})).not.toBe(locationKeyOf({directory: '/work/a'}))
    expect(locationKeyOf({directory: '/'})).toBeDefined()
    expect(locationKeyOf({directory: ''})).toBeUndefined()
    expect(locationKeyOf({directory: '/work/a', workspaceID: 7})).toBeUndefined()
    expect(locationKeyOf(undefined)).toBeUndefined()
  })

  it('calls an event foreign, own or unstamped by its envelope, and everything foreign when the recorder’s own location is unusable', () => {
    // #given
    const key = locationKeyOf(LOCATION_A)
    const started = event('session.execution.started', {})

    // #then
    expect(ownershipOf(stamped(LOCATION_A, started), key)).toBe('own')
    expect(ownershipOf(stamped(LOCATION_B, started), key)).toBe('foreign')
    expect(ownershipOf(started, key)).toBe('unstamped')
    expect(ownershipOf(stamped('nope', started), key)).toBe('foreign')
    expect(ownershipOf(stamped(LOCATION_A, started), undefined)).toBe('foreign')
    expect(ownershipOf('nope', key)).toBe('foreign')
  })
})
