/**
 * One OpenCode server per run, end to end: the gateway's real `launchWork` pipeline and workspace client against the
 * real workspace control API, run holder and V2 proxy, with the real binary. Skipped unless `FRO_BOT_OPENCODE_V2_BIN`
 * names the executable:
 *
 *   FRO_BOT_OPENCODE_V2_BIN=/path/to/opencode bunx vitest run scripts/gateway-workspace-server.e2e.test.ts
 *
 * It lives here and not in a package because it needs both the gateway and the workspace service, which are separate
 * containers: neither package may import the other, and the gateway image could not type-check such an import.
 *
 * Coordination is the real code over an in-memory store. Only checkout preparation, the model provider and the Discord
 * sinks are stand-ins; a sandbox replaces the agent identity and home, and no plugin is installed.
 */

import type {AddressInfo} from 'node:net'
import type {CoordinationConfig, RunState} from '@fro-bot/runtime'
import type {Client, Message} from 'discord.js'
import type {SupervisedStatusRef} from '../apps/workspace-agent/src/opencode-server-v2.js'
import type {BindingsStore} from '../packages/gateway/src/bindings/store.js'
import type {RepoBinding} from '../packages/gateway/src/bindings/types.js'
import type {GatewayLogger} from '../packages/gateway/src/discord/client.js'
import type {SinkThread} from '../packages/gateway/src/discord/streaming.js'
import type {LaunchWorkRequest} from '../packages/gateway/src/execute/launch-types.js'
import type {RunMentionDeps, RunTask} from '../packages/gateway/src/execute/run.js'
import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import http from 'node:http'
import {createRequire} from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {createRun, err, getLockKey, ok, startOpenCodeV2Server, verifyPermissionRules} from '@fro-bot/runtime'
import {serve} from '@hono/node-server'
import {ChannelType} from 'discord.js'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'

import {createDatabaseStore} from '../apps/workspace-agent/src/database-store.js'
import {prepareKeyFiles} from '../apps/workspace-agent/src/opencode-credentials-v2.js'
import {createOpencodeProxyV2} from '../apps/workspace-agent/src/opencode-proxy-v2.js'
import {createOpencodeRunsV2, prepareRunDatabase} from '../apps/workspace-agent/src/opencode-server-v2.js'
import {createApp} from '../apps/workspace-agent/src/server.js'
import {createApprovalRegistry} from '../packages/gateway/src/approvals/registry.js'
import {makeFakeDiscord} from '../packages/gateway/src/discord/test-helpers.js'
import {createWebThreads} from '../packages/gateway/src/discord/web-threads.js'
import {abortRegistry} from '../packages/gateway/src/execute/abort-registry.js'
import {createConcurrencyRegistry} from '../packages/gateway/src/execute/concurrency.js'
import {attachOpencodeV2} from '../packages/gateway/src/execute/opencode-attach-v2.js'
import {createChannelQueue} from '../packages/gateway/src/execute/queue.js'
import {recoverStaleRuns} from '../packages/gateway/src/execute/recovery.js'
import {createRepoQuiescenceChecker} from '../packages/gateway/src/execute/repo-quiescence.js'
import {launchWork, runMention} from '../packages/gateway/src/execute/run.js'
import {toRuntimeLogger} from '../packages/gateway/src/execute/runtime-logger.js'
import {createSessionStore} from '../packages/gateway/src/execute/session-store.js'
import {isRunOwnedByThisProcess} from '../packages/gateway/src/execute/stranded-run-sweep.js'
import {createScheduler} from '../packages/gateway/src/schedule/scheduler.js'
import {createScheduleStore} from '../packages/gateway/src/schedule/store.js'
import {createWorkspaceClient} from '../packages/gateway/src/workspace-api/client.js'

// The gateway places every checkout under /workspace/repos, which a test cannot create: point it at a temporary root.
const e2eCheckouts = vi.hoisted((): {root: string | undefined} => ({root: undefined}))
vi.mock('../packages/gateway/src/workspace-api/client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/gateway/src/workspace-api/client.js')>()
  return {
    ...actual,
    canonicalWorkspaceTarget: (owner: string, repo: string) => {
      const target = actual.canonicalWorkspaceTarget(owner, repo)
      const {root} = e2eCheckouts
      return target === null || root === undefined
        ? target
        : {...target, directory: `${root}/${target.owner}/${target.repo}`}
    },
  }
})

const BINARY = process.env.FRO_BOT_OPENCODE_V2_BIN
const hasBinary = BINARY !== undefined && BINARY !== '' && existsSync(BINARY)

const GATEWAY_BEARER = 'e2e-gateway-bearer'
/** A prompt containing this is not answered until the test says so, which leaves the turn in flight. */
// Not a literal specifier: the script has no types of its own.
const MERGE_CONFIG = new URL('../deploy/scripts/merge-config.mjs', import.meta.url).href
const HOLD_TEXT = 'HOLD-THE-TURN'
/** A prompt containing this starts the provider's background shell job, then is held like `HOLD_TEXT`. */
const SHELL_TEXT = 'RUN-A-BACKGROUND-JOB'
const ANSWER = 'the service answered'
/** A 1×1 PNG. */
const DOT_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
/** A request holding this is refused as longer than the model's context. */
const OVERFLOW_TEXT = 'TOO-LONG-FOR-THE-MODEL'

const cleanups: (() => Promise<void> | void)[] = []

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})

