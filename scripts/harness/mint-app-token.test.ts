import {Buffer} from 'node:buffer'
import {generateKeyPairSync} from 'node:crypto'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

vi.mock('@actions/core', () => ({
  setSecret: vi.fn<(value: string) => void>(),
  setOutput: vi.fn<(name: string, value: unknown) => void>(),
}))

type CoreMock = ReturnType<typeof vi.fn>

const mockedCore = await import('@actions/core')
const mocks = {
  setSecret: mockedCore.setSecret as unknown as CoreMock,
  setOutput: mockedCore.setOutput as unknown as CoreMock,
}

const {buildAppJwt, main, parseMintProfile, validateTokenResponse} = await import('./mint-app-token.js')

const {privateKey, publicKey} = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: {type: 'spki', format: 'pem'},
  privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
})

const MALFORMED_PEM = '-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----\n'

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

const originalFetch = globalThis.fetch

function installFetchMock(fetchMock: typeof fetch): void {
  globalThis.fetch = fetchMock
}

function restoreFetch(): void {
  globalThis.fetch = originalFetch
}

function decodeJwtSegment(segment: string | undefined): Record<string, unknown> {
  if (segment === undefined) {
    throw new Error('missing JWT segment')
  }
  const padded = segment.replaceAll('-', '+').replaceAll('_', '/')
  return JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as Record<string, unknown>
}

function pastExpiry(): string {
  return new Date(Date.now() - 60_000).toISOString()
}

const PERMISSIONS = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  security_events: 'read',
  vulnerability_alerts: 'read',
  metadata: 'read',
}

const DISPATCH_PERMISSIONS = {...PERMISSIONS, workflows: 'write'}
const DISPATCH_REPOSITORIES = [{name: 'agent'}, {name: '.github'}]

function dispatchTokenBody(overrides: Record<string, unknown> = {}) {
  return tokenBody({permissions: DISPATCH_PERMISSIONS, repositories: DISPATCH_REPOSITORIES, ...overrides})
}

function futureExpiry(minutes = 30): string {
  return new Date(Date.now() + minutes * 60_000).toISOString()
}

function tokenBody(overrides: Record<string, unknown> = {}) {
  return {
    token: 'ghs_faketoken123',
    expires_at: futureExpiry(),
    permissions: PERMISSIONS,
    ...overrides,
  }
}

const VALID_TOKEN_BODY = tokenBody()

describe('buildAppJwt', () => {
  it('produces a JWT with RS256 header, correct iss, and backdated iat', () => {
    // #given
    const nowSeconds = 1_752_000_000

    // #when
    const jwt = buildAppJwt('app-123', privateKey, nowSeconds)

    // #then
    const [headerSegment, payloadSegment] = jwt.split('.')
    const header = decodeJwtSegment(headerSegment)
    const payload = decodeJwtSegment(payloadSegment)
    expect(header.alg).toBe('RS256')
    expect(header.typ).toBe('JWT')
    expect(payload.iss).toBe('app-123')
    expect(payload.iat).toBe(nowSeconds - 60)
    expect(payload.exp).toBe(nowSeconds + 540)
    expect((payload.iat as number) < (payload.exp as number)).toBe(true)
  })

  it('throws when the private key is malformed', () => {
    // #given / #when / #then
    expect(() => buildAppJwt('app-123', MALFORMED_PEM, 1_752_000_000)).toThrow()
  })
})

