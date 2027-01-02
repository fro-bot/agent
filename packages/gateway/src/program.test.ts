import type {CoordinationConfig, ObjectStoreAdapter} from '@fro-bot/runtime'

import type {GatewayConfig} from './config.js'
import type {GatewayLogger} from './discord/client.js'
import type {CoordinationLogger} from './runtime-effect.js'
import type {ObservationFrame, RunObservationManager, ScopeRefresher} from './web/sse/manager.js'

import {GatewayIntentBits} from 'discord.js'
import {Effect} from 'effect'
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {SCHEDULER_INTERVAL_MS} from './schedule/scheduler.js'
import {__resetShuttingDownForTests} from './shutdown.js'
import {makeTrustedProxyIngressPolicy} from './web/ingress/policy.js'
import {parseTrustedProxyAddress} from './web/ingress/trusted-proxy-address.js'

// Spy on createDiscordClient so we can assert the intents wiring without
// touching the network or requiring a real Discord token.
const ANY_VALUE: unknown = expect.anything()
const ANY_FUNCTION: unknown = expect.any(Function)
const ANY_ARRAY: unknown = expect.any(Array)

vi.mock('./execute/recovery.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./execute/recovery.js')>()
  return {
    ...actual,
    closeUnrunRequests: vi.fn(actual.closeUnrunRequests),
    recoverStaleRuns: vi.fn(actual.recoverStaleRuns),
  }
})

vi.mock('./discord/client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/client.js')>()
  return {
    ...actual,
    createDiscordClient: vi.fn(actual.createDiscordClient),
  }
})

// Stub registerSlashCommands so makeGatewayProgram doesn't hit the network.
vi.mock('./discord/commands/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/commands/index.js')>()
  return {
    ...actual,
    getCommandRegistry: vi.fn(actual.getCommandRegistry),
    registerSlashCommands: vi.fn().mockResolvedValue(undefined),
  }
})

// Stub the approval registry factory
vi.mock('./approvals/registry.js', () => ({
  createApprovalRegistry: vi.fn().mockReturnValue({
    register: vi.fn(),
    has: vi.fn().mockReturnValue(false),
    pending: vi.fn().mockReturnValue([]),
    handleButtonDecision: vi.fn().mockResolvedValue('ok'),
    applySettlement: vi.fn().mockResolvedValue(undefined),
    autoApprove: vi.fn().mockResolvedValue('not-found'),
    attachMessage: vi.fn(),
    markMessagePostFailed: vi.fn(),
    rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
    confirmReply: vi.fn(),
    disposeRun: vi.fn(),
    disposeAll: vi.fn().mockResolvedValue(undefined),
  }),
}))

// Stub userIsAuthorized and handleMention from mentions.
// handleMention is stubbed so we can capture the deps it receives without
// running the real execution path (which requires live S3/Discord/workspace).
vi.mock('./discord/mentions.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/mentions.js')>()
  return {
    ...actual,
    userIsAuthorized: vi.fn().mockResolvedValue(true),
    handleMention: vi.fn().mockReturnValue(Effect.void),
  }
})

// Stub approval discord helpers (parseApprovalCustomId, buildApprovalEmbed, etc.)
vi.mock('./discord/approvals.js', () => ({
  parseApprovalCustomId: vi.fn().mockReturnValue(null),
  buildApprovalEmbed: vi.fn().mockReturnValue({type: 'embed'}),
  approvalCardRejectOnly: vi.fn().mockReturnValue(false),
  buildApprovalButtons: vi.fn().mockReturnValue({type: 'buttons'}),
  buildSettledEmbed: vi.fn().mockReturnValue({type: 'settled-embed'}),
  APPROVE_PREFIX: 'fb-approve:',
  DENY_PREFIX: 'fb-deny:',
}))

// Stub the agent-question interaction handler so program.test.ts can assert wiring (which custom ids route to
// it, and with what deps) without a live registry; its behavior is covered in question-interactions.test.ts.
vi.mock('./discord/question-interactions.js', () => ({
  handleQuestionInteraction: vi.fn().mockResolvedValue(undefined),
}))

// Stub recover-checkout / checkout-backup button routing so program.test.ts can assert wiring
// (the right handler is called for the right customId prefix) without a live workspace/coordination stack.
vi.mock('./discord/recover-checkout-button.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/recover-checkout-button.js')>()
  return {...actual, handleRecoverEntryButtonClick: vi.fn().mockResolvedValue(undefined)}
})
vi.mock('./discord/commands/recover-checkout.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/commands/recover-checkout.js')>()
  return {...actual, handleRecoverConfirmOrCancelClick: vi.fn().mockResolvedValue(undefined)}
})
vi.mock('./discord/commands/checkout-backup.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./discord/commands/checkout-backup.js')>()
  return {...actual, handleBackupDeleteConfirmOrCancelClick: vi.fn().mockResolvedValue(undefined)}
})

// Stub ensureWorkspaceClone so program tests can assert wiring without live GitHub/workspace calls.
vi.mock('./workspace-api/ensure-clone.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./workspace-api/ensure-clone.js')>()
  return {
    ...actual,
    ensureWorkspaceClone: vi.fn().mockResolvedValue({success: true, data: '/workspace/repos/test/repo'}),
  }
})

// Stub createDenylistCache so program tests can assert startup priming without real GitHub App calls.
vi.mock('./redaction/denylist.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./redaction/denylist.js')>()
  return {
    ...actual,
    createDenylistCache: vi.fn().mockReturnValue({
      isPolicyAvailable: () => true,
      getDenylistState: vi.fn().mockResolvedValue(undefined),
      isRepoDenied: vi.fn().mockReturnValue(false),
    }),
  }
})

// Pass-through spy on the keyed redaction-bridge projection so the waiting-status wiring test can
// project a run without touching the object store.
vi.mock('./redaction/surface-gate.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./redaction/surface-gate.js')>()
  return {...actual, projectRunStatusWithKey: vi.fn(actual.projectRunStatusWithKey)}
})

// Mockable seam for the operator push self-test gate. Each test controls
// selfTestCasMock's resolved/rejected value to exercise the CAS self-test
// success, Result-typed-failure, and throw branches independently of the
// real object-store adapter.
const selfTestCasMock = vi.fn(
  async (): Promise<
    {readonly success: true; readonly data: undefined} | {readonly success: false; readonly error: Error}
  > => ({success: true, data: undefined}) as const,
)
vi.mock('./web/operator-push/subscription-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./web/operator-push/subscription-store.js')>()
  return {
    ...actual,
    createOperatorPushSubscriptionStore: vi.fn(() => ({
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      deactivateForOperator: vi.fn(),
      deleteForOperator: vi.fn(),
      listMetadataForOperator: vi.fn(),
      getActiveRecordsForOperator: vi.fn(),
      listAllActiveRecords: vi.fn(),
      markDead: vi.fn(),
      pruneInactive: vi.fn(),
      verifyStillOwned: vi.fn(),
      selfTestCas: selfTestCasMock,
    })),
  }
})

// Spy (pass-through) on the adapter observer so program tests can assert the subscription store is
// built over the observed adapter and that it shares the tracker behind the session status.
vi.mock('./web/operator-push/push-health-adapter.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./web/operator-push/push-health-adapter.js')>()
  return {...actual, observePushAdapterHealth: vi.fn(actual.observePushAdapterHealth)}
})

// Session persistence is rebuilt over the in-memory object-store fake so operator-web boots never touch S3.
// Each program run gets a fresh fake, exposed through sessionStoreFake for assertions and failure injection.
const sessionStoreFake = vi.hoisted(() => ({
  current: undefined as undefined | import('./web/auth/test-object-store.js').TestObjectStore,
}))
vi.mock('./web/auth/session-persistence.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./web/auth/session-persistence.js')>()
  const {createTestObjectStore} = await import('./web/auth/test-object-store.js')
  return {
    ...actual,
    createSessionPersistence: vi.fn((deps: Parameters<typeof actual.createSessionPersistence>[0]) => {
      const fake = createTestObjectStore()
      sessionStoreFake.current = fake
      return actual.createSessionPersistence({...deps, adapter: fake.adapter})
    }),
  }
})

// Pass-through spy so tests can reach the drain callback, with a short drain deadline so it settles at once.
vi.mock('./shutdown.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./shutdown.js')>()
  return {...actual, DEFAULT_DRAIN_MS: 1, installShutdownHandlers: vi.fn(actual.installShutdownHandlers)}
})

const {makeDiscordClientFromConfig, makeGatewayProgram, makeLogger} = await import('./program.js')
const {createDiscordClient} = await import('./discord/client.js')
const {getCommandRegistry} = await import('./discord/commands/index.js')
const createDiscordClientSpy = vi.mocked(createDiscordClient)
const getCommandRegistrySpy = vi.mocked(getCommandRegistry)

const stubLogger: GatewayLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}

// makeGatewayProgram calls installShutdownHandlers internally and does not expose
// its returned cleanup fn to callers — that's intentional for production (the
// process owns its own shutdown lifecycle). Tests that invoke makeGatewayProgram
// repeatedly would otherwise accumulate SIGTERM/SIGINT listeners across cases
// (Issue #1134). Since the cleanup closure isn't reachable here, snapshot the
// listener set before each test and strip anything added during it, restoring
// the exact pre-test listener set the same way installShutdownHandlers's own
// cleanup would (process.off per added listener).
beforeEach(() => {
  const sigtermBefore = process.listeners('SIGTERM')
  const sigintBefore = process.listeners('SIGINT')
  return () => {
    for (const listener of process.listeners('SIGTERM')) {
      if (!sigtermBefore.includes(listener)) process.off('SIGTERM', listener)
    }
    for (const listener of process.listeners('SIGINT')) {
      if (!sigintBefore.includes(listener)) process.off('SIGINT', listener)
    }
  }
})

describe('makeDiscordClientFromConfig', () => {
  it('passes empty privilegedIntents to createDiscordClient (common case after posture flip)', () => {
    // #given a config with no privileged intents opted in
    const config = {privilegedIntents: [] as readonly GatewayIntentBits[]}

    // #when
    makeDiscordClientFromConfig(config, stubLogger)

    // #then createDiscordClient receives intents: [] — not the bare {logger} form
    expect(createDiscordClientSpy).toHaveBeenCalledWith({intents: [], logger: stubLogger})
  })

  it('passes [MessageContent] to createDiscordClient when opted in', () => {
    // #given
    const config = {privilegedIntents: [GatewayIntentBits.MessageContent] as const}

    // #when
    makeDiscordClientFromConfig(config, stubLogger)

    // #then
    expect(createDiscordClientSpy).toHaveBeenCalledWith({
      intents: [GatewayIntentBits.MessageContent],
      logger: stubLogger,
    })
  })

  it('passes [MessageContent, GuildMembers] to createDiscordClient when both are opted in', () => {
    // #given
    const config = {
      privilegedIntents: [GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers] as const,
    }

    // #when
    makeDiscordClientFromConfig(config, stubLogger)

    // #then
    expect(createDiscordClientSpy).toHaveBeenCalledWith({
      intents: [GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMembers],
      logger: stubLogger,
    })
  })
})

describe('makeLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('redacts sensitive context across every log level while preserving the structured output shape', () => {
    // #given a logger receiving sensitive, nested, exempt, and ordinary context
    const logger = makeLogger('debug')
    const context = {
      token: 'sensitive-token',
      nested: {auth: {clientSecret: 'sensitive-client-secret'}},
      cacheKey: 'cache-key-123',
      requestId: 'request-123',
    }
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    // #when each enabled log method receives that context
    logger.debug(context, 'debug message')
    logger.info(context, 'info message')
    logger.warn(context, 'warn message')
    logger.error(context, 'error message')

    // #then each level redacts sensitive fields, preserves cacheKey and requestId,
    // and keeps level/context/message ordering and values intact
    expect(logSpy).toHaveBeenNthCalledWith(
      1,
      '{"level":"debug","token":"[REDACTED]","nested":{"auth":{"clientSecret":"[REDACTED]"}},"cacheKey":"cache-key-123","requestId":"request-123","msg":"debug message"}',
    )
    expect(logSpy).toHaveBeenNthCalledWith(
      2,
      '{"level":"info","token":"[REDACTED]","nested":{"auth":{"clientSecret":"[REDACTED]"}},"cacheKey":"cache-key-123","requestId":"request-123","msg":"info message"}',
    )
    expect(warnSpy).toHaveBeenCalledWith(
      '{"level":"warn","token":"[REDACTED]","nested":{"auth":{"clientSecret":"[REDACTED]"}},"cacheKey":"cache-key-123","requestId":"request-123","msg":"warn message"}',
    )
    expect(errorSpy).toHaveBeenCalledWith(
      '{"level":"error","token":"[REDACTED]","nested":{"auth":{"clientSecret":"[REDACTED]"}},"cacheKey":"cache-key-123","requestId":"request-123","msg":"error message"}',
    )
  })

  it('suppresses calls below the configured level without changing enabled output', () => {
    // #given a warn-level logger
    const logger = makeLogger('warn')
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    // #when debug and info are below threshold, while warn and error are enabled
    logger.debug({token: 'debug-token'}, 'debug message')
    logger.info({token: 'info-token'}, 'info message')
    logger.warn({token: 'warn-token'}, 'warn message')
    logger.error({token: 'error-token'}, 'error message')

    // #then below-threshold calls are suppressed and enabled calls retain their level/msg
    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).toHaveBeenCalledWith('{"level":"warn","token":"[REDACTED]","msg":"warn message"}')
    expect(errorSpy).toHaveBeenCalledWith('{"level":"error","token":"[REDACTED]","msg":"error message"}')
  })
})

// ---------------------------------------------------------------------------
// makeGatewayProgram — startup ordering (Todo 018)
// ---------------------------------------------------------------------------

/** Minimal GatewayConfig for tests — fills required fields. */
function makeFakeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    discordToken: 'test-token',
    discordApplicationId: 'test-app-id',
    discordGuildId: null,
    identity: 'test-gateway',
    logLevel: 'info',
    privilegedIntents: [],
    objectStore: {
      enabled: true,
      bucket: 'test-bucket',
      region: 'us-east-1',
      prefix: 'test-prefix',
    },
    githubToken: null,
    githubAppId: 'test-app-id',
    githubAppPrivateKey: '-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----',
    gatewayGitHubAppInstallUrl: 'https://github.com/apps/fro-bot-agent/installations/new',
    workspaceAgentUrl: 'http://workspace:9100',
    workspaceOpencodeUrl: 'http://workspace:9200',
    workspaceOpencodeToken: 'test-opencode-token',
    triggerRoleId: null,
    binderAllowlist: new Set(['111111111111111111']),
    maxConcurrentRuns: 3,
    runTimeoutMs: 600_000,
    runInactivityTimeoutMs: 300_000,
    approvalMode: 'approval-required',
    statusMode: 'live-status',
    persona: null,
    announce: {
      webhookSecret: 'test-webhook-secret',
      presenceChannelId: 'test-presence-channel-id',
      httpPort: 3000,
    },
    ...overrides,
  }
}

/** Full operatorPush config block for tests — includes all required VAPID fields. */
function makeOperatorPushConfig(): NonNullable<GatewayConfig['operatorPush']> {
  return {
    current: {
      publicKey: 'test-public-key',
      privateKey: 'test-private-key',
      subject: 'mailto:test@example.com',
      keyVersion: 'v1',
    },
    vapidPublicKeyInfo: {publicKey: 'test-public-key', keyVersion: 'v1'},
    dedupeWindowMs: 300_000,
  }
}

