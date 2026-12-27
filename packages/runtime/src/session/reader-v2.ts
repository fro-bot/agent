import type {SessionClientV2, SessionListQueryV2} from './backend-v2.js'

type FetchRoute = (path: string, init?: RequestInit) => Promise<Response>

const ROUTE_TIMEOUT_MS = 15_000

class HttpStatusError extends Error {
  readonly status: number
  constructor(status: number) {
    super(`http ${status}`)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

async function readJson(fetchRoute: FetchRoute, path: string): Promise<unknown> {
  const response = await fetchRoute(path, {signal: AbortSignal.timeout(ROUTE_TIMEOUT_MS)})
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new HttpStatusError(response.status)
  }
  return response.json()
}

function listQueryString(query: SessionListQueryV2): string {
  const params = new URLSearchParams()
  if (query.directory !== undefined) params.set('directory', query.directory)
  if (query.limit !== undefined) params.set('limit', String(query.limit))
  if (query.cursor !== undefined) params.set('cursor', query.cursor)
  if (query.order !== undefined) params.set('order', query.order)
  if (query.parentID !== undefined) params.set('parentID', query.parentID === null ? 'null' : query.parentID)
  if (query.archived !== undefined) params.set('archived', query.archived ? 'true' : 'false')
  return params.toString()
}

/** `SessionClientV2` over the server handle's authenticated fetch (`path` is relative to the server URL). */
export function createSessionReaderV2(fetchRoute: FetchRoute): SessionClientV2 {
  return {
    list: async query => readJson(fetchRoute, `/api/session?${listQueryString(query)}`),
    get: async sessionId => {
      try {
        return await readJson(fetchRoute, `/api/session/${encodeURIComponent(sessionId)}`)
      } catch (error) {
        if (error instanceof HttpStatusError && error.status === 404) return null
        throw error
      }
    },
    messages: async sessionId => readJson(fetchRoute, `/api/session/${encodeURIComponent(sessionId)}/context`),
  }
}
