import type {Buffer} from 'node:buffer'
import type {CredentialDisposition} from '@fro-bot/runtime'

import type {Logger} from '../../shared/logger.js'

// Re-export Logger for convenience in setup modules
export type {Logger}

/**
 * Setup action inputs (parsed from action.yaml)
 */
export interface SetupInputs {
  readonly opencodeVersion: string
  readonly authJson: string
  readonly appId: string | null
  readonly privateKey: string | null
  readonly opencodeConfig: string | null
  readonly systematicConfig: string | null
  readonly systematicVersion: string
  /**
   * Whether the child's GitHub token should be withheld ('withhold') or
   * provisioned as today ('provision'). Resolved once at bootstrap from the
   * raw event name via `resolveResponseDelivery` (see @fro-bot/runtime).
   */
  readonly credential: CredentialDisposition
}

/**
 * Setup action result summary
 */
export interface SetupResult {
  /** Install DIRECTORY — what `core.addPath` consumes and the `opencode-path` output reports. */
  readonly opencodePath: string
  /** The executable inside `opencodePath`. Use this for anything that spawns OpenCode. */
  readonly opencodeBinaryPath: string
  readonly opencodeVersion: string
  readonly ghAuthenticated: boolean
  readonly toolsCacheStatus: 'hit' | 'miss'
  readonly duration: number
}

/**
 * OpenCode CLI installation result
 */
export interface OpenCodeInstallResult {
  readonly path: string
  readonly version: string
  readonly cached: boolean
}

/**
 * GitHub CLI authentication result
 */
export interface GhAuthResult {
  readonly authenticated: boolean
  readonly method: 'app-token' | 'github-token' | 'none'
  readonly botLogin: string | null
  /**
   * `true` when the child credential was to be provisioned and the model's own `gh` still has none: no token, a login that
   * failed or timed out, or a config directory that could not be set up. Always `false` when the credential is withheld,
   * since no login is attempted there.
   */
  readonly childAuthUnavailable: boolean
}

/**
 * Platform information for binary downloads
 */
export interface PlatformInfo {
  readonly os: string
  readonly arch: string
  readonly ext: string
}

// Auth config types for auth.json population
// These match OpenCode's expected auth.json format

export interface OAuthAuth {
  readonly type: 'oauth'
  readonly refresh: string
  readonly access: string
  readonly expires: number
  readonly enterpriseUrl?: string
}

export interface ApiAuth {
  readonly type: 'api'
  readonly key: string
}

export interface WellKnownAuth {
  readonly type: 'wellknown'
  readonly key: string
  readonly token: string
}

export type AuthInfo = ApiAuth | OAuthAuth | WellKnownAuth

/**
 * Auth configuration mapping provider IDs to auth info
 * Example: { "anthropic": { "type": "api", "key": "sk-ant-..." } }
 */
export type AuthConfig = Record<string, AuthInfo>

/**
 * Prompt context extracted from GitHub Actions environment
 */
export interface PromptContext {
  readonly eventName: string
  readonly repo: string
  readonly ref: string
  readonly actor: string
  readonly issueNumber: number | null
  readonly issueTitle: string | null
  readonly commentBody: string | null
  readonly prNumber: number | null
}

/**
 * Adapter for tool-cache operations (for testing)
 */
export interface ToolCacheAdapter {
  readonly find: (toolName: string, version: string, arch?: string) => string
  readonly downloadTool: (url: string) => Promise<string>
  readonly extractTar: (file: string) => Promise<string>
  readonly extractZip: (file: string) => Promise<string>
  readonly cacheDir: (sourceDir: string, tool: string, version: string, arch?: string) => Promise<string>
}

/**
 * Adapter for exec operations (for testing)
 */
export interface ExecAdapter {
  readonly exec: (commandLine: string, args?: string[], options?: ExecOptions) => Promise<number>
  /**
   * Runs a child with a timeout and resolves with its exit code; unlike exec, it does not
   * throw for a non-zero exit code. The silent and ignoreReturnCode options are accepted for
   * compatibility but ignored by this adapter; output is forwarded only to attached listeners.
   */
  readonly execWithTimeout?: (
    commandLine: string,
    args: string[] | undefined,
    timeoutMs: number,
    options?: ExecOptions,
  ) => Promise<number | 'timed-out'>
  readonly getExecOutput: (commandLine: string, args?: string[], options?: ExecOptions) => Promise<ExecOutput>
}

export interface ExecOptions {
  /**
   * Called once, by `execWithTimeout` only, at the moment a command outlives its budget and before anything is signalled, with a
   * listing of the process (and its descendants) that is still running. For diagnosing a hang; it must not throw.
   */
  readonly onTimeout?: (processSnapshot: string) => void
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly silent?: boolean
  readonly ignoreReturnCode?: boolean
  /** Bytes written to the child's stdin (e.g. `@actions/exec`'s `options.input`). Never pass secrets via argv. */
  readonly input?: Buffer
  readonly listeners?: {
    readonly stdout?: (data: Buffer) => void
    readonly stderr?: (data: Buffer) => void
  }
}

export interface ExecOutput {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}
