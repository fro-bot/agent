/**
 * The repository a local session works in, as the `owner/repo` of its checkout's `origin` remote on github.com.
 *
 * A DECLARED label, never an input to anything: a checkout can point `origin` anywhere, so only a validated slug is ever
 * returned, and the export scrubs it once more before it is attached. It is the `origin` url the checkout's own git files
 * DECLARE (read with `node:fs/promises` alone: no `git` process, no network, no resolving of includes or url rewrites), so it
 * is not a verified identity and not Git's effective url. Reading is asynchronous, under one monotonic deadline, and nothing
 * ever waits for it: every failure, and an answer that is not ready, leave the label unset.
 */

import {Buffer} from 'node:buffer'
import {constants} from 'node:fs'
import {open, realpath, type FileHandle} from 'node:fs/promises'
import {dirname, isAbsolute, join, resolve} from 'node:path'
import {performance} from 'node:perf_hooks'

/** A remote longer than this is not a remote anyone typed. */
const MAX_REMOTE_CHARS = 512

/** GitHub's rules: an owner is 1 to 39 letters, digits and hyphens, not starting or ending with a hyphen. */
const OWNER = /^[A-Z\d](?:[A-Z\d-]{0,37}[A-Z\d])?$/i
/** A repository is 1 to 100 letters, digits, hyphens, underscores and dots; `.`, `..` and `.git` are reserved. */
const REPOSITORY = /^[\w.-]{1,100}$/
const RESERVED_REPOSITORIES = new Set(['.', '..', '.git'])

/**
 * The three github.com forms, and nothing else. Each captures owner and repo and allows an optional `.git` and trailing slash.
 * An https remote may carry userinfo (it is read past, never returned); an ssh remote's user is `git`. No port, query or fragment.
 */
const REMOTE_FORMS = [
  /^https:\/\/(?:[^\s/@]+@)?github\.com\/([^\s/]+)\/([^\s/]+?)(?:\.git)?\/?$/i,
  /^ssh:\/\/git@github\.com\/([^\s/]+)\/([^\s/]+?)(?:\.git)?\/?$/i,
  /^git@github\.com:([^\s/]+)\/([^\s/]+?)(?:\.git)?\/?$/i,
] as const

/** `owner/repo` of a github.com remote, or `undefined` for any other host, form or name. */
export function slugFromRemote(remote: string): string | undefined {
  if (remote.length === 0 || remote.length > MAX_REMOTE_CHARS) return undefined
  for (const form of REMOTE_FORMS) {
    const match = form.exec(remote)
    if (match === null) continue
    const [, owner, repository] = match
    if (owner === undefined || repository === undefined) return undefined
    if (!OWNER.test(owner) || !REPOSITORY.test(repository) || RESERVED_REPOSITORIES.has(repository)) return undefined
    return `${owner}/${repository}`
  }
  return undefined
}

/** The most of a git config read. A config that has more is not read at all: a url past the bound is not guessed at. */
const MAX_CONFIG_BYTES = 64 * 1024
/** A `.git` pointer file or `commondir` is a path. */
const MAX_POINTER_BYTES = 4 * 1024
/** How many parent directories are tried for a `.git`. A session may start in a subdirectory of its checkout. */
const MAX_PARENTS = 32
/** The one budget discovery has for a directory, all of it. Past it the answer is "none". */
export const DISCOVERY_BUDGET_MS = 250
/** How long a directory whose read ran out of time is left alone, from the moment that read settled. */
export const TIMEOUT_COOLDOWN_MS = 30_000
/** How many directories the cooldown remembers. A server sees a handful of projects; this only bounds a pathological run. */
export const MAX_COOLDOWN_DIRECTORIES = 256

// `O_NONBLOCK` and `O_NOFOLLOW` do not exist on every platform. Without both, a named pipe could hold a file thread for as long
// as it lives and a symlink could be followed, so discovery is off there rather than done with weaker flags.
/** The flags of the one open discovery makes, or `undefined` where they are not all available. Read at each use, not once. */
function safeOpenFlags(): number | undefined {
  const nonBlocking = Number(constants.O_NONBLOCK) || 0
  const noFollow = Number(constants.O_NOFOLLOW) || 0
  return nonBlocking === 0 || noFollow === 0 ? undefined : constants.O_RDONLY | nonBlocking | noFollow
}

