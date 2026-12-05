import {createOwnershipLedger, shellLedgerKey} from '@fro-bot/runtime'
import {describe, expect, it, vi} from 'vitest'
import {collectRunUsageV2, parseSessionUsageV2, readSessionUsageV2, type UsageSource} from './usage-v2.js'

function sessionRecord(input: number, cost: number, model: {providerID: string; id: string} | null = null) {
  return {
    data: {
      id: 'ses',
      cost,
      tokens: {input, output: input / 2, reasoning: 1, cache: {read: 10, write: 5}},
      ...(model === null ? {} : {model}),
    },
  }
}

interface ListedChild {
  readonly id: string
  /** `time.created` in epoch milliseconds; `undefined` leaves it out. */
  readonly created?: number
}

/**
 * A server answering `GET /api/session/:id` from `records` and `GET /api/session?parentID=` from `children` (an empty
 * list for a parent it has none for; `'fail'` answers 500). Pages of one child each when `pageSize` is 1.
 */
function routeOf(records: Record<string, unknown>, children: Record<string, readonly ListedChild[] | 'fail'> = {}) {
  return vi.fn(async (path: string) => {
    if (path.startsWith('/api/session?')) {
      const query = new URLSearchParams(path.slice('/api/session?'.length))
      const parent = query.get('parentID') ?? ''
      const listed = children[parent] ?? []
      if (listed === 'fail') return new Response(null, {status: 500})
      const start = Number(query.get('cursor') ?? 0)
      const page = listed.slice(start, start + 1)
      const next = start + 1 < listed.length ? String(start + 1) : undefined
      return new Response(
        JSON.stringify({
          data: page.map(child => ({
            id: child.id,
            parentID: parent,
            ...(child.created === undefined ? {} : {time: {created: child.created}}),
          })),
          cursor: next === undefined ? {} : {next},
        }),
        {status: 200},
      )
    }
    const id = decodeURIComponent(path.replace('/api/session/', ''))
    return id in records ? new Response(JSON.stringify(records[id]), {status: 200}) : new Response(null, {status: 404})
  })
}

/** One invocation's tree rooted at `ses_root` (a fresh session started at t=1000 unless said otherwise). */
async function collect(options: {
  readonly fetchRoute: ReturnType<typeof routeOf>
  readonly baseline?: ReturnType<typeof parseSessionUsageV2>
  readonly ledger?: ReturnType<typeof createOwnershipLedger>
  readonly sources?: readonly UsageSource[]
  readonly signal?: AbortSignal
}) {
  const sources = options.sources ?? [
    {rootSessionId: 'ses_root', baseline: options.baseline ?? null, since: 1_000, vouched: true},
  ]
  return collectRunUsageV2({
    fetchRoute: options.fetchRoute,
    sources,
    signal: options.signal ?? new AbortController().signal,
    ...(options.ledger === undefined ? {} : {ledger: options.ledger}),
  })
}

describe('parseSessionUsageV2', () => {
  it('reads cumulative tokens, cost and the model from a V2 session record', () => {
    // #given / #when
    const usage = parseSessionUsageV2(sessionRecord(100, 0.25, {providerID: 'anthropic', id: 'claude-x'}))

    // #then
    expect(usage).toEqual({
      tokens: {input: 100, output: 50, reasoning: 1, cache: {read: 10, write: 5}},
      cost: 0.25,
      model: 'anthropic/claude-x',
    })
  })

  it('reads a record with no model as a null model, and a record with no usage as nothing', () => {
    // #given / #when / #then
    expect(parseSessionUsageV2(sessionRecord(1, 0))?.model).toBeNull()
    expect(parseSessionUsageV2({data: {id: 'ses'}})).toBeNull()
    expect(parseSessionUsageV2(null)).toBeNull()
  })
})

