import type {Result} from '@bfra.me/es/result'
import type {PrivilegedRun} from '@fro-bot/runtime'
import type {Logger} from '../../shared/logger.js'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {err, ok} from '@bfra.me/es/result'
import {describePrivilegedFailure, isWithin} from '@fro-bot/runtime'
import {toErrorMessage} from '../../shared/errors.js'
import {auditGitConfigKeys, auditGitMetadataEntries} from './git-snapshot-audit.js'

/**
 * Handoff and take-back of the paths `isolate-agent` shares with the sandbox user (fro-bot/agent#2135).
 *
 * One {@link HandoffManifest} drives both directions. The sandbox gets exactly what the model needs:
 * - the checkout, through an ACL (`rwX` plus default entries), so the files stay the runner's;
 * - a few directories handed over by `chown` (the four OpenCode XDG dirs, the key dir, the response dir, the gh config);
 * - read access to the admitted repo-skills tree and the attachment dir.
 *
 * Everything else runner-private is default-deny. Along the traverse chain to each root, every sibling the sandbox does
 * not need gets a `u:<uid>:---` ACL entry, and the temp tree is tightened to 0700. The spike found that uid separation
 * alone leaves `GITHUB_ENV` world-readable and `~/.docker/config.json` reachable once `/home/runner` is traversable.
 *
 * Take-back runs only after the sandbox is verified dead. It never follows a link: roots and ancestors are checked
 * first, `find -P -xdev -user <sandbox uid> -exec chown -h` moves back only inodes the sandbox owns (a hardlink to a
 * runner-owned file keeps its owner; the same pass gives the owner `rwX` on non-links, so a mode-000 file the model made is
 * readable again), and the trusted `.git` metadata is renamed over whatever the model left (a rename needs no free space).
 *
 * ACLs are removed entry by entry (`setfacl -n -x u:<uid>`, access and default), never wiped with `-b`: an ACL that existed
 * before the run survives. `-n` matters: a file the sandbox creates inherits named entries from the default ACL that are wider
 * than its mask, and without `-n` setfacl recalculates the mask as the union of what is left, which turns a `rw-` file into one
 * whose group class has `x`. The mask stays as it was, so the file keeps the mode the sandbox created it with. Every privileged command runs under a deadline; a command that does not finish in time is
 * killed and counts as a failure, so take-back ends `unsafe` instead of hanging.
 */

/** Total budget for the privileged commands of one handoff (including its rollback on failure uses the take-back budget). */
export const HANDOFF_BUDGET_MS = 120_000
/**
 * Total budget for the privileged commands of one take-back. Sized for a checkout with a large `node_modules` (a recursive
 * `find`/`chown` over a few hundred thousand inodes takes seconds), with room for the ACL passes; a command still running at
 * the deadline is killed.
 */
export const TAKE_BACK_BUDGET_MS = 120_000

export interface HandoffIds {
  readonly runnerUid: number
  readonly runnerGid: number
  readonly sandboxUid: number
  readonly sandboxGid: number
}

export interface HandoffTools {
  /** Parses the trusted git config at handoff (`git config --file`); never used on the model's files. */
  readonly git: string
  readonly setfacl: string
  readonly getfacl: string
  readonly find: string
  readonly chown: string
  readonly chmod: string
}

export interface HandoffManifest {
  readonly ids: HandoffIds
  readonly runnerHome: string
  readonly runnerTemp: string
  /** The checkout: ACL `rwX` plus default entries. */
  readonly workspace: string
  /** Directories handed over by chown. Created first when missing. */
  readonly handedOver: readonly string[]
  /** Runner-owned directories the sandbox reads: recursive `rX` plus a default entry for files written later. */
  readonly readable: readonly string[]
  /** Runner-owned directories the sandbox only has to traverse (they sit on the chain to a `readable` root). */
  readonly traverseOnly: readonly string[]
  /** Directories tightened to 0700 (the traverse grant keeps the path reachable). */
  readonly tighten: readonly string[]
}

export interface HandoffDeps {
  readonly run: PrivilegedRun
  readonly tools: HandoffTools
  readonly logger: Logger
  /** Clock for the command deadlines. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Overrides the total budget of one handoff or take-back (tests). */
  readonly budgetMs?: number
}

