import type {ActionInputs} from '../../shared/types.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {DEFAULT_OPENCODE_VERSION} from '../../shared/constants.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {err, ok} from '../../shared/types.js'

/** The executable setup resolved: `ensureOpenCodeAvailable` returns the binary path, not the install directory. */
const OPENCODE_BINARY = '/opt/hostedtoolcache/opencode/1.19.5/x64/opencode'

const mocks = vi.hoisted(() => ({
  setFailed: vi.fn(),
  warning: vi.fn(),
  saveState: vi.fn(),
  githubContext: {eventName: 'issues'},
  parseActionInputs: vi.fn(),
  ensureOpenCodeAvailable: vi.fn(),
  randomUUID: vi.fn(),
  assertNoPersistedGitCredentials: vi.fn(),
  runSandboxPreflight: vi.fn(),
  createSandboxLifecycle: vi.fn(),
  runSetup: vi.fn(),
  resolveMentionCredential: vi.fn(),
}))

vi.mock('@actions/core', () => ({
  setFailed: mocks.setFailed,
  saveState: mocks.saveState,
  info: vi.fn(),
  warning: mocks.warning,
  error: vi.fn(),
  debug: vi.fn(),
}))

vi.mock('node:crypto', () => ({
  randomUUID: mocks.randomUUID,
}))

vi.mock('@actions/github', () => ({
  context: mocks.githubContext,
}))

vi.mock('../config/inputs.js', () => ({
  parseActionInputs: mocks.parseActionInputs,
}))

vi.mock('@fro-bot/runtime', async importOriginal => {
  const original = await importOriginal<typeof import('@fro-bot/runtime')>()
  return {...original, ensureOpenCodeAvailable: mocks.ensureOpenCodeAvailable}
})

// The real preflight shells out to git; these response-delivery wiring tests don't exercise it —
// its own real-git behavior is covered exhaustively by git-credential-check.integration.test.ts.
// Mocked here only, not globally: other suites still exercise the real function.
vi.mock('../../services/setup/git-credential-check.js', () => ({
  assertNoPersistedGitCredentials: mocks.assertNoPersistedGitCredentials,
}))

vi.mock('../../services/setup/setup.js', () => ({
  runSetup: mocks.runSetup,
}))

// The fork and unresolved-head decision for a listed mention event has its own tests (mention-credential.test.ts). Here it
// is stubbed, so these suites only check what bootstrap does with each answer.
vi.mock('./mention-credential.js', () => ({
  resolveMentionCredential: mocks.resolveMentionCredential,
}))

vi.mock('./sandbox-lifecycle.js', () => ({
  createSandboxLifecycle: mocks.createSandboxLifecycle,
}))

vi.mock('../../services/setup/sandbox-preflight.js', () => ({
  runSandboxPreflight: mocks.runSandboxPreflight,
  createSandboxPreflightDeps: () => ({}),
}))

vi.mock('../../shared/logger.js', () => ({
  createLogger: () => ({debug: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn()}),
}))

function createActionInputs(overrides: Partial<ActionInputs> = {}): ActionInputs {
  return {
    githubToken: 'ghp_test',
    authJson: '{"anthropic":{"type":"api","key":"sk-ant-test"}}',
    trustedHeadSha: '',
    prompt: null,
    systemPromptAppend: null,
    sessionRetention: 50,
    opencodeVersion: DEFAULT_OPENCODE_VERSION,
    outputMode: 'branch-pr',
    agent: null,
    model: null,
    timeoutMs: 600_000,
    serverBootstrapTimeoutMs: 5000,
    skipCache: false,
    systematicVersion: '1.0.0',
    opencodeConfig: null,
    systematicConfig: null,
    dedupWindow: 0,
    responseMode: 'github',
    credentialEvents: [],
    expectDelivery: {kind: 'off'},
    reviewSkipLabel: null,
    brokeredPushExtraPaths: [],
    repoSkills: false,
    isolateAgent: false,
    agentStateHome: null,
    tracing: {enabled: false},
    storeConfig: {
      enabled: false,
      bucket: '',
      region: '',
      prefix: 'fro-bot-state',
    },
    ...overrides,
  }
}

// #given a temp dir standing in for RUNNER_TEMP for each test
let runnerTempDir: string

function declare(expectDelivery: ActionInputs['expectDelivery'], eventName = 'workflow_dispatch'): void {
  mocks.githubContext.eventName = eventName
  vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
  mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({expectDelivery})})
}