describe('unknown cost', () => {
  const noCost = {data: {id: 'ses', tokens: {input: 10, output: 5, reasoning: 0, cache: {read: 1, write: 2}}}}

  it('keeps the tokens of a record with no cost and reports the cost as unknown, not zero', () => {
    // #given / #when
    const usage = parseSessionUsageV2(noCost)

    // #then
    expect(usage?.cost).toBeNull()
    expect(usage?.tokens.input).toBe(10)
    expect(parseSessionUsageV2(sessionRecord(1, 0))?.cost).toBe(0)
  })

  it('reports the run cost as unknown when the root has none, and tokens are still known', async () => {
    // #given
    const usage = await collect({
      fetchRoute: routeOf({ses_root: noCost}),
      baseline: null,
    })

    // #then
    expect(usage.cost).toBeNull()
    expect(usage.tokens?.input).toBe(10)
  })

  it('reports the run cost as unknown when the baseline has none', async () => {
    // #given
    const usage = await collect({
      fetchRoute: routeOf({ses_root: sessionRecord(300, 0.4)}),
      baseline: parseSessionUsageV2(noCost),
    })

    // #then
    expect(usage.cost).toBeNull()
  })

  it('reports the run cost as unknown when a child has none, with its tokens still counted', async () => {
    // #given
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')

    // #when
    const usage = await collect({
      fetchRoute: routeOf({ses_root: sessionRecord(300, 0.4), ses_child: noCost}),
      baseline: null,
      ledger,
    })

    // #then the child was read, so its tokens are complete; only the cost is not
    expect(usage.cost).toBeNull()
    expect(usage.tokens?.input).toBe(310)
  })

  it('reports no totals when a child cannot be read, since any sum would be a lower bound, and keeps the model', async () => {
    // #given a tracked child whose record is gone
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')

    // #when
    const usage = await collect({
      fetchRoute: routeOf({ses_root: sessionRecord(300, 0.4, {providerID: 'p', id: 'm'})}),
      baseline: null,
      ledger,
    })

    // #then
    expect(usage).toEqual({tokens: null, cost: null, model: 'p/m'})
  })

  it('keeps a known zero cost as zero', async () => {
    // #given
    const usage = await collect({
      fetchRoute: routeOf({ses_root: sessionRecord(300, 0)}),
      baseline: null,
    })

    // #then
    expect(usage.cost).toBe(0)
  })
})

describe('readSessionUsageV2', () => {
  it('is null when the session cannot be read, rather than throwing', async () => {
    // #given / #when / #then
    expect(await readSessionUsageV2(routeOf({}), 'ses_gone')).toBeNull()
    expect(
      await readSessionUsageV2(async () => {
        throw new Error('socket closed')
      }, 'ses'),
    ).toBeNull()
  })
})

describe('collectRunUsageV2', () => {
  it('reports the root growth since the baseline plus every child session the run started', async () => {
    // #given a continued root that already carried 100 tokens and 0.1, and one child; a shell is not a session
    const fetchRoute = routeOf({
      ses_root: sessionRecord(300, 0.4, {providerID: 'p', id: 'm'}),
      ses_child: sessionRecord(40, 0.05),
    })
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')
    ledger.adopt(shellLedgerKey('sh_1'), 'shell')
    const baseline = parseSessionUsageV2(sessionRecord(100, 0.1))

    // #when
    const usage = await collect({fetchRoute, baseline, ledger})

    // #then 200 + 40 input, cost 0.3 + 0.05, and no request was made for the shell
    expect(usage.tokens).toEqual({input: 240, output: 120, reasoning: 1, cache: {read: 10, write: 5}})
    expect(usage.cost).toBeCloseTo(0.35)
    expect(usage.model).toBe('p/m')
    expect(fetchRoute.mock.calls.some(([path]) => path.includes('sh_1'))).toBe(false)
    expect(fetchRoute.mock.calls.filter(([path]) => path === '/api/session/ses_child')).toHaveLength(1)
  })

  it('reports nothing rather than a partial when the root cannot be read', async () => {
    // #given
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')

    // #when
    const usage = await collect({
      fetchRoute: routeOf({ses_child: sessionRecord(40, 0.05)}),
      baseline: null,
      ledger,
    })

    // #then
    expect(usage).toEqual({tokens: null, cost: null, model: null})
  })
})