interface TouchedPath {
  readonly path: string
  readonly mode: number
  /** The ACL as `getfacl` printed it before this run changed anything, stored in the private snapshot dir. */
  readonly aclFile: string
  readonly extended: boolean
}

interface GitSnapshot {
  readonly dir: string
  readonly config: boolean
  readonly configWorktree: boolean
  readonly hooks: boolean
  readonly info: boolean
}

interface AclTree {
  readonly path: string
  /** Uids given a named access entry on every inode of the tree. */
  readonly accessUids: readonly number[]
  /** Uids given a named default entry on every directory of the tree. */
  readonly defaultUids: readonly number[]
}

/** What handoff changed, so take-back reverses exactly that. */
export interface HandoffJournal {
  readonly snapshotDir: string
  readonly touched: TouchedPath[]
  /** Roots whose runner-owned inodes were chowned to the sandbox. */
  readonly chowned: string[]
  /** Roots a recursive ACL was applied to, with exactly the uids this run named, so take-back removes only those. */
  readonly aclTrees: AclTree[]
  git: GitSnapshot | null
  /** True when `.git` existed at handoff. A `.git` that appears during the run is unsafe. */
  gitPresent: boolean
}

export type TakeBackOutcome = {readonly status: 'restored'} | {readonly status: 'unsafe'; readonly reason: string}

class HandoffError extends Error {}

const GIT_METADATA = ['config', 'config.worktree', 'hooks', 'info'] as const

/** Strictly inside: a descendant, not the parent itself. */
function inside(parent: string, child: string): boolean {
  return path.relative(parent, child).length > 0 && isWithin(parent, child)
}

function ancestorsOf(target: string): string[] {
  const result: string[] = []
  let current = path.dirname(target)
  while (current !== path.dirname(current)) {
    result.push(current)
    current = path.dirname(current)
  }
  return result
}

async function must(run: PrivilegedRun, argv: readonly string[], what: string): Promise<string> {
  const result = await run(argv)
  if (result.exitCode !== 0) {
    throw new HandoffError(describePrivilegedFailure(what, result))
  }
  return result.stdout
}

/**
 * Wraps `run` so every command gets the time left of one shared deadline (and is killed when it runs out). Once the
 * deadline has passed no further command is started: it reports `exitCode: null`, which every caller treats as a failure.
 */
function withDeadline(deps: HandoffDeps, budgetMs: number): HandoffDeps {
  const now = deps.now ?? Date.now
  const deadline = now() + (deps.budgetMs ?? budgetMs)
  const run: PrivilegedRun = async (argv, options) => {
    const remaining = deadline - now()
    if (remaining <= 0) {
      return {
        exitCode: null,
        stdout: '',
        stderr: 'the shared handoff deadline had already passed before this command started',
      }
    }
    const asked = options?.timeoutMs
    return deps.run(argv, {timeoutMs: asked === undefined ? remaining : Math.min(asked, remaining)})
  }
  return {...deps, run}
}

const aclSpec = (uids: readonly number[]): string => uids.map(uid => `u:${uid}`).join(',')

/** The runner's downloaded-actions tree. Its install must stay immutable to the sandbox: the runner executes it at post time. */
const RESERVED_ACTIONS_DIR = '_actions'

/**
 * `<work>/_actions` is a reserved privileged subtree: no grant may equal it, contain it (it, or any ancestor of it), or lie
 * under it. The runner reloads the action manifest and opens the post script from there, as itself, after the sandbox has
 * stopped; a writable grant that reaches it would let the sandbox rewrite code the runner then runs. The work directory is
 * the parent of `RUNNER_TEMP`, so nothing here assumes where the runner is installed.
 */
function reservedSubtreeProblem(manifest: HandoffManifest): string | null {
  const reserved = path.join(path.dirname(path.resolve(manifest.runnerTemp)), RESERVED_ACTIONS_DIR)
  const grants = [manifest.workspace, ...manifest.handedOver, ...manifest.readable, ...manifest.traverseOnly]
  for (const grant of grants) {
    if (isWithin(reserved, grant) || isWithin(grant, reserved)) {
      return `grant ${grant} overlaps the reserved ${reserved} subtree, which the sandbox may never be given`
    }
  }
  return null
}