interface Bounded {
  readonly text: string
  /** The file had more than the bound: `text` ends mid-line. */
  readonly truncated: boolean
}

/** What a path turned out to be, decided on ONE open handle: there is no check of the path by name before the open. */
type Probe =
  | {readonly kind: 'missing'}
  | {readonly kind: 'unreadable'}
  | {readonly kind: 'directory'}
  | {readonly kind: 'timeout'}
  | {readonly kind: 'file'; readonly content: Bounded}

/** How a read ended. `timeout` is not a failure to find: the deadline passed, so nothing it held can be used. */
export type ReadResult =
  {readonly kind: 'found'; readonly url: string} | {readonly kind: 'absent'} | {readonly kind: 'timeout'}

const NEVER_EXPIRES = (): boolean => false

/**
 * Opens `path` once and says what it is, reading it only if it is a regular file (the first `limit` bytes).
 *
 * The open is `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`: a named pipe opens at once instead of waiting for a writer (a wait would hold
 * one of the few threads the runtime does file work on, for as long as the pipe lives), and a symlink is refused, so nothing but the
 * path's own file is ever read. The kind comes from `fstat` of the handle, never from a look at the path before the open, so
 * there is no gap for the path to change in: a pipe, a directory or any other kind of file is closed unread. A missing path is
 * `missing`; every other failure is `unreadable`.
 *
 * `expired` is asked after every await, before the result is classified, as a success or as a failure: an answer that came in
 * after the deadline is a `timeout`, never a file and never an absence. The handle is always closed, and the close is awaited, so
 * the caller's work has settled only when the descriptor is gone. Never throws.
 */
async function probe(path: string, limit: number, expired: () => boolean): Promise<Probe> {
  let handle: FileHandle | undefined
  try {
    const flags = safeOpenFlags()
    if (flags === undefined) return {kind: 'unreadable'}
    // A slow close of the previous probe's handle can end past the deadline: then no new open is started.
    if (expired()) return {kind: 'timeout'}
    handle = await open(path, flags)
    if (expired()) return {kind: 'timeout'}
    const stats = await handle.stat()
    if (expired()) return {kind: 'timeout'}
    if (stats.isDirectory()) return {kind: 'directory'}
    if (!stats.isFile()) return {kind: 'unreadable'}
    // One byte more than the bound says whether there was more.
    const buffer = Buffer.alloc(limit + 1)
    const {bytesRead} = await handle.read(buffer, 0, limit + 1, 0)
    if (expired()) return {kind: 'timeout'}
    return {
      kind: 'file',
      content: {text: buffer.toString('utf8', 0, Math.min(bytesRead, limit)), truncated: bytesRead > limit},
    }
  } catch (error) {
    if (expired()) return {kind: 'timeout'}
    return {kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'}
  } finally {
    try {
      await handle?.close()
    } catch {
      // Nothing more can be done with a descriptor that will not close.
    }
  }
}

/** The first `limit` bytes of a REGULAR file as text, or `undefined` for anything else or any failure. Never throws, never waits. */
export async function readRegularFile(path: string, limit: number): Promise<Bounded | undefined> {
  const found = await probe(path, limit, NEVER_EXPIRES)
  return found.kind === 'file' ? found.content : undefined
}

/** A path a git file names, resolved against the directory of that file when it is relative. */
const resolveFrom = (base: string, path: string): string => (isAbsolute(path) ? path : resolve(base, path))

/** The one non-blank line of a pointer file, or `undefined` when it holds none or several, or was cut at its bound. */
function singleLine(content: Bounded): string | undefined {
  if (content.truncated) return undefined
  const lines = content.text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '')
  return lines.length === 1 ? lines[0] : undefined
}

/** The directory a `.git` file's `gitdir:` line points at, relative to the checkout when it is not absolute. */
function gitdirPointer(checkout: string, content: Bounded): string | undefined {
  const line = singleLine(content)
  if (line === undefined || !line.startsWith('gitdir:')) return undefined
  const pointer = line.slice('gitdir:'.length).trim()
  return pointer === '' ? undefined : resolveFrom(checkout, pointer)
}

