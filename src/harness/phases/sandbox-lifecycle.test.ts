import type {LaunchAdmission} from '@fro-bot/runtime'
import type {SandboxToolPaths} from '../../services/setup/sandbox-preflight.js'
import type {ToolRootResult} from '../../services/setup/sandbox-tool-roots.js'
import type {ExecAdapter, ExecOptions} from '../../services/setup/types.js'
import type {SandboxLifecycleDeps, SandboxPrepareInput, SignalHost} from './sandbox-lifecycle.js'
import {Buffer} from 'node:buffer'
import {execFile} from 'node:child_process'
import {EventEmitter} from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import {err, ok} from '@bfra.me/es/result'
import {admitLaunch, createSandboxAccount} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi, type Mock} from 'vitest'
import {isSignalOwned} from '../../services/setup/adapters.js'
import {isRunCancelled, registerCancellationCleanup, resetRunCancellation} from '../../shared/cancellation.js'
import {createLifecycleTracer, freeText, type FlushResult} from '../../shared/lifecycle-tracer.js'
import {createSecretRegistry} from '../../shared/secret-registry.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {
  createPrivilegedRun,
  createSandboxLifecycle,
  DEFAULT_PRIVILEGED_TIMEOUT_MS,
  SIGNAL_BEFORE_KILL_BOUND_MS,
  SIGNAL_TEARDOWN_BUDGET_MS,
  SIGNAL_TRACE_FLUSH_BOUND_MS,
} from './sandbox-lifecycle.js'
import {createTraceRelayLaunch, startTraceRelayProcess} from './trace-relay-process.js'

const TOOLS = Object.fromEntries(
  [
    'sudo',
    'setpriv',
    'setfacl',
    'getfacl',
    'useradd',
    'userdel',
    'pkill',
    'pgrep',
    'find',
    'chown',
    'chmod',
    'mkdir',
    'ln',
    'env',
    'git',
    'gh',
    'unshare',
    'mount',
    'umount',
    'pivot_root',
    'sh',
    'lsns',
    'readlink',
    'sleep',
  ].map(name => [name, `/usr/bin/${name}`]),
) as unknown as SandboxToolPaths

const ACCOUNT = {name: 'fro-bot-sandbox', uid: 998, gid: 997, home: '/home/fro-bot-sandbox'}
// What every launch adds: the checkout and every repository under it trusted for git through the environment, and the
// agent's own runtime directory.
const TRUSTED_CHECKOUT_ENV = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'safe.directory',
  GIT_CONFIG_VALUE_0: '/home/runner/work/r/r',
  GIT_CONFIG_KEY_1: 'safe.directory',
  GIT_CONFIG_VALUE_1: '/home/runner/work/r/r/*',
  XDG_RUNTIME_DIR: '/home/fro-bot-sandbox/.run',
}

interface Harness {
  readonly deps: SandboxLifecycleDeps
  readonly mocks: {
    readonly createAccount: Mock<SandboxLifecycleDeps['createAccount']>
    readonly stop: Mock<SandboxLifecycleDeps['stop']>
    readonly deleteAccount: Mock<SandboxLifecycleDeps['deleteAccount']>
    readonly handOff: Mock<SandboxLifecycleDeps['handOff']>
    readonly takeBack: Mock<SandboxLifecycleDeps['takeBack']>
    readonly createViewRoot: Mock<SandboxLifecycleDeps['createViewRoot']>
    readonly readMountInfo: Mock<SandboxLifecycleDeps['readMountInfo']>
    readonly createGate: Mock<SandboxLifecycleDeps['createGate']>
    readonly admit: Mock<SandboxLifecycleDeps['admit']>
    readonly stopLaunch: Mock<SandboxLifecycleDeps['stopLaunch']>
    readonly isProcessAlive: Mock<SandboxLifecycleDeps['isProcessAlive']>
    readonly isDirectory: Mock<SandboxLifecycleDeps['isDirectory']>
    readonly resolveToolRoots: Mock<SandboxLifecycleDeps['resolveToolRoots']>
    readonly createCliShim: Mock<SandboxLifecycleDeps['createCliShim']>
  }
  /** What `remove` of the view root was called with, in order. */
  readonly viewRootRemovals: string[]
  /** The gate directories whose `remove` ran. */
  readonly gateRemovals: string[]
  /** The CLI guard directories whose `remove` ran. */
  readonly shimRemovals: string[]
  /** What running the guard as the sandbox user reports (the probe). Default: a refusal, as the real shim gives. */
  readonly shimProbe: {exitCode: number | null; stderr: string}
  /** The argv of every probe of the guard, as the sandbox user. */
  readonly shimProbes: string[][]
  /** What the runner wrote into gate directories. */
  readonly gateWrites: string[]
  readonly gateFiles: Map<string, string>
  readonly exec: ExecAdapter
  readonly sudoCalls: string[][]
}

const REALPATHS: Readonly<Record<string, string>> = {
  '/tmp/browser-link': '/opt/browsers',
  '/opt/links/uv': '/tmp/uv-python',
}

function createHarness(): Harness {
  const viewRootRemovals: string[] = []
  const gateRemovals: string[] = []
  const shimRemovals: string[] = []
  const shimProbe: {exitCode: number | null; stderr: string} = {
    exitCode: 2,
    stderr: "opencode: this run's OpenCode server is managed by Fro Bot; the CLI cannot start or reach a server here\n",
  }
  const shimProbes: string[][] = []
  const gateWrites: string[] = []
  const gateFiles = new Map<string, string>()
  let gates = 0
  const mocks = {
    createAccount: vi.fn(async () => ok(ACCOUNT)),
    stop: vi.fn(async () => 'stopped' as const),
    deleteAccount: vi.fn(async () => 'deleted' as const),
    handOff: vi.fn(async () =>
      ok({snapshotDir: '/x', touched: [], chowned: [], aclTrees: [], git: null, gitPresent: false}),
    ),
    takeBack: vi.fn(async () => ({status: 'restored' as const})),
    createViewRoot: vi.fn(async (runnerTemp: string) => ({
      newRoot: `${runnerTemp}/fro-bot-view-x/root`,
      gateRoot: `${runnerTemp}/fro-bot-view-x/gates`,
      remove: async () => {
        viewRootRemovals.push(runnerTemp)
      },
    })),
    createGate: vi.fn((gateRoot: string) => {
      gates += 1
      const dir = `${gateRoot}/g-${gates}`
      return {
        dir,
        remove: async () => {
          gateRemovals.push(dir)
        },
      }
    }),
    readMountInfo: vi.fn(async () => ''),
    // Nothing was spawned under `launch` unless a test does so. The default launch is admitted into its own namespace.
    admit: vi.fn(async (): Promise<LaunchAdmission> => ({
      kind: 'admitted',
      namespace: {id: '4026532399', host: '4026531832'},
    })),
    stopLaunch: vi.fn(async () => 'stopped' as const),
    isProcessAlive: vi.fn(() => false),
    isDirectory: vi.fn((directory: string) => !directory.includes('missing')),
    // Links resolve to themselves, except the fixtures that model links into or out of the view's private /tmp.
    realpath: vi.fn(async (target: string) => REALPATHS[target] ?? target),
    resolveToolRoots: vi.fn(async (): Promise<ToolRootResult> => ({granted: [], skipped: []})),
    createCliShim: vi.fn((input: {readonly binaryPath: string; readonly parentDirectory: string}) => {
      const directory = `${input.parentDirectory}/fro-bot-opencode-cli-x`
      return ok({
        directory,
        remove: () => {
          shimRemovals.push(directory)
        },
      })
    }),
  }
  const sudoCalls: string[][] = []
  const exec: ExecAdapter = {
    exec: vi.fn(async () => 0),
    getExecOutput: vi.fn(async (command: string, args: string[] = []) => {
      sudoCalls.push([command, ...args])
      // The guard's probe: the made shim run once with a refused argument, as the sandbox user.
      if (args.at(-1) === 'api' && args.at(-2)?.endsWith('/fro-bot-opencode-cli-x/opencode') === true) {
        shimProbes.push(args)
        return {exitCode: shimProbe.exitCode ?? 126, stdout: '', stderr: shimProbe.stderr}
      }
      const isGitGlobal = args[0] === 'config' && args[1] === '--global'
      // The account's PATH check prints the directories it can enter: here, every one not named `unreachable`.
      const script = args.findIndex(arg => arg.startsWith('for d do'))
      if (script !== -1) {
        const reachable = args.slice(script + 2).filter(dir => !dir.includes('unreachable'))
        return {exitCode: 0, stdout: reachable.map(dir => `${dir}\n`).join(''), stderr: ''}
      }
      return {exitCode: 0, stdout: isGitGlobal ? `${args[3]}-value\n` : '', stderr: ''}
    }),
  }
  const deps = {
    ...mocks,
    readText: async () => null,
    ids: () => ({uid: 1001, gid: 1001}),
    gateFiles: {
      readText: async (file: string) => gateFiles.get(file) ?? null,
      writeText: async (file: string, content: string) => {
        gateWrites.push(file)
        gateFiles.set(file, content)
      },
      readHostNamespace: async () => 'mnt:[4026531832]',
    },
  } as unknown as SandboxLifecycleDeps
  return {
    deps,
    mocks,
    exec,
    sudoCalls,
    viewRootRemovals,
    gateRemovals,
    shimRemovals,
    shimProbe,
    shimProbes,
    gateWrites,
    gateFiles,
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function mountLine(id: number, mountPoint: string): string {
  return `${id} 1 8:1 / ${mountPoint} rw,relatime shared:1 - ext4 /dev/sda1 rw`
}

function fakeHost(): SignalHost & {readonly emitter: EventEmitter; readonly killed: string[]} {
  const emitter = new EventEmitter()
  const killed: string[] = []
  return {
    pid: 4242,
    emitter,
    killed,
    on: (signal, listener) => emitter.on(signal, listener),
    off: (signal, listener) => emitter.off(signal, listener),
    kill: (pid, signal) => {
      killed.push(`${pid}:${signal}`)
    },
  }
}

/**
 * The largest trace there is: a big registry (some literals near the scrubber's 64 KiB ceiling) and a span at every cap, so
 * that preparing it for export is a great deal of local work. The tracer is the real one; only its exporter is a recorder.
 */
function heavyTrace(prepareBudgetMs: number) {
  const registry = createSecretRegistry(() => undefined)
  for (let index = 0; index < 1_000; index += 1) registry.add(`secret-${String(index).padStart(12, '0')}`)
  for (let index = 0; index < 16; index += 1) registry.add(`${String(index).padStart(2, '0')}${'L'.repeat(65_534)}`)
  const exported: unknown[] = []
  let droppedByExporter = 0
  const tracer = createLifecycleTracer({
    inputs: {enabled: true, url: 'http://127.0.0.1:9/v1/traces', headers: []},
    logger: createMockLogger(),
    registry,
    env: {},
    cancelledPrepareBudgetMs: prepareBudgetMs,
    createExporter: () => ({
      export: span => {
        exported.push(span)
      },
      counts: () => ({exported: exported.length, dropped: droppedByExporter}),
      drop: (spans = 1) => {
        droppedByExporter += spans
      },
      close: async () => ({exported: exported.length, dropped: droppedByExporter}),
    }),
  })
  const text = 'x'.repeat(5_000)
  for (let index = 0; index < 399; index += 1) {
    const span = tracer.startSpan(`span-${index}`)
    for (let attribute = 0; attribute < 3; attribute += 1)
      span.setAttribute(`attr.${attribute}`, freeText(text, 'text'))
    for (let event = 0; event < 8; event += 1)
      span.addEvent(`event-${event}`, {note: freeText(text.slice(0, 500), 'text')})
    span.end({outcome: 'succeeded'})
  }
  let flushed: FlushResult | undefined
  const trace = {
    onSignal: (signal: 'SIGINT' | 'SIGTERM') => tracer.cancel(signal === 'SIGINT' ? 'sigint' : 'sigterm'),
    flush: async (options: {readonly boundMs: number}) => {
      flushed = await tracer.flush(options)
    },
  }
  return {trace, exported, dropped: () => droppedByExporter, flushed: () => flushed}
}

function deferred<T>(): {readonly promise: Promise<T>; readonly resolve: (value: T) => void} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => {
    resolve = settle
  })
  return {promise, resolve}
}

/** An exec adapter whose commands whose argv contains `hangOn` never exit: they are killed on their budget. */
function hangingExec(hangOn: string, seen: string[]): ExecAdapter {
  return {
    exec: vi.fn(async () => 0),
    getExecOutput: vi.fn(async () => ({exitCode: 0, stdout: '', stderr: ''})),
    execWithTimeout: vi.fn(async (_command: string, args: string[] | undefined) => {
      seen.push((args ?? []).join(' '))
      return (args ?? []).some(arg => arg.endsWith(hangOn)) ? ('timed-out' as const) : 0
    }),
  }
}

function lateStart() {
  const ready = deferred<void>()
  const died = new AbortController()
  const stop = vi.fn(async () => ({outcome: 'stopped' as const, crashed: false}))
  const proxy = {died: died.signal, stop}
  return {ready, stop, proxy}
}