/**
 * A read grant is for a narrow input (the attachment directory, the admitted skills, a tool's install root), and it is
 * recursive. One that is, or contains, the runner home, `RUNNER_TEMP`, the checkout or a handed-over directory would open
 * runner-private files to the sandbox wholesale, so it is refused whatever put it in the manifest.
 */
function broadReadGrantProblem(manifest: HandoffManifest): string | null {
  const protectedPaths = [manifest.runnerHome, manifest.runnerTemp, manifest.workspace, ...manifest.handedOver]
  for (const root of manifest.readable) {
    const covered = protectedPaths.find(protectedPath => isWithin(root, protectedPath))
    if (covered !== undefined)
      return `the read grant ${root} is or contains ${covered}, which must never be read-granted whole`
  }
  return null
}

/**
 * The handed-over directories that lie inside no other handed-over directory, for the *recursive* operations only. A nested
 * one (the runner's `<state>/opencode` inside an `agent-state-home` that is the same `<state>`) is covered by its outer
 * root's walk: `find -P <outer> -xdev -user <uid>` chowns it and everything under it, the runner ACL (`find -type d`) and its
 * removal (`setfacl -R`) recurse, and take-back's chown and leftover check do too. Walking it again would only repeat that.
 * `planLocks` uses it for the same reason: a nested root adds no chain of its own.
 *
 * It is not what gets verified: {@link verifyRoots} checks every explicit root.
 */
function outermostHandedOver(manifest: HandoffManifest): string[] {
  return [...new Set(manifest.handedOver)].filter(
    dir => !manifest.handedOver.some(other => other !== dir && isWithin(other, dir)),
  )
}

/** The roots of the recursive operations: outermost handed-over roots, not the nested ones they cover. */
function everyRoot(manifest: HandoffManifest): string[] {
  return [manifest.workspace, ...outermostHandedOver(manifest), ...manifest.readable]
}

/** Every root the manifest names, nested ones included: what has to be a real directory when it matters. */
function everyExplicitRoot(manifest: HandoffManifest): string[] {
  return [manifest.workspace, ...new Set(manifest.handedOver), ...manifest.readable]
}

/** The `lstat` fields the root and ancestor checks read. */
export interface EntryStats {
  readonly isDirectory: () => boolean
  readonly isSymbolicLink: () => boolean
  readonly uid: number
  readonly mode: number
}

/**
 * Why a root or an ancestor is not usable, or null: it must be a real directory (not a link) owned by one of `allowed`, and
 * an ancestor must not be world-writable without the sticky bit (unless it is handed-over content, which the sandbox owns).
 * Handoff applies it to every root and ancestor; the tool-root resolver applies it to the optional roots it would otherwise
 * grant, so a root that handoff would refuse is never offered to it.
 */
export function entryProblem(
  kind: 'ancestor' | 'root',
  target: string,
  stats: EntryStats,
  allowed: ReadonlySet<number>,
  insideHandedOver = false,
): string | null {
  if (stats.isSymbolicLink()) return `${kind} ${target} is a symlink`
  if (!stats.isDirectory()) return `${kind} ${target} is not a directory`
  if (!allowed.has(stats.uid)) return `${kind} ${target} is owned by uid ${stats.uid}`
  if (kind === 'ancestor' && !insideHandedOver && (stats.mode & 0o002) !== 0 && (stats.mode & 0o1000) === 0) {
    return `ancestor ${target} is world-writable without the sticky bit`
  }
  return null
}

/**
 * Root and ancestor safety, checked before handoff and again before take-back. A root must be a real directory owned by
 * the runner (or, for a handed-over one at take-back, the sandbox). Every ancestor must be a real directory owned by the
 * runner or root, not world-writable without the sticky bit, and carry no sandbox write grant. A swapped link or a
 * writable parent would let the sandbox redirect a privileged walk.
 */
