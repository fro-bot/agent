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
import {lstat, open, type FileHandle} from 'node:fs/promises'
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
/** The one budget discovery has for a directory, all of it. Past it the answer is "none". */
export const DISCOVERY_BUDGET_MS = 250

// `O_NONBLOCK` and `O_NOFOLLOW` do not exist on every platform; a missing one is no flag.
const NONBLOCKING = Number(constants.O_NONBLOCK) || 0
const NO_FOLLOW = Number(constants.O_NOFOLLOW) || 0

interface Bounded {
  readonly text: string
  /** The file had more than the bound: `text` ends mid-line. */
  readonly truncated: boolean
}

type StatPath = (path: string) => Promise<{isFile: () => boolean; dev: number | bigint; ino: number | bigint}>

/**
 * The first `limit` bytes of a REGULAR file as text, or `undefined`: a missing file, a symlink, a directory, a named pipe or
 * any other kind of file, a failure of any step. Never throws, and never waits on a file that is not a plain file.
 *
 * A path is `lstat`ed first, and anything that is not a regular file is refused without being opened: opening a named pipe for
 * reading waits for a writer, and each such wait would hold one of the few threads the runtime does file work on, for as long as
 * the pipe lives. The open is `O_NONBLOCK` as well, and the handle's own `fstat` must say regular file and name the same file the
 * `lstat` did, so a path swapped for a pipe between the two steps is refused too, still without waiting.
 */
export async function readRegularFile(
  path: string,
  limit: number,
  statPath: StatPath = lstat,
): Promise<Bounded | undefined> {
  let handle: FileHandle | undefined
  try {
    const before = await statPath(path)
    if (!before.isFile()) return undefined
    handle = await open(path, constants.O_RDONLY | NONBLOCKING | NO_FOLLOW)
    const after = await handle.stat()
    if (!after.isFile() || after.ino !== before.ino || after.dev !== before.dev) return undefined
    // One byte more than the bound says whether there was more.
    const buffer = Buffer.alloc(limit + 1)
    const {bytesRead} = await handle.read(buffer, 0, limit + 1, 0)
    return {text: buffer.toString('utf8', 0, Math.min(bytesRead, limit)), truncated: bytesRead > limit}
  } catch {
    return undefined
  } finally {
    try {
      await handle?.close()
    } catch {
      // Nothing more can be done with a descriptor that will not close.
    }
  }
}

type Entry = 'directory' | 'file' | 'missing' | 'unreadable'

/** What a path is, without following a link: a symlink is `unreadable`, not whatever it points at. */
async function entryAt(path: string): Promise<Entry> {
  try {
    const stats = await lstat(path)
    return stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'unreadable'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
  }
}

/** A path a git file names, resolved against the directory of that file when it is relative. */
const resolveFrom = (base: string, path: string): string => (isAbsolute(path) ? path : resolve(base, path))

/** The directory git keeps a checkout's own files in: `.git` itself, or the `gitdir:` a `.git` file points at. */
async function gitDirectoryOf(checkout: string, kind: 'directory' | 'file'): Promise<string | undefined> {
  const dotGit = join(checkout, '.git')
  if (kind === 'directory') return dotGit
  const text = (await readRegularFile(dotGit, MAX_POINTER_BYTES))?.text ?? ''
  const pointer = text
    .split(/\r?\n/)
    .find(line => line.startsWith('gitdir:'))
    ?.slice('gitdir:'.length)
    .trim()
  return pointer === undefined || pointer === '' ? undefined : resolveFrom(checkout, pointer)
}

/**
 * Where the `config` of a git directory lives: a linked worktree's `commondir` names the main one, relative to it. A `commondir`
 * that exists but cannot be read as a regular file (a named pipe, a link, a directory) leaves the config's place unknown, and the
 * answer is `undefined`: the git directory's own `config` is not the one git would use.
 */
