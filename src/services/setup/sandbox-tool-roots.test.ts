import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import process from 'node:process'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {
  resolveToolRoots,
  SANDBOX_TOOL_ROOTS,
  toolCacheEnv,
  type ToolRootDeps,
  type ToolRootInput,
} from './sandbox-tool-roots.js'

const RUNNER_UID = process.getuid?.() ?? 0

describe('resolveToolRoots', () => {
  let base: string
  let home: string
  let input: ToolRootInput

  const bunRoot = (): string => path.join(home, '.bun')
  const bunBin = (): string => path.join(bunRoot(), 'bin')
  const bunGlobal = (): string => path.join(bunRoot(), 'install', 'global')
  const bunCache = (): string => path.join(bunRoot(), 'install', 'cache')
  const pnpmRoot = (): string => path.join(home, 'setup-pnpm')

  /** A PATH as the runner has it after `setup-bun` and `pnpm/action-setup`, as the agent's mirrored PATH would hold it. */
  const agentPath = (...entries: string[]): string => [...entries, '/usr/local/bin', '/usr/bin', '/bin'].join(':')

  /** The real disk, except that `target` reports the given `uid` (and nothing else about any path changes). */
  const depsReporting = (target: string, report: {readonly uid: number}): ToolRootDeps => ({
    lstat: async candidate => {
      const stats = await fs.promises.lstat(candidate)
      return candidate === target
        ? {
            isDirectory: () => stats.isDirectory(),
            isSymbolicLink: () => stats.isSymbolicLink(),
            mode: stats.mode,
            uid: report.uid,
          }
        : stats
    },
    realpath: async candidate => fs.promises.realpath(candidate),
  })

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tool-roots-')))
    home = path.join(base, 'home', 'runner')
    fs.mkdirSync(path.join(home, 'work', '_temp'), {recursive: true})
    fs.mkdirSync(path.join(home, 'work', '_actions'), {recursive: true})
    fs.mkdirSync(path.join(home, 'work', 'repo', 'repo'), {recursive: true})
    fs.mkdirSync(path.join(bunRoot(), 'bin'), {recursive: true})
    fs.writeFileSync(path.join(bunRoot(), 'bin', 'bun'), 'bun')
    fs.symlinkSync('bun', path.join(bunRoot(), 'bin', 'bunx'))
    // bun's download cache: the runner's, and never the agent's to read.
    fs.mkdirSync(bunCache(), {recursive: true})
    fs.writeFileSync(path.join(bunCache(), 'pkg@1.0.0'), 'cached')
    fs.mkdirSync(path.join(pnpmRoot(), 'node_modules', '.bin', 'bin'), {recursive: true})
    input = {
      runnerHome: home,
      runnerUid: RUNNER_UID,
      agentPath: agentPath(path.join(pnpmRoot(), 'node_modules', '.bin'), path.join(bunRoot(), 'bin')),
      runnerTemp: path.join(home, 'work', '_temp'),
      actionsDir: path.join(home, 'work', '_actions'),
      workspace: path.join(home, 'work', 'repo', 'repo'),
      writableRoots: [path.join(home, '.local', 'share', 'opencode')],
    }
  })
  afterEach(() => {
    fs.rmSync(base, {recursive: true, force: true})
  })

  it('names the supported tools and their install roots, relative to the runner home', () => {
    // #then the list is short and fixed
    expect(SANDBOX_TOOL_ROOTS).toEqual([
      {tool: 'bun', directory: '.bun/bin', onPath: true},
      {tool: 'bun', directory: '.bun/install/global', onPath: false},
      {tool: 'pnpm', directory: 'setup-pnpm', onPath: true},
    ])
  })

  it('grants bun’s bin directory when it is on the agent PATH', async () => {
    // #given bun's bin directory on the PATH, no global installs, and nothing for pnpm
    const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

    // #then only bun's bin directory is granted, at its real path; the global directory is absent and pnpm has no PATH entry
    expect(result.granted).toEqual([bunBin()])
    expect(result.skipped).toEqual([
      {tool: 'bun', root: bunGlobal(), reason: 'does not exist'},
      {tool: 'pnpm', root: pnpmRoot(), reason: 'no PATH entry lies inside it'},
    ])
  })

  it('never grants bun’s download cache, nor the bun root that holds it', async () => {
    // #given global installs, so everything bun may be granted is on disk
    fs.mkdirSync(bunGlobal(), {recursive: true})

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then nothing granted is the bun root, the cache, or anything inside the cache
    expect(result.granted).toEqual([bunBin(), bunGlobal(), pnpmRoot()])
    expect(result.granted).not.toContain(bunRoot())
    expect(result.granted.some(root => root === bunCache() || root.startsWith(`${bunCache()}${path.sep}`))).toBe(false)
  })

  it('does not grant the bun root even when a PATH entry sits directly in it', async () => {
    // #given a PATH that names ~/.bun itself (not ~/.bun/bin)
    const result = await resolveToolRoots({...input, agentPath: agentPath(bunRoot())})

    // #then no bun directory is granted: the PATH entry is not inside bin
    expect(result.granted).toEqual([])
    expect(result.skipped).toContainEqual({tool: 'bun', root: bunBin(), reason: 'no PATH entry lies inside it'})
  })

  describe('bun’s global installs (~/.bun/install/global)', () => {
    beforeEach(() => {
      // `bun add -g` links its bins into ~/.bun/bin as symlinks to ../install/global/node_modules/...
      fs.mkdirSync(path.join(bunGlobal(), 'node_modules', 'tool', 'bin'), {recursive: true})
      fs.symlinkSync('../install/global/node_modules/tool/bin/tool', path.join(bunBin(), 'tool'))
    })

    it('grants them, after bun’s bin directory, when they exist', async () => {
      // #given the global directory on disk and bun's bin directory on the PATH
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then both are granted (the symlinked bin's target is readable), in the fixed order
      expect(result.granted).toEqual([bunBin(), bunGlobal()])
    })

    it('grants nothing for them when they do not exist', async () => {
      // #given no global installs
      fs.rmSync(bunGlobal(), {recursive: true, force: true})

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then only bin is granted, and the skip says why
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunGlobal(), reason: 'does not exist'})
    })

    it('refuses them when they are a symlink, so a link cannot redirect the grant', async () => {
      // #given install/global replaced by a link to a runner-private directory
      const elsewhere = path.join(base, 'elsewhere')
      fs.mkdirSync(elsewhere, {recursive: true})
      fs.rmSync(bunGlobal(), {recursive: true, force: true})
      fs.symlinkSync(elsewhere, bunGlobal())

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunGlobal(), reason: 'is a symlink'})
    })

    it('refuses them when they are reached through a symlinked ancestor', async () => {
      // #given install/ replaced by a link to a directory that holds a global directory
      const elsewhere = path.join(base, 'elsewhere')
      fs.mkdirSync(path.join(elsewhere, 'global'), {recursive: true})
      fs.rmSync(path.join(bunRoot(), 'install'), {recursive: true, force: true})
      fs.symlinkSync(elsewhere, path.join(bunRoot(), 'install'))

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunGlobal(), reason: 'is reached through a symlink'})
    })

    it('refuses them when the runner does not own them', async () => {
      // #given the same disk, but the global directory reports another owner
      const deps = depsReporting(bunGlobal(), {uid: RUNNER_UID + 1})

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())}, deps)

      // #then
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunGlobal(), reason: 'is not owned by the runner'})
    })

    it('does not grant them when bun’s bin directory is not on the PATH', async () => {
      // #given a PATH with no bun in it
      const result = await resolveToolRoots({...input, agentPath: agentPath()})

      // #then neither bun root is granted: the global directory only matters alongside the bin directory
      expect(result.granted).toEqual([])
      expect(result.skipped).toContainEqual({
        tool: 'bun',
        root: bunGlobal(),
        reason: 'its tool has no granted PATH root',
      })
    })

    it('does not grant them when only bun’s bin directory is refused', async () => {
      // #given bun's bin directory reports another owner, and nothing else changes: the global directory is valid on its own
      const deps = depsReporting(bunBin(), {uid: RUNNER_UID + 1})

      // #when resolved with bin on the PATH
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())}, deps)

      // #then bin is refused for its owner, and the global directory is skipped because bun has no granted PATH root
      expect(result.granted).toEqual([])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunBin(), reason: 'is not owned by the runner'})
      expect(result.skipped).toContainEqual({
        tool: 'bun',
        root: bunGlobal(),
        reason: 'its tool has no granted PATH root',
      })
    })

    it('skips them, and still grants bun’s bin directory, when ~/.bun/install is world-writable without the sticky bit', async () => {
      // #given a parent that handoff's ancestor check refuses, and bin on the PATH
      const install = path.dirname(bunGlobal())
      fs.chmodSync(install, 0o777)

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then the global directory is skipped, naming the parent and why, and bin is granted: no refusal reaches handoff
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({
        tool: 'bun',
        root: bunGlobal(),
        reason: `handoff would refuse its parent: ancestor ${install} is world-writable without the sticky bit`,
      })
    })

    it('grants them when the parent is world-writable with the sticky bit, as handoff accepts', async () => {
      // #given ~/.bun/install like /tmp
      fs.chmodSync(path.dirname(bunGlobal()), 0o1777)

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())})

      // #then
      expect(result.granted).toEqual([bunBin(), bunGlobal()])
    })

    it('skips them when a parent is owned by someone else', async () => {
      // #given ~/.bun/install owned by another user
      const deps = depsReporting(path.dirname(bunGlobal()), {uid: RUNNER_UID + 1})

      // #when resolved
      const result = await resolveToolRoots({...input, agentPath: agentPath(bunBin())}, deps)

      // #then
      expect(result.granted).toEqual([bunBin()])
      expect(result.skipped).toContainEqual({
        tool: 'bun',
        root: bunGlobal(),
        reason: `handoff would refuse its parent: ancestor ${path.dirname(bunGlobal())} is owned by uid ${RUNNER_UID + 1}`,
      })
    })
  })

  it('grants the pnpm root, whose PATH entries are directories deep inside it', async () => {
    // #given the two entries pnpm/action-setup adds
    const result = await resolveToolRoots({
      ...input,
      agentPath: agentPath(
        path.join(pnpmRoot(), 'node_modules', '.bin', 'bin'),
        path.join(pnpmRoot(), 'node_modules', '.bin'),
      ),
    })

    // #then
    expect(result.granted).toEqual([pnpmRoot()])
  })

  it('grants both tools, in the fixed order, whatever order the PATH names them', async () => {
    // #given the measured PATH order (pnpm entries first, bun last)
    const result = await resolveToolRoots(input)

    // #then
    expect(result.granted).toEqual([bunBin(), pnpmRoot()])
    expect(result.skipped).toEqual([{tool: 'bun', root: bunGlobal(), reason: 'does not exist'}])
  })

  it('grants nothing for a root that does not exist, and says why', async () => {
    // #given no bun install
    fs.rmSync(bunRoot(), {recursive: true, force: true})

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then
    expect(result.granted).toEqual([pnpmRoot()])
    expect(result.skipped).toEqual([
      {tool: 'bun', root: bunBin(), reason: 'does not exist'},
      {tool: 'bun', root: bunGlobal(), reason: 'does not exist'},
    ])
  })

  it('grants nothing when no PATH entry lies inside the root, even if the root exists', async () => {
    // #given a bun root that no PATH entry points into (a sibling that shares the name prefix is not inside it)
    fs.mkdirSync(path.join(home, '.bun-other', 'bin'), {recursive: true})
    const result = await resolveToolRoots({...input, agentPath: agentPath(path.join(home, '.bun-other', 'bin'))})

    // #then
    expect(result.granted).toEqual([])
    expect(result.skipped.map(entry => entry.reason)).toEqual([
      'no PATH entry lies inside it',
      'does not exist',
      'no PATH entry lies inside it',
    ])
  })

  it('skips every bun root, and still grants pnpm, when ~/.bun is world-writable without the sticky bit', async () => {
    // #given bun's parent directory writable by everyone, with global installs on disk and bin on the PATH
    fs.mkdirSync(bunGlobal(), {recursive: true})
    fs.chmodSync(bunRoot(), 0o777)

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then neither bun root is admitted (handoff would refuse ~/.bun as their ancestor), each with its reason, and pnpm is not
    const reason = `handoff would refuse its parent: ancestor ${bunRoot()} is world-writable without the sticky bit`
    expect(result.granted).toEqual([pnpmRoot()])
    expect(result.skipped).toEqual([
      {tool: 'bun', root: bunBin(), reason},
      {tool: 'bun', root: bunGlobal(), reason},
    ])
  })

  it('checks the directories between the home and a root, whichever root it is: a parent owned by another user', async () => {
    // #given ~/.bun reporting another owner
    const deps = depsReporting(bunRoot(), {uid: RUNNER_UID + 1})

    // #when resolved
    const result = await resolveToolRoots(input, deps)

    // #then bun's bin directory is skipped for it, and pnpm (whose parent is the home itself) is granted
    expect(result.granted).toEqual([pnpmRoot()])
    expect(result.skipped).toContainEqual({
      tool: 'bun',
      root: bunBin(),
      reason: `handoff would refuse its parent: ancestor ${bunRoot()} is owned by uid ${RUNNER_UID + 1}`,
    })
  })

  it('refuses a root that is a symlink, so a link cannot redirect a grant', async () => {
    // #given .bun/bin replaced by a link to a directory elsewhere
    const elsewhere = path.join(base, 'elsewhere')
    fs.mkdirSync(elsewhere, {recursive: true})
    fs.rmSync(bunBin(), {recursive: true, force: true})
    fs.symlinkSync(elsewhere, bunBin())

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then
    expect(result.granted).toEqual([pnpmRoot()])
    expect(result.skipped).toContainEqual({tool: 'bun', root: bunBin(), reason: 'is a symlink'})
  })

  it('refuses a root under a symlinked .bun, so a link cannot redirect a grant', async () => {
    // #given .bun replaced by a link to a directory elsewhere that holds a bin directory
    const elsewhere = path.join(base, 'elsewhere')
    fs.mkdirSync(path.join(elsewhere, 'bin'), {recursive: true})
    fs.rmSync(bunRoot(), {recursive: true, force: true})
    fs.symlinkSync(elsewhere, bunRoot())

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then
    expect(result.granted).toEqual([pnpmRoot()])
    expect(result.skipped).toContainEqual({tool: 'bun', root: bunBin(), reason: 'is reached through a symlink'})
  })

  it('refuses a root that is not a directory', async () => {
    // #given a file where the root should be
    fs.rmSync(pnpmRoot(), {recursive: true, force: true})
    fs.writeFileSync(pnpmRoot(), 'x')

    // #then
    const result = await resolveToolRoots(input)
    expect(result.skipped).toContainEqual({tool: 'pnpm', root: pnpmRoot(), reason: 'is not a directory'})
  })

  it('refuses a root the runner does not own', async () => {
    // #given the runner uid is not the owner of what is on disk
    const result = await resolveToolRoots({...input, runnerUid: RUNNER_UID + 1})

    // #then neither tool is granted (the global directory does not exist, so it never gets as far as an owner check)
    expect(result.granted).toEqual([])
    expect(result.skipped.map(entry => entry.reason)).toEqual([
      'is not owned by the runner',
      'does not exist',
      'is not owned by the runner',
    ])
  })

  it('refuses a root whose real path is elsewhere, such as one reached through a symlinked ancestor', async () => {
    // #given the runner home reached through a link
    const linkedHome = path.join(base, 'linked-home')
    fs.symlinkSync(home, linkedHome)
    const result = await resolveToolRoots({
      ...input,
      runnerHome: linkedHome,
      agentPath: agentPath(path.join(linkedHome, '.bun', 'bin')),
    })

    // #then the grant is refused: it is made at the real path or not at all
    expect(result.granted).toEqual([])
    expect(result.skipped[0]).toMatchObject({
      tool: 'bun',
      root: path.join(linkedHome, '.bun', 'bin'),
      reason: 'is reached through a symlink',
    })
  })

  describe('never grants a root that overlaps what must stay apart', () => {
    it.each([
      ['RUNNER_TEMP', (root: string) => ({runnerTemp: path.join(root, 'tmp')}), 'RUNNER_TEMP'],
      ['RUNNER_TEMP itself', (root: string) => ({runnerTemp: root}), 'RUNNER_TEMP'],
      ['the actions directory', (root: string) => ({actionsDir: path.join(root, '_actions')}), 'the actions directory'],
      ['the checkout', (root: string) => ({workspace: path.join(root, 'checkout')}), 'the checkout'],
      ['a writable root', (root: string) => ({writableRoots: [path.join(root, 'data')]}), 'a writable root'],
    ])('a root that contains %s', async (_label, override, name) => {
      // #given bun's bin directory made to contain the thing
      const result = await resolveToolRoots({...input, ...override(bunBin())})

      // #then bun is refused, naming the overlap, and pnpm is unaffected
      expect(result.granted).toEqual([pnpmRoot()])
      expect(result.skipped).toContainEqual({tool: 'bun', root: bunBin(), reason: `overlaps ${name}`})
    })

    it('a root inside the checkout or a writable root', async () => {
      // #given the checkout and a writable root that contain the roots
      const inside = await resolveToolRoots({...input, workspace: home})
      const writable = await resolveToolRoots({...input, writableRoots: [home]})

      // #then nothing is granted either way
      expect(inside.granted).toEqual([])
      expect(writable.granted).toEqual([])
    })
  })

  it('still grants a root that holds a symlink pointing outside it: the grant never follows links', async () => {
    // #given a link from inside the pnpm root to a runner-private directory
    fs.mkdirSync(path.join(home, '.ssh'), {recursive: true})
    fs.symlinkSync(path.join(home, '.ssh'), path.join(pnpmRoot(), 'to-ssh'))

    // #when resolved
    const result = await resolveToolRoots(input)

    // #then the root is still granted: the link is a name, and what the agent can do through it is decided by the
    // target's own mode and ACL (the home's other entries stay denied), not by this grant
    expect(result.granted).toEqual([bunBin(), pnpmRoot()])
  })
})