export async function verifyRoots(
  manifest: HandoffManifest,
  deps: HandoffDeps,
  phase: 'handoff' | 'take-back',
): Promise<string | null> {
  const {runnerUid, sandboxUid} = manifest.ids
  const broad = broadReadGrantProblem(manifest)
  if (broad !== null) return broad
  const reserved = reservedSubtreeProblem(manifest)
  if (reserved !== null) return reserved
  const ancestors = new Set<string>()
  const handedOverRoots = new Set(manifest.handedOver)
  const check = async (
    target: string,
    kind: 'ancestor' | 'root',
    allowed: ReadonlySet<number>,
    insideHandedOver = false,
  ): Promise<string | null> => {
    let stats
    try {
      stats = await fs.lstat(target)
    } catch {
      return `${kind} ${target} is missing`
    }
    return entryProblem(kind, target, stats, allowed, insideHandedOver)
  }

  // Every explicit root is verified, a nested handed-over one included: the outer walk moves it, but nothing else tells the
  // runner it is still a real directory, and the runner reads session state through it afterwards.
  for (const root of everyExplicitRoot(manifest)) {
    const handedOver = handedOverRoots.has(root)
    const allowed = new Set([runnerUid, 0, ...(phase === 'take-back' && handedOver ? [sandboxUid] : [])])
    const problem = await check(root, 'root', allowed)
    if (problem !== null) return problem
    for (const ancestor of ancestorsOf(root)) ancestors.add(ancestor)
  }
  for (const ancestor of ancestors) {
    // An ancestor that is a handed-over root, or lies inside one, is handed-over content: the sandbox owns it at take-back
    // (the outer take-back is what returns it) and may have set any mode on it. It is checked at that moment, with the
    // sandbox verified dead, so what `lstat` sees is final: a link or a non-directory is still refused, and no later step
    // can change that before the walk. Chosen over verifying after the outer take-back because that order has no honest
    // check left to make: the walk has already moved everything, and a swapped link would have been followed by whoever
    // reads it next.
    const insideHandedOver = [...handedOverRoots].some(handed => isWithin(handed, ancestor))
    const owners = new Set([runnerUid, 0, ...(phase === 'take-back' && insideHandedOver ? [sandboxUid] : [])])
    const problem = await check(ancestor, 'ancestor', owners, insideHandedOver)
    if (problem !== null) return problem
    if (insideHandedOver) continue
    const stats = await fs.lstat(ancestor)
    if (stats.uid !== runnerUid) continue
    // The checkout, and the directories between it and a handed-over directory inside it (`agent-state-home`), carry the
    // sandbox's write grant by design: the sandbox already owns what lies under the checkout. A swap there is still caught
    // above (a link, or a directory the sandbox owns, is refused), so only an ancestor outside the checkout is read for a grant.
    if (isWithin(manifest.workspace, ancestor)) continue
    const acl = await deps.run([deps.tools.getfacl, '-p', '-c', ancestor])
    if (acl.exitCode !== 0) return `could not read the ACL of ${ancestor}`
    if (grantsSandboxWrite(acl.stdout, sandboxUid)) return `ancestor ${ancestor} grants the sandbox write access`
  }
  return null
}

/** True when an ACL names the sandbox uid with a write bit. */
export function grantsSandboxWrite(aclText: string, sandboxUid: number): boolean {
  return aclText.split('\n').some(line => new RegExp(`^(default:)?user:${sandboxUid}:[r-]w`).test(line.trim()))
}

interface LockPlan {
  readonly traverse: string[]
  readonly deny: string[]
  readonly tighten: string[]
}

/**
 * Default-deny plan. The chain is every ancestor of every root. In each runner-owned chain dir the sandbox gets
 * traverse-only, and every entry that is not itself on the chain or a root gets a deny entry (inside the runner home
 * and the temp tree). Both are scanned even when no root sits under them. Symlinks are never ACL'd, and root-owned entries are left
 * alone.
 */
