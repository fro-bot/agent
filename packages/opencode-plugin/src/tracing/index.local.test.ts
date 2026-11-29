/** What a local trace says about itself, from a session's events to the exported span (fro-bot/agent#2420). */

import type {OnSettings} from './index.js'
import type {ObserverHost} from './record-observations.js'

import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import process from 'node:process'

import {afterEach, beforeEach, describe, expect, it} from 'vitest'

import {startOtlpSink, type OtlpSink} from '../integration.fixture.js'
import {startTracing} from './index.js'

interface WireSpan {
  readonly name: string
  readonly parentSpanId?: string
  readonly attributes?: readonly {readonly key: string; readonly value: {readonly stringValue?: string}}[]
}

const attribute = (span: WireSpan, key: string): string | undefined =>
  span.attributes?.find(entry => entry.key === key)?.value.stringValue

const wireSpans = (body: unknown): WireSpan[] =>
  (body as {resourceSpans: {scopeSpans: {spans: WireSpan[]}[]}[]}).resourceSpans.flatMap(resource =>
    resource.scopeSpans.flatMap(scope => scope.spans),
  )

const REPOSITORY = 'langfuse.trace.metadata.repository'
const TRACE_NAME = 'langfuse.trace.name'
const ENVIRONMENT = 'langfuse.environment'

/** A fake host: records the hooks and replays the events pushed to it. */
function fakeHost() {
  const hooks = new Map<string, (event: unknown) => void>()
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let ended = false
  const host: ObserverHost = {
    session: {
      hook: async (name, callback) => {
        hooks.set(`session.${name}`, callback)
        return {}
      },
    },
    tool: {
      hook: async (name, callback) => {
        hooks.set(`tool.${name}`, callback)
        return {}
      },
    },
    event: {
      subscribe: () =>
        (async function* () {
          for (;;) {
            if (ended) return
            const next = queue.shift()
            if (next === undefined) {
              await new Promise<void>(resolve => {
                wake = resolve
              })
              continue
            }
            yield next
          }
        })(),
    },
  }
  return {
    host,
    call: (name: string, payload: unknown) => hooks.get(name)?.(payload),
    emit: (event: unknown) => {
      queue.push(event)
      wake?.()
    },
    end: () => {
      ended = true
      wake?.()
    },
  }
}

const event = (type: string, data: Record<string, unknown>, created: number): unknown => ({type, created, data})
const settle = async (): Promise<void> => new Promise(resolve => setTimeout(resolve, 60))

interface Turn {
  /** The root session. */
  readonly session: string
  /** `location.directory` of its `session.created` event. Absent: the event names none, or there is none. */
  readonly created?: {readonly directory?: string} | 'none'
}

/** One text turn of `session`. */
async function playTurn(fake: ReturnType<typeof fakeHost>, turn: Turn): Promise<void> {
  const {session} = turn
  const t = 1_700_000_000_000
  if (turn.created !== 'none') {
    fake.emit(
      event(
        'session.created',
        {
          sessionID: session,
          ...(turn.created?.directory === undefined ? {} : {location: {directory: turn.created.directory}}),
        },
        t - 1,
      ),
    )
    // Discovery runs in the background and is never waited for: a real prompt comes long after the session is created.
    await settle()
  }
  fake.call('session.prompt', {sessionID: session, messageID: 'msg_1', delivery: 'steer', prompt: {text: 'hello'}})
  fake.emit(event('session.inbox.enqueued', {sessionID: session, inboxID: 'msg_1', item: {type: 'user'}}, t))
  fake.emit(event('session.execution.started', {sessionID: session}, t + 1))
  fake.emit(event('session.inbox.delivered', {sessionID: session, inboxID: 'msg_1'}, t + 2))
  fake.call('session.context', {
    sessionID: session,
    agent: 'build',
    model: {id: 'm', providerID: 'p'},
    system: [{type: 'text', text: 'system prompt'}],
    messages: [{id: 'msg_1', role: 'user', content: [{type: 'text', text: 'hello'}]}],
    tools: {},
  })
  fake.emit(
    event(
      'session.step.started',
      {sessionID: session, assistantMessageID: 'msg_2', agent: 'build', model: {id: 'm', providerID: 'p'}},
      t + 3,
    ),
  )
  fake.emit(event('session.text.ended', {sessionID: session, assistantMessageID: 'msg_2', text: 'answer'}, t + 4))
  fake.emit(
    event(
      'session.step.ended',
      {
        sessionID: session,
        assistantMessageID: 'msg_2',
        finish: 'stop',
        rawFinish: 'stop',
        tokens: {input: 7, output: 3, reasoning: 0, cache: {read: 0, write: 0}},
        cost: 0,
      },
      t + 5,
    ),
  )
  fake.emit(event('session.execution.succeeded', {sessionID: session}, t + 6))
}