/** The user's file at `entry` is still a regular file holding `precious`, read through one no-follow handle. */
function expectPreciousFile(entry: string): void {
  const fd = fs.openSync(entry, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try {
    expect(fs.fstatSync(fd).isFile()).toBe(true)
    expect(fs.readFileSync(fd, 'utf8')).toBe('precious')
  } finally {
    fs.closeSync(fd)
  }
}

describe('createSandboxLifecycle', () => {
  let temp: string
  // Every lifecycle holds process-wide signal ownership until it is released; a test that never releases its own must not
  // leak the hold into the next one.
  const created: {readonly release: () => Promise<unknown>}[] = []

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-lifecycle-')))
  })
  afterEach(async () => {
    // (bounded: a test about a teardown that never finishes leaves a release that never resolves)
    await Promise.allSettled(
      created
        .splice(0)
        .map(async lifecycle => Promise.race([lifecycle.release(), new Promise(resolve => setTimeout(resolve, 50))])),
    )
    fs.rmSync(temp, {recursive: true, force: true})
  })

  function create(harness: Harness, overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {}) {
    const lifecycle = createSandboxLifecycle({
      tools: TOOLS,
      env: {HOME: '/home/runner', RUNNER_TEMP: temp, XDG_DATA_HOME: '/custom/data'},
      runnerPath: undefined,
      runnerHome: '/home/runner',
      workspacePath: '/home/runner/work/r/r',
      responseDir: `${temp}/fro-bot-response/1-1`,
      attachmentDir: null,
      logger: createMockLogger(),
      exec: harness.exec,
      deps: harness.deps,
      ...overrides,
    })
    created.push(lifecycle)
    return lifecycle
  }

  it('builds the manifest from the runner-resolved paths and returns the launch spec', async () => {
    // #given a runner with a custom XDG data home
    const harness = createHarness()
    const lifecycle = create(harness)

    // #when prepared with a key file and the provisioned gh config
    const prepared = await lifecycle.prepare({
      keyFilePaths: [`${temp}/fro-bot-credentials-x/openai.key`],
      ghConfigDir: `${temp}/gh-config-abc`,
      repoSkills: null,
    })

    // #then the launch uses the agent's own XDG roots, and the manifest hands over the four runner-resolved opencode dirs plus
    // the run dirs
    expect(prepared.success).toBe(true)
    if (!prepared.success) throw new Error('unreachable')
    expect(prepared.data.xdg).toEqual({
      data: '/home/fro-bot-sandbox/.local/share',
      config: '/home/fro-bot-sandbox/.config',
      cache: '/home/fro-bot-sandbox/.cache',
      state: '/home/fro-bot-sandbox/.local/state',
    })
    // #and, as the account, the roots are made and each `opencode` entry links to its handed-over directory
    const asSandbox = harness.sudoCalls.filter(call => call.includes('--reuid=998'))
    const mkdir = asSandbox.find(
      call => call.includes('/usr/bin/mkdir') && call.includes('/home/fro-bot-sandbox/.cache'),
    )
    expect(mkdir?.slice(mkdir.indexOf('/usr/bin/mkdir'))).toEqual([
      '/usr/bin/mkdir',
      '-p',
      '-m',
      '0700',
      '/home/fro-bot-sandbox/.local/share',
      '/home/fro-bot-sandbox/.config',
      '/home/fro-bot-sandbox/.cache',
      '/home/fro-bot-sandbox/.local/state',
    ])
    const links = asSandbox
      .filter(call => call.includes('/usr/bin/ln'))
      .map(call => call.slice(call.indexOf('/usr/bin/ln')))
    expect(links).toEqual([
      ['/usr/bin/ln', '-sT', '/custom/data/opencode', '/home/fro-bot-sandbox/.local/share/opencode'],
      ['/usr/bin/ln', '-sT', '/home/runner/.config/opencode', '/home/fro-bot-sandbox/.config/opencode'],
      ['/usr/bin/ln', '-sT', '/home/runner/.cache/opencode', '/home/fro-bot-sandbox/.cache/opencode'],
      ['/usr/bin/ln', '-sT', '/home/runner/.local/state/opencode', '/home/fro-bot-sandbox/.local/state/opencode'],
    ])
    expect(prepared.data.account).toEqual(ACCOUNT)
    expect(prepared.data.extraEnv).toMatchObject({GH_CONFIG_DIR: `${temp}/gh-config-abc`})
    expect(prepared.data.tmpdir).toBe('/home/fro-bot-sandbox/tmp')
    const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {
      handedOver: string[]
      tighten: string[]
      workspace: string
    }
    expect(manifest.handedOver).toEqual(
      expect.arrayContaining([
        '/custom/data/opencode',
        '/home/runner/.config/opencode',
        '/home/runner/.cache/opencode',
        '/home/runner/.local/state/opencode',
        `${temp}/fro-bot-credentials-x`,
        `${temp}/fro-bot-response/1-1`,
        `${temp}/gh-config-abc`,
      ]),
    )
    expect(manifest.tighten).toContain(temp)
    expect(manifest.workspace).toBe('/home/runner/work/r/r')
  })

  it('writes the sandbox gitconfig as the sandbox, with the runner identity and safe.directory', async () => {
    // #given a prepared lifecycle
    const harness = createHarness()
    const lifecycle = create(harness)

    // #when
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #then every write goes through setpriv as the sandbox uid with the exact drop, and covers the checkout, the
    // repositories under it and the identity
    const gitWrites = harness.sudoCalls.filter(call => call.includes('--file'))
    expect(gitWrites).toHaveLength(4)
    for (const call of gitWrites) {
      expect(call.slice(0, 5)).toEqual(['/usr/bin/sudo', '-n', '--', '/usr/bin/setpriv', '--reuid=998'])
      expect(call).toContain('/home/fro-bot-sandbox/.gitconfig')
    }
    expect(gitWrites.map(call => call.at(-2))).toEqual(['safe.directory', 'safe.directory', 'user.name', 'user.email'])
    expect(gitWrites.slice(0, 2).map(call => call.at(-1))).toEqual(['/home/runner/work/r/r', '/home/runner/work/r/r/*'])
    expect(
      harness.sudoCalls.some(call => call.includes('/usr/bin/mkdir') && call.includes('/home/fro-bot-sandbox/tmp')),
    ).toBe(true)
  })

  describe('git credential helper', () => {
    const helperWritesOf = (harness: Harness): string[][] =>
      harness.sudoCalls.filter(call => call.includes('--file') && call.at(-2)?.startsWith('credential.') === true)

    it('routes git through the provisioned gh token when a gh config was handed over', async () => {
      // #given provision mode: a gh config dir the sandbox holds, on the default server
      const harness = createHarness()
      const lifecycle = create(harness)

      // #when prepared
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: `${temp}/gh-config-abc`, repoSkills: null})

      // #then the sandbox's global gitconfig resets the helper list for the host, then names the absolute gh as the helper
      const helperWrites = helperWritesOf(harness)
      expect(helperWrites.map(call => call.slice(-2))).toEqual([
        ['credential.https://github.com.helper', ''],
        ['credential.https://github.com.helper', '!/usr/bin/gh auth git-credential'],
      ])
      for (const call of helperWrites) {
        expect(call.slice(0, 5)).toEqual(['/usr/bin/sudo', '-n', '--', '/usr/bin/setpriv', '--reuid=998'])
        expect(call).toContain('/home/fro-bot-sandbox/.gitconfig')
      }
    })

    it('keys the helper on the server the Action runs against, not on github.com', async () => {
      // #given a GitHub Enterprise Server URL with a port, a path and a trailing slash
      const harness = createHarness()
      const lifecycle = create(harness, {
        env: {
          HOME: '/home/runner',
          RUNNER_TEMP: temp,
          GITHUB_SERVER_URL: 'https://ghe.example.test:8443/some/path/',
        },
      })

      // #when prepared in provision mode
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: `${temp}/gh-config-abc`, repoSkills: null})

      // #then the helper is scoped to that origin only
      expect(new Set(helperWritesOf(harness).map(call => call.at(-2)))).toEqual(
        new Set(['credential.https://ghe.example.test:8443.helper']),
      )
    })

    it('adds no helper when the credential is withheld, even when the server URL is set', async () => {
      // #given withheld mode: no gh config was provisioned
      const harness = createHarness()
      const lifecycle = create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp, GITHUB_SERVER_URL: 'https://github.com'},
      })

      // #when prepared
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #then the sandbox gitconfig carries no credential setting at all
      expect(helperWritesOf(harness)).toEqual([])
    })

    it('adds no helper and warns when the server URL is not usable', async () => {
      // #given provision mode with a malformed server URL
      const harness = createHarness()
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        logger,
        env: {HOME: '/home/runner', RUNNER_TEMP: temp, GITHUB_SERVER_URL: 'not a url'},
      })

      // #when prepared
      const prepared = await lifecycle.prepare({
        keyFilePaths: [],
        ghConfigDir: `${temp}/gh-config-abc`,
        repoSkills: null,
      })

      // #then the run still starts, without a guessed host
      expect(prepared.success).toBe(true)
      expect(helperWritesOf(harness)).toEqual([])
      expect(logger.warning).toHaveBeenCalled()
    })
  })

  describe('agent-state-home', () => {
    const WORKSPACE = '/home/runner/work/r/r'
    const STATE_HOME = `${WORKSPACE}/connect/state`
    const input = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const asSandbox = (harness: Harness): string[][] => harness.sudoCalls.filter(call => call.includes('--reuid=998'))

    async function withStateHome(
      overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {},
      stateHome: string | null = STATE_HOME,
    ) {
      const harness = createHarness()
      const lifecycle = create(harness, {agentStateHome: stateHome, signals: fakeHost(), ...overrides})
      const prepared = await lifecycle.prepare(input)
      return {harness, lifecycle, prepared}
    }

    it('points the agent XDG_STATE_HOME at the directory, leaving the other roots in its home', async () => {
      // #given a state home inside the checkout
      const {prepared} = await withStateHome()

      // #then only the state root moves
      expect(prepared.success && prepared.data.xdg).toEqual({
        data: '/home/fro-bot-sandbox/.local/share',
        config: '/home/fro-bot-sandbox/.config',
        cache: '/home/fro-bot-sandbox/.cache',
        state: STATE_HOME,
      })
    })

    it('hands the directory over like the other handed-over directories, so the sandbox owns it for the run', async () => {
      // #given a state home inside the checkout
      const {harness} = await withStateHome()

      // #then it is in the manifest the handoff and the take-back both use
      const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {handedOver: string[]; workspace: string}
      expect(manifest.handedOver).toContain(STATE_HOME)
      expect(manifest.workspace).toBe(WORKSPACE)
    })

    it('takes it back with the rest, from the same manifest', async () => {
      // #given a prepared lifecycle with a state home
      const {harness, lifecycle} = await withStateHome()

      // #when released
      await lifecycle.release()

      // #then the take-back receives the manifest that names it
      const handedManifest = harness.mocks.handOff.mock.calls[0]?.[0]
      expect(harness.mocks.takeBack.mock.calls[0]?.[0]).toBe(handedManifest)
      expect(harness.mocks.takeBack.mock.calls[0]?.[0].handedOver).toContain(STATE_HOME)
    })

    it('keeps the opencode state link, inside the new state home, so the agent still reaches the runner session storage', async () => {
      // #given a state home and the runner's own opencode state directory elsewhere
      const {harness} = await withStateHome()

      // #then the link is made as the sandbox in the state home, and no link is made in its old state root
      const links = asSandbox(harness)
        .filter(call => call.includes('/usr/bin/ln'))
        .map(call => call.slice(call.indexOf('/usr/bin/ln')))
      expect(links).toContainEqual([
        '/usr/bin/ln',
        '-sT',
        '/home/runner/.local/state/opencode',
        `${STATE_HOME}/opencode`,
      ])
      expect(links.some(link => link.at(-1) === '/home/fro-bot-sandbox/.local/state/opencode')).toBe(false)
      // #and the other three roots keep their links
      expect(links).toHaveLength(4)
    })

    it('makes no link when the runner opencode state directory already is the state home entry', async () => {
      // #given the runner's XDG_STATE_HOME is the state home itself, so `<state home>/opencode` is the real directory
      const {harness, prepared} = await withStateHome({
        env: {HOME: '/home/runner', RUNNER_TEMP: temp, XDG_STATE_HOME: STATE_HOME},
      })

      // #then the real directory is handed over, and no link (a loop onto itself) is made
      expect(prepared.success).toBe(true)
      const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {handedOver: string[]}
      expect(manifest.handedOver).toEqual(expect.arrayContaining([STATE_HOME, `${STATE_HOME}/opencode`]))
      const links = asSandbox(harness).filter(call => call.includes('/usr/bin/ln'))
      expect(links.some(call => call.at(-1) === `${STATE_HOME}/opencode`)).toBe(false)
      expect(links).toHaveLength(3)
    })

    it('removes the link it made from the state home once the files are back, and only then', async () => {
      // #given a state home and a link remover that records the order
      const harness = createHarness()
      const order: string[] = []
      harness.mocks.takeBack.mockImplementation(async () => {
        order.push('takeBack')
        return {status: 'restored' as const}
      })
      const removeLink = vi.fn(async (target: string, expected: string) => {
        order.push(`remove ${target} -> ${expected}`)
        return 'removed' as const
      })
      const lifecycle = create(harness, {
        agentStateHome: STATE_HOME,
        signals: fakeHost(),
        deps: {...harness.deps, removeLink},
      })
      await lifecycle.prepare(input)

      // #when released
      await lifecycle.release()

      // #then the workspace is left without our link
      expect(order).toEqual(['takeBack', `remove ${STATE_HOME}/opencode -> /home/runner/.local/state/opencode`])
    })

    it('leaves the link alone when the take-back was unsafe', async () => {
      // #given an unsafe take-back
      const harness = createHarness()
      harness.mocks.takeBack.mockResolvedValue({status: 'unsafe', reason: 'ancestor /x is a symlink'})
      const removeLink = vi.fn(async () => 'removed' as const)
      const lifecycle = create(harness, {
        agentStateHome: STATE_HOME,
        signals: fakeHost(),
        deps: {...harness.deps, removeLink},
      })
      await lifecycle.prepare(input)

      // #when released
      await lifecycle.release()

      // #then nothing in the untrusted tree is touched
      expect(removeLink).not.toHaveBeenCalled()
    })

    it('removes no link when there is no state home', async () => {
      // #given a run without one
      const harness = createHarness()
      const removeLink = vi.fn(async () => 'removed' as const)
      const lifecycle = create(harness, {signals: fakeHost(), deps: {...harness.deps, removeLink}})
      await lifecycle.prepare(input)

      // #when released
      await lifecycle.release()

      // #then
      expect(removeLink).not.toHaveBeenCalled()
    })

    it('keeps the directory out of the view policy, because the checkout mount already covers it', async () => {
      // #given a state home inside the checkout
      const {prepared} = await withStateHome({
        viewLauncher: {nodePath: '/opt/runner/node', builderPath: '/work/_actions/o/r/v1/dist/sandbox-view.js'},
      })

      // #then the checkout is the one writable root that holds it
      const writable = prepared.success ? (prepared.data.view?.policy.writable ?? []) : []
      expect(writable).toContain(WORKSPACE)
      expect(writable).not.toContain(STATE_HOME)
    })

    it.each([
      ['outside the checkout', '/home/runner/work/other/state'],
      ['a sibling sharing the checkout prefix', `${WORKSPACE}-evil/state`],
      ['the checkout itself', WORKSPACE],
      ['relative', 'connect/state'],
    ])('refuses a state home that is %s before it creates the account', async (_label, stateHome) => {
      // #given a value the resolver would never have returned
      const {harness, prepared} = await withStateHome({}, stateHome)

      // #then nothing was created or handed over
      expect(!prepared.success && prepared.error).toContain('agent-state-home')
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
      expect(harness.mocks.handOff).not.toHaveBeenCalled()
    })

    it('changes nothing without a state home: the old state root and the single opencode link stay', async () => {
      // #given a run without one
      const {prepared, harness} = await withStateHome({}, null)

      // #then the state root is in the agent's home, as before
      expect(prepared.success && prepared.data.xdg.state).toBe('/home/fro-bot-sandbox/.local/state')
      const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {handedOver: string[]}
      expect(manifest.handedOver).not.toContain(STATE_HOME)
    })
  })

  describe('an existing entry where the opencode link goes (real files)', () => {
    const EXPECTED = '/home/runner/.local/state/opencode'
    const input = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    let workspace: string
    let stateHome: string
    let entry: string

    beforeEach(() => {
      workspace = path.join(temp, 'ws')
      stateHome = path.join(workspace, 'connect', 'state')
      entry = path.join(stateHome, 'opencode')
      fs.mkdirSync(stateHome, {recursive: true})
    })

    /**
     * An exec adapter whose `ln` into the workspace behaves like the real one without `-f`: it creates the link and refuses
     * to overwrite anything. `beforeLink` runs first (a race the test stages).
     */
    function withRealLn(harness: Harness, beforeLink: () => void = () => {}): ExecAdapter {
      const base = harness.exec
      return {
        ...base,
        getExecOutput: vi.fn(async (command: string, args: string[] = []) => {
          const result = await base.getExecOutput(command, args)
          const at = args.indexOf('/usr/bin/ln')
          const link = at === -1 ? undefined : args[at + 3]
          if (link?.startsWith(workspace) !== true) return result
          beforeLink()
          try {
            if (args[at + 1] !== '-sT') throw new Error(`unexpected ln flags ${args[at + 1]}`)
            fs.symlinkSync(args[at + 2] ?? '', link)
            return result
          } catch {
            return {exitCode: 1, stdout: '', stderr: 'File exists'}
          }
        }),
      }
    }

    function lifecycleFor(harness: Harness, overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {}) {
      return create(harness, {
        agentStateHome: stateHome,
        workspacePath: workspace,
        signals: fakeHost(),
        exec: withRealLn(harness),
        ...overrides,
      })
    }

    const linkCalls = (harness: Harness): string[][] =>
      harness.sudoCalls.filter(call => call.includes('/usr/bin/ln') && call.at(-1)?.startsWith(workspace) === true)

    it('refuses a regular file, before an account exists, and leaves it exactly as it was', async () => {
      // #given the user's own file where the link would go
      fs.writeFileSync(entry, 'precious')
      const harness = createHarness()
      const lifecycle = lifecycleFor(harness)

      // #when prepared, and released
      const prepared = await lifecycle.prepare(input)
      await lifecycle.release()

      // #then it is refused with a message that names the entry, and nothing was created, handed over or linked
      expect(!prepared.success && prepared.error).toContain(entry)
      expect(!prepared.success && prepared.error).toContain('already exists')
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
      expect(harness.mocks.handOff).not.toHaveBeenCalled()
      expect(linkCalls(harness)).toEqual([])
      // #and the file is untouched
      expectPreciousFile(entry)
    })

    it('leaves the file alone when a later step of the setup would have failed too', async () => {
      // #given the same file, and a handoff that would fail
      fs.writeFileSync(entry, 'precious')
      const harness = createHarness()
      harness.mocks.handOff.mockResolvedValue(err('Sandbox handoff failed: checkout ACL failed'))
      const lifecycle = lifecycleFor(harness)

      // #when prepared, and released
      const prepared = await lifecycle.prepare(input)
      const released = await lifecycle.release()

      // #then the refusal came first, and neither teardown nor release touched the file
      expect(!prepared.success && prepared.error).toContain('already exists')
      expect(released.restore).toBe('not-needed')
      expect(fs.readFileSync(entry, 'utf8')).toBe('precious')
    })

    it('refuses a directory and leaves its contents', async () => {
      // #given a directory with the user's content
      fs.mkdirSync(path.join(entry, 'kept'), {recursive: true})
      fs.writeFileSync(path.join(entry, 'kept', 'note'), 'precious')
      const harness = createHarness()
      const lifecycle = lifecycleFor(harness)

      // #when prepared
      const prepared = await lifecycle.prepare(input)
      await lifecycle.release()

      // #then
      expect(!prepared.success && prepared.error).toContain('already exists')
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
      expect(fs.readFileSync(path.join(entry, 'kept', 'note'), 'utf8')).toBe('precious')
    })

    it('refuses a symlink that points anywhere but the expected target, and leaves it', async () => {
      // #given a link of the user's own
      fs.symlinkSync('/somewhere/else', entry)
      const harness = createHarness()
      const lifecycle = lifecycleFor(harness)

      // #when prepared, and released
      const prepared = await lifecycle.prepare(input)
      await lifecycle.release()

      // #then
      expect(!prepared.success && prepared.error).toContain('/somewhere/else')
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
      expect(fs.readlinkSync(entry)).toBe('/somewhere/else')
    })

    it('replaces a stale link to the expected target, before the handoff, without forcing the new one', async () => {
      // #given the link a crashed run left
      fs.symlinkSync(EXPECTED, entry)
      const harness = createHarness()
      let presentAtHandoff: boolean | undefined
      harness.mocks.handOff.mockImplementation(async () => {
        presentAtHandoff = fs.existsSync(entry) || fs.lstatSync(entry, {throwIfNoEntry: false}) !== undefined
        return ok({snapshotDir: '/x', touched: [], chowned: [], aclTrees: [], git: null, gitPresent: false})
      })
      const lifecycle = lifecycleFor(harness)

      // #when prepared
      const prepared = await lifecycle.prepare(input)

      // #then the stale link was removed by the runner first, and the new link is made with plain `-sT`
      expect(prepared.success).toBe(true)
      expect(presentAtHandoff).toBe(false)
      expect(linkCalls(harness).map(call => call.slice(call.indexOf('/usr/bin/ln')))).toEqual([
        ['/usr/bin/ln', '-sT', EXPECTED, entry],
      ])
      expect(fs.readlinkSync(entry)).toBe(EXPECTED)
    })

    it('removes its own link after the files are back, and no other', async () => {
      // #given a prepared run whose link the sandbox then replaced with one of its own
      const harness = createHarness()
      const logger = createMockLogger()
      const lifecycle = lifecycleFor(harness, {logger})
      await lifecycle.prepare(input)
      expect(fs.readlinkSync(entry)).toBe(EXPECTED)
      fs.unlinkSync(entry)
      fs.symlinkSync('/etc', entry)

      // #when released
      await lifecycle.release()

      // #then a link that is not the one this run made is left, and said so
      expect(fs.readlinkSync(entry)).toBe('/etc')
      expect(logger.warning).toHaveBeenCalled()
    })

    it('removes the link it made when the run completes normally', async () => {
      // #given a prepared run
      const harness = createHarness()
      const lifecycle = lifecycleFor(harness)
      await lifecycle.prepare(input)
      expect(fs.readlinkSync(entry)).toBe(EXPECTED)

      // #when released
      await lifecycle.release()

      // #then it is gone
      expect(fs.lstatSync(entry, {throwIfNoEntry: false})).toBeUndefined()
    })

    it('does not remove an entry it did not make when the link command loses a race', async () => {
      // #given a regular file that appears between the check and the link command, which then refuses
      const harness = createHarness()
      const removeLink = vi.fn(async () => 'removed' as const)
      const lifecycle = lifecycleFor(harness, {
        exec: withRealLn(harness, () => fs.writeFileSync(entry, 'appeared')),
        deps: {...harness.deps, removeLink},
      })

      // #when prepared and released
      const prepared = await lifecycle.prepare(input)
      await lifecycle.release()

      // #then setup failed, the file is still there, and teardown was never even asked to remove it: it was not recorded as ours
      expect(prepared.success).toBe(false)
      expect(fs.readFileSync(entry, 'utf8')).toBe('appeared')
      expect(removeLink).not.toHaveBeenCalled()
    })

    it("in connect's layout, accepts the real directory that is already the handed-over one, untouched", async () => {
      // #given the runner's XDG_STATE_HOME is the state home, so `<state home>/opencode` is a real directory with content
      fs.mkdirSync(entry)
      fs.writeFileSync(path.join(entry, 'session.db'), 'runner-created')
      const harness = createHarness()
      const lifecycle = lifecycleFor(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp, XDG_STATE_HOME: stateHome},
      })

      // #when prepared, and released
      const prepared = await lifecycle.prepare(input)
      await lifecycle.release()

      // #then it is accepted, no link was made over it, and its content is as it was
      expect(prepared.success).toBe(true)
      expect(linkCalls(harness)).toEqual([])
      expect(fs.readFileSync(path.join(entry, 'session.db'), 'utf8')).toBe('runner-created')
    })
  })

  it('refuses when the account already exists, without handing anything over', async () => {
    // #given an existing account
    const harness = createHarness()
    harness.mocks.createAccount.mockResolvedValue(
      err({kind: 'exists', message: 'already exists; refusing to adopt it'}),
    )
    const lifecycle = create(harness)

    // #when
    const prepared = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #then no handoff, no kill, no delete: nothing of ours exists to undo
    expect(!prepared.success && prepared.error).toContain('refusing to adopt')
    expect(harness.mocks.handOff).not.toHaveBeenCalled()
    expect(harness.mocks.stop).not.toHaveBeenCalled()
    expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
    expect(await lifecycle.release()).toEqual({stop: 'never-started', restore: 'not-needed'})
  })

  it('stops and deletes the account when handoff fails, before launch', async () => {
    // #given a handoff failure
    const harness = createHarness()
    harness.mocks.handOff.mockResolvedValue(err('Sandbox handoff failed: checkout ACL failed'))
    const lifecycle = create(harness)

    // #when
    const prepared = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #then the run fails and no account survives (the failed handoff already rolled itself back)
    expect(!prepared.success && prepared.error).toContain('checkout ACL failed')
    expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
    expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
  })

  it('fails closed, before any handoff, when the account home is not where the permission rules expect its TMPDIR', async () => {
    // #given an account whose home differs from the fixed one the CI rules name (fro-bot/agent#2404)
    const harness = createHarness()
    harness.mocks.createAccount.mockResolvedValue(ok({...ACCOUNT, home: '/srv/elsewhere'}))
    const lifecycle = create(harness)

    // #when
    const prepared = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #then the account is stopped and deleted, and nothing was handed over
    expect(!prepared.success && prepared.error).toContain('/home/fro-bot-sandbox/tmp')
    // #and the shell and tool-output spill directories the rules allow (fro-bot/agent#2440) are part of the same check
    expect(!prepared.success && prepared.error).toContain('/home/fro-bot-sandbox/.local/share/opencode/shell')
    expect(!prepared.success && prepared.error).toContain('/home/fro-bot-sandbox/.local/share/opencode/tool-output')
    expect(harness.mocks.handOff).not.toHaveBeenCalled()
    expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
    expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
  })

  it('stops, takes back and deletes in that order, once, however often release is called', async () => {
    // #given a prepared lifecycle
    const harness = createHarness()
    const order: string[] = []
    harness.mocks.stop.mockImplementation(async () => {
      order.push('stop')
      return 'stopped' as const
    })
    harness.mocks.takeBack.mockImplementation(async () => {
      order.push('takeBack')
      return {status: 'restored' as const}
    })
    harness.mocks.deleteAccount.mockImplementation(async () => {
      order.push('delete')
      return 'deleted' as const
    })
    const lifecycle = create(harness)
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #when released twice, concurrently
    const [first, second] = await Promise.all([lifecycle.release(), lifecycle.release()])

    // #then one sequence ran and both callers see the same restored outcome
    expect(order).toEqual(['stop', 'takeBack', 'delete'])
    expect(first).toEqual({stop: 'stopped', restore: 'restored'})
    expect(second).toBe(first)
  })

  it('does not take back or delete when the stop cannot be confirmed', async () => {
    // #given processes that survive the kill bound
    const harness = createHarness()
    harness.mocks.stop.mockResolvedValue('unconfirmed')
    const lifecycle = create(harness)
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #when released
    const outcome = await lifecycle.release()

    // #then nothing that reads or moves sandbox output ran
    expect(outcome.stop).toBe('unconfirmed')
    expect(outcome.restore).toBe('unsafe')
    expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
  })

  it('still deletes the account after a confirmed stop when take-back is unsafe', async () => {
    // #given an unsafe take-back
    const harness = createHarness()
    harness.mocks.takeBack.mockResolvedValue({status: 'unsafe', reason: 'ancestor /x is a symlink'})
    const lifecycle = create(harness)
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #when released
    const outcome = await lifecycle.release()

    // #then the reason is surfaced, and since nothing runs as the uid any more the account is deleted anyway
    expect(outcome).toEqual({stop: 'stopped', restore: 'unsafe', reason: 'ancestor /x is a symlink'})
    expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
  })

  it('keeps the account, and takes nothing back, when the stop is not confirmed', async () => {
    // #given processes that survive the kill bound
    const harness = createHarness()
    harness.mocks.stop.mockResolvedValue('unconfirmed')
    const lifecycle = create(harness)
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #when released
    const outcome = await lifecycle.release()

    // #then the sandbox might still be writing: no take-back, no delete
    expect(outcome.stop).toBe('unconfirmed')
    expect(outcome.restore).toBe('unsafe')
    expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
  })

  describe('launch: the lifecycle owns every process-producing operation', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const quietReport = <T>(value: T) => ({value, unconfirmed: false})

    async function prepared(overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {}) {
      const harness = createHarness()
      const host = fakeHost()
      const states: string[] = []
      const lifecycle = create(harness, {signals: host, recordState: state => states.push(state), ...overrides})
      expect((await lifecycle.prepare(prepareInput)).success).toBe(true)
      return {harness, host, states, lifecycle}
    }

    it('hands the spawn the launch spec and returns its value', async () => {
      // #given a prepared sandbox
      const {lifecycle} = await prepared()

      // #when a launch runs
      const result = await lifecycle.launch(async context => quietReport(context.spec.account.name))

      // #then
      expect(result).toEqual(ok('fro-bot-sandbox'))
    })

    it('refuses a launch before prepare, and after release', async () => {
      // #given a lifecycle that has not been prepared, and one that was released
      const harness = createHarness()
      const fresh = create(harness)
      const done = await prepared()
      await done.lifecycle.release()
      const spawn = vi.fn(async () => quietReport('x'))

      // #when
      const early = await fresh.launch(spawn)
      const late = await done.lifecycle.launch(spawn)

      // #then neither ran the spawn
      expect(early.success).toBe(false)
      expect(late.success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
    })

    it('closes admission synchronously when release is called, before anything is awaited', async () => {
      // #given a prepared sandbox
      const {lifecycle} = await prepared()
      const spawn = vi.fn(async () => quietReport('x'))

      // #when release starts and, in the same tick, a launch is attempted
      const releasing = lifecycle.release()
      const attempt = lifecycle.launch(spawn)

      // #then the launch is refused although release has not yet awaited anything
      expect((await attempt).success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
      await releasing
    })

    it('records the attempt before the spawn first awaits, so a release in that window waits for it', async () => {
      // #given a spawn that suspends at its first await (like port allocation)
      const {harness, lifecycle} = await prepared()
      const port = deferred<void>()
      let spawned = false
      const attempt = lifecycle.launch(async () => {
        await port.promise
        spawned = true
        return quietReport('server')
      })

      // #when release starts while the spawn is still waiting for its port
      const releasing = lifecycle.release()
      await Promise.resolve()
      await Promise.resolve()

      // #then nothing has been stopped, taken back or deleted yet
      expect(harness.mocks.stop).not.toHaveBeenCalled()
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()

      // #when the spawn settles
      port.resolve()
      await attempt
      await releasing

      // #then the stop that follows comes after the launch finished, so it sees the process the launch created
      expect(spawned).toBe(true)
      const stopOrder = harness.mocks.stop.mock.invocationCallOrder[0] ?? 0
      expect(stopOrder).toBeGreaterThan(0)
    })

    it('aborts the spawn through its signal when release begins', async () => {
      // #given a spawn that waits for the abort
      const {lifecycle} = await prepared()
      const seen = deferred<boolean>()
      const attempt = lifecycle.launch(async context => {
        context.signal.addEventListener('abort', () => seen.resolve(true))
        await seen.promise
        return quietReport('aborted')
      })

      // #when release begins
      const releasing = lifecycle.release()

      // #then the spawn was told to stop, and release completed once it had
      expect(await seen.promise).toBe(true)
      await attempt
      expect(await releasing).toEqual({stop: 'stopped', restore: 'restored'})
    })

    it('waits for a signal during port allocation, then stops, takes back and deletes in that order', async () => {
      // #given a spawn that is still allocating its port
      const {harness, host, lifecycle} = await prepared()
      const port = deferred<void>()
      const attempt = lifecycle.launch(async () => {
        await port.promise
        return quietReport('server')
      })

      // #when SIGTERM arrives
      host.emitter.emit('SIGTERM')
      await Promise.resolve()
      expect(harness.mocks.stop).not.toHaveBeenCalled()
      port.resolve()
      await attempt

      // #then the teardown ran after the launch settled, in order, and the signal was re-raised afterwards
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      const order = [harness.mocks.stop, harness.mocks.takeBack, harness.mocks.deleteAccount].map(
        mock => mock.mock.invocationCallOrder[0] ?? 0,
      )
      expect(order[0]).toBeGreaterThan(0)
      expect(order).toEqual([...order].sort((x, y) => x - y))
    })

    it('waits for a signal during the privileged launch itself (the child exists, readiness is pending)', async () => {
      // #given a spawn past port allocation and waiting for readiness
      const {harness, host, lifecycle} = await prepared()
      const ready = deferred<void>()
      const attempt = lifecycle.launch(async context => {
        context.signal.addEventListener('abort', () => ready.resolve())
        await ready.promise
        return quietReport('cleaned-up')
      })

      // #when SIGINT arrives
      host.emitter.emit('SIGINT')
      await attempt

      // #then the abort let the launcher clean up first; only then was the account's uid verified empty and files taken back
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })
      expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
      expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
    })

    it('reports unconfirmed when the launcher could not confirm its child is gone: no take-back, account kept, state unsafe', async () => {
      // #given a launcher whose own cleanup was unconfirmed
      const {harness, states, lifecycle} = await prepared()
      await lifecycle.launch(async () => ({value: 'failed-start', unconfirmed: true}))

      // #when released
      const outcome = await lifecycle.release()

      // #then
      expect(outcome.stop).toBe('unconfirmed')
      expect(outcome.restore).toBe('unsafe')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(states.at(-1)).toBe('unsafe')
    })

    it('treats a spawn that throws as unconfirmed and rethrows', async () => {
      // #given a spawn that throws
      const {harness, lifecycle} = await prepared()

      // #when
      await expect(
        lifecycle.launch(async () => {
          throw new Error('spawn blew up')
        }),
      ).rejects.toThrow('spawn blew up')

      // #then what it may have started is unknown, so the release is unconfirmed
      const outcome = await lifecycle.release()
      expect(outcome.stop).toBe('unconfirmed')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    })

    it('does not wait forever for a spawn that ignores the abort: unconfirmed after its settle budget', async () => {
      // #given a spawn that never settles, and a small settle budget
      const {harness, lifecycle} = await prepared({launchSettleBudgetMs: 20})
      lifecycle.launch(async () => new Promise<never>(() => undefined)).catch(() => undefined)

      // #when released
      const outcome = await lifecycle.release()

      // #then fail closed: no take-back, no account deletion
      expect(outcome.stop).toBe('unconfirmed')
      expect(outcome.restore).toBe('unsafe')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
    })
  })

  describe('signal ownership', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}

    it('owns signal handling from prepare until release, and gives it back afterwards', async () => {
      // #given a lifecycle that has not been prepared
      const harness = createHarness()
      const lifecycle = create(harness, {signals: fakeHost()})
      expect(isSignalOwned()).toBe(false)

      // #when prepared
      await lifecycle.prepare(prepareInput)

      // #then the exec adapter defers to it
      expect(isSignalOwned()).toBe(true)

      // #when released
      await lifecycle.release()

      // #then the adapter is back in charge (a leaked hold would make every later command ignore signals)
      expect(isSignalOwned()).toBe(false)
    })

    it('gives ownership back when a signal has run the teardown, before the signal is re-raised', async () => {
      // #given a prepared lifecycle and a host that records when the signal is re-raised
      const harness = createHarness()
      const host = fakeHost()
      const owned: boolean[] = []
      const raising = {
        ...host,
        kill: (pid: number, signal: 'SIGINT' | 'SIGTERM') => {
          owned.push(isSignalOwned())
          host.kill(pid, signal)
        },
      }
      const lifecycle = create(harness, {signals: raising})
      await lifecycle.prepare(prepareInput)

      // #when SIGTERM arrives
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })

      // #then at the moment of the re-raise the adapter had its say back
      expect(owned).toEqual([false])
    })

    /** A signal on a sandbox whose stop waits for a real subprocess to report back, as the namespace cleanup does. */
    async function signalDuringStop(trace: ReturnType<typeof heavyTrace>['trace']) {
      const harness = createHarness()
      harness.mocks.stop.mockImplementation(async () => {
        await new Promise<void>(resolve => {
          execFile('sleep', ['0.05'], () => resolve())
        })
        return 'stopped'
      })
      const host = fakeHost()
      await create(harness, {signals: host, signalTrace: trace}).prepare(prepareInput)
      const startedAt = performance.now()
      host.emitter.emit('SIGTERM')
      await vi.waitFor(
        () => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        },
        {timeout: 10_000, interval: 5},
      )
      return {reRaisedAfterMs: performance.now() - startedAt, takeBack: harness.mocks.takeBack}
    }

    describe('with the lifecycle trace’s signal hook', () => {
      /** A trace hook that records when it is called, relative to the sandbox teardown's own steps. */
      const hookFor = (events: string[], flush: (options: {readonly boundMs: number}) => Promise<unknown>) => ({
        onSignal: vi.fn((signal: 'SIGINT' | 'SIGTERM') => {
          events.push(`on-signal(${signal},cancelled=${String(isRunCancelled())})`)
        }),
        flush: vi.fn(async (options: {readonly boundMs: number}) => {
          events.push('flush')
          return flush(options)
        }),
      })

      beforeEach(() => {
        resetRunCancellation()
      })
      afterEach(() => {
        resetRunCancellation()
      })

      it('cancels the run and ends the open spans synchronously, then starts the export beside the teardown, and re-raises after the teardown', async () => {
        // #given a prepared sandbox with the hook
        const harness = createHarness()
        const events: string[] = []
        harness.mocks.stop.mockImplementation(async () => {
          events.push('stop')
          return 'stopped'
        })
        const trace = hookFor(events, async () => undefined)
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host, signalTrace: trace})
        await lifecycle.prepare(prepareInput)

        // #when the signal arrives
        host.emitter.emit('SIGTERM')
        expect(events).toEqual(['on-signal(SIGTERM,cancelled=true)'])
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })

        // #then the span hook ran inside the handler, the teardown's stop started before the export, and the signal was re-raised
        expect(events.slice(0, 3)).toEqual(['on-signal(SIGTERM,cancelled=true)', 'stop', 'flush'])
        expect(trace.flush).toHaveBeenCalledExactlyOnceWith({boundMs: SIGNAL_TRACE_FLUSH_BOUND_MS})
        expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
      })

      it('re-raises when the teardown settles, not when a collector that never answers does', async () => {
        // #given an export that never settles
        const harness = createHarness()
        const trace = hookFor([], async () => new Promise(() => undefined))
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host, signalTrace: trace})
        await lifecycle.prepare(prepareInput)

        // #when
        host.emitter.emit('SIGINT')

        // #then the signal is re-raised at once after the (instant) teardown: the export is not waited for
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGINT'])
        })
        expect(trace.flush).toHaveBeenCalledTimes(1)
      })

      it('lets a stop that waits on a subprocess result advance, and re-raises within the budget, while the export prepares a very large trace', async () => {
        // #given a trace that takes over a second to prepare, with a budget that would let it
        const heavy = heavyTrace(60_000)

        // #when the signal arrives during a stop that waits for a subprocess
        const {reRaisedAfterMs, takeBack} = await signalDuringStop(heavy.trace)

        // #then the subprocess's result was handled between spans: the teardown ran to its end and the process was re-raised
        // long before preparing every span could have finished (it would be first in line behind the whole synchronous batch)
        expect(takeBack).toHaveBeenCalledTimes(1)
        expect(reRaisedAfterMs).toBeLessThan(500)
        await vi.waitFor(
          () => {
            expect(heavy.flushed()).toBeDefined()
          },
          {timeout: 60_000, interval: 20},
        )
        expect(heavy.flushed()?.undelivered).toBe(0)
      }, 120_000)

      it('drops, and counts, the spans the export has no time to prepare, rather than delaying anything', async () => {
        // #given the same trace and a small preparation budget
        const heavy = heavyTrace(150)

        // #when
        const {reRaisedAfterMs} = await signalDuringStop(heavy.trace)

        // #then the process was re-raised in the teardown's own time, and the export gave up on the rest, counting it
        expect(reRaisedAfterMs).toBeLessThan(500)
        await vi.waitFor(
          () => {
            expect(heavy.flushed()).toBeDefined()
          },
          {timeout: 10_000, interval: 20},
        )
        const unprepared = heavy.flushed()?.unprepared ?? 0
        expect(unprepared).toBeGreaterThan(0)
        expect(heavy.exported.length + unprepared).toBe(400)
        expect(heavy.dropped()).toBe(unprepared)
      }, 60_000)

      it('lets nothing in the hook change how the run is stopped', async () => {
        // #given a hook whose span end and export both throw
        const harness = createHarness()
        const trace = {
          onSignal: vi.fn(() => {
            throw new Error('span trouble')
          }),
          flush: vi.fn(async () => {
            throw new Error('export trouble')
          }),
        }
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host, signalTrace: trace})
        await lifecycle.prepare(prepareInput)

        // #when
        host.emitter.emit('SIGTERM')

        // #then the teardown ran in full and the signal was re-raised
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })
        expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
        expect(isRunCancelled()).toBe(true)
      })

      it('starts no export for a second signal, and without a hook starts none at all', async () => {
        // #given one sandbox with the hook and one without
        const withHook = createHarness()
        const trace = hookFor([], async () => undefined)
        const hostA = fakeHost()
        await create(withHook, {signals: hostA, signalTrace: trace}).prepare(prepareInput)
        const without = createHarness()
        const hostB = fakeHost()
        await create(without, {signals: hostB}).prepare(prepareInput)

        // #when each gets two signals
        hostA.emitter.emit('SIGINT')
        hostA.emitter.emit('SIGTERM')
        hostB.emitter.emit('SIGINT')
        hostB.emitter.emit('SIGTERM')
        await vi.waitFor(() => {
          expect(hostA.killed).toHaveLength(1)
          expect(hostB.killed).toHaveLength(1)
        })

        // #then the first signal's handling is the only one: one export, and a teardown exactly as it always was
        expect(trace.flush).toHaveBeenCalledTimes(1)
        expect(hostA.killed).toEqual(['4242:SIGINT'])
        expect(without.mocks.takeBack).toHaveBeenCalledTimes(1)
      })

      it('gives back what the run holds (a review receipt) beside the teardown, and waits for it inside the teardown budget', async () => {
        // #given a cleanup the run registered while it held a receipt
        const harness = createHarness()
        let finish: () => void = () => undefined
        const cleanup = vi.fn(
          async () =>
            new Promise<void>(resolve => {
              finish = resolve
            }),
        )
        registerCancellationCleanup(cleanup)
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})
        await lifecycle.prepare(prepareInput)

        // #when the signal arrives
        host.emitter.emit('SIGTERM')
        await vi.waitFor(() => {
          expect(cleanup).toHaveBeenCalledTimes(1)
        })

        // #then the process is held until the cleanup is done, and then re-raised
        expect(host.killed).toEqual([])
        finish()
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })
      })
    })

    it('does not own signal handling when preparation fails before any handler is needed', async () => {
      // #given a lifecycle whose account creation fails
      const harness = createHarness()
      harness.mocks.createAccount.mockResolvedValue(err({kind: 'create-failed', message: 'nope'}))
      const lifecycle = create(harness, {signals: fakeHost()})

      // #when
      await lifecycle.prepare(prepareInput)
      await lifecycle.release()

      // #then nothing is left held
      expect(isSignalOwned()).toBe(false)
    })
  })

  describe('a privileged command that times out is never confirmed', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const PASSWD = 'root:x:0:0:root:/root:/bin/bash\nrunner:x:1001:1001::/home/runner:/bin/bash\n'
    const GROUP = 'root:x:0:\nrunner:x:1001:\n'

    it('keeps the account and ends unsafe when useradd times out, so state is never restored', async () => {
      // #given the real account creation, with a useradd that never exits (and an account that exists at the timeout)
      const harness = createHarness()
      const seen: string[] = []
      const states: string[] = []
      let passwd = PASSWD
      const lifecycle = create(harness, {
        exec: hangingExec('useradd', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
        deps: {
          ...harness.deps,
          createAccount: createSandboxAccount,
          readText: async file => {
            if (file === '/etc/group') return GROUP
            // useradd got as far as creating the account before it hung
            passwd = seen.some(line => line.endsWith('useradd') || line.includes('useradd '))
              ? `${PASSWD}fro-bot-sandbox:x:998:997::/home/fro-bot-sandbox:/bin/bash\n`
              : PASSWD
            return passwd
          },
        },
      })

      // #when prepared and then released
      const prepared = await lifecycle.prepare(prepareInput)
      // (the failed preparation itself must already have recorded unsafe: a caller that never calls release must not read pending)
      const stateAfterPrepare = states.at(-1)
      const released = await lifecycle.release()

      // #then preparation failed, nothing ever deleted the account, and the run never claimed it was restored
      expect(prepared.success).toBe(false)
      expect(stateAfterPrepare).toBe('unsafe')
      expect(seen.some(line => line.includes('userdel'))).toBe(false)
      expect(released.restore).toBe('unsafe')
      expect(states).not.toContain('restored')
      expect(states.at(-1)).toBe('unsafe')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
    })

    it('keeps the account and records unsafe when a handoff command times out', async () => {
      // #given a handoff whose privileged command never exits (then reports the failure, as the real one does)
      const harness = createHarness()
      const states: string[] = []
      const seen: string[] = []
      harness.mocks.handOff.mockImplementation(async (_manifest, handoffDeps) => {
        await handoffDeps.run(['/usr/bin/setfacl', '-hang'])
        return err('Sandbox handoff failed: checkout ACL timed out after 120000ms')
      })
      const lifecycle = create(harness, {
        exec: hangingExec('-hang', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
      })

      // #when
      const prepared = await lifecycle.prepare(prepareInput)

      // #then preparation failed through the rollback, which kept the account: no take-back, no deletion, unsafe
      expect(prepared.success).toBe(false)
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(states).not.toContain('restored')
      expect(states.at(-1)).toBe('unsafe')
    })

    it('ends unsafe when the stop sweep times out, even if it then reports stopped', async () => {
      // #given a prepared sandbox whose stop step runs a command that never exits
      const harness = createHarness()
      const states: string[] = []
      const seen: string[] = []
      harness.mocks.stop.mockImplementation(async (_account, _tools, identityDeps) => {
        await identityDeps.run(['/usr/bin/pkill', '-hang'])
        return 'stopped'
      })
      const lifecycle = create(harness, {
        exec: hangingExec('-hang', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
      })
      await lifecycle.prepare(prepareInput)

      // #when released
      const released = await lifecycle.release()

      // #then the account stays and nothing is taken back
      expect(released.restore).toBe('unsafe')
      expect(released.reason).toMatch(/timed out/)
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(states.at(-1)).toBe('unsafe')
    })

    it('ends unsafe, keeping the account, when a take-back command times out but take-back still reports restored', async () => {
      // #given a take-back whose best-effort command hung (the step itself does not treat that as fatal)
      const harness = createHarness()
      const states: string[] = []
      const seen: string[] = []
      harness.mocks.takeBack.mockImplementation(async (_manifest, _journal, handoffDeps) => {
        await handoffDeps.run(['/usr/bin/chmod', '-hang'])
        return {status: 'restored' as const}
      })
      const lifecycle = create(harness, {
        exec: hangingExec('-hang', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
      })
      await lifecycle.prepare(prepareInput)

      // #when
      const released = await lifecycle.release()

      // #then
      expect(released.restore).toBe('unsafe')
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(states).not.toContain('restored')
    })

    it('production-shaped: a take-back that times out and returns unsafe never reaches userdel, and keeps its own reason', async () => {
      // #given a take-back like the real one: its privileged command hangs, and it reports `unsafe` with the timeout as the reason
      const harness = createHarness()
      const states: string[] = []
      const seen: string[] = []
      harness.mocks.takeBack.mockImplementation(async (_manifest, _journal, handoffDeps) => {
        await handoffDeps.run(['/usr/bin/chown', '-hang'])
        return {status: 'unsafe' as const, reason: 'taking the checkout back timed out after 120000ms'}
      })
      const lifecycle = create(harness, {
        exec: hangingExec('-hang', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
      })
      await lifecycle.prepare(prepareInput)

      // #when released
      const released = await lifecycle.release()

      // #then the account was neither deleted nor touched by any userdel, the state is unsafe, and the take-back's reason survived
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(seen.some(line => line.includes('userdel'))).toBe(false)
      expect(released.restore).toBe('unsafe')
      expect(released.reason).toBe('taking the checkout back timed out after 120000ms')
      expect(states).not.toContain('restored')
      expect(states.at(-1)).toBe('unsafe')
    })

    it('production-shaped: a take-back that returns unsafe WITHOUT any timeout still deletes the account (the stop was confirmed)', async () => {
      // #given an unsafe take-back for an ordinary reason
      const harness = createHarness()
      harness.mocks.takeBack.mockResolvedValue({status: 'unsafe' as const, reason: '.git/commondir exists'})
      const lifecycle = create(harness, {signals: fakeHost()})
      await lifecycle.prepare(prepareInput)

      // #when
      const released = await lifecycle.release()

      // #then the old behaviour holds: nothing runs as that uid any more, so the account goes
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
      expect(released).toEqual({stop: 'stopped', restore: 'unsafe', reason: '.git/commondir exists'})
    })

    it('ends unsafe when userdel times out, rather than reporting restored with the account possibly still there', async () => {
      // #given an account deletion whose command hung
      const harness = createHarness()
      const states: string[] = []
      const seen: string[] = []
      harness.mocks.deleteAccount.mockImplementation(async (_account, _tools, identityDeps) => {
        await identityDeps.run(['/usr/sbin/userdel', '-hang'])
        return 'failed' as const
      })
      const lifecycle = create(harness, {
        exec: hangingExec('-hang', seen),
        signals: fakeHost(),
        recordState: state => states.push(state),
      })
      await lifecycle.prepare(prepareInput)

      // #when
      const released = await lifecycle.release()

      // #then
      expect(released.restore).toBe('unsafe')
      expect(states).not.toContain('restored')
    })

    it('still restores normally when nothing timed out', async () => {
      // #given a fully healthy run
      const harness = createHarness()
      const states: string[] = []
      const lifecycle = create(harness, {signals: fakeHost(), recordState: state => states.push(state)})
      await lifecycle.prepare(prepareInput)

      // #when
      const released = await lifecycle.release()

      // #then
      expect(released).toEqual({stop: 'stopped', restore: 'restored'})
      expect(states.at(-1)).toBe('restored')
    })
  })

  describe('teardown state', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}

    it('records pending before the account exists, and restored only after a confirmed release', async () => {
      // #given a recorder, and an account creation that observes it
      const harness = createHarness()
      const states: string[] = []
      let seenWhenCreating: string[] = []
      harness.mocks.createAccount.mockImplementation(async () => {
        seenWhenCreating = [...states]
        return ok(ACCOUNT)
      })
      const lifecycle = create(harness, {recordState: state => states.push(state)})

      // #when prepared, then released
      await lifecycle.prepare(prepareInput)
      expect(states).toEqual(['pending'])
      await lifecycle.release()

      // #then pending was recorded first, and restored only at the end
      expect(seenWhenCreating).toEqual(['pending'])
      expect(states).toEqual(['pending', 'restored'])
    })

    it.each([
      ['an unsafe take-back', (h: Harness) => h.mocks.takeBack.mockResolvedValue({status: 'unsafe', reason: 'x'})],
      ['an unconfirmed stop', (h: Harness) => h.mocks.stop.mockResolvedValue('unconfirmed')],
      ['a release that throws', (h: Harness) => h.mocks.stop.mockRejectedValue(new Error('sudo vanished'))],
    ])('records unsafe for %s, never restored', async (_label, arrange) => {
      // #given a teardown that cannot be confirmed
      const harness = createHarness()
      arrange(harness)
      const states: string[] = []
      const lifecycle = create(harness, {recordState: state => states.push(state)})
      await lifecycle.prepare(prepareInput)

      // #when released
      await lifecycle.release()

      // #then
      expect(states).toEqual(['pending', 'unsafe'])
    })

    it('records pending and then restored for a failed preparation that was rolled back', async () => {
      // #given a handoff that fails (it rolled itself back)
      const harness = createHarness()
      harness.mocks.handOff.mockResolvedValue(err('chown failed'))
      const states: string[] = []
      const lifecycle = create(harness, {recordState: state => states.push(state)})

      // #when preparation fails
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the account was removed and the state says so
      expect(prepared.success).toBe(false)
      expect(states).toEqual(['pending', 'restored'])
    })
  })

  describe('the agent’s PATH', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    // `temp` is made per test, so the base environment is too.
    const baseEnv = (): NodeJS.ProcessEnv => ({HOME: '/home/runner', RUNNER_TEMP: temp, XDG_DATA_HOME: '/custom/data'})

    async function pathFor(env: NodeJS.ProcessEnv) {
      const harness = createHarness()
      const lifecycle = create(harness, {env, runnerPath: env.PATH, signals: fakeHost()})
      const prepared = await lifecycle.prepare(prepareInput)
      if (!prepared.success) throw new Error(prepared.error)
      return prepared.data.path
    }

    it('leaves out directories the account cannot enter, and says which', async () => {
      // #given a runner PATH with a directory the account can't enter (the fake check reports it as unreachable)
      const harness = createHarness()
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        logger,
        env: baseEnv(),
        runnerPath: '/opt/hostedtoolcache/node/24/x64/bin:/home/runner/.cargo/unreachable/bin:/usr/bin',
        signals: fakeHost(),
      })

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then it is gone from the launch PATH, checked as the account, and named in the log
      expect(prepared.success && prepared.data.path).toBe(
        '/opt/hostedtoolcache/node/24/x64/bin:/usr/bin:/usr/local/bin:/bin',
      )
      const check = harness.sudoCalls.find(call => call.some(arg => arg.startsWith('for d do')))
      expect(check).toContain('--reuid=998')
      expect(check).toContain('/home/runner/.cargo/unreachable/bin')
      expect(logger.info).toHaveBeenCalledWith('Sandbox PATH left out directories the agent cannot enter', {
        dropped: ['/home/runner/.cargo/unreachable/bin'],
      })
    })

    it('records the dropped PATH entries as an event on the handoff span, with their count', async () => {
      // #given the same unreachable directory, and a handoff span
      const harness = createHarness()
      const lifecycle = create(harness, {
        env: baseEnv(),
        runnerPath: '/opt/hostedtoolcache/node/24/x64/bin:/home/runner/.cargo/unreachable/bin:/usr/bin',
        signals: fakeHost(),
      })
      const {createRecordingTracer, spanNamed} = await import('../../shared/lifecycle-tracer.testing.js')
      const {tracer, exported} = createRecordingTracer()
      const span = tracer.startSpan('isolation handoff')

      // #when prepared
      await lifecycle.prepare({...prepareInput, traceSpan: span})
      span.end()
      tracer.root.end()
      await tracer.flush()

      // #then
      const event = spanNamed(exported, 'isolation handoff').events.find(item => item.name === 'path.dropped')
      expect(event?.attributes.count).toBe('1')
      expect(String(event?.attributes.entries)).toContain('/home/runner/.cargo/unreachable/bin')
    })

    it('passes a caller’s tool install locations the agent can enter, and only those', async () => {
      // #given three tool locations: one the agent can enter, one it can't, and one that isn't absolute
      const harness = createHarness()
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        logger,
        env: {
          ...baseEnv(),
          PLAYWRIGHT_BROWSERS_PATH: '/opt/hostedtoolcache/ms-playwright',
          UV_PYTHON_INSTALL_DIR: '/home/runner/work/_temp/unreachable/uv-python',
          MISE_DATA_DIR: 'relative/mise',
        },
        runnerPath: '/usr/bin',
        signals: fakeHost(),
      })

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then only the enterable one reaches the agent, and the refused one is named
      expect(prepared.success && prepared.data.extraEnv).toEqual({
        ...TRUSTED_CHECKOUT_ENV,
        PLAYWRIGHT_BROWSERS_PATH: '/opt/hostedtoolcache/ms-playwright',
      })
      expect(logger.info).toHaveBeenCalledWith('Tool locations the agent cannot use were not passed to it', {
        names: ['UV_PYTHON_INSTALL_DIR'],
      })
    })

    it('passes a tool location as its resolved path, and only where the view still shows it', async () => {
      // #given a browser path that is a link in /tmp to a directory outside it, a uv path that links into /tmp, and a mise path in a checkout under /tmp, which the view binds back
      const harness = createHarness()
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        logger,
        workspacePath: '/tmp/checkout',
        env: {
          ...baseEnv(),
          PLAYWRIGHT_BROWSERS_PATH: '/tmp/browser-link',
          UV_PYTHON_INSTALL_DIR: '/opt/links/uv',
          MISE_DATA_DIR: '/tmp/checkout/.mise',
        },
        runnerPath: '/tmp/checkout/bin:/usr/bin',
        signals: fakeHost(),
      })

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the link is replaced by its target, the location inside the private /tmp is dropped, the checkout's stays,
      // and PATH keeps the checkout's directory
      expect(prepared.success && prepared.data.extraEnv).toEqual({
        ...TRUSTED_CHECKOUT_ENV,
        GIT_CONFIG_VALUE_0: '/tmp/checkout',
        GIT_CONFIG_VALUE_1: '/tmp/checkout/*',
        PLAYWRIGHT_BROWSERS_PATH: '/opt/browsers',
        MISE_DATA_DIR: '/tmp/checkout/.mise',
      })
      expect(prepared.success && prepared.data.path).toBe('/tmp/checkout/bin:/usr/bin:/usr/local/bin:/bin')
      expect(logger.info).toHaveBeenCalledWith('Tool locations the agent cannot use were not passed to it', {
        names: ['UV_PYTHON_INSTALL_DIR'],
      })
    })

    it('leaves out a tool location whose path cannot be resolved', async () => {
      // #given a browser path realpath cannot resolve
      const harness = createHarness()
      const lifecycle = create(harness, {
        deps: {...harness.deps, realpath: vi.fn(async () => null)},
        env: {...baseEnv(), PLAYWRIGHT_BROWSERS_PATH: '/opt/gone'},
        runnerPath: '/usr/bin',
        signals: fakeHost(),
      })

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then preparation succeeds without it
      expect(prepared.success && prepared.data.extraEnv).toEqual(TRUSTED_CHECKOUT_ENV)
    })

    it('gives the agent its own runtime directory, made as the account', async () => {
      // #given a runner environment that names the runner's own runtime directory
      const harness = createHarness()
      const lifecycle = create(harness, {
        env: {...baseEnv(), XDG_RUNTIME_DIR: '/run/user/1001'},
        runnerPath: '/usr/bin',
        signals: fakeHost(),
      })

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the launch names the account's directory, which it created with mode 0700
      expect(prepared.success && prepared.data.extraEnv?.XDG_RUNTIME_DIR).toBe('/home/fro-bot-sandbox/.run')
      const mkdir = harness.sudoCalls.find(
        call => call.includes('--reuid=998') && call.includes('/home/fro-bot-sandbox/.run'),
      )
      expect(mkdir?.slice(mkdir.indexOf('/usr/bin/mkdir'))).toEqual([
        '/usr/bin/mkdir',
        '-m',
        '0700',
        '/home/fro-bot-sandbox/.run',
      ])
    })

    it('fails the launch when the account’s PATH check fails', async () => {
      // #given the check exits non-zero
      const harness = createHarness()
      const mocked = vi.mocked(harness.exec.getExecOutput)
      const original = mocked.getMockImplementation()
      mocked.mockImplementation(async (command: string, args: string[] = []) =>
        args.some(arg => arg.startsWith('for d do'))
          ? {exitCode: 1, stdout: '', stderr: ''}
          : (original?.(command, args) ?? {exitCode: 0, stdout: '', stderr: ''}),
      )
      const lifecycle = create(harness, {env: baseEnv(), runnerPath: '/usr/bin', signals: fakeHost()})

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then nothing launches
      expect(prepared.success).toBe(false)
      expect(prepared.success ? '' : prepared.error).toMatch(/checking the sandbox PATH failed/)
    })

    it('is the runner’s PATH, existing entries only, once each, with the missing system directories last', async () => {
      // #given a runner PATH with a tool-cache entry, a missing entry and a duplicate
      const agentPath = await pathFor({
        ...baseEnv(),
        PATH: '/opt/hostedtoolcache/node/24/x64/bin:/opt/missing/bin:/usr/bin:/opt/hostedtoolcache/node/24/x64/bin',
      })

      // #then
      expect(agentPath).toBe('/opt/hostedtoolcache/node/24/x64/bin:/usr/bin:/usr/local/bin:/bin')
    })

    it('is the fixed system PATH when the runner has none', async () => {
      // #given no PATH in the Action's environment
      // #then
      expect(await pathFor(baseEnv())).toBe('/usr/local/bin:/usr/bin:/bin')
    })

    it('is the value it was given, whatever the environment holds when the sandbox is prepared', async () => {
      // #given a runner PATH handed in, and a live environment whose PATH has since changed (setup prepends to it)
      const harness = createHarness()
      const env: NodeJS.ProcessEnv = {...baseEnv(), PATH: '/opt/hostedtoolcache/opencode/fresh:/opt/early/bin'}
      const lifecycle = create(harness, {env, runnerPath: '/opt/early/bin', signals: fakeHost()})

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the handed-in value is the one used, and the environment's is not read
      expect(prepared.success && prepared.data.path).toBe('/opt/early/bin:/usr/local/bin:/usr/bin:/bin')
    })

    it('is the system PATH alone when it was given nothing, even if the environment now holds one', async () => {
      // #given no runner PATH handed in
      const harness = createHarness()
      const env: NodeJS.ProcessEnv = {...baseEnv(), PATH: '/opt/hostedtoolcache/opencode/fresh'}
      const lifecycle = create(harness, {env, runnerPath: undefined, signals: fakeHost()})

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then
      expect(prepared.success && prepared.data.path).toBe('/usr/local/bin:/usr/bin:/bin')
    })

    describe('the Action’s own OpenCode directory', () => {
      const OPENCODE = '/opt/hostedtoolcache/opencode/1.19.5/x64'

      it('is the last entry, behind the runner’s and the system directories', async () => {
        // #given the directory setup installed OpenCode in, which the runner PATH did not have
        const harness = createHarness()
        const lifecycle = create(harness, {
          env: baseEnv(),
          runnerPath: '/opt/hostedtoolcache/node/24/x64/bin:/usr/bin',
          opencodeDirectory: OPENCODE,
          signals: fakeHost(),
        })

        // #when prepared
        const prepared = await lifecycle.prepare(prepareInput)

        // #then the agent can find `opencode`, but only after everything else
        expect(prepared.success && prepared.data.path).toBe(
          `/opt/hostedtoolcache/node/24/x64/bin:/usr/bin:/usr/local/bin:/bin:${OPENCODE}`,
        )
      })

      it('does not shadow an earlier entry that also holds opencode', async () => {
        // #given an earlier step's directory ahead of it
        const harness = createHarness()
        const lifecycle = create(harness, {
          env: baseEnv(),
          runnerPath: '/opt/earlier-step/bin:/usr/bin',
          opencodeDirectory: OPENCODE,
          signals: fakeHost(),
        })

        // #when prepared
        const prepared = await lifecycle.prepare(prepareInput)

        // #then the earlier directory resolves first
        const entries = prepared.success ? prepared.data.path.split(':') : []
        expect(entries.indexOf('/opt/earlier-step/bin')).toBeGreaterThanOrEqual(0)
        expect(entries.indexOf('/opt/earlier-step/bin')).toBeLessThan(entries.indexOf(OPENCODE))
        expect(entries.at(-1)).toBe(OPENCODE)
      })

      it('is not repeated when the runner PATH already holds it', async () => {
        // #given the directory already on the runner PATH
        const harness = createHarness()
        const lifecycle = create(harness, {
          env: baseEnv(),
          runnerPath: `${OPENCODE}:/usr/bin`,
          opencodeDirectory: OPENCODE,
          signals: fakeHost(),
        })

        // #when prepared
        const prepared = await lifecycle.prepare(prepareInput)

        // #then it appears once, where the runner had it
        expect(prepared.success && prepared.data.path).toBe(`${OPENCODE}:/usr/bin:/usr/local/bin:/bin`)
      })

      it('is skipped, with a debug line, when the binary path is unknown', async () => {
        // #given no directory
        const harness = createHarness()
        const logger = createMockLogger()
        const lifecycle = create(harness, {
          logger,
          env: baseEnv(),
          runnerPath: '/usr/bin',
          opencodeDirectory: null,
          signals: fakeHost(),
        })

        // #when prepared
        const prepared = await lifecycle.prepare(prepareInput)

        // #then preparation succeeds, the PATH is unchanged, and the skip is logged
        expect(prepared.success && prepared.data.path).toBe('/usr/bin:/usr/local/bin:/bin')
        expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('OpenCode directory'), expect.anything())
      })

      it('is left out like any other entry when the agent cannot enter it', async () => {
        // #given a directory the account's check reports as unreachable
        const harness = createHarness()
        const logger = createMockLogger()
        const unreachable = '/home/runner/unreachable/opencode'
        const lifecycle = create(harness, {
          logger,
          env: baseEnv(),
          runnerPath: '/usr/bin',
          opencodeDirectory: unreachable,
          signals: fakeHost(),
        })

        // #when prepared
        const prepared = await lifecycle.prepare(prepareInput)

        // #then it is dropped and named, and the launch still succeeds
        expect(prepared.success && prepared.data.path).toBe('/usr/bin:/usr/local/bin:/bin')
        expect(logger.info).toHaveBeenCalledWith('Sandbox PATH left out directories the agent cannot enter', {
          dropped: [unreachable],
        })
      })
    })
  })

  describe('the OpenCode CLI guard (#2369)', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const OPENCODE = '/opt/hostedtoolcache/opencode/2.4.1/x64'
    const BINARY = `${OPENCODE}/opencode`

    function guarded(harness: Harness, overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {}) {
      return create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp},
        runnerPath: '/opt/hostedtoolcache/node/24/x64/bin:/usr/bin',
        opencodeDirectory: OPENCODE,
        opencodeBinaryPath: BINARY,
        signals: fakeHost(),
        ...overrides,
      })
    }

    it('makes the guard for the real binary under RUNNER_TEMP', async () => {
      // #given an isolated run that knows the OpenCode binary
      const harness = createHarness()

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then one guard is made, for that binary, in the runner's own temp directory
      expect(prepared.success).toBe(true)
      expect(harness.mocks.createCliShim).toHaveBeenCalledTimes(1)
      expect(harness.mocks.createCliShim).toHaveBeenCalledWith({binaryPath: BINARY, parentDirectory: temp})
    })

    it('puts the guard first on the agent PATH, ahead of the OpenCode directory and every runner entry', async () => {
      // #given an isolated run whose PATH also carries the real OpenCode directory (last) and earlier steps' entries
      const harness = createHarness()

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then the guard is the first entry, and the order after it is the one the agent always had
      expect(prepared.success).toBe(true)
      if (!prepared.success) return
      expect(prepared.data.path).toBe(
        `${temp}/fro-bot-opencode-cli-x:/opt/hostedtoolcache/node/24/x64/bin:/usr/bin:/usr/local/bin:/bin:${OPENCODE}`,
      )
    })

    it('hands the guard to the sandbox read-only: a read grant, never a writable or handed-over root', async () => {
      // #given an isolated run
      const harness = createHarness()

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then the handoff grants the sandbox read and execute on it, and nothing grants write
      expect(prepared.success).toBe(true)
      if (!prepared.success) return
      const guard = `${temp}/fro-bot-opencode-cli-x`
      const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {
        readable: string[]
        handedOver: string[]
        traverseOnly: string[]
      }
      expect(manifest.readable).toContain(guard)
      expect(manifest.handedOver).not.toContain(guard)
      // #and the view binds it read-only
      expect(prepared.data.view?.policy.readOnly).toContain(guard)
      expect(prepared.data.view?.policy.writable).not.toContain(guard)
    })

    it('does not change the tool roots the resolver is asked about', async () => {
      // #given an isolated run
      const harness = createHarness()

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then the resolver sees the agent's PATH without the guard, which is not a tool install
      expect(prepared.success).toBe(true)
      const input = harness.mocks.resolveToolRoots.mock.calls[0]?.[0]
      expect(input?.agentPath.split(':')).not.toContain(`${temp}/fro-bot-opencode-cli-x`)
    })

    it('makes no guard, and says so, when the OpenCode binary path is unknown', async () => {
      // #given no binary path
      const harness = createHarness()
      const logger = createMockLogger()

      // #when prepared
      const prepared = await guarded(harness, {opencodeBinaryPath: null, logger}).prepare(prepareInput)

      // #then preparation succeeds with the PATH it always had, and the missing guard is logged
      expect(prepared.success).toBe(true)
      expect(harness.mocks.createCliShim).not.toHaveBeenCalled()
      expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('CLI guard'), expect.anything())
      expect(prepared.success && prepared.data.path.startsWith(temp)).toBe(false)
    })

    it('fails the preparation, and takes everything back, when the guard cannot be made', async () => {
      // #given a guard that cannot be written
      const harness = createHarness()
      harness.mocks.createCliShim.mockReturnValue(err('no space left'))

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then no server can be launched without the guard: the preparation failed, before anything was handed over
      expect(prepared.success).toBe(false)
      expect(prepared.success ? '' : prepared.error).toMatch(/CLI guard/)
      expect(harness.mocks.handOff).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).toHaveBeenCalled()
    })

    it('fails the preparation when the sandbox user cannot enter the guard, so it is never silently left off the PATH', async () => {
      // #given a guard directory the account's reachability check reports as unreachable
      const harness = createHarness()
      harness.mocks.createCliShim.mockReturnValue(ok({directory: `${temp}/unreachable-guard`, remove: () => undefined}))

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then it fails rather than launching with the guard dropped from the PATH
      expect(prepared.success).toBe(false)
      expect(prepared.success ? '' : prepared.error).toMatch(/CLI guard/)
    })

    it('runs the guard once as the sandbox user, with a refused argument, before it goes on the PATH', async () => {
      // #given an isolated run
      const harness = createHarness()

      // #when prepared
      const prepared = await guarded(harness).prepare(prepareInput)

      // #then the made file was run once under the sandbox identity (setpriv drop), with an argument it refuses
      expect(prepared.success).toBe(true)
      expect(harness.shimProbes).toHaveLength(1)
      const argv = harness.shimProbes[0] ?? []
      expect(argv).toEqual(expect.arrayContaining(['/usr/bin/setpriv', '--reuid=998', '--regid=997']))
      expect(argv.slice(-2)).toEqual([`${temp}/fro-bot-opencode-cli-x/opencode`, 'api'])
    })

    it.each([
      ['a noexec mount (126)', {exitCode: 126, stderr: 'sudo: unable to execute: Permission denied'}],
      ['no status at all', {exitCode: null, stderr: ''}],
      ['a file that runs but does not refuse', {exitCode: 0, stderr: ''}],
    ])(
      'leaves the guard off the PATH, warns once and does not fail the run when it cannot run: %s',
      async (_name, probe) => {
        // #given a guard the sandbox user cannot run
        const harness = createHarness()
        harness.shimProbe.exitCode = probe.exitCode
        harness.shimProbe.stderr = probe.stderr
        const logger = createMockLogger()

        // #when prepared
        const prepared = await guarded(harness, {logger}).prepare(prepareInput)

        // #then the preparation succeeds with the PATH it always had, and the operator is told once
        expect(prepared.success).toBe(true)
        if (!prepared.success) return
        expect(prepared.data.path).toBe(`/opt/hostedtoolcache/node/24/x64/bin:/usr/bin:/usr/local/bin:/bin:${OPENCODE}`)
        const warned = vi.mocked(logger.warning).mock.calls.filter(call => String(call[0]).includes('CLI guard'))
        expect(warned).toHaveLength(1)
      },
    )

    it('fails closed when the guard probe itself times out: unsafe, nothing launched, nothing taken back', async () => {
      // #given a real privileged-command budget that the probe outlives (not an exit status: the command never exits), with
      // every other command answering as in the other tests
      const harness = createHarness()
      const states: string[] = []
      const probeCalls: string[] = []
      const exec: ExecAdapter = {
        ...harness.exec,
        execWithTimeout: vi.fn(
          async (_command: string, args: string[] | undefined, _timeoutMs: number, options?: ExecOptions) => {
            const argv = args ?? []
            // The account's PATH check prints the directories it can enter.
            const script = argv.findIndex(arg => arg.startsWith('for d do'))
            if (script !== -1) {
              options?.listeners?.stdout?.(
                Buffer.from(
                  argv
                    .slice(script + 2)
                    .map(dir => `${dir}\n`)
                    .join(''),
                ),
              )
              return 0
            }
            if (argv.at(-1) === 'api' && argv.at(-2)?.endsWith('/fro-bot-opencode-cli-x/opencode') === true) {
              probeCalls.push(argv.join(' '))
              return 'timed-out' as const
            }
            return 0
          },
        ),
      }
      const lifecycle = guarded(harness, {exec, recordState: state => states.push(state)})

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the probe ran and timed out, the preparation failed, and it recorded unsafe (a caller that never releases must
      // not read pending, and the launch spec was never published)
      expect(probeCalls).toHaveLength(1)
      expect(prepared.success).toBe(false)
      expect(prepared.success ? '' : prepared.error).toMatch(/timed out|guard/i)
      expect(states.at(-1)).toBe('unsafe')

      // #and no launch is admitted
      const spawn = vi.fn(async () => ({value: 'x', unconfirmed: false}))
      const launched = await lifecycle.launch(spawn)
      expect(launched.success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
      expect(harness.mocks.admit).not.toHaveBeenCalled()

      // #and release keeps the account and takes nothing back, as for any other privileged timeout
      const released = await lifecycle.release()
      expect(released.restore).toBe('unsafe')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(states).not.toContain('restored')
    })

    it('removes the guard once the files are back, and not before', async () => {
      // #given a prepared run
      const harness = createHarness()
      const lifecycle = guarded(harness)
      await lifecycle.prepare(prepareInput)
      expect(harness.shimRemovals).toEqual([])

      // #when released
      const released = await lifecycle.release()

      // #then take-back ran first and the guard is gone
      expect(released.restore).toBe('restored')
      expect(harness.shimRemovals).toEqual([`${temp}/fro-bot-opencode-cli-x`])
    })

    it('removes the guard when a later preparation step fails', async () => {
      // #given a handoff that fails after the guard was made
      const harness = createHarness()
      harness.mocks.handOff.mockResolvedValue(err('boom'))
      const lifecycle = guarded(harness)

      // #when prepared
      const prepared = await lifecycle.prepare(prepareInput)

      // #then the preparation failed and the guard did not stay behind
      expect(prepared.success).toBe(false)
      expect(harness.shimRemovals).toEqual([`${temp}/fro-bot-opencode-cli-x`])
    })

    it('leaves the guard alone when take-back is unsafe: nothing in that tree is touched', async () => {
      // #given a take-back that cannot be trusted
      const harness = createHarness()
      harness.mocks.takeBack.mockResolvedValue({status: 'unsafe', reason: 'a leftover'})
      const lifecycle = guarded(harness)
      await lifecycle.prepare(prepareInput)

      // #when released
      const released = await lifecycle.release()

      // #then
      expect(released.restore).toBe('unsafe')
      expect(harness.shimRemovals).toEqual([])
    })
  })

  describe('tool install roots (bun, pnpm)', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const BUN = '/home/runner/.bun/bin'
    const BUN_GLOBAL = '/home/runner/.bun/install/global'
    const PNPM = '/home/runner/setup-pnpm'

    async function prepared(granted: readonly string[], runnerPath = `${BUN}:/usr/bin`) {
      const harness = createHarness()
      harness.mocks.resolveToolRoots.mockResolvedValue({granted, skipped: []})
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp},
        runnerPath,
        logger,
        signals: fakeHost(),
      })
      const result = await lifecycle.prepare(prepareInput)
      if (!result.success) throw new Error(result.error)
      const manifest = harness.mocks.handOff.mock.calls[0]?.[0] as unknown as {readable: string[]}
      return {harness, result: result.data, manifest, logger}
    }

    it('asks for the roots with the agent’s own PATH and everything a root must stay apart from', async () => {
      // #given a runner PATH with bun's directory in it
      const {harness, result} = await prepared([BUN])

      // #then the resolver saw the mirrored PATH the agent gets, the runner uid and the protected paths
      const input = harness.mocks.resolveToolRoots.mock.calls[0]?.[0]
      expect(input?.agentPath).toBe(result.path)
      expect(input).toMatchObject({
        runnerHome: '/home/runner',
        runnerUid: 1001,
        runnerTemp: temp,
        actionsDir: `${path.dirname(temp)}/_actions`,
        workspace: '/home/runner/work/r/r',
      })
      // #and the writable roots are the handed-over directories and the sandbox's home
      expect(input?.writableRoots).toEqual(
        expect.arrayContaining(['/home/runner/.local/share/opencode', '/home/fro-bot-sandbox']),
      )
    })

    it('makes each granted root a readable root of the handoff, next to the attachment directory', async () => {
      // #given both roots granted
      const {manifest} = await prepared([BUN, PNPM])

      // #then they join `readable`, so the handoff treats them like the other read grants
      expect(manifest.readable).toEqual(expect.arrayContaining([BUN, PNPM]))
    })

    it('hands the handoff bun’s global directory too, and names bun’s cache once for the pair', async () => {
      // #given bun's bin and global directories granted
      const {manifest, result} = await prepared([BUN, BUN_GLOBAL])

      // #then both are readable roots, never ~/.bun itself, and the cache variable is set
      expect(manifest.readable).toEqual(expect.arrayContaining([BUN, BUN_GLOBAL]))
      expect(manifest.readable).not.toContain('/home/runner/.bun')
      expect(result.extraEnv).toEqual({
        ...TRUSTED_CHECKOUT_ENV,
        BUN_INSTALL_CACHE_DIR: '/home/fro-bot-sandbox/.bun/install/cache',
      })
    })

    it('grants nothing when the resolver grants nothing', async () => {
      // #given no tool installed
      const {manifest} = await prepared([])

      // #then the manifest holds only the run's own read grants
      expect(manifest.readable.some(root => root === BUN || root === PNPM)).toBe(false)
    })

    it('leaves the roots out of the view’s read-only list: the view already holds them read-only', async () => {
      // #given a granted root
      const {result} = await prepared([BUN, PNPM])

      // #then the view's own bind list is the same as without tool roots (no extra bind-back, no extra refusal path)
      expect(result.view?.policy.readOnly).not.toContain(BUN)
      expect(result.view?.policy.readOnly).not.toContain(PNPM)
    })

    it('names bun’s cache in the agent’s own home when its root is granted, and nothing else', async () => {
      // #given both roots granted, only bun, and none
      const both = await prepared([BUN, PNPM])
      const onlyPnpm = await prepared([PNPM])
      const none = await prepared([])

      // #then only bun's cache is named; pnpm and the rest follow the agent's own XDG roots
      expect(both.result.extraEnv).toEqual({
        ...TRUSTED_CHECKOUT_ENV,
        BUN_INSTALL_CACHE_DIR: '/home/fro-bot-sandbox/.bun/install/cache',
      })
      expect(onlyPnpm.result.extraEnv).toEqual(TRUSTED_CHECKOUT_ENV)
      expect(none.result.extraEnv).toEqual(TRUSTED_CHECKOUT_ENV)
    })

    it('keeps the gh config directory in the launch environment', async () => {
      // #given a provisioned gh config and a granted pnpm root (which adds nothing)
      const harness = createHarness()
      harness.mocks.resolveToolRoots.mockResolvedValue({granted: [PNPM], skipped: []})
      const lifecycle = create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp},
        runnerPath: undefined,
        signals: fakeHost(),
      })

      // #when prepared
      const result = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: `${temp}/gh-config-abc`, repoSkills: null})

      // #then both are in the launch environment
      expect(result.success && result.data.extraEnv).toEqual({
        ...TRUSTED_CHECKOUT_ENV,
        GH_CONFIG_DIR: `${temp}/gh-config-abc`,
      })
    })

    it('says which roots were granted and which were skipped, and why', async () => {
      // #given one granted and one refused root
      const harness = createHarness()
      harness.mocks.resolveToolRoots.mockResolvedValue({
        granted: [BUN],
        skipped: [{tool: 'pnpm', root: PNPM, reason: 'is a symlink'}],
      })
      const logger = createMockLogger()
      const lifecycle = create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp},
        runnerPath: undefined,
        logger,
        signals: fakeHost(),
      })

      // #when prepared
      await lifecycle.prepare(prepareInput)

      // #then one line names both
      expect(logger.info).toHaveBeenCalledWith('Sandbox tool roots', {
        granted: [BUN],
        skipped: [{tool: 'pnpm', root: PNPM, reason: 'is a symlink'}],
      })
    })

    it('fails the preparation, and releases, when the resolver throws', async () => {
      // #given a resolver that cannot finish
      const harness = createHarness()
      harness.mocks.resolveToolRoots.mockRejectedValue(new Error('EIO'))
      const lifecycle = create(harness, {
        env: {HOME: '/home/runner', RUNNER_TEMP: temp},
        runnerPath: undefined,
        signals: fakeHost(),
      })

      // #when prepared
      const result = await lifecycle.prepare(prepareInput)

      // #then no handoff happened, and the failure is explicit
      expect(result.success).toBe(false)
      expect(harness.mocks.handOff).not.toHaveBeenCalled()
    })
  })

  describe('the read-only view', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}
    const quietReport = <T>(value: T) => ({value, unconfirmed: false})
    const NAMESPACE = {id: '4026532399', host: '4026531832'}
    const admittedLaunch = async (): Promise<LaunchAdmission> => ({kind: 'admitted', namespace: NAMESPACE})
    const refusedLaunch = async (): Promise<LaunchAdmission> => ({
      kind: 'refused',
      host: NAMESPACE.host,
      reason: 'no-id',
    })

    async function preparedWith(
      input: SandboxPrepareInput = prepareInput,
      overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {},
    ) {
      const harness = createHarness()
      const states: string[] = []
      const host = fakeHost()
      const lifecycle = create(harness, {
        signals: host,
        recordState: state => states.push(state),
        viewLauncher: {nodePath: '/opt/runner/node', builderPath: '/work/_actions/o/r/v1/dist/sandbox-view.js'},
        attachmentDir: `${temp}/attach`,
        ...overrides,
      })
      const result = await lifecycle.prepare(input)
      return {harness, host, states, lifecycle, result}
    }

    it('lists exactly the checkout, the handed-over directories and the home as writable, and the inputs as read-only', async () => {
      // #given a run with a provisioned gh config and an admitted skills tree
      const {result} = await preparedWith({
        keyFilePaths: [],
        ghConfigDir: `${temp}/gh-config-abc`,
        repoSkills: {stagingRoot: `${temp}/skills-stage`, admittedDir: `${temp}/skills-stage/admitted`},
      })

      // #then the view is built from the one manifest
      expect(result.success).toBe(true)
      if (!result.success) throw new Error('unreachable')
      const view = result.data.view
      expect(view?.policy.writable.toSorted()).toEqual(
        [
          '/home/runner/work/r/r',
          '/custom/data/opencode',
          '/home/runner/.config/opencode',
          '/home/runner/.cache/opencode',
          '/home/runner/.local/state/opencode',
          `${temp}/fro-bot-response/1-1`,
          `${temp}/gh-config-abc`,
          '/home/fro-bot-sandbox',
        ].toSorted(),
      )
      expect(view?.policy.readOnly.toSorted()).toEqual(
        [`${temp}/attach`, `${temp}/skills-stage/admitted`, `${temp}/skills-stage`].toSorted(),
      )
      // #and the protected paths, the launcher and the tools are the resolved ones
      expect(view?.policy.runnerHome).toBe('/home/runner')
      expect(view?.policy.actionsDir).toBe(`${path.dirname(temp)}/_actions`)
      expect(view).toMatchObject({
        unsharePath: '/usr/bin/unshare',
        shPath: '/usr/bin/sh',
        pivotRootPath: '/usr/bin/pivot_root',
        umountPath: '/usr/bin/umount',
        nodePath: '/opt/runner/node',
        builderPath: '/work/_actions/o/r/v1/dist/sandbox-view.js',
      })
      expect(view?.policy.tools).toEqual({mount: '/usr/bin/mount', umount: '/usr/bin/umount'})
      expect(view?.policy.newRoot).toBe(`${temp}/fro-bot-view-x/root`)
    })

    it('has no gh config directory in withhold mode', async () => {
      // #given a run with no provisioned gh config
      const {result} = await preparedWith()

      // #then no directory of that kind is writable
      expect(result.success && result.data.view?.policy.writable.some(root => root.includes('gh-config'))).toBe(false)
    })

    it('refuses the launch before the server starts, and takes the handoff back, when a writable root has a mount beneath it', async () => {
      // #given a mount inside the checkout
      const harness = createHarness()
      harness.mocks.readMountInfo.mockResolvedValue(`${mountLine(40, '/home/runner/work/r/r/node_modules')}\n`)
      const states: string[] = []
      const lifecycle = create(harness, {
        signals: fakeHost(),
        recordState: state => states.push(state),
        viewLauncher: {nodePath: '/n', builderPath: '/b'},
      })

      // #when prepared
      const result = await lifecycle.prepare(prepareInput)

      // #then no spec was returned, the handoff was taken back, the account removed, and the root directory cleaned up
      expect(!result.success && result.error).toContain('read-only view')
      expect(!result.success && result.error).toContain('node_modules')
      expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
      expect(harness.viewRootRemovals).toHaveLength(1)
      expect(states).toEqual(['pending', 'restored'])
      // #and nothing can be launched
      const spawn = vi.fn(async () => quietReport('x'))
      expect((await lifecycle.launch(spawn)).success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
    })

    it('refuses the launch when the root directory cannot be created or the mount table cannot be read', async () => {
      // #given a runner temp that refuses, and then an unreadable mount table
      const noRoot = createHarness()
      noRoot.mocks.createViewRoot.mockRejectedValue(new Error('EACCES'))
      const unreadable = createHarness()
      unreadable.mocks.readMountInfo.mockRejectedValue(new Error('ENOENT'))

      // #when prepared
      const first = await create(noRoot, {signals: fakeHost()}).prepare(prepareInput)
      const second = await create(unreadable, {signals: fakeHost()}).prepare(prepareInput)

      // #then both fail closed and take the handoff back
      expect(first.success).toBe(false)
      expect(second.success).toBe(false)
      expect(noRoot.mocks.takeBack).toHaveBeenCalledTimes(1)
      expect(unreadable.mocks.takeBack).toHaveBeenCalledTimes(1)
    })

    /** Spawns a launcher the way the runtime does: the pid is reported before the server can be started. */
    const spawnLauncher = (pid = 100) =>
      async function spawned(context: Parameters<Parameters<ReturnType<typeof create>['launch']>[0]>[0]) {
        context.noteSpawn(pid)
        return quietReport('server')
      }

    it('gives each launch its own gate directory and the view the gate tools', async () => {
      // #given a prepared sandbox
      const {harness, lifecycle} = await preparedWith()
      let seen: Parameters<Parameters<typeof lifecycle.launch>[0]>[0] | undefined

      // #when launched
      await lifecycle.launch(async context => {
        seen = context
        return quietReport('server')
      })

      // #then the spec names the gate directory made for this launch, under the view's gate root, and the resolved tools
      expect(harness.mocks.createGate).toHaveBeenCalledWith(expect.stringMatching(/\/fro-bot-view-x\/gates$/))
      expect(seen?.spec.view?.gate.dir).toMatch(/\/gates\/g-1$/)
      expect(seen?.spec.view?.gate).toMatchObject({
        readlinkPath: '/usr/bin/readlink',
        sleepPath: '/usr/bin/sleep',
        ticks: 200,
      })
    })

    it('stops and confirms the launch by its gate before the uid sweep and the take-back', async () => {
      // #given a launch whose launcher was spawned and admitted
      const {harness, lifecycle} = await preparedWith()
      await lifecycle.launch(spawnLauncher())

      // #when released
      const released = await lifecycle.release()

      // #then the admission started for that pid, in the gate directory of the launch, with the closed check
      expect(released).toMatchObject({stop: 'stopped', restore: 'restored'})
      expect(harness.mocks.admit.mock.calls[0]?.[0]).toBe(100)
      expect(harness.mocks.admit.mock.calls[0]?.[1]).toMatch(/\/gates\/g-1$/)
      expect(harness.mocks.stopLaunch).toHaveBeenCalledWith(
        {gateDir: harness.mocks.admit.mock.calls[0]?.[1], admission: {kind: 'admitted', namespace: NAMESPACE}},
        {pkill: '/usr/bin/pkill', pgrep: '/usr/bin/pgrep', lsns: '/usr/bin/lsns'},
        expect.anything(),
        expect.anything(),
      )
      const order = [
        harness.mocks.stopLaunch.mock.invocationCallOrder[0] ?? 0,
        harness.mocks.stop.mock.invocationCallOrder[0] ?? 0,
        harness.mocks.takeBack.mock.invocationCallOrder[0] ?? 0,
        harness.mocks.deleteAccount.mock.invocationCallOrder[0] ?? 0,
      ]
      expect(order).toEqual(order.toSorted((a, b) => a - b))
      expect(order.every(call => call > 0)).toBe(true)
      // #and the gate directory and the view root were removed only afterwards
      expect(harness.gateRemovals).toHaveLength(1)
      expect(harness.viewRootRemovals).toHaveLength(1)
    })

    it('still stops the launch and takes the handoff back when it failed before the server started', async () => {
      // #given a launch that spawned its launcher and then failed (the builder refused)
      const {harness, lifecycle} = await preparedWith()
      const failed = await lifecycle.launch(async context => {
        context.noteSpawn(100)
        return quietReport('start failed')
      })
      expect(failed.success).toBe(true)

      // #when released
      const released = await lifecycle.release()

      // #then
      expect(released).toMatchObject({stop: 'stopped', restore: 'restored'})
      expect(harness.mocks.stopLaunch).toHaveBeenCalledTimes(1)
      expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
    })

    it('id captured, launcher dead: the stop still runs and the result follows its outcome', async () => {
      // #given a launcher that is gone and members that may remain
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.isProcessAlive.mockReturnValue(false)
      await lifecycle.launch(spawnLauncher())

      // #when the stop confirms nothing is left
      const restored = await lifecycle.release()

      // #then the dead launcher was no reason to skip it
      expect(restored).toMatchObject({stop: 'stopped', restore: 'restored'})
      expect(harness.mocks.stopLaunch).toHaveBeenCalledTimes(1)
    })

    it('logs once that the launch is confirmed empty, with the elapsed time', async () => {
      // #given a launch whose stop confirms it empty
      const logger = createMockLogger()
      const {lifecycle} = await preparedWith(undefined, {logger})
      await lifecycle.launch(spawnLauncher())

      // #when released
      await lifecycle.release()

      // #then one info line carries the confirmation and the elapsed time
      const lines = vi
        .mocked(logger.info)
        .mock.calls.filter(([message]) => message === 'Sandbox launch namespace stopped')
      expect(lines).toEqual([
        ['Sandbox launch namespace stopped', {confirmed: true, elapsedMs: expect.any(Number) as number}],
      ])
    })

    it('does not log a confirmation when the stop cannot confirm the launch empty', async () => {
      // #given a stop that cannot confirm
      const logger = createMockLogger()
      const {harness, lifecycle} = await preparedWith(undefined, {logger})
      harness.mocks.stopLaunch.mockResolvedValue('unconfirmed')
      await lifecycle.launch(spawnLauncher())

      // #when released
      const released = await lifecycle.release()

      // #then the run is unsafe and the confirmation line was not logged
      expect(released).toMatchObject({stop: 'unconfirmed', restore: 'unsafe'})
      expect(logger.info).not.toHaveBeenCalledWith('Sandbox launch namespace stopped', expect.anything())
    })

    it.each([
      ['id captured', admittedLaunch],
      ['no id captured', refusedLaunch],
    ])('%s, launcher dead, stop unconfirmed: unsafe, account kept, nothing taken back', async (_label, admission) => {
      // #given a launcher that is dead and a stop that cannot confirm
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.isProcessAlive.mockReturnValue(false)
      harness.mocks.admit.mockImplementation(admission)
      harness.mocks.stopLaunch.mockResolvedValue('unconfirmed')
      await lifecycle.launch(spawnLauncher())

      // #when released
      const released = await lifecycle.release()

      // #then a dead launcher did not make it restored
      expect(released).toMatchObject({stop: 'unconfirmed', restore: 'unsafe'})
      expect(released.reason).toContain('launch')
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      expect(harness.viewRootRemovals).toHaveLength(0)
      expect(harness.gateRemovals).toHaveLength(0)
    })

    it('no id captured, launcher dead, the gate processes confirmed gone: restored', async () => {
      // #given a launcher that died at the gate, whose gate shell the stop killed and counted
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.isProcessAlive.mockReturnValue(false)
      harness.mocks.admit.mockImplementation(refusedLaunch)
      await lifecycle.launch(spawnLauncher())

      // #when released
      const released = await lifecycle.release()

      // #then the stop was asked with the refused admission, and the run is restored
      expect(harness.mocks.stopLaunch.mock.calls[0]?.[0].admission.kind).toBe('refused')
      expect(released).toMatchObject({stop: 'stopped', restore: 'restored'})
    })

    it('never gives the go-ahead to a launcher that died before its id was captured', async () => {
      // #given the real admission, a dead launcher and a gate that never wrote its id
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.admit.mockImplementation(admitLaunch)
      harness.mocks.isProcessAlive.mockReturnValue(false)
      harness.mocks.stopLaunch.mockResolvedValue('unconfirmed')
      await lifecycle.launch(spawnLauncher())

      // #when released
      const released = await lifecycle.release()

      // #then the gate was never opened and the result is not restored
      expect(harness.gateWrites).toEqual([])
      expect(released).toMatchObject({restore: 'unsafe'})
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    })

    it('never gives the go-ahead once the teardown has begun, even to a live launcher whose id arrives late', async () => {
      // #given the real admission, and a launcher that stays alive until the stop has run
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.admit.mockImplementation(admitLaunch)
      let launcherAlive = true
      harness.mocks.isProcessAlive.mockImplementation(() => launcherAlive)
      harness.mocks.stopLaunch.mockImplementation(async () => {
        launcherAlive = false
        return 'stopped'
      })
      let gateDir = ''
      await lifecycle.launch(async context => {
        context.noteSpawn(100)
        gateDir = context.spec.view?.gate.dir ?? ''
        return quietReport('server')
      })

      // #when the admission has polled once without an id, the release begins, and only then does the gate report its id
      await new Promise(resolve => setTimeout(resolve, 5))
      const releasing = lifecycle.release()
      harness.gateFiles.set(`${gateDir}/ns`, 'mnt:[4026532399]\n')
      await releasing

      // #then no go-ahead was written, and the stop was handed the id that was seen
      expect(harness.gateWrites).toEqual([])
      expect(harness.mocks.stopLaunch.mock.calls[0]?.[0].admission.kind).toBe('held')
    })

    it('gives the go-ahead exactly once for a valid id while the launch is live', async () => {
      // #given the real admission and a gate that reported a valid id
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.admit.mockImplementation(admitLaunch)
      harness.mocks.isProcessAlive.mockReturnValue(true)
      await lifecycle.launch(async context => {
        harness.gateFiles.set(`${context.spec.view?.gate.dir}/ns`, 'mnt:[4026532399]\n')
        context.noteSpawn(100)
        return quietReport('server')
      })
      await vi.waitFor(() => {
        expect(harness.gateWrites).toHaveLength(1)
      })

      // #then the go-ahead names that id, in that gate directory
      const [file] = harness.gateWrites
      expect(file).toMatch(/\/gates\/g-1\/go$/)
      expect(harness.gateFiles.get(file ?? '')).toBe('mnt:[4026532399]\n')
      harness.mocks.isProcessAlive.mockReturnValue(false)
      await lifecycle.release()
    })

    it('kills the launcher’s group when it outlives its namespace, and is unsafe if it still does not exit', async () => {
      // #given a namespace that stops but a launcher that stays alive
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.isProcessAlive.mockReturnValue(true)
      await lifecycle.launch(spawnLauncher())

      // #when released (the real clock would take a few seconds: shorten what the launcher wait polls)
      vi.useFakeTimers()
      try {
        const releasing = lifecycle.release()
        await vi.advanceTimersByTimeAsync(10_000)
        const released = await releasing

        // #then the group was killed as root, and the run is unsafe
        expect(harness.sudoCalls.some(call => call.includes('-g') && call.includes('100'))).toBe(true)
        expect(released).toMatchObject({restore: 'unsafe'})
        expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      } finally {
        vi.useRealTimers()
      }
    })

    it('ends with the launch stopped when a signal arrives during the build, with no server started', async () => {
      // #given a launch that has spawned its launcher and is still building the view
      const {harness, host, lifecycle} = await preparedWith()
      const launching = lifecycle.launch(async context => {
        context.noteSpawn(100)
        // The build: nothing happens until the lifecycle aborts the attempt, as the runtime does on `signal`.
        await new Promise<void>(resolve => {
          context.signal.addEventListener('abort', () => resolve(), {once: true})
        })
        return {value: 'start aborted', unconfirmed: false}
      })
      await vi.waitFor(() => {
        expect(harness.mocks.admit).toHaveBeenCalled()
      })

      // #when SIGTERM arrives
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      await launching

      // #then the launch was stopped before the take-back
      expect(harness.mocks.stopLaunch).toHaveBeenCalledTimes(1)
      expect(harness.mocks.stopLaunch.mock.invocationCallOrder[0]).toBeLessThan(
        harness.mocks.takeBack.mock.invocationCallOrder[0] ?? 0,
      )
    })

    it('refuses the launch, starting nothing, when its gate directory cannot be created', async () => {
      // #given a runner temp that refuses the gate directory
      const {harness, lifecycle} = await preparedWith()
      harness.mocks.createGate.mockImplementation(() => {
        throw new Error('EACCES')
      })
      const spawn = vi.fn(async () => quietReport('x'))

      // #when launched
      const launched = await lifecycle.launch(spawn)

      // #then the spawn never ran, and the run can still be released cleanly
      expect(launched.success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
      expect(await lifecycle.release()).toMatchObject({restore: 'restored'})
      expect(harness.mocks.stopLaunch).not.toHaveBeenCalled()
    })

    it('runs no launch stop and builds no view when nothing was launched', async () => {
      // #given a prepared sandbox that never launched
      const {harness, lifecycle} = await preparedWith()

      // #when released
      await lifecycle.release()

      // #then no admission or stop ran, and no pkill/pgrep/lsns ran for one
      expect(harness.mocks.admit).not.toHaveBeenCalled()
      expect(harness.mocks.stopLaunch).not.toHaveBeenCalled()
      expect(harness.sudoCalls.some(call => call.includes('lsns'))).toBe(false)
    })
  })

  describe('termination signals', () => {
    it('installs handlers before the account exists and removes them after a normal release', async () => {
      // #given a lifecycle whose account creation observes the handlers
      const harness = createHarness()
      const host = fakeHost()
      let listenersWhenCreating = -1
      harness.mocks.createAccount.mockImplementation(async () => {
        listenersWhenCreating = host.emitter.listenerCount('SIGTERM') + host.emitter.listenerCount('SIGINT')
        return ok(ACCOUNT)
      })
      const lifecycle = create(harness, {signals: host})

      // #when prepared and released normally
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      expect(host.emitter.listenerCount('SIGTERM')).toBe(1)
      await lifecycle.release()

      // #then they were in place first and are gone after
      expect(listenersWhenCreating).toBe(2)
      expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
      expect(host.emitter.listenerCount('SIGINT')).toBe(0)
      expect(host.killed).toEqual([])
    })

    it('stops the sandbox and takes its files back on a signal, then re-raises it once; a second signal is ignored', async () => {
      // #given a prepared sandbox
      const harness = createHarness()
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #when SIGTERM arrives twice (the exec adapter re-raises it)
      host.emitter.emit('SIGTERM')
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })

      // #then teardown ran once, in order, and only afterwards was the signal re-raised with the handlers gone
      expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
      expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
      expect(harness.mocks.stop.mock.invocationCallOrder[0]).toBeLessThan(
        harness.mocks.takeBack.mock.invocationCallOrder[0] ?? 0,
      )
      expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
      expect(host.emitter.listenerCount('SIGINT')).toBe(0)
    })

    it('waits for account creation, then tears down the real account instead of caching a never-started release', async () => {
      // #given a signal that arrives while the account is still being created
      const harness = createHarness()
      const host = fakeHost()
      const creation = deferred<Awaited<ReturnType<SandboxLifecycleDeps['createAccount']>>>()
      harness.mocks.createAccount.mockImplementation(async () => creation.promise)
      const lifecycle = create(harness, {signals: host})
      const preparing = lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      await vi.waitFor(() => {
        expect(harness.mocks.createAccount).toHaveBeenCalledTimes(1)
      })

      // #when SIGTERM arrives mid-creation, and the creation then completes
      host.emitter.emit('SIGTERM')
      await Promise.resolve()
      expect(harness.mocks.stop).not.toHaveBeenCalled()
      creation.resolve(ok(ACCOUNT))
      const prepared = await preparing

      // #then preparation was abandoned without handing anything over, and the real account was stopped and deleted
      expect(prepared.success).toBe(false)
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      expect(harness.mocks.handOff).not.toHaveBeenCalled()
      expect(harness.mocks.stop).toHaveBeenCalledWith(
        expect.objectContaining({uid: ACCOUNT.uid}),
        expect.anything(),
        expect.anything(),
      )
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
      // #and the cached release is the earned one, not a never-started result
      expect(await lifecycle.release()).toEqual({stop: 'stopped', restore: 'restored'})
    })

    it('waits for the handoff, then takes back using the real journal', async () => {
      // #given a signal that arrives while files are being handed over
      const harness = createHarness()
      const host = fakeHost()
      const handoff = deferred<Awaited<ReturnType<SandboxLifecycleDeps['handOff']>>>()
      const journal = {snapshotDir: '/journal', touched: [], chowned: [], aclTrees: [], git: null, gitPresent: false}
      harness.mocks.handOff.mockImplementation(async () => handoff.promise)
      const lifecycle = create(harness, {signals: host})
      const preparing = lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      await vi.waitFor(() => {
        expect(harness.mocks.handOff).toHaveBeenCalledTimes(1)
      })

      // #when SIGINT arrives mid-handoff, and the handoff then completes
      host.emitter.emit('SIGINT')
      await Promise.resolve()
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
      handoff.resolve(ok(journal))
      const prepared = await preparing

      // #then preparation did not go on to a launch spec for a server nobody will stop
      expect(prepared.success).toBe(false)

      // #and take-back ran on the journal the handoff produced, before the account was deleted, then the signal was re-raised
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })
      expect(harness.mocks.takeBack).toHaveBeenCalledTimes(1)
      expect(harness.mocks.takeBack.mock.calls[0]?.[1]).toBe(journal)
      expect(harness.mocks.takeBack.mock.invocationCallOrder[0]).toBeLessThan(
        harness.mocks.deleteAccount.mock.invocationCallOrder[0] ?? 0,
      )
    })

    it('refuses to prepare once a signal has been received', async () => {
      // #given a signal before preparation starts
      const harness = createHarness()
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toHaveLength(1)
      })
      harness.mocks.createAccount.mockClear()

      // #when preparation is attempted again
      const again = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #then no second account is created
      expect(again.success).toBe(false)
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
    })

    it('between prepare and spawn: reports inactive from the signal on, tears down using the journal, never spawns on a stale launch', async () => {
      // #given a fully prepared sandbox (handoff done, launch spec returned) whose server has not started yet
      const harness = createHarness()
      const host = fakeHost()
      const journal = {snapshotDir: '/journal', touched: [], chowned: [], aclTrees: [], git: null, gitPresent: false}
      harness.mocks.handOff.mockResolvedValue(ok(journal))
      const states: string[] = []
      const lifecycle = create(harness, {signals: host, recordState: state => states.push(state)})
      const prepared = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      expect(prepared.success).toBe(true)

      // #when SIGTERM arrives in the gap before the spawn
      host.emitter.emit('SIGTERM')

      // #then a launch attempted at once is refused, before the teardown has even finished
      const spawn = vi.fn(async () => ({value: 'x', unconfirmed: false}))
      expect((await lifecycle.launch(spawn)).success).toBe(false)
      expect(spawn).not.toHaveBeenCalled()
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      // #and the teardown used the real journal, then deleted the account, and only then reported restored
      expect(harness.mocks.takeBack.mock.calls[0]?.[1]).toBe(journal)
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
      expect(states).toEqual(['pending', 'restored'])
    })

    it.each([
      ['account creation', 'createAccount'],
      ['handoff', 'handOff'],
    ] as const)('reports no restored when %s outlasts the teardown budget', async (_label, stepName) => {
      // #given a step that does not finish before the 20 ms budget, and a recorder
      const harness = createHarness()
      const host = fakeHost()
      const gate = deferred<unknown>()
      harness.mocks[stepName].mockImplementation((async () => gate.promise) as never)
      const states: string[] = []
      const lifecycle = create(harness, {
        signals: host,
        signalTeardownBudgetMs: 20,
        recordState: state => states.push(state),
      })
      const preparing = lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      await vi.waitFor(() => {
        expect(harness.mocks[stepName]).toHaveBeenCalledTimes(1)
      })

      // #when the signal arrives and the budget runs out with the step still running
      host.emitter.emit('SIGINT')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })

      // #then the signal was re-raised without ever recording a restore: the state the post hook sees is not restored
      expect(states).not.toContain('restored')
      expect(states.at(-1)).toBe('unsafe')
      expect(harness.mocks.deleteAccount).not.toHaveBeenCalled()
      gate.resolve(
        stepName === 'createAccount'
          ? ok(ACCOUNT)
          : ok({snapshotDir: '/j', touched: [], chowned: [], aclTrees: [], git: null, gitPresent: false}),
      )
      await preparing
    })

    it('ends the process anyway when the teardown does not finish within its budget', async () => {
      // #given a stop that never returns
      const harness = createHarness()
      harness.mocks.stop.mockImplementation(async () => new Promise<never>(() => undefined))
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host, signalTeardownBudgetMs: 20})
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #when SIGINT arrives
      host.emitter.emit('SIGINT')

      // #then the signal is still re-raised, bounded by the budget
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })
      expect(harness.mocks.takeBack).not.toHaveBeenCalled()
    })
  })

  describe('an extra stop registered for the signal teardown', () => {
    const prepareInput = {keyFilePaths: [], ghConfigDir: null, repoSkills: null}

    async function preparedWith(overrides: Partial<Parameters<typeof createSandboxLifecycle>[0]> = {}) {
      const harness = createHarness()
      const host = fakeHost()
      const states: string[] = []
      const lifecycle = create(harness, {signals: host, recordState: state => states.push(state), ...overrides})
      expect((await lifecycle.prepare(prepareInput)).success).toBe(true)
      return {harness, host, states, lifecycle}
    }

    it('runs beside the sandbox teardown on a signal, and the signal is re-raised only after both finished', async () => {
      // #given a sandbox stop that is still pending, and a registered extra stop
      const {harness, host, lifecycle} = await preparedWith()
      const sandboxStop = deferred<'stopped'>()
      harness.mocks.stop.mockImplementation(async () => sandboxStop.promise)
      const extraStop = deferred<void>()
      const extra = vi.fn(async () => extraStop.promise)
      lifecycle.registerSignalStop(extra)

      // #when SIGTERM arrives
      host.emitter.emit('SIGTERM')

      // #then the extra stop started without waiting for the sandbox, and nothing was re-raised yet
      await vi.waitFor(() => {
        expect(extra).toHaveBeenCalledTimes(1)
      })
      expect(host.killed).toEqual([])

      // #when the sandbox finishes first
      sandboxStop.resolve('stopped')
      await vi.waitFor(() => {
        expect(harness.mocks.deleteAccount).toHaveBeenCalled()
      })
      await new Promise(resolve => setTimeout(resolve, 20))

      // #then the re-raise still waits for the extra stop
      expect(host.killed).toEqual([])
      extraStop.resolve()
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
    })

    it('is cut at the teardown budget, and a slow extra stop alone does not mark the sandbox unsafe', async () => {
      // #given an extra stop that never returns, and a sandbox teardown that completes
      const {host, states, lifecycle} = await preparedWith({signalTeardownBudgetMs: 60})
      lifecycle.registerSignalStop(async () => new Promise<never>(() => undefined))

      // #when SIGINT arrives
      host.emitter.emit('SIGINT')

      // #then the signal is re-raised at the budget, and the sandbox was recorded restored, not unsafe
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })
      expect(states.at(-1)).toBe('restored')
    })

    it('does not stop the sandbox teardown or the re-raise when it throws or rejects', async () => {
      const {harness, host, lifecycle} = await preparedWith()
      lifecycle.registerSignalStop(() => {
        throw new Error('sync boom')
      })
      lifecycle.registerSignalStop(async () => {
        throw new Error('async boom')
      })
      const second = vi.fn(async () => undefined)
      lifecycle.registerSignalStop(second)

      host.emitter.emit('SIGTERM')

      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      expect(second).toHaveBeenCalledTimes(1)
      expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
    })

    it('is not called by a normal release, which the run stops it for itself', async () => {
      const {lifecycle} = await preparedWith()
      const extra = vi.fn(async () => undefined)
      lifecycle.registerSignalStop(extra)

      await lifecycle.release()

      expect(extra).not.toHaveBeenCalled()
    })

    it('waits for a stop registered while the teardown is running, within the same budget, before it re-raises', async () => {
      // #given a sandbox stop that is still pending when the signal's teardown is running
      const {harness, host, states, lifecycle} = await preparedWith()
      const sandboxStop = deferred<'stopped'>()
      harness.mocks.stop.mockImplementation(async () => sandboxStop.promise)
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(harness.mocks.stop).toHaveBeenCalled()
      })

      // #when a stop is registered now, runs at once, and the sandbox finishes first
      const lateStop = deferred<void>()
      const late = vi.fn(async () => lateStop.promise)
      lifecycle.registerSignalStop(late)
      expect(late).toHaveBeenCalledTimes(1)
      sandboxStop.resolve('stopped')
      await vi.waitFor(() => {
        expect(harness.mocks.deleteAccount).toHaveBeenCalled()
      })
      await new Promise(resolve => setTimeout(resolve, 30))

      // #then the re-raise waits for it, and then goes ahead
      expect(host.killed).toEqual([])
      lateStop.resolve()
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      expect(states.at(-1)).toBe('restored')
    })

    it('also waits for a stop registered while it is already waiting for the others', async () => {
      // #given a registered stop that is still running when the sandbox has finished
      const {host, lifecycle} = await preparedWith()
      const firstStop = deferred<void>()
      lifecycle.registerSignalStop(async () => firstStop.promise)
      host.emitter.emit('SIGTERM')
      await new Promise(resolve => setTimeout(resolve, 30))

      // #when another is registered during that wait
      const lateStop = deferred<void>()
      lifecycle.registerSignalStop(async () => lateStop.promise)
      firstStop.resolve()
      await new Promise(resolve => setTimeout(resolve, 30))

      // #then the re-raise still waits for it
      expect(host.killed).toEqual([])
      lateStop.resolve()
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
    })

    it('cuts a late stop at the budget, and the sandbox outcome does not depend on it', async () => {
      const {harness, host, states, lifecycle} = await preparedWith({signalTeardownBudgetMs: 60})
      const sandboxStop = deferred<'stopped'>()
      harness.mocks.stop.mockImplementation(async () => sandboxStop.promise)
      host.emitter.emit('SIGINT')
      await vi.waitFor(() => {
        expect(harness.mocks.stop).toHaveBeenCalled()
      })
      lifecycle.registerSignalStop(async () => new Promise<never>(() => undefined))

      sandboxStop.resolve('stopped')

      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGINT'])
      })
      expect(states.at(-1)).toBe('restored')
    })

    describe('a stop registered to run before the kill', () => {
      it('runs first and alone: the other stops and the release start once it settles, then the signal is re-raised', async () => {
        // #given a before-kill stop that is pending, a relay stop, and a sandbox stop that note when they start
        const {harness, host, lifecycle} = await preparedWith()
        const events: string[] = []
        const endStdin = deferred<void>()
        lifecycle.registerSignalStop(
          async () => {
            events.push('endStdin')
            return endStdin.promise
          },
          {beforeKill: true},
        )
        lifecycle.registerSignalStop(async () => {
          events.push('relay')
        })
        harness.mocks.stop.mockImplementation(async () => {
          events.push('release')
          return 'stopped'
        })

        // #when SIGTERM arrives
        host.emitter.emit('SIGTERM')
        await vi.waitFor(() => {
          expect(events).toEqual(['endStdin'])
        })
        await new Promise(resolve => setTimeout(resolve, 30))

        // #then neither the relay stop nor the release has started while it is pending
        expect(events).toEqual(['endStdin'])
        expect(host.killed).toEqual([])

        // #when it settles
        endStdin.resolve()
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })

        // #then the relay stop comes before the release, and the signal after both
        expect(events).toEqual(['endStdin', 'relay', 'release'])
      })

      it('is cut at its cap when it stalls: the release starts then and the signal is re-raised within the budget', async () => {
        // #given a before-kill stop that never settles
        const {harness, host, lifecycle} = await preparedWith()
        lifecycle.registerSignalStop(async () => new Promise<never>(() => undefined), {beforeKill: true})
        const relay = vi.fn(async () => undefined)
        lifecycle.registerSignalStop(relay)
        vi.useFakeTimers()
        try {
          // #when SIGTERM arrives
          host.emitter.emit('SIGTERM')
          await vi.advanceTimersByTimeAsync(SIGNAL_BEFORE_KILL_BOUND_MS - 1)

          // #then nothing else has started just short of the cap
          expect(relay).not.toHaveBeenCalled()
          expect(harness.mocks.stop).not.toHaveBeenCalled()

          // #when the cap passes
          await vi.advanceTimersByTimeAsync(1)

          // #then the relay stop and the release start, and the signal is re-raised well inside the budget
          expect(relay).toHaveBeenCalledTimes(1)
          expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
          await vi.advanceTimersByTimeAsync(SIGNAL_TEARDOWN_BUDGET_MS - SIGNAL_BEFORE_KILL_BOUND_MS - 1)
          expect(host.killed).toEqual(['4242:SIGTERM'])
        } finally {
          vi.useRealTimers()
        }
      })

      it('is joined by a regular release that arrives meanwhile: the namespace stop waits for it, then runs', async () => {
        // #given a signal teardown waiting on a pending before-kill stop
        const {harness, host, lifecycle} = await preparedWith()
        const endStdin = deferred<void>()
        lifecycle.registerSignalStop(async () => endStdin.promise, {beforeKill: true})
        host.emitter.emit('SIGTERM')

        // #when the run's own finally calls release() while it is pending
        const releasing = lifecycle.release()
        await new Promise(resolve => setTimeout(resolve, 30))

        // #then nothing has stopped the namespace yet
        expect(harness.mocks.stop).not.toHaveBeenCalled()

        // #when it settles
        endStdin.resolve()
        await releasing

        // #then the namespace stop ran once, after it
        expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
      })

      it('is joined by a regular release only up to its cap when it stalls', async () => {
        // #given a signal teardown waiting on a before-kill stop that never settles
        const {harness, host, lifecycle} = await preparedWith()
        lifecycle.registerSignalStop(async () => new Promise<never>(() => undefined), {beforeKill: true})
        vi.useFakeTimers()
        try {
          host.emitter.emit('SIGTERM')
          const releasing = lifecycle.release()

          // #then the namespace stop waits right up to the cap and then runs
          await vi.advanceTimersByTimeAsync(SIGNAL_BEFORE_KILL_BOUND_MS - 1)
          expect(harness.mocks.stop).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(1)
          await releasing
          expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
        } finally {
          vi.useRealTimers()
        }
      })

      it('counts the teardown deadline from the signal, not from the end of the wait, when take-back also stalls', async () => {
        // #given a before-kill stop that never settles and a take-back that never finishes
        const {harness, host, states, lifecycle} = await preparedWith()
        lifecycle.registerSignalStop(async () => new Promise<never>(() => undefined), {beforeKill: true})
        harness.mocks.takeBack.mockImplementation(async () => new Promise<never>(() => undefined))
        vi.useFakeTimers()
        try {
          host.emitter.emit('SIGTERM')

          // #then the release starts at the cap, not before
          await vi.advanceTimersByTimeAsync(SIGNAL_BEFORE_KILL_BOUND_MS - 1)
          expect(harness.mocks.stop).not.toHaveBeenCalled()
          await vi.advanceTimersByTimeAsync(1)
          expect(harness.mocks.stop).toHaveBeenCalledTimes(1)

          // #and the run is still waiting just short of the original deadline
          await vi.advanceTimersByTimeAsync(SIGNAL_TEARDOWN_BUDGET_MS - SIGNAL_BEFORE_KILL_BOUND_MS - 1)
          expect(host.killed).toEqual([])

          // #and at 10 s from the signal it records unsafe and re-raises
          await vi.advanceTimersByTimeAsync(1)
          expect(host.killed).toEqual(['4242:SIGTERM'])
          expect(states.at(-1)).toBe('unsafe')
        } finally {
          vi.useRealTimers()
        }
      })

      it('does not stop the release or the re-raise when it throws', async () => {
        const {harness, host, lifecycle} = await preparedWith()
        lifecycle.registerSignalStop(
          () => {
            throw new Error('sync boom')
          },
          {beforeKill: true},
        )

        host.emitter.emit('SIGTERM')

        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })
        expect(harness.mocks.stop).toHaveBeenCalledTimes(1)
        expect(harness.mocks.deleteAccount).toHaveBeenCalledTimes(1)
      })
    })

    describe('with the real relay supervisor', () => {
      it('reaps a relay child that is still starting and ignores stdin closing, inside the teardown budget, when a signal arrives', async () => {
        // #given a child that never gets ready and ignores its stdin closing, and a start the signal teardown owns
        const pidFile = path.join(temp, 'wedged-relay.pid')
        const script = path.join(temp, 'wedged-relay.mjs')
        fs.writeFileSync(
          script,
          `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.stdin.resume(); process.stdin.on('end', () => {}); setInterval(() => {}, 1000)`,
        )
        const BUDGET_MS = 6000
        const harness = createHarness()
        const host = fakeHost()
        const states: string[] = []
        const lifecycle = create(harness, {
          signals: host,
          signalTeardownBudgetMs: BUDGET_MS,
          recordState: state => states.push(state),
        })
        const relayLogger = createMockLogger()
        const launch = createTraceRelayLaunch(startTraceRelayProcess)

        // the stop is registered before the start begins, as run() does
        lifecycle.registerSignalStop(async () => launch.stop())
        const starting = launch.start({
          config: {url: 'https://collector.example.com/v1/traces', headers: [{name: 'Authorization', value: 'x'}]},
          logger: relayLogger,
          launcher: {command: process.execPath, args: [script]},
          timeouts: {readyMs: 30_000, exitGraceMs: 300, killConfirmMs: 1500},
        })
        await vi.waitFor(() => {
          expect(fs.existsSync(pidFile)).toBe(true)
        })
        const pid = Number(fs.readFileSync(pidFile, 'utf8'))
        expect(alive(pid)).toBe(true)

        // #when SIGTERM arrives while readiness is pending
        const began = Date.now()
        host.emitter.emit('SIGTERM')
        await vi.waitFor(
          () => {
            expect(host.killed).toEqual(['4242:SIGTERM'])
          },
          {timeout: BUDGET_MS},
        )

        // #then the child is gone, the start gave up, the signal went on well inside the budget, and the sandbox state is not unsafe
        expect(alive(pid)).toBe(false)
        expect((await starting).success).toBe(false)
        expect(Date.now() - began).toBeLessThan(BUDGET_MS - 1000)
        expect(states).not.toContain('unsafe')
      })
    })

    describe('before anything else owns the signal (the relay starts before the server, the key proxy and the account)', () => {
      it('installs the signal handlers itself, so a signal during that window reaches the stop and is re-raised after it', async () => {
        // #given a lifecycle that has not been prepared and has started nothing
        const harness = createHarness()
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})
        expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
        const stop = deferred<void>()
        const registered = vi.fn(async () => stop.promise)

        // #when a stop is registered, and then SIGTERM arrives
        lifecycle.registerSignalStop(registered)
        expect(host.emitter.listenerCount('SIGTERM')).toBe(1)
        expect(isSignalOwned()).toBe(true)
        host.emitter.emit('SIGTERM')

        // #then the stop ran, nothing was re-raised until it finished, and then the signal went on
        await vi.waitFor(() => {
          expect(registered).toHaveBeenCalledTimes(1)
        })
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(host.killed).toEqual([])
        stop.resolve()
        await vi.waitFor(() => {
          expect(host.killed).toEqual(['4242:SIGTERM'])
        })
        expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
      })

      it('takes the handlers off again when the run releases without a signal', async () => {
        const harness = createHarness()
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})
        lifecycle.registerSignalStop(async () => undefined)
        expect(host.emitter.listenerCount('SIGTERM')).toBe(1)

        await lifecycle.release()

        expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
        expect(isSignalOwned()).toBe(false)
      })

      it('installs nothing once the teardown has begun or finished', async () => {
        const harness = createHarness()
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})
        await lifecycle.release()

        lifecycle.registerSignalStop(async () => undefined)

        expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
        expect(isSignalOwned()).toBe(false)
      })

      it('installs nothing in the tick after release began, before it has finished', async () => {
        const harness = createHarness()
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})

        const releasing = lifecycle.release()
        lifecycle.registerSignalStop(async () => undefined)

        expect(host.emitter.listenerCount('SIGTERM')).toBe(0)
        await releasing
      })

      it('installs them once however many stops are registered', async () => {
        const harness = createHarness()
        const host = fakeHost()
        const lifecycle = create(harness, {signals: host})

        lifecycle.registerSignalStop(async () => undefined)
        lifecycle.registerSignalStop(async () => undefined)

        expect(host.emitter.listenerCount('SIGTERM')).toBe(1)
        expect(host.emitter.listenerCount('SIGINT')).toBe(1)
        await lifecycle.release()
      })
    })

    it('runs at once when it is registered after a signal began', async () => {
      const {host, lifecycle} = await preparedWith()
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      const late = vi.fn(async () => undefined)

      lifecycle.registerSignalStop(late)

      expect(late).toHaveBeenCalledTimes(1)
    })

    it('leaves the key proxy slot as it was', async () => {
      // #given an extra stop registered before the proxy starts
      const {lifecycle} = await preparedWith()
      lifecycle.registerSignalStop(async () => undefined)
      const died = new AbortController()
      const stop = vi.fn(async () => ({outcome: 'stopped' as const, crashed: false}))

      // #when the key proxy starts, and a second one is attempted
      const first = await lifecycle.startKeyProxy(async () => ({proxy: {died: died.signal, stop}, unconfirmed: false}))
      const second = await lifecycle.startKeyProxy(async () => ({proxy: {died: died.signal, stop}, unconfirmed: false}))

      // #then the first took the slot and the second was refused, exactly as without an extra stop
      expect(first.success).toBe(true)
      expect(second.success).toBe(false)
      await lifecycle.release()
      expect(stop).toHaveBeenCalledTimes(1)
    })
  })

  describe('the key proxy the lifecycle owns', () => {
    type StopOutcome = 'already-exited' | 'killed' | 'stopped' | 'unconfirmed'

    function fakeProxy(options: {outcome?: StopOutcome; crashed?: boolean; order?: string[]} = {}) {
      const died = new AbortController()
      const stop = vi.fn(async () => {
        options.order?.push('proxy-stop')
        return {outcome: options.outcome ?? 'stopped', crashed: options.crashed ?? false}
      })
      return {proxy: {died: died.signal, stop}, stop, died}
    }

    const report = <T>(proxy: T | null, unconfirmed = false) => ({proxy, unconfirmed})

    it('starts the proxy under signal ownership, before any account exists, and stops it last on release', async () => {
      // #given a harness that records the order of the teardown steps
      const harness = createHarness()
      const order: string[] = []
      harness.mocks.stop.mockImplementation(async () => {
        order.push('sandbox-stop')
        return 'stopped' as const
      })
      harness.mocks.takeBack.mockImplementation(async () => {
        order.push('take-back')
        return {status: 'restored' as const}
      })
      harness.mocks.deleteAccount.mockImplementation(async () => {
        order.push('delete-account')
        return 'deleted' as const
      })
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      const {proxy, stop} = fakeProxy({order})

      // #when the proxy starts first, then the sandbox is prepared and released
      let ownedDuringStart: boolean | undefined
      const started = await lifecycle.startKeyProxy(async () => {
        ownedDuringStart = isSignalOwned()
        return report(proxy)
      })
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})
      const outcome = await lifecycle.release()

      // #then signals were owned before the spawn, and the proxy stopped after the sandbox was taken back
      expect(ownedDuringStart).toBe(true)
      expect(started).toEqual({success: true, data: proxy})
      expect(order).toEqual(['sandbox-stop', 'take-back', 'delete-account', 'proxy-stop'])
      expect(stop).toHaveBeenCalledTimes(1)
      expect(outcome).toEqual({stop: 'stopped', restore: 'restored', proxy: 'stopped'})
    })

    it('stops the proxy when no sandbox account was ever created', async () => {
      // #given a proxy and a release with no prepare
      const harness = createHarness()
      const lifecycle = create(harness)
      const {proxy, stop} = fakeProxy()
      await lifecycle.startKeyProxy(async () => report(proxy))

      // #when released
      const outcome = await lifecycle.release()

      // #then the proxy is stopped and the sandbox steps never ran
      expect(stop).toHaveBeenCalledTimes(1)
      expect(harness.mocks.stop).not.toHaveBeenCalled()
      expect(outcome).toEqual({stop: 'never-started', restore: 'not-needed', proxy: 'stopped'})
    })

    it('stops the proxy once however many times release is called', async () => {
      const harness = createHarness()
      const lifecycle = create(harness)
      const {proxy, stop} = fakeProxy()
      await lifecycle.startKeyProxy(async () => report(proxy))

      const [first, second] = await Promise.all([lifecycle.release(), lifecycle.release()])
      await lifecycle.release()

      expect(first).toEqual(second)
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('logs a confirmed proxy stop with exitConfirmed true, and nothing when the exit is unconfirmed', async () => {
      // #given one lifecycle whose proxy stops cleanly and one whose proxy exit cannot be confirmed
      const stoppedLogger = createMockLogger()
      const stopped = create(createHarness(), {logger: stoppedLogger})
      await stopped.startKeyProxy(async () => report(fakeProxy().proxy))
      const unconfirmedLogger = createMockLogger()
      const unconfirmed = create(createHarness(), {logger: unconfirmedLogger})
      await unconfirmed.startKeyProxy(async () => report(fakeProxy({outcome: 'unconfirmed'}).proxy))

      // #when both are released
      await stopped.release()
      await unconfirmed.release()

      // #then only the confirmed stop logs the line
      expect(stoppedLogger.info).toHaveBeenCalledWith('Key proxy stopped', {exitConfirmed: true})
      expect(unconfirmedLogger.info).not.toHaveBeenCalledWith('Key proxy stopped', expect.anything())
      expect(unconfirmedLogger.error).toHaveBeenCalledWith(
        'The key proxy exit could not be confirmed; the run can no longer be trusted',
      )
    })

    it('records the run unsafe when the proxy exit cannot be confirmed', async () => {
      // #given a proxy that cannot be confirmed stopped
      const harness = createHarness()
      const states: string[] = []
      const lifecycle = create(harness, {recordState: state => states.push(state)})
      const {proxy} = fakeProxy({outcome: 'unconfirmed'})
      await lifecycle.startKeyProxy(async () => report(proxy))
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #when released
      const outcome = await lifecycle.release()

      // #then nothing is called restored, even though the sandbox itself was
      expect(outcome.restore).toBe('unsafe')
      expect(outcome.proxy).toBe('unconfirmed')
      expect(outcome.reason).toMatch(/key proxy/)
      expect(states.at(-1)).toBe('unsafe')
    })

    it('records the run unsafe when no sandbox was created and the proxy exit cannot be confirmed', async () => {
      const harness = createHarness()
      const lifecycle = create(harness)
      const {proxy} = fakeProxy({outcome: 'unconfirmed'})
      await lifecycle.startKeyProxy(async () => report(proxy))

      const outcome = await lifecycle.release()

      expect(outcome).toMatchObject({stop: 'never-started', restore: 'unsafe', proxy: 'unconfirmed'})
    })

    it('reports a proxy that died on its own as crashed, with the sandbox still restored', async () => {
      const harness = createHarness()
      const lifecycle = create(harness)
      const {proxy} = fakeProxy({outcome: 'already-exited', crashed: true})
      await lifecycle.startKeyProxy(async () => report(proxy))
      await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      const outcome = await lifecycle.release()

      expect(outcome).toEqual({stop: 'stopped', restore: 'restored', proxy: 'crashed'})
    })

    it('treats a start that could not confirm its child is gone as unsafe', async () => {
      // #given a start that failed and left an unconfirmed child
      const harness = createHarness()
      const lifecycle = create(harness)
      const started = await lifecycle.startKeyProxy(async () => report(null, true))

      // #when released
      const outcome = await lifecycle.release()

      // #then the start result is "no proxy" and the release is unsafe
      expect(started).toEqual({success: true, data: null})
      expect(outcome).toMatchObject({restore: 'unsafe', proxy: 'unconfirmed'})
    })

    it('treats a start that throws as unsafe and still rejects to its caller', async () => {
      const harness = createHarness()
      const lifecycle = create(harness)

      await expect(
        lifecycle.startKeyProxy(async () => {
          throw new Error('spawn blew up')
        }),
      ).rejects.toThrow('spawn blew up')

      expect(await lifecycle.release()).toMatchObject({restore: 'unsafe', proxy: 'unconfirmed'})
    })

    it('refuses a second proxy, and any proxy once the teardown has begun', async () => {
      const harness = createHarness()
      const lifecycle = create(harness)
      const {proxy} = fakeProxy()
      await lifecycle.startKeyProxy(async () => report(proxy))

      const second = await lifecycle.startKeyProxy(async () => report(proxy))
      await lifecycle.release()
      const afterRelease = await lifecycle.startKeyProxy(async () => report(proxy))

      expect(second.success).toBe(false)
      expect(afterRelease.success).toBe(false)
    })

    it('never starts a proxy after SIGTERM arrived before the spawn', async () => {
      // #given a signal before the proxy is requested
      const harness = createHarness()
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      const {proxy, stop} = fakeProxy()
      await lifecycle.startKeyProxy(async () => report(proxy))
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })

      // #when another start is requested
      const starter = vi.fn(async () => report(proxy))
      const refused = await lifecycle.startKeyProxy(starter)

      // #then it is refused and the earlier proxy was stopped
      expect(refused.success).toBe(false)
      expect(starter).not.toHaveBeenCalled()
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('waits for a start that SIGTERM interrupts during readiness, then stops what it produced', async () => {
      // #given a proxy start that is still waiting for its ready line
      const harness = createHarness()
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      const ready = deferred<void>()
      const {proxy, stop} = fakeProxy()
      let startSignal: AbortSignal | undefined
      const starting = lifecycle.startKeyProxy(async context => {
        startSignal = context.signal
        await ready.promise
        return report(proxy)
      })

      // #when SIGTERM arrives mid-start
      host.emitter.emit('SIGTERM')
      await Promise.resolve()

      // #then the start was told to abort, and nothing is stopped or re-raised until it settles
      expect(startSignal?.aborted).toBe(true)
      expect(stop).not.toHaveBeenCalled()
      expect(host.killed).toEqual([])

      // #when the start produces its proxy anyway
      ready.resolve()
      await starting

      // #then it is stopped before the signal is re-raised
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      expect(stop).toHaveBeenCalledTimes(1)
    })

    it('stops a ready proxy when SIGTERM lands before prepare, and refuses the prepare', async () => {
      // #given a running proxy and no prepare yet
      const harness = createHarness()
      const host = fakeHost()
      const lifecycle = create(harness, {signals: host})
      const {proxy, stop} = fakeProxy()
      await lifecycle.startKeyProxy(async () => report(proxy))

      // #when the signal arrives, then prepare is attempted
      host.emitter.emit('SIGTERM')
      await vi.waitFor(() => {
        expect(host.killed).toEqual(['4242:SIGTERM'])
      })
      const prepared = await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

      // #then the proxy is stopped, and no account was created
      expect(stop).toHaveBeenCalledTimes(1)
      expect(prepared.success).toBe(false)
      expect(harness.mocks.createAccount).not.toHaveBeenCalled()
    })

    it('fails closed when a start does not settle within the launch budget after it is aborted', async () => {
      // #given a start that ignores its abort and never settles
      const harness = createHarness()
      const lifecycle = create(harness, {launchSettleBudgetMs: 30})
      lifecycle.startKeyProxy(async () => new Promise<never>(() => undefined)).catch(() => undefined)

      // #when released
      const outcome = await lifecycle.release()

      // #then the run is unsafe
      expect(outcome).toMatchObject({restore: 'unsafe', proxy: 'unconfirmed'})
    })
  })

  describe('a key proxy that is ready only after the release gave up waiting for its start', () => {
    it('still stops the proxy when it turns up late, and the run stays unsafe', async () => {
      // #given a start that ignores its abort and becomes ready after the settle budget
      const harness = createHarness()
      const lifecycle = create(harness, {launchSettleBudgetMs: 30})
      const {ready, stop, proxy} = lateStart()
      const starting = lifecycle.startKeyProxy(async () => {
        await ready.promise
        return {proxy, unconfirmed: false}
      })

      // #when the release gives up waiting and finishes
      const outcome = await lifecycle.release()
      expect(outcome).toMatchObject({restore: 'unsafe', proxy: 'unconfirmed'})
      expect(stop).not.toHaveBeenCalled()

      // #and the start then produces its proxy
      ready.resolve()
      const started = await starting

      // #then the caller is handed no proxy (not a stopped one), that proxy is stopped once, and the outcome is unchanged
      expect(started).toEqual({success: true, data: null})
      await vi.waitFor(() => {
        expect(stop).toHaveBeenCalledTimes(1)
      })
      expect(await lifecycle.release()).toBe(outcome)
    })

    it('does not stop a proxy twice when the release did wait for it', async () => {
      // #given a start that settles within the budget
      const harness = createHarness()
      const lifecycle = create(harness, {launchSettleBudgetMs: 2000})
      const {ready, stop, proxy} = lateStart()
      const starting = lifecycle.startKeyProxy(async () => {
        await ready.promise
        return {proxy, unconfirmed: false}
      })

      // #when it becomes ready while the release is waiting
      const releasing = lifecycle.release()
      ready.resolve()
      await starting
      const outcome = await releasing

      // #then it is stopped once, by the release, and the run is not unsafe
      expect(stop).toHaveBeenCalledTimes(1)
      expect(outcome).toMatchObject({proxy: 'stopped'})
      expect(outcome.restore).not.toBe('unsafe')
    })

    it('logs and swallows a stop that throws for a late proxy', async () => {
      const harness = createHarness()
      const lifecycle = create(harness, {launchSettleBudgetMs: 30})
      const ready = deferred<void>()
      const stop = vi.fn(async () => Promise.reject(new Error('stop failed')))
      const starting = lifecycle.startKeyProxy(async () => {
        await ready.promise
        return {proxy: {died: new AbortController().signal, stop}, unconfirmed: false}
      })

      await lifecycle.release()
      ready.resolve()

      // #then the caller is handed no proxy, whatever the stop did
      await expect(starting).resolves.toEqual({success: true, data: null})

      await vi.waitFor(() => {
        expect(stop).toHaveBeenCalledTimes(1)
      })
    })
  })

  it('reports an exception during release as unsafe instead of throwing', async () => {
    // #given a stop that throws
    const harness = createHarness()
    harness.mocks.stop.mockRejectedValue(new Error('sudo vanished'))
    const lifecycle = create(harness)
    await lifecycle.prepare({keyFilePaths: [], ghConfigDir: null, repoSkills: null})

    // #when released
    const outcome = await lifecycle.release()

    // #then
    expect(outcome.restore).toBe('unsafe')
    expect(outcome.reason).toContain('sudo vanished')
  })
})

