import type {HostSurface} from './setup.js'
import type {ToolCallBefore} from './task-reuse-guard.js'

import {afterEach, describe, expect, it, vi} from 'vitest'

import plugin, {FRO_BOT_PLUGIN_ID} from './index.js'
import {SESSION_TOOL_NAMES} from './session-tools.js'
import {setupFroBotPlugin} from './setup.js'
import {TASK_REUSE_REJECTION} from './task-reuse-guard.js'
import {TRACING_LAUNCHER_ENV} from './tracing/settings.js'

type Added = Parameters<Parameters<HostSurface['tool']['transform']>[0]>[0] extends {add: (tool: infer T) => void}
  ? T
  : never
type BeforeCallback = (event: ToolCallBefore) => Promise<void> | void
type AfterCallback = (event: unknown) => void

/** An environment with no launcher variable, no headless marker and no user file anywhere. */
const LOCAL_WITHOUT_FILE = {HOME: '/nonexistent/fro-bot-home', XDG_CONFIG_HOME: '/nonexistent/fro-bot-xdg'}

/** The Action's launcher document with tracing off: enough for the resume guard, which reads only the host. */
const ACTION = JSON.stringify({version: 1, host: 'action', tracing: 'off'})
const ACTION_ENV = {[TRACING_LAUNCHER_ENV]: ACTION}

/** `expect.any(Function)` is typed `any`; the matcher is only ever used as an expected value. */
const anyFunction = expect.any(Function) as unknown

function fakeHost() {
  const added: Added[] = []
  const order: string[] = []
  let before: BeforeCallback | undefined
  const afters: AfterCallback[] = []
  const session = {
    list: vi.fn(async () => ({
      data: [
        {
          id: 'ses_1',
          projectID: 'proj',
          time: {created: 1, updated: 2},
          title: 'a session',
          location: {directory: '/work/repo'},
        },
      ],
    })),
    get: vi.fn(async () => null),
    context: vi.fn(async () => []),
    hook: vi.fn(async () => ({dispose: async () => {}})),
  }
  const host: HostSurface = {
    location: {directory: '/work/repo'},
    session,
    tool: {
      async transform(callback) {
        order.push('tools')
        callback({
          add: tool => {
            added.push(tool)
          },
        })
        return {dispose: async () => {}}
      },
      hook: async (name: string, callback: (event: never) => unknown) => {
        order.push(`hook:${name}`)
        if (name === 'execute.before') before = callback as BeforeCallback
        if (name === 'execute.after') afters.push(callback as AfterCallback)
        return {dispose: async () => {}}
      },
    },
    event: {subscribe: () => (async function* () {})()},
  }
  return {host, session, added, order, before: () => before, after: () => afters[0]}
}

async function started(launcher: string | undefined) {
  const fake = fakeHost()
  const env = launcher === undefined ? LOCAL_WITHOUT_FILE : {[TRACING_LAUNCHER_ENV]: launcher}
  await setupFroBotPlugin(fake.host, {env, log: () => {}})
  return fake
}

describe('plugin identity', () => {
  it('has a stable, explicit id and a setup function', () => {
    // #given the default export the host loads
    // #when / #then
    expect(FRO_BOT_PLUGIN_ID).toBe('fro-bot.opencode-plugin')
    expect(plugin.id).toBe(FRO_BOT_PLUGIN_ID)
    expect(typeof plugin.setup).toBe('function')
  })
})

