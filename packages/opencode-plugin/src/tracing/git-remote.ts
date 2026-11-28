/**
 * The repository a local session works in, as the `owner/repo` of its checkout's `origin` remote on github.com.
 *
 * A DECLARED label, never an input to anything: a checkout can point `origin` anywhere, so only a validated slug is ever
 * returned, and it is exported through the same scrub as every other attribute. It is read with `node:fs` alone (no `git`
 * process, no network), off the host's request path, and every failure leaves it unset.
 */

import {Buffer} from 'node:buffer'
import {closeSync, fstatSync, openSync, readSync, statSync} from 'node:fs'
import {dirname, isAbsolute, join, resolve} from 'node:path'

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

interface Bounded {
  readonly text: string
  /** The file had more than the bound: `text` ends mid-line. */
  readonly truncated: boolean
}

/** The first `limit` bytes of a file as text, or `undefined` when it cannot be read. Never throws. */
function readBounded(path: string, limit: number): Bounded | undefined {
  let descriptor: number | undefined
  try {
    descriptor = openSync(path, 'r')
    if (!fstatSync(descriptor).isFile()) return undefined
    // One byte more than the bound says whether there was more.
    const buffer = Buffer.alloc(limit + 1)
    const read = readSync(descriptor, buffer, 0, limit + 1, 0)
    return {text: buffer.toString('utf8', 0, Math.min(read, limit)), truncated: read > limit}
  } catch {
    return undefined
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // Nothing more can be done with a descriptor that will not close.
      }
    }
  }
}

type Entry = 'directory' | 'file' | 'missing' | 'unreadable'

function entryAt(path: string): Entry {
  try {
    const stats = statSync(path)
    return stats.isDirectory() ? 'directory' : stats.isFile() ? 'file' : 'unreadable'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'
  }
}

/** A path a git file names, resolved against the directory of that file when it is relative. */
const resolveFrom = (base: string, path: string): string => (isAbsolute(path) ? path : resolve(base, path))

/** The directory git keeps a checkout's own files in: `.git` itself, or the `gitdir:` a `.git` file points at. */
function gitDirectoryOf(checkout: string): string | undefined {
  const dotGit = join(checkout, '.git')
  const kind = entryAt(dotGit)
  if (kind === 'directory') return dotGit
  if (kind !== 'file') return undefined
  const text = readBounded(dotGit, MAX_POINTER_BYTES)?.text ?? ''
  const pointer = text
    .split(/\r?\n/)
    .find(line => line.startsWith('gitdir:'))
    ?.slice('gitdir:'.length)
    .trim()
  return pointer === undefined || pointer === '' ? undefined : resolveFrom(checkout, pointer)
}

/** Where the `config` of a git directory lives: a linked worktree's `commondir` names the main one, relative to it. */
function configPathOf(gitDirectory: string): string {
  const common = readBounded(join(gitDirectory, 'commondir'), MAX_POINTER_BYTES)?.text.trim()
  return join(common === undefined || common === '' ? gitDirectory : resolveFrom(gitDirectory, common), 'config')
}

/** The first `url` of the `[remote "origin"]` section of a git config's text, or `undefined`. */
function originUrlOf(config: Bounded): string | undefined {
  let inOrigin = false
  // A read that stopped at the bound ends mid-line: that last line is not a line.
  const lines = config.text.split(/\r?\n/)
  if (config.truncated) lines.pop()
  for (const raw of lines) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      inOrigin = /^\[remote[\t ]+"origin"\]$/i.test(line)
      continue
    }
    if (!inOrigin) continue
    const separator = line.indexOf('=')
    if (separator === -1 || line.slice(0, separator).trim().toLowerCase() !== 'url') continue
    const value = line.slice(separator + 1).trim()
    if (value !== '') return value
  }
  return undefined
}

/**
 * The `origin` url of the checkout that holds `directory`: `.git` as a directory, or as a file naming a `gitdir` (a linked
 * worktree's `commondir` is followed for the config), found in `directory` or one of its parents. `undefined` for anything else,
 * and for any failure: this never throws.
 */
export function readOriginRemote(directory: string): string | undefined {
  try {
    let current = resolve(directory)
    for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
      const dotGit = entryAt(join(current, '.git'))
      if (dotGit === 'unreadable') return undefined
      if (dotGit !== 'missing') {
        const gitDirectory = gitDirectoryOf(current)
        if (gitDirectory === undefined) return undefined
        const config = readBounded(configPathOf(gitDirectory), MAX_CONFIG_BYTES)
        return config === undefined ? undefined : originUrlOf(config)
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
 * A directory to its repository slug, read once per directory (the answer, found or not, is kept) and never on the host's
 * request path: callers ask when a span is exported. A reader that throws is an unset value. The oldest directory goes first.
 */
export function createRepositoryResolver(
  read: (directory: string) => string | undefined = readOriginRemote,
  limit: number = MAX_CACHED_DIRECTORIES,
): (directory: string) => string | undefined {
  const cache = new Map<string, string | undefined>()
  return directory => {
    if (cache.has(directory)) return cache.get(directory)
    let slug: string | undefined
    try {
      const remote = read(directory)
      slug = remote === undefined ? undefined : slugFromRemote(remote)
    } catch {
      slug = undefined
    }
    if (cache.size >= limit) {
      const oldest = cache.keys().next()
      if (oldest.done !== true) cache.delete(oldest.value)
    }
    cache.set(directory, slug)
    return slug
  }
}
