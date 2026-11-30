import type {Logger} from '../../shared/logger.js'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {toErrorMessage} from '../../shared/errors.js'

/** The name prefix of the directory, so one under `RUNNER_TEMP` is recognizable. Never used to find a directory to delete. */
export const AGENT_TMP_DIR_PREFIX = 'fro-bot-agent-tmp-'

// The directory this invocation created, or null. The one source of truth for the end-of-run removal: cleanup deletes exactly
// this path, never a name derived from the run id (a persistent runner's `RUNNER_TEMP` can hold an earlier run's, or another
// job's, directory of the same shape).
let recordedDir: string | null = null

/** Records (or, with `null`, forgets) the directory this invocation created. Same process only: `RUNNER_TEMP` is wiped per job. */
export function recordAgentTmpDirectory(dir: string | null): void {
  recordedDir = dir
}

/**
 * The private `TMPDIR` of a run that is not isolated: a fresh 0700 directory under `RUNNER_TEMP`, made with `mkdtemp`, so it is
 * always one this call created (never an existing path, a link or another run's). OpenCode's own temp directory is
 * `<TMPDIR>/opencode` and the model's `mktemp` lands in `TMPDIR`, so one allow for it covers both (fro-bot/agent#2440).
 *
 * Recorded the moment it exists, so a later startup failure still has it removed. Undefined with `RUNNER_TEMP` unset or
 * relative (local use, which keeps the ambient `TMPDIR`) or when the directory cannot be made: the run then goes on as it did
 * before, and no rule is added for a directory that is not there.
 */
export async function createAgentTmpDirectory(env: NodeJS.ProcessEnv, logger: Logger): Promise<string | undefined> {
  const runnerTemp = env.RUNNER_TEMP?.trim()
  if (runnerTemp == null || runnerTemp.length === 0 || !path.isAbsolute(runnerTemp)) return undefined
  try {
    const directory = await fs.mkdtemp(path.join(runnerTemp, AGENT_TMP_DIR_PREFIX))
    recordAgentTmpDirectory(directory)
    // `mkdtemp` makes it 0700; only a platform that does not is corrected.
    if (((await fs.stat(directory)).mode & 0o777) !== 0o700) await fs.chmod(directory, 0o700)
    return directory
  } catch (error) {
    logger.warning('Could not create the agent temp directory; the agent keeps the runner TMPDIR', {
      error: toErrorMessage(error),
    })
    return undefined
  }
}

/** Removes the recorded directory, and nothing else. Does nothing when none was recorded; throws when the removal fails. */
export async function removeAgentTmpDirectory(): Promise<void> {
  const dir = recordedDir
  if (dir === null) return
  await fs.rm(dir, {recursive: true, force: true})
  recordedDir = null
}