/**
 * Where the `config` of a git directory lives: a linked worktree's `commondir` names the main one, relative to it. A `commondir`
 * that exists but is not a plain, whole, single-line file (a named pipe, a link, a directory, a cut or doubled file) leaves the
 * config's place unknown, and the answer is `undefined`: the git directory's own `config` is not the one git would use.
 */
async function configPathOf(gitDirectory: string, expired: () => boolean): Promise<string | 'timeout' | undefined> {
  const found = await probe(join(gitDirectory, 'commondir'), MAX_POINTER_BYTES, expired)
  if (found.kind === 'timeout') return 'timeout'
  if (found.kind === 'missing') return join(gitDirectory, 'config')
  if (found.kind !== 'file') return undefined
  const common = singleLine(found.content)
  return common === undefined ? undefined : join(resolveFrom(gitDirectory, common), 'config')
}

const isSpace = (character: string | undefined): boolean => character === ' ' || character === '\t'
const isCommentStart = (character: string | undefined): boolean => character === '#' || character === ';'
const isSectionNameCharacter = (character: string): boolean => /^[\w.-]$/.test(character)

interface Section {
  readonly name: string
  readonly subsection: string | undefined
}

/**
 * A config section header: `[name]` or `[name "subsection"]`, then nothing or a `#`/`;` comment. In a subsection a backslash
 * takes the next character literally. `undefined` for a header that is not well formed, which opens no section.
 */
function parseSection(line: string): Section | undefined {
  let index = 1
  let name = ''
  while (index < line.length && isSectionNameCharacter(line.charAt(index))) {
    name += line.charAt(index)
    index += 1
  }
  if (name === '') return undefined
  let subsection: string | undefined
  if (line.charAt(index) !== ']') {
    while (isSpace(line.charAt(index))) index += 1
    if (line.charAt(index) !== '"') return undefined
    index += 1
    subsection = ''
    for (;;) {
      if (index >= line.length) return undefined
      const character = line.charAt(index)
      index += 1
      if (character === '"') break
      if (character === '\\') {
        if (index >= line.length) return undefined
        subsection += line.charAt(index)
        index += 1
        continue
      }
      subsection += character
    }
    if (line.charAt(index) !== ']') return undefined
  }
  const rest = line.slice(index + 1).trim()
  return rest === '' || isCommentStart(rest.charAt(0)) ? {name, subsection} : undefined
}

/**
 * A config value as git reads it, kept to what is safe: surrounding whitespace goes, `"` toggles quoting, a `#` or `;` outside
 * quotes starts a comment, and the only escapes are `\"` and `\\`. `undefined` for anything else (another escape, a quote that
 * is never closed, a backslash at the end of the line): an odd value is not guessed at.
 */
function parseValue(raw: string): string | undefined {
  const text = raw.trimStart()
  let value = ''
  let quoted = false
  // Whitespace outside quotes is kept only when something follows it: the end of an unquoted value is trimmed.
  let pending = ''
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index)
    if (character === '\\') {
      const next = text.charAt(index + 1)
      if (next !== '"' && next !== '\\') return undefined
      value += pending + next
      pending = ''
      index += 1
    } else if (character === '"') {
      quoted = !quoted
      value += pending
      pending = ''
    } else if (!quoted && isCommentStart(character)) {
      break
    } else if (!quoted && isSpace(character)) {
      pending += character
    } else {
      value += pending + character
      pending = ''
    }
  }
  return quoted ? undefined : value
}

/** Config keys that make the `origin` url git uses differ from, or depend on more than, the url this file declares. */
const REWRITE_KEYS = new Set(['insteadof', 'pushinsteadof'])

/**
 * The first `url` of the `[remote "origin"]` sections of a git config's text (git merges repeated sections), or `undefined`.
 * Section names are case-insensitive and subsection names are not, as in git: `[REMOTE "origin"]` is origin and
 * `[remote "Origin"]` is not.
 *
 * Whole-file rules, because the label is a declaration and a file this cannot read to the end is not one:
 * - a config cut at its bound, a malformed section header or an odd value is no config;
 * - syntax that can change which url git uses is not resolved, so it leaves the label unset: `include` and `includeIf`
 *   sections, `url.<base>.insteadOf` and `pushInsteadOf`, and `extensions.worktreeConfig` (a per-worktree config).
 */