describe('validateTokenResponse', () => {
  it('accepts a well-formed response with only the implicit metadata grant added', () => {
    // #given / #when
    const result = validateTokenResponse(VALID_TOKEN_BODY)

    // #then
    expect(result.ok).toBe(true)
    expect((result as {ok: true; token: string}).token).toBe('ghs_faketoken123')
  })

  it('does not use repository metadata as a security boundary', () => {
    // #given
    const body = tokenBody({repositories: [{name: 'some-other-repository'}]})

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(true)
  })

  it.each([
    ['missing contents', {...PERMISSIONS, contents: undefined}],
    ['different contents grant', {...PERMISSIONS, contents: 'read'}],
    ['missing implicit metadata', {...PERMISSIONS, metadata: undefined}],
    ['metadata other than read', {...PERMISSIONS, metadata: 'write'}],
    ['extra grant', {...PERMISSIONS, discussions: 'write'}],
  ])('rejects permission echo with %s', (_label, permissions) => {
    // #given
    const body = tokenBody({permissions})

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(false)
  })

  it.each([
    ['expired', pastExpiry()],
    ['malformed', 'not-a-timestamp'],
    ['too far in the future', new Date(Date.now() + 2 * 60 * 60_000).toISOString()],
  ])('rejects a %s token expiration', (_label, expiresAt) => {
    // #given
    const body = tokenBody({expires_at: expiresAt})

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(false)
  })

  it('accepts the cross-repo-dispatch echo, which adds workflows: write on exactly agent and .github', () => {
    // #given
    const body = dispatchTokenBody()

    // #when
    const result = validateTokenResponse(body, Date.now(), 'cross-repo-dispatch')

    // #then
    expect(result.ok).toBe(true)
  })

  it.each([
    ['reversed order', [{name: '.github'}, {name: 'agent'}], true],
    ['an extra repository', [...DISPATCH_REPOSITORIES, {name: 'other'}], false],
    ['a missing repository', [{name: 'agent'}], false],
    ['a different repository', [{name: 'agent'}, {name: 'other'}], false],
    ['a duplicated repository', [{name: 'agent'}, {name: 'agent'}], false],
    ['no repositories field', undefined, false],
    ['a non-array repositories field', 'all', false],
  ])('checks the dispatch profile repositories echo: %s', (_label, repositories, accepted) => {
    // #given
    const body = dispatchTokenBody({repositories})

    // #when
    const result = validateTokenResponse(body, Date.now(), 'cross-repo-dispatch')

    // #then
    expect(result.ok).toBe(accepted)
  })

  it('rejects a default-profile echo under the cross-repo-dispatch profile (workflows missing)', () => {
    // #given
    const body = tokenBody()

    // #when
    const result = validateTokenResponse(body, Date.now(), 'cross-repo-dispatch')

    // #then
    expect(result.ok).toBe(false)
  })

  it('rejects an echo carrying workflows: write under the default profile', () => {
    // #given
    const body = tokenBody({permissions: DISPATCH_PERMISSIONS})

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(false)
  })

  it('rejects a response missing token', () => {
    // #given
    const body = {...VALID_TOKEN_BODY, token: undefined}

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(false)
  })

  it('rejects a response missing expires_at', () => {
    // #given
    const body = {...VALID_TOKEN_BODY, expires_at: undefined}

    // #when
    const result = validateTokenResponse(body)

    // #then
    expect(result.ok).toBe(false)
  })
})

describe('parseMintProfile', () => {
  it.each([
    [undefined, 'default'],
    ['', 'default'],
    ['  ', 'default'],
    ['default', 'default'],
    ['cross-repo-dispatch', 'cross-repo-dispatch'],
    [' cross-repo-dispatch ', 'cross-repo-dispatch'],
  ])('selects %j as %s', (raw, expected) => {
    // #given / #when / #then
    expect(parseMintProfile(raw)).toBe(expected)
  })

  it.each(['workflows', 'Default', 'cross-repo-dispatch,default', 'toString', '__proto__'])(
    'refuses unknown profile %j',
    raw => {
      // #given / #when / #then
      expect(parseMintProfile(raw)).toBeUndefined()
    },
  )
})

