import type {OutputModeMigrationState} from '@fro-bot/runtime'
import type {ExecAdapter} from '../../services/setup/types.js'
import type {Logger} from '../../shared/logger.js'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import {resolveOutputMode} from '@fro-bot/runtime'
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest'
import {createExecAdapter} from '../../services/setup/adapters.js'
import {markRunCancelled, resetRunCancellation} from '../../shared/cancellation.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {createDiscardedEditsCheck} from './discarded-edits.js'

const OMITTED: OutputModeMigrationState = {requested: 'omitted', resolved: 'working-dir'}
const AUTO: OutputModeMigrationState = {requested: 'auto', resolved: 'working-dir'}

// `@actions/core` is real here: the assertions read the workflow command the runner would read and the summary file.
let summaryDir: string
let summaryFile: string
let written: string[]
let workspace: string
let logger: Logger

beforeAll(async () => {
  summaryDir = await fs.mkdtemp(path.join(os.tmpdir(), 'discarded-edits-summary-'))
  summaryFile = path.join(summaryDir, 'summary.md')
  await fs.writeFile(summaryFile, '')
  vi.stubEnv('GITHUB_STEP_SUMMARY', summaryFile)
})

beforeEach(async () => {
  await fs.writeFile(summaryFile, '')
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'discarded-edits-'))
  logger = createMockLogger()
  written = []
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    written.push(String(chunk))
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  resetRunCancellation()
  await fs.rm(workspace, {recursive: true, force: true})
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await fs.rm(summaryDir, {recursive: true, force: true})
})

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: workspace,
    encoding: 'utf8',
  })
}

async function write(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(workspace, file)), {recursive: true})
  await fs.writeFile(path.join(workspace, file), content)
}

async function initRepo(): Promise<void> {
  git('init', '--quiet')
  await write('tracked.txt', 'one\n')
  await write('other.txt', 'two\n')
  await write('.gitignore', 'ignored/\n*.log\n')
  git('add', '-A')
  git('commit', '--quiet', '-m', 'initial')
}

/** One run of the check: the baseline, whatever the agent does, then the report. */
async function runCheck(
  agent: () => Promise<void>,
  options: {readonly outputMode?: OutputModeMigrationState; readonly execAdapter?: ExecAdapter} = {},
): Promise<void> {
  const check = createDiscardedEditsCheck({
    execAdapter: options.execAdapter ?? createExecAdapter(),
    workspace,
    isolated: false,
    logger,
  })
  await check.takeBaseline(options.outputMode ?? OMITTED)
  await agent()
  await check.report()
}

function warnings(): string[] {
  return written.filter(chunk => chunk.startsWith('::warning'))
}

/** The message as GitHub shows it: the command data with the runner's escapes undone. */
function message(): string {
  expect(warnings()).toHaveLength(1)
  return (warnings()[0] ?? '')
    .replace(/^::warning::/, '')
    .replace(/\r?\n$/, '')
    .replaceAll('%0D', '\r')
    .replaceAll('%0A', '\n')
    .replaceAll('%25', '%')
}

const expected = (count: string, list: string): string =>
  `This run left uncommitted edits that will be discarded. ${count}: ${list}. To fix this, set \`output-mode: branch-pr\` so the agent opens a pull request. If a later step collects the edits, set \`output-mode: working-dir\`.`

