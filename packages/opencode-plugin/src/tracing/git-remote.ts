/**
 * The repository a local session works in, as the `owner/repo` of its checkout's `origin` remote on github.com.
 *
 * A DECLARED label, never an input to anything: a checkout can point `origin` anywhere, so only a validated slug is ever
 * DECLARE (read with `node:fs` alone: no `git` process, no network, no resolving of includes or url rewrites), so it
 * is not a verified identity and not Git's effective url. Reading is synchronous, so the answer is final the first time it is
 * asked: a session knows its repository before its first span can export. Every failure leaves the label unset.
 */

import {Buffer} from 'node:buffer'
import {closeSync, constants, fstatSync, openSync, readSync, realpathSync} from 'node:fs'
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

/** The most of a git config read. A config that has more is not read at all: a url past the bound is not guessed at. */
const MAX_CONFIG_BYTES = 64 * 1024
/** A `.git` pointer file or `commondir` is a path. */
const MAX_POINTER_BYTES = 4 * 1024
/** How many parent directories are tried for a `.git`. A session may start in a subdirectory of its checkout. */
const MAX_PARENTS = 32

// `O_NONBLOCK` and `O_NOFOLLOW` do not exist on every platform. Without both, a named pipe could hold the process for as long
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

/** What a path turned out to be, decided on ONE open descriptor: there is no check of the path by name before the open. */
type Probe =
  | {readonly kind: 'missing'}
  | {readonly kind: 'unreadable'}
  | {readonly kind: 'directory'}
  | {readonly kind: 'file'; readonly content: Bounded}

/** The first `limit` bytes of the open file behind `descriptor`, and whether it had more. Asks for at most `limit + 1` bytes in all. */
function readBounded(descriptor: number, limit: number): Bounded {
  // One byte more than the bound says whether there was more.
  const buffer = Buffer.alloc(limit + 1)
  let total = 0
  while (total <= limit) {
    const count = readSync(descriptor, buffer, total, limit + 1 - total, total)
    if (count === 0) break
    total += count
  }
  return {text: buffer.toString('utf8', 0, Math.min(total, limit)), truncated: total > limit}
}

/**
 * Opens `path` once and says what it is, reading it only if it is a regular file (the first `limit` bytes).
 *
 * The open is `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`: a named pipe opens at once instead of waiting for a writer (a wait would hold
 * the whole process, since this is synchronous, for as long as the pipe lives), and a symlink is refused, so nothing but the
 * path's own file is ever read. The kind comes from `fstat` of the descriptor, never from a look at the path before the open, so
 * there is no gap for the path to change in: a pipe, a directory or any other kind of file is closed unread. A missing path is
 * `missing`; every other failure is `unreadable`. The descriptor is always closed. Never throws.
 */
function probe(path: string, limit: number): Probe {
  let descriptor: number | undefined
  try {
    const flags = safeOpenFlags()
    if (flags === undefined) return {kind: 'unreadable'}
    descriptor = openSync(path, flags)
    const stats = fstatSync(descriptor)
    if (stats.isDirectory()) return {kind: 'directory'}
    if (!stats.isFile()) return {kind: 'unreadable'}
    return {kind: 'file', content: readBounded(descriptor, limit)}
  } catch (error) {
    return {kind: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'}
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

/** The first `limit` bytes of a REGULAR file as text, or `undefined` for anything else or any failure. Never throws, never waits on a pipe. */
export function readRegularFile(path: string, limit: number): Bounded | undefined {
  const found = probe(path, limit)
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
function configPathOf(gitDirectory: string): string | undefined {
  const found = probe(join(gitDirectory, 'commondir'), MAX_POINTER_BYTES)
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
 * Synchronous, and so final: the answer is the answer the first time it is asked. Every path is opened once and read through that
 * handle only if it is a regular file (see `probe`); a `.git` that is a symlink is not followed, and the starting directory is
 * resolved to its physical path first, so `..` and links in it cannot lead somewhere else. Any failure is `undefined`. Never throws.
 */
export function readOriginRemote(directory: string): string | undefined {
  if (safeOpenFlags() === undefined) return undefined
  try {
    let current: string
    try {
      current = realpathSync.native(resolve(directory))
    } catch {
      return undefined
    }
    for (let depth = 0; depth <= MAX_PARENTS; depth += 1) {
      const dotGit = probe(join(current, '.git'), MAX_POINTER_BYTES)
      if (dotGit.kind === 'unreadable') return undefined
      if (dotGit.kind !== 'missing') {
        const gitDirectory =
          dotGit.kind === 'directory' ? join(current, '.git') : gitdirPointer(current, dotGit.content)
        if (gitDirectory === undefined) return undefined
        const configPath = configPathOf(gitDirectory)
        if (configPath === undefined) return undefined
        const config = probe(configPath, MAX_CONFIG_BYTES)
        return config.kind === 'file' ? originUrlOf(config.content) : undefined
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

export interface RepositoryDiscovery {
  /**
   * The `owner/repo` of the github.com `origin` the checkout holding `directory` declares, read now, or `undefined` for no
   * repository (no checkout, no github.com origin, or any read error). Never throws. Nothing is cached here: every call reads the
   * checkout again.
   */
  readonly discover: (directory: string) => string | undefined
}

export function createRepositoryDiscovery(
  options: {
    /** How a directory is read. Tests replace it; production reads the checkout's git files. */
    readonly read?: (directory: string) => string | undefined
  } = {},
): RepositoryDiscovery {
  const read = options.read ?? readOriginRemote
  return {
    discover: directory => {
      try {
        const url = read(directory)
        return url === undefined ? undefined : slugFromRemote(url)
      } catch {
        return undefined
      }
    },
  }
}