export async function planLocks(manifest: HandoffManifest): Promise<LockPlan> {
  const roots = new Set(everyRoot(manifest))
  const chain = new Set<string>()
  for (const root of [...roots, ...manifest.traverseOnly]) {
    for (const ancestor of ancestorsOf(root)) chain.add(ancestor)
  }
  for (const dir of manifest.traverseOnly) chain.add(dir)
  const scan = new Set([...chain, manifest.runnerHome, manifest.runnerTemp])

  const traverse: string[] = []
  const deny = new Set<string>()
  for (const dir of [...scan].sort()) {
    let stats
    try {
      stats = await fs.lstat(dir)
    } catch {
      continue
    }
    if (stats.isSymbolicLink() || !stats.isDirectory() || stats.uid !== manifest.ids.runnerUid) continue
    if (chain.has(dir)) traverse.push(dir)
    // Siblings are denied only inside the runner home and the temp tree: those hold the runner's secrets. A runner-owned
    // ancestor elsewhere (a checkout under /srv, say) is traversed but its other contents are not this run's business.
    if (
      !inside(manifest.runnerHome, dir) &&
      dir !== manifest.runnerHome &&
      !inside(manifest.runnerTemp, dir) &&
      dir !== manifest.runnerTemp
    ) {
      continue
    }
    for (const entry of await fs.readdir(dir)) {
      const candidate = path.join(dir, entry)
      if (chain.has(candidate) || roots.has(candidate)) continue
      if ([...roots].some(root => inside(root, candidate))) continue
      let entryStats
      try {
        entryStats = await fs.lstat(candidate)
      } catch {
        continue
      }
      if (entryStats.isSymbolicLink() || entryStats.uid !== manifest.ids.runnerUid) continue
      deny.add(candidate)
    }
  }
  const tighten: string[] = []
  for (const dir of manifest.tighten) {
    try {
      const stats = await fs.lstat(dir)
      if (stats.isDirectory() && !stats.isSymbolicLink() && stats.uid === manifest.ids.runnerUid) tighten.push(dir)
    } catch {
      // Absent (for example no `_runner_file_commands` outside a runner): nothing to tighten.
    }
  }
  return {traverse, deny: [...deny], tighten}
}

/** Applies every change with sudo and records each so take-back can reverse it. Rolls back on any failure. */
export async function handOff(
  manifest: HandoffManifest,
  rawDeps: HandoffDeps,
): Promise<Result<HandoffJournal, string>> {
  const deps = withDeadline(rawDeps, HANDOFF_BUDGET_MS)
  const {run, tools} = deps
  const {runnerUid, sandboxUid, sandboxGid} = manifest.ids
  // Created as the runner before the first check, so every root exists when it is verified.
  for (const dir of manifest.handedOver) await fs.mkdir(dir, {recursive: true})
  const problem = await verifyRoots(manifest, deps, 'handoff')
  if (problem !== null) return err(`Refusing to hand files to the sandbox: ${problem}`)

  const snapshotDir = await fs.mkdtemp(path.join(manifest.runnerTemp, 'fro-bot-sandbox-trust-'))
  await fs.chmod(snapshotDir, 0o700)
  const journal: HandoffJournal = {
    snapshotDir,
    touched: [],
    chowned: [],
    aclTrees: [],
    git: null,
    gitPresent: false,
  }

  try {
    // 1. Trusted copy of the git metadata the runner will rely on after the model has run.
    await snapshotGit(manifest, journal, deps.tools.git)

    // 2. Locks: record, then apply.
    const plan = await planLocks(manifest)
    for (const target of new Set([...plan.traverse, ...plan.deny, ...plan.tighten])) {
      await recordMeta(target, journal, deps)
    }
    for (const target of plan.tighten) await must(run, [tools.chmod, '0700', target], `chmod ${target}`)
    for (const target of plan.traverse) {
      await must(run, [tools.setfacl, '-P', '-m', `u:${sandboxUid}:--x`, target], `traverse grant on ${target}`)
    }
    for (const target of plan.deny) {
      await must(run, [tools.setfacl, '-P', '-m', `u:${sandboxUid}:---`, target], `deny entry on ${target}`)
    }

    // 3. Checkout: an ACL and a default entry for the sandbox, and nothing for the runner. The runner owns the checkout and
    // reads or writes nothing inside it while the sandbox is live (every runner-side read happens after take-back, as root's
    // chown has returned the inodes to the runner). A default entry naming the runner would be inherited by every file the
    // sandbox creates as an access entry that is wider than the file's mask, and removing it at take-back would also delete
    // a runner grant that existed before the run on a file this run never touched.
    journal.aclTrees.push({path: manifest.workspace, accessUids: [sandboxUid], defaultUids: [sandboxUid]})
    await must(run, [tools.setfacl, '-R', '-P', '-m', `u:${sandboxUid}:rwX`, manifest.workspace], 'checkout ACL')
    await must(
      run,
      [
        tools.find,
        '-P',
        manifest.workspace,
        '-xdev',
        '-type',
        'd',
        '-exec',
        tools.setfacl,
        '-P',
        '-d',
        '-m',
        `u:${sandboxUid}:rwX`,
        '{}',
        '+',
      ],
      'checkout default ACL',
    )

    // 4. Handed-over directories: created as the runner, then chowned. The runner keeps an ACL entry so it can still
    // write into them during the run (the prompt artifact goes to the log dir). Outermost roots only: a nested one is
    // covered by its outer root's recursive walk (see `outermostHandedOver`).
    for (const dir of outermostHandedOver(manifest)) {
      journal.chowned.push(dir)
      await must(
        run,
        [
          tools.find,
          '-P',
          dir,
          '-xdev',
          '-user',
          String(runnerUid),
          '-exec',
          tools.chown,
          '-h',
          `${sandboxUid}:${sandboxGid}`,
          '{}',
          '+',
        ],
        `handing ${dir} to the sandbox`,
      )
      journal.aclTrees.push({path: dir, accessUids: [runnerUid], defaultUids: [runnerUid]})
      await must(
        run,
        [
          tools.find,
          '-P',
          dir,
          '-xdev',
          '-type',
          'd',
          '-exec',
          tools.setfacl,
          '-P',
          '-m',
          `u:${runnerUid}:rwx,d:u:${runnerUid}:rwx`,
          '{}',
          '+',
        ],
        `runner ACL on ${dir}`,
      )
    }

    // 5. Read-only grants.
    for (const dir of manifest.readable) {
      journal.aclTrees.push({path: dir, accessUids: [sandboxUid], defaultUids: [sandboxUid]})
      await must(run, [tools.setfacl, '-R', '-P', '-m', `u:${sandboxUid}:rX`, dir], `read grant on ${dir}`)
      await must(
        run,
        [
          tools.find,
          '-P',
          dir,
          '-xdev',
          '-type',
          'd',
          '-exec',
          tools.setfacl,
          '-P',
          '-d',
          '-m',
          `u:${sandboxUid}:rX`,
          '{}',
          '+',
        ],
        `default read grant on ${dir}`,
      )
    }
  } catch (error) {
    const message = error instanceof HandoffError ? error.message : toErrorMessage(error)
    deps.logger.warning('Sandbox handoff failed; rolling back', {error: message})
    // The sandbox never ran, so there is nothing to stop; take-back reverses what was recorded (on its own budget).
    const rollback = await takeBack(manifest, journal, rawDeps)
    return err(
      `Sandbox handoff failed: ${message}${rollback.status === 'restored' ? '' : ` (rollback incomplete: ${rollback.reason})`}`,
    )
  }
  return ok(journal)
}