const sinks: OtlpSink[] = []
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'local-identity-'))
})
afterEach(async () => {
  for (const started of sinks.splice(0)) await started.stop()
  rmSync(root, {recursive: true, force: true})
})

/** A directory with a `.git/config` whose origin is `origin` (or no origin at all). */
function checkout(name: string, origin: string | undefined): string {
  const directory = join(root, name)
  mkdirSync(join(directory, '.git'), {recursive: true})
  writeFileSync(
    join(directory, '.git', 'config'),
    origin === undefined ? '[core]\n\tbare = false\n' : `[remote "origin"]\n\turl = ${origin}\n`,
  )
  return directory
}

const LOCAL: OnSettings = {mode: 'on', host: 'local', endpoint: 'http://unused', headers: {}}
const ACTION: OnSettings = {
  mode: 'on',
  host: 'action',
  endpoint: 'http://unused',
  identity: {repository: 'fro-bot/agent', runId: '9', attempt: '1', job: 'j', trigger: 'push'},
}

async function exportTurn(
  settings: OnSettings,
  turn: Turn,
  options: {readonly directory?: string} = {},
): Promise<WireSpan[]> {
  const target = await startOtlpSink()
  sinks.push(target)
  const fake = fakeHost()
  const handle = await startTracing(
    fake.host,
    {...settings, endpoint: target.url},
    {env: {}, log: () => {}, ...(options.directory === undefined ? {} : {directory: options.directory})},
  )
  // The host's own directory is looked up when tracing starts.
  await settle()
  await playTurn(fake, turn)
  await new Promise(resolve => setTimeout(resolve, 50))
  await handle.stop()
  fake.end()
  return target.accepted().flatMap(request => wireSpans(request.body))
}