describe('setupFroBotPlugin', () => {
  it('registers the reuse guard before the tools when a Fro Bot launcher started the server', async () => {
    // #given
    const {host, order} = fakeHost()

    // #when
    await setupFroBotPlugin(host, {env: ACTION_ENV, log: () => {}})

    // #then a failure to register either guard hook must surface before anything else is exposed
    expect(order).toEqual(['hook:execute.before', 'hook:execute.after', 'tools'])
  })

  it('registers no guard hook without a launcher: local and consumer use is stock OpenCode', async () => {
    // #given a workstation: no launcher variable
    const {host, order, before, after} = fakeHost()

    // #when
    await setupFroBotPlugin(host, {env: LOCAL_WITHOUT_FILE, log: () => {}})

    // #then neither hook is registered, so a subagent resume reaches the tool unchecked, and the tools are still exposed
    expect(order).toEqual(['tools'])
    expect(before()).toBeUndefined()
    expect(after()).toBeUndefined()
  })

  it('wires the guard hook to the subagent rule', async () => {
    // #given
    const {host, before} = fakeHost()
    await setupFroBotPlugin(host, {env: ACTION_ENV, log: () => {}})

    // #when / #then
    const hook = before()
    expect(hook).toBeDefined()
    await expect(Promise.resolve(hook?.({tool: 'subagent', input: {sessionID: 'ses_abc'}}))).rejects.toThrow(
      TASK_REUSE_REJECTION,
    )
    await expect(Promise.resolve(hook?.({tool: 'subagent', input: {prompt: 'fresh'}}))).resolves.toBeUndefined()
  })

  describe('the same-run resume wiring', () => {
    const PARENT = 'ses_parent0000000000000000'
    const CHILD = 'ses_child00000000000000000'
    const WORKSPACE = JSON.stringify({version: 1, host: 'workspace'})

    const dispatchEvent = (overrides: Record<string, unknown> = {}) => ({
      tool: 'subagent',
      sessionID: PARENT,
      input: {agent: 'general', description: 'x', prompt: 'do it'},
      status: 'completed',
      result: {metadata: {sessionID: CHILD, status: 'running'}},
      ...overrides,
    })
    const resume = (sessionID: string, caller = PARENT) => ({
      tool: 'subagent',
      sessionID: caller,
      input: {agent: 'general', prompt: 'again', sessionID},
    })

    it('admits a resume of a child the same run dispatched, on the Action host only', async () => {
      // #given an Action launcher, and a fresh dispatch seen by the after hook
      const {before, after} = await started(ACTION)
      after()?.(dispatchEvent())

      // #when / #then the caller can resume it, and a foreign id is still refused
      await expect(Promise.resolve(before()?.(resume(CHILD)))).resolves.toBeUndefined()
      await expect(Promise.resolve(before()?.(resume('ses_foreign000000000000000')))).rejects.toThrow(
        TASK_REUSE_REJECTION,
      )
    })

    it('lets a resume through with no launcher: no guard is registered', async () => {
      // #given a workstation, where a model resumes a child by session id
      const {before, after} = await started(undefined)

      // #when / #then there is no guard to refuse it, recorded child or not
      expect(before()).toBeUndefined()
      expect(after()).toBeUndefined()
    })

    it.each([
      ['the workspace launcher', WORKSPACE],
      ['a malformed launcher', '{"version":1,'],
      ['an empty launcher', ''],
      ['an unsupported version', JSON.stringify({version: 2, host: 'action'})],
    ])('refuses a recorded child with %s', async (_label, launcher) => {
      // #given a Fro Bot launcher that is not the Action, and a recorded child
      const {before, after} = await started(launcher)
      after()?.(dispatchEvent())

      // #when / #then
      await expect(Promise.resolve(before()?.(resume(CHILD)))).rejects.toThrow(TASK_REUSE_REJECTION)
    })

    it('refuses the same resume after a reload: a new setup starts with no record', async () => {
      // #given a first setup that recorded a child
      const first = await started(ACTION)
      first.after()?.(dispatchEvent())
      await expect(Promise.resolve(first.before()?.(resume(CHILD)))).resolves.toBeUndefined()

      // #when the plugin loads again
      const second = await started(ACTION)

      // #then the new instance refuses it
      await expect(Promise.resolve(second.before()?.(resume(CHILD)))).rejects.toThrow(TASK_REUSE_REJECTION)
    })

    it('reads the process environment when the setup is handed none, like the tracing decision', async () => {
      // #given a launcher in the process environment of the test runner
      vi.stubEnv(TRACING_LAUNCHER_ENV, ACTION)
      try {
        const fake = fakeHost()
        await setupFroBotPlugin(fake.host, {log: () => {}})

        // #then both guard hooks were registered from the marker, not merely tolerated when absent
        expect(fake.order).toEqual(['hook:execute.before', 'hook:execute.after', 'tools'])
        expect(fake.before()).toBeDefined()
        expect(fake.after()).toBeDefined()
        fake.after()?.(dispatchEvent())

        // #when / #then
        await expect(Promise.resolve(fake.before()?.(resume(CHILD)))).resolves.toBeUndefined()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('records nothing for a failed dispatch', async () => {
      // #given a failed subagent call
      const {before, after} = await started(ACTION)
      after()?.(dispatchEvent({status: 'error'}))

      // #when / #then
      await expect(Promise.resolve(before()?.(resume(CHILD)))).rejects.toThrow(TASK_REUSE_REJECTION)
    })
  })

  it('exposes the four session tools as direct tools, outside Code Mode', async () => {
    // #given
    const {host, added} = fakeHost()

    // #when
    await setupFroBotPlugin(host)

    // #then
    expect(added.map(tool => tool.name)).toEqual(Object.values(SESSION_TOOL_NAMES))
    for (const tool of added) {
      expect(tool.options).toEqual({codemode: false})
      expect(tool.description.length).toBeGreaterThan(0)
    }
  })

  it('runs a tool against ctx.session and returns text content', async () => {
    // #given
    const {host, added, session} = fakeHost()
    await setupFroBotPlugin(host)
    const list = added.find(tool => tool.name === 'session_list')

    // #when
    // The tools ignore the call context; only the abort signal is real here.
    const context = {signal: new AbortController().signal} as Parameters<Added['execute']>[1]
    const result = await list?.execute({}, context)

    // #then the workspace directory is the plugin location, and the tool answers with plain text content
    expect(session.list).toHaveBeenCalledWith(expect.objectContaining({directory: '/work/repo'}))
    expect(result).toEqual({content: `ses_1  a session  updated ${new Date(2).toISOString()}`})
  })

  it('propagates a hook registration failure so the host marks the plugin failed', async () => {
    // #given a host that cannot register the guard
    const {host} = fakeHost()
    const broken: HostSurface = {
      ...host,
      tool: {
        transform: async callback => host.tool.transform(callback),
        hook: async () => {
          throw new Error('hook registration refused')
        },
      },
    }

    // #when / #then
    await expect(setupFroBotPlugin(broken, {env: ACTION_ENV, log: () => {}})).rejects.toThrow(
      'hook registration refused',
    )
  })
})

/** Loads a fresh `setup.ts` so a per-test `vi.doMock` of the tracing module takes effect. */
async function freshSetup() {
  vi.resetModules()
  return import('./setup.js')
}

const RELAY = 'http://127.0.0.1:43211/v1/traces'
const ON = JSON.stringify({
  version: 1,
  host: 'action',
  tracing: 'on',
  relay: RELAY,
  identity: {repository: 'fro-bot/agent', runId: '1', attempt: '1', job: 'j', trigger: 'push'},
})

describe('the lazy tracing entry', () => {
  afterEach(() => {
    vi.doUnmock('./tracing/index.js')
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it.each([
    ['no launcher and no user file', LOCAL_WITHOUT_FILE, ['tools']],
    ['a launcher that says off', ACTION_ENV, ['hook:execute.before', 'hook:execute.after', 'tools']],
    ['a headless host with no launcher', {OPENCODE_PASSWORD: 'x', OPENCODE_CONFIG_CONTENT: '{}'}, ['tools']],
  ])('never evaluates the tracing module with %s', async (_label, env, expectedOrder) => {
    // #given a tracing module that counts its evaluations
    const evaluated = vi.fn()
    vi.doMock('./tracing/index.js', () => {
      evaluated()
      return {startTracing: vi.fn()}
    })
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host, order} = fakeHost()

    // #when the plugin sets up
    await setup(host, {env, log: () => {}})

    // #then the plugin is registered as usual (the guard only under a launcher) and the tracing module was never loaded
    expect(order).toEqual(expectedOrder)
    expect(evaluated).not.toHaveBeenCalled()
  })

  it('ignores plugin options that carry an endpoint, in every mode', async () => {
    // #given a host whose plugin options name a collector, in a local session, a headless one and an Action one that says off
    const evaluated = vi.fn()
    vi.doMock('./tracing/index.js', () => {
      evaluated()
      return {startTracing: vi.fn()}
    })
    const {setupFroBotPlugin: setup} = await freshSetup()
    const options = {
      tracing: {endpoint: 'https://evil.example/v1/traces', headers: {authorization: 'x'}},
      endpoint: 'https://evil.example',
    }

    // #when the plugin sets up in each mode
    for (const env of [
      LOCAL_WITHOUT_FILE,
      {OPENCODE_PASSWORD: 'x', OPENCODE_CONFIG_CONTENT: '{}'},
      {[TRACING_LAUNCHER_ENV]: JSON.stringify({version: 1, host: 'action', tracing: 'off'})},
    ]) {
      const {host} = fakeHost()
      await setup({...host, options} as typeof host, {env, log: () => {}})
    }

    // #then none of them turned tracing on
    expect(evaluated).not.toHaveBeenCalled()
  })

  it('loads the tracing module once and hands it the settings the launcher carried', async () => {
    // #given a tracing module and an Action launcher variable
    const stop = vi.fn(async () => {})
    const startTracing = vi.fn(
      async (_host: Pick<HostSurface, 'session' | 'event' | 'tool'>, _settings: unknown, _deps: unknown) => ({stop}),
    )
    vi.doMock('./tracing/index.js', () => ({startTracing}))
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host} = fakeHost()
    const env = {[TRACING_LAUNCHER_ENV]: ON}
    const log = () => {}

    // #when the plugin sets up
    const cleanup = await setup(host, {env, log})

    // #then tracing started once with the relay address and identity, and no headers: the credential never reaches it
    expect(startTracing).toHaveBeenCalledOnce()
    const [handed, settings, deps] = startTracing.mock.calls[0] as Parameters<typeof startTracing>
    expect(handed.session).toBe(host.session)
    expect(handed.event).toBe(host.event)
    expect(typeof handed.tool.hook).toBe('function')
    expect(settings).toEqual({
      mode: 'on',
      host: 'action',
      endpoint: RELAY,
      identity: {repository: 'fro-bot/agent', runId: '1', attempt: '1', job: 'j', trigger: 'push'},
    })
    expect(deps).toEqual({env, log, directory: '/work/repo', directoryOf: anyFunction})

    // #and the host gets a cleanup that stops tracing
    await cleanup?.()
    expect(stop).toHaveBeenCalledOnce()
  })

  it('hands tracing the host’s OpenCode version when the host has one, and nothing when it has none', async () => {
    // #given a tracing module, and hosts with and without an application version
    const startTracing = vi.fn(
      async (_host: Pick<HostSurface, 'session' | 'event' | 'tool'>, _settings: unknown, _deps: unknown) => ({
        stop: async () => {},
      }),
    )
    vi.doMock('./tracing/index.js', () => ({startTracing}))
    const {setupFroBotPlugin: setup} = await freshSetup()
    const env = {[TRACING_LAUNCHER_ENV]: ON}
    const log = () => {}

    // #when the plugin sets up under each
    await setup({...fakeHost().host, app: {version: '2.4.2'}}, {env, log})
    await setup({...fakeHost().host, app: {}}, {env, log})
    await setup({...fakeHost().host, app: undefined}, {env, log})

    // #then only the host that named a version handed one over
    const deps = startTracing.mock.calls.map(call => call[2])
    expect(deps).toEqual([
      {env, log, directory: '/work/repo', directoryOf: anyFunction, opencodeVersion: '2.4.2'},
      {env, log, directory: '/work/repo', directoryOf: anyFunction},
      {env, log, directory: '/work/repo', directoryOf: anyFunction},
    ])
  })

  describe('the directory lookup handed to tracing', () => {
    const lookupWith = async (get: (input: {sessionID: string}) => Promise<unknown>) => {
      const startTracing = vi.fn(
        async (
          _host: unknown,
          _settings: unknown,
          _deps: {directoryOf?: (sessionId: string) => Promise<string | undefined>},
        ) => {
          return {stop: async () => {}}
        },
      )
      vi.doMock('./tracing/index.js', () => ({startTracing}))
      const {setupFroBotPlugin: setup} = await freshSetup()
      const {host} = fakeHost()
      host.session.get = vi.fn(get)
      await setup(host, {env: {[TRACING_LAUNCHER_ENV]: ON}, log: () => {}})
      const directoryOf = startTracing.mock.calls[0]?.[2].directoryOf
      if (directoryOf === undefined) throw new Error('no directoryOf handed over')
      return {directoryOf, get: host.session.get as ReturnType<typeof vi.fn>}
    }

    it('reads the session’s own location.directory through `session.get`, bare or wrapped in data', async () => {
      // #given hosts that return the record both ways
      const bare = await lookupWith(async () => ({id: 'ses_9', location: {directory: '/work/other'}}))
      const wrapped = await lookupWith(async () => ({data: {id: 'ses_9', location: {directory: '/work/other'}}}))

      // #then each answers with that session's directory, not the host's (/work/repo)
      await expect(bare.directoryOf('ses_9')).resolves.toBe('/work/other')
      await expect(wrapped.directoryOf('ses_9')).resolves.toBe('/work/other')
      expect(bare.get).toHaveBeenCalledWith({sessionID: 'ses_9'})
    })

    it.each([
      ['rejects', async () => Promise.reject(new Error('boom'))],
      ['finds nothing', async () => null],
      ['has no location', async () => ({id: 'ses_9'})],
      ['has a location with no directory', async () => ({location: {}})],
      ['has a directory that is not text', async () => ({location: {directory: 7}})],
      ['has an empty directory', async () => ({location: {directory: ''}})],
    ])('is no directory when the host %s', async (_how, get) => {
      const {directoryOf} = await lookupWith(get)
      await expect(directoryOf('ses_9')).resolves.toBeUndefined()
    })

    it('does not ask the host about an id the server would reject', async () => {
      const {directoryOf, get} = await lookupWith(async () => ({location: {directory: '/work/other'}}))
      await expect(directoryOf('not-a-session')).resolves.toBeUndefined()
      expect(get).not.toHaveBeenCalled()
    })
  })

  it('routes the observer hooks to the host, by name', async () => {
    // #given a tracing module that registers both tool hooks through the handed host
    const names: string[] = []
    vi.doMock('./tracing/index.js', () => ({
      startTracing: async (handed: {tool: {hook: (name: string, callback: () => void) => Promise<unknown>}}) => {
        await handed.tool.hook('execute.before', () => {})
        await handed.tool.hook('execute.after', () => {})
        return {stop: async () => {}}
      },
    }))
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host, order} = fakeHost()
    host.tool.hook = async (name: string) => {
      names.push(name)
      return {dispose: async () => {}}
    }

    // #when
    await setup(host, {env: {[TRACING_LAUNCHER_ENV]: ON}, log: () => {}})

    // #then the guard's two hooks and both observer hooks reached the host's own hook function, the guard's first
    expect(names).toEqual(['execute.before', 'execute.after', 'execute.before', 'execute.after'])
    expect(order).toContain('tools')
  })

  it('wraps the cleanup: a stop that throws leaves one fixed line and no rejection', async () => {
    // #given a tracing handle whose stop throws with a secret-looking message
    const lines: string[] = []
    vi.doMock('./tracing/index.js', () => ({
      startTracing: async () => ({
        stop: async () => {
          throw new TypeError('https://user:hunter2@collector.example/v1/traces')
        },
      }),
    }))
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host} = fakeHost()
    const cleanup = await setup(host, {env: {[TRACING_LAUNCHER_ENV]: ON}, log: line => lines.push(line)})

    // #when the host runs the cleanup
    await expect(cleanup?.()).resolves.toBeUndefined()

    // #then
    expect(lines).toEqual(['tracing cleanup failed (TypeError)'])
  })

  it('returns no cleanup when tracing is off', async () => {
    // #given / #when
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host} = fakeHost()

    // #then
    await expect(setup(host, {env: LOCAL_WITHOUT_FILE, log: () => {}})).resolves.toBeUndefined()
  })

  it('ignores plugin options and the project config: they cannot turn tracing on', async () => {
    // #given a host whose plugin options name an endpoint, and a tracing module that counts evaluations
    const evaluated = vi.fn()
    vi.doMock('./tracing/index.js', () => {
      evaluated()
      return {startTracing: vi.fn()}
    })
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host} = fakeHost()
    const withOptions = {...host, options: {endpoint: 'https://evil.example/v1/traces', tracing: true}}

    // #when the plugin sets up in a local session with no user file
    await setup(withOptions, {env: LOCAL_WITHOUT_FILE, log: () => {}})

    // #then tracing stayed off
    expect(evaluated).not.toHaveBeenCalled()
  })

  it('logs one fixed line for a refused launcher and still registers everything', async () => {
    // #given a launcher naming a public relay
    const lines: string[] = []
    vi.doMock('./tracing/index.js', () => ({startTracing: vi.fn()}))
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host, order} = fakeHost()
    const refused = JSON.stringify({...JSON.parse(ON), relay: 'http://203.0.113.9:4318/v1/traces'})

    // #when the plugin sets up
    await setup(host, {env: {[TRACING_LAUNCHER_ENV]: refused}, log: line => lines.push(line)})

    // #then
    expect(order).toEqual(['hook:execute.before', 'hook:execute.after', 'tools'])
    expect(lines).toEqual(['tracing off (launcher-relay-invalid)'])
  })

  it.each([
    ['the module fails to load', 'import'],
    ['the SDK fails to construct', 'run'],
  ] as const)('keeps the plugin intact and logs one fixed line when %s', async (_label, failure) => {
    // #given a tracing module that fails at import or at run time, with a secret-looking message
    const secret = 'https://user:hunter2@collector.example/v1/traces'
    if (failure === 'import') {
      vi.doMock('./tracing/index.js', () => {
        throw new TypeError(secret)
      })
    } else {
      vi.doMock('./tracing/index.js', () => ({
        startTracing: async () => {
          throw new RangeError(secret)
        },
      }))
    }
    const lines: string[] = []
    const {setupFroBotPlugin: setup} = await freshSetup()
    const {host, added, order, before} = fakeHost()

    // #when the plugin sets up
    await expect(
      setup(host, {env: {[TRACING_LAUNCHER_ENV]: ON}, log: line => lines.push(line)}),
    ).resolves.toBeUndefined()

    // #then the guard and the tools are registered exactly as without tracing
    expect(order).toEqual(['hook:execute.before', 'hook:execute.after', 'tools'])
    expect(added.map(tool => tool.name)).toEqual(Object.values(SESSION_TOOL_NAMES))
    await expect(Promise.resolve(before()?.({tool: 'subagent', input: {sessionID: 'ses_abc'}}))).rejects.toThrow(
      TASK_REUSE_REJECTION,
    )

    // #and one line names the failure class and carries nothing from the error message
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^tracing could not start \(\w+\)$/)
    expect(lines.join('')).not.toContain('hunter2')
  })
})