async function recordMeta(target: string, journal: HandoffJournal, deps: HandoffDeps): Promise<void> {
  if (journal.touched.some(entry => entry.path === target)) return
  const stats = await fs.lstat(target)
  const acl = await deps.run([deps.tools.getfacl, '-p', '-c', target])
  if (acl.exitCode !== 0) throw new HandoffError(`reading the ACL of ${target} failed (exit ${acl.exitCode})`)
  const aclFile = path.join(journal.snapshotDir, `acl-${journal.touched.length}.txt`)
  await fs.writeFile(aclFile, acl.stdout, {mode: 0o600})
  // A base ACL is exactly user::, group::, other::. Anything else (named entries, mask, default) is extended.
  const extended = acl.stdout
    .split('\n')
    .some(line => line.trim().length > 0 && !/^(?:user::|group::|other::)/.test(line.trim()))
  journal.touched.push({path: target, mode: stats.mode & 0o7777, aclFile, extended})
}

async function snapshotGit(manifest: HandoffManifest, journal: HandoffJournal, git: string): Promise<void> {
  const gitDir = path.join(manifest.workspace, '.git')
  let stats
  try {
    stats = await fs.lstat(gitDir)
  } catch {
    return
  }
  // Recorded on first sight, before any check can refuse: rollback compares against this, and a .git that handoff itself
  // refused was not created during the run.
  journal.gitPresent = true
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new HandoffError(
      'the checkout .git is not a plain directory (a symlink or a gitfile); it cannot be snapshotted',
    )
  }
  const redirect = await commondirProblem(gitDir)
  if (redirect !== null) throw new HandoffError(redirect)
  const entryProblem = await auditGitMetadataEntries(gitDir)
  if (entryProblem !== null) throw new HandoffError(`the git metadata cannot be trusted: ${entryProblem}`)
  const present: Record<string, boolean> = {}
  for (const item of GIT_METADATA) {
    const source = path.join(gitDir, item)
    try {
      await fs.lstat(source)
    } catch {
      present[item] = false
      continue
    }
    present[item] = true
    await fs.cp(source, path.join(journal.snapshotDir, 'git', item), {
      recursive: true,
      verbatimSymlinks: true,
      errorOnExist: true,
      force: false,
    })
  }
  // The allowlist is applied to the copy that take-back will restore, not to the live file, so what was audited is what is kept.
  const configProblem = await auditGitConfigKeys({gitDir: path.join(journal.snapshotDir, 'git'), git})
  if (configProblem !== null) throw new HandoffError(`the git metadata cannot be trusted: ${configProblem}`)
  journal.git = {
    dir: path.join(journal.snapshotDir, 'git'),
    config: present.config === true,
    configWorktree: present['config.worktree'] === true,
    hooks: present.hooks === true,
    info: present.info === true,
  }
}

