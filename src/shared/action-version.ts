/**
 * The Action's own release version, for the lifecycle trace's `service.version` and `langfuse.release`.
 *
 * It is read at run time from the repo-root `package.json` shipped beside `dist/`. On a release tag that file holds the real
 * version (`@semantic-release/git` commits it); on `main` it holds `0.0.0-development`, which names no release and is dropped.
 * The version is never baked into `dist/` (a release would then change a hashed chunk) and never read from the runner's
 * environment (a caller's workflow must not be able to set what the Action reports about itself).
 *
 * The read is fail-soft: tracing metadata must never throw or delay a run, so any problem leaves the version unset.
 */

import {Buffer} from 'node:buffer'
import {closeSync, fstatSync, openSync, readSync} from 'node:fs'
import {fileURLToPath} from 'node:url'

const NUMERIC = String.raw`0|[1-9]\d*`
const PRERELEASE_IDENTIFIER = String.raw`${NUMERIC}|\d*[a-z-][\da-z-]*`
const BUILD_IDENTIFIER = String.raw`[\da-z-]+`

/** Semantic Versioning 2.0.0 in full (no leading zeros in a number, no empty identifier), and nothing else: it ends up as an attribute value. */
const VERSION = new RegExp(
  String.raw`^(?:${NUMERIC})\.(?:${NUMERIC})\.(?:${NUMERIC})` +
    String.raw`(?:-(?:${PRERELEASE_IDENTIFIER})(?:\.(?:${PRERELEASE_IDENTIFIER}))*)?` +
    String.raw`(?:\+${BUILD_IDENTIFIER}(?:\.${BUILD_IDENTIFIER})*)?$`,
  'i',
)
const MAX_VERSION_CHARS = 64

/** `value` when it is a bounded semantic version, else `undefined`. */
export function parseActionVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_VERSION_CHARS && VERSION.test(value) ? value : undefined
}

/** What `package.json` holds between releases: not a release, so not a version to report. */
const DEVELOPMENT_VERSION = '0.0.0-development'

/** A `package.json` is a few KiB; anything bigger is not the file this expects and is not read further. */
const MAX_PACKAGE_JSON_BYTES = 64 * 1024

/**
 * Where the repo-root `package.json` is, from the module that holds this code: one level up from `dist/` (the bundle, where the
 * Action runs), two from `src/shared/` (tests and `tsx`). `main.js`, `post.js` and every shared chunk sit directly in `dist/`.
 */
const DEFAULT_PACKAGE_JSON_URLS: readonly URL[] = [
  new URL('../package.json', import.meta.url),
  new URL('../../package.json', import.meta.url),
]

/** The workspace root's package name: a `package.json` that is not this one is some other file and is ignored. */
const ROOT_PACKAGE_NAME = '@fro-bot/agent-workspace'

/** The file's text, or `undefined` for a file that is missing, unreadable, not a regular file, or over the bound. */
function readBoundedFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const stats = fstatSync(fd)
    if (!stats.isFile() || stats.size > MAX_PACKAGE_JSON_BYTES) return undefined
    // One byte over the bound: a file that grew since `fstat` is caught here, and a full buffer means "too big".
    const buffer = Buffer.allocUnsafe(MAX_PACKAGE_JSON_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
      const read = readSync(fd, buffer, length, buffer.length - length, null)
      if (read === 0) break
      length += read
    }
    return length > MAX_PACKAGE_JSON_BYTES ? undefined : buffer.toString('utf8', 0, length)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Nothing to do: the descriptor is gone either way.
      }
    }
  }
}

/** The release version in one `package.json`'s text, or `undefined` for anything else (bad JSON, other package, dev version). */
function versionFromPackageJson(text: string): {readonly isRootPackage: boolean; readonly version: string | undefined} {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null) return {isRootPackage: false, version: undefined}
    const {name, version} = parsed as {readonly name?: unknown; readonly version?: unknown}
    if (name !== ROOT_PACKAGE_NAME) return {isRootPackage: false, version: undefined}
    const semver = parseActionVersion(version)
    return {isRootPackage: true, version: semver === DEVELOPMENT_VERSION ? undefined : semver}
  } catch {
    return {isRootPackage: false, version: undefined}
  }
}

/**
 * The Action's release version, or `undefined` when there is none to report: no readable root `package.json`, a file that is not
 * a small regular file, invalid JSON, a version that is not Semantic Versioning, or the `0.0.0-development` placeholder.
 * Never throws. `candidates` is for tests.
 */
export function readActionVersion(candidates: readonly URL[] = DEFAULT_PACKAGE_JSON_URLS): string | undefined {
  for (const candidate of candidates) {
    try {
      const text = readBoundedFile(fileURLToPath(candidate))
      if (text === undefined) continue
      const found = versionFromPackageJson(text)
      if (found.isRootPackage) return found.version
    } catch {
      // A candidate that cannot be turned into a path is as good as a missing one.
    }
  }
  return undefined
}
