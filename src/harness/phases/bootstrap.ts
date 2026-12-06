import type {
  CredentialDisposition,
  DeliveryExpectation,
  ResponseDelivery,
  ResponseFilePathCandidates,
} from '@fro-bot/runtime'
import type {EnsureOpenCodeResult} from '../../features/agent/types.js'
import type {SandboxToolPaths} from '../../services/setup/sandbox-preflight.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {SecretRegistry} from '../../shared/secret-registry.js'
import type {ActionInputs, TracingInputs} from '../../shared/types.js'
import * as crypto from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import * as github from '@actions/github'
import {
  buildAttachmentDir,
  buildDeliveryReceiptPath,
  buildResponseFileDir,
  buildResponseFilePathCandidates,
  ensureOpenCodeAvailable,
  resolveResponseDelivery,
} from '@fro-bot/runtime'
import {createExecAdapter} from '../../services/setup/adapters.js'
import {assertNoPersistedGitCredentials} from '../../services/setup/git-credential-check.js'
import {createRuntimeSetupAdapter} from '../../services/setup/runtime-setup-adapter.js'
import {createSandboxPreflightDeps, runSandboxPreflight} from '../../services/setup/sandbox-preflight.js'
import {getGitHubRunAttempt, getGitHubRunId, getGitHubWorkspace} from '../../shared/env.js'
import {createLogger} from '../../shared/logger.js'
import {parseActionInputs} from '../config/inputs.js'
import {STATE_KEYS} from '../config/state-keys.js'
import {recordRunGhConfigDir} from './gh-config.js'
import {resolveMentionCredential} from './mention-credential.js'
import {createSandboxLifecycle, type SandboxLifecycle, type SandboxSignalTrace} from './sandbox-lifecycle.js'

export interface BootstrapPhaseResult {
  readonly inputs: ActionInputs
  readonly logger: Logger
  readonly opencodeResult: EnsureOpenCodeResult
  /**
   * How the model's reply is delivered, resolved once here from the raw event name (see `resolveResponseDelivery`).
   * Threaded to the prompt builder (which posting instructions the model sees) and to the finalize phase (whether to
   * read `responseFilePath` and post on the model's behalf).
   */
  readonly delivery: ResponseDelivery
  /**
   * Whether the model receives the GitHub credential, resolved with `delivery` in one decision. Every later phase reads
   * it from here; none resolves its own.
   */
  readonly credential: CredentialDisposition
  /**
   * `true` only for a run that holds the credential and has something to deliver (`model-gh`, or a mention event listed in
   * `credential-events`) whose own `gh` ended up with no credential; absent otherwise. The run decides what that costs,
   * after routing has said the event is worth running at all.
   */
  readonly githubAuthUnavailable?: boolean
  /**
   * The `expect-delivery` declaration in force: the input for a `model-gh` run, `off` for every other delivery (the
   * declaration is ignored there, with one warning). Later phases read the effective value from here.
   */
  readonly expectDelivery: DeliveryExpectation
  /**
   * The exact run+attempt+nonce scoped path (outside the checkout, under
   * `RUNNER_TEMP`) the model must write its response to, generated once here
   * and shared verbatim with the prompt and the finalize reader. Non-null iff
   * `delivery === 'file-convention'`. The run-scoped directory is created (and
   * asserted not to already contain this nonce file) before the model ever
   * runs, closing the workspace-preseed and stale-file-replay attacks.
   */
  readonly responseFilePath: string | null
  readonly responseFilePathCandidates: ResponseFilePathCandidates | null
  /**
   * The absolute, nonce'd path the agent writes its delivery receipt to. Set only for a `model-gh` run declared `infer`;
   * its directory exists and does not already hold that file. Null or absent otherwise.
   */
  readonly deliveryReceiptPath?: string | null
  /** Trusted PR head SHA captured by workflow setup; empty when brokered push is unavailable. */
  readonly trustedHeadSha: string
  /**
   * Absolute paths of the privileged tools the sandbox uses. Non-null iff `isolate-agent` is on and the runner passed
   * the preflight; null means the run is not isolated.
   */
  readonly sandboxTools: SandboxToolPaths | null
  /**
   * The `isolate-agent` lifecycle, created here so the run owns it before anything can fail: whichever path the run
   * takes, `run.ts` releases it (the release is memoized) and learns whether the sandbox was restored. Null or absent
   * when the run is not isolated.
   */
  readonly sandbox?: SandboxLifecycle | null
}