/**
 * Reverses handoff, in this order: verify, chown the sandbox's inodes back (and give the owner `rwX`), restore the git
 * metadata, remove this run's ACL entries; then, independently, revert the runner-surface locks (modes and ACLs of the
 * chain and temp dirs). Only call after the sandbox is verified dead.
 *
 * A failed root or ancestor check returns `unsafe` before anything moves or any lock is reverted: a swapped link there
 * could redirect a privileged command. Any other failure ends `unsafe` too, but the lock reversal still runs: those
 * paths are runner-owned and unrelated to what the sandbox wrote, and the sandbox is dead, so leaving the runner's own
 * files locked helps nothing.
 */
export async function takeBack(
  manifest: HandoffManifest,
  journal: HandoffJournal,
  rawDeps: HandoffDeps,
): Promise<TakeBackOutcome> {
  const deps = withDeadline(rawDeps, TAKE_BACK_BUDGET_MS)
  const {run, tools} = deps
  const {runnerUid, runnerGid, sandboxUid} = manifest.ids

  let problem: string | null = null
  try {
    const rootProblem = await verifyRoots(manifest, deps, 'take-back')
    if (rootProblem !== null) return {status: 'unsafe', reason: rootProblem}
    // Checked before anything is moved: a swapped `.git` must not be walked, restored into or followed.
    const gitDirProblem = await checkGitDir(manifest, journal, 'before')
    if (gitDirProblem !== null) return {status: 'unsafe', reason: gitDirProblem}
  } catch (error) {
    return {status: 'unsafe', reason: error instanceof HandoffError ? error.message : toErrorMessage(error)}
  }

  try {
    for (const root of [manifest.workspace, ...journal.chowned]) {
      // One pass: every inode the sandbox owns goes back to the runner, and a non-link gets owner `rwX` so a mode-000
      // file or directory the model made is readable again. `-exec ... +` defers both, so `-user` is evaluated first.
      await must(
        run,
        [
          tools.find,
          '-P',
          root,
          '-xdev',
          '-user',
          String(sandboxUid),
          '-exec',
          tools.chown,
          '-h',
          `${runnerUid}:${runnerGid}`,
          '{}',
          '+',
          '!',
          '-type',
          'l',
          '-exec',
          tools.chmod,
          'u+rwX',
          '{}',
          '+',
        ],
        `taking ${root} back`,
      )
      const remaining = await run([tools.find, '-P', root, '-xdev', '-user', String(sandboxUid), '-print', '-quit'])
      if (remaining.exitCode !== 0 || remaining.stdout.trim().length > 0) {
        problem = `${root} still holds files owned by the sandbox`
        break
      }
    }

    if (problem === null) problem = await restoreGit(manifest, journal)

    if (problem === null) {
      for (const tree of journal.aclTrees) {
        if (tree.accessUids.length > 0) {
          await must(
            run,
            [tools.setfacl, '-R', '-P', '-n', '-x', aclSpec(tree.accessUids), tree.path],
            `removing this run's ACL entries from ${tree.path}`,
          )
        }
        if (tree.defaultUids.length > 0) {
          await must(
            run,
            [
              tools.find,
              '-P',
              tree.path,
              '-xdev',
              '-type',
              'd',
              '-exec',
              tools.setfacl,
              '-P',
              '-d',
              '-n',
              '-x',
              aclSpec(tree.defaultUids),
              '{}',
              '+',
            ],
            `removing this run's default ACL entries from ${tree.path}`,
          )
        }
      }
    }
  } catch (error) {
    problem = error instanceof HandoffError ? error.message : toErrorMessage(error)
  }

  // Independent of the above: the runner-owned chain and temp dirs the handoff locked.
  const lockProblem = await revertLocks(journal, deps)

  const failure = problem ?? lockProblem
  if (failure !== null) return {status: 'unsafe', reason: failure}
  await fs.rm(journal.snapshotDir, {recursive: true, force: true})
  return {status: 'restored'}
}