describe('a local trace', () => {
  it('names its root "opencode session" and carries the repository of its session’s directory on every span', async () => {
    // #given a session created in a checkout whose origin is on github.com
    const directory = checkout('widget', 'https://github.com/acme/widget.git')

    // #when
    const spans = await exportTurn(LOCAL, {session: 'ses_root', created: {directory}})

    // #then
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) expect(attribute(span, REPOSITORY)).toBe('acme/widget')
    const roots = spans.filter(span => span.parentSpanId === undefined)
    expect(roots.map(span => attribute(span, TRACE_NAME))).toEqual(['opencode session'])
    expect(spans.filter(span => span.parentSpanId !== undefined).map(span => attribute(span, TRACE_NAME))).toEqual([
      undefined,
    ])
  })

  it('prefers the directory the session was created in over the host’s', async () => {
    // #given two checkouts
    const created = checkout('widget', 'git@github.com:acme/widget.git')
    const host = checkout('host', 'https://github.com/acme/host.git')

    // #when
    const spans = await exportTurn(LOCAL, {session: 'ses_root', created: {directory: created}}, {directory: host})

    // #then
    for (const span of spans) expect(attribute(span, REPOSITORY)).toBe('acme/widget')
  })

  it.each([
    ['the event names no location', {}],
    ['no session.created event was seen', 'none' as const],
  ])('sets no repository, not the host’s, when %s', async (_label, created) => {
    // #given a host directory that is a github checkout, and a root whose directory the plugin never learned
    const host = checkout('host', 'ssh://git@github.com/acme/host.git')

    // #when
    const spans = await exportTurn(LOCAL, {session: 'ses_root', created}, {directory: host})

    // #then every span exports, and none names a repository: a missing label beats the wrong one
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) expect(attribute(span, REPOSITORY)).toBeUndefined()
  })

  it.each([
    ['another host', 'https://gitlab.com/acme/widget.git'],
    ['an enterprise host', 'https://github.example.com/acme/widget.git'],
    ['a malformed slug', 'https://github.com/acme/widget/extra'],
    ['no origin', undefined],
  ])('sets no repository for %s, and still exports', async (_label, origin) => {
    // #given
    const directory = checkout('widget', origin)

    // #when
    const spans = await exportTurn(LOCAL, {session: 'ses_root', created: {directory}})

    // #then
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) expect(attribute(span, REPOSITORY)).toBeUndefined()
  })

  it('sets no repository for a directory that is not a checkout, or that does not exist', async () => {
    // #given
    const plain = join(root, 'plain')
    mkdirSync(plain)

    // #then
    for (const directory of [plain, join(root, 'missing')]) {
      const spans = await exportTurn(LOCAL, {session: 'ses_root', created: {directory}})
      expect(spans.length).toBeGreaterThan(1)
      for (const span of spans) expect(attribute(span, REPOSITORY)).toBeUndefined()
    }
  })

  describe.skipIf(process.platform === 'win32')('a named pipe where git metadata should be', () => {
    it('exports every span, without a repository, when .git/config is a named pipe', async () => {
      // #given a checkout whose config is a FIFO with no writer: opening it for reading would wait forever
      const directory = join(root, 'pipe-config')
      mkdirSync(join(directory, '.git'), {recursive: true})
      execFileSync('mkfifo', [join(directory, '.git', 'config')])

      // #when a turn runs and the server stops, within the test's own time limit
      const spans = await exportTurn(LOCAL, {session: 'ses_root', created: {directory}}, {directory})

      // #then the host was not held up, and nothing carries a repository
      expect(spans.length).toBeGreaterThan(1)
      for (const span of spans) expect(attribute(span, REPOSITORY)).toBeUndefined()
    })

    it('exports every span, without a repository, when a worktree’s commondir is a named pipe', async () => {
      // #given a linked worktree whose commondir is a FIFO
      const gitdir = join(root, 'store')
      mkdirSync(gitdir)
      writeFileSync(join(gitdir, 'config'), '[remote "origin"]\n\turl = https://github.com/acme/widget.git\n')
      execFileSync('mkfifo', [join(gitdir, 'commondir')])
      const worktree = join(root, 'wt')
      mkdirSync(worktree)
      writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)

      // #when
      const spans = await exportTurn(
        LOCAL,
        {session: 'ses_root', created: {directory: worktree}},
        {directory: worktree},
      )

      // #then
      expect(spans.length).toBeGreaterThan(1)
      for (const span of spans) expect(attribute(span, REPOSITORY)).toBeUndefined()
    })
  })

  it('labels an automation root’s spans, and no other trace’s', async () => {
    // #given an automation session and an ordinary one
    const automation = await exportTurn(LOCAL, {session: 'ses_aut_33136e51', created: 'none'})
    const ordinary = await exportTurn(LOCAL, {session: 'ses_root', created: 'none'})

    // #then
    expect(automation.length).toBeGreaterThan(1)
    for (const span of automation) expect(attribute(span, ENVIRONMENT)).toBe('automation')
    for (const span of ordinary) expect(attribute(span, ENVIRONMENT)).toBeUndefined()
  })
})

describe('an Action trace', () => {
  it('keeps its own name and repository whatever the directory says', async () => {
    // #given a host directory whose origin is another repository
    const directory = checkout('widget', 'https://github.com/acme/widget.git')

    // #when
    const spans = await exportTurn(ACTION, {session: 'ses_root', created: {directory}}, {directory})

    // #then the run's identity stands, and the root keeps the Action's name
    expect(spans.length).toBeGreaterThan(1)
    for (const span of spans) expect(attribute(span, REPOSITORY)).toBe('fro-bot/agent')
    expect(spans.filter(span => span.parentSpanId === undefined).map(span => attribute(span, TRACE_NAME))).toEqual([
      'fro-bot run',
    ])
  })

  it('labels an automation root too', async () => {
    // #when
    const spans = await exportTurn(ACTION, {session: 'ses_aut_33136e51', created: 'none'})

    // #then
    for (const span of spans) expect(attribute(span, ENVIRONMENT)).toBe('automation')
  })
})