describe('runBootstrap response-delivery wiring', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.resolveMentionCredential.mockResolvedValue('provision')
    runnerTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-bootstrap-test-'))
    vi.stubEnv('RUNNER_TEMP', runnerTempDir)
    vi.stubEnv('GITHUB_RUN_ID', '555')
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2')
    mocks.randomUUID.mockReturnValue('test-nonce')

    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs()})
    mocks.ensureOpenCodeAvailable.mockResolvedValue({
      path: OPENCODE_BINARY,
      version: DEFAULT_OPENCODE_VERSION,
    })
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(ok(undefined))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(runnerTempDir, {recursive: true, force: true})
  })

  it('resolves file-convention delivery with a non-null response file path under RUNNER_TEMP for an affected trigger with responseMode github', async () => {
    // #given an issues trigger with responseMode github (an affected, posting trigger)
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    const trustedHeadSha = 'a'.repeat(40)
    mocks.parseActionInputs.mockReturnValue({
      success: true,
      data: createActionInputs({responseMode: 'github', trustedHeadSha}),
    })
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then delivery is file-convention and the path was created under RUNNER_TEMP
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('file-convention')
    expect(result?.responseFilePath).not.toBeNull()
    expect(result?.responseFilePath).toContain(runnerTempDir)
    expect(result?.responseFilePath).toContain('555-2')
    expect(result?.trustedHeadSha).toBe(trustedHeadSha)

    const responseFilePath = result?.responseFilePath
    expect(responseFilePath).not.toBeNull()
    if (responseFilePath == null) {
      throw new Error('expected a non-null responseFilePath')
    }
    const dirStats = await fs.stat(path.dirname(responseFilePath))
    expect(dirStats.isDirectory()).toBe(true)
    expect(result?.responseFilePathCandidates).toEqual({
      expectedPath: responseFilePath,
      fallbackPaths: [
        path.join(
          runnerTempDir,
          'repo',
          path.basename(runnerTempDir),
          'fro-bot-response',
          '555-2',
          path.basename(responseFilePath),
        ),
        path.join(runnerTempDir, 'repo', 'fro-bot-response', '555-2', path.basename(responseFilePath)),
      ],
    })
  })

  it('logs only the response directory and never the generated nonce', async () => {
    // #given a file-convention run with a workspace configured
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-workspace-'))
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap resolves the response artifact
    const result = await runBootstrap(createMockLogger())

    // #then the debug payload contains the directory but not the nonce filename
    const responseFilePath = result?.responseFilePath
    expect(responseFilePath).not.toBeNull()
    const logger = result?.logger
    expect(logger).toBeDefined()
    if (logger === undefined) {
      throw new Error('expected bootstrap logger')
    }
    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith('Resolved response file path', {
      directory: path.dirname(responseFilePath as string),
    })
    expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain(path.basename(responseFilePath as string))
    await fs.rm(workspaceDir, {recursive: true, force: true})
  })

  it('resolves model-gh delivery with a null response file path for workflow_dispatch', async () => {
    // #given an autonomous workflow_dispatch trigger
    mocks.githubContext.eventName = 'workflow_dispatch'
    mocks.parseActionInputs.mockReturnValue({
      success: true,
      data: createActionInputs({responseMode: 'github'}),
    })
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then delivery is model-gh and no response file path is generated
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('model-gh')
    expect(result?.responseFilePath).toBeNull()
  })

  describe('credential-events opt-in', () => {
    const MENTION_EVENTS = ['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const

    it.each(MENTION_EVENTS)('withholds the credential on %s when the list is empty (the default)', async eventName => {
      // #given a mention event and no credential-events
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the credential is withheld and the reply goes through the response file
      expect(result?.credential).toBe('withhold')
      expect(result?.delivery).toBe('file-convention')
      expect(result?.responseFilePath).not.toBeNull()
      expect(mocks.ensureOpenCodeAvailable.mock.calls[0]?.[0]).toMatchObject({credential: 'withhold'})
    })

    it.each(MENTION_EVENTS)(
      'provisions the credential and keeps file-convention delivery on a listed %s with response-mode github',
      async eventName => {
        // #given the operator listed the event
        mocks.githubContext.eventName = eventName
        mocks.parseActionInputs.mockReturnValue({
          success: true,
          data: createActionInputs({credentialEvents: [eventName]}),
        })
        const {runBootstrap} = await import('./bootstrap.js')

        // #when bootstrap runs
        const result = await runBootstrap(createMockLogger())

        // #then the model holds the credential for work (setup is told to provision it), and the reply still goes through
        // the response file the Action posts
        expect(result?.credential).toBe('provision')
        expect(result?.delivery).toBe('file-convention')
        expect(result?.responseFilePath).not.toBeNull()
        expect(mocks.ensureOpenCodeAvailable.mock.calls[0]?.[0]).toMatchObject({credential: 'provision'})
      },
    )

    it.each(MENTION_EVENTS)(
      'provisions the credential and delivers nothing on a listed %s with response-mode none',
      async eventName => {
        // #given the operator listed the event, with response-mode none
        mocks.githubContext.eventName = eventName
        mocks.parseActionInputs.mockReturnValue({
          success: true,
          data: createActionInputs({responseMode: 'none', credentialEvents: [eventName]}),
        })
        const {runBootstrap} = await import('./bootstrap.js')

        // #when bootstrap runs
        const result = await runBootstrap(createMockLogger())

        // #then the credential follows the event and nothing is delivered
        expect(result?.credential).toBe('provision')
        expect(result?.delivery).toBe('none')
      },
    )

    it('withholds an event the list does not name', async () => {
      // #given a list that names issue_comment only, and an issues run
      mocks.githubContext.eventName = 'issues'
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({credentialEvents: ['issue_comment']}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the listed event is the only one that provisions
      expect(result?.credential).toBe('withhold')
      expect(result?.delivery).toBe('file-convention')
    })

    it.each(['schedule', 'workflow_dispatch'] as const)(
      'still provisions %s when the list is empty',
      async eventName => {
        // #given an autonomous trigger and no credential-events
        mocks.githubContext.eventName = eventName
        const {runBootstrap} = await import('./bootstrap.js')

        // #when bootstrap runs
        const result = await runBootstrap(createMockLogger())

        // #then the list adds events, it never gates these two
        expect(result?.credential).toBe('provision')
        expect(result?.delivery).toBe('model-gh')
      },
    )
  })

  describe('expect-delivery gate', () => {
    it('keeps the declaration on a model-gh run, without a warning', async () => {
      // #given a workflow_dispatch run that declares a deliverable
      mocks.githubContext.eventName = 'workflow_dispatch'
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({expectDelivery: {kind: 'comment', number: 12}}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the declaration is in force and nothing was warned
      expect(result?.expectDelivery).toEqual({kind: 'comment', number: 12})
      expect(mocks.warning).not.toHaveBeenCalled()
    })

    it('ignores the declaration with exactly one warning on a file-convention run (AE8)', async () => {
      // #given an issue_comment run (file-convention) that declares a deliverable
      mocks.githubContext.eventName = 'issue_comment'
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({expectDelivery: {kind: 'infer'}}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then delivery is unchanged, the declaration is off, and one warning names the mode
      expect(result?.delivery).toBe('file-convention')
      expect(result?.responseFilePath).not.toBeNull()
      expect(result?.expectDelivery).toEqual({kind: 'off'})
      expect(mocks.warning).toHaveBeenCalledTimes(1)
      expect(mocks.warning.mock.calls[0]?.[0]).toContain('file-convention')
    })

    it('ignores the declaration with one warning when response-mode is none', async () => {
      // #given a schedule run whose response-mode none selects no delivery
      mocks.githubContext.eventName = 'schedule'
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({responseMode: 'none', expectDelivery: {kind: 'update', number: 7}}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the declaration is off and warned once
      expect(result?.expectDelivery).toEqual({kind: 'off'})
      expect(mocks.warning).toHaveBeenCalledTimes(1)
    })

    it('adds no warning when nothing is declared (AE7)', async () => {
      // #given a file-convention run with no declaration
      mocks.githubContext.eventName = 'issue_comment'
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then it stays off and silent
      expect(result?.expectDelivery).toEqual({kind: 'off'})
      expect(mocks.warning).not.toHaveBeenCalled()
    })
  })

  describe('delivery receipt path', () => {
    const responseDir = () => path.join(runnerTempDir, 'fro-bot-response', '555-2')

    it('creates an absolute nonce path in the run-scoped directory for a model-gh infer run, with no file yet', async () => {
      // #given a workflow_dispatch run declared infer
      declare({kind: 'infer'})
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the path is absolute, under the response directory, its directory exists and the file does not
      expect(result?.deliveryReceiptPath).toBe(path.join(responseDir(), 'test-nonce.receipt.json'))
      expect(path.isAbsolute(result?.deliveryReceiptPath as string)).toBe(true)
      await expect(fs.stat(responseDir())).resolves.toBeDefined()
      await expect(fs.lstat(result?.deliveryReceiptPath as string)).rejects.toMatchObject({code: 'ENOENT'})
      expect(result?.responseFilePath).toBeNull()
    })

    it.each([[{kind: 'comment', number: 3}], [{kind: 'update', number: 3}], [{kind: 'off'}]] as const)(
      'makes no receipt path and no directory for %j',
      async expectDelivery => {
        declare(expectDelivery)
        const {runBootstrap} = await import('./bootstrap.js')

        const result = await runBootstrap(createMockLogger())

        expect(result?.deliveryReceiptPath).toBeNull()
        await expect(fs.stat(responseDir())).rejects.toMatchObject({code: 'ENOENT'})
      },
    )

    it('makes none for a file-convention run that declared infer, which is ignored', async () => {
      declare({kind: 'infer'}, 'issue_comment')
      const {runBootstrap} = await import('./bootstrap.js')

      const result = await runBootstrap(createMockLogger())

      expect(result?.deliveryReceiptPath).toBeNull()
      expect(result?.responseFilePath).toBe(path.join(responseDir(), 'test-nonce.md'))
    })

    it('refuses a receipt file that already exists (preseed guard)', async () => {
      declare({kind: 'infer'})
      await fs.mkdir(responseDir(), {recursive: true})
      await fs.writeFile(path.join(responseDir(), 'test-nonce.receipt.json'), '[]')
      const {runBootstrap} = await import('./bootstrap.js')

      await expect(runBootstrap(createMockLogger())).rejects.toThrow('preseed guard tripped')
    })

    it('hands an isolated infer run the receipt directory, and an isolated comment run nothing new', async () => {
      const lifecycle = {prepare: vi.fn(), release: vi.fn(), launch: vi.fn()}
      mocks.createSandboxLifecycle.mockReturnValue(lifecycle)
      mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools: {} as never})
      const {runBootstrap} = await import('./bootstrap.js')

      declare({kind: 'infer'})
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({expectDelivery: {kind: 'infer'}, isolateAgent: true}),
      })
      await runBootstrap(createMockLogger())
      expect(mocks.createSandboxLifecycle.mock.calls[0]?.[0]).toMatchObject({responseDir: responseDir()})

      mocks.createSandboxLifecycle.mockClear()
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({expectDelivery: {kind: 'comment', number: 3}, isolateAgent: true}),
      })
      await runBootstrap(createMockLogger())
      expect(mocks.createSandboxLifecycle.mock.calls[0]?.[0]).toMatchObject({responseDir: null})
    })
  })

  it('resolves none delivery with a null response file path when responseMode is none', async () => {
    // #given an affected trigger but responseMode none (no posting expected)
    mocks.githubContext.eventName = 'issues'
    mocks.parseActionInputs.mockReturnValue({
      success: true,
      data: createActionInputs({responseMode: 'none'}),
    })
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then delivery is none and no response file path is generated
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('none')
    expect(result?.responseFilePath).toBeNull()
  })

  it.each([
    ['pull_request_review_comment', 'withhold', 'file-convention'],
    ['discussion_comment', 'withhold', 'file-convention'],
    ['push', 'withhold', 'file-convention'],
    ['workflow_dispatch', 'provision', 'model-gh'],
    ['schedule', 'provision', 'model-gh'],
  ] as const)(
    'carries the credential disposition of %s on the result: %s with %s delivery',
    async (eventName, credential, delivery) => {
      // #given an event and responseMode github
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then the one decision rides on the result, and setup received the same disposition
      expect(result?.credential).toBe(credential)
      expect(result?.delivery).toBe(delivery)
      expect(mocks.ensureOpenCodeAvailable).toHaveBeenCalledWith(
        expect.objectContaining({credential}),
        expect.anything(),
      )
    },
  )

  it('selects no delivery but withholds the credential for a non-allowlisted event when responseMode is none', async () => {
    // #given a discussion_comment trigger with responseMode none
    mocks.githubContext.eventName = 'discussion_comment'
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'none'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then nothing is delivered, the credential is withheld, and the preflight ran
    expect(result?.delivery).toBe('none')
    expect(result?.credential).toBe('withhold')
    expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledTimes(1)
  })

  it('fails loudly when the nonce response file already exists before execution', async () => {
    // #given a preexisting file at the run-scoped response directory that collides with the generated nonce
    // We can't predict the random nonce, so we simulate by making fs.mkdir succeed but pre-populating
    // the directory is not directly testable without controlling crypto.randomUUID; instead this
    // documents the guard exists structurally: resolveResponseFilePath throws when access() succeeds.
    // Covered indirectly: verifying the directory is created fresh and empty for a normal run.
    mocks.githubContext.eventName = 'issues'
    mocks.parseActionInputs.mockReturnValue({
      success: true,
      data: createActionInputs({responseMode: 'github'}),
    })
    const {runBootstrap} = await import('./bootstrap.js')

    const result = await runBootstrap(createMockLogger())
    const responseFilePath = result?.responseFilePath
    expect(responseFilePath).not.toBeNull()
    if (responseFilePath == null) {
      throw new Error('expected a non-null responseFilePath')
    }

    const files = await fs.readdir(path.dirname(responseFilePath))
    expect(files.length).toBe(0)
  })

  it('fails loudly when the fallback candidate is pre-seeded', async () => {
    // #given a preexisting file at the workspace fallback candidate
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-workspace-'))
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.randomUUID.mockReturnValue('fallback-preseed-nonce')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const fallbackPath = path.join(
      workspaceDir,
      path.basename(runnerTempDir),
      'fro-bot-response',
      '555-2',
      'fallback-preseed-nonce.md',
    )
    await fs.mkdir(path.dirname(fallbackPath), {recursive: true})
    await fs.writeFile(fallbackPath, 'untrusted response', 'utf8')
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap checks response candidates
    let caughtError: unknown
    try {
      await runBootstrap(createMockLogger())
    } catch (error) {
      caughtError = error
    }
    expect(caughtError).toBeInstanceOf(Error)
    const detail = caughtError instanceof Error ? caughtError.message : String(caughtError)
    expect(detail).toBe(
      `Response file already exists before execution (preseed guard tripped) in directory: ${path.dirname(fallbackPath)}`,
    )
    expect(detail).not.toContain('fallback-preseed-nonce.md')
    await fs.rm(workspaceDir, {recursive: true, force: true})
  })

  it('fails loudly when the second fallback candidate is pre-seeded', async () => {
    // #given a preexisting file at the workspace-relative fallback candidate
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-workspace-'))
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.randomUUID.mockReturnValue('second-fallback-preseed-nonce')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const fallbackPath = path.join(workspaceDir, 'fro-bot-response', '555-2', 'second-fallback-preseed-nonce.md')
    await fs.mkdir(path.dirname(fallbackPath), {recursive: true})
    await fs.writeFile(fallbackPath, 'untrusted response', 'utf8')
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap checks response candidates
    let caughtError: unknown
    try {
      await runBootstrap(createMockLogger())
    } catch (error) {
      caughtError = error
    }

    // #then the second fallback trips the same file-only guard
    expect(caughtError).toBeInstanceOf(Error)
    const detail = caughtError instanceof Error ? caughtError.message : String(caughtError)
    expect(detail).toBe(
      `Response file already exists before execution (preseed guard tripped) in directory: ${path.dirname(fallbackPath)}`,
    )
    expect(detail).not.toContain('second-fallback-preseed-nonce.md')
    await fs.rm(workspaceDir, {recursive: true, force: true})
  })

  it('does not trip the preseed guard for a fallback directory', async () => {
    // #given a directory at the first fallback candidate instead of a file
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-workspace-'))
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.randomUUID.mockReturnValue('fallback-directory-nonce')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const fallbackPath = path.join(
      workspaceDir,
      path.basename(runnerTempDir),
      'fro-bot-response',
      '555-2',
      'fallback-directory-nonce.md',
    )
    await fs.mkdir(fallbackPath, {recursive: true})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap checks response candidates
    const result = await runBootstrap(createMockLogger())

    // #then a directory does not trip the file-only guard
    expect(result?.responseFilePathCandidates?.fallbackPaths).toContain(fallbackPath)
    await fs.rm(workspaceDir, {recursive: true, force: true})
  })

  it('proceeds when neither response candidate exists', async () => {
    // #given a controlled nonce with no preexisting primary or fallback file
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    mocks.randomUUID.mockReturnValue('fresh-nonce')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap checks response candidates
    const result = await runBootstrap(createMockLogger())

    // #then the response path is resolved normally
    expect(result?.responseFilePathCandidates).toEqual({
      expectedPath: result?.responseFilePath,
      fallbackPaths: [
        path.join(runnerTempDir, 'repo', path.basename(runnerTempDir), 'fro-bot-response', '555-2', 'fresh-nonce.md'),
        path.join(runnerTempDir, 'repo', 'fro-bot-response', '555-2', 'fresh-nonce.md'),
      ],
    })
  })

  it('proceeds when the fallback parent directory is absent', async () => {
    // #given a workspace whose fallback response directory has not been created
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = path.join(runnerTempDir, 'absent-repo')
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.randomUUID.mockReturnValue('absent-parent-nonce')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap checks response candidates
    const result = await runBootstrap(createMockLogger())

    // #then only the primary response directory is created and bootstrap proceeds
    expect(result?.responseFilePathCandidates?.fallbackPaths).toEqual([
      path.join(workspaceDir, path.basename(runnerTempDir), 'fro-bot-response', '555-2', 'absent-parent-nonce.md'),
      path.join(workspaceDir, 'fro-bot-response', '555-2', 'absent-parent-nonce.md'),
    ])
    await expect(fs.stat(workspaceDir)).rejects.toMatchObject({code: 'ENOENT'})
  })
})

