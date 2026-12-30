import type {OutputModeMigrationState} from '@fro-bot/runtime'
import type {ExecAdapter} from '../../services/setup/types.js'
import type {Logger} from '../../shared/logger.js'
import {createHash} from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import * as core from '@actions/core'
import {runTrustedGit} from '../../features/delegated/trusted-git.js'
import {isRunCancelled} from '../../shared/cancellation.js'
import {toErrorMessage} from '../../shared/errors.js'
import {htmlCodeSpans, htmlParagraph, htmlText} from '../../shared/summary-html.js'

/**
 * Warns when a run that never chose an `output-mode` leaves uncommitted edits behind: `auto` resolves to `working-dir`,
 * which expects a later step to collect them, and without one they vanish with the runner.
 *
 * Each read is one `git status` plus a content hash of every path it lists, so a file that was already dirty and is edited
 * again is seen. It costs a stat walk of the checkout and reading the dirty files, not the whole repository.
 *
 * Nothing here changes the run: every failure is logged and the check is skipped.
 */

/** Time one read of the checkout may take. */
const READ_BUDGET_MS = 30_000
/** The same once the run is cancelled: the runner is about to kill the process. */
const CANCELLED_READ_BUDGET_MS = 2_000
/** A larger file is compared by size and modification time instead of content. */
const MAX_HASHED_BYTES = 16 * 1024 * 1024
const MAX_LISTED_PATHS = 10
const MAX_PATH_CHARS = 200

const FIX =
  'To fix this, set `output-mode: branch-pr` so the agent opens a pull request. If a later step collects the edits, set `output-mode: working-dir`.'

export interface DiscardedEditsCheck {
  /** Records what is already uncommitted. Call it just before the agent starts. */
  readonly takeBaseline: (outputMode: OutputModeMigrationState) => Promise<void>
  /** Warns about what changed since the baseline. Call it after the agent stopped. Does nothing without a baseline. */
  readonly report: () => Promise<void>
}

export interface DiscardedEditsCheckOptions {
  readonly execAdapter: ExecAdapter
  readonly workspace: string
  /** `isolate-agent` is on, so git never runs inside a submodule (see `reconstruct-changes.ts`). */
  readonly isolated: boolean
  readonly logger: Logger
}

/** Uncommitted and untracked paths, each with a fingerprint of what is there. */
type Snapshot = ReadonlyMap<string, string>

export function createDiscardedEditsCheck(options: DiscardedEditsCheckOptions): DiscardedEditsCheck {
  const {execAdapter, workspace, isolated, logger} = options
  let baseline: Snapshot | null = null

  const skip = (reason: string): null => {
    logger.warning('Could not check the checkout for uncommitted edits', {reason})
    return null
  }

  const readSnapshot = async (): Promise<Snapshot | null> => {
    try {
      try {
        await fs.lstat(path.join(workspace, '.git'))
      } catch {
        logger.debug('Not checking for uncommitted edits: the workspace is not a git checkout')
        return null
      }

      const budgetMs = isRunCancelled() ? CANCELLED_READ_BUDGET_MS : READ_BUDGET_MS
      const deadline = Date.now() + budgetMs
      const status = await runTrustedGit(
        execAdapter,
        [
          // The trusted environment reads no global config, where `actions/checkout` records this.
          '-c',
          `safe.directory=${workspace}`,
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--no-renames',
          isolated ? '--ignore-submodules=dirty' : '--ignore-submodules=none',
        ],
        workspace,
        {timeoutMs: budgetMs, requireTimeout: true},
      )
      if (status.kind !== 'completed') return skip(`git status ${status.kind}`)
      if (status.exitCode !== 0) return skip(`git status exited ${status.exitCode}: ${status.stderr.trim()}`)

      const snapshot = new Map<string, string>()
      // Each record is `XY <path>`; without renames there is never a second path.
      for (const record of status.stdout.split('\0')) {
        if (record.length === 0) continue
        if (Date.now() > deadline) return skip('reading the changed files took too long')
        const file = record.slice(3)
        snapshot.set(file, await fingerprint(path.join(workspace, file)))
      }
      return snapshot
    } catch (error) {
      return skip(toErrorMessage(error))
    }
  }

  return {
    takeBaseline: async outputMode => {
      // Only a run that never chose: an explicit `working-dir` caller collects the edits itself.
      if (outputMode.resolved !== 'working-dir' || outputMode.requested === 'explicit') return
      baseline = await readSnapshot()
    },
    report: async () => {
      const before = baseline
      baseline = null
      if (before === null) return
      const after = await readSnapshot()
      if (after === null) return
      const changed = [...after].filter(([file, print]) => before.get(file) !== print).map(([file]) => file)
      if (changed.length > 0) await warn(changed, logger)
    },
  }
}

async function fingerprint(file: string): Promise<string> {
  try {
    const stats = await fs.lstat(file)
    if (stats.isSymbolicLink()) return `link:${await fs.readlink(file)}`
    // A submodule or a nested repository. Anything else that is not a regular file is never opened.
    if (!stats.isFile()) return stats.isDirectory() ? 'directory' : 'other'
    const executable = (stats.mode & 0o100) !== 0
    if (stats.size > MAX_HASHED_BYTES) return `large:${executable}:${stats.size}:${stats.mtimeMs}`
    const content = await fs.readFile(file)
    return `file:${executable}:${createHash('sha256').update(content).digest('hex')}`
  } catch (error) {
    // A deleted file lands here with ENOENT.
    return `unreadable:${(error as NodeJS.ErrnoException).code ?? 'unknown'}`
  }
}

/**
 * A path is untrusted text. It is quoted on one line with control and invisible characters escaped, and `::` and `##[`,
 * which the runner reads as commands, broken up. `core.warning` encodes `%`.
 */
function quotePath(file: string): string {
  const shown = file.length > MAX_PATH_CHARS ? `${file.slice(0, MAX_PATH_CHARS)}…` : file
  return JSON.stringify(shown)
    .replaceAll(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      character => String.raw`\u` + (character.codePointAt(0) ?? 0).toString(16).padStart(4, '0'),
    )
    .replaceAll('::', String.raw`:\u003a`)
    .replaceAll('##[', String.raw`#\u0023[`)
}

async function warn(changed: readonly string[], logger: Logger): Promise<void> {
  try {
    const count = changed.length === 1 ? '1 file' : `${changed.length} files`
    const rest = changed.length - MAX_LISTED_PATHS
    const listed = changed.slice(0, MAX_LISTED_PATHS).map(quotePath).join(', ')
    const found = `This run left uncommitted edits that will be discarded. ${count}: ${listed}${rest > 0 ? `, and ${rest} more` : ''}.`
    core.warning(`${found} ${FIX}`)
    core.summary.addRaw(`${htmlParagraph(`${htmlText(found)} ${htmlCodeSpans(FIX)}`)}\n`)
    await core.summary.write()
  } catch (error) {
    logger.debug('Could not report uncommitted edits', {error: toErrorMessage(error)})
  }
}
