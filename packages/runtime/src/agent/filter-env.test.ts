import {describe, expect, it} from 'vitest'
import {filterAgentEnv} from './filter-env.js'

describe('filterAgentEnv', () => {
  it('admits the tracing launcher variable by name, so the spawn must replace an inherited value', () => {
    // #given the launcher variable the plugin reads, beside OpenTelemetry settings the agent must never see
    const env = {
      OPENCODE_FROBOT_TRACING: '{"version":1,"host":"action","tracing":"off"}',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Basic abc',
      OTEL_RESOURCE_ATTRIBUTES: 'a=b',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then the OPENCODE_ prefix admits it (the spawn sets its own over it), and no OTEL_ name gets through
    expect(result).toEqual({OPENCODE_FROBOT_TRACING: env.OPENCODE_FROBOT_TRACING})
  })

  it('retains allowlisted keys unchanged', () => {
    // #given
    const env = {
      PATH: '/usr/bin',
      OPENCODE_CONFIG_CONTENT: '{}',
      GITHUB_REPOSITORY: 'fro-bot/agent',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('drops GITHUB_TOKEN and GH_TOKEN', () => {
    // #given
    const env = {GITHUB_TOKEN: 'ghs_secret', GH_TOKEN: 'ghp_secret', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({PATH: '/usr/bin'})
  })

  it('drops GITHUB_APP_PRIVATE_KEY and GITHUB_OAUTH_TOKEN (no broad GITHUB_ prefix)', () => {
    // #given
    const env = {
      GITHUB_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----',
      GITHUB_OAUTH_TOKEN: 'oauth-secret',
      GITHUB_REPOSITORY: 'fro-bot/agent',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({GITHUB_REPOSITORY: 'fro-bot/agent'})
  })

  it('drops arbitrary secret-shaped vars', () => {
    // #given
    const env = {
      FOO_TOKEN: 'x',
      FOO_API_KEY: 'x',
      FOO_SECRET: 'x',
      AWS_SECRET_ACCESS_KEY: 'x',
      'INPUT_AUTH-JSON': 'x',
      'INPUT_GITHUB-TOKEN': 'x',
      FOO_APIKEY: 'x',
      FOO_PASSWORD: 'x',
      FOO_PASSWD: 'x',
      FOO_CREDENTIALS: 'x',
      FOO_CREDENTIAL: 'x',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({})
  })

  it('retains proxy and CA-bundle vars for egress/TLS (regression guard)', () => {
    // #given
    const env = {
      HTTP_PROXY: 'http://proxy.example.com:8080',
      HTTPS_PROXY: 'http://proxy.example.com:8080',
      NO_PROXY: 'localhost,127.0.0.1',
      https_proxy: 'http://proxy.example.com:8080',
      GIT_SSL_CAINFO: '/etc/ssl/certs/ca-bundle.crt',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('retains allowed-prefix keys', () => {
    // #given
    const env = {
      OPENCODE_CONFIG_CONTENT: '{}',
      RUNNER_TEMP: '/tmp/runner',
      XDG_DATA_HOME: '/home/user/.local/share',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('drops an allow-prefix key that hits the deny-set (deny overrides allow)', () => {
    // #given
    const env = {OPENCODE_API_KEY: 'secret', OPENCODE_CONFIG_CONTENT: '{}'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({OPENCODE_CONFIG_CONTENT: '{}'})
  })

  it('drops OPENCODE_PURE, which would make the server skip every plugin including the task-reuse guard', () => {
    // #given an operator environment that sets OPENCODE_PURE in several spellings the server's flag parser accepts
    for (const value of ['1', 'true', 'yes', 'on']) {
      const env = {OPENCODE_PURE: value, OPENCODE_CONFIG_CONTENT: '{}', PATH: '/usr/bin'}

      // #when
      const result = filterAgentEnv(env)

      // #then only the plugin-skipping switch is withheld; the rest of the OPENCODE_ prefix still passes
      expect(result).toEqual({OPENCODE_CONFIG_CONTENT: '{}', PATH: '/usr/bin'})
    }
  })

  it('drops NODE_OPTIONS, which would inject --require/--import code into the server and every tool child', () => {
    // #given NODE_OPTIONS sitting next to allowed keys
    const env = {
      NODE_OPTIONS: '--require /tmp/hostile-preload.js --import /tmp/hostile.mjs',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca.pem',
      OPENCODE_CONFIG_CONTENT: '{}',
      PATH: '/usr/bin',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then only NODE_OPTIONS is withheld
    expect(result).toEqual({
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca.pem',
      OPENCODE_CONFIG_CONTENT: '{}',
      PATH: '/usr/bin',
    })
    expect(result).not.toHaveProperty('NODE_OPTIONS')
  })

  it('retains NODE_EXTRA_CA_CERTS (load-bearing: CA trust for custom endpoints and TLS-intercepting proxies)', () => {
    // #given
    const env = {NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/corp-ca.pem', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('does not admit arbitrary NODE_* keys (no broad NODE_ prefix)', () => {
    // #given
    const env = {NODE_FOO: 'bar', NODE_PATH: '/tmp/hostile-modules', NODE_ENV: 'production', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({PATH: '/usr/bin'})
  })

  it('retains GH_CONFIG_DIR (load-bearing: off-env gh auth relies on this reaching the child)', () => {
    // #given
    const env = {GH_CONFIG_DIR: '/tmp/gh-config-xyz', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('passes the gh telemetry switch and still drops a gh token', () => {
    // #given
    const env = {GH_TELEMETRY: 'false', GH_TOKEN: 'ghp_fixture', FRO_BOT_PAT: 'ghp_fixture', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({GH_TELEMETRY: 'false', PATH: '/usr/bin'})
  })

  it('retains FRO_BOT_OPENCODE_URL (load-bearing: session-tools file tool reads this env var to reach the loopback server)', () => {
    // #given
    const env = {FRO_BOT_OPENCODE_URL: 'http://127.0.0.1:54321', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })

  it('returns an empty object for an empty env', () => {
    // #given
    const env = {}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({})
  })

  it('omits keys with undefined values without throwing', () => {
    // #given
    const env = {PATH: '/usr/bin', HOME: undefined}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({PATH: '/usr/bin'})
  })

  it('does not mutate the input object', () => {
    // #given
    const env = {GITHUB_TOKEN: 'ghs_secret', PATH: '/usr/bin'}
    const envSnapshot = {...env}

    // #when
    filterAgentEnv(env)

    // #then
    expect(env).toEqual(envSnapshot)
  })

  it('drops a newly-invented credential-shaped var (fail-safe default)', () => {
    // #given
    const env = {SOME_NEW_CREDENTIAL: 'secret-value'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({})
  })

  // The V2 server (server-v2.ts) reads these names from its own environment. The password must reach it only
  // through the spawn, never through the scrub, so a parent that already holds one cannot hand it to a child.
  it('drops both V2 server password names, so the password can only be injected at spawn', () => {
    // #given
    const env = {OPENCODE_PASSWORD: 'pw-1', OPENCODE_SERVER_PASSWORD: 'pw-2', PATH: '/usr/bin'}

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual({PATH: '/usr/bin'})
  })

  it('keeps the V2 server variables the lifecycle relies on', () => {
    // #given
    const env = {
      OPENCODE_DB: '/data/opencode.db',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_DIR: '/etc/opencode',
      XDG_DATA_HOME: '/data',
    }

    // #when
    const result = filterAgentEnv(env)

    // #then
    expect(result).toEqual(env)
  })
})
