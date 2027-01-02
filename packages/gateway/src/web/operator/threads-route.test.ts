import type {ThreadRead, WebThreads} from '../../discord/web-threads.js'
import type {ThreadsRouteDeps} from './threads-route.js'

import {Hono} from 'hono'
import {describe, expect, it, vi} from 'vitest'

import {setOperatorRouteGuard} from '../operator-route.js'
import {buildThreadRoutes} from './threads-route.js'

const BINDING = {owner: 'acme', repo: 'widget', channelId: 'channel-1'}
const LIST = '/operator/repos/acme/widget/threads'
const READ = '/operator/repos/acme/widget/threads/42/messages'

const found = async <T>(data: T): Promise<ThreadRead<T>> => ({kind: 'ok', data})

function setup(options: {bound?: boolean; denied?: boolean; threads?: Partial<WebThreads>} = {}) {
  const webThreads = {
    list: vi.fn(async () => found({threads: []})),
    read: vi.fn(async () => found({threadId: '42', name: 'n', archived: false, messages: []})),
    ...options.threads,
  }
  const getBindingByRepo = vi.fn(async () => ({
    success: true as const,
    data: options.bound === false ? null : BINDING,
  }))
  const app = new Hono()
  setOperatorRouteGuard(app, async () => ({ok: true as const, githubUserId: 1, sessionId: 's'}))
  buildThreadRoutes(app, {
    bindingsLookup: {getBindingByRepo},
    denylistCache: {getDenylistState: async () => undefined, isRepoDenied: () => options.denied === true},
    webThreads,
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    now: () => 0,
    perMinRateLimiter: {allow: () => true},
  } as unknown as ThreadsRouteDeps)
  const get = async (path: string) => {
    const response = await app.fetch(new Request(`http://localhost${path}`))
    return {status: response.status, body: await response.json(), headers: response.headers}
  }
  return {get, webThreads}
}

describe('the thread routes', () => {
  it('answer with what Discord holds, uncached, for the bound channel', async () => {
    // #given
    const {get, webThreads} = setup()

    // #when
    const list = await get(`${LIST}?before=123-45`)
    const read = await get(`${READ}?before=77`)

    // #then
    expect([list.status, read.status]).toEqual([200, 200])
    expect(list.headers.get('cache-control')).toBe('no-store, private')
    expect(webThreads.list).toHaveBeenCalledWith({binding: BINDING, before: '123-45'})
    expect(webThreads.read).toHaveBeenCalledWith({binding: BINDING, threadId: '42', before: '77'})
  })

  it('give an unbound repository, a denied one and a foreign thread the same 404', async () => {
    // #given
    const foreign = setup({threads: {read: vi.fn(async () => ({kind: 'not-found'}) as const)}})
    const unbound = setup({bound: false})
    const denied = setup({denied: true})

    // #when
    const answers = await Promise.all([foreign, unbound, denied].map(async harness => harness.get(READ)))
    const lists = await Promise.all([unbound, denied].map(async harness => harness.get(LIST)))

    // #then
    for (const answer of [...answers, ...lists]) {
      expect(answer).toMatchObject({status: 404, body: {error: 'not-found'}})
    }
    expect(unbound.webThreads.list).not.toHaveBeenCalled()
    expect(denied.webThreads.read).not.toHaveBeenCalled()
  })

  it('say Discord is unavailable, never an empty list', async () => {
    // #given
    const unavailable = async () => ({kind: 'unavailable'}) as const
    const {get} = setup({threads: {list: unavailable, read: unavailable}})

    // #when / #then
    for (const path of [LIST, READ]) {
      expect(await get(path)).toMatchObject({
        status: 503,
        body: {error: 'unavailable', reason: 'discord-unavailable'},
      })
    }
  })

  it.each([`${LIST}?before=abc`, `${LIST}?before=1`, `${READ}?before=abc`])('refuse the cursor in %s', async path => {
    // #given
    const {get, webThreads} = setup()

    // #when / #then
    expect((await get(path)).status).toBe(400)
    expect(webThreads.list).not.toHaveBeenCalled()
    expect(webThreads.read).not.toHaveBeenCalled()
  })

  it('treat a thread id that is not one as unknown', async () => {
    // #given
    const {get, webThreads} = setup()

    // #when / #then
    expect((await get('/operator/repos/acme/widget/threads/abc/messages')).status).toBe(404)
    expect(webThreads.read).not.toHaveBeenCalled()
  })
})