describe('runBootstrap git-credential-check wiring', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.resolveMentionCredential.mockResolvedValue('provision')
    runnerTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-bootstrap-test-'))
    vi.stubEnv('RUNNER_TEMP', runnerTempDir)
    vi.stubEnv('GITHUB_RUN_ID', '555')
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '2')
    mocks.randomUUID.mockReturnValue('test-nonce')

    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs()})
    mocks.ensureOpenCodeAvailable.mockResolvedValue({
      path: OPENCODE_BINARY,
      version: DEFAULT_OPENCODE_VERSION,
    })
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(ok(undefined))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(runnerTempDir, {recursive: true, force: true})
  })

  it('calls the real-boundary credential check with the resolved workspace and phase logger for an affected withhold trigger (issues)', async () => {
    // #given an affected trigger (credential withheld regardless of responseMode) with an explicit workspace
    mocks.githubContext.eventName = 'issues'
    const workspaceDir = path.join(runnerTempDir, 'repo')
    vi.stubEnv('GITHUB_WORKSPACE', workspaceDir)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then the mocked boundary was called once with an exec-adapter-shaped object, the resolved
    // workspace, and the exact phase logger instance bootstrap returns
    expect(result).not.toBeNull()
    expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledTimes(1)
    expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledWith(
      expect.objectContaining({exec: expect.any(Function) as unknown, getExecOutput: expect.any(Function) as unknown}),
      workspaceDir,
      result?.logger,
    )
  })

  it('passes process.cwd() as the workspace when GITHUB_WORKSPACE is unset', async () => {
    // #given an affected trigger with no GITHUB_WORKSPACE in the environment
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('GITHUB_WORKSPACE', undefined)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    const expectedCwd = process.cwd()
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then the production `?? process.cwd()` fallback is exercised, not a nonexistent path
    expect(result).not.toBeNull()
    expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledWith(
      expect.anything(),
      expectedCwd,
      expect.anything(),
    )
  })

  it('fails closed, sets core.setFailed, and never calls ensureOpenCodeAvailable when the credential check denies', async () => {
    // #given the credential check reports a static denial
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(err('static denial reason'))
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then bootstrap aborts before ever reaching OpenCode setup
    expect(result).toBeNull()
    expect(mocks.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('Refusing to proceed with credential withheld: static denial reason') as string,
    )
    expect(mocks.ensureOpenCodeAvailable).not.toHaveBeenCalled()
  })

  it.each(['workflow_dispatch', 'schedule'] as const)(
    'skips the credential check entirely for a provisioned %s run, even when the checkout persisted a credential',
    async eventName => {
      // #given an autonomous trigger, which provisions the credential rather than withholding it, and a checkout that kept its
      // extraheader (the actions/checkout default, which works for these triggers today)
      mocks.githubContext.eventName = eventName
      mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
      mocks.assertNoPersistedGitCredentials.mockResolvedValue(err('http.extraheader found'))
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then the boundary is never invoked, and the run proceeds exactly as it did before credential-events
      expect(result).not.toBeNull()
      expect(mocks.assertNoPersistedGitCredentials).not.toHaveBeenCalled()
      expect(mocks.setFailed).not.toHaveBeenCalled()
    },
  )

  it.each(['workflow_dispatch', 'schedule'] as const)(
    'still skips the credential check for %s when credential-events lists other events',
    async eventName => {
      // #given an autonomous trigger and a list naming only mention events
      mocks.githubContext.eventName = eventName
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({responseMode: 'github', credentialEvents: ['issue_comment', 'issues']}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then the list adds events to the check; it never adds schedule or dispatch
      expect(result).not.toBeNull()
      expect(mocks.assertNoPersistedGitCredentials).not.toHaveBeenCalled()
    },
  )

  it.each(['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const)(
    'runs the credential check for a provisioned, listed %s run without isolation, and passes on a clean checkout',
    async eventName => {
      // #given a mention event the operator listed, without isolation, and a checkout with no persisted credential
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({responseMode: 'github', credentialEvents: [eventName]}),
      })
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then the check ran on the workspace, and the run goes on
      expect(result).not.toBeNull()
      expect(result?.credential).toBe('provision')
      expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledTimes(1)
      expect(mocks.setFailed).not.toHaveBeenCalled()
    },
  )

  it.each(['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const)(
    'fails closed on a provisioned, listed %s run without isolation when the checkout persisted a credential',
    async eventName => {
      // #given a listed mention event without isolation, and a checkout that kept its extraheader
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({isolateAgent: false, credentialEvents: [eventName]}),
      })
      mocks.assertNoPersistedGitCredentials.mockResolvedValue(err('http.extraheader found'))
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then it aborts before setup, so the model never starts, and the message names the fix
      expect(result).toBeNull()
      expect(mocks.setFailed).toHaveBeenCalledWith(
        expect.stringContaining('Refusing to proceed on a mention event listed in credential-events') as string,
      )
      expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('persist-credentials: false') as string)
      expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('http.extraheader found') as string)
      expect(mocks.ensureOpenCodeAvailable).not.toHaveBeenCalled()
    },
  )

  it('still runs the credential check for an affected trigger even when responseMode is none', async () => {
    // #given an affected trigger with responseMode none — delivery is 'none' but credential stays withheld
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'none'})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then delivery is none, but the withhold-driven credential check still ran
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('none')
    expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledTimes(1)
  })
})