async function configPathOf(gitDirectory: string): Promise<string | undefined> {
  const commondir = join(gitDirectory, 'commondir')
  const kind = await entryAt(commondir)
  if (kind === 'missing') return join(gitDirectory, 'config')
  if (kind !== 'file') return undefined
  const common = (await readRegularFile(commondir, MAX_POINTER_BYTES))?.text.trim()
  return common === undefined || common === '' ? undefined : join(resolveFrom(gitDirectory, common), 'config')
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
 * The first `url` of the `[remote "origin"]` section of a git config's text, or `undefined`. Section names are case-insensitive
 * and subsection names are not, as in git: `[REMOTE "origin"]` is origin and `[remote "Origin"]` is not.
 */
function originUrlOf(config: Bounded): string | undefined {
  let inOrigin = false
  // A read that stopped at the bound ends mid-line: that last line is not a line.
  const lines = config.text.split(/\r?\n/)
  if (config.truncated) lines.pop()
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      const section = parseSection(line)
      inOrigin = section !== undefined && section.name.toLowerCase() === 'remote' && section.subsection === 'origin'
      continue
    }
    if (!inOrigin || isCommentStart(line.charAt(0))) continue
    const separator = line.indexOf('=')
    if (separator === -1 || line.slice(0, separator).trim().toLowerCase() !== 'url') continue
    const value = parseValue(line.slice(separator + 1))
    // The first url decides: one that cannot be read is no url, not a reason to try the next.
    if (value === undefined) return undefined
    if (value !== '') return value
  }
  return undefined
}

/**
 * The `origin` url of the checkout that holds `directory`: `.git` as a directory, or as a file naming a `gitdir` (a linked
 * worktree's `commondir` is followed for the config), found in `directory` or one of its parents. `undefined` for anything else,
 * and for any failure: this never throws. Every path is checked with `lstat` and read only as a regular file (see
 * `readRegularFile`); a `.git` that is a symlink is not followed. It stops, with no answer, once `performance.now()` passes
 * `deadline`.
 */
export async function readOriginRemote(
  directory: string,
  deadline: number = Number.POSITIVE_INFINITY,
): Promise<string | undefined> {
  const expired = (): boolean => performance.now() > deadline
  try {
    let current = resolve(directory)
    for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
      if (expired()) return undefined
      const dotGit = await entryAt(join(current, '.git'))
      if (dotGit === 'unreadable') return undefined
      if (dotGit !== 'missing') {
        const gitDirectory = await gitDirectoryOf(current, dotGit)
        if (gitDirectory === undefined || expired()) return undefined
        const configPath = await configPathOf(gitDirectory)
        if (configPath === undefined || expired()) return undefined
        const config = await readRegularFile(configPath, MAX_CONFIG_BYTES)
        return config === undefined || expired() ? undefined : originUrlOf(config)
      }
      const parent = dirname(current)
      if (parent === current) return undefined
      current = parent
    }
    return undefined
  } catch {
    return undefined
  }
}

/** How many directories a resolver remembers. A server sees a handful of projects; this only bounds a pathological run. */
const MAX_CACHED_DIRECTORIES = 256

/**
 * Directories to their repository slugs, discovered in the background and read without waiting.
 *
 * `prefetch` starts discovery for a directory (once: the answer, found or not, is kept) and returns at once. `peek` returns the
 * slug if discovery has already finished with one, and `undefined` otherwise: not started (it starts then), still running, over
 * its budget, failed, or no github.com origin. Nothing on the host's request path or the export path ever waits for either.
 */
export interface RepositoryResolver {
  readonly prefetch: (directory: string) => void
  readonly peek: (directory: string) => string | undefined
}

/** `work`'s result, or `undefined` once `ms` have passed or it has failed: a reader that never answers is a reader that found nothing. */
async function within<T>(work: () => Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise<T | undefined>(settle => {
    const timer = setTimeout(() => {
      settle(undefined)
    }, ms)
    // The timer must never keep a process alive.
    timer.unref()
    Promise.resolve()
      .then(work)
      .then(
        value => {
          clearTimeout(timer)
          settle(value)
        },
        () => {
          clearTimeout(timer)
          settle(undefined)
        },
      )
  })
}

export function createRepositoryResolver(
  options: {
    /** The origin url of a directory's checkout. Tests replace it; production reads the checkout's git files. */
    readonly read?: (directory: string) => Promise<string | undefined>
    readonly limit?: number
    /** The one overall budget for a directory. */
    readonly budgetMs?: number
  } = {},
): RepositoryResolver {
  const budgetMs = options.budgetMs ?? DISCOVERY_BUDGET_MS
  const limit = options.limit ?? MAX_CACHED_DIRECTORIES
  const read = options.read ?? (async directory => readOriginRemote(directory, performance.now() + budgetMs))
  const cache = new Map<string, {slug: string | undefined}>()

  const prefetch = (directory: string): void => {
    if (cache.has(directory)) return
    if (cache.size >= limit) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
    const entry: {slug: string | undefined} = {slug: undefined}
    cache.set(directory, entry)
    within(async () => read(directory), budgetMs)
      .then(remote => {
        // Set only while the budget holds: a timed-out read never reaches here with a value.
        entry.slug = remote === undefined ? undefined : slugFromRemote(remote)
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
