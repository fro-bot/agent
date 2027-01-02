import type {GatewayLogger} from '../discord/client.js'

import {describe, expect, it, vi} from 'vitest'
import {createGithubAccess} from './login.js'

const TOKEN = 'ghp_gatewayFIXTUREnotARealToken'

function createLogger() {
  return {info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn()} satisfies GatewayLogger
}

const account = (): Response => new Response(JSON.stringify({login: 'fro-bot', id: 4242}), {status: 200})

describe('createGithubAccess', () => {
  it('answers with the token’s account, and asks GitHub once', async () => {
    // #given
    const request = vi.fn<typeof fetch>(async () => account())
    const access = createGithubAccess({token: TOKEN, logger: createLogger(), fetch: request})

    // #when
    const first = await access()
    const second = await access()

    // #then
    expect(first).toEqual({kind: 'ready', login: {token: TOKEN, login: 'fro-bot', id: 4242}})
    expect(second).toEqual(first)
    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = request.mock.calls[0] ?? []
    expect(url).toBe('https://api.github.com/user')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${TOKEN}`)
  })

  it.each([
    ['a rejected token', async () => new Response('{}', {status: 401}), 'rejected'],
    ['a GitHub error', async () => new Response('{}', {status: 502}), 'unreachable'],
    ['an answer with no account', async () => new Response('{}', {status: 200}), 'unreachable'],
    [
      'a failed request',
      async () => {
        throw new Error(`connect failed with Bearer ${TOKEN}`)
      },
      'unreachable',
    ],
  ] as const)('reports %s without logging the token, and looks again next time', async (_name, answer, kind) => {
    // #given
    const logger = createLogger()
    const request = vi.fn<typeof fetch>(answer)
    const access = createGithubAccess({token: TOKEN, logger, fetch: request})

    // #when
    const first = await access()
    request.mockImplementation(async () => account())
    const second = await access()

    // #then
    expect(first).toEqual({kind})
    expect(second).toMatchObject({kind: 'ready'})
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(TOKEN)
  })
})
