import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {isWithin} from '@fro-bot/runtime'
import {entryProblem, type EntryStats} from './sandbox-handoff.js'

/**
 * Directories under the runner home that the isolated agent may read and execute: bun's `~/.bun/bin` (where `setup-bun`
 * puts `bun` and `bunx`) and its global installs in `~/.bun/install/global`, and `pnpm/action-setup`'s `~/setup-pnpm`. The
 * rest of `~/.bun` is not granted: `~/.bun/install/cache` is the runner's whole dependency cache (restored by
 * `actions/cache` in CI), the agent never reads it (its own `BUN_INSTALL_CACHE_DIR` is in its home), and every grant and
 * take-back would walk it for nothing.
 *
 * A root is granted only when it is a plain runner-owned directory reached without a symlink. A root on the agent's `PATH`
 * also needs a directory of that `PATH` inside it. Every root also needs the directories between the runner home and it to
 * pass handoff's own ancestor check: handoff refuses the whole sandbox for a root whose parent it distrusts (a world-writable
 * one without the sticky bit, say), so such a root is skipped here instead, with a reason, and the run goes on without it.
 * A root off the `PATH` (`~/.bun/install/global`) is granted only when its tool's `PATH` root is: `bun add -g` links each global bin into `~/.bun/bin` as a symlink to
 * `../install/global/node_modules/...`, and the physical walk gives a symlink no ACL, so a global bin runs for the agent
 * only while its target is granted too.
 *
 * The grant is `rX` applied with a physical walk, so a symlink inside a root receives nothing and its target keeps its own
 * permissions. A hard link would carry the grant (ACLs belong to inodes); supported installs make none.
 */

/** The supported tools and the directories that run them, relative to the runner home. */
export const SANDBOX_TOOL_ROOTS = [
  {tool: 'bun', directory: '.bun/bin', onPath: true},
  {tool: 'bun', directory: '.bun/install/global', onPath: false},
  {tool: 'pnpm', directory: 'setup-pnpm', onPath: true},
] as const

export interface ToolRootInput {
  readonly runnerHome: string
  readonly runnerUid: number
  /** The agent's `PATH` (the mirrored one). */
  readonly agentPath: string
  readonly runnerTemp: string
  /** `<work>/_actions`, which the runner executes at post time. */
  readonly actionsDir: string
  readonly workspace: string
  /** Every root the sandbox may write: handed-over directories and its home. */
  readonly writableRoots: readonly string[]
}

export interface SkippedToolRoot {
  readonly tool: string
  readonly root: string
  readonly reason: string
}

export interface ToolRootResult {
  /** Real paths, in the fixed order. */
  readonly granted: readonly string[]
  readonly skipped: readonly SkippedToolRoot[]
}

export interface ToolRootDeps {
  readonly lstat: (target: string) => Promise<EntryStats>
  readonly realpath: (target: string) => Promise<string>
}

const realDeps: ToolRootDeps = {lstat: async target => fs.lstat(target), realpath: async target => fs.realpath(target)}

function overlaps(a: string, b: string): boolean {
  return isWithin(a, b) || isWithin(b, a)
}

/**
 * Why handoff would refuse an ancestor of a root, or null. Walks every directory between the runner home and the root with
 * handoff's own predicate. The ones above the home are common to every root and to everything else the sandbox is given, so
 * they are not this resolver's to judge.
 */
async function ancestorProblem(root: string, input: ToolRootInput, deps: ToolRootDeps): Promise<string | null> {
  const allowed = new Set([input.runnerUid, 0])
  for (let current = path.dirname(root); current !== input.runnerHome; current = path.dirname(current)) {
    if (!isWithin(input.runnerHome, current)) return null
    let stats
    try {
      stats = await deps.lstat(current)
    } catch {
      return `ancestor ${current} is missing`
    }
    const problem = entryProblem('ancestor', current, stats, allowed)
    if (problem !== null) return problem
  }
  return null
}

/** What the root may not equal, contain or lie inside, by name. */
function overlapProblem(root: string, input: ToolRootInput): string | null {
  // A root that is, or contains, the home would open every sibling in it.
  if (isWithin(root, input.runnerHome)) return 'is or contains the runner home'
  if (overlaps(root, input.runnerTemp)) return 'overlaps RUNNER_TEMP'
  if (overlaps(root, input.actionsDir)) return 'overlaps the actions directory'
  if (overlaps(root, input.workspace)) return 'overlaps the checkout'
  if (input.writableRoots.some(writable => overlaps(root, writable))) return 'overlaps a writable root'
  return null
}

export async function resolveToolRoots(input: ToolRootInput, deps: ToolRootDeps = realDeps): Promise<ToolRootResult> {
  const pathEntries = input.agentPath.split(':').filter(entry => path.isAbsolute(entry))
  const granted: string[] = []
  const skipped: SkippedToolRoot[] = []
  const grantedTools = new Set<string>()

  for (const {tool, directory, onPath} of SANDBOX_TOOL_ROOTS) {
    const root = path.join(input.runnerHome, directory)
    const skip = (reason: string): void => {
      skipped.push({tool, root, reason})
    }

    let stats
    try {
      stats = await deps.lstat(root)
    } catch {
      skip('does not exist')
      continue
    }
    if (stats.isSymbolicLink()) {
      skip('is a symlink')
      continue
    }
    if (!stats.isDirectory()) {
      skip('is not a directory')
      continue
    }
    if (stats.uid !== input.runnerUid) {
      skip('is not owned by the runner')
      continue
    }
    let real: string
    try {
      real = await deps.realpath(root)
    } catch {
      skip('does not exist')
      continue
    }
    if (real !== root) {
      skip('is reached through a symlink')
      continue
    }
    if (onPath && !pathEntries.some(entry => isWithin(root, entry))) {
      skip('no PATH entry lies inside it')
      continue
    }
    const problem = overlapProblem(root, input)
    if (problem !== null) {
      skip(problem)
      continue
    }
    const unsafeParent = await ancestorProblem(root, input, deps)
    if (unsafeParent !== null) {
      skip(`handoff would refuse its parent: ${unsafeParent}`)
      continue
    }
    if (!onPath && !grantedTools.has(tool)) {
      skip('its tool has no granted PATH root')
      continue
    }
    granted.push(root)
    if (onPath) grantedTools.add(tool)
  }
  return {granted, skipped}
}

/**
 * bun's install cache in the agent's own home: it follows `BUN_INSTALL`, not XDG, and otherwise falls back into the
 * checkout (`node_modules/.cache`), where it could end up in the agent's commit. Set only when bun's `PATH` root is granted.
 * Tools that follow XDG keep their caches in the agent's own XDG roots and need nothing here.
 */
export function toolCacheEnv(
  granted: readonly string[],
  runnerHome: string,
  agentHome: string,
): Record<string, string> {
  const bun = SANDBOX_TOOL_ROOTS.find(root => root.tool === 'bun' && root.onPath)
  return bun !== undefined && granted.includes(path.join(runnerHome, bun.directory))
    ? {BUN_INSTALL_CACHE_DIR: path.join(agentHome, '.bun', 'install', 'cache')}
    : {}
}
