/**
 * The repository a local session works in, as the `owner/repo` of its checkout's `origin` remote on github.com.
 *
 * A DECLARED label, never an input to anything: a checkout can point `origin` anywhere, so only a validated slug is ever
 * returned, and it is exported through the same scrub as every other attribute. It is read from the checkout's git files with
 * `node:fs/promises` alone (no `git` process, no network), asynchronously and under one time budget per directory, and nothing
 * ever waits for it: every failure, and an answer that is not ready, leave it unset.
 */

import {Buffer} from 'node:buffer'
import {constants} from 'node:fs'
import {open, type FileHandle} from 'node:fs/promises'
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

/** The most of a git config read. Past it, the rest is not looked at: a url there is not found rather than guessed. */
const MAX_CONFIG_BYTES = 64 * 1024
/** A `.git` pointer file or `commondir` is a path. */
const MAX_POINTER_BYTES = 4 * 1024
/** How many parent directories are tried for a `.git`. A session may start in a subdirectory of its checkout. */
const MAX_PARENTS = 32
/** The one budget discovery has for a directory, all of it. Past it there is no answer, and a later ask tries again. */
export const DISCOVERY_BUDGET_MS = 250

// `O_NONBLOCK` and `O_NOFOLLOW` do not exist on every platform; a missing one is no flag.
const NONBLOCKING = Number(constants.O_NONBLOCK) || 0
const NO_FOLLOW = Number(constants.O_NOFOLLOW) || 0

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
  | {readonly kind: 'file'; readonly content: Bounded}

/**
 * Opens `path` once and says what it is, reading it only if it is a regular file (the first `limit` bytes).
 *
 * The open is `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`: a named pipe opens at once instead of waiting for a writer (a wait would hold
 * one of the few threads the runtime does file work on, for as long as the pipe lives), and a symlink is refused, so nothing but the
 * path's own file is ever read. The kind comes from `fstat` of the handle, never from a look at the path before the open, so
 * there is no gap for the path to change in: a pipe, a directory or any other kind of file is closed unread. A missing path is
 * `missing`; every other failure is `unreadable`. Never throws.
 */
