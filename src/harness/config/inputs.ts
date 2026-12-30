import type {Result} from '@bfra.me/es/result'
import type {ObjectStoreConfig} from '@fro-bot/runtime'
import type {SecretRegistry} from '../../shared/secret-registry.js'
import type {
  ActionInputs,
  CredentialEvent,
  DeliveryExpectation,
  ModelConfig,
  OutputMode,
  ResponseMode,
  TracingInputs,
} from '../../shared/types.js'
import {Buffer} from 'node:buffer'
import process from 'node:process'
import * as core from '@actions/core'
import * as github from '@actions/github'
import {CREDENTIAL_EVENTS, parseObjectStoreSettings, selectOpenCodeGeneration} from '@fro-bot/runtime'
import {parseBrokeredPushExtraPaths} from '../../shared/brokered-push-paths.js'
import {
  DEFAULT_DEDUP_WINDOW_MS,
  DEFAULT_OPENCODE_VERSION,
  DEFAULT_SERVER_BOOTSTRAP_TIMEOUT_MS,
  DEFAULT_SESSION_RETENTION,
  DEFAULT_SYSTEMATIC_VERSION,
  DEFAULT_TIMEOUT_MS,
} from '../../shared/constants.js'
import {err, ok} from '../../shared/types.js'
import {validateJsonString, validatePositiveInteger} from '../../shared/validation.js'
import {resolveAgentStateHome} from './agent-state-home.js'
import {parseTraceInputs, takeTraceInputs} from './trace-inputs.js'

/**
 * Parse model input string in "provider/model" or "provider/model#variant" format. Splits at the first "/", then at
 * the first "#" after it.
 *
 * @param input - Model string (e.g., "anthropic/claude-sonnet-4-20250514" or "anthropic/claude-opus-5-6#xhigh")
 * @returns Parsed ModelConfig with providerID, modelID and, when given, variant
 * @throws Error if format is invalid
 */
export function parseModelInput(input: string): ModelConfig {
  const trimmed = input.trim()
  const slashIndex = trimmed.indexOf('/')
  const invalid = `Invalid model format in input "model": "${input}".`

  if (slashIndex === -1) {
    throw new Error(
      `${invalid} Expected "provider/model" or "provider/model#variant" (e.g., "anthropic/claude-sonnet-4-20250514")`,
    )
  }

  const providerID = trimmed.slice(0, slashIndex).trim()
  const [modelID = '', variant, ...extra] = trimmed
    .slice(slashIndex + 1)
    .split('#')
    .map(part => part.trim())

  if (providerID.length === 0) {
    throw new Error(`${invalid} Provider cannot be empty.`)
  }

  if (providerID.includes('#')) {
    throw new Error(`${invalid} Provider cannot contain "#".`)
  }

  if (modelID.length === 0) {
    throw new Error(`${invalid} Model ID cannot be empty.`)
  }

  if (extra.length > 0) {
    throw new Error(`${invalid} Only one "#" is allowed.`)
  }

  if (variant === '') {
    throw new Error(`${invalid} Variant cannot be empty.`)
  }

  return {providerID, modelID, ...(variant === undefined ? {} : {variant})}
}