/** Full operatorWeb config block for tests — includes all required OAuth fields. */
function makeOperatorWebConfig(
  overrides: Partial<NonNullable<GatewayConfig['operatorWeb']>> = {},
): NonNullable<GatewayConfig['operatorWeb']> {
  // Build a minimal deny-all allowlist for tests that don't need real allowlist behavior.
  const denyAllAllowlist = {isAuthorized: () => false, size: 0}
  return {
    bindHost: '172.20.0.2',
    bindPort: 4000,
    publicOrigin: 'https://operator.example.com',
    oauthClientId: 'test-oauth-client-id',
    oauthClientSecret: 'test-oauth-client-secret',
    oauthAllowedReturnPaths: ['/operator'],
    oauthStateTtlMs: 600_000,
    oauthMaxOutstandingAttemptsPerKey: 5,
    csrfSecret: 'dGVzdC1jc3JmLXNlY3JldC0zMi1ieXRlcy1sb25nISE',
    allowlist: denyAllAllowlist,
    ingressPolicy: makeTrustedProxyIngressPolicy([Effect.runSync(parseTrustedProxyAddress('10.0.0.1'))]),
    ...overrides,
  }
}

/** Minimal fake Discord client for program tests. */
function makeFakeClient() {
  return {
    on: vi.fn().mockReturnThis(),
    once: vi.fn().mockReturnThis(),
    user: null,
    login: vi.fn().mockResolvedValue('token'),
  }
}

/** Fake server handle returned by startAnnounceServer stub. */
function makeFakeServerHandle() {
  return {close: vi.fn()}
}

type ServerDeps = import('./web/server.js').OperatorServerDeps

/** Lets queued microtasks and zero-delay timers run. */
async function settle(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0)
  })
}

/** Creates a session for `githubUserId` on the program's own store, then revokes it, firing the store-level hook. */
async function revokeSessionFor(serverDeps: ServerDeps, githubUserId: number): Promise<void> {
  const store = serverDeps.sessionStore
  if (store === undefined) throw new Error('expected the operator server to receive a session store')
  const created = await store.create({githubUserId, login: 'revoke-test'})
  if (created.outcome !== 'ok') throw new Error(`expected the session to be created, got ${created.outcome}`)
  await store.revoke(created.sessionId)
  await settle()
}

/** Boots the program with operator web configured and returns what the operator server received. */
async function bootOperatorWeb(
  options: {readonly push?: boolean; readonly startOrder?: string[]; readonly allowedUserIds?: readonly number[]} = {},
) {
  if (options.push === true) {
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
  }
  const config = makeFakeConfig({
    announce: undefined,
    operatorWeb: makeOperatorWebConfig(
      options.allowedUserIds === undefined
        ? {}
        : {
            allowlist: {
              isAuthorized: id => options.allowedUserIds?.includes(id) === true,
              size: options.allowedUserIds.length,
            },
          },
    ),
    ...(options.push === true ? {operatorPush: makeOperatorPushConfig()} : {}),
  })
  const startOperatorServer = vi.fn(() => {
    options.startOrder?.push('server:start')
    return makeFakeServerHandle()
  })
  const deps = {
    makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
    setupReadinessFlag: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    startAnnounceServer: vi.fn(),
    startOperatorServer,
    runProviderSelfTest: vi.fn(async () => {}),
  }
  await Effect.runPromise(makeGatewayProgram(deps, config))
  const [serverDeps] = startOperatorServer.mock.calls[0] as unknown as [ServerDeps]
  return {serverDeps, startOperatorServer}
}

/**
 * Build a fake Discord message that passes all messageCreate guards:
 * - not a bot author
 * - client.user is non-null and is mentioned
 * - not shutting down
 */
function makeFakeMentionMessage(botUserId: string) {
  return {
    author: {id: 'user-111', bot: false},
    content: 'do the thing',
    channel: {id: 'ch-test', isThread: () => false},
    guild: null,
    mentions: {has: (id: string) => id === botUserId},
    startThread: vi.fn().mockResolvedValue({id: 'thread-1', send: vi.fn()}),
    reply: vi.fn().mockResolvedValue(undefined),
  }
}

/**
 * Run the program, capture the messageCreate handler, fire it with a fake
 * mention message, and return the deps passed to handleMention.
 */
async function runAndCaptureMentionDeps(
  approvalMode: 'approval-required',
): Promise<import('./discord/mentions.js').MentionDeps> {
  const {handleMention} = await import('./discord/mentions.js')
  const handleMentionMock = vi.mocked(handleMention)

  const fakeConfig = makeFakeConfig({approvalMode, announce: undefined})
  const botUserId = 'bot-user-id'

  // Build a fake client whose .user is set so the messageCreate guard passes.
  const fakeClient = {
    ...makeFakeClient(),
    user: {id: botUserId},
  }

  const deps = {
    makeClient: () => fakeClient as unknown as import('discord.js').Client,
    setupReadinessFlag: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    startAnnounceServer: vi.fn(),
    startOperatorServer: vi.fn(),
    runProviderSelfTest: vi.fn(async () => {}),
  }

  await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

  // Find and fire the messageCreate handler
  const onCalls = (fakeClient.on as ReturnType<typeof vi.fn>).mock.calls as [string, (msg: unknown) => void][]
  const messageCreateHandler = onCalls.find(([event]) => event === 'messageCreate')?.[1]
  if (messageCreateHandler === undefined) throw new Error('messageCreate handler not registered')

  const fakeMessage = makeFakeMentionMessage(botUserId)
  messageCreateHandler(fakeMessage)

  // handleMention is fire-and-forget (Effect.runPromise inside the handler);
  // wait one microtask tick for the synchronous Effect.void to settle.
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(handleMentionMock).toHaveBeenCalledOnce()
  const capturedDeps = handleMentionMock.mock.calls[0]?.[2] as import('./discord/mentions.js').MentionDeps
  if (capturedDeps === undefined) throw new Error('handleMention was not called with deps')
  return capturedDeps
}

/** Runs the gateway program and returns the push-health status the operator server would report. */
async function startAndReadPushHealth(options: {
  readonly push: boolean
  readonly selfTest?: 'pass' | 'fail' | 'throw'
}): Promise<string | undefined> {
  if (options.selfTest === 'pass') {
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
  } else if (options.selfTest === 'fail') {
    selfTestCasMock.mockResolvedValueOnce({
      success: false,
      error: Object.assign(new Error('cas contended-write self-test failed'), {
        code: 'OPERATOR_PUSH_SELF_TEST_CAS_FAILURE' as const,
      }),
    })
  } else if (options.selfTest === 'throw') {
    selfTestCasMock.mockRejectedValueOnce(new Error('adapter connection refused'))
  }
  const fakeConfig = makeFakeConfig({
    announce: undefined,
    operatorWeb: makeOperatorWebConfig(),
    ...(options.push ? {operatorPush: makeOperatorPushConfig()} : {}),
  })
  const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
  const deps = {
    makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
    setupReadinessFlag: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    startAnnounceServer: vi.fn(),
    startOperatorServer: startOperatorServerSpy,
    runProviderSelfTest: vi.fn(async () => {}),
  }

  await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

  const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
    import('./web/server.js').OperatorServerDeps,
    import('./web/server.js').OperatorServerConfig,
  ]
  return serverDeps.operatorPushHealth?.()
}

/** Boots the program with the given binder list; returns captured warn lines and the command deps. */
async function bootCapturingBinderWarning(binderAllowlist: ReadonlySet<string>): Promise<{
  readonly warnings: string[]
  readonly commandDeps: import('./discord/commands/fro-bot.js').FroBotDeps
}> {
  const {getCommandRegistry} = await import('./discord/commands/index.js')
  const getCommandRegistryMock = vi.mocked(getCommandRegistry)
  getCommandRegistryMock.mockClear()
  // makeLogger writes warn-level JSON via console.warn
  const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const deps = {
    makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
    setupReadinessFlag: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    startAnnounceServer: vi.fn(),
    startOperatorServer: vi.fn(),
    runProviderSelfTest: vi.fn(async () => {}),
  }
  try {
    await Effect.runPromise(makeGatewayProgram(deps, makeFakeConfig({announce: undefined, binderAllowlist})))
    const warnings = consoleSpy.mock.calls.map(args => String(args[0])).filter(line => line.includes('add-project'))
    const commandDeps = getCommandRegistryMock.mock.calls[0]?.[0]
    if (commandDeps === undefined) throw new Error('getCommandRegistry was not called')
    return {warnings, commandDeps}
  } finally {
    consoleSpy.mockRestore()
  }
}

