/**
 * A run's `gh` login, proven with the real `gh` and `git`: the config directory and git configuration that
 * `prepareGithubLogin` hands the server, used against local servers. Nothing here reaches github.com or reads the
 * real `gh` config.
 */

import type {Logger} from './types.js'
import {execFile} from 'node:child_process'
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs'
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {promisify} from 'node:util'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {prepareGithubLogin, type PreparedGithubLogin} from './opencode-credentials-v2.js'
import {bareRepoPath, startGitHttpServer} from './update-fixtures/git-http-server.js'

const run = promisify(execFile)

const GITHUB = {token: 'ghp_workspaceFIXTUREnotARealToken', login: 'fro-bot', id: 4242}

const lines: string[] = []
const logger: Logger = {
  info: message => lines.push(message),
  warn: message => lines.push(message),
  error: message => lines.push(message),
}

describe('prepareGithubLogin', () => {
  let root: string

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'workspace-gh-login-'))
    await mkdir(path.join(root, 'home'))
  })

  afterEach(async () => {
    await rm(root, {recursive: true, force: true})
  })

  const prepare = async (host?: string): Promise<PreparedGithubLogin> => {
    const prepared = await prepareGithubLogin({
      github: GITHUB,
      logger,
      baseDir: path.join(root, 'keys'),
      chown: async () => undefined,
      ...(host === undefined ? {} : {host}),
    })
    if (!prepared.success) throw new Error(prepared.error.message)
    return prepared.data
  }

  /** The environment a run's shell has: the login, the server's git configuration, and nothing of this machine's. */
  const shellEnv = (login: PreparedGithubLogin, extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: path.join(root, 'home'),
    GH_CONFIG_DIR: login.configDir,
    GH_TELEMETRY: 'false',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: String(login.gitConfig.length),
    ...Object.fromEntries(
      login.gitConfig.flatMap((entry, index) => [
        [`GIT_CONFIG_KEY_${index}`, entry.key],
        [`GIT_CONFIG_VALUE_${index}`, entry.value],
      ]),
    ),
    ...extra,
  })

  it('writes files only their owner can read, and removes them', async () => {
    // #when
    const login = await prepare()

    // #then
    expect(readdirSync(login.configDir).sort()).toEqual(['config.yml', 'hosts.yml'])
    for (const name of readdirSync(login.configDir)) {
      expect(statSync(path.join(login.configDir, name)).mode & 0o777).toBe(0o400)
    }
    // Without the version, the `gh` in the workspace image (2.97) tries to migrate a directory it cannot write and
    // fails every command. A newer `gh` here does not show it, so it is pinned by content.
    const config = readFileSync(path.join(login.configDir, 'config.yml'), 'utf8')
    expect(JSON.parse(config)).toEqual({version: '1'})
    expect(statSync(login.configDir).mode & 0o777).toBe(0o711)
    // The token is in the file `gh` reads and in nothing handed to the server's environment.
    expect(readFileSync(path.join(login.configDir, 'hosts.yml'), 'utf8')).toContain(GITHUB.token)
    expect(JSON.stringify([login.configDir, login.gitConfig])).not.toContain(GITHUB.token)

    await login.remove()
    expect(existsSync(login.configDir)).toBe(false)
  })

  it('logs gh in to github.com: `gh auth status` uses the token and writes nothing to the config directory', async () => {
    // #given a stand-in for api.github.com on a unix socket, which is how `gh` can be pointed away from the network
    const socketDir = await mkdtemp('/tmp/gh-sock-')
    const socket = path.join(socketDir, 'api')
    const seen: string[] = []
    const api = createServer((request, response) => {
      seen.push(`${request.headers.host} ${request.headers.authorization}`)
      response.writeHead(200, {'content-type': 'application/json', 'x-oauth-scopes': 'repo, workflow'})
      response.end('{"login":"fro-bot","data":{"viewer":{"login":"fro-bot"}}}')
    })
    await new Promise<void>(resolve => api.listen(socket, resolve))
    const login = await prepare()
    try {
      // Adds a test-only setting, then closes the directory to writes as the root-owned one is to the agent.
      const config = path.join(login.configDir, 'config.yml')
      await chmod(config, 0o600)
      await writeFile(config, JSON.stringify({version: '1', http_unix_socket: socket}))
      await chmod(config, 0o400)
      await chmod(login.configDir, 0o500)

      // #when
      const {stdout, stderr} = await run('gh', ['auth', 'status'], {env: shellEnv(login)})

      // #then gh reports the account, masks the token, and left its directory as it was
      expect(`${stdout}${stderr}`).toContain('Logged in to github.com account fro-bot')
      expect(`${stdout}${stderr}`).not.toContain(GITHUB.token)
      expect(seen).toContain(`api.github.com token ${GITHUB.token}`)
      expect(readdirSync(login.configDir).sort()).toEqual(['config.yml', 'hosts.yml'])
    } finally {
      await chmod(login.configDir, 0o700)
      api.closeAllConnections()
      api.close()
      await rm(socketDir, {recursive: true, force: true})
    }
  })

  it('lets git clone, commit as the account and push through gh as credential helper', async () => {
    // #given a repository on a local server that requires the token, seeded with one commit
    const reposRoot = path.join(root, 'served')
    const bare = await bareRepoPath(reposRoot, 'acme', 'widget')
    const local = {PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1'}
    const identity = ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.invalid']
    const seed = path.join(root, 'seed')
    await run('git', ['init', '--bare', '--initial-branch=main', bare], {env: local})
    await run('git', ['init', '--initial-branch=main', seed], {env: local})
    await writeFile(path.join(seed, 'README.md'), 'seed\n')
    await run('git', ['-C', seed, 'add', '.'], {env: local})
    await run('git', ['-C', seed, ...identity, 'commit', '-m', 'seed'], {env: local})
    await run('git', ['-C', seed, 'push', bare, 'main'], {env: local})
    const server = await startGitHttpServer({reposRoot, requireToken: GITHUB.token})

    try {
      const login = await prepare(new URL(server.baseUrl).host)
      const env = shellEnv(login, {GIT_SSL_CAINFO: server.caBundlePath})
      const clone = path.join(root, 'clone')

      // #when
      await run('git', ['clone', `${server.baseUrl}/acme/widget.git`, clone], {env})
      await writeFile(path.join(clone, 'change.txt'), 'change\n')
      await run('git', ['-C', clone, 'add', '.'], {env})
      await run('git', ['-C', clone, 'commit', '-m', 'change'], {env})
      await run('git', ['-C', clone, 'push', 'origin', 'HEAD:refs/heads/change'], {env})

      // #then the server has the branch, committed as the account
      const {stdout} = await run('git', ['-C', bare, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', 'change'], {
        env: local,
      })
      const account = 'fro-bot <4242+fro-bot@users.noreply.github.com>'
      expect(stdout.trim()).toBe(`${account}|${account}`)
      expect(readFileSync(path.join(clone, '.git', 'config'), 'utf8')).not.toContain(GITHUB.token)
    } finally {
      await server.close()
    }
  })

  it('reports a failed write without the token and leaves nothing behind', async () => {
    // #given a chown that fails
    const prepared = await prepareGithubLogin({
      github: GITHUB,
      logger,
      baseDir: path.join(root, 'keys'),
      chown: async () => {
        throw Object.assign(new Error(`denied ${GITHUB.token}`), {code: 'EPERM'})
      },
    })

    // #then
    expect(prepared).toMatchObject({success: false, error: {kind: 'credential-provision-failed'}})
    expect(JSON.stringify([prepared, lines])).not.toContain(GITHUB.token)
    expect(readdirSync(path.join(root, 'keys'))).toEqual([])
  })
})