describe('children the ledger never heard of', () => {
  const root = sessionRecord(300, 0.4, {providerID: 'p', id: 'm'})

  it('counts a session the server lists below the root that the stream never adopted', async () => {
    // #given a child created during the invocation (after `since`) that is in no ledger
    const fetchRoute = routeOf(
      {ses_root: root, ses_missed: sessionRecord(40, 0.05)},
      {ses_root: [{id: 'ses_missed', created: 2_000}]},
    )

    // #when
    const usage = await collect({fetchRoute, baseline: null})

    // #then
    expect(usage.tokens?.input).toBe(340)
    expect(usage.cost).toBeCloseTo(0.45)
  })

  it('follows a grandchild, and reads a session in the ledger and in the list once', async () => {
    // #given a tracked child with a missed child of its own, and a list that repeats the tracked child
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')
    const fetchRoute = routeOf(
      {ses_root: root, ses_child: sessionRecord(40, 0.05), ses_grand: sessionRecord(7, 0.01)},
      {ses_root: [{id: 'ses_child', created: 2_000}], ses_child: [{id: 'ses_grand', created: 2_100}]},
    )

    // #when
    const usage = await collect({fetchRoute, baseline: null, ledger})

    // #then 300 + 40 + 7, each read once
    expect(usage.tokens?.input).toBe(347)
    expect(fetchRoute.mock.calls.filter(([path]) => path === '/api/session/ses_child')).toHaveLength(1)
  })

  it('leaves out, and does not follow, a child an earlier run created', async () => {
    // #given a continued root with an old child that has a child of its own
    const fetchRoute = routeOf(
      {ses_root: root, ses_old: sessionRecord(9_000, 5)},
      {ses_root: [{id: 'ses_old', created: 500}], ses_old: [{id: 'ses_older', created: 600}]},
    )

    // #when
    const usage = await collect({fetchRoute, baseline: null})

    // #then
    expect(usage.tokens?.input).toBe(300)
    expect(fetchRoute.mock.calls.map(([path]) => path)).not.toContain('/api/session/ses_old')
    expect(fetchRoute.mock.calls.some(([path]) => path.includes('parentID=ses_old'))).toBe(false)
  })

  it('follows pages of children', async () => {
    // #given two children, one per page
    const fetchRoute = routeOf(
      {ses_root: root, ses_a: sessionRecord(1, 0.01), ses_b: sessionRecord(2, 0.01)},
      {
        ses_root: [
          {id: 'ses_a', created: 2_000},
          {id: 'ses_b', created: 2_000},
        ],
      },
    )

    // #when
    const usage = await collect({fetchRoute, baseline: null})

    // #then
    expect(usage.tokens?.input).toBe(303)
  })

  it.each<[string, Record<string, readonly ListedChild[] | 'fail'>]>([
    ['the list fails', {ses_root: 'fail'}],
    ['a new session has no creation time', {ses_root: [{id: 'ses_x'}]}],
    ['a listed session cannot be read', {ses_root: [{id: 'ses_gone', created: 2_000}]}],
  ])('reports no totals, with the root model kept, when %s', async (_name, children) => {
    // #given
    const fetchRoute = routeOf({ses_root: root}, children)

    // #when
    const usage = await collect({fetchRoute, baseline: null})

    // #then
    expect(usage).toEqual({tokens: null, cost: null, model: 'p/m'})
  })
})

