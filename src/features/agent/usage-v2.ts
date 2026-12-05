import type {OwnershipLedger, TokenUsage} from '@fro-bot/runtime'
import {isShellLedgerKey} from '@fro-bot/runtime'

/**
 * Token, cost and model of a run on OpenCode V2.
 *
 * The V2 event mapper maps no usage event (`session.step.ended` carries `cost` and `tokens` per step, and
 * `session.usage.updated` is ephemeral, but neither is mapped), so the stream cannot fill the Action's usage fields.
 * `GET /api/session/:id` can: the session record carries cumulative `cost`, `tokens` and the `model` it runs. They are
 * cumulative for the session's whole life, so a continued session is read once before the first prompt (the baseline)
 * and the run reports the difference. A background child is its own session, started by this run, and is added to the
 * root's figures.
 *
 * Best-effort: a session that cannot be read leaves the figure out, and a run with nothing readable keeps the nulls it
 * has always reported when usage is unknown.
 */

type FetchRoute = (path: string, init?: RequestInit) => Promise<Response>

const READ_TIMEOUT_MS = 5_000

export interface SessionUsageV2 {
  readonly tokens: TokenUsage
  /** USD spent, or `null` when the record carries no readable cost. Unknown is never `0`: only a reported zero is. */
  readonly cost: number | null
  /** `<providerID>/<modelID>` of the session's model, when it has one. */
  readonly model: string | null
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * The usage a session record carries, or `null` when the record has no readable tokens. A missing or non-numeric cost
 * does not drop the tokens: it leaves `cost` `null` (unknown), which stays distinct from a reported `0`.
 */
export function parseSessionUsageV2(payload: unknown): SessionUsageV2 | null {
  const info = record(record(payload)?.data)
  const tokens = record(info?.tokens)
  const cache = record(tokens?.cache)
  const input = finite(tokens?.input)
  const output = finite(tokens?.output)
  const reasoning = finite(tokens?.reasoning)
  const cacheRead = finite(cache?.read)
  const cacheWrite = finite(cache?.write)
  const cost = finite(info?.cost)
  if (
    info === null ||
    input === null ||
    output === null ||
    reasoning === null ||
    cacheRead === null ||
    cacheWrite === null
  ) {
    return null
  }
  const model = record(info.model)
  const providerId = typeof model?.providerID === 'string' ? model.providerID : null
  const modelId = typeof model?.id === 'string' ? model.id : null
  return {
    tokens: {input, output, reasoning, cache: {read: cacheRead, write: cacheWrite}},
    cost,
    model: providerId !== null && modelId !== null ? `${providerId}/${modelId}` : null,
  }
}

/** One session's usage, or `null` on any failure. Never throws. */
export async function readSessionUsageV2(
  fetchRoute: FetchRoute,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionUsageV2 | null> {
  try {
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS)
    const response = await fetchRoute(`/api/session/${encodeURIComponent(sessionId)}`, {
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    return parseSessionUsageV2(await response.json())
  } catch {
    return null
  }
}

function subtract(total: SessionUsageV2, baseline: SessionUsageV2 | null): SessionUsageV2 {
  if (baseline === null) return total
  return {
    model: total.model,
    cost: total.cost === null || baseline.cost === null ? null : Math.max(0, total.cost - baseline.cost),
    tokens: {
      input: Math.max(0, total.tokens.input - baseline.tokens.input),
      output: Math.max(0, total.tokens.output - baseline.tokens.output),
      reasoning: Math.max(0, total.tokens.reasoning - baseline.tokens.reasoning),
      cache: {
        read: Math.max(0, total.tokens.cache.read - baseline.tokens.cache.read),
        write: Math.max(0, total.tokens.cache.write - baseline.tokens.cache.write),
      },
    },
  }
}

/** Sessions asked for per page of children. */
const CHILD_PAGE_SIZE = 100
/** Pages followed for one parent, and sessions visited in one tree, before the answer is called incomplete. */
const MAX_CHILD_PAGES = 20
const MAX_TREE_SESSIONS = 200

interface Descendants {
  readonly ids: readonly string[]
  readonly complete: boolean
}

/** One parent's direct children (`GET /api/session?parentID=`, all pages), or `null` when they could not all be read. */
async function listChildrenV2(
  fetchRoute: FetchRoute,
  parentId: string,
): Promise<readonly {readonly id: string; readonly created: number | null}[] | null> {
  const children: {readonly id: string; readonly created: number | null}[] = []
  let cursor: string | null = null
  try {
    for (let page = 0; page < MAX_CHILD_PAGES; page++) {
      const query = new URLSearchParams({parentID: parentId, limit: String(CHILD_PAGE_SIZE)})
      if (cursor !== null) query.set('cursor', cursor)
      const response = await fetchRoute(`/api/session?${query.toString()}`, {
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        return null
      }
      const body = record(await response.json())
      const data = body?.data
      if (!Array.isArray(data)) return null
      for (const entry of data) {
        const info = record(entry)
        // A session the server returned for another parent is not this tree's.
        if (typeof info?.id !== 'string' || info.parentID !== parentId) continue
        children.push({id: info.id, created: finite(record(info.time)?.created)})
      }
      const next = record(body?.cursor)?.next
      if (typeof next !== 'string') return children
      cursor = next
    }
    return null
  } catch {
    return null
  }
}

/**
 * Every session below `rootSessionId` that this invocation created, found through the server rather than through the
 * stream (a child whose adoption event the stream missed is in no ledger). A session is this invocation's when it is
 * tracked or was created at or after `since`; an older child of a continued session belongs to an earlier run and is
 * neither counted nor followed. `complete` is `false` when any list failed, a new session has no readable creation time,
 * or the tree is larger than the bound: the set is then a lower bound and the caller must not publish a total.
 */
async function discoverDescendantsV2(
  fetchRoute: FetchRoute,
  rootSessionId: string,
  since: number,
  tracked: ReadonlySet<string>,
): Promise<Descendants> {
  const found = new Set<string>()
  let frontier = [rootSessionId]
  while (frontier.length > 0) {
    const lists = await Promise.all(frontier.map(async parent => listChildrenV2(fetchRoute, parent)))
    const next: string[] = []
    for (const list of lists) {
      if (list === null) return {ids: [...found], complete: false}
      for (const child of list) {
        if (found.has(child.id) || child.id === rootSessionId) continue
        if (!tracked.has(child.id)) {
          // Without a creation time a new session cannot be told from an old one.
          if (child.created === null) return {ids: [...found], complete: false}
          if (child.created < since) continue
        }
        found.add(child.id)
        next.push(child.id)
        if (found.size > MAX_TREE_SESSIONS) return {ids: [...found], complete: false}
      }
    }
    frontier = next
  }
  return {ids: [...found], complete: true}
}

/** How long a read that must not hold anything up may take before it counts as unreadable. */
export const BOUNDED_USAGE_READ_MS = 2_000

/**
 * Start `read` now and settle within `ms`: its answer, or `null` when it fails or is still pending then. Never rejects and
 * holds no timer once settled, so the caller can leave it running and await it later.
 */
export async function readUsageWithin(read: () => Promise<RunUsageV2>, ms: number): Promise<RunUsageV2 | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms)
        timer.unref()
      }),
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export interface RunUsageV2 {
  readonly tokens: TokenUsage | null
  readonly cost: number | null
  readonly model: string | null
}

/**
 * The usage of this run: the root's growth since `baseline` plus every child session this invocation created: the ones
 * the ledger tracks, and any more the server lists below the root (`since` is the invocation's start). `null` figures when
 * the root cannot be read: a child's usage without the root's would be a misleading partial.
 *
 * `tokens` and `cost` are `null` (unknown) when a child could not be read at all, or the server's list of children could
 * not be read in full: its share is missing, so any sum would be a lower bound. `cost` is also `null` when any contributing cost is unreadable (a session without one, or a
 * baseline without one). `model` is the root's, as of the read: the last model the root session ran, whatever its
 * children used, and it is kept when the totals are not.
 */
export async function collectRunUsageV2(options: {
  readonly fetchRoute: FetchRoute
  readonly rootSessionId: string
  readonly baseline: SessionUsageV2 | null
  /** Epoch milliseconds this invocation started: children created earlier belong to an earlier run. */
  readonly since: number
  readonly ledger?: OwnershipLedger
}): Promise<RunUsageV2> {
  const {fetchRoute, rootSessionId, baseline, since, ledger} = options
  const root = await readSessionUsageV2(fetchRoute, rootSessionId)
  if (root === null) return {tokens: null, cost: null, model: null}

  const tracked = new Set(
    (ledger?.snapshot() ?? []).flatMap(entry => (isShellLedgerKey(entry.sessionId) ? [] : [entry.sessionId])),
  )
  tracked.delete(rootSessionId)
  const discovered = await discoverDescendantsV2(fetchRoute, rootSessionId, since, tracked)
  const childIds = [...new Set([...tracked, ...discovered.ids])]
  const children = await Promise.all(childIds.map(async id => readSessionUsageV2(fetchRoute, id)))

  let {tokens, cost} = subtract(root, baseline)
  let childUnreadable = !discovered.complete
  for (const child of children) {
    if (child === null) {
      childUnreadable = true
      continue
    }
    tokens = {
      input: tokens.input + child.tokens.input,
      output: tokens.output + child.tokens.output,
      reasoning: tokens.reasoning + child.tokens.reasoning,
      cache: {read: tokens.cache.read + child.tokens.cache.read, write: tokens.cache.write + child.tokens.cache.write},
    }
    cost = cost === null || child.cost === null ? null : cost + child.cost
  }
  return childUnreadable ? {tokens: null, cost: null, model: root.model} : {tokens, cost, model: root.model}
}

/**
 * Two attempts' settled usage as one: tokens summed, cost summed. Unknown when either attempt's totals are (`first` is
 * `null` when it could not be read), never a lower bound. `model` is the later attempt's own, and `null` when it has
 * none: the first attempt's session is archived and its model is never published as the run's.
 */
export function combineRunUsageV2(first: RunUsageV2 | null, second: RunUsageV2): RunUsageV2 {
  if (first?.tokens == null || second.tokens == null) return {tokens: null, cost: null, model: second.model}
  return {
    tokens: {
      input: first.tokens.input + second.tokens.input,
      output: first.tokens.output + second.tokens.output,
      reasoning: first.tokens.reasoning + second.tokens.reasoning,
      cache: {
        read: first.tokens.cache.read + second.tokens.cache.read,
        write: first.tokens.cache.write + second.tokens.cache.write,
      },
    },
    cost: first.cost === null || second.cost === null ? null : first.cost + second.cost,
    model: second.model,
  }
}