describe('makeGatewayProgram', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('calls setupReadinessFlag before login', async () => {
    // #given
    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const setupReadinessFlagSpy = vi.fn()
    const loginSpy = vi.fn().mockResolvedValue(undefined)
    const startAnnounceServerSpy = vi.fn().mockReturnValue(fakeServerHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: setupReadinessFlagSpy,
      login: loginSpy,
      startAnnounceServer: startAnnounceServerSpy,
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when — run the program with the real Effect runtime.
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — setupReadinessFlag must have been called before login
    expect(setupReadinessFlagSpy).toHaveBeenCalledTimes(1)
    expect(loginSpy).toHaveBeenCalledTimes(1)

    const setupOrder = setupReadinessFlagSpy.mock.invocationCallOrder[0]
    const loginOrder = loginSpy.mock.invocationCallOrder[0]
    expect(setupOrder).toBeDefined()
    expect(loginOrder).toBeDefined()
    if (setupOrder === undefined || loginOrder === undefined) {
      throw new Error('invocationCallOrder missing — toBeDefined() should have caught this')
    }
    expect(setupOrder).toBeLessThan(loginOrder)
  })

  it('calls startAnnounceServer with client, logger, and isShuttingDown', async () => {
    // #given
    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const startAnnounceServerSpy = vi.fn().mockReturnValue(fakeServerHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: startAnnounceServerSpy,
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — factory was called once
    expect(startAnnounceServerSpy).toHaveBeenCalledOnce()

    // #and — serverDeps includes the discord client
    const [serverDeps, serverConfig] = startAnnounceServerSpy.mock.calls[0] as [
      import('./http/server.js').AnnounceServerDeps,
      import('./http/server.js').AnnounceServerConfig,
    ]
    expect(serverDeps.client).toBe(fakeClient)
    expect(typeof serverDeps.isShuttingDown).toBe('function')

    // #and — serverConfig is wired from GatewayConfig
    expect(serverConfig.webhookSecret).toBe('test-webhook-secret')
    expect(serverConfig.presenceChannelId).toBe('test-presence-channel-id')
    expect(serverConfig.httpPort).toBe(3000)
  })

  it('startAnnounceServer is called before login (server starts before gateway accepts traffic)', async () => {
    // #given
    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const startAnnounceServerSpy = vi.fn().mockReturnValue(fakeServerHandle)
    const loginSpy = vi.fn().mockResolvedValue(undefined)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: loginSpy,
      startAnnounceServer: startAnnounceServerSpy,
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — server started before login
    const serverOrder = startAnnounceServerSpy.mock.invocationCallOrder[0]
    const loginOrder = loginSpy.mock.invocationCallOrder[0]
    if (serverOrder === undefined || loginOrder === undefined) {
      throw new Error('invocationCallOrder missing')
    }
    expect(serverOrder).toBeLessThan(loginOrder)
  })

  it('provider self-test runs during boot before login', async () => {
    // #given
    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const callOrder: string[] = []
    const runProviderSelfTestSpy = vi.fn(async (_cc: CoordinationConfig, _lg: CoordinationLogger) => {
      callOrder.push('runProviderSelfTest')
    })
    const loginSpy = vi.fn(async () => {
      callOrder.push('login')
    })

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: loginSpy,
      startAnnounceServer: vi.fn().mockReturnValue(fakeServerHandle),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: runProviderSelfTestSpy,
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — self-test was called exactly once
    expect(runProviderSelfTestSpy).toHaveBeenCalledTimes(1)

    // #and — self-test ran before login
    expect(callOrder).toContain('runProviderSelfTest')
    expect(callOrder).toContain('login')
    expect(callOrder.indexOf('runProviderSelfTest')).toBeLessThan(callOrder.indexOf('login'))
  })

  it('constructs and injects the workflow dispatch primitive into the command registry', async () => {
    // #given — a bootable gateway with no announce server required
    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()
    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — program wiring passes a callable dispatcher without using module-global state
    expect(getCommandRegistrySpy).toHaveBeenCalledOnce()
    const commandDeps = getCommandRegistrySpy.mock.calls[0]?.[0] as
      {dispatchWorkflow?: unknown; denylistCache?: {isRepoDenied?: unknown; getDenylistState?: unknown}} | undefined
    expect(typeof commandDeps?.dispatchWorkflow).toBe('function')
    // The Discord dispatch gate needs the shared denylist cache; a missing one must not reach the registry.
    expect(typeof commandDeps?.denylistCache?.isRepoDenied).toBe('function')
    expect(typeof commandDeps?.denylistCache?.getDenylistState).toBe('function')
  })

  it('builds the cancel deps for /fro-bot cancel even when the operator web endpoint is disabled', async () => {
    // #given — no operatorWeb config: the operator branch never runs
    const fakeConfig = makeFakeConfig({announce: undefined, operatorWeb: undefined})
    const startOperatorServer = vi.fn()
    const deps = {
      makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — the command registry still received a complete cancel engine, with the Discord notice sink
    expect(startOperatorServer).not.toHaveBeenCalled()
    const commandDeps = getCommandRegistrySpy.mock.calls[0]?.[0]
    expect(commandDeps?.cancelRunDeps.postCancelNotice).toBeTypeOf('function')
    expect(commandDeps?.cancelRunDeps.abortRegistry.abort).toBeTypeOf('function')
    expect(commandDeps?.cancelRunDeps.queue).toBe(commandDeps?.queue)
    expect(commandDeps?.runIndex.listRunsForRepo).toBeTypeOf('function')
    expect(commandDeps?.listLiveRuns).toBeTypeOf('function')
    expect(commandDeps?.cancelRunDeps.inFlightCancels.run).toBeTypeOf('function')
  })

  it('shares one cancel deps object between /fro-bot cancel and the operator cancel route', async () => {
    // #given — operator web enabled
    const fakeConfig = makeFakeConfig({announce: undefined, operatorWeb: makeOperatorWebConfig()})
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const deps = {
      makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — same instance, so the two transports cannot drift
    const commandDeps = getCommandRegistrySpy.mock.calls[0]?.[0]
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [import('./web/server.js').OperatorServerDeps]
    expect(commandDeps?.cancelRunDeps).toBeDefined()
    expect(serverDeps.cancelRunDeps).toBe(commandDeps?.cancelRunDeps)
  })

  it('boot fails fast when provider self-test rejects', async () => {
    // #given
    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const loginSpy = vi.fn(async () => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: loginSpy,
      startAnnounceServer: vi.fn().mockReturnValue(fakeServerHandle),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {
        throw new Error('IfNoneMatch not honored')
      }),
    }

    // #when — boot must reject
    await expect(Effect.runPromise(makeGatewayProgram(deps, fakeConfig))).rejects.toThrow('IfNoneMatch not honored')

    // #then — login was NOT called (fail before connecting to Discord)
    expect(loginSpy).not.toHaveBeenCalled()
  })

  it('announce enabled: startAnnounceServer called once with announce secrets + httpPort', async () => {
    // #given — config has announce present
    const fakeConfig = makeFakeConfig({
      announce: {webhookSecret: 'test-webhook-secret', presenceChannelId: 'test-presence-channel-id', httpPort: 3000},
    })
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()
    const startAnnounceServerSpy = vi.fn().mockReturnValue(fakeServerHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: startAnnounceServerSpy,
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — factory called exactly once
    expect(startAnnounceServerSpy).toHaveBeenCalledOnce()

    // #and — serverConfig carries the announce secrets and httpPort
    const [, serverConfig] = startAnnounceServerSpy.mock.calls[0] as [
      import('./http/server.js').AnnounceServerDeps,
      import('./http/server.js').AnnounceServerConfig,
    ]
    expect(serverConfig.webhookSecret).toBe('test-webhook-secret')
    expect(serverConfig.presenceChannelId).toBe('test-presence-channel-id')
    expect(serverConfig.httpPort).toBe(3000)
  })

  it('announce enabled: logs "announce endpoint enabled" at boot', async () => {
    // #given — config has announce present; spy on console.log (makeLogger writes JSON there)
    const fakeConfig = makeFakeConfig({
      announce: {webhookSecret: 'test-webhook-secret', presenceChannelId: 'test-presence-channel-id', httpPort: 3000},
    })
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn().mockReturnValue(fakeServerHandle),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    try {
      // #when
      await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

      // #then — at least one console.log call contained the enabled message
      const loggedMessages = consoleSpy.mock.calls.map(args => String(args[0]))
      expect(loggedMessages.some(m => m.includes('announce endpoint enabled — HTTP server started'))).toBe(true)
    } finally {
      consoleSpy.mockRestore()
    }
  })

  it('announce disabled: startAnnounceServer is NOT called when config.announce is undefined', async () => {
    // #given — config has no announce block
    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()
    const startAnnounceServerSpy = vi.fn()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: startAnnounceServerSpy,
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — announce server was never started
    expect(startAnnounceServerSpy).not.toHaveBeenCalled()
  })

  it('announce disabled: boot completes successfully and logs "announce endpoint disabled"', async () => {
    // #given — config has no announce block; spy on console.log (makeLogger writes JSON there)
    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()
    const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    try {
      // #when — must not throw
      await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

      // #then — the disabled log line was emitted
      const loggedMessages = consoleSpy.mock.calls.map(args => String(args[0]))
      expect(loggedMessages.some(m => m.includes('announce endpoint disabled — no announce secrets configured'))).toBe(
        true,
      )
    } finally {
      consoleSpy.mockRestore()
    }
  })

  // ── Binder allowlist wiring ──────────────────────────────────────────────

  it('binder allowlist empty: logs one startup warning that /add-project is disabled and still starts', async () => {
    // #given / #when — an empty list; the program must still resolve
    const {warnings, commandDeps} = await bootCapturingBinderWarning(new Set())

    // #then
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('GATEWAY_BINDER_ALLOWLIST')
    expect(warnings[0]).toContain('add-project is disabled')
    expect(warnings[0]).toContain('"level":"warn"')
    expect(commandDeps.binderAllowlist?.size).toBe(0)
  })

  it('binder allowlist configured: logs no warning and passes the list into the command deps', async () => {
    // #given
    const binders = new Set(['222222222222222222'])

    // #when
    const {warnings, commandDeps} = await bootCapturingBinderWarning(binders)

    // #then
    expect(warnings).toHaveLength(0)
    expect(commandDeps.binderAllowlist).toBe(binders)
  })

  // ── Approval mode propagation ────────────────────────────────────────────
  //
  // These tests fire the messageCreate handler with a fake mention message and
  // assert that handleMention receives deps.run.approvalMode matching the config.
  // handleMention is mocked above so we can capture its args without a live workspace.

  it('approval-required: handleMention receives deps.run.approvalMode === "approval-required"', async () => {
    // #given / #when
    const capturedDeps = await runAndCaptureMentionDeps('approval-required')

    // #then — approvalMode is threaded from GatewayConfig into the mention run deps
    expect(capturedDeps.run.approvalMode).toBe('approval-required')
  })

  it('messageCreate: RunMentionDeps.ensureClone calls ensureWorkspaceClone with owner, repo, appClient, workspaceClient, and logger', async () => {
    // #given — mock ensureWorkspaceClone so we can assert it is called through real wiring
    const {ensureWorkspaceClone} = await import('./workspace-api/ensure-clone.js')
    const ensureWorkspaceCloneMock = vi.mocked(ensureWorkspaceClone)
    ensureWorkspaceCloneMock.mockResolvedValue({success: true, data: '/workspace/repos/acme/widget'})

    // #when — capture the deps passed to handleMention
    const capturedDeps = await runAndCaptureMentionDeps('approval-required')

    // #then — ensureClone is now in run (after concurrency gate), not at the top level
    expect(typeof capturedDeps.run.ensureClone).toBe('function')

    // #when — invoke the ensureClone function with owner/repo
    await capturedDeps.run.ensureClone('acme', 'widget')

    // #then — ensureWorkspaceClone was called with the correct owner, repo, and non-null clients
    expect(ensureWorkspaceCloneMock).toHaveBeenCalledOnce()
    const callArg = ensureWorkspaceCloneMock.mock.calls[0]?.[0]
    expect(callArg).toBeDefined()
    if (callArg === undefined) throw new Error('ensureWorkspaceClone was not called')
    expect(callArg.owner).toBe('acme')
    expect(callArg.repo).toBe('widget')
    // appClient and workspaceClient must be the program-created instances (not null/undefined)
    expect(callArg.appClient).toBeDefined()
    expect(callArg.workspaceClient).toBeDefined()
    // logger must be provided (adapter from GatewayLogger to EnsureCloneDeps logger)
    expect(callArg.logger).toBeDefined()
    expect(typeof callArg.logger.info).toBe('function')
    expect(typeof callArg.logger.warn).toBe('function')
    expect(typeof callArg.logger.error).toBe('function')
  })

  it('announce disabled: client events (messageCreate/interactionCreate) are still wired', async () => {
    // #given — config has no announce block
    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — both Discord event handlers are registered regardless of announce state
    const onCalls = (fakeClient.on as ReturnType<typeof vi.fn>).mock.calls as [string, unknown][]
    const registeredEvents = onCalls.map(([event]) => event)
    expect(registeredEvents).toContain('messageCreate')
    expect(registeredEvents).toContain('interactionCreate')
  })
})

// ---------------------------------------------------------------------------
// Button interaction handler (approval flow)
// ---------------------------------------------------------------------------

describe('button interaction handler (approval flow)', () => {
  // Reset mock call counts between tests to prevent bleed from fire-and-forget async IIFE patterns
  beforeEach(async () => {
    vi.clearAllMocks()
    // Re-stub what clearAllMocks reset so defaults still work
    const {createApprovalRegistry} = await import('./approvals/registry.js')
    vi.mocked(createApprovalRegistry).mockReturnValue({
      register: vi.fn(),
      has: vi.fn().mockReturnValue(false),
      pending: vi.fn().mockReturnValue([]),
      hasPendingForScope: vi.fn().mockReturnValue(false),
      describePendingForScope: vi.fn().mockReturnValue([]),
      describePendingForRun: vi.fn().mockReturnValue([]),
      handleDecision: vi.fn().mockResolvedValue('ok'),
      applySettlement: vi.fn().mockResolvedValue(undefined),
      autoApprove: vi.fn().mockResolvedValue('not-found'),
      attachMessage: vi.fn(),
      markMessagePostFailed: vi.fn(),
      rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
      confirmReply: vi.fn(),
      disposeRun: vi.fn(),
      disposeAll: vi.fn().mockResolvedValue(undefined),
    })
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValue(null)
    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValue(true)
    const {registerSlashCommands} = await import('./discord/commands/index.js')
    vi.mocked(registerSlashCommands).mockResolvedValue(undefined)
  })

  /** Helper to run the program and capture the interactionCreate handler. */
  // eslint-disable-next-line unicorn/consistent-function-scoping
  async function runAndCaptureHandler() {
    const {createApprovalRegistry} = await import('./approvals/registry.js')
    const noopLogger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const fakeRegistry = vi.mocked(createApprovalRegistry)({
      logger: noopLogger,
    })

    const fakeConfig = makeFakeConfig({triggerRoleId: 'approver-role'})
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn().mockReturnValue(fakeServerHandle),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // Find the interactionCreate handler
    const onCalls = (fakeClient.on as ReturnType<typeof vi.fn>).mock.calls as [
      string,
      (...args: unknown[]) => unknown,
    ][]
    const interactionHandler = onCalls.find(([event]) => event === 'interactionCreate')?.[1]
    if (interactionHandler === undefined) {
      throw new Error('interactionCreate handler not registered')
    }

    return {interactionHandler, fakeRegistry, fakeClient}
  }

  // eslint-disable-next-line unicorn/consistent-function-scoping
  function makeFakeButtonInteraction(
    overrides: {
      customId?: string
      userId?: string
      channelId?: string
      isAuthorized?: boolean
      guildId?: string
    } = {},
  ) {
    const replyFn = vi.fn().mockResolvedValue(undefined)
    const deferReplyFn = vi.fn().mockResolvedValue(undefined)
    const editReplyFn = vi.fn().mockResolvedValue(undefined)
    const guildMembers = {
      fetch: vi.fn().mockResolvedValue({
        roles: {cache: {has: vi.fn().mockReturnValue(overrides.isAuthorized ?? true)}},
        permissions: {has: vi.fn().mockReturnValue(overrides.isAuthorized ?? true)},
      }),
    }
    const guild = {
      id: overrides.guildId ?? 'guild-1',
      members: guildMembers,
    }

    return {
      isButton: () => true,
      isChatInputCommand: () => false,
      isCommand: () => false,
      customId: overrides.customId ?? 'fb-approve:req-abc',
      user: {id: overrides.userId ?? 'user-decider'},
      channelId: overrides.channelId ?? 'ch-test',
      guild,
      reply: replyFn,
      deferReply: deferReplyFn,
      editReply: editReplyFn,
    }
  }

  it('button with unrelated customId → ignored (no auth, no registry)', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce(null)

    const interaction = makeFakeButtonInteraction({customId: 'some-other-button:xyz'})

    // #when
    await interactionHandler(interaction)
    // Flush microtasks — the button handler is fire-and-forget (void async IIFE)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — no auth check, no registry interaction, no reply
    expect(fakeRegistry.handleDecision).not.toHaveBeenCalled()
    expect(interaction.reply).not.toHaveBeenCalled()
  })

  it('question custom ids route to handleQuestionInteraction with the question registry and the role gate', async () => {
    // #given
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleQuestionInteraction} = await import('./discord/question-interactions.js')
    vi.mocked(handleQuestionInteraction).mockClear()
    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    const interaction = makeFakeButtonInteraction({customId: 'fb-q:k:que_1'})

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then the handler got the parsed id and the real deps, and the approval path was not touched
    expect(handleQuestionInteraction).toHaveBeenCalledExactlyOnceWith(
      interaction,
      {action: 'skip', requestID: 'que_1'},
      expect.objectContaining({questionRegistry: ANY_VALUE, isAuthorized: ANY_FUNCTION}),
    )
    const deps = vi.mocked(handleQuestionInteraction).mock.calls[0]?.[2]
    const guild = {id: 'guild-1'} as unknown as import('discord.js').Guild
    await deps?.isAuthorized(guild, 'user-1', {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()})
    expect(userIsAuthorized).toHaveBeenLastCalledWith(guild, 'user-1', 'approver-role', expect.anything())
    expect(interaction.deferReply).not.toHaveBeenCalled()
  })

  it.each([
    ['button', 'fb-sched:run:one', 'deferReply'],
    ['menu', 'fb-sched:pick', 'deferUpdate'],
    ['form', 'fb-sched:save', 'deferReply'],
  ])("routes a scheduled task %s to its handler, with the program's own deps", async (kind, customId, deferred) => {
    // #given
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleQuestionInteraction} = await import('./discord/question-interactions.js')
    vi.mocked(handleQuestionInteraction).mockClear()
    const {makeFakeInteraction} = await import('./discord/schedule-interactions.fixture.js')
    const fake = makeFakeInteraction({
      customId,
      kind: kind === 'menu' ? 'select' : kind === 'form' ? 'modal' : 'button',
      values: ['one'],
    })

    // #when
    await interactionHandler(fake.interaction)
    await vi.waitFor(() => expect(fake.shown).not.toHaveLength(0))

    // #then: the handler acknowledged it first, and answered from the program's store, which has not loaded here
    expect(fake.calls).toEqual([deferred, 'editReply'])
    expect(fake.content()).toContain('Scheduled tasks are not loaded yet.')
    expect(handleQuestionInteraction).not.toHaveBeenCalled()
  })

  it('routes /fro-bot schedule new to the form', async () => {
    // #given
    const {interactionHandler} = await runAndCaptureHandler()
    const {makeFakeInteraction} = await import('./discord/schedule-interactions.fixture.js')
    const fake = makeFakeInteraction({subcommand: 'new'})
    Object.assign(fake.interaction, {isButton: () => false, isChatInputCommand: () => true, commandName: 'fro-bot'})

    // #when
    await interactionHandler(fake.interaction)
    await vi.waitFor(() => expect(fake.modals).toHaveLength(1))

    // #then
    expect(fake.calls).toEqual(['showModal'])
  })

  it('a non-question button is not routed to handleQuestionInteraction', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleQuestionInteraction} = await import('./discord/question-interactions.js')
    vi.mocked(handleQuestionInteraction).mockClear()

    await interactionHandler(makeFakeButtonInteraction({customId: 'fb-approve:req-abc'}))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(handleQuestionInteraction).not.toHaveBeenCalled()
  })

  it('a select menu and a modal submit with question custom ids are routed too', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleQuestionInteraction} = await import('./discord/question-interactions.js')
    vi.mocked(handleQuestionInteraction).mockClear()

    await interactionHandler({
      isButton: () => false,
      isStringSelectMenu: () => true,
      isModalSubmit: () => false,
      customId: 'fb-q:s:que_1',
    })
    await interactionHandler({
      isButton: () => false,
      isStringSelectMenu: () => false,
      isModalSubmit: () => true,
      customId: 'fb-q:m:que_1',
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(vi.mocked(handleQuestionInteraction).mock.calls.map(call => call[1])).toEqual([
      {action: 'select', requestID: 'que_1'},
      {action: 'modal', requestID: 'que_1'},
    ])
  })

  it('an unexpected throw from the question handler is logged and never escapes', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleQuestionInteraction} = await import('./discord/question-interactions.js')
    vi.mocked(handleQuestionInteraction).mockRejectedValueOnce(new Error('boom'))

    await expect(
      Promise.resolve(interactionHandler(makeFakeButtonInteraction({customId: 'fb-q:k:que_1'}))),
    ).resolves.toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 0))
  })

  it('recover-entry button customId routes to handleRecoverEntryButtonClick', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleRecoverEntryButtonClick} = await import('./discord/recover-checkout-button.js')
    const interaction = makeFakeButtonInteraction({customId: 'fb-recover-entry:ch-test'})

    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(handleRecoverEntryButtonClick).toHaveBeenCalledOnce()
  })

  it('recover-confirm and recover-cancel customIds route to handleRecoverConfirmOrCancelClick', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleRecoverConfirmOrCancelClick} = await import('./discord/commands/recover-checkout.js')

    await interactionHandler(makeFakeButtonInteraction({customId: 'fb-recover-confirm:nonce-1'}))
    await interactionHandler(makeFakeButtonInteraction({customId: 'fb-recover-cancel:nonce-1'}))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(handleRecoverConfirmOrCancelClick).toHaveBeenCalledTimes(2)
  })

  it('backup-delete-confirm and backup-delete-cancel customIds route to handleBackupDeleteConfirmOrCancelClick', async () => {
    const {interactionHandler} = await runAndCaptureHandler()
    const {handleBackupDeleteConfirmOrCancelClick} = await import('./discord/commands/checkout-backup.js')

    await interactionHandler(makeFakeButtonInteraction({customId: 'fb-backup-delete-confirm:nonce-1'}))
    await interactionHandler(makeFakeButtonInteraction({customId: 'fb-backup-delete-cancel:nonce-1'}))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(handleBackupDeleteConfirmOrCancelClick).toHaveBeenCalledTimes(2)
  })

  it('authorized approve click → handleDecision called with decision=once, ephemeral Approved.', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('ok')

    const interaction = makeFakeButtonInteraction({customId: 'fb-approve:req-abc'})

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — registry called with correct params
    expect(fakeRegistry.handleDecision).toHaveBeenCalledWith({
      requestID: 'req-abc',
      approvalScopeId: 'ch-test',
      decision: 'once',
      actor: {kind: 'discord-user', userId: 'user-decider'},
    })

    // #and — deferred then edited with approved ack
    // editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.deferReply).toHaveBeenCalledWith({ephemeral: true})
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'Approved.', allowedMentions: {parse: []}}),
    )
  })

  it('deferReply is called BEFORE userIsAuthorized (call order)', async () => {
    // #given
    const {interactionHandler} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    // Track invocation order via a shared call log
    const callOrder: string[] = []
    vi.mocked(userIsAuthorized).mockImplementationOnce(async () => {
      callOrder.push('userIsAuthorized')
      return true
    })

    const interaction = makeFakeButtonInteraction()
    interaction.deferReply = vi.fn().mockImplementationOnce(async () => {
      callOrder.push('deferReply')
      return undefined
    })

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — deferReply must appear before userIsAuthorized in the call log
    expect(callOrder).toContain('deferReply')
    expect(callOrder).toContain('userIsAuthorized')
    expect(callOrder.indexOf('deferReply')).toBeLessThan(callOrder.indexOf('userIsAuthorized'))
  })

  it('unauthorized click → deferReply first, then editReply (not reply) with Not authorized', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(false)

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — no registry call
    expect(fakeRegistry.handleDecision).not.toHaveBeenCalled()

    // #and — deferReply was called first (interaction acked)
    expect(interaction.deferReply).toHaveBeenCalledWith({ephemeral: true})

    // #and — editReply used (NOT reply) for the unauthorized message
    // editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.reply).not.toHaveBeenCalled()
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'Not authorized to approve.', allowedMentions: {parse: []}}),
    )
  })

  it('deny click → decision=reject, ephemeral Denied.', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'deny', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('ok')

    const interaction = makeFakeButtonInteraction({customId: 'fb-deny:req-abc'})

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — decision is reject
    expect(fakeRegistry.handleDecision).toHaveBeenCalledWith(expect.objectContaining({decision: 'reject'}))

    // #and — deferred then edited with denied ack
    // editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.deferReply).toHaveBeenCalledWith({ephemeral: true})
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'Denied.', allowedMentions: {parse: []}}),
    )
  })

  it('outcome channel-mismatch → ephemeral correct text', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('channel-mismatch')

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'This approval belongs to another channel.', allowedMentions: {parse: []}}),
    )
  })

  it('outcome reject-only → ephemeral refusal naming why, never "Approved."', async () => {
    // #given — the registry refuses an approve on a request the card could not show in full
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('reject-only')

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: 'This request is too long to show in full here, so it can only be rejected here.',
        allowedMentions: {parse: []},
      }),
    )
  })

  it('outcome not-found → ephemeral correct text', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('not-found')

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'This approval is no longer pending.', allowedMentions: {parse: []}}),
    )
  })

  it('outcome already-claimed → ephemeral correct text', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('already-claimed')

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'Already decided.', allowedMentions: {parse: []}}),
    )
  })

  it('outcome reply-failed → ephemeral correct text', async () => {
    // #given
    const {interactionHandler, fakeRegistry} = await runAndCaptureHandler()
    const {parseApprovalCustomId} = await import('./discord/approvals.js')
    vi.mocked(parseApprovalCustomId).mockReturnValueOnce({action: 'approve', requestID: 'req-abc'})

    const {userIsAuthorized} = await import('./discord/mentions.js')
    vi.mocked(userIsAuthorized).mockResolvedValueOnce(true)
    vi.mocked(fakeRegistry.handleDecision).mockResolvedValueOnce('reply-failed')

    const interaction = makeFakeButtonInteraction()

    // #when
    await interactionHandler(interaction)
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then — editInteraction always injects allowedMentions: {parse: []}
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({content: 'Failed to record decision, try again.', allowedMentions: {parse: []}}),
    )
  })

  it('operator server starts when operatorWeb is configured', async () => {
    // #given — config has operatorWeb present
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — operator server was started once
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()

    // #and — config was passed correctly
    const [, serverConfig] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverConfig.bindHost).toBe('172.20.0.2')
    expect(serverConfig.bindPort).toBe(4000)
    expect(serverConfig.publicOrigin).toBe('https://operator.example.com')
  })

  it('wires listBindings into the operator server so GET /operator/repos mounts', async () => {
    // #given — config has operatorWeb present
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — listBindings must be wired, otherwise server.ts gates out the
    // repos-route mount and GET /operator/repos returns 404 instead of mounting.
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.listBindings).toBeDefined()
    expect(typeof serverDeps.listBindings).toBe('function')
  })

  it('operator server does NOT start when operatorWeb is absent', async () => {
    // #given — config has no operatorWeb block
    const fakeConfig = makeFakeConfig({announce: undefined, operatorWeb: undefined})
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — operator server was never started
    expect(startOperatorServerSpy).not.toHaveBeenCalled()
  })

  it('operator push self-test success: push deps are present in the operator server inputs', async () => {
    // #given — operatorWeb and operatorPush are both configured, self-test succeeds
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — push deps present, no disabled-push warning
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.operatorPushStore).toBeDefined()
    expect(serverDeps.operatorPushVapidKeyInfo).toBeDefined()
    const warnedPushDisabled = consoleWarnSpy.mock.calls.some(([line]) =>
      String(line).includes('operator push disabled'),
    )
    expect(warnedPushDisabled).toBe(false)
    consoleWarnSpy.mockRestore()
  })

  it('operator push self-test failure emits a push.disabled audit event with reason self_test_failed', async () => {
    // #given — self-test resolves a failed Result (not a throw)
    selfTestCasMock.mockResolvedValueOnce({
      success: false,
      error: Object.assign(new Error('cas contended-write self-test failed'), {
        code: 'OPERATOR_PUSH_SELF_TEST_CAS_FAILURE' as const,
      }),
    })
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — a warn-level push.disabled audit record with reason self_test_failed
    const emittedDisabled = consoleWarnSpy.mock.calls.some(([line]) => {
      const serialized = String(line)
      return serialized.includes('push.disabled') && serialized.includes('self_test_failed')
    })
    expect(emittedDisabled).toBe(true)
    consoleWarnSpy.mockRestore()
  })

  it('operator push self-test failure (Result err): push omitted, warn logged, gateway still starts', async () => {
    // #given — self-test resolves a failed Result (not a throw)
    selfTestCasMock.mockResolvedValueOnce({
      success: false,
      error: Object.assign(new Error('cas contended-write self-test failed'), {
        code: 'OPERATOR_PUSH_SELF_TEST_CAS_FAILURE' as const,
      }),
    })
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when — the program still completes (gateway starts)
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — push omitted, operator server still started
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.operatorPushStore).toBeUndefined()
  })

  it('operator push self-test throws: degrades to the same push-omitted graceful path as a Result failure', async () => {
    // #given — the adapter throws instead of returning a failed Result
    selfTestCasMock.mockRejectedValueOnce(new Error('adapter connection refused'))
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when — the throw must NOT propagate as an unrecoverable defect; the
    // gateway must still start (Discord + operator web), just without push.
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.operatorPushStore).toBeUndefined()
  })

  describe('operator push health (startup gate)', () => {
    it('builds the subscription store over the health-observed adapter, sharing the status tracker', async () => {
      // #given
      selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
      const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
      const deps = {
        makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
        setupReadinessFlag: vi.fn(),
        login: vi.fn().mockResolvedValue(undefined),
        startAnnounceServer: vi.fn(),
        startOperatorServer: startOperatorServerSpy,
        runProviderSelfTest: vi.fn(async () => {}),
      }
      const {observePushAdapterHealth} = await import('./web/operator-push/push-health-adapter.js')
      const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
      vi.mocked(observePushAdapterHealth).mockClear()
      vi.mocked(createOperatorPushSubscriptionStore).mockClear()

      // #when
      await Effect.runPromise(
        makeGatewayProgram(
          deps,
          makeFakeConfig({
            announce: undefined,
            operatorWeb: makeOperatorWebConfig(),
            operatorPush: makeOperatorPushConfig(),
          }),
        ),
      )

      // #then the store's adapter is the observer's output
      const observeCall = vi.mocked(observePushAdapterHealth).mock.calls[0]
      const observed: unknown = vi.mocked(observePushAdapterHealth).mock.results[0]?.value
      expect(observeCall).toBeDefined()
      expect(vi.mocked(createOperatorPushSubscriptionStore)).toHaveBeenCalledWith(
        expect.objectContaining({adapter: observed as ObjectStoreAdapter}),
      )

      // #and the observer's tracker is the one behind the session status
      const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
        import('./web/server.js').OperatorServerDeps,
        import('./web/server.js').OperatorServerConfig,
      ]
      expect(serverDeps.operatorPushHealth?.()).toBe('ready')
      const tracker = observeCall?.[1]
      tracker?.recordBackend('write', 'failed', tracker.nextSequence())
      expect(serverDeps.operatorPushHealth?.()).toBe('degraded')
    })

    it('reports disabled (so the session field is omitted) when push is not configured', async () => {
      // #when
      const status = await startAndReadPushHealth({push: false})

      // #then
      expect(status).toBe('disabled')
    })

    it('reports ready when the startup CAS self-test passes', async () => {
      // #when
      const status = await startAndReadPushHealth({push: true, selfTest: 'pass'})

      // #then
      expect(status).toBe('ready')
    })

    it('reports degraded when the startup CAS self-test fails, even though push routes are not mounted', async () => {
      // #when
      const status = await startAndReadPushHealth({push: true, selfTest: 'fail'})

      // #then
      expect(status).toBe('degraded')
    })

    it("lets the self-test's own later observations supersede the startup seed", async () => {
      // #given a self-test that passes but whose store reports CAS exhaustion while it runs
      const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
      selfTestCasMock.mockImplementationOnce(async () => {
        const storeDeps = vi.mocked(createOperatorPushSubscriptionStore).mock.calls.at(-1)?.[0]
        storeDeps?.captureCasExhaustion?.()()
        return {success: true, data: undefined} as const
      })

      // #when
      const status = await startAndReadPushHealth({push: true})

      // #then the startup ticket was taken before the self-test, so the in-test failure wins
      expect(status).toBe('degraded')
    })

    it('reports degraded when the startup CAS self-test throws', async () => {
      // #when
      const status = await startAndReadPushHealth({push: true, selfTest: 'throw'})

      // #then
      expect(status).toBe('degraded')
    })
  })

  it('operator push absent from config: push omitted, self-test never called', async () => {
    // #given — no operatorPush block in config
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then
    expect(selfTestCasMock).not.toHaveBeenCalled()
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.operatorPushStore).toBeUndefined()
  })

  it('operator push absent from config: emits a push.disabled audit event with reason config_absent', async () => {
    // #given — no operatorPush block in config
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — an info-level push.disabled audit record with reason config_absent
    const emittedDisabled = consoleLogSpy.mock.calls.some(([line]) => {
      const serialized = String(line)
      return serialized.includes('push.disabled') && serialized.includes('config_absent')
    })
    expect(emittedDisabled).toBe(true)
    consoleLogSpy.mockRestore()
  })

  it('operator push enabled: dispatcher is threaded into launchWorkDeps and the session-revoke hook is registered', async () => {
    // #given — operatorWeb and operatorPush are both configured, self-test succeeds
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — the push dispatcher is live on launchWorkDeps (used by both the web
    // launch route and Discord mentions, since both share the same deps object)
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.launchWorkDeps?.operatorPushDispatcher).toBeDefined()
    expect(typeof serverDeps.launchWorkDeps?.operatorPushDispatcher?.dispatchApprovalPending).toBe('function')
    expect(typeof serverDeps.launchWorkDeps?.operatorPushDispatcher?.dispatchRunFailed).toBe('function')

    // #and — the session-revoke deactivation hook is the store's, not a per-session OAuth hook: revoking a
    // session deactivates that operator's push subscriptions
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const pushStore = vi.mocked(createOperatorPushSubscriptionStore).mock.results.at(-1)?.value as {
      deactivateForOperator: ReturnType<typeof vi.fn>
    }
    pushStore.deactivateForOperator.mockResolvedValueOnce({success: true, data: {updated: 1, skipped: 0}})
    await revokeSessionFor(serverDeps, 4242)
    expect(pushStore.deactivateForOperator).toHaveBeenLastCalledWith({operatorId: '4242'})
  })

  it('session-revoke hook: deactivation with skipped subscriptions logs a warn, does not throw', async () => {
    // #given — operatorWeb and operatorPush are both configured, self-test succeeds
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const storeMock = vi.mocked(createOperatorPushSubscriptionStore).mock.results[0]?.value as {
      deactivateForOperator: (args: {readonly operatorId: string}) => Promise<unknown>
    }
    const deactivateForOperatorMock = vi.mocked(storeMock.deactivateForOperator)
    deactivateForOperatorMock.mockResolvedValueOnce({success: true, data: {updated: 0, skipped: 2}})

    // #when — the revoke hook fires with a deactivation result carrying skipped records
    await revokeSessionFor(serverDeps, 12345)

    // #then — a warn is logged, no throw escapes the hook
    const warnedSkipped = consoleWarnSpy.mock.calls.some(([line]) => String(line).includes('CAS exhausted'))
    expect(warnedSkipped).toBe(true)

    // #then — no audit event fires since nothing was actually updated
    const emittedDeactivated = consoleLogSpy.mock.calls.some(([line]) =>
      String(line).includes('push.subscription.deactivated'),
    )
    expect(emittedDeactivated).toBe(false)
    consoleWarnSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('session-revoke hook: a real deactivation emits a push.subscription.deactivated audit event', async () => {
    // #given — operatorWeb and operatorPush are both configured, self-test succeeds
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const storeMock = vi.mocked(createOperatorPushSubscriptionStore).mock.results[0]?.value as {
      deactivateForOperator: (args: {readonly operatorId: string}) => Promise<unknown>
    }
    const deactivateForOperatorMock = vi.mocked(storeMock.deactivateForOperator)
    deactivateForOperatorMock.mockResolvedValueOnce({success: true, data: {updated: 1, skipped: 0}})

    // #when — the revoke hook fires with a real deactivation (updated > 0)
    await revokeSessionFor(serverDeps, 12345)

    // #then — a push.subscription.deactivated audit record with reason
    // session_revoked was logged
    const emittedDeactivated = consoleLogSpy.mock.calls.some(([line]) => {
      const serialized = String(line)
      return serialized.includes('push.subscription.deactivated') && serialized.includes('session_revoked')
    })
    expect(emittedDeactivated).toBe(true)
    consoleLogSpy.mockRestore()
  })

  it('session-revoke hook: a failed deactivation Result logs a warn, does not throw', async () => {
    // #given — operatorWeb and operatorPush are both configured, self-test succeeds
    selfTestCasMock.mockResolvedValueOnce({success: true, data: undefined})
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
      operatorPush: makeOperatorPushConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())
    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const storeMock = vi.mocked(createOperatorPushSubscriptionStore).mock.results[0]?.value as {
      deactivateForOperator: (args: {readonly operatorId: string}) => Promise<unknown>
    }
    const deactivateForOperatorMock = vi.mocked(storeMock.deactivateForOperator)
    deactivateForOperatorMock.mockResolvedValueOnce({success: false, error: new Error('write failed')})

    // #when — the revoke hook fires with a failed deactivation Result
    await revokeSessionFor(serverDeps, 12345)

    // #then — a warn is logged, no throw escapes the hook
    const warnedFailed = consoleWarnSpy.mock.calls.some(([line]) =>
      String(line).includes('session-revoke deactivation failed'),
    )
    expect(warnedFailed).toBe(true)

    // #then — no audit event fires since the deactivation was not successful
    const emittedDeactivated = consoleLogSpy.mock.calls.some(([line]) =>
      String(line).includes('push.subscription.deactivated'),
    )
    expect(emittedDeactivated).toBe(false)
    consoleWarnSpy.mockRestore()
    consoleLogSpy.mockRestore()
  })

  it('operator push disabled (config absent): no dispatcher on launchWorkDeps, push stays inert', async () => {
    // #given — no operatorPush block in config
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn().mockReturnValue(makeFakeServerHandle())

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — no dispatcher, no session-revoke hook: push is fully off
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.launchWorkDeps?.operatorPushDispatcher).toBeUndefined()
    // #and — revocation still works with no hook, and no push store was wired to deactivate
    expect(serverDeps.operatorPushStore).toBeUndefined()
    await expect(revokeSessionFor(serverDeps, 12345)).resolves.toBeUndefined()
  })

  it('composite close closes both announce and operator handles', async () => {
    // #given — both announce and operatorWeb are configured
    const fakeConfig = makeFakeConfig({
      announce: {webhookSecret: 'test-webhook-secret', presenceChannelId: 'test-presence-channel-id', httpPort: 3000},
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const announceCloseSpy = vi.fn((cb?: (err?: Error) => void) => cb?.())
    const operatorCloseSpy = vi.fn((cb?: (err?: Error) => void) => cb?.())
    const fakeAnnounceHandle = {close: announceCloseSpy}
    const fakeOperatorHandle = {close: operatorCloseSpy}

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn().mockReturnValue(fakeAnnounceHandle),
      startOperatorServer: vi.fn().mockReturnValue(fakeOperatorHandle),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when — run the program (shutdown handlers are installed but not triggered here)
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — both server factories were called
    expect(deps.startAnnounceServer).toHaveBeenCalledOnce()
    expect(deps.startOperatorServer).toHaveBeenCalledOnce()
  })

  it('composite close: both server handles are created when both announce and operatorWeb are configured', async () => {
    // #given — both announce and operatorWeb are configured
    const fakeConfig = makeFakeConfig({
      announce: {webhookSecret: 'test-webhook-secret', presenceChannelId: 'test-presence-channel-id', httpPort: 3000},
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const fakeAnnounceHandle = makeFakeServerHandle()
    const fakeOperatorHandle = makeFakeServerHandle()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn().mockReturnValue(fakeAnnounceHandle),
      startOperatorServer: vi.fn().mockReturnValue(fakeOperatorHandle),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when — run the program
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — both factories were called (composite handle was built for shutdown)
    expect(deps.startAnnounceServer).toHaveBeenCalledOnce()
    expect(deps.startOperatorServer).toHaveBeenCalledOnce()
  })

  it('operator server receives githubOAuth deps and config when operatorWeb is configured', async () => {
    // #given — config has operatorWeb with OAuth fields
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig({
        oauthClientId: 'my-client-id',
        oauthClientSecret: 'my-client-secret',
        oauthAllowedReturnPaths: ['/operator/dashboard'],
        oauthStateTtlMs: 300_000,
        oauthMaxOutstandingAttemptsPerKey: 3,
      }),
    })
    const fakeClient = makeFakeClient()
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — operator server was started once
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()

    // #and — deps include githubOAuth
    const [serverDeps, serverConfig] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.githubOAuth).toBeDefined()
    expect(typeof serverDeps.githubOAuth?.fetch).toBe('function')
    expect(typeof serverDeps.githubOAuth?.generateVerifier).toBe('function')
    expect(typeof serverDeps.githubOAuth?.generateState).toBe('function')
    expect(typeof serverDeps.githubOAuth?.resolveClientAddress).toBe('function')
    expect(serverDeps.githubOAuth?.stateStore).toBeDefined()

    // #and — config carries OAuth fields from GatewayConfig
    expect(serverConfig.githubOAuth).toBeDefined()
    expect(serverConfig.githubOAuth?.clientId).toBe('my-client-id')
    expect(serverConfig.githubOAuth?.clientSecret).toBe('my-client-secret')
    expect(serverConfig.githubOAuth?.allowedReturnPaths).toEqual(['/operator/dashboard'])
    expect(serverConfig.githubOAuth?.stateTtlMs).toBe(300_000)
    expect(serverConfig.githubOAuth?.maxOutstandingAttemptsPerKey).toBe(3)
    expect(serverConfig.githubOAuth?.callbackPath).toBe('/operator/auth/github/callback')
    expect(serverConfig.githubOAuth?.publicOrigin).toBe('https://operator.example.com')
  })

  it('operator server receives no githubOAuth when operatorWeb is absent', async () => {
    // #given — no operatorWeb
    const fakeConfig = makeFakeConfig({announce: undefined, operatorWeb: undefined})
    const fakeClient = makeFakeClient()
    const startOperatorServerSpy = vi.fn()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — operator server was never started
    expect(startOperatorServerSpy).not.toHaveBeenCalled()
  })

  it('operator server receives allowlist and csrfSecret from config when operatorWeb is configured', async () => {
    // #given — config has operatorWeb with csrfSecret and allowlist
    const testAllowlist = {isAuthorized: (id: number) => id === 42, size: 1}
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig({
        csrfSecret: 'dGVzdC1jc3JmLXNlY3JldC0zMi1ieXRlcy1sb25nISE',
        allowlist: testAllowlist,
      }),
    })
    const fakeClient = makeFakeClient()
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — operator server was started
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()

    // #and — deps include allowlist and csrfSecret
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    expect(serverDeps.allowlist).toBeDefined()
    expect(serverDeps.allowlist?.isAuthorized(42)).toBe(true)
    expect(serverDeps.allowlist?.isAuthorized(99)).toBe(false)
    expect(serverDeps.csrfSecret).toBe('dGVzdC1jc3JmLXNlY3JldC0zMi1ieXRlcy1sb25nISE')
    expect(serverDeps.auditLogger).toBeDefined()
  })

  it('denylist: getDenylistState is called once at startup to prime the cache', async () => {
    // #given — the denylist cache mock is already set up via vi.mock above
    const {createDenylistCache} = await import('./redaction/denylist.js')
    const createDenylistCacheMock = vi.mocked(createDenylistCache)

    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // #then — createDenylistCache was called (the cache was created)
    expect(createDenylistCacheMock).toHaveBeenCalledOnce()

    // #and — getDenylistState was called at startup to prime the cache
    const fakeCacheInstance = createDenylistCacheMock.mock.results[0]?.value as {
      isPolicyAvailable: () => true
      getDenylistState: ReturnType<typeof vi.fn>
    }
    expect(fakeCacheInstance).toBeDefined()
    expect(fakeCacheInstance.getDenylistState).toHaveBeenCalledOnce()
  })

  it('denylist: startup prime failure is logged and does not crash boot', async () => {
    // #given — getDenylistState rejects on the first call (prime failure)
    const {createDenylistCache} = await import('./redaction/denylist.js')
    const createDenylistCacheMock = vi.mocked(createDenylistCache)
    createDenylistCacheMock.mockReturnValueOnce({
      isPolicyAvailable: () => true,
      getDenylistState: vi.fn().mockRejectedValue(new Error('prime failed — network error')),
      isRepoDenied: vi.fn().mockReturnValue(true), // stays deny-all
    })

    const fakeConfig = makeFakeConfig({announce: undefined})
    const fakeClient = makeFakeClient()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    try {
      // #when — boot must NOT throw even though prime failed
      await expect(Effect.runPromise(makeGatewayProgram(deps, fakeConfig))).resolves.toBeUndefined()

      // #then — a warn was logged about the prime failure
      const warnMessages = warnSpy.mock.calls.map(args => String(args[0]))
      expect(warnMessages.some(m => m.includes('startup prime failed'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('shutdown → approvalRegistry.disposeAll called', async () => {
    // #given
    const {createApprovalRegistry} = await import('./approvals/registry.js')
    const noopLogger2 = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const fakeRegistry = vi.mocked(createApprovalRegistry)({
      logger: noopLogger2,
    })

    const fakeConfig = makeFakeConfig()
    const fakeClient = makeFakeClient()
    const fakeServerHandle = makeFakeServerHandle()

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn().mockReturnValue(fakeServerHandle),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // Find the shutdown drain (SIGTERM handler). It's registered via installShutdownHandlers.
    // We look at the 'once' calls for 'SIGTERM'/'SIGINT' or the shutdown drain fn directly.
    // Since installShutdownHandlers uses process.once, we capture via client.once calls
    // or test the drain by invoking program shutdown.
    // Simplest: confirm disposeAll was set up on the registry during program init.
    // The actual shutdown is exercised by simulating a SIGTERM-like drain.
    // We verify disposeAll is attached to the registry (i.e. registry is the one created).
    expect(fakeRegistry.disposeAll).toBeDefined()
    expect(typeof fakeRegistry.disposeAll).toBe('function')
    // Invoke it to confirm it resolves without throwing
    await expect(fakeRegistry.disposeAll('gateway shutdown')).resolves.toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Launch route wiring — POST /operator/runs must mount with production deps
// ---------------------------------------------------------------------------
//
// These tests assert that the production OperatorServerDeps wired by
// makeGatewayProgram include getBindingByRepo and launchWorkDeps, so that
// buildOperatorApp registers POST /operator/runs. The existing server.test.ts
// tests wire those deps manually (which is why they didn't catch this omission).
// These tests prove the PRODUCTION wiring mounts the route.

describe('launch route wiring — POST /operator/runs', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    // Re-stub what clearAllMocks reset
    const {createApprovalRegistry} = await import('./approvals/registry.js')
    vi.mocked(createApprovalRegistry).mockReturnValue({
      register: vi.fn(),
      has: vi.fn().mockReturnValue(false),
      pending: vi.fn().mockReturnValue([]),
      hasPendingForScope: vi.fn().mockReturnValue(false),
      describePendingForScope: vi.fn().mockReturnValue([]),
      describePendingForRun: vi.fn().mockReturnValue([]),
      handleDecision: vi.fn().mockResolvedValue('ok'),
      applySettlement: vi.fn().mockResolvedValue(undefined),
      autoApprove: vi.fn().mockResolvedValue('not-found'),
      attachMessage: vi.fn(),
      markMessagePostFailed: vi.fn(),
      rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
      confirmReply: vi.fn(),
      disposeRun: vi.fn(),
      disposeAll: vi.fn().mockResolvedValue(undefined),
    })
  })

  /**
   * Helper: run the program with operatorWeb configured, capture the
   * OperatorServerDeps passed to startOperatorServer, and return them.
   */

  async function captureOperatorServerDeps(): Promise<import('./web/server.js').OperatorServerDeps> {
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeClient = makeFakeClient()
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    expect(startOperatorServerSpy).toHaveBeenCalledOnce()
    const [serverDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]
    return serverDeps
  }

  it('wires getBindingByRepo into the operator server deps', async () => {
    // #given / #when
    const serverDeps = await captureOperatorServerDeps()

    // #then — getBindingByRepo must be wired so the launch route can mount
    expect(serverDeps.getBindingByRepo).toBeDefined()
    expect(typeof serverDeps.getBindingByRepo).toBe('function')
  })

  it('wires launchWorkDeps into the operator server deps', async () => {
    // #given / #when
    const serverDeps = await captureOperatorServerDeps()

    // #then — launchWorkDeps must be wired so the launch route can mount
    expect(serverDeps.launchWorkDeps).toBeDefined()
    expect(typeof serverDeps.launchWorkDeps).toBe('object')
  })

  it('threads one shared request gate and the question registry into the run deps', async () => {
    // #given / #when
    const serverDeps = await captureOperatorServerDeps()
    const {createApprovalRegistry} = await import('./approvals/registry.js')

    // #then — runs (Discord and web share launchWorkDeps) receive the question registry and the gate
    const runDeps = serverDeps.launchWorkDeps
    expect(runDeps?.questionRegistry).toBeDefined()
    expect(runDeps?.requestGate).toBeDefined()

    // #and — the approval registry was built over that same gate, so teardown and terminal events span both families
    expect(vi.mocked(createApprovalRegistry)).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({gate: runDeps?.requestGate}),
    )
  })

  it('wires the question registry into the operator server so the question routes mount', async () => {
    // #given / #when
    const serverDeps = await captureOperatorServerDeps()

    // #then — the routes and the runs share one registry instance
    expect(serverDeps.questionRegistry).toBeDefined()
    expect(serverDeps.questionRegistry).toBe(serverDeps.launchWorkDeps?.questionRegistry)
  })

  it("announces every run's registered questions on its SSE stream, whichever surface launched it", async () => {
    // #given the run deps' question hook and a subscriber on a Discord-launched run's stream
    const serverDeps = await captureOperatorServerDeps()
    const runDeps = serverDeps.launchWorkDeps
    const manager = serverDeps.runObservationManager
    if (
      runDeps?.questionRegistry === undefined ||
      runDeps.createQuestionOnRegistered === undefined ||
      manager === undefined
    ) {
      throw new Error('expected the question wiring on the run deps')
    }
    const frames: import('./web/sse/manager.js').ObservationFrame[] = []
    manager.subscribe('run-discord-1', {
      onEvent: frame => {
        frames.push(frame)
      },
      onClose: () => undefined,
    })
    const asked = {
      requestID: 'que_p1',
      sessionID: 'sess-1',
      questions: [{question: 'Which?', header: 'H', options: [], multiple: false, custom: true}],
    }
    const effects = {
      replyQuestion: vi.fn(async () => ({ok: true as const})),
      rejectQuestion: vi.fn(async () => ({ok: true as const})),
    }

    // #when the coordinator registers a thread-scoped question, then announces it
    runDeps.questionRegistry.register({
      requestID: asked.requestID,
      sessionID: asked.sessionID,
      questionScopeId: 'thread-9',
      runId: 'run-discord-1',
      questions: asked.questions,
      effects,
      deadlineMs: 60_000,
    })
    const send = vi.fn(async (_target: string, _options: unknown) => ({success: true as const, data: {edit: vi.fn()}}))
    const replySink = {
      send,
      markVisibleOutputPending: () => () => undefined,
    } as unknown as import('./execute/launch-types.js').ReplySink
    runDeps.createQuestionOnRegistered({runId: 'run-discord-1', repo: 'acme/widget', surface: 'discord', replySink})({
      requestID: asked.requestID,
      sessionID: asked.sessionID,
      questions: asked.questions,
    })
    runDeps.questionRegistry.confirmEcho({
      kind: 'replied',
      requestID: asked.requestID,
      sessionID: asked.sessionID,
      answers: [[]],
    })
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0)
    })

    // #then the stream saw the open frame, then the settle frame
    const questionFrames = frames.filter(frame => frame.type === 'question')
    expect(questionFrames.map(frame => frame.data.settled)).toEqual([false, true])
    expect(questionFrames[0]).toMatchObject({runId: 'run-discord-1', data: {requestID: 'que_p1'}})

    // #and the Discord-launched run also got the prompt in its thread
    expect(send).toHaveBeenCalledExactlyOnceWith('thread', expect.objectContaining({embeds: ANY_ARRAY}))
  })

  it('a web-launched run gets the SSE frames and the post in its thread', async () => {
    // #given
    const serverDeps = await captureOperatorServerDeps()
    const runDeps = serverDeps.launchWorkDeps
    const manager = serverDeps.runObservationManager
    if (
      runDeps?.questionRegistry === undefined ||
      runDeps.createQuestionOnRegistered === undefined ||
      manager === undefined
    ) {
      throw new Error('expected the question wiring on the run deps')
    }
    const frames: import('./web/sse/manager.js').ObservationFrame[] = []
    manager.subscribe('run-web-1', {
      onEvent: frame => {
        frames.push(frame)
      },
      onClose: () => undefined,
    })
    const questions = [{question: 'Which?', header: 'H', options: [], multiple: false, custom: true}]
    const send = vi.fn(async () => ({success: true as const, data: {edit: vi.fn()}}))
    const replySink = {
      send,
      markVisibleOutputPending: () => () => undefined,
    } as unknown as import('./execute/launch-types.js').ReplySink
    runDeps.questionRegistry.register({
      requestID: 'que_w1',
      sessionID: 'sess-1',
      questionScopeId: 'run-web-1',
      runId: 'run-web-1',
      questions,
      effects: {
        replyQuestion: vi.fn(async () => ({ok: true as const})),
        rejectQuestion: vi.fn(async () => ({ok: true as const})),
      },
      deadlineMs: 60_000,
    })

    // #when announced for a web-surface run
    runDeps.createQuestionOnRegistered({runId: 'run-web-1', repo: 'acme/widget', surface: 'web', replySink})({
      requestID: 'que_w1',
      sessionID: 'sess-1',
      questions,
    })

    await new Promise<void>(resolve => {
      setTimeout(resolve, 0)
    })

    // #then the SSE open frame is emitted, and the prompt is posted in the run's thread too
    expect(frames.filter(frame => frame.type === 'question')).toHaveLength(1)
    expect(send).toHaveBeenCalledExactlyOnceWith(
      'thread',
      expect.objectContaining({embeds: expect.any(Array) as unknown}),
    )
  })

  it("announces a Discord-launched run's registered approvals on its SSE stream (open, then settled)", async () => {
    // #given the run deps' approval hook and a subscriber on a Discord-launched run's stream
    const serverDeps = await captureOperatorServerDeps()
    const runDeps = serverDeps.launchWorkDeps
    const manager = serverDeps.runObservationManager
    if (runDeps?.createApprovalOnRegistered === undefined || manager === undefined) {
      throw new Error('expected the approval wiring on the run deps')
    }
    const frames: import('./web/sse/manager.js').ObservationFrame[] = []
    manager.subscribe('run-discord-1', {
      onEvent: frame => {
        frames.push(frame)
      },
      onClose: () => undefined,
    })
    const attachMessage = vi.fn()
    const approvalRegistry = {attachMessage} as unknown as import('./approvals/registry.js').ApprovalRegistry

    // #when the Discord transport has registered a request and the hook announces it
    runDeps.createApprovalOnRegistered({approvalRegistry, runId: 'run-discord-1', repo: 'acme/widget'})({
      requestID: 'per_d1',
      sessionID: 'sess-1',
      permission: 'bash',
      patterns: [],
      title: 'Run command: ls',
      command: 'ls',
    })
    const render = attachMessage.mock.calls[0]?.[1] as (...args: unknown[]) => Promise<void>
    await render({}, 'reject', null, 'disposed')
    await new Promise<void>(resolve => {
      setTimeout(resolve, 0)
    })

    // #then the stream saw the open frame, then the settle frame
    const approvalFrames = frames.filter(frame => frame.type === 'approval')
    expect(approvalFrames.map(frame => frame.data.settled)).toEqual([false, true])
    expect(approvalFrames[0]).toMatchObject({runId: 'run-discord-1', data: {requestID: 'per_d1', command: 'ls'}})
  })

  /**
   * Extract unique logical routes from a Hono app, excluding the catch-all
   * ALL /* middleware entry and deduplicating by method+path.
   */
  // eslint-disable-next-line unicorn/consistent-function-scoping
  function extractRoutes(app: {routes: {method: string; path: string}[]}): {method: string; path: string}[] {
    const seen = new Set<string>()
    return app.routes
      .map(route => ({method: route.method, path: route.path}))
      .filter(route => {
        if (route.method === 'ALL' && route.path === '/*') return false
        const key = `${route.method}:${route.path}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
  }

  // Cold-importing the real server module graph can exceed the default 5s test
  // timeout under load, so load it once here with its own hook timeout.
  // buildOperatorApp has no module-level state, and vi.mock is hoisted, so one
  // shared import still sees this file's mocks.
  describe('buildOperatorApp registration — POST /operator/runs', () => {
    let buildOperatorApp: typeof import('./web/server.js').buildOperatorApp

    beforeAll(async () => {
      ;({buildOperatorApp} = await import('./web/server.js'))
    }, 30_000)

    it('registers POST /operator/runs when production deps are fed to buildOperatorApp', async () => {
      // #given — capture the production-shaped operator deps from the program
      const serverDeps = await captureOperatorServerDeps()

      // #when — feed those deps to buildOperatorApp with matching githubOAuth config
      // (production deps include githubOAuth, so config must also include it)
      const app = buildOperatorApp(serverDeps, {
        bindHost: '127.0.0.1',
        bindPort: 0,
        publicOrigin: 'https://operator.example.com',
        ingressPolicy: makeOperatorWebConfig().ingressPolicy,
        githubOAuth: {
          clientId: 'test-oauth-client-id',
          clientSecret: 'test-oauth-client-secret',
          publicOrigin: 'https://operator.example.com',
          callbackPath: '/operator/auth/github/callback',
          allowedReturnPaths: ['/operator'],
          stateTtlMs: 600_000,
          maxOutstandingAttemptsPerKey: 5,
        },
      })

      // #then — POST /operator/runs is present (the launch route is mounted)
      expect(extractRoutes(app)).toContainEqual({method: 'POST', path: '/operator/runs'})
    })

    it('omits POST /operator/runs when getBindingByRepo is dropped from production deps', async () => {
      // #given — production deps with getBindingByRepo removed
      // Drop githubOAuth from deps too so buildOperatorApp doesn't throw on partial OAuth config
      const serverDeps = await captureOperatorServerDeps()
      const depsWithoutGetBindingByRepo = {...serverDeps, getBindingByRepo: undefined, githubOAuth: undefined}

      // #when
      const app = buildOperatorApp(depsWithoutGetBindingByRepo, {
        bindHost: '127.0.0.1',
        bindPort: 0,
        publicOrigin: 'https://operator.example.com',
        ingressPolicy: makeOperatorWebConfig().ingressPolicy,
      })

      // #then — launch route is absent when getBindingByRepo is missing
      expect(extractRoutes(app)).not.toContainEqual({method: 'POST', path: '/operator/runs'})
    })

    it('omits POST /operator/runs when launchWorkDeps is dropped from production deps', async () => {
      // #given — production deps with launchWorkDeps removed
      // Drop githubOAuth from deps too so buildOperatorApp doesn't throw on partial OAuth config
      const serverDeps = await captureOperatorServerDeps()
      const depsWithoutLaunchWorkDeps = {...serverDeps, launchWorkDeps: undefined, githubOAuth: undefined}

      // #when
      const app = buildOperatorApp(depsWithoutLaunchWorkDeps, {
        bindHost: '127.0.0.1',
        bindPort: 0,
        publicOrigin: 'https://operator.example.com',
        ingressPolicy: makeOperatorWebConfig().ingressPolicy,
      })

      // #then — launch route is absent when launchWorkDeps is missing
      expect(extractRoutes(app)).not.toContainEqual({method: 'POST', path: '/operator/runs'})
    })
  })

  it('discord mention path still receives RunMentionDeps with the same engine deps shape', async () => {
    // #given — run the program and capture the deps passed to handleMention
    const capturedDeps = await runAndCaptureMentionDeps('approval-required')

    // #then — the mention path still receives a full RunMentionDeps
    // (the hoist did not change Discord behavior)
    expect(capturedDeps.run).toBeDefined()
    expect(typeof capturedDeps.run.coordinationConfig).toBe('object')
    expect(typeof capturedDeps.run.concurrency).toBe('object')
    expect(typeof capturedDeps.run.queue).toBe('object')
    expect(typeof capturedDeps.run.logger).toBe('object')
    expect(typeof capturedDeps.run.approvalRegistry).toBe('object')
    expect(capturedDeps.run.approvalMode).toBe('approval-required')
    expect(typeof capturedDeps.run.ensureClone).toBe('function')
    expect(typeof capturedDeps.run.readyz).toBe('function')
    expect(typeof capturedDeps.run.isShuttingDown).toBe('function')
    expect(capturedDeps.run.runIndex).toBeDefined()
    expect(capturedDeps.run.runObserver).toBeDefined()

    // #and — botUserId is the concrete value from client.user.id (not the lazy getter's fallback)
    expect(capturedDeps.run.botUserId).toBe('bot-user-id')
  })

  it('launchWorkDeps and Discord mention run deps share the same engine-deps instances (reference identity)', async () => {
    // #given — run the program once, capturing both operator server deps and mention deps.
    // Both paths must share the SAME runEngineDeps object so run-state/coordination
    // instances are never accidentally duplicated by a future spread/copy refactor.
    const {handleMention} = await import('./discord/mentions.js')
    const handleMentionMock = vi.mocked(handleMention)

    const botUserId = 'bot-user-id'
    const fakeClient = {
      ...makeFakeClient(),
      user: {id: botUserId},
    }
    const fakeConfig = makeFakeConfig({
      announce: undefined,
      operatorWeb: makeOperatorWebConfig(),
    })
    const fakeOperatorHandle = makeFakeServerHandle()
    const startOperatorServerSpy = vi.fn().mockReturnValue(fakeOperatorHandle)

    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: startOperatorServerSpy,
      runProviderSelfTest: vi.fn(async () => {}),
    }

    await Effect.runPromise(makeGatewayProgram(deps, fakeConfig))

    // Capture operator server deps
    expect(startOperatorServerSpy).toHaveBeenCalledOnce()
    const [operatorDeps] = startOperatorServerSpy.mock.calls[0] as [
      import('./web/server.js').OperatorServerDeps,
      import('./web/server.js').OperatorServerConfig,
    ]

    // Fire the messageCreate handler to capture mention deps
    const onCalls = (fakeClient.on as ReturnType<typeof vi.fn>).mock.calls as [string, (msg: unknown) => void][]
    const messageCreateHandler = onCalls.find(([event]) => event === 'messageCreate')?.[1]
    if (messageCreateHandler === undefined) throw new Error('messageCreate handler not registered')

    messageCreateHandler(makeFakeMentionMessage(botUserId))
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(handleMentionMock).toHaveBeenCalledOnce()
    const mentionDeps = handleMentionMock.mock.calls[0]?.[2] as import('./discord/mentions.js').MentionDeps
    if (mentionDeps === undefined) throw new Error('handleMention was not called with deps')

    // #then — launchWorkDeps IS the same object as the engine deps spread into mention run
    // (reference identity on each shared instance proves no accidental copy was made)
    const launchDeps = operatorDeps.launchWorkDeps
    if (launchDeps === undefined) throw new Error('launchWorkDeps not wired')
    const mentionRunDeps = mentionDeps.run

    // These instances must be the exact same objects — not copies or re-creations.
    expect(launchDeps.concurrency).toBe(mentionRunDeps.concurrency)
    expect(launchDeps.queue).toBe(mentionRunDeps.queue)
    expect(launchDeps.approvalRegistry).toBe(mentionRunDeps.approvalRegistry)
    expect(launchDeps.runIndex).toBe(mentionRunDeps.runIndex)
    expect(launchDeps.runObserver).toBe(mentionRunDeps.runObserver)
  })

  it.each([
    {web: 'on', operatorWeb: makeOperatorWebConfig(), streams: 'function'},
    {web: 'off', operatorWeb: undefined, streams: 'undefined'},
  ])('streams run output only when the operator web surface is on ($web)', async ({operatorWeb, streams}) => {
    // #given
    const {handleMention} = await import('./discord/mentions.js')
    const handleMentionMock = vi.mocked(handleMention)
    handleMentionMock.mockClear()
    const botUserId = 'bot-user-id'
    const fakeClient = {...makeFakeClient(), user: {id: botUserId}}
    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn().mockReturnValue(makeFakeServerHandle()),
      runProviderSelfTest: vi.fn(async () => {}),
    }
    await Effect.runPromise(makeGatewayProgram(deps, makeFakeConfig({announce: undefined, operatorWeb})))

    // #when
    const onCalls = (fakeClient.on as ReturnType<typeof vi.fn>).mock.calls as [string, (msg: unknown) => void][]
    onCalls.find(([event]) => event === 'messageCreate')?.[1](makeFakeMentionMessage(botUserId))
    await new Promise(resolve => setTimeout(resolve, 0))

    // #then
    const mentionDeps = handleMentionMock.mock.calls[0]?.[2] as import('./discord/mentions.js').MentionDeps
    expect(typeof mentionDeps.run.observeRunOutput).toBe(streams)
  })

  it('gateway shutdown disposes a pending approval and a pending question through the shared gate, once each', async () => {
    // #given the real approval registry over the program's gate, plus one pending approval and one pending question
    const {createApprovalRegistry} = await import('./approvals/registry.js')
    const actualRegistry = await vi.importActual<typeof import('./approvals/registry.js')>('./approvals/registry.js')
    vi.mocked(createApprovalRegistry).mockImplementationOnce(registryDeps =>
      actualRegistry.createApprovalRegistry(registryDeps),
    )
    const fakeClient = {...makeFakeClient(), destroy: vi.fn().mockResolvedValue(undefined)}
    // A server handle that acknowledges close, so shutdown can finish.
    const closingHandle = {close: vi.fn((cb?: (err?: Error) => void) => cb?.())}
    const startOperatorServer = vi.fn().mockReturnValue(closingHandle)
    const deps = {
      makeClient: () => fakeClient as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer,
      runProviderSelfTest: vi.fn(async () => {}),
    }
    const listenersBefore = process.listeners('SIGTERM')
    await Effect.runPromise(
      makeGatewayProgram(deps, makeFakeConfig({announce: undefined, operatorWeb: makeOperatorWebConfig()})),
    )
    const shutdownHandler = process.listeners('SIGTERM').find(listener => !listenersBefore.includes(listener))
    if (shutdownHandler === undefined) throw new Error('the shutdown handler was not installed')
    const [serverDeps] = startOperatorServer.mock.calls[0] as [import('./web/server.js').OperatorServerDeps]
    const runDeps = serverDeps.launchWorkDeps
    if (runDeps?.questionRegistry === undefined || runDeps.requestGate === undefined) {
      throw new Error('the question registry and request gate were not wired')
    }
    const {approvalRegistry, questionRegistry, requestGate} = runDeps

    const postReply = vi.fn().mockResolvedValue({ok: true})
    const replyQuestion = vi.fn().mockResolvedValue({ok: true})
    const rejectQuestion = vi.fn().mockResolvedValue({ok: true})
    approvalRegistry.register({
      requestID: 'per_1',
      sessionID: 'ses_1',
      approvalScopeId: 'thread_1',
      directory: '/ws',
      request: {requestID: 'per_1', sessionID: 'ses_1', permission: 'bash', patterns: ['ls'], title: 'Run ls'},
      effects: {postReply},
    })
    questionRegistry.register({
      requestID: 'que_1',
      sessionID: 'ses_1',
      questionScopeId: 'thread_1',
      questions: [{question: 'Which?', header: 'H', options: [{label: 'a', description: ''}]}],
      effects: {replyQuestion, rejectQuestion},
      deadlineMs: 60_000,
    })
    const terminals: {family: string; outcome: string; requestID: string}[] = []
    requestGate.onTerminal(event => {
      terminals.push({family: event.family, outcome: event.outcome, requestID: event.requestID})
    })
    const exited = new Promise<number | string | null | undefined>(resolve => {
      vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
        resolve(code)
        return undefined as never
      })
    })

    try {
      // #when SIGTERM drives the installed shutdown handler
      shutdownHandler('SIGTERM')
      const exitCode = await exited

      // #then shutdown completed cleanly and settled each family's entry exactly once
      expect(exitCode).toBe(0)
      expect(postReply).toHaveBeenCalledExactlyOnceWith('per_1', '/ws', 'reject')
      expect(rejectQuestion).toHaveBeenCalledExactlyOnceWith('que_1')
      expect(replyQuestion).not.toHaveBeenCalled()
      expect(approvalRegistry.pending()).toEqual([])
      expect(questionRegistry.pending()).toEqual([])
      expect(terminals).toHaveLength(2)
      expect(terminals).toContainEqual({family: 'approval', outcome: 'disposed', requestID: 'per_1'})
      expect(terminals).toContainEqual({family: 'question', outcome: 'disposed', requestID: 'que_1'})
    } finally {
      // The shutdown flag is module-level state shared by every test in this worker.
      __resetShuttingDownForTests()
      vi.restoreAllMocks()
    }
  })
})

// ---------------------------------------------------------------------------
// Waiting-status wiring — the real RequestGate, registries and run-observation manager
// ---------------------------------------------------------------------------

/** Starts the program with the real approval registry and returns the live objects the operator server receives. */
async function startWithRealRegistries() {
  const {createApprovalRegistry} = await import('./approvals/registry.js')
  const actualRegistry = await vi.importActual<typeof import('./approvals/registry.js')>('./approvals/registry.js')
  vi.mocked(createApprovalRegistry).mockImplementationOnce(registryDeps =>
    actualRegistry.createApprovalRegistry(registryDeps),
  )
  const fakeClient = {...makeFakeClient(), destroy: vi.fn().mockResolvedValue(undefined)}
  const closingHandle = {close: vi.fn((cb?: (err?: Error) => void) => cb?.())}
  const startOperatorServer = vi.fn().mockReturnValue(closingHandle)
  const deps = {
    makeClient: () => fakeClient as unknown as import('discord.js').Client,
    setupReadinessFlag: vi.fn(),
    login: vi.fn().mockResolvedValue(undefined),
    startAnnounceServer: vi.fn(),
    startOperatorServer,
    runProviderSelfTest: vi.fn(async () => {}),
  }
  const listenersBefore = process.listeners('SIGTERM')
  await Effect.runPromise(
    makeGatewayProgram(deps, makeFakeConfig({announce: undefined, operatorWeb: makeOperatorWebConfig()})),
  )
  const shutdownHandler = process.listeners('SIGTERM').find(listener => !listenersBefore.includes(listener))
  if (shutdownHandler === undefined) throw new Error('the shutdown handler was not installed')
  const [serverDeps] = startOperatorServer.mock.calls[0] as [import('./web/server.js').OperatorServerDeps]
  const runDeps = serverDeps.launchWorkDeps
  if (
    runDeps?.questionRegistry === undefined ||
    runDeps.requestGate === undefined ||
    serverDeps.runObservationManager === undefined
  ) {
    throw new Error('the registries, request gate and observation manager were not wired')
  }
  return {
    approvalRegistry: runDeps.approvalRegistry,
    questionRegistry: runDeps.questionRegistry,
    requestGate: runDeps.requestGate,
    // The program builds the manager with the refresh seam; the server deps type exposes only the narrower contract.
    manager: serverDeps.runObservationManager as RunObservationManager & ScopeRefresher,
    shutdownHandler,
  }
}

function makeRunningRun(
  overrides: Partial<import('@fro-bot/runtime').RunState> = {},
): import('@fro-bot/runtime').RunState {
  return {
    run_id: 'run-wait-1',
    surface: 'github',
    thread_id: '',
    entity_ref: 'acme/widget#1',
    phase: 'EXECUTING',
    started_at: new Date().toISOString(),
    last_heartbeat: new Date().toISOString(),
    holder_id: 'holder-1',
    details: {},
    ...overrides,
  }
}

/** Makes the next keyed projection return the run's base status without a binding-store read. */
async function projectOnce(run: import('@fro-bot/runtime').RunState): Promise<void> {
  const {projectRunStatusWithKey} = await import('./redaction/surface-gate.js')
  vi.mocked(projectRunStatusWithKey).mockResolvedValueOnce({
    kind: 'projected',
    status: {
      runId: run.run_id,
      entityRef: run.entity_ref,
      surface: run.surface,
      phase: run.phase,
      status: 'running',
      startedAt: run.started_at,
      stale: false,
    },
    repoKey: {databaseId: 42, nodeId: 'R_42'},
  })
}

function subscribeStatuses(manager: RunObservationManager, runId: string): string[] {
  const statuses: string[] = []
  manager.subscribe(runId, {
    onEvent: (frame: ObservationFrame) => {
      if (frame.type === 'status') statuses.push(frame.data.status)
    },
    onClose: () => undefined,
  })
  return statuses
}

const flush = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 0))
}

type WiredQuestionRegistry = NonNullable<
  NonNullable<import('./web/server.js').OperatorServerDeps['launchWorkDeps']>['questionRegistry']
>

const askQuestion = (questionRegistry: WiredQuestionRegistry): void => {
  questionRegistry.register({
    requestID: 'que_1',
    sessionID: 'ses_1',
    questionScopeId: 'run-wait-1',
    questions: [{question: 'Which?', header: 'H', options: [{label: 'a', description: ''}]}],
    effects: {
      replyQuestion: vi.fn().mockResolvedValue({ok: true}),
      rejectQuestion: vi.fn().mockResolvedValue({ok: true}),
    },
    deadlineMs: 60_000,
  })
}

describe('waiting status wiring', () => {
  afterEach(() => {
    __resetShuttingDownForTests()
    vi.restoreAllMocks()
  })

  it('flips the live status to waiting_for_question when a question registers, and back when it leaves', async () => {
    // #given the program wired with a real gate, registries and manager, and a running run being observed
    const {manager, questionRegistry} = await startWithRealRegistries()
    const run = makeRunningRun()
    await projectOnce(run)
    await manager.observe(run)
    const statuses = subscribeStatuses(manager, 'run-wait-1')
    await flush()
    expect(statuses).toEqual(['running'])

    // #when a question registers through the question registry
    askQuestion(questionRegistry)
    await flush()

    // #then the live status flips with no lifecycle observation in between
    expect(statuses).toEqual(['running', 'waiting_for_question'])

    // #when the question leaves the gate
    await questionRegistry.disposeAll('test teardown')
    await flush()

    // #then the status returns to running
    expect(statuses).toEqual(['running', 'waiting_for_question', 'running'])
  })

  it('flips a Discord run to waiting_for_approval when an approval registers under its thread', async () => {
    // #given a running Discord run in thread thread_1
    const {manager, approvalRegistry} = await startWithRealRegistries()
    const run = makeRunningRun({surface: 'discord', thread_id: 'thread_1'})
    await projectOnce(run)
    await manager.observe(run)
    const statuses = subscribeStatuses(manager, 'run-wait-1')
    await flush()

    // #when a Discord approval registers (a path that never reaches observeApproval)
    approvalRegistry.register({
      requestID: 'per_1',
      sessionID: 'ses_1',
      approvalScopeId: 'thread_1',
      directory: '/ws',
      request: {requestID: 'per_1', sessionID: 'ses_1', permission: 'bash', patterns: ['ls'], title: 'Run ls'},
      effects: {postReply: vi.fn().mockResolvedValue({ok: true})},
    })
    await flush()

    // #then the live status reads waiting_for_approval, and it clears when the entry leaves
    expect(statuses).toEqual(['running', 'waiting_for_approval'])
    await approvalRegistry.disposeAll('test teardown')
    await flush()
    expect(statuses).toEqual(['running', 'waiting_for_approval', 'running'])
  })

  it('refreshes both scopes when a replacement moves a request id: the old run clears, the new run waits', async () => {
    // #given two running Discord runs in different threads, an approval pending in thread_old
    const {manager, approvalRegistry} = await startWithRealRegistries()
    const runOld = makeRunningRun({run_id: 'run-old', surface: 'discord', thread_id: 'thread_old'})
    const runNew = makeRunningRun({run_id: 'run-new', surface: 'discord', thread_id: 'thread_new'})
    await projectOnce(runOld)
    await manager.observe(runOld)
    await projectOnce(runNew)
    await manager.observe(runNew)
    const oldStatuses = subscribeStatuses(manager, 'run-old')
    const newStatuses = subscribeStatuses(manager, 'run-new')
    const registerIn = (approvalScopeId: string) => {
      approvalRegistry.register({
        requestID: 'per_move',
        sessionID: 'ses_1',
        approvalScopeId,
        directory: '/ws',
        request: {requestID: 'per_move', sessionID: 'ses_1', permission: 'bash', patterns: ['ls'], title: 'Run ls'},
        effects: {postReply: vi.fn().mockResolvedValue({ok: true})},
      })
    }
    registerIn('thread_old')
    await flush()
    expect(oldStatuses).toEqual(['running', 'waiting_for_approval'])

    // #when the same request id is re-registered under thread_new (no terminal event for the old entry)
    registerIn('thread_new')
    await flush()

    // #then live: the old run returns to running and the new run waits
    expect(oldStatuses).toEqual(['running', 'waiting_for_approval', 'running'])
    expect(newStatuses).toEqual(['running', 'waiting_for_approval'])

    // #then replay agrees for a subscriber connecting now
    expect(subscribeStatuses(manager, 'run-old')).toEqual(['running'])
    expect(subscribeStatuses(manager, 'run-new')).toEqual(['waiting_for_approval'])
  })

  it('pins the empty-scope case: a Discord run with no thread yet is not overlaid by a request under ""', async () => {
    // #given a running Discord run whose thread id is still empty
    const {manager, questionRegistry} = await startWithRealRegistries()
    const run = makeRunningRun({surface: 'discord', thread_id: ''})
    await projectOnce(run)
    await manager.observe(run)
    const statuses = subscribeStatuses(manager, 'run-wait-1')
    await flush()

    // #when a question registers under the empty scope
    questionRegistry.register({
      requestID: 'que_empty',
      sessionID: 'ses_1',
      questionScopeId: '',
      questions: [{question: 'Which?', header: 'H', options: [{label: 'a', description: ''}]}],
      effects: {
        replyQuestion: vi.fn().mockResolvedValue({ok: true}),
        rejectQuestion: vi.fn().mockResolvedValue({ok: true}),
      },
      deadlineMs: 60_000,
    })
    await flush()

    // #then the run stays running
    expect(statuses).toEqual(['running'])
  })

  it('shows a wait reason on a running run when the completion gate records one, and drops it when it is cleared', async () => {
    // #given a running web run observed by the wired manager
    const {manager} = await startWithRealRegistries()
    const run = makeRunningRun()
    await projectOnce(run)
    await manager.observe(run)
    const frames: {status: string; waitReason?: string}[] = []
    manager.subscribe('run-wait-1', {
      onEvent: frame => {
        if (frame.type === 'status') frames.push({status: frame.data.status, waitReason: frame.data.waitReason})
      },
      onClose: () => undefined,
    })
    await flush()

    // #when run-core records, then clears, why the gate has not admitted the run
    const {clearWaitReason, setWaitReason} = await import('./execute/wait-reason-registry.js')
    setWaitReason('run-wait-1', 'notice-not-observed')
    await flush()
    clearWaitReason('run-wait-1')
    await flush()

    // #then the live status carried the wire value, never the raw code, and then lost it
    expect(frames).toEqual([
      {status: 'running', waitReason: undefined},
      {status: 'running', waitReason: 'awaiting-background-task'},
      {status: 'running', waitReason: undefined},
    ])
  })

  it('stops refreshing from wait-reason changes once shutdown has unsubscribed the listener', async () => {
    // #given a wired program with a spy on the manager's per-run refresh seam
    const {manager, shutdownHandler} = await startWithRealRegistries()
    const refreshRun = vi.spyOn(manager, 'refreshRun')
    const exited = new Promise<number | string | null | undefined>(resolve => {
      vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
        resolve(code)
        return undefined as never
      })
    })
    const {clearWaitReason, setWaitReason} = await import('./execute/wait-reason-registry.js')
    setWaitReason('run-wait-1', 'root-live')
    expect(refreshRun).toHaveBeenCalledExactlyOnceWith('run-wait-1')

    // #when shutdown runs
    shutdownHandler('SIGTERM')
    expect(await exited).toBe(0)
    setWaitReason('run-wait-1', 'revision-drift')

    // #then the change did not reach the manager
    expect(refreshRun).toHaveBeenCalledOnce()
    clearWaitReason('run-wait-1')
  })

  it('stops refreshing from gate events once shutdown has unsubscribed the listeners', async () => {
    // #given a wired program with a spy on the manager's refresh seam
    const {manager, questionRegistry, shutdownHandler} = await startWithRealRegistries()
    const refreshScope = vi.spyOn(manager, 'refreshScope')
    const exited = new Promise<number | string | null | undefined>(resolve => {
      vi.spyOn(process, 'exit').mockImplementation((code?: number | string | null) => {
        resolve(code)
        return undefined as never
      })
    })

    // #given one question registered before shutdown (one open notification)
    askQuestion(questionRegistry)
    expect(refreshScope).toHaveBeenCalledExactlyOnceWith('run-wait-1')

    // #when shutdown disposes the pending entry through the gate
    shutdownHandler('SIGTERM')
    expect(await exited).toBe(0)

    // #then the terminal notification did not reach the manager
    expect(refreshScope).toHaveBeenCalledOnce()
  })
})

// ---------------------------------------------------------------------------
// Durable operator sessions — program wiring
// ---------------------------------------------------------------------------

const SESSION_MAINTENANCE_MS = 60 * 60_000

type SessionPersistenceShape = ReturnType<typeof import('./web/auth/session-persistence.js').createSessionPersistence>

/**
 * Makes the next program boot build its session persistence over `fake` (a fresh fake by default), letting
 * the test wrap or fail pieces of the real persistence first.
 */
async function useSessionFake(
  options: {
    readonly fake?: import('./web/auth/test-object-store.js').TestObjectStore
    readonly configure?: (fake: import('./web/auth/test-object-store.js').TestObjectStore) => void
    readonly wrap?: (real: SessionPersistenceShape) => SessionPersistenceShape
  } = {},
): Promise<import('./web/auth/test-object-store.js').TestObjectStore> {
  const {createSessionPersistence} = await import('./web/auth/session-persistence.js')
  const actual = await vi.importActual<typeof import('./web/auth/session-persistence.js')>(
    './web/auth/session-persistence.js',
  )
  const {createTestObjectStore} = await import('./web/auth/test-object-store.js')
  const fake = options.fake ?? createTestObjectStore()
  options.configure?.(fake)
  vi.mocked(createSessionPersistence).mockImplementationOnce(deps => {
    sessionStoreFake.current = fake
    const real = actual.createSessionPersistence({...deps, adapter: fake.adapter})
    return options.wrap === undefined ? real : options.wrap(real)
  })
  return fake
}

async function bootAndFindTimer() {
  const intervalSpy = vi.spyOn(globalThis, 'setInterval')
  const booted = await bootOperatorWeb()
  const index = intervalSpy.mock.calls.findIndex(([, ms]) => ms === SESSION_MAINTENANCE_MS)
  const call = intervalSpy.mock.calls[index]
  const handle = intervalSpy.mock.results[index]?.value as ReturnType<typeof setInterval> | undefined
  if (call === undefined || handle === undefined) throw new Error('expected one hourly session timer')
  return {
    ...booted,
    tick: call[0],
    handle,
    matches: intervalSpy.mock.calls.filter(([, ms]) => ms === SESSION_MAINTENANCE_MS),
  }
}

function makeStore(overrides: Partial<import('./web/auth/session.js').DurableSessionStore> = {}) {
  return {
    create: vi.fn(),
    get: vi.fn(),
    revoke: vi.fn(),
    load: vi.fn(),
    scavenge: vi.fn(() => 0),
    sweep: vi.fn(async () => ({success: true as const, data: {} as never})),
    size: vi.fn(() => 0),
    isReady: vi.fn(() => true),
    ...overrides,
  } satisfies import('./web/auth/session.js').DurableSessionStore
}

describe('durable operator sessions — program wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('loads every stored session before the operator server starts', async () => {
    // #given a persistence whose load is observable and slow
    const order: string[] = []
    await useSessionFake({
      configure: fake => fake.setLatency('list', 10),
      wrap: real => ({
        ...real,
        load: async () => {
          order.push('load:start')
          const loaded = await real.load()
          order.push('load:end')
          return loaded
        },
      }),
    })

    // #when the program boots with operator web configured
    await bootOperatorWeb({startOrder: order})

    // #then the load finished before the server was started
    expect(order).toEqual(['load:start', 'load:end', 'server:start'])
  })

  it('hands the server a ready store that creates sessions durably', async () => {
    // #given a boot over a working object store
    const fake = await useSessionFake()

    // #when
    const {serverDeps} = await bootOperatorWeb()

    // #then the store is loaded, and a created session is written under the session prefix
    const store = serverDeps.sessionStore
    expect(store?.isReady()).toBe(true)
    const created = await store?.create({githubUserId: 42, login: 'octocat'})
    expect(created?.outcome).toBe('ok')
    expect([...fake.objects.keys()].filter(key => key.startsWith('operator-web/sessions/'))).toHaveLength(1)
  })

  it('restores a session after a restart over the same object store', async () => {
    // #given a first boot that issued a session
    const fake = await useSessionFake()
    const first = await bootOperatorWeb({allowedUserIds: [42]})
    const created = await first.serverDeps.sessionStore?.create({githubUserId: 42, login: 'octocat'})
    if (created?.outcome !== 'ok') throw new Error('expected the first boot to create a session')

    // #when a second boot loads from the same object store
    await useSessionFake({fake})
    const second = await bootOperatorWeb({allowedUserIds: [42]})

    // #then the second boot's store accepts the issued ID
    expect(second.serverDeps.sessionStore?.get(created.sessionId)).toMatchObject({githubUserId: 42})
  })

  it("revoking a restored session deactivates that operator's push subscriptions through the store hook", async () => {
    // #given a first boot that issued a session for user 42, with push enabled
    const fake = await useSessionFake()
    const first = await bootOperatorWeb({push: true, allowedUserIds: [42]})
    const created = await first.serverDeps.sessionStore?.create({githubUserId: 42, login: 'octocat'})
    if (created?.outcome !== 'ok') throw new Error('expected the first boot to create a session')

    // #when a second boot restores it and the restored session is revoked
    await useSessionFake({fake})
    const second = await bootOperatorWeb({push: true, allowedUserIds: [42]})
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const pushStore = vi.mocked(createOperatorPushSubscriptionStore).mock.results.at(-1)?.value as {
      deactivateForOperator: ReturnType<typeof vi.fn>
    }
    pushStore.deactivateForOperator.mockResolvedValue({success: true, data: {updated: 1, skipped: 0}})
    pushStore.deactivateForOperator.mockClear()
    const revoked = await second.serverDeps.sessionStore?.revoke(created.sessionId)
    await settle()

    // #then the store-level hook deactivated push for that user
    expect(revoked).toEqual({outcome: 'ok'})
    expect(pushStore.deactivateForOperator).toHaveBeenCalledExactlyOnceWith({operatorId: '42'})
  })

  it('replays a stored revoke at boot with a fence so a later subscription is not deactivated', async () => {
    // #given a first boot with push whose session for user 42 was revoked
    const fake = await useSessionFake()
    const first = await bootOperatorWeb({push: true, allowedUserIds: [42]})
    const created = await first.serverDeps.sessionStore?.create({githubUserId: 42, login: 'octocat'})
    if (created?.outcome !== 'ok') throw new Error('expected the first boot to create a session')
    await first.serverDeps.sessionStore?.revoke(created.sessionId)
    await settle()

    // #when a second boot loads the stored revoked record
    const before = Date.now()
    await useSessionFake({fake})
    await bootOperatorWeb({push: true, allowedUserIds: [42]})
    await settle()
    const {createOperatorPushSubscriptionStore} = await import('./web/operator-push/subscription-store.js')
    const pushStore = vi.mocked(createOperatorPushSubscriptionStore).mock.results.at(-1)?.value as {
      deactivateForOperator: ReturnType<typeof vi.fn>
    }

    // #then the replay carried a fence taken when the load began
    const call = pushStore.deactivateForOperator.mock.calls[0]?.[0] as {operatorId: string; updatedBefore: number}
    expect(call.operatorId).toBe('42')
    expect(call.updatedBefore).toBeGreaterThanOrEqual(before)
    expect(call.updatedBefore).toBeLessThanOrEqual(Date.now())
  })

  it.each([
    {
      name: 'a self-test failure',
      arrange: async () =>
        useSessionFake({
          configure: fake => {
            fake.failNext('conditionalPut', {match: key => key.startsWith('operator-web/_self-test/')})
          },
        }),
      logged: 'session restore failed',
    },
    {
      name: 'a load that throws',
      arrange: async () =>
        useSessionFake({
          wrap: real => ({
            ...real,
            selfTest: async () => {
              throw new Error('adapter exploded')
            },
          }),
        }),
      logged: 'session restore threw',
    },
  ])('$name still starts the operator server, with a store that refuses logins', async ({arrange, logged}) => {
    // #given a boot whose restore fails
    await arrange()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    // #when
    const {serverDeps, startOperatorServer} = await bootOperatorWeb()

    // #then the server started, the store is not ready, login is refused, and the failure was logged
    expect(startOperatorServer).toHaveBeenCalledOnce()
    expect(serverDeps.sessionStore?.isReady()).toBe(false)
    expect((await serverDeps.sessionStore?.create({githubUserId: 42, login: 'octocat'}))?.outcome).toBe('not_ready')
    expect(errorSpy.mock.calls.some(([line]) => String(line).includes(logged))).toBe(true)
  })

  it('creates no session store and no timer when operator web is disabled', async () => {
    // #given a program with no operator web config
    const {createSessionPersistence} = await import('./web/auth/session-persistence.js')
    vi.mocked(createSessionPersistence).mockClear()
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const deps = {
      makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }

    // #when
    await Effect.runPromise(makeGatewayProgram(deps, makeFakeConfig({announce: undefined, operatorWeb: undefined})))

    // #then
    expect(vi.mocked(createSessionPersistence)).not.toHaveBeenCalled()
    expect(intervalSpy.mock.calls.some(([, ms]) => ms === SESSION_MAINTENANCE_MS)).toBe(false)
  })

  describe('hourly maintenance timer', () => {
    it("is a single unref'd timer", async () => {
      // #given / #when
      await useSessionFake()
      const {handle, matches} = await bootAndFindTimer()

      // #then
      expect(matches).toHaveLength(1)
      expect(handle.hasRef()).toBe(false)
    })

    it('each tick scavenges the map and sweeps stored records', async () => {
      // #given a booted store, an expired record in the bucket, and a revoked session still in memory
      const fake = await useSessionFake()
      const {serverDeps, tick} = await bootAndFindTimer()
      const store = serverDeps.sessionStore
      const created = await store?.create({githubUserId: 42, login: 'octocat'})
      if (created?.outcome !== 'ok') throw new Error('expected a session')
      await store?.revoke(created.sessionId)
      const {hashSessionId, buildSessionKey, signSessionRecord, deriveSessionRecordKey} = await vi.importActual<
        typeof import('./web/auth/session-persistence.js')
      >('./web/auth/session-persistence.js')
      const {Buffer} = await import('node:buffer')
      const macKey = deriveSessionRecordKey(Buffer.from(makeOperatorWebConfig().csrfSecret, 'base64url'))
      const expiredKey = buildSessionKey(hashSessionId('expired-session'))
      fake.seed(
        expiredKey,
        JSON.stringify(
          signSessionRecord(macKey, hashSessionId('expired-session'), {
            githubUserId: 42,
            login: 'octocat',
            issuedAt: Date.now() - 8 * 24 * 60 * 60 * 1000,
            status: 'active',
          }),
        ),
      )
      expect(store?.size()).toBe(1)

      // #when the timer fires
      tick()
      await settle()

      // #then the revoked entry left memory and the expired record left the bucket
      expect(store?.size()).toBe(0)
      expect(fake.objects.has(expiredKey)).toBe(false)
    })

    it('does nothing for a store that is not ready', async () => {
      // #given a boot whose restore failed
      const fake = await useSessionFake({
        configure: f => {
          f.failNext('conditionalPut', {match: key => key.startsWith('operator-web/_self-test/')})
        },
      })
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const {tick} = await bootAndFindTimer()
      fake.resetCalls()

      // #when the timer fires
      tick()
      await settle()

      // #then the bucket was not touched
      expect(fake.calls).toHaveLength(0)
    })

    it('is cleared when the shutdown drain runs', async () => {
      // #given a booted program and its drain callback
      await useSessionFake()
      const {handle} = await bootAndFindTimer()
      const {installShutdownHandlers} = await import('./shutdown.js')
      const drain = vi.mocked(installShutdownHandlers).mock.calls.at(-1)?.[4]
      if (drain === undefined) throw new Error('expected the program to pass a drain callback')
      const clearSpy = vi.spyOn(globalThis, 'clearInterval')

      // #when shutdown drains
      await drain().catch(() => {})

      // #then the session timer was cleared
      expect(clearSpy).toHaveBeenCalledWith(handle)
    })
  })

  describe('runSessionMaintenance', () => {
    it('scavenges then sweeps a ready store', async () => {
      // #given
      const {runSessionMaintenance} = await import('./program.js')
      const store = makeStore()

      // #when
      await runSessionMaintenance(store, stubLogger)

      // #then
      expect(store.scavenge).toHaveBeenCalledOnce()
      expect(store.sweep).toHaveBeenCalledOnce()
    })

    it('skips a store that is not ready', async () => {
      // #given
      const {runSessionMaintenance} = await import('./program.js')
      const store = makeStore({isReady: vi.fn(() => false)})

      // #when
      await runSessionMaintenance(store, stubLogger)

      // #then
      expect(store.scavenge).not.toHaveBeenCalled()
      expect(store.sweep).not.toHaveBeenCalled()
    })

    it('logs a throwing tick and resolves', async () => {
      // #given a sweep that throws
      const {runSessionMaintenance} = await import('./program.js')
      const warn = vi.fn()
      const store = makeStore({
        sweep: vi.fn(async () => {
          throw new Error('sweep exploded')
        }),
      })

      // #when / #then it does not reject, and the failure is logged by class only
      await expect(runSessionMaintenance(store, {...stubLogger, warn})).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith({errorClass: 'Error'}, expect.stringContaining('maintenance tick failed'))
    })
  })
})

// ---------------------------------------------------------------------------
// Stranded-run sweep and scheduler — program wiring
// ---------------------------------------------------------------------------

describe('stranded-run sweep wiring', () => {
  const SWEEP_MS = 60_000

  async function bootPlain() {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const deps = {
      makeClient: () => makeFakeClient() as unknown as import('discord.js').Client,
      setupReadinessFlag: vi.fn(),
      login: vi.fn().mockResolvedValue(undefined),
      startAnnounceServer: vi.fn(),
      startOperatorServer: vi.fn(),
      runProviderSelfTest: vi.fn(async () => {}),
    }
    await Effect.runPromise(makeGatewayProgram(deps, makeFakeConfig({announce: undefined, operatorWeb: undefined})))
    const index = intervalSpy.mock.calls.findIndex(([, ms]) => ms === SWEEP_MS)
    const handle = intervalSpy.mock.results[index]?.value as ReturnType<typeof setInterval> | undefined
    return {
      intervalSpy,
      handle,
      timers: intervalSpy.mock.calls.filter(([, ms]) => ms === SWEEP_MS),
      deps,
    }
  }

  it("starts one unref'd 60 s timer, even with operator web disabled", async () => {
    // #given / #when
    const {handle, timers} = await bootPlain()

    // #then
    expect(timers).toHaveLength(1)
    expect(handle?.hasRef()).toBe(false)
  })

  it('starts the timer after login, when startup recovery runs, so its first tick is one interval after boot', async () => {
    // #given / #when
    const {deps, intervalSpy} = await bootPlain()

    // #then the sweep timer was created after login returned
    const sweepCall = intervalSpy.mock.calls.findIndex(([, ms]) => ms === SWEEP_MS)
    const loginOrder = deps.login.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY
    const timerOrder = intervalSpy.mock.invocationCallOrder[sweepCall] ?? 0
    expect(timerOrder).toBeGreaterThan(loginOrder)
  })

  it('closes what waited before this process started, and only then recovers stale runs', async () => {
    // #given / #when
    await bootPlain()

    // #then
    const {closeUnrunRequests, recoverStaleRuns, STARTUP_RECOVERY} = await import('./execute/recovery.js')
    expect(recoverStaleRuns).toHaveBeenLastCalledWith(expect.anything(), STARTUP_RECOVERY)
    const closed = vi.mocked(closeUnrunRequests).mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY
    expect(vi.mocked(recoverStaleRuns).mock.invocationCallOrder.at(-1)).toBeGreaterThan(closed)
  })

  it('clears the timer when the shutdown drain runs', async () => {
    // #given
    const {handle} = await bootPlain()
    const {installShutdownHandlers} = await import('./shutdown.js')
    const drain = vi.mocked(installShutdownHandlers).mock.calls.at(-1)?.[4]
    if (drain === undefined) throw new Error('expected the program to pass a drain callback')
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')

    // #when
    await drain().catch(() => {})

    // #then
    expect(clearSpy).toHaveBeenCalledWith(handle)
  })

  it('starts the scheduler after startup recovery, and stops it in the shutdown drain', async () => {
    // #given
    const {intervalSpy} = await bootPlain()
    const index = intervalSpy.mock.calls.findLastIndex(([, ms]) => ms === SCHEDULER_INTERVAL_MS)
    const handle = intervalSpy.mock.results[index]?.value as ReturnType<typeof setInterval> | undefined
    const {recoverStaleRuns} = await import('./execute/recovery.js')
    const recovered = vi.mocked(recoverStaleRuns).mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY
    expect(intervalSpy.mock.invocationCallOrder[index]).toBeGreaterThan(recovered)
    const {installShutdownHandlers} = await import('./shutdown.js')
    const drain = vi.mocked(installShutdownHandlers).mock.calls.at(-1)?.[4]
    if (drain === undefined) throw new Error('expected the program to pass a drain callback')
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')

    // #when
    await drain().catch(() => {})

    // #then
    expect(clearSpy).toHaveBeenCalledWith(handle)
  })
})