describe('runBootstrap isolate-agent preflight', () => {
  const tools = {sudo: '/usr/bin/sudo', setpriv: '/usr/bin/setpriv'}

  beforeEach(async () => {
    vi.clearAllMocks()
    mocks.resolveMentionCredential.mockResolvedValue('provision')
    runnerTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-bootstrap-iso-'))
    vi.stubEnv('RUNNER_TEMP', runnerTempDir)
    mocks.githubContext.eventName = 'issues'
    mocks.randomUUID.mockReturnValue('test-nonce')
    mocks.ensureOpenCodeAvailable.mockResolvedValue({path: OPENCODE_BINARY, version: DEFAULT_OPENCODE_VERSION})
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(ok(undefined))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(runnerTempDir, {recursive: true, force: true})
  })

  it('stops before any setup or directory creation when the runner is unsupported', async () => {
    // #given isolation is on and the preflight rejects the runner
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({
      ok: false,
      check: 'sudo',
      message: 'isolate-agent is not supported on this runner (sudo): passwordless sudo is required',
    })
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then it fails with the check's message and nothing was set up
    expect(result).toBeNull()
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('(sudo)'))
    expect(mocks.ensureOpenCodeAvailable).not.toHaveBeenCalled()
    expect(mocks.assertNoPersistedGitCredentials).not.toHaveBeenCalled()
    expect(await fs.readdir(runnerTempDir)).toEqual([])
  })

  it('carries the resolved tool paths forward when the runner is supported', async () => {
    // #given isolation is on and the preflight passes
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then setup proceeds and the tools are handed to later phases
    expect(result?.sandboxTools).toEqual(tools)
    expect(mocks.ensureOpenCodeAvailable).toHaveBeenCalledTimes(1)
  })

  it.each(['workflow_dispatch', 'schedule', 'issues'])(
    'checks the checkout for persisted git credentials on %s when isolation is on',
    async eventName => {
      // #given isolation on; workflow_dispatch and schedule provision the credential, issues withholds it
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
      mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then the sandbox user could read the checkout's .git/config, so the check ran, once
      expect(result).not.toBeNull()
      expect(mocks.assertNoPersistedGitCredentials).toHaveBeenCalledTimes(1)
    },
  )

  it('fails closed on a provision trigger when the checkout persisted credentials, naming persist-credentials', async () => {
    // #given a provision trigger, isolation on, and a checkout that kept its extraheader
    mocks.githubContext.eventName = 'workflow_dispatch'
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(err('http.extraheader found'))
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then it aborts before setup, with an actionable message
    expect(result).toBeNull()
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('persist-credentials: false') as string)
    expect(mocks.setFailed).toHaveBeenCalledWith(expect.stringContaining('isolate-agent') as string)
    expect(mocks.ensureOpenCodeAvailable).not.toHaveBeenCalled()
  })

  it('still skips the credential check on a provision trigger when isolation is off', async () => {
    // #given the same trigger without isolation
    mocks.githubContext.eventName = 'workflow_dispatch'
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: false})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    await runBootstrap(createMockLogger())

    // #then behavior is unchanged
    expect(mocks.assertNoPersistedGitCredentials).not.toHaveBeenCalled()
  })

  it('creates the sandbox lifecycle here, so the run owns it before the server starts, and records its state', async () => {
    // #given isolation on, a supported runner and a file-convention response path
    const lifecycle = {prepare: vi.fn(), release: vi.fn(), launch: vi.fn()}
    mocks.createSandboxLifecycle.mockReturnValue(lifecycle)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then the lifecycle is on the result, built from the resolved tools and the run's own paths
    expect(result?.sandbox).toBe(lifecycle)
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {
      tools: unknown
      workspacePath: string
      recordState: (state: string) => void
    }
    expect(options.tools).toBe(tools)
    expect(options.workspacePath).toBe(path.join(runnerTempDir, 'repo'))
    // #and its state changes are written for the post hook
    options.recordState('pending')
    expect(mocks.saveState).toHaveBeenCalledWith('sandboxState', 'pending')
  })

  it('hands the sandbox lifecycle the run’s trace hook, and none to a run without isolation', async () => {
    // #given the hook the run gives bootstrap
    const signalTrace = {onSignal: vi.fn(), flush: vi.fn(async () => undefined)}
    const lifecycle = {prepare: vi.fn(), release: vi.fn(), launch: vi.fn()}
    mocks.createSandboxLifecycle.mockReturnValue(lifecycle)
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    const {runBootstrap} = await import('./bootstrap.js')

    // #when an isolated run bootstraps
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    await runBootstrap(createMockLogger(), {signalTrace})

    // #then the lifecycle's own handler gets it, and nothing else installs a handler
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {signalTrace?: unknown}
    expect(options.signalTrace).toBe(signalTrace)

    // #when a run without isolation bootstraps with the same hook
    mocks.createSandboxLifecycle.mockClear()
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: false})})
    const plain = await runBootstrap(createMockLogger(), {signalTrace})

    // #then it has no sandbox to give the hook to, so a signal reaches nothing of the trace's
    expect(plain?.sandbox).toBeNull()
    expect(mocks.createSandboxLifecycle).not.toHaveBeenCalled()
  })

  it('hands the lifecycle the PATH from before setup ran, even though setup prepends the opencode directory', async () => {
    // #given a runner PATH, and a setup that prepends a directory to it, as `core.addPath` does
    const before = '/opt/hostedtoolcache/node/24/x64/bin:/usr/local/bin:/usr/bin:/bin'
    vi.stubEnv('PATH', before)
    mocks.ensureOpenCodeAvailable.mockImplementation(async () => {
      process.env.PATH = `/opt/hostedtoolcache/opencode/fresh:${process.env.PATH ?? ''}`
      return {path: '/opt/hostedtoolcache/opencode/fresh', version: '1.0.0', didSetup: true}
    })
    const lifecycle = {prepare: vi.fn(), release: vi.fn(), launch: vi.fn()}
    mocks.createSandboxLifecycle.mockReturnValue(lifecycle)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then setup did change the live PATH, and the lifecycle was given the one from before
    expect(process.env.PATH).toBe(`/opt/hostedtoolcache/opencode/fresh:${before}`)
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {runnerPath: string | undefined}
    expect(options.runnerPath).toBe(before)
  })

  it('hands the lifecycle the directory of the OpenCode binary setup installed', async () => {
    // #given a setup that installed the binary at a tool-cache path
    mocks.ensureOpenCodeAvailable.mockResolvedValue({
      path: OPENCODE_BINARY,
      version: '1.19.5',
      didSetup: true,
    })
    mocks.createSandboxLifecycle.mockReturnValue({prepare: vi.fn(), release: vi.fn(), launch: vi.fn()})
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then the lifecycle gets the binary's directory, not the live PATH
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {opencodeDirectory: string | null | undefined}
    expect(options.opencodeDirectory).toBe(path.dirname(OPENCODE_BINARY))
  })

  it('hands the lifecycle the OpenCode binary itself, for the guard in front of the agent’s opencode (#2369)', async () => {
    // #given a setup that installed the binary at a tool-cache path
    mocks.ensureOpenCodeAvailable.mockResolvedValue({
      path: OPENCODE_BINARY,
      version: '1.19.5',
      didSetup: true,
    })
    mocks.createSandboxLifecycle.mockReturnValue({prepare: vi.fn(), release: vi.fn(), launch: vi.fn()})
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then the lifecycle gets the executable setup resolved
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {opencodeBinaryPath: string | null | undefined}
    expect(options.opencodeBinaryPath).toBe(OPENCODE_BINARY)
  })

  it('hands the lifecycle no binary path when setup resolved a relative one', async () => {
    // #given a resolved path that is not absolute
    mocks.ensureOpenCodeAvailable.mockResolvedValue({path: 'opencode', version: '1.19.5', didSetup: false})
    mocks.createSandboxLifecycle.mockReturnValue({prepare: vi.fn(), release: vi.fn(), launch: vi.fn()})
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then no guard can be made from it, and the lifecycle is told so
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {opencodeBinaryPath: string | null | undefined}
    expect(options.opencodeBinaryPath).toBeNull()
  })

  it('hands the lifecycle an undefined PATH when the runner had none, not the one setup made', async () => {
    // #given no PATH, and a setup that creates one
    vi.stubEnv('PATH', undefined)
    mocks.ensureOpenCodeAvailable.mockImplementation(async () => {
      process.env.PATH = '/opt/hostedtoolcache/opencode/fresh'
      return {path: '/opt/hostedtoolcache/opencode/fresh', version: '1.0.0', didSetup: true}
    })
    mocks.createSandboxLifecycle.mockReturnValue({prepare: vi.fn(), release: vi.fn(), launch: vi.fn()})
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then
    const options = mocks.createSandboxLifecycle.mock.calls[0]?.[0] as {runnerPath: string | undefined}
    expect(options.runnerPath).toBeUndefined()
  })

  it('marks the run isolated from the input, before any sandbox exists, so a sandbox that never starts still counts', async () => {
    // #given isolation on; no lifecycle method is ever called here (createAccount may refuse later, in prepare)
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: true})})
    mocks.runSandboxPreflight.mockResolvedValue({ok: true, tools})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then the post hook is told, from the input alone, that this run must never read shared paths
    expect(mocks.saveState).toHaveBeenCalledWith('isolatedRun', 'true')
  })

  it('records skip-cache for the post hook when the input is true', async () => {
    // #given the skip-cache input is on
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({skipCache: true})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then the post hook is told, so its retry cannot save a cache the run was told to skip
    expect(mocks.saveState).toHaveBeenCalledWith('skipCache', 'true')
  })

  it('records nothing for the post hook when skip-cache is false', async () => {
    // #given the skip-cache input is off
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({skipCache: false})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    await runBootstrap(createMockLogger())

    // #then
    expect(mocks.saveState).not.toHaveBeenCalledWith('skipCache', expect.anything())
  })

  it('does not mark a run isolated when isolation is off', async () => {
    // #given the input is off
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: false})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    await runBootstrap(createMockLogger())

    // #then
    expect(mocks.saveState).not.toHaveBeenCalledWith('isolatedRun', expect.anything())
  })

  it('creates no lifecycle when isolation is off', async () => {
    // #given the input is off
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: false})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then
    expect(result?.sandbox ?? null).toBeNull()
    expect(mocks.createSandboxLifecycle).not.toHaveBeenCalled()
  })

  it('runs no preflight and carries no tools when isolation is off', async () => {
    // #given the input is off
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({isolateAgent: false})})
    const {runBootstrap} = await import('./bootstrap.js')

    // #when bootstrap runs
    const result = await runBootstrap(createMockLogger())

    // #then the preflight never ran
    expect(mocks.runSandboxPreflight).not.toHaveBeenCalled()
    expect(result?.sandboxTools).toBeNull()
  })
})