const silentLogger: GatewayLogger = {debug: () => {}, info: () => {}, warn: () => {}, error: () => {}}
/** The workspace service's logger takes the message first. */
const workspaceLogger = {info: () => {}, warn: () => {}, error: () => {}}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(100)
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** An OpenAI-compatible provider: one plain answer per request, given for a held prompt only by `answerHeld`. */
async function startProvider() {
  let requests = 0
  const turns: {model: string; messages: string}[] = []
  let held: (() => void)[] = []
  let shellCommand = ''
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id: 'c',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture-model',
      choices: [{index: 0, delta, finish_reason: finish}],
      ...(finish === null ? {} : {usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}}),
    })}\n\n`
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (data: Buffer) => chunks.push(data))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({object: 'list', data: [{id: 'fixture-model', object: 'model'}]}))
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string
        tools?: unknown[]
        messages?: {role: string}[]
      }
      const asked = JSON.stringify((body.messages ?? []).filter(message => message.role === 'user'))
      // A request without tools is a title generation: it is answered and not counted.
      if ((body.tools?.length ?? 0) > 0) {
        requests += 1
        turns.push({model: body.model ?? '', messages: JSON.stringify(body.messages ?? [])})
      }
      if (asked.includes(OVERFLOW_TEXT)) {
        const message =
          "This model's maximum context length is 100000 tokens. Please reduce the length of the messages."
        res.writeHead(400, {'content-type': 'application/json'})
        res.end(JSON.stringify({error: {message, type: 'invalid_request_error', code: 'context_length_exceeded'}}))
        return
      }
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'})
      res.write(chunk({role: 'assistant', content: ''}))
      const answer = (): void => {
        res.write(chunk({content: ANSWER}))
        res.write(chunk({}, 'stop'))
        res.end('data: [DONE]\n\n')
      }
      const shellRan = (body.messages ?? []).some(message => message.role === 'tool')
      if ((body.tools?.length ?? 0) > 0 && asked.includes(SHELL_TEXT) && !shellRan) {
        const args = JSON.stringify({command: shellCommand, background: true})
        res.write(
          chunk({
            tool_calls: [{index: 0, id: 'call_shell', type: 'function', function: {name: 'shell', arguments: args}}],
          }),
        )
        res.write(chunk({}, 'tool_calls'))
        res.end('data: [DONE]\n\n')
        return
      }
      if ((body.tools?.length ?? 0) > 0 && (asked.includes(HOLD_TEXT) || asked.includes(SHELL_TEXT))) held.push(answer)
      else answer()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const {port} = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    /** The model and messages of the latest turn request. */
    lastTurn: () => turns.at(-1) ?? {model: '', messages: ''},
    /** The command `SHELL_TEXT` runs as a background job. */
    backgroundShell: (command: string) => {
      shellCommand = command
    },
    /** Answer every held request still open. */
    answerHeld: () => {
      const answers = held
      held = []
      for (const answer of answers) answer()
    },
  }
}

function createCheckout(directory: string): void {
  mkdirSync(directory, {recursive: true})
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
  }
  writeFileSync(path.join(directory, 'a.txt'), 'hello\n')
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['commit', '-qm', 'init'],
  ]) {
    execFileSync('git', args, {cwd: directory, env})
  }
}

function sandboxEnv(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, 'home')
  const dir = (name: string): string => {
    const created = path.join(home, name)
    mkdirSync(created, {recursive: true})
    return created
  }
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: dir('config'),
    XDG_DATA_HOME: dir('data'),
    XDG_CACHE_HOME: dir('cache'),
    XDG_STATE_HOME: dir('state'),
    TMPDIR: dir('tmp'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  }
}

async function startWorkspaceService() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gateway-workspace-e2e-')))
  cleanups.push(() => rmSync(root, {recursive: true, force: true}))
  const reposRoot = path.join(root, 'repos')
  for (const name of ['widget', 'gadget']) createCheckout(path.join(reposRoot, 'acme', name))
  e2eCheckouts.root = reposRoot

  const env = sandboxEnv(root)
  const provider = await startProvider()
  const statusRef: SupervisedStatusRef = {status: 'starting'}
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  const pids: number[] = []
  // What `WORKSPACE_OPENCODE_MODEL` would name. The entrypoint's merge also names it on the default agent.
  let model = 'fake/fixture-model'
  const {mergeConfig} = (await import(MERGE_CONFIG)) as {
    mergeConfig: (base: object, overlay: string, model: string) => {config: {agents?: unknown}}
  }

  const runs = createOpencodeRunsV2({
    rootDir: reposRoot,
    logger: workspaceLogger,
    statusRef,
    binaryPath: BINARY,
    parentEnv: {},
    readyTimeoutMs: 60_000,
    deps: {
      resolveBundledSkillsDirs: async () => [],
      readAuthBlob: () => null,
      readSpawnConfig: () => ({model: 'fake/fixture-model', authenticatedProviders: ['fake']}),
      clearLeftovers: async () => {},
      prepareDatabase: async () => prepareRunDatabase({baseDir: path.join(root, 'db'), uid, gid}),
      databases: createDatabaseStore({logger: workspaceLogger, baseDir: path.join(root, 'transfer'), uid, gid}),
      prepareKeyFiles: async entries =>
        prepareKeyFiles({entries, logger: workspaceLogger, baseDir: path.join(root, 'keys'), uid, gid}),
      // With no plugin to wait for, the gate can read the rules before the server has applied the config.
      verifyRules: async (...args) => {
        let result = await verifyPermissionRules(...args)
        for (let attempt = 0; attempt < 40 && !result.success; attempt++) {
          await sleep(250)
          result = await verifyPermissionRules(...args)
        }
        return result
      },
      startServer: async (options, log) => {
        const sandboxed = {
          ...options,
          env: {...options.env, ...env, OPENCODE_DB: options.env?.OPENCODE_DB},
          expectedPluginIds: [],
          config: {
            ...(options.config as Record<string, unknown>),
            plugins: [],
            share: 'disabled',
            provider: {
              fake: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Fake',
                options: {baseURL: provider.baseURL, apiKey: 'fake-e2e-key-not-a-credential'},
                models: Object.fromEntries(
                  ['fixture-model', 'second-model'].map(id => [
                    id,
                    {
                      name: id,
                      tool_call: true,
                      modalities: {input: ['text', 'image', 'pdf'], output: ['text']},
                      limit: {context: 100_000, output: 8000},
                    },
                  ]),
                ),
              },
            },
            model,
            agents: mergeConfig({}, '', model).config.agents,
          },
        }
        delete (sandboxed as {uid?: number}).uid
        delete (sandboxed as {gid?: number}).gid
        const started = await startOpenCodeV2Server(sandboxed, log)
        if (started.success) pids.push(started.data.pid)
        return started
      },
    },
  })

  const proxy = createOpencodeProxyV2({
    token: GATEWAY_BEARER,
    logger: workspaceLogger,
    resolveRun: runId => runs.target(runId),
  })
  await proxy.listen(0, '127.0.0.1')
  const app = createApp({
    auth: {kind: 'bearer', token: GATEWAY_BEARER},
    logger: workspaceLogger,
    opencodeRuns: runs,
    opencodeStatus: statusRef,
    proxyListening: {listening: true},
    opencodeVersion: '2.6.6',
  })
  let controlPort = 0
  const control = await new Promise<ReturnType<typeof serve>>(resolve => {
    const server = serve({fetch: app.fetch, port: 0, hostname: '127.0.0.1'}, info => {
      controlPort = info.port
      resolve(server)
    })
  })
  cleanups.push(async () => {
    await runs.close()
    proxy.server.closeAllConnections()
    await proxy.close()
    control.close()
  })
  await runs.open()

  const client = createWorkspaceClient({baseUrl: `http://127.0.0.1:${controlPort}`, token: GATEWAY_BEARER})
  const proxyUrl = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`
  return {
    useModel: (next: string) => {
      model = next
    },
    client,
    proxyUrl,
    pids,
    provider,
    runs,
  }
}

type Service = Awaited<ReturnType<typeof startWorkspaceService>>

/** The coordination object store, in memory, with the conditional writes the real one has. */
function createStore() {
  const objects = new Map<string, {data: string; etag: string}>()
  let version = 0
  const write = (key: string, data: string): string => {
    version += 1
    const etag = `etag-${version}`
    objects.set(key, {data, etag})
    return etag
  }
  const config: CoordinationConfig = {
    storeAdapter: {
      // Only the channel's database goes through these two, with the condition the real adapter passes on.
      upload: async (key: string, localPath: string, condition?: {ifNoneMatch?: string; ifMatch?: string}) => {
        const found = objects.get(key)
        const refused =
          (condition?.ifNoneMatch === '*' && found !== undefined) ||
          (condition?.ifMatch !== undefined && condition.ifMatch !== found?.etag)
        if (refused) return err(Object.assign(new Error('precondition failed'), {name: 'PreconditionFailed'}))
        write(key, (await readFile(localPath)).toString('base64'))
        return ok(undefined)
      },
      download: async (key: string, localPath: string) => {
        const found = objects.get(key)
        if (found === undefined) return err(new Error('NoSuchKey'))
        writeFileSync(localPath, Buffer.from(found.data, 'base64'))
        return ok({etag: found.etag})
      },
      list: async (prefix: string) => ok([...objects.keys()].filter(key => key.startsWith(prefix))),
      getObject: async (key: string) => {
        const found = objects.get(key)
        return found === undefined ? err(new Error('NoSuchKey')) : ok({...found})
      },
      conditionalPut: async (key: string, data: string, options: {ifNoneMatch?: string; ifMatch?: string}) => {
        const found = objects.get(key)
        if (options.ifNoneMatch === '*' && found !== undefined) return err(new Error('precondition failed'))
        if (options.ifMatch !== undefined && options.ifMatch !== found?.etag) {
          return err(new Error('precondition failed'))
        }
        return ok({etag: write(key, data)})
      },
      conditionalDelete: async (key: string, options: {ifMatch: string}) => {
        if (objects.get(key)?.etag !== options.ifMatch) return err(new Error('precondition failed'))
        objects.delete(key)
        return ok(undefined)
      },
    },
    storeConfig: {enabled: true, bucket: 'e2e', region: 'us-east-1', prefix: 'fro-bot-state'},
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }
  const locks = (): string[] => [...objects.keys()].filter(key => key.includes('/locks/'))
  const runRecords = (): RunState[] =>
    [...objects.entries()]
      .filter(([key]) => key.includes('/runs/'))
      .map(([, value]) => JSON.parse(value.data) as RunState)
  return {config, write, locks, runRecords, objects: () => [...objects.keys()]}
}

/** The sessions in the channel's stored database. */
async function storedSessions(store: ReturnType<typeof createStore>): Promise<{id: string; title: string}[]> {
  const key = store.objects().find(name => name.endsWith('/sessions-v2/opencode.db'))
  if (key === undefined) return []
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'e2e-db-')), 'opencode.db')
  const fetched = await store.config.storeAdapter.download(key, file)
  if (!fetched.success) throw fetched.error
  const {DatabaseSync} = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const database = new DatabaseSync(file)
  try {
    return database
      .prepare('SELECT id, title FROM session_v2 WHERE parent_id IS NULL')
      .all()
      .map(row => ({id: String(row.id), title: String(row.title)}))
  } finally {
    database.close()
    rmSync(path.dirname(file), {recursive: true, force: true})
  }
}

function makeGateway(service: Service) {
  const store = createStore()
  const deps: RunMentionDeps = {
    coordinationConfig: store.config,
    identity: 'discord-gateway',
    checkRepoQuiescence: createRepoQuiescenceChecker({
      stopServer: service.client.stopOpencode,
      isRunOwned: isRunOwnedByThisProcess,
      logger: silentLogger,
    }),
    concurrency: createConcurrencyRegistry(3),
    queue: createChannelQueue<RunTask>(),
    attachUrl: service.proxyUrl,
    attachToken: GATEWAY_BEARER,
    runTimeoutMs: 120_000,
    runInactivityTimeoutMs: 60_000,
    botUserId: 'bot-1',
    persona: null,
    logger: silentLogger,
    approvalRegistry: createApprovalRegistry({logger: silentLogger}),
    approvalMode: 'approval-required',
    statusMode: 'typing-only',
    ensureClone: async (owner, repo) => ok(path.join(e2eCheckouts.root as string, owner, repo)),
    update: async () =>
      ok({
        kind: 'ready',
        change: 'unchanged',
        branch: 'main',
        sha: 'a'.repeat(40),
        checkedAt: new Date().toISOString(),
      }),
    previewRecovery: async () => err({kind: 'timeout'}),
    recover: async () => err({kind: 'timeout'}),
    listBackups: async () => err({kind: 'timeout'}),
    recoveryBudgetMs: 600_000,
    readyz: service.client.readyz,
    startOpencode: service.client.startOpencode,
    stopOpencode: service.client.stopOpencode,
    stopOpencodeKeepingDatabase: service.client.stopOpencodeKeepingDatabase,
    sessionStore: createSessionStore({
      coordinationConfig: store.config,
      identity: 'discord-gateway',
      upload: service.client.uploadOpencodeDatabase,
      download: service.client.downloadOpencodeDatabase,
      logger: silentLogger,
    }),
  }
  return {deps, store}
}

async function launch(deps: RunMentionDeps, repo: string, promptText: string) {
  const sends: string[] = []
  let buffer = ''
  const request: LaunchWorkRequest = {
    promptText,
    channelId: `channel-${repo}`,
    guildId: undefined,
    surface: 'discord',
    binding: {owner: 'acme', repo, channelId: `channel-${repo}`, workspacePath: '/unused'} as RepoBinding,
    requester: {kind: 'discord-user', userId: 'user-1'},
    statusSink: {
      setReaction: () => {},
      setBusy: () => {},
      noteActivity: () => {},
      resolveToAnswer: async () => ({transition: 'delegated'}),
      resolveToFailure: async () => ({transition: 'delegated'}),
      dispose: async () => {},
    } as unknown as LaunchWorkRequest['statusSink'],
    replySink: {
      send: async (_target: string, options: {content?: string}) => {
        sends.push(options.content ?? '')
        return {success: true, data: undefined}
      },
      append: (text: string) => {
        buffer += text
      },
      flush: async () => ({kind: 'sent', charCount: buffer.length}),
      buffered: () => buffer,
      hasVisibleOutput: () => false,
      markVisibleOutputSent: () => {},
      markVisibleOutputPending: () => () => {},
    },
  }
  const admission = await launchWork(request, deps)
  if (!admission.accepted) throw new Error(`not admitted: ${admission.reason}`)
  return {runId: admission.runId, done: admission.runPromise ?? Promise.resolve(), sends, answer: () => buffer}
}

/** One user's mentions of the bot: in the bound channel, and in the thread the first of them opens. */
function makeDiscordMentions(repo: string, threadId = `thread-${repo}`) {
  const channelId = `channel-${repo}`
  const sends: string[] = []
  const send = async (options: {content?: string}) => {
    sends.push(options.content ?? '')
    return {edit: async () => {}, delete: async () => {}}
  }
  /** What people wrote in the thread, oldest first, and who opened it. */
  const history: {id: string; text: string; from: string}[] = []
  let nextId = 1_000
  const asHistory = (entry: {id: string; text: string; from: string}) => ({
    id: entry.id,
    system: false,
    author: {id: entry.from, bot: false, displayName: entry.from},
    member: null,
    cleanContent: entry.text,
    attachments: new Map<string, never>(),
    stickers: new Map<string, never>(),
    components: [],
  })
  const thread = {
    id: threadId,
    name: 'the login keeps failing',
    ownerId: 'user-1',
    send,
    sendTyping: async () => {},
    setName: async () => {},
    // The bot may read the thread's history.
    guild: {members: {fetchMe: async () => ({})}},
    permissionsFor: () => ({has: () => true}),
    messages: {fetch: async () => new Map(history.map(entry => [entry.id, asHistory(entry)]))},
    fetchStarterMessage: async () => null,
  }
  const base = {
    author: {id: 'user-1', bot: false},
    attachments: new Map<string, unknown>(),
    guild: null,
    reply: send,
    react: async () => {},
  }
  const message = (content: string, channel: object): Message =>
    ({
      ...base,
      id: String((nextId += 1)),
      content,
      channel,
      startThread: async () => thread,
    }) as unknown as Message
  return {
    threadId: thread.id,
    sends,
    /** Something said in the thread without mentioning the bot. */
    said: (from: string, text: string) => history.push({id: String((nextId += 1)), text, from}),
    binding: {owner: 'acme', repo, channelId, workspacePath: '/unused'} as RepoBinding,
    inChannel: (content: string) => message(content, {id: channelId, isThread: () => false}),
    inThread: (content: string) => message(content, {...thread, parentId: channelId, isThread: () => true}),
  }
}

describe.skipIf(!hasBinary)('one server per run: the gateway against the real workspace service', () => {
  let service: Service

  beforeAll(async () => {
    service = await startWorkspaceService()
  }, 120_000)

  it('starts the next turn of a channel on the database the last one saved', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const sessionIds = async (runId: string): Promise<string[]> => {
      const response = await fetch(`${service.proxyUrl}/api/session`, {
        headers: {
          Authorization: `Bearer ${GATEWAY_BEARER}`,
          'x-fro-bot-run-id': runId,
          'x-opencode-directory': encodeURIComponent(path.join(e2eCheckouts.root as string, 'acme', 'widget')),
        },
      })
      if (!response.ok) throw new Error(`session list: HTTP ${response.status}`)
      return ((await response.json()) as {data: {id: string}[]}).data.map(session => session.id)
    }
    /** One held turn: its server's sessions while it runs. */
    const turn = async (): Promise<{sessions: string[]; sends: string[]}> => {
      const requests = service.provider.requests()
      const run = await launch(deps, 'widget', HOLD_TEXT)
      await until(() => service.provider.requests() > requests, 'the model request')
      const sessions = await sessionIds(run.runId)
      service.provider.answerHeld()
      await run.done
      return {sessions, sends: run.sends}
    }

    // #when
    const first = await turn()
    const second = await turn()

    // #then
    expect(first.sessions).toHaveLength(1)
    expect(second.sessions).toContain(first.sessions[0])
    expect(second.sessions).toHaveLength(2)
    expect([...first.sends, ...second.sends].join('\n')).not.toMatch(/wasn’t saved/)
    expect(store.objects().filter(key => key.endsWith('/sessions-v2/opencode.db'))).toHaveLength(1)
    expect(store.locks()).toEqual([])
  }, 90_000)

  it('continues a channel mention’s session from its thread, on the model configured now', async () => {
    // #given a turn from the channel
    const {deps, store} = makeGateway(service)
    const discord = makeDiscordMentions('widget')
    await runMention(discord.inChannel('remember the codeword PLUM'), discord.binding, deps)
    expect(service.provider.lastTurn().model).toBe('fixture-model')

    // #when the model changes, and the thread is mentioned
    service.useModel('fake/second-model')
    try {
      await runMention(discord.inThread('what was the codeword?'), discord.binding, deps)
    } finally {
      service.useModel('fake/fixture-model')
    }

    // #then the request holds the first exchange
    const turn = service.provider.lastTurn()
    expect(turn.messages).toContain('remember the codeword PLUM')
    expect(turn.messages).toContain(ANSWER)
    expect(turn.messages).toContain('what was the codeword?')
    expect(turn.model).toBe('second-model')
    expect(store.runRecords().map(record => [record.phase, record.thread_id])).toEqual([
      ['COMPLETED', discord.threadId],
      ['COMPLETED', discord.threadId],
    ])
    expect(discord.sends.join('\n')).not.toMatch(/wasn’t saved/)
  }, 90_000)

  it('gives the model an image sent in Discord, and takes the next turn on the saved session', async () => {
    // #given a mention with a picture, and Discord's file host standing in
    const {deps, store} = makeGateway(service)
    const discord = makeDiscordMentions('widget', 'thread-image')
    const url = 'https://cdn.discordapp.com/attachments/1/2/dot.png?ex=ffffffff'
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      input === url ? new Response(Buffer.from(DOT_PNG, 'base64')) : realFetch(input, init),
    )
    const picture = {id: '2', name: 'dot.png', contentType: 'image/png', size: 70, url}
    const mention = Object.assign(discord.inThread('what is in this picture?'), {
      attachments: new Map([[picture.id, picture]]),
    })
    const image = `"type":"image_url","image_url":{"url":"data:image/png;base64,${DOT_PNG}"`

    // #when
    try {
      await runMention(mention, discord.binding, deps)
    } finally {
      vi.unstubAllGlobals()
    }

    // #then the model was given the picture itself
    expect(service.provider.lastTurn().messages).toContain(image)

    // #when the next turn starts on what was saved, with a picture the server cannot read
    const damaged = Buffer.concat([Buffer.from('\u0089PNG\r\n\u001A\n', 'latin1'), Buffer.alloc(100, 7)])
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      input === url ? new Response(damaged) : realFetch(input, init),
    )
    const broken = {...picture, id: '3', name: 'broken.png', size: damaged.length}
    try {
      await runMention(
        Object.assign(discord.inThread('and its colour?'), {attachments: new Map([[broken.id, broken]])}),
        discord.binding,
        deps,
      )
    } finally {
      vi.unstubAllGlobals()
    }

    // #then it still has the picture, and the turn went through
    const turn = service.provider.lastTurn()
    expect(turn.messages).toContain(image)
    expect(turn.messages).toContain('and its colour?')
    // #and the damaged one is listed instead, without failing the turn
    expect(turn.messages).toContain(`- broken.png (image/png, ${damaged.length} bytes): ${url}`)
    expect(store.runRecords().map(record => record.phase)).toEqual(['COMPLETED', 'COMPLETED'])
    expect(discord.sends.join('\n')).not.toMatch(/wasn’t saved/)
    expect(JSON.stringify(store.runRecords())).not.toContain(DOT_PNG)
  }, 90_000)

  it('continues a session started on the web from a mention in its thread', async () => {
    // #given a web launch, which opens the thread
    const {deps, store} = makeGateway(service)
    const discord = makeFakeDiscord('channel-widget')
    const turn = await createWebThreads(discord.client, deps).openTurn({
      binding: makeDiscordMentions('widget').binding,
      threadId: undefined,
      prompt: 'remember the codeword FIG',
      runId: randomUUID(),
      operator: {kind: 'web-operator', githubUserId: 1, login: 'octocat', sessionCorrelationId: 'sess-1'},
    })
    if (turn.kind !== 'ready') throw new Error(turn.kind)
    const admission = await launchWork(turn.request, deps)
    if (!admission.accepted) throw new Error(admission.reason)
    await admission.runPromise
    const threadId = turn.threadId() ?? ''
    expect(discord.threads.get(threadId)?.sent.join('\n')).toContain(ANSWER)

    // #when the thread is mentioned
    const mentions = makeDiscordMentions('widget', threadId)
    await runMention(mentions.inThread('what was the codeword?'), mentions.binding, deps)

    // #then the request holds the web turn
    const asked = service.provider.lastTurn().messages
    expect(asked).toContain('remember the codeword FIG')
    expect(asked).toContain('what was the codeword?')
    expect(store.runRecords().map(record => [record.phase, record.thread_id])).toEqual([
      ['COMPLETED', threadId],
      ['COMPLETED', threadId],
    ])
    expect(mentions.sends.join('\n')).not.toMatch(/wasn’t saved/)
  }, 90_000)

  it('makes a thread people were using into a session named after it, from its earlier messages', async () => {
    // #given people discussed a bug in a thread of the bound channel
    const {deps, store} = makeGateway(service)
    const discord = makeDiscordMentions('widget')
    discord.said('Ana', 'login fails since the deploy')
    discord.said('Bo', 'it is the clock skew again')

    // #when
    await runMention(discord.inThread('fix this'), discord.binding, deps)

    // #then the model read the discussion, and the session has the thread's name
    const turn = service.provider.lastTurn()
    expect(turn.messages).toContain('@Ana: login fails since the deploy')
    expect(turn.messages).toContain('@Bo: it is the clock skew again')
    expect(turn.messages.indexOf('clock skew')).toBeLessThan(turn.messages.indexOf('fix this'))
    expect(await storedSessions(store)).toEqual([
      {id: `ses_discord_${discord.threadId}`, title: 'the login keeps failing'},
    ])

    // #when the next mention finds the session
    discord.said('Ana', 'never shown to the model again')
    await runMention(discord.inThread('and add a test'), discord.binding, deps)

    // #then the history is not read a second time
    expect(service.provider.lastTurn().messages).not.toContain('never shown to the model again')
    expect(await storedSessions(store)).toHaveLength(1)
  }, 90_000)

  it('says a conversation is too long for the model, keeps its session, and a new thread can read it', async () => {
    // #given a thread with a session
    const {deps, store} = makeGateway(service)
    const discord = makeDiscordMentions('widget')
    await runMention(discord.inThread('remember the codeword PLUM'), discord.binding, deps)
    const tooLong = (sends: readonly string[]) => sends.filter(content => content.includes('too long for the model'))

    // #when the provider refuses the conversation as longer than its context, and the thread is mentioned again
    await runMention(discord.inThread(OVERFLOW_TEXT), discord.binding, deps)
    expect(tooLong(discord.sends)).toHaveLength(1)
    await runMention(discord.inThread('what was it?'), discord.binding, deps)

    // #then each turn fails with that message, and the session is still stored
    expect(tooLong(discord.sends)).toHaveLength(2)
    expect(store.runRecords().map(record => record.phase)).toEqual(['COMPLETED', 'FAILED', 'FAILED'])
    const id = `ses_discord_${discord.threadId}`
    expect((await storedSessions(store)).map(session => session.id)).toEqual([id])

    // #when a new thread of the channel takes a turn
    const next = makeDiscordMentions('widget', 'thread-next')
    const requests = service.provider.requests()
    const turn = runMention(next.inThread(HOLD_TEXT), next.binding, deps)
    await until(() => service.provider.requests() > requests, 'the model request')
    const running = store.runRecords().find(record => record.phase === 'EXECUTING')
    const old = await fetch(`${service.proxyUrl}/api/session/${id}`, {
      headers: {Authorization: `Bearer ${GATEWAY_BEARER}`, 'x-fro-bot-run-id': running?.run_id ?? ''},
    })
    service.provider.answerHeld()
    await turn

    // #then its server has the old session
    expect(old.status).toBe(200)
    expect((await storedSessions(store)).map(session => session.id).sort()).toEqual(['ses_discord_thread-next', id])
  }, 120_000)

  it('gives a scheduled run the answer of the run before, and its session after a save and a restore', async () => {
    // #given a schedule, and a Discord channel it opens its threads in
    const {deps, store} = makeGateway(service)
    let opened = 0
    const channel = {
      type: ChannelType.GuildText,
      guildId: 'guild-1',
      guild: {members: {fetch: async () => ({roles: {cache: {has: () => true}}})}},
      send: async () => {},
      threads: {
        create: async () => makeDiscordMentions('widget', `thread-scheduled-${(opened += 1)}`).inThread('').channel,
      },
    }
    const client = {isReady: () => true, channels: {fetch: async () => channel}} as unknown as Client
    const schedules = createScheduleStore({
      adapter: store.config.storeAdapter,
      storeConfig: store.config.storeConfig,
      identity: 'discord-gateway',
      logger: silentLogger,
    })
    let now = Date.parse('2027-01-10T08:00:00Z')
    const binding = {owner: 'acme', repo: 'widget', channelId: 'channel-widget'} as RepoBinding
    const scheduler = createScheduler({
      store: schedules,
      bindingsStore: {getBindingByChannelId: async () => ok(binding)},
      client,
      run: deps,
      triggerRoleId: 'role',
      logger: silentLogger,
      clock: () => now,
    })
    const created = await schedules.create({
      schemaVersion: 1,
      id: 'report',
      channelId: 'channel-widget',
      repository: {owner: 'acme', repo: 'widget'},
      owner: {id: 'user-1', name: 'marcus'},
      task: `report on the open work ${HOLD_TEXT}`,
      when: 'daily 08:00',
      cron: '0 8 * * *',
      timeZone: 'UTC',
      state: {status: 'active'},
      nextRunAt: now,
      claim: null,
      runs: [],
      skippedAt: null,
      lastAnswer: null,
      savedBy: {id: 'user-1', name: 'marcus'},
      savedAt: now,
    })
    expect(created.success).toBe(true)
    /** Ticks, and holds the run it starts at the model while `during` looks. */
    const scheduledRun = async (during: () => Promise<void> = async () => {}): Promise<void> => {
      const requests = service.provider.requests()
      await scheduler.tick()
      await until(() => service.provider.requests() > requests, 'the model request')
      await during()
      service.provider.answerHeld()
      await until(() => deps.concurrency.activeCount() === 0, 'the end of the run')
    }
    await scheduledRun()

    // #when the next day's run starts
    now += 24 * 60 * 60_000
    const first = 'ses_discord_thread-scheduled-1'
    let asked = ''
    let found = 0
    await scheduledRun(async () => {
      asked = service.provider.lastTurn().messages
      const running = store.runRecords().find(record => record.phase === 'EXECUTING')
      const response = await fetch(`${service.proxyUrl}/api/session/${first}`, {
        headers: {Authorization: `Bearer ${GATEWAY_BEARER}`, 'x-fro-bot-run-id': running?.run_id ?? ''},
      })
      found = response.status
    })

    // #then it was told what the first one answered, and its server has the first one's session
    expect(asked).toContain(ANSWER)
    expect(asked).toContain(`completed, session ${first}`)
    expect(found).toBe(200)
    expect((await storedSessions(store)).map(session => session.title)).toEqual([
      `report on the open work ${HOLD_TEXT} · 2027-01-10`,
      `report on the open work ${HOLD_TEXT} · 2027-01-11`,
    ])
    expect(schedules.get('report')?.schedule.lastAnswer?.text).toContain(ANSWER)
  }, 120_000)

  it('takes the next mention in a thread normally after a cancelled turn and after a dead server', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const discord = makeDiscordMentions('gadget')
    /** A turn held at the model, then ended by `stop`. */
    const endedTurn = async (mention: Message, stop: () => void): Promise<void> => {
      const requests = service.provider.requests()
      const done = runMention(mention, discord.binding, deps)
      await until(() => service.provider.requests() > requests, 'the model request')
      stop()
      await done
    }
    await endedTurn(discord.inChannel(`first ${HOLD_TEXT}`), () => service.provider.answerHeld())

    // #when a turn is cancelled, and the next one's server is killed
    await endedTurn(discord.inThread(`second ${HOLD_TEXT}`), () => {
      const running = store.runRecords().find(record => record.phase === 'EXECUTING')
      abortRegistry.abort(running?.run_id ?? '', 'operator cancel')
    })
    await endedTurn(discord.inThread(`third ${HOLD_TEXT}`), () => {
      process.kill(service.pids.at(-1) as number, 'SIGKILL')
    })
    await endedTurn(discord.inThread('fourth'), () => service.provider.answerHeld())

    // #then
    expect(store.runRecords().map(record => record.phase)).toEqual(['COMPLETED', 'CANCELLED', 'FAILED', 'COMPLETED'])
    for (const asked of ['first', 'second', 'fourth']) {
      expect(service.provider.lastTurn().messages).toContain(asked)
    }
    expect(store.locks()).toEqual([])
  }, 90_000)

  it('runs on two repositories at once and leaves no server behind', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const before = service.pids.length
    const requests = service.provider.requests()

    // #when both turns are in flight, neither answered
    const widget = await launch(deps, 'widget', HOLD_TEXT)
    const gadget = await launch(deps, 'gadget', HOLD_TEXT)
    await until(() => service.provider.requests() >= requests + 2, 'both model requests')

    // #then two servers exist at the same moment, each serving its run
    const pids = service.pids.slice(before)
    expect(pids).toHaveLength(2)
    expect(pids.filter(isProcessAlive)).toEqual(pids)
    expect(service.runs.target(widget.runId)).toMatchObject({kind: 'ready'})
    expect(service.runs.target(gadget.runId)).toMatchObject({kind: 'ready'})

    // #when
    service.provider.answerHeld()
    await Promise.all([widget.done, gadget.done])

    // #then both answered; the servers and the locks are gone
    expect(widget.answer()).toContain(ANSWER)
    expect(gadget.answer()).toContain(ANSWER)
    expect(pids.filter(isProcessAlive)).toEqual([])
    expect(service.runs.target(widget.runId)).toEqual({kind: 'unknown'})
    expect(service.runs.target(gadget.runId)).toEqual({kind: 'unknown'})
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['COMPLETED', 'COMPLETED'])
  }, 90_000)

  it('fails the run with a message when its server dies mid-turn, and the next run works', async () => {
    // #given a turn in flight, with the event stream open
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > requests, 'the model request')

    // #when
    process.kill(service.pids.at(-1) as number, 'SIGKILL')
    await run.done

    // #then
    expect(run.sends).toContainEqual(expect.stringContaining('OpenCode stopped unexpectedly'))
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    const next = await launch(deps, 'widget', 'say hello')
    await next.done
    expect(next.answer()).toContain(ANSWER)
  }, 90_000)

  // Nothing stops a shell for a server that was killed: its own teardown has to, before the lock lets another run in.
  it('leaves no shell behind when only its server is killed: the job writes nothing once the lock is free', async () => {
    // #given a turn in flight with a background job that writes a marker after a delay
    const {deps, store} = makeGateway(service)
    const checkout = path.join(e2eCheckouts.root as string, 'acme', 'widget')
    const started = path.join(checkout, 'shell-started')
    const marker = path.join(checkout, 'shell-marker')
    const delayMs = 8_000
    service.provider.backgroundShell(`touch ${started} && sleep ${delayMs / 1000} && touch ${marker}`)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', SHELL_TEXT)
    // The model is asked again once the shell tool has returned, with the job still running.
    await until(() => service.provider.requests() >= requests + 2 && existsSync(started), 'the background job')

    // #when only the server is killed, not its process group
    process.kill(service.pids.at(-1) as number, 'SIGKILL')
    await run.done
    expect(store.locks()).toEqual([])
    expect(existsSync(marker)).toBe(false)
    await sleep(delayMs + 2_000)

    // #then
    expect(existsSync(marker)).toBe(false)
  }, 90_000)

  it('stops the server of a run cancelled mid-turn', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > requests, 'the model request')
    const pid = service.pids.at(-1) as number

    // #when
    abortRegistry.abort(run.runId, 'operator cancel')
    await run.done

    // #then
    expect(isProcessAlive(pid)).toBe(false)
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['CANCELLED'])
  }, 90_000)

  it('stops the server of a run cancelled while it is starting', async () => {
    // #given — cancelled shortly after the start is sent, before the server is ready
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const before = service.pids.length
    let runId = ''
    const cancelling: RunMentionDeps = {
      ...deps,
      startOpencode: async request => {
        const pending = deps.startOpencode(request)
        setTimeout(() => abortRegistry.abort(runId, 'operator cancel'), 100)
        return pending
      },
    }

    // #when
    const run = await launch(cancelling, 'widget', 'say hello')
    runId = run.runId
    await run.done

    // #then — no turn ran
    expect(service.provider.requests()).toBe(requests)
    expect(service.pids.slice(before).filter(isProcessAlive)).toEqual([])
    expect(service.runs.target(run.runId)).toEqual({kind: 'unknown'})
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['CANCELLED'])
  }, 90_000)

  it('stopping an old run again leaves a newer run of the same repository alone', async () => {
    // #given an old run that was started and stopped, and a newer one now running
    const {client} = service
    expect((await client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-old'})).success).toBe(true)
    expect(await client.stopOpencode('run-old')).toEqual(ok('stopped'))
    expect((await client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-new'})).success).toBe(true)
    const newPid = service.pids.at(-1) as number

    // #when
    const again = await client.stopOpencode('run-old')

    // #then
    expect(again).toEqual(ok('none'))
    expect(isProcessAlive(newPid)).toBe(true)
    expect(await client.stopOpencode('run-new')).toEqual(ok('stopped'))
    expect(isProcessAlive(newPid)).toBe(false)
  }, 90_000)

  it('after a gateway restart stops the dead run’s server, tells its thread once, and takes the next run', async () => {
    // #given what a gateway that died mid-turn leaves behind: a server with a turn in flight, a stale record and an
    // expired lock
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const directory = path.join(e2eCheckouts.root as string, 'acme', 'widget')
    expect((await service.client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-dead'})).success).toBe(true)
    const pid = service.pids.at(-1) as number
    const dead = attachOpencodeV2(service.proxyUrl, GATEWAY_BEARER, 'run-dead')
    const session = await dead.createSession({directory})
    if (!session.success) throw new Error('no session')
    await dead.prompt({sessionId: session.data.id, text: HOLD_TEXT, directory})
    await until(() => service.provider.requests() > requests, 'the model request')
    const longAgo = '2020-01-01T00:00:00.000Z'
    await createRun(
      store.config,
      'discord-gateway',
      'acme/widget',
      {
        run_id: 'run-dead',
        surface: 'discord',
        thread_id: 'thread-dead',
        entity_ref: 'acme/widget',
        phase: 'EXECUTING',
        started_at: longAgo,
        last_heartbeat: longAgo,
        holder_id: 'discord-gateway',
        details: {},
      },
      toRuntimeLogger(silentLogger),
    )
    const lockKey = getLockKey(store.config, 'acme/widget')
    if (!lockKey.success) throw lockKey.error
    store.write(
      lockKey.data,
      JSON.stringify({
        repo: 'acme/widget',
        holder_id: 'discord-gateway',
        surface: 'discord',
        acquired_at: longAgo,
        ttl_seconds: 900,
        run_id: 'run-dead',
      }),
    )
    const thread = {send: vi.fn(async (_content: unknown) => ({}))}
    const recoverDeps = {
      coordinationConfig: store.config,
      identity: 'discord-gateway',
      bindingsStore: {listBindings: async () => ok([{owner: 'acme', repo: 'widget'}])} as unknown as BindingsStore,
      resolveThread: async () => thread as unknown as SinkThread,
      checkRepoQuiescence: deps.checkRepoQuiescence,
      logger: silentLogger,
    }

    // #when
    await recoverStaleRuns(recoverDeps)
    await recoverStaleRuns(recoverDeps)

    // #then
    expect(isProcessAlive(pid)).toBe(false)
    expect(thread.send).toHaveBeenCalledOnce()
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    const next = await launch(deps, 'widget', 'say hello')
    await next.done
    expect(next.answer()).toContain(ANSWER)
    expect(store.locks()).toEqual([])
  }, 90_000)
})

// Each test closes its workspace for good, so each has its own. Only the run holder closes: the control server stays
// up, as it does in the real service until its servers are stopped.
describe.skipIf(!hasBinary)('the workspace shuts down first, before the gateway has heard anything', () => {
  const INTERRUPTED = 'interrupted because the service is restarting'

  it('during a turn: the thread reads that the service is restarting, and the lock is released', async () => {
    // #given a turn in flight
    const service = await startWorkspaceService()
    const {deps, store} = makeGateway(service)
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > 0, 'the model request')

    // #when
    await service.runs.close()
    await run.done

    // #then
    expect(run.sends).toContainEqual(expect.stringContaining(INTERRUPTED))
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    expect(store.runRecords()[0]?.details).not.toHaveProperty('failureKind')
    expect(store.locks()).toEqual([])
  }, 120_000)

  it('during a start: the thread reads the same, and nothing is held', async () => {
    // #given a workspace that closes shortly after the start is sent, before the server is ready
    const service = await startWorkspaceService()
    const {deps, store} = makeGateway(service)
    const closing: RunMentionDeps = {
      ...deps,
      startOpencode: async request => {
        const pending = deps.startOpencode(request)
        setTimeout(() => {
          // eslint-disable-next-line no-void
          void service.runs.close()
        }, 100)
        return pending
      },
    }

    // #when
    const run = await launch(closing, 'widget', 'say hello')
    await run.done

    // #then no turn ran
    expect(service.provider.requests()).toBe(0)
    expect(run.sends).toContainEqual(expect.stringContaining(INTERRUPTED))
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    expect(store.runRecords()[0]?.details).not.toHaveProperty('failureKind')
    expect(store.locks()).toEqual([])
  }, 120_000)
})
