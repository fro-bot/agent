import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {describe, expect, it} from 'vitest'
import {parse} from 'yaml'

/**
 * Guards against real-binary OpenCode V2 suites that never run in CI.
 *
 * Those suites call `describe.skipIf` on `FRO_BOT_OPENCODE_V2_BIN`, so a run without the binary is
 * green and skips them silently. The `test` job has no binary; the `sandbox-integration` job downloads
 * and verifies the pinned one. Every test file that reads the variable must be named in a command of
 * that job, or be listed below with the reason it is deliberately left out.
 */

const CI_WORKFLOW_PATH = '.github/workflows/ci.yaml'
const BINARY_JOB = 'sandbox-integration'
const THIS_FILE = 'scripts/ci-real-binary-coverage.test.ts'

/** Suites that read the variable but are intentionally not run in CI. */
const NOT_RUN_IN_CI: Readonly<Record<string, string>> = {
  'packages/opencode-plugin/src/tracing/record-fixtures.integration.test.ts':
    'rewrites committed fixtures; it also needs FRO_BOT_RECORD_FIXTURES=1',
}

interface Workflow {
  readonly jobs: Record<string, {readonly steps: readonly {readonly run?: string}[]}>
}

function suitesReadingTheVariable(): readonly string[] {
  const output = execFileSync(
    'git',
    ['grep', '--untracked', '-l', 'FRO_BOT_OPENCODE_V2_BIN', '--', '*.test.ts', '*.test.tsx'],
    {encoding: 'utf8'},
  )
  return output
    .split('\n')
    .filter(file => file.length > 0 && file !== THIS_FILE)
    .sort()
}

describe('real-binary suite coverage in CI', () => {
  const workflow = parse(readFileSync(CI_WORKFLOW_PATH, 'utf8')) as Workflow
  const commands = (workflow.jobs[BINARY_JOB]?.steps ?? []).map(step => step.run ?? '').join('\n')
  const suites = suitesReadingTheVariable()

  it('finds the real-binary suites', () => {
    // #then the search is not vacuous
    expect(suites.length).toBeGreaterThan(0)
  })

  it.each(suites.filter(file => !(file in NOT_RUN_IN_CI)))('runs %s in the sandbox-integration job', file => {
    // #then a step of the job that has the binary names the file
    expect(commands).toContain(file)
  })

  it('keeps the exclusion list free of suites that no longer exist', () => {
    // #then every excluded file still reads the variable
    for (const file of Object.keys(NOT_RUN_IN_CI)) expect(suites).toContain(file)
  })
})