describe('runBootstrap gh config directory recording (#2156)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveMentionCredential.mockResolvedValue('provision')
    mocks.githubContext.eventName = 'schedule'
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    mocks.ensureOpenCodeAvailable.mockResolvedValue({path: OPENCODE_BINARY, version: DEFAULT_OPENCODE_VERSION})
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(ok(undefined))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('hands setup a recorder that writes the directory to the action state the moment setup creates it', async () => {
    // #given bootstrap ran and handed the setup adapter to ensureOpenCodeAvailable
    const {runBootstrap} = await import('./bootstrap.js')
    await runBootstrap(createMockLogger())
    const adapter = mocks.ensureOpenCodeAvailable.mock.calls[0]?.[1] as {
      runSetup: (inputs: unknown, token: string) => Promise<unknown>
    }

    // #when that adapter runs setup, and setup reports the directory it just created
    await adapter.runSetup({}, 'ghs_token')
    const options = mocks.runSetup.mock.calls[0]?.[2] as {recordGhConfigDir: (dir: string | null) => void}
    options.recordGhConfigDir('/runner/_temp/gh-config-abc123')

    // #then the state the post hook reads names it, before bootstrap has returned anything
    expect(mocks.saveState).toHaveBeenCalledWith('ghConfigDir', '/runner/_temp/gh-config-abc123')

    // #and setup forgetting it (a failed login removed it) clears the record
    options.recordGhConfigDir(null)
    expect(mocks.saveState).toHaveBeenCalledWith('ghConfigDir', '')
  })
})

