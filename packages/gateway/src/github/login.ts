/**
 * The GitHub account a run's `gh` and `git` act as: the owner of the gateway's `FRO_BOT_PAT`, the token an Action
 * dispatch runs with. The GitHub App (app-client.ts) stays what clones, updates and dispatches.
 */

import type {GatewayLogger} from '../discord/client.js'
import type {GithubLogin} from '../workspace-api/types.js'

/** `rejected`: GitHub refused the token. `unreachable`: it could not be checked this time. */
export type GithubAccess =
  {readonly kind: 'ready'; readonly login: GithubLogin} | {readonly kind: 'rejected' | 'unreachable'}

/** What the thread is told when a task runs without the access the operator configured. */
export const GITHUB_ACCESS_OFF_NOTICES = {
  rejected:
    'GitHub access is off for this task: GitHub rejected the gateway’s `FRO_BOT_PAT`. The operator needs to replace it.',
  unreachable:
    'GitHub access is off for this task: the gateway could not check its `FRO_BOT_PAT` with GitHub. The next task checks again.',
} as const

const LOOKUP_TIMEOUT_MS = 10_000

/**
 * Looks up the token's own account, once: a success is kept for the life of the process (the secret is read at startup),
 * a failure is looked up again by the next task. The token is never logged.
 */
export function createGithubAccess(options: {
  readonly token: string
  readonly logger: GatewayLogger
  readonly fetch?: typeof fetch
}): () => Promise<GithubAccess> {
  const {token, logger, fetch: request = fetch} = options
  let found: GithubAccess | undefined

  const lookUp = async (): Promise<GithubAccess> => {
    let status: number | undefined
    try {
      const response = await request('https://api.github.com/user', {
        headers: {authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'fro-bot'},
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      })
      status = response.status
      if (response.ok) {
        const {login, id} = (await response.json()) as {login?: unknown; id?: unknown}
        if (typeof login === 'string' && typeof id === 'number') {
          return {kind: 'ready', login: {token, login, id}}
        }
      }
    } catch {
      // The error could quote the request's headers, so only the status is logged.
    }
    logger.error({status}, 'github-login: cannot use FRO_BOT_PAT; this task runs without GitHub access')
    return {kind: status === 401 ? 'rejected' : 'unreachable'}
  }

  return async () => {
    if (found !== undefined) return found
    const access = await lookUp()
    if (access.kind === 'ready') found = access
    return access
  }
}