/** Restores the recorded mode and ACL of every lock the handoff applied. Returns the first failure, or null. */
async function revertLocks(journal: HandoffJournal, deps: HandoffDeps): Promise<string | null> {
  const {run, tools} = deps
  let first: string | null = null
  for (const entry of [...journal.touched].reverse()) {
    try {
      await must(run, [tools.setfacl, '-P', '-b', entry.path], `clearing the ACL of ${entry.path}`)
      await must(
        run,
        [tools.chmod, entry.mode.toString(8).padStart(4, '0'), entry.path],
        `restoring the mode of ${entry.path}`,
      )
      if (entry.extended) {
        await must(
          run,
          [tools.setfacl, '-P', `--set-file=${entry.aclFile}`, entry.path],
          `restoring the ACL of ${entry.path}`,
        )
      }
    } catch (error) {
      first ??= error instanceof HandoffError ? error.message : toErrorMessage(error)
    }
  }
  return first
}

/**
 * `.git/commondir` redirects git's config, objects and refs to another directory, so restoring `.git/config` restores
 * nothing git reads. It is never created by a normal checkout, so any `commondir` is refused (not deleted: the evidence
 * stays). Anything but a clean "no such file" counts as present.
 */
async function commondirProblem(gitDir: string): Promise<string | null> {
  try {
    await fs.lstat(path.join(gitDir, 'commondir'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
  }
  return '.git/commondir exists: git would read its config and objects from another directory, so the checkout is refused'
}

/**
 * `.git` must be the same kind of thing it was at handoff: a plain directory (not a symlink, not a gitfile), and absent
 * only if it was absent. `before` runs ahead of the chown (the sandbox may still own it); `after` requires the runner.
 */
async function checkGitDir(
  manifest: HandoffManifest,
  journal: HandoffJournal,
  when: 'after' | 'before',
): Promise<string | null> {
  const gitDir = path.join(manifest.workspace, '.git')
  let stats
  try {
    stats = await fs.lstat(gitDir)
  } catch {
    return journal.gitPresent ? '.git disappeared during the run' : null
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) return '.git is no longer a plain directory'
  const redirect = await commondirProblem(gitDir)
  if (redirect !== null) return redirect
  if (!journal.gitPresent) return '.git was created during the run'
  if (when === 'after' && stats.uid !== manifest.ids.runnerUid) return '.git is not owned by the runner after take-back'
  return null
}

/**
 * Puts the pre-model git metadata back over whatever the model left and drops any new `config.worktree`. The trusted
 * copy sits in the private snapshot dir on the runner's temp filesystem, and each item is moved into place with a rename,
 * which needs no free space (the model's version is removed first). When the snapshot and the checkout are on different
 * filesystems the rename cannot work (`EXDEV`) and the item is copied instead.
 */
async function restoreGit(manifest: HandoffManifest, journal: HandoffJournal): Promise<string | null> {
  const problem = await checkGitDir(manifest, journal, 'after')
  if (problem !== null) return problem
  if (!journal.gitPresent || journal.git === null) return null
  const gitDir = path.join(manifest.workspace, '.git')

  const present: Record<string, boolean> = {
    config: journal.git.config,
    'config.worktree': journal.git.configWorktree,
    hooks: journal.git.hooks,
    info: journal.git.info,
  }
  for (const item of GIT_METADATA) {
    const target = path.join(gitDir, item)
    // rm on a symlink removes the link itself, never its target.
    await fs.rm(target, {recursive: true, force: true})
    if (present[item] !== true) continue
    const source = path.join(journal.git.dir, item)
    try {
      await fs.rename(source, target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      await fs.cp(source, target, {recursive: true, verbatimSymlinks: true})
    }
  }
  return null
}