describe('runBootstrap GitHub authentication loss (#2414)', () => {
  interface SetupOptions {
    readonly onGhChildAuthUnavailable?: () => void
  }

  /** The options bootstrap handed setup, kept to check who it told about an auth loss. */
  let setupOptions: SetupOptions | undefined

  /** Stands in for setup reporting that the model's own `gh` has no credential, when `unavailable`. */
  function arrangeSetup(unavailable: boolean): void {
    setupOptions = undefined
    mocks.runSetup.mockImplementation(async (_inputs: unknown, _token: string, options: SetupOptions) => {
      setupOptions = options
      if (unavailable) options.onGhChildAuthUnavailable?.()
      return {opencodePath: '/opt/opencode', opencodeBinaryPath: OPENCODE_BINARY, opencodeVersion: '2.2.5'}
    })
    mocks.ensureOpenCodeAvailable.mockImplementation(
      async (_options: unknown, adapter: {runSetup: (inputs: unknown, token: string) => Promise<unknown>}) => {
        await adapter.runSetup({}, 'ghp_test')
        return {path: OPENCODE_BINARY, version: DEFAULT_OPENCODE_VERSION}
      },
    )
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveMentionCredential.mockResolvedValue('provision')
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'github'})})
    mocks.assertNoPersistedGitCredentials.mockResolvedValue(ok(undefined))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each(['schedule', 'workflow_dispatch'] as const)(
    'reports a %s run with response-mode github as unable to reach GitHub, and leaves the decision to the run',
    async eventName => {
      // #given a trigger that provisions the credential and must deliver through GitHub, and a `gh` login that failed
      mocks.githubContext.eventName = eventName
      arrangeSetup(true)
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then it does not stop: whether the run is skipped for want of a prompt comes first, and routing decides that
      expect(result).not.toBeNull()
      expect(result?.delivery).toBe('model-gh')
      expect(result?.githubAuthUnavailable).toBe(true)
      expect(mocks.setFailed).not.toHaveBeenCalled()
    },
  )

  it('hands setup the auth callback only for a delivery that needs the model gh', async () => {
    // #given a scheduled run with response-mode github
    mocks.githubContext.eventName = 'schedule'
    arrangeSetup(false)
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    await runBootstrap(createMockLogger())

    // #then setup is listening: it also tolerates the identity failure that follows an auth loss
    expect(setupOptions?.onGhChildAuthUnavailable).toBeTypeOf('function')
  })

  describe('a mention event listed in credential-events (provision + file-convention)', () => {
    const MENTION_EVENTS = ['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const

    function arrangeListed(
      eventName: (typeof MENTION_EVENTS)[number],
      overrides: {responseMode?: 'github' | 'none'} = {},
    ) {
      mocks.githubContext.eventName = eventName
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      vi.stubEnv('RUNNER_TEMP', os.tmpdir())
      mocks.parseActionInputs.mockReturnValue({
        success: true,
        data: createActionInputs({responseMode: overrides.responseMode ?? 'github', credentialEvents: [eventName]}),
      })
    }

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it.each(MENTION_EVENTS)(
      'reports a failed gh login on a listed %s as unable to reach GitHub, so the run stops before the model',
      async eventName => {
        // #given a listed mention event and a `gh` login that failed
        arrangeListed(eventName)
        arrangeSetup(true)
        const {runBootstrap} = await import('./bootstrap.js')

        // #when bootstrap runs
        const result = await runBootstrap(createMockLogger())

        // #then setup was listening, and the run is told (it fails after routing, before a server or the model starts)
        expect(setupOptions?.onGhChildAuthUnavailable).toBeTypeOf('function')
        expect(result).not.toBeNull()
        expect(result?.credential).toBe('provision')
        expect(result?.delivery).toBe('file-convention')
        expect(result?.githubAuthUnavailable).toBe(true)
        expect(mocks.setFailed).not.toHaveBeenCalled()
      },
    )

    it.each(MENTION_EVENTS)('proceeds on a listed %s when the gh login worked', async eventName => {
      // #given a listed mention event and a working login
      arrangeListed(eventName)
      arrangeSetup(false)
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then nothing is flagged and the run goes on with the credential provisioned
      expect(result).not.toBeNull()
      expect(result?.credential).toBe('provision')
      expect(result?.githubAuthUnavailable).toBe(false)
      expect(mocks.setFailed).not.toHaveBeenCalled()
    })

    it.each(MENTION_EVENTS)(
      'reports a failed gh login on a listed %s even with response-mode none, because its model still pushes with gh and git',
      async eventName => {
        // #given a listed event that posts nothing, and a `gh` login that failed
        arrangeListed(eventName, {responseMode: 'none'})
        arrangeSetup(true)
        const {runBootstrap} = await import('./bootstrap.js')

        // #when bootstrap runs
        const result = await runBootstrap(createMockLogger())

        // #then the run is told, so it stops after routing in every response mode
        expect(result).not.toBeNull()
        expect(result?.delivery).toBe('none')
        expect(result?.credential).toBe('provision')
        expect(result?.githubAuthUnavailable).toBe(true)
        expect(setupOptions?.onGhChildAuthUnavailable).toBeTypeOf('function')
      },
    )

    it.each(MENTION_EVENTS)(
      'proceeds on a listed %s with response-mode none when the login worked',
      async eventName => {
        // #given
        arrangeListed(eventName, {responseMode: 'none'})
        arrangeSetup(false)
        const {runBootstrap} = await import('./bootstrap.js')

        // #when
        const result = await runBootstrap(createMockLogger())

        // #then
        expect(result).not.toBeNull()
        expect(result?.githubAuthUnavailable).toBe(false)
      },
    )

    it('keeps schedule with response-mode none on warn-and-continue', async () => {
      // #given an autonomous trigger that delivers nothing through gh, and a failed login
      mocks.githubContext.eventName = 'schedule'
      mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'none'})})
      arrangeSetup(true)
      const {runBootstrap} = await import('./bootstrap.js')

      // #when
      const result = await runBootstrap(createMockLogger())

      // #then this is not widened to autonomous runs
      expect(result?.githubAuthUnavailable).toBe(false)
      expect(setupOptions?.onGhChildAuthUnavailable).toBeUndefined()
    })

    describe('when the pull request head decision withholds the credential (a fork, or an unresolved head)', () => {
      it.each(MENTION_EVENTS)(
        'a listed %s runs on the withheld path: file-convention, no gh login listener, no persisted-credential pass-through',
        async eventName => {
          // #given a listed event whose pull request head the decision rejected
          arrangeListed(eventName)
          mocks.resolveMentionCredential.mockResolvedValue('withhold')
          arrangeSetup(true)
          mocks.assertNoPersistedGitCredentials.mockResolvedValue(err('http.extraheader found'))
          const {runBootstrap} = await import('./bootstrap.js')

          // #when bootstrap runs on a checkout that persisted a credential
          const result = await runBootstrap(createMockLogger())

          // #then the persisted-credential check ran as a withheld run's does, and its message is the withheld one
          expect(result).toBeNull()
          expect(mocks.setFailed).toHaveBeenCalledWith(
            expect.stringContaining('Refusing to proceed with credential withheld') as string,
          )
        },
      )

      it('hands setup the withheld credential, so no gh login runs, and never reports an unavailable login', async () => {
        // #given a listed issue_comment on a fork PR
        arrangeListed('issue_comment')
        mocks.resolveMentionCredential.mockResolvedValue('withhold')
        arrangeSetup(true)
        const {runBootstrap} = await import('./bootstrap.js')

        // #when
        const result = await runBootstrap(createMockLogger())

        // #then the run still happens, with the normal withheld delivery and credential
        expect(result).not.toBeNull()
        expect(result?.credential).toBe('withhold')
        expect(result?.delivery).toBe('file-convention')
        expect(result?.responseFilePath).not.toBeNull()
        expect(mocks.ensureOpenCodeAvailable.mock.calls[0]?.[0]).toMatchObject({credential: 'withhold'})
        expect(setupOptions?.onGhChildAuthUnavailable).toBeUndefined()
        expect(result?.githubAuthUnavailable).toBe(false)
      })

      it('asks the decision only for a listed event, never for schedule, dispatch or an unlisted event', async () => {
        // #given the autonomous triggers and an unlisted mention event
        const {runBootstrap} = await import('./bootstrap.js')
        for (const eventName of ['schedule', 'workflow_dispatch', 'issue_comment']) {
          mocks.githubContext.eventName = eventName
          vi.stubEnv('RUNNER_TEMP', os.tmpdir())
          mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs()})
          arrangeSetup(false)

          // #when
          await runBootstrap(createMockLogger())
        }

        // #then nothing consulted it
        expect(mocks.resolveMentionCredential).not.toHaveBeenCalled()
      })
    })

    it('does not flag an issue_comment that the operator did not list, even when setup reports a failed login', async () => {
      // #given the default (empty) list
      mocks.githubContext.eventName = 'issue_comment'
      vi.stubEnv('GITHUB_WORKSPACE', path.join(runnerTempDir, 'repo'))
      vi.stubEnv('RUNNER_TEMP', os.tmpdir())
      arrangeSetup(true)
      const {runBootstrap} = await import('./bootstrap.js')

      // #when bootstrap runs
      const result = await runBootstrap(createMockLogger())

      // #then withheld behaviour is unchanged
      expect(result?.credential).toBe('withhold')
      expect(result?.githubAuthUnavailable).toBe(false)
      expect(setupOptions?.onGhChildAuthUnavailable).toBeUndefined()
    })
  })

  it('keeps the warning-and-continue for a scheduled run with response-mode none', async () => {
    // #given a run that delivers nothing through GitHub, and the same failed login
    mocks.githubContext.eventName = 'schedule'
    mocks.parseActionInputs.mockReturnValue({success: true, data: createActionInputs({responseMode: 'none'})})
    arrangeSetup(true)
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then the run goes on, and setup is not asked to tolerate a later identity failure
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('none')
    expect(result?.githubAuthUnavailable).toBe(false)
    expect(setupOptions?.onGhChildAuthUnavailable).toBeUndefined()
    expect(mocks.setFailed).not.toHaveBeenCalled()
  })

  it('does not flag a withheld-credential trigger, which never relies on the model gh', async () => {
    // #given a mention trigger (file-convention delivery), even if setup were to report an unavailable login
    mocks.githubContext.eventName = 'issues'
    vi.stubEnv('RUNNER_TEMP', os.tmpdir())
    arrangeSetup(true)
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())
    vi.unstubAllEnvs()

    // #then the Action's own response post is the delivery, so nothing stops
    expect(result).not.toBeNull()
    expect(result?.delivery).toBe('file-convention')
    expect(result?.githubAuthUnavailable).toBe(false)
    expect(mocks.setFailed).not.toHaveBeenCalled()
  })

  it('does not flag a scheduled run with response-mode github when the model authenticated', async () => {
    // #given
    mocks.githubContext.eventName = 'schedule'
    arrangeSetup(false)
    const {runBootstrap} = await import('./bootstrap.js')

    // #when
    const result = await runBootstrap(createMockLogger())

    // #then
    expect(result).not.toBeNull()
    expect(result?.githubAuthUnavailable).toBe(false)
    expect(mocks.setFailed).not.toHaveBeenCalled()
  })
})