describe('createPrivilegedRun', () => {
  it('runs absolute argv through sudo -n from a neutral directory', async () => {
    // #given an exec adapter
    const getExecOutput = vi.fn(async () => ({exitCode: 3, stdout: 'out', stderr: ''}))
    const run = createPrivilegedRun({exec: vi.fn(), getExecOutput}, '/usr/bin/sudo')

    // #when
    const result = await run(['/usr/bin/pkill', '-KILL', '-u', '998'])

    // #then the command carries no shell and cwd is '/'
    expect(getExecOutput).toHaveBeenCalledWith(
      '/usr/bin/sudo',
      ['-n', '--', '/usr/bin/pkill', '-KILL', '-u', '998'],
      expect.objectContaining({cwd: '/', ignoreReturnCode: true}),
    )
    expect(result).toEqual({exitCode: 3, stdout: 'out', stderr: ''})
  })

  it('bounds every command, defaulting the timeout, and reports a killed command as a null exit', async () => {
    // #given an adapter whose timeout path fires
    const execWithTimeout = vi.fn(
      async (_command: string, _args: string[] | undefined, _timeout: number, _options?: ExecOptions) =>
        'timed-out' as const,
    )
    const getExecOutput = vi.fn()
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput}, '/usr/bin/sudo')

    // #when run with no timeout and with an explicit one
    const defaulted = await run(['/usr/bin/find', '/x'])
    await run(['/usr/bin/find', '/x'], {timeoutMs: 1234})

    // #then both went through the killing path, with the default and the caller's bound, and report no exit code
    expect(defaulted).toEqual({exitCode: null, stdout: '', stderr: '', timedOutAfterMs: DEFAULT_PRIVILEGED_TIMEOUT_MS})
    expect(getExecOutput).not.toHaveBeenCalled()
    expect(execWithTimeout.mock.calls.map(call => call[2])).toEqual([DEFAULT_PRIVILEGED_TIMEOUT_MS, 1234])
    expect(execWithTimeout).toHaveBeenCalledWith(
      '/usr/bin/sudo',
      ['-n', '--', '/usr/bin/find', '/x'],
      expect.any(Number),
      expect.objectContaining({cwd: '/'}),
    )
  })

  it('reports how long a killed command was given and the tail of its stderr', async () => {
    // #given a command that printed to stderr and then hung past its budget
    const execWithTimeout = vi.fn(
      async (_command: string, _args: string[] | undefined, _timeout: number, options?: ExecOptions) => {
        options?.listeners?.stderr?.(Buffer.from('first line\n'))
        options?.listeners?.stderr?.(Buffer.from('useradd: stuck on /etc/passwd'))
        return 'timed-out' as const
      },
    )
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput: vi.fn()}, '/usr/bin/sudo')

    // #when
    const result = await run(['/usr/sbin/useradd', 'x'], {timeoutMs: 4321})

    // #then
    expect(result).toEqual({
      exitCode: null,
      stdout: '',
      stderr: 'first line\nuseradd: stuck on /etc/passwd',
      timedOutAfterMs: 4321,
    })
  })

  it('asks the adapter for a process snapshot on timeout and returns it', async () => {
    // #given an adapter that reports a snapshot and then a timeout
    const execWithTimeout = vi.fn(
      async (_command: string, _args: string[] | undefined, _timeout: number, options?: ExecOptions) => {
        options?.onTimeout?.('PID PPID PGID STAT ELAPSED COMMAND\n9 8 9 S 01:00 /usr/sbin/useradd x')
        return 'timed-out' as const
      },
    )
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput: vi.fn()}, '/usr/bin/sudo')

    // #when
    const result = await run(['/usr/sbin/useradd', 'x'], {timeoutMs: 60_000})

    // #then
    expect(result.processes).toContain('9 8 9 S 01:00 /usr/sbin/useradd x')
  })

  it('keeps only the last 2048 bytes of stderr', async () => {
    // #given a command with far more stderr than that
    const execWithTimeout = vi.fn(
      async (_command: string, _args: string[] | undefined, _timeout: number, options?: ExecOptions) => {
        options?.listeners?.stderr?.(Buffer.from('a'.repeat(5000)))
        options?.listeners?.stderr?.(Buffer.from('END'))
        return 1
      },
    )
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput: vi.fn()}, '/usr/bin/sudo')

    // #when
    const result = await run(['/usr/bin/find', '/x'])

    // #then
    expect(result.stderr?.length).toBe(2048)
    expect(result.stderr?.endsWith('END')).toBe(true)
  })

  it('logs a command that took long, with its tool name and duration, but not its arguments', async () => {
    // #given a clock that advances 7 s during the command
    let now = 1000
    const execWithTimeout = vi.fn(async () => {
      now += 7000
      return 0
    })
    const logger = createMockLogger()
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput: vi.fn()}, '/usr/bin/sudo', {
      logger,
      now: () => now,
    })

    // #when
    await run(['/usr/sbin/useradd', '--comment', 'a secret-looking arg', 'fro-bot-sandbox'])

    // #then
    expect(logger.warning).toHaveBeenCalledWith('A privileged command was slow', {tool: 'useradd', elapsedMs: 7000})
  })

  it('returns the exit code and the collected stdout when the command finishes in time', async () => {
    // #given a command that prints and exits 1
    const execWithTimeout = vi.fn(
      async (_command: string, _args: string[] | undefined, _timeout: number, options?: ExecOptions) => {
        options?.listeners?.stdout?.(Buffer.from('hel'))
        options?.listeners?.stdout?.(Buffer.from('lo'))
        return 1
      },
    )
    const run = createPrivilegedRun({exec: vi.fn(), execWithTimeout, getExecOutput: vi.fn()}, '/usr/bin/sudo')

    // #when
    const result = await run(['/usr/bin/pgrep', '-u', '998'])

    // #then
    expect(result).toEqual({exitCode: 1, stdout: 'hello', stderr: ''})
  })
})