/** What the run hands bootstrap beyond its logger. Every field is optional: a caller with none gets the plain behaviour. */
export interface BootstrapOptions {
  /** The run's secret registry: every input mask goes through it. */
  readonly registry?: SecretRegistry
  /** The trace inputs `run` already read, masked and removed from the environment. Absent: bootstrap reads them. */
  readonly tracing?: TracingInputs
  /** The bootstrap span: the installs are its children. */
  readonly traceSpan?: LifecycleSpan
  /** What the lifecycle trace does when a signal reaches the sandbox's handler. Only an isolated run has one. */
  readonly signalTrace?: SandboxSignalTrace
}

export async function runBootstrap(
  bootstrapLogger: Logger,
  bootstrapOptions: BootstrapOptions = {},
): Promise<BootstrapPhaseResult | null> {
  // The isolated agent's `PATH` is built from this, read before setup's `core.addPath` prepends the OpenCode directory.
  const runnerPath = process.env.PATH
  const inputsResult = parseActionInputs({
    ...(bootstrapOptions.registry === undefined ? {} : {registry: bootstrapOptions.registry}),
    ...(bootstrapOptions.tracing === undefined ? {} : {tracing: bootstrapOptions.tracing}),
  })

  if (!inputsResult.success) {
    core.setFailed(`Invalid inputs: ${inputsResult.error.message}`)
    return null
  }

  const inputs = inputsResult.data
  const logger = createLogger({phase: 'main'})

  logger.info('Action inputs parsed', {
    sessionRetention: inputs.sessionRetention,
    s3Backup: inputs.storeConfig.enabled,
    hasGithubToken: inputs.githubToken.length > 0,
    hasPrompt: inputs.prompt != null,
    outputMode: inputs.outputMode,
    agent: inputs.agent,
    hasModelOverride: inputs.model != null,
    timeoutMs: inputs.timeoutMs,
  })

  if (inputs.skipCache) {
    core.saveState(STATE_KEYS.SKIP_CACHE, 'true')
  }

  // Fail closed before any setup, credential check or directory creation: an unsupported runner leaves nothing to
  // undo. Skipped entirely (no check, no log) when the input is off.
  let sandboxTools: SandboxToolPaths | null = null
  if (inputs.isolateAgent) {
    // From the input, not from a sandbox that started: an isolated run whose sandbox never starts (the account already
    // exists, an earlier step's sandbox is unconfirmed) still must not read or publish anything from the shared paths.
    core.saveState(STATE_KEYS.ISOLATED_RUN, 'true')
    const preflight = await runSandboxPreflight({...createSandboxPreflightDeps(createExecAdapter(), logger)})
    if (!preflight.ok) {
      core.setFailed(preflight.message)
      return null
    }
    sandboxTools = preflight.tools
  }

  // The one credential and delivery decision for this run, from the raw event name, before setup provisions anything.
  const decision = resolveResponseDelivery(github.context.eventName, inputs.responseMode, inputs.credentialEvents)
  const {delivery} = decision
  const listedEvents: readonly string[] = inputs.credentialEvents
  const listedMentionEvent = listedEvents.includes(github.context.eventName)
  // A listed mention event keeps the credential unless it is about a pull request from a fork, or whose head cannot be
  // resolved: the run still happens and the Action still replies, but the model holds no token. Decided here, before the
  // persisted-credential check, the gh login and the git helper, so all of them key on the final credential.
  const credential: CredentialDisposition =
    decision.credential === 'provision' && listedMentionEvent
      ? await resolveMentionCredential({githubToken: inputs.githubToken, logger})
      : decision.credential

  // Preflight fail-closed assertion: for withhold runs, the checkout must
  // carry no persisted git credentials before the model ever starts — a
  // `persist-credentials: true` (the actions/checkout default) or a
  // credentialed remote URL would let the model's bash exfiltrate the same
  // token this delivery mode is designed to keep out of its reach.
  //
  // With `isolate-agent` the check runs on every trigger: the checkout is handed to the sandbox user with read access, so
  // an `http.*.extraheader` left in `.git/config` by `actions/checkout` is readable by the model even when the trigger
  // provisions a credential on purpose (that credential is a different, narrower grant than the checkout's token).
  //
  // A provisioned run without isolation on a mention event the operator listed in `credential-events` runs it too: git sends
  // a persisted `extraheader` before it asks any credential helper, so the checkout's token would beat the `gh` helper the
  // agent's `git push` relies on. `schedule` and `workflow_dispatch` keep the credential provisioned as before and are not
  // checked: a default checkout works there today.
  if (credential === 'withhold' || inputs.isolateAgent || listedMentionEvent) {
    const workspaceDir = process.env.GITHUB_WORKSPACE ?? process.cwd()
    const credentialCheck = await assertNoPersistedGitCredentials(createExecAdapter(), workspaceDir, logger)
    if (credentialCheck.success === false) {
      core.setFailed(
        credential === 'withhold'
          ? `Refusing to proceed with credential withheld: ${credentialCheck.error}`
          : inputs.isolateAgent
            ? `Refusing to proceed with isolate-agent: the checkout carries a persisted git credential the agent user could read (${credentialCheck.error}). Set \`persist-credentials: false\` on actions/checkout.`
            : `Refusing to proceed on a mention event listed in credential-events: the checkout carries a persisted git credential that git would send instead of the credential helper the agent's \`git push\` uses (${credentialCheck.error}). Set \`persist-credentials: false\` on actions/checkout.`,
      )
      return null
    }
  }

  let expectDelivery = inputs.expectDelivery
  if (expectDelivery.kind !== 'off' && delivery !== 'model-gh') {
    core.warning(
      `expect-delivery is ignored for ${delivery} delivery: it applies only to runs where the agent posts to GitHub itself (model-gh)`,
    )
    expectDelivery = {kind: 'off'}
  }

  const responseFile = await resolveResponseFilePath(delivery, logger)
  const deliveryReceiptPath = await resolveDeliveryReceiptPath(delivery, expectDelivery, logger)

  // Set by setup while it runs: the model's own `gh` is left without a credential although the run was to provision one.
  // Every run that holds the credential and has something to deliver listens: `schedule` and `workflow_dispatch` (`model-gh`,
  // where the model writes to GitHub through `gh`) and a mention event listed in `credential-events` (`file-convention`,
  // where the model pushes and opens a PR through `gh` and `git` while the Action posts the reply). Without a login the
  // `gh` and the git credential helper would fall back to whatever the runner already holds. Listening hands setup's decision
  // to the run, which stops the run once it knows the run has something to deliver (`githubAuthUnavailable`).
  // A listed event listens in every response mode: its model still pushes and opens PRs with `gh` and `git` under
  // `response-mode: none`, so a missing login would leave it on the runner's own. `schedule` and `workflow_dispatch` with
  // `none` deliver nothing through `gh` and keep setup's warning and its failures, as does a withheld run.
  let ghChildAuthUnavailable = false
  const opencodeResult = await ensureOpenCodeAvailable(
    {
      logger,
      opencodeVersion: inputs.opencodeVersion,
      githubToken: inputs.githubToken,
      authJson: inputs.authJson,
      systematicVersion: inputs.systematicVersion,
      opencodeConfig: inputs.opencodeConfig,
      systematicConfig: inputs.systematicConfig,
      credential,
    },
    createRuntimeSetupAdapter({
      recordGhConfigDir: recordRunGhConfigDir,
      ...(credential === 'provision' && (delivery !== 'none' || listedMentionEvent)
        ? {
            onGhChildAuthUnavailable: () => {
              ghChildAuthUnavailable = true
            },
          }
        : {}),
      ...(bootstrapOptions.traceSpan === undefined ? {} : {traceSpan: bootstrapOptions.traceSpan}),
    }),
  )

  logger.info('OpenCode ready', {version: opencodeResult.version})

  core.saveState(STATE_KEYS.S3_ENABLED, String(inputs.storeConfig.enabled))
  core.saveState(STATE_KEYS.S3_BUCKET, inputs.storeConfig.bucket)
  core.saveState(STATE_KEYS.S3_REGION, inputs.storeConfig.region)
  core.saveState(STATE_KEYS.S3_PREFIX, inputs.storeConfig.prefix)
  core.saveState(STATE_KEYS.S3_ENDPOINT, inputs.storeConfig.endpoint ?? '')
  core.saveState(STATE_KEYS.S3_EXPECTED_BUCKET_OWNER, inputs.storeConfig.expectedBucketOwner ?? '')
  core.saveState(STATE_KEYS.S3_ALLOW_INSECURE_ENDPOINT, String(inputs.storeConfig.allowInsecureEndpoint === true))
  core.saveState(STATE_KEYS.S3_SSE_ENCRYPTION, inputs.storeConfig.sseEncryption ?? '')
  core.saveState(STATE_KEYS.S3_SSE_KMS_KEY_ID, inputs.storeConfig.sseKmsKeyId ?? '')
  bootstrapLogger.debug('Bootstrap phase completed', {opencodeVersion: opencodeResult.version})

  return {
    inputs,
    logger,
    opencodeResult,
    delivery,
    credential,
    githubAuthUnavailable: ghChildAuthUnavailable,
    expectDelivery,
    responseFilePath: responseFile?.responseFilePath ?? null,
    responseFilePathCandidates: responseFile?.responseFilePathCandidates ?? null,
    deliveryReceiptPath,
    trustedHeadSha: inputs.trustedHeadSha,
    sandboxTools,
    sandbox: createRunSandbox(
      sandboxTools,
      // Both files live in one run-scoped directory, which the isolated agent needs to be able to write.
      responseFile?.responseFilePath ?? deliveryReceiptPath,
      runnerPath,
      // `opencodeResult.path` is the executable setup resolved; the agent's `PATH` wants its directory.
      path.isAbsolute(opencodeResult.path) ? path.dirname(opencodeResult.path) : null,
      // And the executable itself, which the guard in front of the agent's `opencode` runs for `--version` (#2369).
      path.isAbsolute(opencodeResult.path) ? opencodeResult.path : null,
      inputs.agentStateHome,
      bootstrapOptions.signalTrace,
    ),
  }
}

