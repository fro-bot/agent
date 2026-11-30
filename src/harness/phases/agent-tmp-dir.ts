import type {Logger} from '../../shared/logger.js'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {toErrorMessage} from '../../shared/errors.js'

/** The name prefix of the directory, so one under `RUNNER_TEMP` is recognizable. */
export const AGENT_TMP_DIR_PREFIX = 'fro-bot-agent-tmp-'

/**
 * The private `TMPDIR` of a run that is not isolated: a fresh 0700 directory under `RUNNER_TEMP`, made with `mkdtemp`, so it is
 * always one this call created (never an existing path, a link or another run's). OpenCode's own temp directory is
 * `<TMPDIR>/opencode` and the model's `mktemp` lands in `TMPDIR`, so one allow for it covers both (fro-bot/agent#2440).
 *
 * Never removed by the Action: the runner clears the contents of `RUNNER_TEMP` at the start and at the end of every job.
 * Undefined with `RUNNER_TEMP` unset or relative (local use, which keeps the ambient `TMPDIR`) or when the directory cannot
 * be made: the run then goes on as it did before, and no rule is added for a directory that is not there.
 */
export async function createAgentTmpDirectory(env: NodeJS.ProcessEnv, logger: Logger): Promise<string | undefined> {
  const runnerTemp = env.RUNNER_TEMP?.trim()
  if (runnerTemp == null || runnerTemp.length === 0 || !path.isAbsolute(runnerTemp)) return undefined
  try {
    const directory = await fs.mkdtemp(path.join(runnerTemp, AGENT_TMP_DIR_PREFIX))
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