describe('main — happy path', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.exitCode = 0
    process.env.APPLICATION_ID = 'app-123'
    process.env.APPLICATION_PRIVATE_KEY = privateKey
  })

  afterEach(() => {
    restoreFetch()
    process.exitCode = 0
    delete process.env.APPLICATION_ID
    delete process.env.APPLICATION_PRIVATE_KEY
    delete process.env.MINT_PROFILE
  })

  it('emits the masked token as a step output', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(0)
    expect(mocks.setOutput).toHaveBeenCalledWith('github-token', 'ghs_faketoken123')
    expect(mocks.setSecret).toHaveBeenCalledWith('ghs_faketoken123')
  })

  it('masks the token via setSecret before setOutput', async () => {
    // #given
    const callOrder: string[] = []
    mocks.setSecret.mockImplementation((value: string) => {
      if (value === 'ghs_faketoken123') callOrder.push('setSecret(token)')
    })
    mocks.setOutput.mockImplementation(() => {
      callOrder.push('setOutput')
    })
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(callOrder).toEqual(['setSecret(token)', 'setOutput'])
  })

  it('masks the private key via setSecret before any fetch', async () => {
    // #given
    const callOrder: string[] = []
    mocks.setSecret.mockImplementation((value: string) => {
      if (value === privateKey) callOrder.push('setSecret(key)')
    })
    let callCount = 0
    const fetchMock = vi.fn().mockImplementation(async () => {
      callOrder.push('fetch')
      callCount += 1
      return callCount === 1 ? jsonResponse(200, {id: 999}) : jsonResponse(201, VALID_TOKEN_BODY)
    })
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(0)
    expect(mocks.setOutput).toHaveBeenCalledWith('github-token', 'ghs_faketoken123')
    expect(callOrder[0]).toBe('setSecret(key)')
    expect(callOrder).toContain('fetch')
  })

  it('sends the Authorization bearer JWT with expected shape on the installation lookup', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://api.github.com/repos/fro-bot/agent/installation')
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBeDefined()
    const jwt = (headers.Authorization ?? '').replace('Bearer ', '')
    const [headerSegment, payloadSegment, signatureSegment] = jwt.split('.')
    const header = decodeJwtSegment(headerSegment)
    const payload = decodeJwtSegment(payloadSegment)
    expect(header.alg).toBe('RS256')
    expect(payload.iss).toBe('app-123')
    expect(payload.iat as number).toBeLessThan(payload.exp as number)
    expect(Math.floor(Date.now() / 1000) - (payload.iat as number)).toBeGreaterThanOrEqual(59)
    expect(init.signal).toBeInstanceOf(AbortSignal)
    for (const segment of [headerSegment, payloadSegment, signatureSegment]) {
      expect(segment).toBeDefined()
      expect(segment).not.toMatch(/[+/=]/)
    }
  })

  it('requests the owner-wide permissions with no repositories restriction', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('https://api.github.com/app/installations/999/access_tokens')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        security_events: 'read',
        vulnerability_alerts: 'read',
      },
    })
  })

  it('requests workflows: write only under the cross-repo-dispatch profile', async () => {
    // #given
    process.env.MINT_PROFILE = 'cross-repo-dispatch'
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, dispatchTokenBody()))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      permissions: {
        contents: 'write',
        pull_requests: 'write',
        issues: 'write',
        security_events: 'read',
        vulnerability_alerts: 'read',
        workflows: 'write',
      },
      repositories: ['agent', '.github'],
    })
    expect(process.exitCode).toBe(0)
    expect(mocks.setOutput).toHaveBeenCalledWith('github-token', 'ghs_faketoken123')
  })

  it('never requests workflows: write when no profile is selected', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    const requested = JSON.parse(init.body as string) as {permissions: object}
    expect(requested.permissions).not.toHaveProperty('workflows')
    expect(Object.keys(requested)).toEqual(['permissions'])
  })

  it('verifies the JWT signature using the public key', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    const jwt = (headers.Authorization ?? '').replace('Bearer ', '')
    const [headerSegment, payloadSegment, signatureSegment] = jwt.split('.')
    if (signatureSegment === undefined) {
      throw new Error('missing JWT signature segment')
    }
    const signingInput = `${headerSegment}.${payloadSegment}`
    const signature = Buffer.from(signatureSegment.replaceAll('-', '+').replaceAll('_', '/'), 'base64')
    const {createVerify} = await import('node:crypto')
    const verified = createVerify('RSA-SHA256').update(signingInput).verify(publicKey, signature)
    expect(verified).toBe(true)
  })
})