function originUrlOf(config: Bounded): string | undefined {
  if (config.truncated) return undefined
  let inOrigin = false
  let inRewrite = false
  let inExtensions = false
  let found: string | undefined
  // The section that held the url has ended: a later one cannot change it (the first url wins), but is still read for what it rejects.
  let settled = false
  for (const raw of config.text.split(/\r?\n/)) {
    const line = raw.trim()
    // A trailing backslash joins the next line to this one, which this parser does not follow. Rather than guess where a logical
    // line ends, it gives up: on any such line before the origin url (it could hide the header, or fake one) and on any in the
    // origin section (it could continue the url). After the url is found, such lines no longer matter.
    if (line.endsWith('\\') && !settled && (inOrigin || found === undefined)) return undefined
    if (line.startsWith('[')) {
      if (found !== undefined) settled = true
      const section = parseSection(line)
      if (section === undefined) return undefined
      const name = section.name.toLowerCase()
      if (name === 'include' || name === 'includeif') return undefined
      inOrigin = name === 'remote' && section.subsection === 'origin'
      inRewrite = name === 'url'
      inExtensions = name === 'extensions'
      continue
    }
    if (line === '' || isCommentStart(line.charAt(0))) continue
    const separator = line.indexOf('=')
    const key = (separator === -1 ? line : line.slice(0, separator)).trim().toLowerCase()
    if ((inRewrite && REWRITE_KEYS.has(key)) || (inExtensions && key === 'worktreeconfig')) return undefined
    if (!inOrigin || found !== undefined || separator === -1 || key !== 'url') continue
    const value = parseValue(line.slice(separator + 1))
    // The first url decides: one that cannot be read is no url, not a reason to try the next.
    if (value === undefined) return undefined
    if (value !== '') found = value
  }
  return found
}

/**
 * What the `origin` of the checkout that holds `directory` declares: `.git` as a directory, or as a file naming a `gitdir` (a
 * linked worktree's `commondir` is followed for the config), found in `directory`'s physical path or one of its parents.
 *
 * `deadline` is a `performance.now()` time. It is checked after every await, before a result is classified, and once more before
 * the answer is returned: past it the result is `timeout` and nothing found is used. Any other failure is `absent`. Every path is
 * opened once and read through that handle only if it is a regular file (see `probe`); a `.git` that is a symlink is not
 * followed, and the starting directory is resolved to its physical path first, so `..` and links in it cannot lead somewhere else.
 * Never throws.
 */
export async function readOriginRemote(
  directory: string,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<ReadResult> {
  const expired = (): boolean => performance.now() > deadline
  const ended = (result: ReadResult): ReadResult => (expired() ? {kind: 'timeout'} : result)
  const ABSENT: ReadResult = {kind: 'absent'}
  if (safeOpenFlags() === undefined) return ABSENT
  try {
    if (expired()) return {kind: 'timeout'}
    let current: string
    try {
      current = await realpath(resolve(directory))
    } catch {
      return ended(ABSENT)
    }
    for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
      if (expired()) return {kind: 'timeout'}
      const dotGit = await probe(join(current, '.git'), MAX_POINTER_BYTES, expired)
      if (dotGit.kind === 'timeout') return {kind: 'timeout'}
      if (dotGit.kind === 'unreadable') return ended(ABSENT)
      if (dotGit.kind !== 'missing') {
        const gitDirectory =
          dotGit.kind === 'directory' ? join(current, '.git') : gitdirPointer(current, dotGit.content)
        if (gitDirectory === undefined) return ended(ABSENT)
        const configPath = await configPathOf(gitDirectory, expired)
        if (configPath === 'timeout') return {kind: 'timeout'}
        if (configPath === undefined) return ended(ABSENT)
        const config = await probe(configPath, MAX_CONFIG_BYTES, expired)
        if (config.kind === 'timeout') return {kind: 'timeout'}
        if (config.kind !== 'file') return ended(ABSENT)
        const url = originUrlOf(config.content)
        return ended(url === undefined ? ABSENT : {kind: 'found', url})
      }
      const parent = dirname(current)
      if (parent === current) return ended(ABSENT)
      current = parent
    }
    return ended(ABSENT)
  } catch {
    return ended(ABSENT)
  }
}