describe('toolCacheEnv', () => {
  const runnerHome = '/home/runner'
  const agentHome = '/home/fro-bot-sandbox'
  const bun = `${runnerHome}/.bun/bin`
  const bunGlobal = `${runnerHome}/.bun/install/global`
  const pnpm = `${runnerHome}/setup-pnpm`

  it('points bun\u2019s install cache at the agent\u2019s own home when the bun root is granted', () => {
    // #given bun granted, alone or with pnpm
    // #then only bun's cache is named: everything that follows XDG uses the agent's own XDG roots
    expect(toolCacheEnv([bun], runnerHome, agentHome)).toEqual({
      BUN_INSTALL_CACHE_DIR: `${agentHome}/.bun/install/cache`,
    })
    expect(toolCacheEnv([bun, pnpm], runnerHome, agentHome)).toEqual({
      BUN_INSTALL_CACHE_DIR: `${agentHome}/.bun/install/cache`,
    })
  })

  it('names nothing without bun\u2019s root, or for a path that only looks like it', () => {
    // #given
    // #then
    expect(toolCacheEnv([], runnerHome, agentHome)).toEqual({})
    expect(toolCacheEnv([pnpm], runnerHome, agentHome)).toEqual({})
    expect(toolCacheEnv([`${runnerHome}/.bun-other`], runnerHome, agentHome)).toEqual({})
    // #and the old whole-root grant and the off-PATH global directory do not key it either
    expect(toolCacheEnv([`${runnerHome}/.bun`], runnerHome, agentHome)).toEqual({})
    expect(toolCacheEnv([bunGlobal], runnerHome, agentHome)).toEqual({})
  })

  it('names the cache once bun’s bin directory is granted, whether or not its global installs are', () => {
    // #given bun's bin directory with its global installs
    // #then the cache is still the agent's own
    expect(toolCacheEnv([bun, bunGlobal], runnerHome, agentHome)).toEqual({
      BUN_INSTALL_CACHE_DIR: `${agentHome}/.bun/install/cache`,
    })
  })
})