function parseTimeoutMs(value: string, inputName = 'timeout'): number {
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${inputName} must be a non-negative integer, received: ${value}`)
  }

  const parsed = Number.parseInt(trimmed, 10)
  if (Number.isNaN(parsed) || parsed < 0) {
    throw new Error(`${inputName} must be a non-negative integer, received: ${value}`)
  }

  return parsed
}

/**
 * The last Action release that still ran OpenCode V1. A workflow that needs V1 pins the Action to this tag
 * (`fro-bot/agent@v0.137.0`); the README's "Moving to OpenCode V2" section is the rollback reference.
 */
export const LAST_V1_ACTION_RELEASE = 'v0.137.0'

const OPENCODE_VERSION_PATTERN = /^v?\d+\.\d+\.\d+(?:[.-][\w.-]+)?(?:\+[\w.-]+)?$/

const VALID_OUTPUT_MODES = ['auto', 'working-dir', 'branch-pr'] as const
const VALID_RESPONSE_MODES = ['github', 'none'] as const

// A server that has not finished starting (runtime boot, config parse, plugin loading,
// DB open) within two minutes is not going to - it will hang until the GitHub Actions
// job timeout instead of failing fast, which is the opposite of the observability this
// input exists for. 120000ms gives generous headroom over the 5000ms SDK default for a
// contended runner while still failing well inside any realistic job timeout.
const MAX_SERVER_BOOTSTRAP_TIMEOUT_MS = 120_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isForkPullRequestPayload(payload: unknown): boolean {
  if (isRecord(payload) === false) {
    return false
  }

  const pullRequest = payload.pull_request
  if (isRecord(pullRequest) === false) {
    return false
  }

  const head = pullRequest.head
  if (isRecord(head) === false) {
    return false
  }

  const repo = head.repo
  if (isRecord(repo) === false) {
    return false
  }

  return repo.fork === true
}

/**
 * Parse and validate action inputs from GitHub Actions environment.
 * Inputs are defined per RFC-001.
 *
 * @returns Result containing validated ActionInputs or an Error
 */
export interface ParseActionInputsOptions {
  /**
   * The run's secret registry: every mask below goes through it (it masks with `core.setSecret` and remembers the value for the
   * lifecycle tracer's scrubber). Absent: the values are masked with `core.setSecret` alone.
   */
  readonly registry?: SecretRegistry
  /**
   * The trace inputs the run already read, masked and removed from the environment (`readTraceInputs`, which `run` calls first
   * of everything). Absent: they are read, masked and removed here, first of everything this function does.
   */
  readonly tracing?: TracingInputs
}

export function parseActionInputs(options: ParseActionInputsOptions = {}): Result<ActionInputs, Error> {
  const {registry} = options
  const mask = (value: string): void => {
    if (registry === undefined) core.setSecret(value)
    else registry.mask(value, 'action-input')
  }
  // Tracing credentials first of everything: read, masked and removed from the environment before any required input can fail
  // and return, so a run that fails early still leaves no header unmasked and no `INPUT_TRACE-*` copy for a child to inherit.
  // The hyphen is preserved by @actions/core, as for auth-json: `trace-headers` is read from `INPUT_TRACE-HEADERS`. A run
  // that already read them (`options.tracing`) has done all of this before it called bootstrap.
  const traceInputs =
    options.tracing === undefined ? takeTraceInputs({getInput: (name: string) => core.getInput(name)}, {mask}) : null

  try {
    const awsAccessKeyId = process.env.AWS_ACCESS_KEY_ID?.trim() ?? ''
    if (awsAccessKeyId.length > 0) {
      mask(awsAccessKeyId)
    }

    const awsSecretAccessKey = process.env.AWS_SECRET_ACCESS_KEY?.trim() ?? ''
    if (awsSecretAccessKey.length > 0) {
      mask(awsSecretAccessKey)
    }

    // Required inputs
    const githubToken = core.getInput('github-token', {required: true}).trim()
    if (githubToken.length === 0) {
      return err(new Error('github-token is required but was not provided'))
    }
    // Mask the token value everywhere @actions/core controls log output. Masking is
    // by VALUE, so this also covers the GH_TOKEN/GITHUB_TOKEN copies of the same string.
    mask(githubToken)
    // Delete the raw input from env (same hyphen-key gotcha as auth-json below:
    // @actions/core maps `github-token` to `INPUT_GITHUB-TOKEN`) so the OpenCode
    // server child (spawned with `{ ...process.env }`) does not inherit this copy.
    // Note: this removes the INPUT_* copy only; provision mode still sets GH_TOKEN in this process
    // (never in $GITHUB_ENV) for the Action's own gh use.
    delete process.env['INPUT_GITHUB-TOKEN']

    const authJson = core.getInput('auth-json', {required: true}).trim()
    if (authJson.length === 0) {
      return err(new Error('auth-json is required but was not provided'))
    }
    validateJsonString(authJson, 'auth-json')
    // The whole document is masked with GitHub alone: it can be longer than the scrubber matches. Each leaf is what the
    // lifecycle tracer's scrubber is given.
    core.setSecret(authJson)
    registry?.addAuthJson(authJson)
    // @actions/core maps input names to env vars via name.replace(/ /g, '_').toUpperCase() —
    // spaces become underscores but hyphens are preserved, so `auth-json` reads from
    // `INPUT_AUTH-JSON` (not `INPUT_AUTH_JSON`). Delete the correct key so the raw secret is
    // not inherited by the OpenCode server child (spawned with `{ ...process.env }`).
    delete process.env['INPUT_AUTH-JSON']

    // Tracing: the endpoint and the credential headers were read, masked and removed from the environment at the top, so
    // nothing above can leave them behind. Never allowed to fail the run: a refused value is tracing off with one warning
    // (trace-inputs.ts). Masking is not repeated here.
    const tracing =
      options.tracing ??
      parseTraceInputs(traceInputs ?? {endpoint: '', headers: ''}, {
        warning: message => core.warning(message),
        notice: message => core.notice(message),
        info: message => core.info(message),
        mask: () => undefined,
      })

    // Optional string inputs (null if empty)
    const trustedHeadSha = core.getInput('trusted-head-sha').trim()

    const promptRaw = core.getInput('prompt').trim()
    const prompt = promptRaw.length > 0 ? promptRaw : null

    const systemPromptAppend = parseSystemPromptAppend(core.getInput('system-prompt-append'))

    const outputModeRaw = core.getInput('output-mode').trim().toLowerCase()
    const outputMode: OutputMode = outputModeRaw.length > 0 ? parseOutputMode(outputModeRaw) : 'auto'

    const responseModeRaw = core.getInput('response-mode').trim().toLowerCase()
    const responseMode: ResponseMode = responseModeRaw.length > 0 ? parseResponseMode(responseModeRaw) : 'github'

    const credentialEvents = parseCredentialEvents(core.getInput('credential-events'))

    const expectDelivery = parseExpectDelivery(core.getInput('expect-delivery'))

    const reviewSkipLabelRaw = core.getInput('review-skip-label').trim()
    const reviewSkipLabel = reviewSkipLabelRaw.length > 0 ? reviewSkipLabelRaw : null

    const brokeredPushExtraPaths = parseBrokeredPushExtraPaths(core.getInput('brokered-push-extra-paths'))

    // Optional numeric input with default
    const sessionRetentionRaw = core.getInput('session-retention').trim()
    const sessionRetention =
      sessionRetentionRaw.length > 0
        ? validatePositiveInteger(sessionRetentionRaw, 'session-retention')
        : DEFAULT_SESSION_RETENTION

    // S3 backup configuration. Defaults and validation live in the shared runtime parser; this maps inputs onto it.
    const s3BackupRaw = core.getInput('s3-backup').trim().toLowerCase()
    const s3AllowInsecureEndpointRaw = core.getInput('s3-allow-insecure-endpoint').trim().toLowerCase()

    const storeConfigResult = parseObjectStoreSettings(
      {
        enabled: s3BackupRaw === 'true',
        bucket: {value: core.getInput('s3-bucket').trim(), source: 's3-bucket'},
        region: [{value: core.getInput('aws-region').trim(), source: 'aws-region'}],
        endpoint: {value: core.getInput('s3-endpoint').trim(), source: 's3-endpoint'},
        allowInsecureEndpoint: s3AllowInsecureEndpointRaw === 'true',
        prefix: {value: core.getInput('s3-prefix').trim(), source: 's3-prefix'},
        sseEncryption: {value: core.getInput('s3-sse-encryption').trim(), source: 's3-sse-encryption'},
        sseKmsKeyId: {value: core.getInput('s3-sse-kms-key-id').trim(), source: 's3-sse-kms-key-id'},
        expectedBucketOwner: {
          value: core.getInput('s3-expected-bucket-owner').trim(),
          source: 's3-expected-bucket-owner',
        },
      },
      {region: 'optional'},
    )
    if (storeConfigResult.success === false) {
      throw storeConfigResult.error
    }

    let storeConfig: ObjectStoreConfig = storeConfigResult.data

    if (storeConfig.enabled && isForkPullRequestPayload(github.context.payload)) {
      core.warning('S3 object store is disabled for fork pull requests')
      storeConfig = {
        ...storeConfig,
        enabled: false,
      }
    }

    // RFC-013: SDK execution configuration
    const agentRaw = core.getInput('agent').trim()
    const agent = agentRaw.length > 0 ? agentRaw : null

    const modelRaw = core.getInput('model').trim()
    const model = modelRaw.length > 0 ? parseModelInput(modelRaw) : null

    const timeoutRaw = core.getInput('timeout').trim()
    const timeoutMs = timeoutRaw.length > 0 ? parseTimeoutMs(timeoutRaw) : DEFAULT_TIMEOUT_MS

    const serverBootstrapTimeoutRaw = core.getInput('server-bootstrap-timeout').trim()
    const requestedServerBootstrapTimeoutMs =
      serverBootstrapTimeoutRaw.length > 0
        ? validatePositiveInteger(serverBootstrapTimeoutRaw, 'server-bootstrap-timeout')
        : DEFAULT_SERVER_BOOTSTRAP_TIMEOUT_MS
    const serverBootstrapTimeoutMs = Math.min(requestedServerBootstrapTimeoutMs, MAX_SERVER_BOOTSTRAP_TIMEOUT_MS)
    if (serverBootstrapTimeoutMs !== requestedServerBootstrapTimeoutMs) {
      core.warning(
        `server-bootstrap-timeout of ${requestedServerBootstrapTimeoutMs}ms exceeds the maximum of ${MAX_SERVER_BOOTSTRAP_TIMEOUT_MS}ms and was clipped to ${MAX_SERVER_BOOTSTRAP_TIMEOUT_MS}ms. A server that has not started within that budget will not start.`,
      )
    }

    // Setup consolidation inputs
    const opencodeVersion = parseOpenCodeVersion(core.getInput('opencode-version').trim())

    const skipCacheRaw = core.getInput('skip-cache').trim().toLowerCase()
    const skipCache = skipCacheRaw === 'true'

    const repoSkills = parseRepoSkills(core.getInput('repo-skills'))
    const isolateAgent = parseIsolateAgent(core.getInput('isolate-agent'))
    const agentStateHome = parseAgentStateHome(core.getInput('agent-state-home'), isolateAgent)

    const systematicVersionRaw = core.getInput('systematic-version').trim()
    const systematicVersion = systematicVersionRaw.length > 0 ? systematicVersionRaw : DEFAULT_SYSTEMATIC_VERSION

    const opencodeConfigRaw = core.getInput('opencode-config').trim()
    const opencodeConfig = opencodeConfigRaw.length > 0 ? opencodeConfigRaw : null

    const systematicConfigRaw = core.getInput('systematic-config').trim()
    const systematicConfig = systematicConfigRaw.length > 0 ? systematicConfigRaw : null

    const dedupWindowRaw = core.getInput('dedup-window').trim()
    const dedupWindow =
      dedupWindowRaw.length > 0 ? parseTimeoutMs(dedupWindowRaw, 'dedup-window') : DEFAULT_DEDUP_WINDOW_MS

    // Validate opencode-config is valid JSON if provided
    if (opencodeConfig != null) {
      // Before it is checked, so a document that fails the check still never reaches a span: header tokens and keys in it are
      // secrets the Action never passes to GitHub, so only the scrubber learns them. Text that is not JSON is one secret.
      registry?.addOpencodeConfig(opencodeConfig)
      validateJsonString(opencodeConfig, 'opencode-config')

      const parsedOpencodeConfig: unknown = JSON.parse(opencodeConfig)
      const isObject = typeof parsedOpencodeConfig === 'object'
      const isNull = parsedOpencodeConfig == null
      const isArray = Array.isArray(parsedOpencodeConfig)

      if (!isObject || isNull || isArray) {
        throw new Error("Input 'opencode-config' must be a JSON object")
      }
    }

    return ok({
      githubToken,
      authJson,
      trustedHeadSha,
      prompt,
      systemPromptAppend,
      outputMode,
      responseMode,
      credentialEvents,
      expectDelivery,
      sessionRetention,
      storeConfig,
      agent,
      model,
      timeoutMs,
      serverBootstrapTimeoutMs,
      opencodeVersion,
      skipCache,
      systematicVersion,
      opencodeConfig,
      systematicConfig,
      dedupWindow,
      reviewSkipLabel,
      brokeredPushExtraPaths,
      repoSkills,
      isolateAgent,
      agentStateHome,
      tracing,
    })
  } catch (error) {
    return err(error instanceof Error ? error : new Error(String(error)))
  }
}

/**
 * OpenCode rejects a session instruction entry whose JSON-serialized value exceeds 256 KiB (HTTP 413), so the input is
 * bounded at parse time instead of failing every run at the sync. The text is operator-written policy and is never
 * echoed: the error carries only the input name and the size.
 */
const MAX_SYSTEM_PROMPT_APPEND_BYTES = 262144

function parseSystemPromptAppend(input: string): string | null {
  const value = input.trim()
  if (value.length === 0) return null

  const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8')
  if (bytes > MAX_SYSTEM_PROMPT_APPEND_BYTES) {
    throw new Error(
      `Input 'system-prompt-append' is too large: ${bytes} bytes serialized, maximum ${MAX_SYSTEM_PROMPT_APPEND_BYTES}`,
    )
  }
  return value
}

/**
 * `repo-skills` is a security opt-in, so anything other than an explicit `true` or `false` is an error rather than a
 * silent default. An empty value is the unset input.
 */
function parseRepoSkills(input: string): boolean {
  const value = input.trim().toLowerCase()
  if (value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`Invalid repo-skills value: "${input.trim()}". Valid values: true, false`)
}

/**
 * Whether the raw `isolate-agent` input asks for isolation, without parsing it: anything but unset, empty or `false` counts,
 * an unparseable value included. `run` uses it on the paths where bootstrap failed before it could hand back the parsed
 * input, so a run that asked for isolation never reads the shared log directory as if it had not.
 */
export function isIsolationRequested(input: string): boolean {
  const value = input.trim().toLowerCase()
  return value !== '' && value !== 'false'
}

/**
 * `isolate-agent` is a security opt-in that changes how the server is launched, so anything other than an explicit
 * `true` or `false` is an error rather than a silent opt-out. An empty value is the unset input.
 */
function parseIsolateAgent(input: string): boolean {
  const value = input.trim().toLowerCase()
  if (value === '' || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`Invalid isolate-agent value: "${input.trim()}". Valid values: true, false`)
}

/**
 * `agent-state-home` only means something with isolation: without it the agent runs as the runner and already owns its own
 * `XDG_STATE_HOME`. So it is ignored there (said once, at info, and not validated). With isolation an unusable value fails
 * the run here, at config, before any account or handoff exists; see {@link resolveAgentStateHome} for the rules.
 */
function parseAgentStateHome(input: string, isolateAgent: boolean): string | null {
  const value = input.trim()
  if (value.length === 0) return null
  if (!isolateAgent) {
    core.info('agent-state-home is ignored because isolate-agent is not enabled')
    return null
  }
  const resolved = resolveAgentStateHome(value, process.env.GITHUB_WORKSPACE)
  if (!resolved.success) throw resolved.error
  return resolved.data
}

/**
 * Resolve the `opencode-version` input. The Action runs exactly one OpenCode release: the recorded V2 pin. Unset and
 * `latest` mean that pin, and the pin itself is accepted with or without a `v` prefix, normalized to one spelling.
 *
 * Everything else is an input error, decided here before setup can look anything up or download anything. A V1 value
 * (stock or harness build, either spelling) says V1 is no longer run. Any other V2 version is refused too. Setup's
 * stock-V2 policy would reject it as well, but only after setup has started; failing here means no network call and
 * one error for every unsupported value.
 *
 * `latest` is mapped first because `selectOpenCodeGeneration` cannot read it.
 */
function parseOpenCodeVersion(input: string): string {
  if (input.length === 0 || input === 'latest') {
    return DEFAULT_OPENCODE_VERSION
  }

  // Same shape the installer accepts (a path-traversal guard there too), checked here so a malformed value is an input
  // error and never reaches a download URL.
  const generation = OPENCODE_VERSION_PATTERN.test(input) ? selectOpenCodeGeneration(input) : null
  if (generation === null || generation.success === false) {
    throw new Error(
      `Input 'opencode-version' value "${input}" is not an OpenCode version. Leave it unset to use the pinned OpenCode V2 release (${DEFAULT_OPENCODE_VERSION}).`,
    )
  }

  if (generation.data === 'v1') {
    throw new Error(
      `Input 'opencode-version' value "${input}" selects OpenCode V1, which this Action no longer runs. ` +
        `Leave the input unset to use the pinned OpenCode V2 release (${DEFAULT_OPENCODE_VERSION}), ` +
        `or pin the Action itself to fro-bot/agent@${LAST_V1_ACTION_RELEASE} to keep running V1. ` +
        `See "Moving to OpenCode V2" in the README.`,
    )
  }

  if (input !== DEFAULT_OPENCODE_VERSION && input !== `v${DEFAULT_OPENCODE_VERSION}`) {
    throw new Error(
      `Input 'opencode-version' value "${input}" is not the pinned OpenCode V2 release: only the recorded release ` +
        `(${DEFAULT_OPENCODE_VERSION}) is supported. Leave the input unset to use it.`,
    )
  }

  return DEFAULT_OPENCODE_VERSION
}

function parseOutputMode(input: string): OutputMode {
  switch (input) {
    case 'auto':
    case 'working-dir':
    case 'branch-pr':
      return input
    default:
      throw new Error(`Invalid output-mode value: "${input}". Valid values: ${VALID_OUTPUT_MODES.join(', ')}`)
  }
}

export function parseResponseMode(input: string): ResponseMode {
  switch (input) {
    case 'github':
    case 'none':
      return input
    default:
      throw new Error(`Invalid response-mode value: "${input}". Valid values: ${VALID_RESPONSE_MODES.join(', ')}`)
  }
}

/**
 * Parses `credential-events`: a comma-separated list of the exact event names in `CREDENTIAL_EVENTS`. Whitespace around a
 * name and empty entries are ignored, and a repeated name counts once. Anything else (an unknown event, a wildcard) is an
 * input error, so a typo can never read as "provision on every event".
 */
export function parseCredentialEvents(raw: string): readonly CredentialEvent[] {
  const known: readonly string[] = CREDENTIAL_EVENTS
  const events: CredentialEvent[] = []
  for (const entry of raw.split(',')) {
    const name = entry.trim()
    if (name.length === 0) continue
    const event = CREDENTIAL_EVENTS.find(candidate => candidate === name)
    if (event === undefined) {
      throw new Error(
        `Invalid credential-events value: "${name}". Valid values (comma-separated, exact names, no wildcards): ${known.join(', ')}`,
      )
    }
    if (!events.includes(event)) events.push(event)
  }
  return events
}

const EXPECT_DELIVERY_FORM = /^(comment|update):([1-9]\d*)$/

/** Parses `expect-delivery`: empty is off, `comment:<n>` / `update:<n>` name an item, `infer` is the receipt form. */
export function parseExpectDelivery(raw: string): DeliveryExpectation {
  const input = raw.trim()
  if (input.length === 0) return {kind: 'off'}
  if (input === 'infer') return {kind: 'infer'}
  const match = EXPECT_DELIVERY_FORM.exec(input)
  const number = match === null ? Number.NaN : Number(match[2])
  if (match !== null && Number.isSafeInteger(number)) {
    return {kind: match[1] === 'comment' ? 'comment' : 'update', number}
  }
  throw new Error('Invalid expect-delivery value. Valid values: comment:<number>, update:<number>, infer, or empty')
}