describe('discarded edits warning', () => {
  it.each([
    ['omitted', OMITTED],
    ['auto', AUTO],
  ])('warns about a new file when output-mode is %s', async (_name, outputMode) => {
    // #given a clean checkout
    await initRepo()

    // #when the agent adds a file
    await runCheck(async () => write('src/new.txt', 'hello\n'), {outputMode})

    // #then
    expect(message()).toBe(expected('1 file', '"src/new.txt"'))
  })

  it.each([
    ['omitted', OMITTED],
    ['auto', AUTO],
  ])('warns about a modified and a deleted file when output-mode is %s', async (_name, outputMode) => {
    await initRepo()

    await runCheck(
      async () => {
        await write('tracked.txt', 'changed\n')
        await fs.rm(path.join(workspace, 'other.txt'))
      },
      {outputMode},
    )

    expect(message()).toBe(expected('2 files', '"other.txt", "tracked.txt"'))
  })

  it('stays quiet for files that were dirty before the run and are unchanged', async () => {
    // #given a modified, a deleted, an untracked and a staged file before the agent starts
    await initRepo()
    await write('tracked.txt', 'setup\n')
    await fs.rm(path.join(workspace, 'other.txt'))
    await write('untracked.txt', 'setup\n')
    await write('staged.txt', 'setup\n')
    git('add', 'staged.txt')

    // #when the agent only stages what was there, and rewrites one file with the same bytes
    await runCheck(async () => {
      git('add', 'untracked.txt')
      await write('tracked.txt', 'setup\n')
    })

    // #then
    expect(warnings()).toEqual([])
    expect(await fs.readFile(summaryFile, 'utf8')).toBe('')
  })

  it('warns about a file that was already dirty and is edited further', async () => {
    await initRepo()
    await write('tracked.txt', 'setup\n')
    await write('untracked.txt', 'setup\n')

    await runCheck(async () => {
      await write('tracked.txt', 'agent\n')
      await write('untracked.txt', 'agent\n')
    })

    expect(message()).toBe(expected('2 files', '"tracked.txt", "untracked.txt"'))
  })

  it('warns when the only new change is the executable bit', async () => {
    await initRepo()

    await runCheck(async () => fs.chmod(path.join(workspace, 'tracked.txt'), 0o755))

    expect(message()).toBe(expected('1 file', '"tracked.txt"'))
  })

  it('never counts ignored files', async () => {
    await initRepo()

    await runCheck(async () => {
      await write('ignored/output.txt', 'x\n')
      await write('debug.log', 'x\n')
    })

    expect(warnings()).toEqual([])
  })

  it.each([
    ['explicit working-dir', {requested: 'explicit', resolved: 'working-dir'} as const],
    ['explicit branch-pr', {requested: 'explicit', resolved: 'branch-pr'} as const],
    ['a pull_request event', {requested: 'omitted', resolved: resolveOutputMode('pull_request', 'auto')} as const],
  ])('stays quiet, and runs no git, for %s', async (_name, outputMode) => {
    await initRepo()
    const execAdapter = createExecAdapter()
    const execWithTimeout = vi.fn(execAdapter.execWithTimeout)

    await runCheck(async () => write('new.txt', 'x\n'), {
      outputMode,
      execAdapter: {...execAdapter, execWithTimeout},
    })

    expect(warnings()).toEqual([])
    expect(execWithTimeout).not.toHaveBeenCalled()
  })

  it('names ten paths and counts the rest', async () => {
    await initRepo()

    await runCheck(async () => {
      for (let index = 1; index <= 12; index++) await write(`f${String(index).padStart(2, '0')}.txt`, 'x\n')
    })

    const names = Array.from({length: 10}, (_, index) => `"f${String(index + 1).padStart(2, '0')}.txt"`).join(', ')
    expect(message()).toBe(expected('12 files', `${names}, and 2 more`))
  })

  it('escapes a path with a newline, a percent sign and ::', async () => {
    await initRepo()

    await runCheck(async () => write('a\n::error::100%0A ##[error]x\u202E.txt', 'x\n'))

    // One command on one line, the percent sign encoded, and nothing in the message that reads as a second command.
    const [command] = warnings()
    expect(command?.trimEnd()).not.toContain('\n')
    expect(command).toContain('100%250A')
    expect(command?.slice('::warning::'.length)).not.toContain('::')
    expect(message()).not.toContain('\n')
    expect(message()).not.toContain('##[')
    expect(message()).not.toContain('\u202E')
    expect(message()).toContain(String.raw`"a\n:\u003aerror:\u003a100%0A #\u0023[error]x\u202e.txt"`)
  })

  it('shortens a very long path', async () => {
    await initRepo()
    const long = `${'d'.repeat(120)}/${'f'.repeat(120)}.txt`

    await runCheck(async () => write(long, 'x\n'))

    expect(message()).toContain(`"${long.slice(0, 200)}…"`)
  })

  it('adds the same line to the job summary, escaped', async () => {
    await initRepo()

    await runCheck(async () => write('<b>.txt', 'x\n'))

    const summary = await fs.readFile(summaryFile, 'utf8')
    expect(summary).toContain(
      'This run left uncommitted edits that will be discarded. 1 file: &quot;&lt;b&gt;.txt&quot;.',
    )
    expect(summary).toContain('<code>output-mode: branch-pr</code>')
    expect(summary).not.toContain('<b>')
  })

  it('reports once', async () => {
    await initRepo()
    const check = createDiscardedEditsCheck({execAdapter: createExecAdapter(), workspace, isolated: false, logger})
    await check.takeBaseline(OMITTED)
    await write('new.txt', 'x\n')

    await check.report()
    await check.report()

    expect(warnings()).toHaveLength(1)
  })

  it('stays quiet when the workspace is not a checkout', async () => {
    await runCheck(async () => write('new.txt', 'x\n'))

    expect(warnings()).toEqual([])
    expect(logger.warning).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalled()
  })

  it('logs and carries on when git fails', async () => {
    // #given a .git that git cannot read
    await fs.mkdir(path.join(workspace, '.git'))

    await expect(runCheck(async () => write('new.txt', 'x\n'))).resolves.toBeUndefined()

    expect(warnings()).toEqual([])
    expect(logger.warning).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['times out', async (): Promise<'timed-out'> => 'timed-out'],
    [
      'cannot be started',
      async (): Promise<number> => {
        throw new Error('spawn git ENOENT')
      },
    ],
  ])('logs and carries on when git %s', async (_name, execWithTimeout) => {
    await initRepo()
    const execAdapter = {...createExecAdapter(), execWithTimeout: vi.fn(execWithTimeout)}

    await expect(runCheck(async () => write('new.txt', 'x\n'), {execAdapter})).resolves.toBeUndefined()

    expect(warnings()).toEqual([])
    expect(logger.warning).toHaveBeenCalledTimes(1)
    // No baseline, so the second read is not attempted.
    expect(execAdapter.execWithTimeout).toHaveBeenCalledTimes(1)
  })

  it('logs and carries on when only the second read times out', async () => {
    await initRepo()
    const real = createExecAdapter()
    let calls = 0
    const execAdapter: ExecAdapter = {
      ...real,
      execWithTimeout: async (...args) => {
        calls += 1
        return calls === 1 ? (real.execWithTimeout?.(...args) ?? 1) : 'timed-out'
      },
    }

    await runCheck(async () => write('new.txt', 'x\n'), {execAdapter})

    expect(warnings()).toEqual([])
    expect(logger.warning).toHaveBeenCalledTimes(1)
  })

  it('gives each git call a timeout, and a much shorter one once the run is cancelled', async () => {
    await initRepo()
    const real = createExecAdapter()
    const execWithTimeout = vi.fn(real.execWithTimeout)

    await runCheck(
      async () => {
        await write('new.txt', 'x\n')
        markRunCancelled()
      },
      {execAdapter: {...real, execWithTimeout}},
    )

    const [before, after] = execWithTimeout.mock.calls.map(call => call[2])
    expect(before).toBeGreaterThan(10_000)
    expect(before).toBeLessThanOrEqual(30_000)
    expect(after).toBeGreaterThan(0)
    expect(after).toBeLessThanOrEqual(2_000)
    // A cancelled run that reaches the check still says so.
    expect(warnings()).toHaveLength(1)
  })
})