describe('collectRunUsageV2 over two attempts', () => {
  const tree = (id: string, input: number, cost: number | null, model: {providerID: string; id: string} | null) =>
    [
      id,
      cost === null
        ? {
            data: {
              id,
              tokens: {input, output: 1, reasoning: 1, cache: {read: 1, write: 1}},
              ...(model === null ? {} : {model}),
            },
          }
        : {
            data: {
              ...sessionRecord(input, cost, model).data,
              id,
              tokens: {input, output: 1, reasoning: 1, cache: {read: 1, write: 1}},
            },
          },
    ] as const
  const sources: readonly UsageSource[] = [
    {rootSessionId: 'ses_first', baseline: null, since: 1_000, vouched: true},
    {rootSessionId: 'ses_second', baseline: null, since: 2_000, vouched: true},
  ]

  it("sums tokens and cost and takes the replacement's model", async () => {
    // #given
    const fetchRoute = routeOf(
      Object.fromEntries([
        tree('ses_first', 1, 0.5, {providerID: 'p', id: 'a'}),
        tree('ses_second', 2, 0.25, {providerID: 'p', id: 'b'}),
      ]),
    )

    // #when / #then
    expect(await collect({fetchRoute, sources})).toEqual({
      tokens: {input: 3, output: 2, reasoning: 2, cache: {read: 2, write: 2}},
      cost: 0.75,
      model: 'p/b',
    })
  })

  it("never puts the first attempt's model in place of a replacement with none", async () => {
    // #given
    const fetchRoute = routeOf(
      Object.fromEntries([tree('ses_first', 1, 0.5, {providerID: 'p', id: 'a'}), tree('ses_second', 2, 0.25, null)]),
    )

    // #when / #then
    expect(await collect({fetchRoute, sources})).toMatchObject({tokens: {input: 3}, cost: 0.75, model: null})
  })

  it("is unknown, not a lower bound, when either tree is, and keeps the replacement's model", async () => {
    // #given a first attempt that cannot be read, then one that has no cost, then a first one that cannot be vouched for
    const second = tree('ses_second', 2, 0.25, {providerID: 'p', id: 'b'})
    const unreadable = await collect({fetchRoute: routeOf(Object.fromEntries([second])), sources})
    const costless = await collect({
      fetchRoute: routeOf(Object.fromEntries([tree('ses_first', 1, null, null), second])),
      sources,
    })
    const unvouched = await collect({
      fetchRoute: routeOf(Object.fromEntries([tree('ses_first', 1, 0.5, null), second])),
      sources: [{...sources[0]!, vouched: false}, sources[1]!],
    })

    // #then
    expect(unreadable).toEqual({tokens: null, cost: null, model: 'p/b'})
    expect(costless).toMatchObject({tokens: {input: 3}, cost: null})
    expect(unvouched).toEqual({tokens: null, cost: null, model: 'p/b'})
  })

  it('counts a first-attempt child its tracking kept even when discovery does not list it, and blanks when it is gone', async () => {
    // #given the first attempt tracked `ses_kid`; the server lists no children, as it may for an archived tree
    const second = tree('ses_second', 2, 0.25, {providerID: 'p', id: 'b'})
    const withKid = [{...sources[0]!, tracked: ['ses_kid']}, sources[1]!]
    const readable = await collect({
      fetchRoute: routeOf(Object.fromEntries([tree('ses_first', 1, 0.5, null), tree('ses_kid', 4, 0.1, null), second])),
      sources: withKid,
    })
    const missing = await collect({
      fetchRoute: routeOf(Object.fromEntries([tree('ses_first', 1, 0.5, null), second])),
      sources: withKid,
    })

    // #then a readable record is counted (1 + 4 + 2); a missing one blanks the totals and the final root's model stays
    expect(readable).toMatchObject({tokens: {input: 7}, cost: 0.85, model: 'p/b'})
    expect(missing).toEqual({tokens: null, cost: null, model: 'p/b'})
  })

  it("keeps the final root's model, and blanks the totals, when the archived tree stalls", async () => {
    // #given the replacement answers and the archived first root hangs until the deadline fires
    const controller = new AbortController()
    const base = routeOf(Object.fromEntries([tree('ses_second', 2, 0.25, {providerID: 'p', id: 'b'})]))
    const fetchRoute = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
      if (!path.includes('ses_first')) return base(path)
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        setTimeout(() => controller.abort(), 5)
      })
    })

    // #when
    const usage = await collectRunUsageV2({fetchRoute, sources, signal: controller.signal})

    // #then
    expect(usage).toEqual({tokens: null, cost: null, model: 'p/b'})
    expect(fetchRoute.mock.calls[0]?.[0]).toBe('/api/session/ses_second')
  })

  it('reads an archived first attempt like any other, from its retained root id', async () => {
    // #given the first session carries an archive time, as after the overflow restart
    const archived = {data: {...sessionRecord(1, 0.5).data, id: 'ses_first', time: {archived: 1_500}}}
    const fetchRoute = routeOf({
      ses_first: archived,
      ...Object.fromEntries([tree('ses_second', 2, 0.25, {providerID: 'p', id: 'b'})]),
    })

    // #when / #then
    expect((await collect({fetchRoute, sources})).tokens?.input).toBe(3)
  })
})