/** The lifecycle for an isolated run, or null. Every state change is written for the post hook. */
function createRunSandbox(
  tools: SandboxToolPaths | null,
  responseFilePath: string | null,
  runnerPath: string | undefined,
  opencodeDirectory: string | null,
  opencodeBinaryPath: string | null,
  agentStateHome: string | null,
  signalTrace: SandboxSignalTrace | undefined,
): SandboxLifecycle | null {
  if (tools === null) return null
  const runnerTemp = process.env.RUNNER_TEMP?.trim() ?? ''
  return createSandboxLifecycle({
    tools,
    env: process.env,
    runnerPath,
    opencodeDirectory,
    opencodeBinaryPath,
    workspacePath: getGitHubWorkspace(),
    agentStateHome,
    responseDir: responseFilePath === null ? null : path.dirname(responseFilePath),
    attachmentDir:
      runnerTemp.length === 0
        ? null
        : buildAttachmentDir({runnerTemp, runId: getGitHubRunId(), runAttempt: getGitHubRunAttempt()}),
    logger: createLogger({phase: 'sandbox'}),
    recordState: state => core.saveState(STATE_KEYS.SANDBOX_STATE, state),
    ...(signalTrace === undefined ? {} : {signalTrace}),
  })
}

/**
 * For a `model-gh` run declared `infer`, builds the nonce'd receipt path in the run-scoped response directory (outside
 * the checkout, under `RUNNER_TEMP`), creates the directory and asserts the file does not already exist. The agent
 * learns the path only from the prompt. Returns `null` for every other run.
 */
