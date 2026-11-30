import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {
  AGENT_TMP_DIR_PREFIX,
  createAgentTmpDirectory,
  recordAgentTmpDirectory,
  removeAgentTmpDirectory,
} from './agent-tmp-dir.js'

describe('agent temp directory (fro-bot/agent#2440)', () => {
  let runnerTemp: string

  beforeEach(() => {
    runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tmp-dir-test-'))
    recordAgentTmpDirectory(null)
  })

  afterEach(() => {
    recordAgentTmpDirectory(null)
    fs.rmSync(runnerTemp, {recursive: true, force: true})
  })

  describe('createAgentTmpDirectory', () => {
    it('makes a fresh 0700 directory directly under RUNNER_TEMP, whatever the umask', async () => {
      // #given a permissive umask, which a plain mkdir would honour
      const previous = process.umask(0)
      try {
        // #when
        const directory = await createAgentTmpDirectory({RUNNER_TEMP: runnerTemp}, createMockLogger())

        // #then
        expect(directory).toBeDefined()
        expect(path.dirname(directory ?? '')).toBe(runnerTemp)
        expect(path.basename(directory ?? '').startsWith(AGENT_TMP_DIR_PREFIX)).toBe(true)
        expect(fs.statSync(directory ?? '').mode & 0o777).toBe(0o700)
        expect(fs.readdirSync(directory ?? '')).toEqual([])
      } finally {
        process.umask(previous)
      }
    })

    it('never reuses a directory: a second call, even for the same run, gets a new name', async () => {
      // #given a directory of the same shape already there (an earlier run of this runner), with a file in it
      const earlier = path.join(runnerTemp, `${AGENT_TMP_DIR_PREFIX}earlier`)
      fs.mkdirSync(earlier)
      fs.writeFileSync(path.join(earlier, 'theirs.txt'), 'x')

      // #when
      const first = await createAgentTmpDirectory({RUNNER_TEMP: runnerTemp}, createMockLogger())
      const second = await createAgentTmpDirectory({RUNNER_TEMP: runnerTemp}, createMockLogger())

      // #then
      expect(new Set([first, second, earlier]).size).toBe(3)
      expect(fs.readdirSync(first ?? '')).toEqual([])
      expect(fs.readFileSync(path.join(earlier, 'theirs.txt'), 'utf8')).toBe('x')
    })

    it('does nothing when RUNNER_TEMP is unset, empty or relative', async () => {
      // #given / #when / #then
      for (const env of [{}, {RUNNER_TEMP: ''}, {RUNNER_TEMP: '  '}, {RUNNER_TEMP: 'relative/temp'}]) {
        expect(await createAgentTmpDirectory(env, createMockLogger())).toBeUndefined()
      }
      expect(fs.readdirSync(runnerTemp)).toEqual([])
      expect(fs.existsSync('relative/temp')).toBe(false)
    })

    it('warns and returns nothing when the directory cannot be made, recording nothing', async () => {
      // #given a RUNNER_TEMP that does not exist
      const logger = createMockLogger()

      // #when
      const directory = await createAgentTmpDirectory({RUNNER_TEMP: path.join(runnerTemp, 'missing')}, logger)

      // #then
      expect(directory).toBeUndefined()
      expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('agent temp directory'), expect.anything())
      await expect(removeAgentTmpDirectory()).resolves.toBeUndefined()
    })
  })

  describe('removeAgentTmpDirectory', () => {
    it('removes the directory this invocation made, with its contents, and leaves an unrecorded sibling alone', async () => {
      // #given our own directory with a file in it, and a sibling of the same shape that this invocation did not make
      const sibling = path.join(runnerTemp, `${AGENT_TMP_DIR_PREFIX}another-run`)
      fs.mkdirSync(sibling)
      fs.writeFileSync(path.join(sibling, 'theirs.txt'), 'x')
      const ours = await createAgentTmpDirectory({RUNNER_TEMP: runnerTemp}, createMockLogger())
      fs.mkdirSync(path.join(ours ?? '', 'opencode'))
      fs.writeFileSync(path.join(ours ?? '', 'opencode', 'scratch.txt'), 'y')

      // #when
      await removeAgentTmpDirectory()

      // #then
      expect(fs.existsSync(ours ?? '')).toBe(false)
      expect(fs.readFileSync(path.join(sibling, 'theirs.txt'), 'utf8')).toBe('x')
    })

    it('removes nothing when no directory was recorded, however many look like ours', async () => {
      // #given only a directory this invocation did not make
      const sibling = path.join(runnerTemp, `${AGENT_TMP_DIR_PREFIX}another-run`)
      fs.mkdirSync(sibling)

      // #when
      await removeAgentTmpDirectory()

      // #then
      expect(fs.existsSync(sibling)).toBe(true)
    })

    it('forgets the directory once it is removed, so a second call removes nothing', async () => {
      // #given a directory removed, then a new directory at the same path by someone else
      const ours = await createAgentTmpDirectory({RUNNER_TEMP: runnerTemp}, createMockLogger())
      await removeAgentTmpDirectory()
      fs.mkdirSync(ours ?? '')

      // #when
      await removeAgentTmpDirectory()

      // #then
      expect(fs.existsSync(ours ?? '')).toBe(true)
    })
  })
})