describe('the shared deadline', () => {
  it('stops paging: no list request is made once the signal has fired', async () => {
    // #given a root with children listed one per page, and a signal that fires after the first page is served
    const controller = new AbortController()
    const listed = Array.from({length: 5}, (_, i) => ({id: `ses_c${i}`, created: 2_000}))
    const base = routeOf({ses_root: sessionRecord(300, 0.4, {providerID: 'p', id: 'm'})}, {ses_root: listed})
    const fetchRoute = vi.fn(async (path: string, init?: RequestInit) => {
      const response = await base(path)
      if (path.startsWith('/api/session?')) controller.abort()
      return init?.signal?.aborted === true ? Promise.reject(new Error('aborted')) : response
    })

    // #when
    const usage = await collectRunUsageV2({
      fetchRoute,
      sources: [{rootSessionId: 'ses_root', baseline: null, since: 1_000, vouched: true}],
      signal: controller.signal,
    })

    // #then one list request was made, none after the fire, and the totals are blank with the model kept
    expect(fetchRoute.mock.calls.filter(([path]) => path.startsWith('/api/session?'))).toHaveLength(1)
    expect(usage).toEqual({tokens: null, cost: null, model: 'p/m'})
  })

  it('ends a hung child listing with the deadline, keeping the root model and blanking the totals', async () => {
    // #given the root answers, and the server's list of its children hangs until aborted
    const controller = new AbortController()
    const fetchRoute = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
      if (!path.startsWith('/api/session?')) {
        return new Response(JSON.stringify(sessionRecord(300, 0.4, {providerID: 'p', id: 'm'})), {status: 200})
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        setTimeout(() => controller.abort(), 5)
      })
    })

    // #when
    const usage = await collectRunUsageV2({
      fetchRoute,
      sources: [{rootSessionId: 'ses_root', baseline: null, since: 1_000, vouched: true}],
      signal: controller.signal,
    })

    // #then
    expect(usage).toEqual({tokens: null, cost: null, model: 'p/m'})
  })

  it('gives every request the shared signal, so a hung one ends with the deadline', async () => {
    // #given a server whose every answer hangs until the request is aborted
    const controller = new AbortController()
    const fetchRoute = vi.fn(
      async (_path: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
        }),
    )

    // #when the deadline fires while the root read hangs
    const pending = collectRunUsageV2({
      fetchRoute,
      sources: [{rootSessionId: 'ses_root', baseline: null, since: 1_000, vouched: true}],
      signal: controller.signal,
    })
    controller.abort()

    // #then it settles at once with nothing known
    expect(await pending).toEqual({tokens: null, cost: null, model: null})
  })
})