async function resolveDeliveryReceiptPath(
  delivery: ResponseDelivery,
  expectDelivery: DeliveryExpectation,
  logger: Logger,
): Promise<string | null> {
  if (delivery !== 'model-gh' || expectDelivery.kind !== 'infer') return null

  const runnerTemp = process.env.RUNNER_TEMP
  if (runnerTemp == null || runnerTemp.trim().length === 0) {
    throw new Error('RUNNER_TEMP is required for the delivery receipt but was not set')
  }

  const receiptPath = buildDeliveryReceiptPath({
    runnerTemp,
    runId: getGitHubRunId(),
    runAttempt: getGitHubRunAttempt(),
    nonce: crypto.randomUUID(),
  })
  await fs.mkdir(path.dirname(receiptPath), {recursive: true})

  const alreadyExists = await fs
    .lstat(receiptPath)
    .then(() => true)
    .catch(() => false)
  if (alreadyExists) {
    throw new Error(
      `Delivery receipt already exists before execution (preseed guard tripped) in directory: ${path.dirname(receiptPath)}`,
    )
  }

  logger.debug('Resolved delivery receipt path', {directory: path.dirname(receiptPath)})
  return receiptPath
}

/**
 * For `file-convention` delivery, generates a nonce, builds the run-scoped
 * response-file path/dir (outside the checkout, under `RUNNER_TEMP`), and
 * creates the directory. Asserts the nonce file does not already exist —
 * defense-in-depth against a preexisting file even though `RUNNER_TEMP` is
 * outside the checkout and therefore not attacker-controlled. Returns `null`
 * for every other delivery mode.
 */