describe('main — error paths (fail closed)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.exitCode = 0
    process.env.APPLICATION_ID = 'app-123'
    process.env.APPLICATION_PRIVATE_KEY = privateKey
  })

  afterEach(() => {
    restoreFetch()
    process.exitCode = 0
    delete process.env.APPLICATION_ID
    delete process.env.APPLICATION_PRIVATE_KEY
    delete process.env.MINT_PROFILE
  })

  it('exits non-zero and never fetches when APPLICATION_ID is missing', async () => {
    // #given
    delete process.env.APPLICATION_ID
    const fetchMock = vi.fn()
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('exits non-zero and never fetches when APPLICATION_PRIVATE_KEY is empty', async () => {
    // #given
    process.env.APPLICATION_PRIVATE_KEY = ''
    const fetchMock = vi.fn()
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('exits non-zero and never fetches for an unknown MINT_PROFILE', async () => {
    // #given
    process.env.MINT_PROFILE = 'workflows'
    const fetchMock = vi.fn()
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('rejects a dispatch token that is not scoped to exactly agent and .github', async () => {
    // #given
    process.env.MINT_PROFILE = 'cross-repo-dispatch'
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, dispatchTokenBody({repositories: undefined})))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('rejects a default-profile echo returned for a cross-repo-dispatch request', async () => {
    // #given
    process.env.MINT_PROFILE = 'cross-repo-dispatch'
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('exits non-zero when the installation lookup returns non-200', async () => {
    // #given
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(404, {message: 'Not Found'}))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it.each([
    ['empty body', {}],
    ['non-numeric id', {id: '999'}],
  ])(
    'exits non-zero and never mints a token when the installation lookup id is not numeric: %s',
    async (_label, body) => {
      // #given
      const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(200, body))
      installFetchMock(fetchMock)

      // #when
      await main()

      // #then
      expect(process.exitCode).toBe(1)
      expect(mocks.setOutput).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    },
  )

  it('never issues the token POST fetch when the installation lookup fails', async () => {
    // #given
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(404, {message: 'Not Found'}))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('exits non-zero when the token response is missing token', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, {...VALID_TOKEN_BODY, token: undefined}))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('exits non-zero when the token response is missing expires_at', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(201, {...VALID_TOKEN_BODY, expires_at: undefined}))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('rejects broader-than-requested echoed permissions', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(
        jsonResponse(201, {...VALID_TOKEN_BODY, permissions: {...PERMISSIONS, administration: 'write'}}),
      )
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('rejects narrower-than-requested echoed permissions', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(
        jsonResponse(201, {...VALID_TOKEN_BODY, permissions: {contents: 'read', metadata: 'read'}}),
      )
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('fails closed on a malformed PEM without leaking key material in the error', async () => {
    // #given
    process.env.APPLICATION_PRIVATE_KEY = MALFORMED_PEM
    const fetchMock = vi.fn()
    installFetchMock(fetchMock)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(mocks.setOutput).not.toHaveBeenCalled()
    const loggedText = stderrSpy.mock.calls.map(call => String(call[0])).join('\n')
    expect(loggedText).not.toContain('BEGIN PRIVATE KEY')
    expect(loggedText).not.toContain('not-a-real-key')
    stderrSpy.mockRestore()
  })

  it('fails closed without retrying when the installation fetch throws', async () => {
    // #given
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed: ECONNRESET'))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('fails closed without retrying on a timeout-shaped abort', async () => {
    // #given
    const fetchMock = vi.fn().mockImplementation(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('fails closed when the token POST returns non-201', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(403, {message: 'Forbidden'}))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })

  it('fails closed when the token POST returns 200 with an otherwise-valid body', async () => {
    // #given
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, {id: 999}))
      .mockResolvedValueOnce(jsonResponse(200, VALID_TOKEN_BODY))
    installFetchMock(fetchMock)

    // #when
    await main()

    // #then
    expect(process.exitCode).toBe(1)
    expect(mocks.setOutput).not.toHaveBeenCalled()
  })
})