/** The slug of a directory's checkout once the read has finished with one, `undefined` until then and for good if it never does. */
export type RepositoryLookup = () => string | undefined

export interface RepositoryDiscovery {
  /**
   * Starts discovery for `directory` and returns at once with a lookup of its answer, or `undefined` when no read was started:
   * the process's one slot is taken, or the directory timed out lately. Nothing is queued and nothing is cached: every call that
   * gets the slot reads the checkout again, so an origin that changed is seen by the next trace.
   */
  readonly discover: (directory: string) => RepositoryLookup | undefined
}

/** What every discovery in the process shares: the one read in flight, and the directories that timed out lately. */
export interface SharedState {
  busy: boolean
  /** Directory to the time (`performance.now()`) its cooldown ends. Oldest first. */
  readonly cooldown: Map<string, number>
}

/**
 * One slot for the whole process, across every location and every reload of the plugin (a reload evaluates this module again,
 * so the state hangs off the global object): file work runs on the runtime's shared threads (four by default, shared with
 * everything else OpenCode does), and a read on a stalled mount holds one for as long as the mount stalls, so there is one read
 * in flight at a time, held until it has really settled and its handle is closed.
 */
const SHARED_KEY = Symbol.for('fro-bot.opencode-plugin.repository-discovery')

const isSharedState = (value: unknown): value is SharedState =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'busy') === 'boolean'

/** A state of its own: a test's slot and cooldown, apart from the process's. */
export const createDiscoveryState = (): SharedState => ({busy: false, cooldown: new Map()})

function sharedState(): SharedState {
  const existing: unknown = Reflect.get(globalThis, SHARED_KEY)
  if (isSharedState(existing)) return existing
  const created = createDiscoveryState()
  Reflect.set(globalThis, SHARED_KEY, created)
  return created
}

export function createRepositoryDiscovery(
  options: {
    /** How a directory is read. Tests replace it; production reads the checkout's git files. */
    readonly read?: (directory: string, deadline: number) => Promise<ReadResult>
    readonly budgetMs?: number
    readonly cooldownMs?: number
    readonly now?: () => number
    /** Replaces the process-wide state, so a test has its own slot. */
    readonly state?: SharedState
  } = {},
): RepositoryDiscovery {
  const budgetMs = options.budgetMs ?? DISCOVERY_BUDGET_MS
  const cooldownMs = options.cooldownMs ?? TIMEOUT_COOLDOWN_MS
  const now = options.now ?? (() => performance.now())
  const read = options.read ?? readOriginRemote
  const state = options.state ?? sharedState()

  const coolDown = (directory: string): void => {
    state.cooldown.delete(directory)
    state.cooldown.set(directory, now() + cooldownMs)
    while (state.cooldown.size > MAX_COOLDOWN_DIRECTORIES) {
      const oldest = state.cooldown.keys().next()
      if (oldest.done === true) break
      state.cooldown.delete(oldest.value)
    }
  }

  const coolingDown = (directory: string): boolean => {
    const until = state.cooldown.get(directory)
    if (until === undefined) return false
    if (now() < until) return true
    state.cooldown.delete(directory)
    return false
  }

  return {
    discover: directory => {
      if (safeOpenFlags() === undefined || state.busy || coolingDown(directory)) return undefined
      state.busy = true
      // The result cell holds the answer and nothing else: not the trace, not the pipeline.
      const cell: {slug: string | undefined} = {slug: undefined}
      const deadline = now() + budgetMs
      const settle = (result: ReadResult | undefined): void => {
        // Checked again here, before anything is published: a result that arrives late is discarded whatever it says, and the
        // directory is left alone for a while. A read that failed outright (`undefined`) inside its budget is retried by the next trace.
        if (result?.kind === 'timeout' || now() > deadline) {
          coolDown(directory)
          return
        }
        if (result?.kind === 'found') cell.slug = slugFromRemote(result.url)
      }
      // The slot opens only after the read has settled, however long that takes: a read past its deadline is still on a thread.
      Promise.resolve()
        .then(async () => read(directory, deadline))
        .then(
          result => {
            settle(result)
          },
          () => {
            settle(undefined)
          },
        )
        .finally(() => {
          state.busy = false
        })
        .catch(() => {})
      return () => cell.slug
    },
  }
}