async function resolveResponseFilePath(
  delivery: ResponseDelivery,
  logger: Logger,
): Promise<{
  readonly responseFilePath: string
  readonly responseFilePathCandidates: ResponseFilePathCandidates
} | null> {
  if (delivery !== 'file-convention') {
    return null
  }

  const runnerTemp = process.env.RUNNER_TEMP
  if (runnerTemp == null || runnerTemp.trim().length === 0) {
    throw new Error('RUNNER_TEMP is required for file-convention response delivery but was not set')
  }

  const runId = getGitHubRunId()
  const runAttempt = getGitHubRunAttempt()
  const nonce = crypto.randomUUID()
  const workspaceDir = process.env.GITHUB_WORKSPACE

  const dir = buildResponseFileDir({runnerTemp, runId, runAttempt})
  const responseFilePathCandidates = buildResponseFilePathCandidates({
    runnerTemp,
    runId,
    runAttempt,
    nonce,
    workspaceDir,
  })
  const filePath = responseFilePathCandidates.expectedPath

  await fs.mkdir(dir, {recursive: true})

  const candidatePaths = [responseFilePathCandidates.expectedPath, ...responseFilePathCandidates.fallbackPaths]
  for (const candidatePath of candidatePaths) {
    const alreadyExists = await fs
      .stat(candidatePath)
      .then(stats => stats.isFile())
      .catch(() => false)
    if (alreadyExists) {
      throw new Error(
        `Response file already exists before execution (preseed guard tripped) in directory: ${path.dirname(candidatePath)}`,
      )
    }
  }

  logger.debug('Resolved response file path', {directory: path.dirname(filePath)})
  return {responseFilePath: filePath, responseFilePathCandidates}
}