async function probe(path: string, limit: number): Promise<Probe> {
  let handle: FileHandle | undefined
  try {
    handle = await open(path, constants.O_RDONLY | NONBLOCKING | NO_FOLLOW)
    const stats = await handle.stat()
    if (stats.isDirectory()) return {kind: 'directory'}
    if (!stats.isFile()) return {kind: 'unreadable'}
    // One byte more than the bound says whether there was more.
    const buffer = Buffer.alloc(limit + 1)
    const {bytesRead} = await handle.read(buffer, 0, limit + 1, 0)
    return {
      kind: 'file',
      content: {text: buffer.toString('utf8', 0, Math.min(bytesRead, limit)), truncated: bytesRead > limit},
    }
  } catch (error) {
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
  const found = await probe(path, limit)
  return found.kind === 'file' ? found.content : undefined
}

/** A path a git file names, resolved against the directory of that file when it is relative. */
const resolveFrom = (base: string, path: string): string => (isAbsolute(path) ? path : resolve(base, path))

/** The directory a `.git` file's `gitdir:` line points at, relative to the checkout when it is not absolute. */
function gitdirPointer(checkout: string, content: Bounded): string | undefined {
  const pointer = content.text
    .split(/\r?\n/)
    .find(line => line.startsWith('gitdir:'))
    ?.slice('gitdir:'.length)
    .trim()
  return pointer === undefined || pointer === '' ? undefined : resolveFrom(checkout, pointer)
}

/**
 * Where the `config` of a git directory lives: a linked worktree's `commondir` names the main one, relative to it. A `commondir`
 * that exists but is not a plain file (a named pipe, a link, a directory) leaves the config's place unknown, and the answer is
 * `undefined`: the git directory's own `config` is not the one git would use.
 */
async function configPathOf(gitDirectory: string): Promise<string | undefined> {
  const found = await probe(join(gitDirectory, 'commondir'), MAX_POINTER_BYTES)
  if (found.kind === 'missing') return join(gitDirectory, 'config')
  if (found.kind !== 'file') return undefined
  const common = found.content.text.trim()
  return common === '' ? undefined : join(resolveFrom(gitDirectory, common), 'config')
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

/**
 * The first `url` of the `[remote "origin"]` sections of a git config's text (git merges repeated sections), or `undefined`. Section names are case-insensitive
 * and subsection names are not, as in git: `[REMOTE "origin"]` is origin and `[remote "Origin"]` is not.
 */
function originUrlOf(config: Bounded): string | undefined {
  let inOrigin = false
  let found: string | undefined
  // A read that stopped at the bound ends mid-line: that last line is not a line.
  const lines = config.text.split(/\r?\n/)
  if (config.truncated) lines.pop()
  for (const raw of lines) {
    const line = raw.trim()
    // A trailing backslash joins the next line to this one, which this parser does not follow. Rather than guess where a logical
    // line ends, it gives up: on any such line before the origin section (it could hide the header, or fake one) and on any in
    // the section (it could continue the url). After the section has ended, such lines no longer matter.
    if (line.endsWith('\\') && (inOrigin || found === undefined)) return undefined
    if (line.startsWith('[')) {
      // The section that held the url has ended; a later one cannot change it (the first url wins). Without a url yet, go on:
      // git merges every `[remote "origin"]` section.
      if (found !== undefined) return found
      const section = parseSection(line)
      inOrigin = section !== undefined && section.name.toLowerCase() === 'remote' && section.subsection === 'origin'
      continue
    }
    if (!inOrigin || found !== undefined || isCommentStart(line.charAt(0))) continue
    const separator = line.indexOf('=')
    if (separator === -1 || line.slice(0, separator).trim().toLowerCase() !== 'url') continue
    const value = parseValue(line.slice(separator + 1))
    // The first url decides: one that cannot be read is no url, not a reason to try the next.
    if (value === undefined) return undefined
    if (value !== '') found = value
  }
  return found
}

/** What a read of a checkout's `origin` came to: a url, a confirmed absence, or no answer because the deadline passed first. */
export type OriginLookup =
  {readonly status: 'found'; readonly remote: string} | {readonly status: 'absent'} | {readonly status: 'timeout'}

const ABSENT: OriginLookup = {status: 'absent'}
const TIMEOUT: OriginLookup = {status: 'timeout'}

/**
 * The `origin` url of the checkout that holds `directory`: `.git` as a directory, or as a file naming a `gitdir` (a linked
 * worktree's `commondir` is followed for the config), found in `directory` or one of its parents. Every path is opened once and
 * read through that handle only if it is a regular file (see `probe`); a `.git` that is a symlink is not followed.
 *
 * It says how it ended, so the caller never has to guess from the clock: `found` with the url, `absent` when the files were
 * read and hold no origin (or could not be read at all), and `timeout` once `performance.now()` passes `deadline` before it
 * could tell. Never throws: a failure is `absent`.
 */
export async function lookupOriginRemote(
  directory: string,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<OriginLookup> {
  const expired = (): boolean => performance.now() > deadline
  try {
    let current = resolve(directory)
    for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
      if (expired()) return TIMEOUT
      const dotGit = await probe(join(current, '.git'), MAX_POINTER_BYTES)
      if (dotGit.kind === 'unreadable') return ABSENT
      if (dotGit.kind !== 'missing') {
        const gitDirectory =
          dotGit.kind === 'directory' ? join(current, '.git') : gitdirPointer(current, dotGit.content)
        if (gitDirectory === undefined) return ABSENT
        if (expired()) return TIMEOUT
        const configPath = await configPathOf(gitDirectory)
        if (configPath === undefined) return ABSENT
        if (expired()) return TIMEOUT
        const config = await readRegularFile(configPath, MAX_CONFIG_BYTES)
        if (config === undefined) return ABSENT
        if (expired()) return TIMEOUT
        const remote = originUrlOf(config)
        return remote === undefined ? ABSENT : {status: 'found', remote}
      }
      const parent = dirname(current)
      if (parent === current) return ABSENT
      current = parent
    }
    return ABSENT
  } catch {
    return ABSENT
  }
}

/** The url `lookupOriginRemote` found, or `undefined` for a confirmed absence and for running out of time alike. Never throws. */
export async function readOriginRemote(
  directory: string,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<string | undefined> {
  const lookup = await lookupOriginRemote(directory, deadline)
  return lookup.status === 'found' ? lookup.remote : undefined
}

/** How many directories a resolver remembers. A server sees a handful of projects; this only bounds a pathological run. */
const MAX_CACHED_DIRECTORIES = 256

/**
 * Directories to their repository slugs, discovered in the background and read without waiting.
 *
 * `prefetch` starts discovery for a directory (once: a confirmed answer, found or not, is kept; one that ran out of its budget is
 * not, and a later ask retries it once that read has settled and a short cooldown has passed) and returns at once. `peek` returns the slug if discovery has
 * already finished with one, and `undefined` otherwise: not started (it starts then), still running, over its budget, failed, or
 * no github.com origin. Nothing on the host's request path or the export path ever waits for either.
 */
export interface RepositoryResolver {
  readonly prefetch: (directory: string) => void
  readonly peek: (directory: string) => string | undefined
}

/** How a bounded piece of work ended: with its result (which may itself say it ran out of time), the timer first, or by failing. */
type Outcome<T> =
  {readonly status: 'done'; readonly value: T} | {readonly status: 'timeout'} | {readonly status: 'failed'}

/** `work`'s outcome: its result, or that `ms` passed first, or that it failed. A reader that never answers is a reader that ran out of time. */
async function within<T>(work: () => Promise<T>, ms: number): Promise<Outcome<T>> {
  return new Promise<Outcome<T>>(settle => {
    const timer = setTimeout(() => {
      settle({status: 'timeout'})
    }, ms)
    // The timer must never keep a process alive.
    timer.unref()
    Promise.resolve()
      .then(work)
      .then(
        value => {
          clearTimeout(timer)
          settle({status: 'done', value})
        },
        () => {
          clearTimeout(timer)
          settle({status: 'failed'})
        },
      )
  })
}

/**
 * How many directories are being looked up for real at once. Discovery runs on the runtime's shared file-work threads (four by
 * default, shared with everything else OpenCode does), and a read on a stalled mount holds one for as long as the mount stalls, so
 * it takes one at most. A directory asked for while the slot is taken is skipped, not queued.
 */
const MAX_LOOKUPS_IN_FLIGHT = 1

/**
 * How long a directory whose read ran out of time is left alone. Without it, a checkout that keeps stalling would take the one
 * slot again the moment its last read settled, and other uncached checkouts would never get a turn.
 */
export const TIMEOUT_COOLDOWN_MS = 30_000

export function createRepositoryResolver(
  options: {
    /**
     * Reads the origin of a directory's checkout and says how it ended. `deadline` is on `now`'s clock and is the one deadline the
     * resolver also holds the read to: a reader should answer `timeout` once it passes. Tests replace it; production reads the
     * checkout's git files.
     */
    readonly read?: (directory: string, deadline: number) => Promise<OriginLookup>
    readonly limit?: number
    /** The one overall budget for a directory. */
    readonly budgetMs?: number
    /** How long a directory whose read ran out of time is not asked again. */
    readonly cooldownMs?: number
    /** The clock deadlines and cooldowns are measured on, in milliseconds. Tests drive it; production uses `performance.now`. */
    readonly now?: () => number
  } = {},
): RepositoryResolver {
  const budgetMs = options.budgetMs ?? DISCOVERY_BUDGET_MS
  const cooldownMs = options.cooldownMs ?? TIMEOUT_COOLDOWN_MS
  const limit = options.limit ?? MAX_CACHED_DIRECTORIES
  const now = options.now ?? (() => performance.now())
  const read = options.read ?? (async (directory, deadline) => lookupOriginRemote(directory, deadline))
  const cache = new Map<string, {slug: string | undefined}>()
  /**
   * The directories whose read has not returned, whatever the cache says: an entry the cache forgot, or whose budget ran out,
   * still has a read on a thread. A slot is held until that read settles, never until its budget ends.
   */
  const running = new Set<string>()
  /** Directories whose read ran out of time, to when they may be tried again. Bounded like the cache; the oldest goes first. */
  const cooldowns = new Map<string, number>()

  const cooling = (directory: string): boolean => {
    const until = cooldowns.get(directory)
    if (until === undefined) return false
    if (now() < until) return true
    cooldowns.delete(directory)
    return false
  }

  const startCooldown = (directory: string): void => {
    cooldowns.delete(directory)
    if (cooldowns.size >= limit) {
      const oldest = cooldowns.keys().next()
      if (oldest.done !== true) cooldowns.delete(oldest.value)
    }
    cooldowns.set(directory, now() + cooldownMs)
  }

  const prefetch = (directory: string): void => {
    if (cache.has(directory) || running.has(directory) || running.size >= MAX_LOOKUPS_IN_FLIGHT || cooling(directory))
      return
    if (cache.size >= limit) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
    const entry: {slug: string | undefined} = {slug: undefined}
    cache.set(directory, entry)
    running.add(directory)
    const deadline = now() + budgetMs
    const started = Promise.resolve().then(async () => read(directory, deadline))
    const release = (): void => {
      running.delete(directory)
    }
    started.then(release, release)
    within(async () => started, budgetMs)
      .then(outcome => {
        // A reader that failed found nothing, and that is an answer: the directory stays unlabelled and is not read again.
        if (outcome.status === 'failed') return
        // The reader said, in so many words, that it ran out of time; or it never said, and the timer did. Either way there is
        // no answer: forget the directory so a later ask retries it, after the cooldown. The slot is held until the read settles,
        // so the retry never overlaps the read that ran out of time.
        if (outcome.status === 'timeout' || outcome.value.status === 'timeout') {
          if (cache.get(directory) === entry) cache.delete(directory)
          startCooldown(directory)
          return
        }
        // Found or confirmed absent: the answer is kept. The reader's result is trusted because it arrived before the timer: a
        // reader that is late reports `timeout` itself, and one that is later still loses to the timer above.
        if (outcome.value.status === 'found') entry.slug = slugFromRemote(outcome.value.remote)
      })
      .catch(() => {})
  }

  return {
    prefetch,
    peek: directory => {
      prefetch(directory)
      return cache.get(directory)?.slug
    },
  }
}
