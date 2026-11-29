/**
 * The Action's release version, for the lifecycle trace's `service.version` and `langfuse.release`: read from the repo-root
 * `package.json` beside `dist/`. Release tags carry the real version there; `main` carries `0.0.0-development`, which is not a
 * release and is dropped. Any problem leaves the version unset.
 */

import {readFileSync} from 'node:fs'

/** `value` when it is a plain `X.Y.Z` release version, else `undefined`. */
export function parseActionVersion(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value) && value !== '0.0.0' ? value : undefined
}

/** The release version in `package.json` at `url` (default: the repo root, one level up from `dist/`), or `undefined`. */
export function readActionVersion(url: URL = new URL('../package.json', import.meta.url)): string | undefined {
  try {
    const {version} = JSON.parse(readFileSync(url, 'utf8')) as {readonly version?: unknown}
    return parseActionVersion(version)
  } catch {
    return undefined
  }
}
