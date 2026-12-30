import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {RECORDED_V2_PIN} from '../../services/setup/opencode.js'
import {DEFAULT_OPENCODE_VERSION, DEFAULT_S3_PREFIX, DEFAULT_SYSTEMATIC_VERSION} from '../../shared/constants.js'
import {createSecretRegistry} from '../../shared/secret-registry.js'
import {isIsolationRequested, LAST_V1_ACTION_RELEASE, parseActionInputs, parseModelInput} from './inputs.js'

const mocks = vi.hoisted(() => ({
  getInput: vi.fn<(name: string) => string>(),
  setSecret: vi.fn<(value: string) => void>(),
  warning: vi.fn<(message: string) => void>(),
  info: vi.fn<(message: string) => void>(),
  notice: vi.fn<(message: string) => void>(),
  githubContext: {
    payload: {},
  },
}))

vi.mock('@actions/core', () => ({
  getInput: mocks.getInput,
  setSecret: mocks.setSecret,
  warning: mocks.warning,
  info: mocks.info,
  notice: mocks.notice,
}))

vi.mock('@actions/github', () => ({
  context: mocks.githubContext,
}))

function mockInputs(overrides: Record<string, string>): void {
  const defaults: Record<string, string> = {
    'github-token': 'ghp_test123',
    'auth-json': '{"anthropic":{"type":"api","key":"sk-ant-test"}}',
  }

  const inputs = {
    ...defaults,
    ...overrides,
  }

  mocks.getInput.mockImplementation((name: string) => inputs[name] ?? '')
}

function setGitHubPayload(payload: Record<string, unknown>): void {
  mocks.githubContext.payload = payload
}

describe('parseActionInputs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setGitHubPayload({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  describe('with valid inputs', () => {
    it('parses all required inputs correctly', () => {
      mockInputs({
        prompt: 'Custom prompt',
        'session-retention': '100',
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        'aws-region': 'us-east-1',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.githubToken).toBe('ghp_test123')
      expect(result.success && result.data.authJson).toBe('{"anthropic":{"type":"api","key":"sk-ant-test"}}')
      expect(result.success && result.data.prompt).toBe('Custom prompt')
      expect(result.success && result.data.sessionRetention).toBe(100)
      expect(result.success && result.data.storeConfig.enabled).toBe(true)
      expect(result.success && result.data.storeConfig.bucket).toBe('my-bucket')
      expect(result.success && result.data.storeConfig.region).toBe('us-east-1')
    })

    it('uses defaults for optional inputs when empty', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.githubToken).toBe('ghp_test123')
      expect(result.success && result.data.sessionRetention).toBe(50) // DEFAULT_SESSION_RETENTION
      expect(result.success && result.data.prompt).toBeNull()
      expect(result.success && result.data.storeConfig.enabled).toBe(false)
      expect(result.success && result.data.storeConfig.bucket).toBe('')
      expect(result.success && result.data.storeConfig.region).toBe('')
      expect(result.success && result.data.storeConfig.prefix).toBe(DEFAULT_S3_PREFIX)
      expect(result.success && result.data.outputMode).toBe('auto')
      expect(result.success && result.data.brokeredPushExtraPaths).toEqual([])
    })

    it('parses output-mode default value as auto when input is empty', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.outputMode).toBe('auto')
    })

    it('parses output-mode=working-dir', () => {
      mockInputs({
        'output-mode': 'working-dir',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.outputMode).toBe('working-dir')
    })

    it('parses output-mode=branch-pr', () => {
      mockInputs({
        'output-mode': 'branch-pr',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.outputMode).toBe('branch-pr')
    })

    it('parses output-mode case-insensitively (e.g., WORKING-DIR)', () => {
      mockInputs({
        'output-mode': 'WORKING-DIR',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.outputMode).toBe('working-dir')
    })

    it('trims whitespace from output-mode input', () => {
      mockInputs({
        'output-mode': '  branch-pr  ',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.outputMode).toBe('branch-pr')
    })

    describe('opencode-version', () => {
      it.each([
        ['unset', ''],
        ['latest', 'latest'],
      ])('resolves %s to the recorded OpenCode V2 pin', (_label, value) => {
        // #given
        mockInputs({'opencode-version': value})

        // #when
        const result = parseActionInputs()

        // #then
        expect(result.success && result.data.opencodeVersion).toBe(DEFAULT_OPENCODE_VERSION)
        expect(DEFAULT_OPENCODE_VERSION).toBe(RECORDED_V2_PIN.version)
      })

      it.each([
        ['the exact pin', RECORDED_V2_PIN.version],
        ['the pin with surrounding whitespace', `  ${RECORDED_V2_PIN.version} `],
        ['the pin with a v prefix', `v${RECORDED_V2_PIN.version}`],
      ])('accepts %s and normalizes it to the pin', (_label, value) => {
        // #given
        mockInputs({'opencode-version': value})

        // #when
        const result = parseActionInputs()

        // #then the same string comes out whichever spelling went in, so nothing downstream sees a second spelling
        expect(result.success && result.data.opencodeVersion).toBe(RECORDED_V2_PIN.version)
      })

      // One minor above the pin, so it never equals the pin whatever Renovate moves it to.
      const nonPinMinor = RECORDED_V2_PIN.version.replace(
        /^(\d+)\.(\d+)\..*$/,
        (_match, major: string, minor: string) => `${major}.${Number(minor) + 1}.0`,
      )
      it.each([nonPinMinor, 'v2.2.5', '2.9.9', '2.2.6-beta.1', '2.2.6+build.7', 'v2.2.60', '3.0.0'])(
        'rejects the non-pin V2 version %s at parsing, naming the value and the pin',
        value => {
          // #given a V2 version other than the recorded release: a matching binary already on the runner would
          // otherwise be reused before setup could apply the pin policy
          mockInputs({'opencode-version': value})

          // #when
          const result = parseActionInputs()

          // #then
          expect(result.success).toBe(false)
          const message = result.success ? '' : result.error.message
          expect(message).toContain("Input 'opencode-version'")
          expect(message).toContain(`"${value}"`)
          expect(message).toContain(RECORDED_V2_PIN.version)
          expect(message).toContain('only the recorded release')
          expect(message).not.toContain('selects OpenCode V1')
        },
      )

      it.each(['1.19.5+harness.bf7f7dfe', '1.19.5-harness.bf7f7dfe', '1.19.4', 'v1.19.4', '0.9.0'])(
        'rejects the V1 value %s with an error that names the input, the value and the way back',
        value => {
          // #given
          mockInputs({'opencode-version': value})

          // #when
          const result = parseActionInputs()

          // #then the error says V1 is not run and points at the README section and the last V1 release
          expect(result.success).toBe(false)
          const message = result.success ? '' : result.error.message
          expect(message).toContain("Input 'opencode-version'")
          expect(message).toContain(`"${value}"`)
          expect(message).toContain('no longer runs')
          expect(message).toContain('Moving to OpenCode V2')
          expect(message).toMatch(/fro-bot\/agent@v\d+\.\d+\.\d+/)
          expect(message).toContain(`fro-bot/agent@${LAST_V1_ACTION_RELEASE}`)
        },
      )

      it('keeps the docs that name the rollback tag in step with LAST_V1_ACTION_RELEASE', () => {
        // #given the one constant the error message reads
        const docs = ['README.md', 'docs/wiki/Setup and Configuration.md', 'docs/wiki/Architecture Overview.md']

        // #then every page that tells an operator which tag to pin names the same tag, so a release bump is one edit
        const named = docs.filter(doc =>
          fs
            .readFileSync(path.resolve(import.meta.dirname, '../../..', doc), 'utf8')
            .includes(`fro-bot/agent@${LAST_V1_ACTION_RELEASE}`),
        )
        expect(named).toEqual(docs)
      })

      it.each(['not-a-version', '../evil', '2.2.6/../../x', '1.x'])(
        'rejects the malformed value %s at parsing',
        value => {
          // #given
          mockInputs({'opencode-version': value})

          // #when
          const result = parseActionInputs()

          // #then it never reaches setup, where a lookup or download could happen
          expect(result.success).toBe(false)
          expect(!result.success && result.error.message).toContain("Input 'opencode-version'")
        },
      )
    })

    it('parses response-mode default value as github when input is empty', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.responseMode).toBe('github')
    })

    it('parses response-mode=none', () => {
      mockInputs({
        'response-mode': 'none',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.responseMode).toBe('none')
    })

    it('parses response-mode=github explicitly', () => {
      mockInputs({
        'response-mode': 'github',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.responseMode).toBe('github')
    })

    describe('credential-events', () => {
      it.each([
        ['unset', ''],
        ['whitespace only', '  \n '],
        ['only separators', ' , ,, '],
      ])('parses %s as an empty list, so the default behaviour is unchanged', (_label, value) => {
        // #given no event names
        mockInputs({'credential-events': value})

        // #when parsing action inputs
        const result = parseActionInputs()

        // #then the list is empty
        expect(result.success).toBe(true)
        expect(result.success && result.data.credentialEvents).toEqual([])
      })

      it.each(['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'])(
        'accepts the exact name %s',
        name => {
          // #given one valid event name
          mockInputs({'credential-events': name})

          // #when parsing action inputs
          const result = parseActionInputs()

          // #then it is the whole list
          expect(result.success).toBe(true)
          expect(result.success && result.data.credentialEvents).toEqual([name])
        },
      )

      it('trims whitespace, ignores empty entries and counts a repeated name once', () => {
        // #given a messy comma-separated list
        mockInputs({'credential-events': ' issue_comment ,, issues,\n discussion_comment , issue_comment,'})

        // #when parsing action inputs
        const result = parseActionInputs()

        // #then the names come back in order, once each
        expect(result.success).toBe(true)
        expect(result.success && result.data.credentialEvents).toEqual([
          'issue_comment',
          'issues',
          'discussion_comment',
        ])
      })

      it.each([
        ['an unknown event', 'issue_comment,pull_request', 'pull_request'],
        ['schedule, which always provisions and is not listable', 'schedule', 'schedule'],
        ['a wildcard', '*', '*'],
        ['a glob', 'issue_*', 'issue_*'],
        ['a different case', 'Issue_Comment', 'Issue_Comment'],
      ])('fails with an input error for %s', (_label, value, offender) => {
        // #given an invalid list
        mockInputs({'credential-events': value})

        // #when parsing action inputs
        const result = parseActionInputs()

        // #then parsing fails, names the input and the offending entry, and lists the valid names
        expect(result.success).toBe(false)
        const message = !result.success && result.error.message
        expect(message).toContain(`Invalid credential-events value: "${offender}"`)
        expect(message).toContain('issue_comment, issues, pull_request_review_comment, discussion_comment')
      })
    })

    it('parses review-skip-label as null when input is empty (metadata default applies at runtime)', () => {
      // #given no review-skip-label input provided (unit-test env has no action.yaml metadata defaults)
      mockInputs({})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the parsed value is null; action.yaml's 'skip-agent-review' default flows through
      // core.getInput() only at real Action runtime, not in this unit-test harness
      expect(result.success).toBe(true)
      expect(result.success && result.data.reviewSkipLabel).toBeNull()
    })

    it('trims and preserves review-skip-label value verbatim', () => {
      // #given a review-skip-label input with surrounding whitespace
      mockInputs({
        'review-skip-label': ' no-bot-review ',
      })

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the value is trimmed but not case-normalized
      expect(result.success).toBe(true)
      expect(result.success && result.data.reviewSkipLabel).toBe('no-bot-review')
    })

    it('parses whitespace-only review-skip-label as null', () => {
      // #given a review-skip-label input containing only whitespace
      mockInputs({
        'review-skip-label': '   ',
      })

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the trimmed-empty value disables the feature
      expect(result.success).toBe(true)
      expect(result.success && result.data.reviewSkipLabel).toBeNull()
    })

    it('preserves mixed-case review-skip-label verbatim (case handling is comparison-time)', () => {
      // #given a review-skip-label input with mixed casing
      mockInputs({
        'review-skip-label': 'Skip-Agent-Review',
      })

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the value is preserved verbatim, not lowercased
      expect(result.success).toBe(true)
      expect(result.success && result.data.reviewSkipLabel).toBe('Skip-Agent-Review')
    })

    it('pins the action.yaml metadata default for review-skip-label', () => {
      // #given the committed action metadata (defaults apply at runtime via core.getInput, not in parsing code)
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the review-skip-label input block
      const block = actionYaml.slice(actionYaml.indexOf('review-skip-label:'))

      // #then its metadata default is the documented label name
      expect(block.length).toBeGreaterThan(0)
      expect(block.slice(0, block.indexOf('\n\n'))).toContain('default: skip-agent-review')
    })

    it('parses response-mode case-insensitively (e.g., NONE)', () => {
      mockInputs({
        'response-mode': 'NONE',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.responseMode).toBe('none')
    })

    it('parses all S3 inputs into storeConfig', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        'aws-region': 'us-east-1',
        's3-endpoint': 'https://account.r2.cloudflarestorage.com',
        's3-prefix': 'custom-prefix',
        's3-expected-bucket-owner': '123456789012',
        's3-allow-insecure-endpoint': 'true',
        's3-sse-encryption': 'aws:kms',
        's3-sse-kms-key-id': 'kms-key-123',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig).toEqual({
        enabled: true,
        bucket: 'my-bucket',
        region: 'us-east-1',
        prefix: 'custom-prefix',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        expectedBucketOwner: '123456789012',
        allowInsecureEndpoint: true,
        sseEncryption: 'aws:kms',
        sseKmsKeyId: 'kms-key-123',
      })
    })

    it('parses an enabled store with an empty aws-region into region ""', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        'aws-region': '',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.region).toBe('')
    })

    it('applies the default prefix when s3-prefix is not provided', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        'aws-region': 'us-east-1',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.prefix).toBe(DEFAULT_S3_PREFIX)
    })

    it('passes through a valid custom endpoint', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'https://account.r2.cloudflarestorage.com',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.endpoint).toBe('https://account.r2.cloudflarestorage.com')
    })

    it('accepts an http endpoint when insecure endpoints are explicitly allowed', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'http://minio.example.test:9000',
        's3-allow-insecure-endpoint': 'true',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.endpoint).toBe('http://minio.example.test:9000')
      expect(result.success && result.data.storeConfig.allowInsecureEndpoint).toBe(true)
    })

    it('includes expectedBucketOwner when provided', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-expected-bucket-owner': '123456789012',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.expectedBucketOwner).toBe('123456789012')
    })

    it('includes sseEncryption and sseKmsKeyId when provided', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-sse-encryption': 'aws:kms',
        's3-sse-kms-key-id': 'kms-key-123',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.sseEncryption).toBe('aws:kms')
      expect(result.success && result.data.storeConfig.sseKmsKeyId).toBe('kms-key-123')
    })

    it('registers AWS credentials as masked secrets when present', () => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIA_TEST_VALUE')
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret-test-value')
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(mocks.setSecret).toHaveBeenCalledWith('AKIA_TEST_VALUE')
      expect(mocks.setSecret).toHaveBeenCalledWith('secret-test-value')
      // 4 calls: AWS access key + AWS secret key + github-token + auth-json (all masked)
      expect(mocks.setSecret).toHaveBeenCalledTimes(4)
    })

    it('scrubs INPUT_AUTH-JSON from process.env after parsing while preserving the returned value', () => {
      // @actions/core reads auth-json from INPUT_AUTH-JSON (hyphen preserved; only spaces→_)
      const rawAuthJson = '{"anthropic":{"type":"api","key":"sk-ant-test"}}'
      vi.stubEnv('INPUT_AUTH-JSON', rawAuthJson)
      mockInputs({'auth-json': rawAuthJson})

      const result = parseActionInputs()

      // #then
      expect(result.success).toBe(true)
      expect(result.success && result.data.authJson).toBe(rawAuthJson)
      expect(process.env['INPUT_AUTH-JSON']).toBeUndefined()
    })

    it('registers auth-json as a masked secret', () => {
      const rawAuthJson = '{"anthropic":{"type":"api","key":"sk-ant-test"}}'
      mockInputs({'auth-json': rawAuthJson})

      const result = parseActionInputs()

      // #then
      expect(result.success).toBe(true)
      expect(mocks.setSecret).toHaveBeenCalledWith(rawAuthJson)
      // 2 calls: github-token (default 'ghp_test123') + auth-json, both masked
      expect(mocks.setSecret).toHaveBeenCalledTimes(2)
    })

    it('registers github-token as a masked secret', () => {
      // #given: the default mocked github-token value
      mockInputs({'github-token': 'ghp_secret_value'})

      const result = parseActionInputs()

      // #then
      expect(result.success).toBe(true)
      expect(mocks.setSecret).toHaveBeenCalledWith('ghp_secret_value')
    })

    it('scrubs INPUT_GITHUB-TOKEN from process.env after parsing while preserving the returned value', () => {
      // @actions/core reads github-token from INPUT_GITHUB-TOKEN (hyphen preserved; only spaces→_)
      const rawToken = 'ghp_secret_value'
      vi.stubEnv('INPUT_GITHUB-TOKEN', rawToken)
      mockInputs({'github-token': rawToken})

      const result = parseActionInputs()

      // #then
      expect(result.success).toBe(true)
      expect(result.success && result.data.githubToken).toBe(rawToken)
      expect(process.env['INPUT_GITHUB-TOKEN']).toBeUndefined()
    })

    it('excludes github-token from a simulated child-process env snapshot after scrubbing', () => {
      const rawToken = 'ghp_secret_value'
      vi.stubEnv('INPUT_GITHUB-TOKEN', rawToken)
      mockInputs({'github-token': rawToken})

      const result = parseActionInputs()

      // #when: simulate the SDK's child-process spawn env construction
      const childEnv = {...process.env}

      // #then: the INPUT_* copy of the token is gone from the child env
      expect(result.success).toBe(true)
      expect(childEnv['INPUT_GITHUB-TOKEN']).toBeUndefined()
    })

    it('does not throw scrubbing INPUT_GITHUB-TOKEN when the env var was never set', () => {
      // #given: valid github-token input but no INPUT_GITHUB-TOKEN env var present to delete
      expect(process.env['INPUT_GITHUB-TOKEN']).toBeUndefined()
      mockInputs({'github-token': 'ghp_secret_value'})

      // #when / #then: parsing succeeds and the absent env var stays absent
      const result = parseActionInputs()
      expect(result.success).toBe(true)
      expect(process.env['INPUT_GITHUB-TOKEN']).toBeUndefined()
    })

    it('excludes auth-json from a simulated child-process env snapshot after scrubbing', () => {
      const rawAuthJson = '{"anthropic":{"type":"api","key":"sk-ant-test"}}'
      vi.stubEnv('INPUT_AUTH-JSON', rawAuthJson)
      mockInputs({'auth-json': rawAuthJson})

      const result = parseActionInputs()

      // #when: simulate the SDK's child-process spawn env construction
      const childEnv = {...process.env}

      // #then
      expect(result.success).toBe(true)
      expect(childEnv['INPUT_AUTH-JSON']).toBeUndefined()
      expect(Object.values(childEnv)).not.toContain(rawAuthJson)
    })

    it('forces storeConfig.enabled to false for fork pull requests', () => {
      setGitHubPayload({
        pull_request: {
          head: {
            repo: {
              fork: true,
            },
          },
        },
      })
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.enabled).toBe(false)
      expect(mocks.warning).toHaveBeenCalled()
    })
  })

  describe('skip-cache', () => {
    it.each([
      ['', false],
      ['false', false],
      ['true', true],
      [' TRUE ', true],
    ])('parses %j as %s', (value, expected) => {
      // #given a skip-cache value
      mockInputs({'skip-cache': value})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then it is read case-insensitively and trimmed
      expect(result.success && result.data.skipCache).toBe(expected)
    })
  })

  describe('repo-skills', () => {
    it('defaults to false when the input is empty', () => {
      // #given no repo-skills input
      mockInputs({})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the opt-in is off
      expect(result.success && result.data.repoSkills).toBe(false)
    })

    it.each([
      ['false', false],
      ['FALSE', false],
      ['true', true],
      [' True ', true],
    ])('parses %j as %s', (value, expected) => {
      // #given an explicit repo-skills value
      mockInputs({'repo-skills': value})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then it is read case-insensitively and trimmed
      expect(result.success && result.data.repoSkills).toBe(expected)
    })

    it.each(['yes', '1', 'on'])('rejects %j instead of guessing', value => {
      // #given a value that is not true or false
      mockInputs({'repo-skills': value})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the error names the input and the valid values
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('repo-skills')
    })

    it('pins the false action metadata default', () => {
      // #given the committed action metadata
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the repo-skills input block
      const block = /\n {2}repo-skills:\n([\s\S]*?)(?=\n {2}[\w-]+:\n|\n\S)/.exec(actionYaml)?.[1] ?? ''

      // #then the opt-in is disabled by default
      expect(block.length).toBeGreaterThan(0)
      expect(block).toContain("default: 'false'")
    })
  })

  describe('system-prompt-append', () => {
    // The OpenCode instruction-entry cap: 256 KiB of the JSON-serialized value, which includes its two quotes.
    const LIMIT = 262144

    it('trims the text and carries it through', () => {
      // #given
      mockInputs({'system-prompt-append': '  Always cite sources.\n'})

      // #when
      const result = parseActionInputs()

      // #then
      expect(result.success && result.data.systemPromptAppend).toBe('Always cite sources.')
    })

    it.each([undefined, '', '   ', '\n\t  \n'])('parses %j to null', value => {
      // #given
      mockInputs(value === undefined ? {} : {'system-prompt-append': value})

      // #when
      const result = parseActionInputs()

      // #then
      expect(result.success && result.data.systemPromptAppend).toBeNull()
    })

    it('accepts a value serialized to exactly 256 KiB and rejects one byte more', () => {
      // #given the two quotes of the serialized form count against the limit
      const atLimit = 'a'.repeat(LIMIT - 2)
      const overLimit = 'a'.repeat(LIMIT - 1)

      // #when
      mockInputs({'system-prompt-append': atLimit})
      const accepted = parseActionInputs()
      mockInputs({'system-prompt-append': overLimit})
      const rejected = parseActionInputs()

      // #then
      expect(accepted.success && accepted.data.systemPromptAppend).toBe(atLimit)
      expect(rejected.success).toBe(false)
    })

    it.each([
      ['a multibyte character', 'é', 2],
      ['a quote', '"', 2],
      ['a backslash', '\\', 2],
      ['a newline', '\n', 2],
    ])('counts %s at its serialized size', (_name, char, bytes) => {
      // #given a value that serializes to exactly the limit, and one that serializes to two bytes more
      const edge = (repeat: number): string => `x${char.repeat(repeat)}x`
      const fits = (LIMIT - 4) / bytes

      // #when
      mockInputs({'system-prompt-append': edge(fits)})
      const accepted = parseActionInputs()
      mockInputs({'system-prompt-append': edge(fits + 1)})
      const rejected = parseActionInputs()

      // #then
      expect(accepted.success).toBe(true)
      expect(rejected.success).toBe(false)
    })

    it('names the input and its serialized size in the rejection, without any of its text', () => {
      // #given
      const marker = 'OPERATOR-TEXT-MARKER'
      mockInputs({'system-prompt-append': marker + 'a'.repeat(LIMIT)})

      // #when
      const result = parseActionInputs()

      // #then
      const message = result.success ? '' : result.error.message
      expect(message).toContain('system-prompt-append')
      expect(message).toContain(String(LIMIT + marker.length + 2))
      expect(message).not.toContain(marker)
    })

    it('does not register the text as a secret', () => {
      // #given
      mockInputs({'system-prompt-append': 'Policy text'})

      // #when
      parseActionInputs()

      // #then
      expect(mocks.setSecret).not.toHaveBeenCalledWith('Policy text')
    })

    it('documents the root-only trust boundary in action.yaml and gives the input no default', () => {
      // #given the committed action metadata
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the input block
      const block = /\n {2}system-prompt-append:\n([\s\S]*?)(?=\n {2}[\w-]+:\n|\n\S)/.exec(actionYaml)?.[1] ?? ''
      const description = block.replaceAll(/\s+/g, ' ')

      // #then
      expect(block.length).toBeGreaterThan(0)
      expect(block).not.toContain('default:')
      expect(description).toContain('root')
      expect(description).toContain('subagents')
      expect(description).toContain('static')
      expect(description).toContain('event payloads')
      expect(description).toContain('permissions')
      expect(description).toContain('secrets')
    })
  })

  describe('isolate-agent', () => {
    it.each(['', '  ', 'false', 'FALSE', ' False '])('does not treat %j as an isolation request', value => {
      // #when / #then
      expect(isIsolationRequested(value)).toBe(false)
    })

    it.each(['true', 'TRUE', 'banana', '0', 'yes'])(
      'treats %j as an isolation request, so an unparseable value never reads as off',
      value => {
        // #when / #then
        expect(isIsolationRequested(value)).toBe(true)
      },
    )

    it('defaults to false when the input is empty', () => {
      // #given no isolate-agent input
      mockInputs({})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the opt-in is off
      expect(result.success && result.data.isolateAgent).toBe(false)
    })

    it.each([
      ['false', false],
      ['FALSE', false],
      ['true', true],
      [' True ', true],
    ])('parses %j as %s', (value, expected) => {
      // #given an explicit isolate-agent value
      mockInputs({'isolate-agent': value})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then it is read case-insensitively and trimmed
      expect(result.success && result.data.isolateAgent).toBe(expected)
    })

    it.each(['yes', '1', 'on'])('rejects %j instead of silently opting out', value => {
      // #given a value that is not true or false
      mockInputs({'isolate-agent': value})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the error names the input and the valid values
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('isolate-agent')
    })

    it('pins the false action metadata default', () => {
      // #given the committed action metadata
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the isolate-agent input block
      const block = /\n {2}isolate-agent:\n([\s\S]*?)(?=\n {2}[\w-]+:\n|\n\S)/.exec(actionYaml)?.[1] ?? ''

      // #then the opt-in is disabled by default
      expect(block.length).toBeGreaterThan(0)
      expect(block).toContain("default: 'false'")
    })
  })

  describe('agent-state-home', () => {
    let workspace: string

    beforeEach(() => {
      workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inputs-state-home-')))
      vi.stubEnv('GITHUB_WORKSPACE', workspace)
    })

    afterEach(() => {
      fs.rmSync(workspace, {recursive: true, force: true})
    })

    it('is null when unset, with isolation on or off', () => {
      // #given no agent-state-home input
      mockInputs({'isolate-agent': 'true'})
      const isolated = parseActionInputs()
      mockInputs({})
      const plain = parseActionInputs()

      // #then there is nothing to hand over, and nothing is logged about it
      expect(isolated.success && isolated.data.agentStateHome).toBeNull()
      expect(plain.success && plain.data.agentStateHome).toBeNull()
      expect(mocks.info).not.toHaveBeenCalled()
    })

    it('resolves an absolute path inside the checkout when isolation is on', () => {
      // #given a state home under the checkout
      const stateHome = path.join(workspace, 'connect', 'state')
      mockInputs({'isolate-agent': 'true', 'agent-state-home': ` ${stateHome} `})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the trimmed path is carried through
      expect(result.success && result.data.agentStateHome).toBe(stateHome)
    })

    it('fails closed on a relative path', () => {
      // #given a relative value
      mockInputs({'isolate-agent': 'true', 'agent-state-home': 'connect/state'})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the error names the input and the rule
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('agent-state-home')
      expect(!result.success && result.error.message).toContain('absolute')
    })

    it('fails closed on a path outside the checkout', () => {
      // #given a path next to the checkout
      mockInputs({'isolate-agent': 'true', 'agent-state-home': `${workspace}-other/state`})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then
      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('inside the checkout')
    })

    it('fails closed on a symlink that leaves the checkout', () => {
      // #given a link in the checkout pointing out of it
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'inputs-state-out-'))
      try {
        fs.symlinkSync(elsewhere, path.join(workspace, 'link'))
        mockInputs({'isolate-agent': 'true', 'agent-state-home': path.join(workspace, 'link')})

        // #when parsing action inputs
        const result = parseActionInputs()

        // #then
        expect(result.success).toBe(false)
        expect(!result.success && result.error.message).toContain('symlink')
      } finally {
        fs.rmSync(elsewhere, {recursive: true, force: true})
      }
    })

    it('is ignored, with an info log, and not even validated, when isolation is off', () => {
      // #given an invalid value but no isolation
      mockInputs({'agent-state-home': 'relative/and/invalid'})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the run is not failed by it, it has no effect, and the operator is told why
      expect(result.success && result.data.agentStateHome).toBeNull()
      expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('agent-state-home'))
      expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('isolate-agent'))
    })

    it('is ignored when isolate-agent is explicitly false', () => {
      // #given isolation explicitly off and a valid value
      mockInputs({'isolate-agent': 'false', 'agent-state-home': path.join(workspace, 'state')})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then
      expect(result.success && result.data.agentStateHome).toBeNull()
      expect(mocks.info).toHaveBeenCalledTimes(1)
    })

    it('pins an empty action metadata default', () => {
      // #given the committed action metadata
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the agent-state-home input block
      const block = /\n {2}agent-state-home:\n([\s\S]*?)(?=\n {2}[\w-]+:\n|\n\S)/.exec(actionYaml)?.[1] ?? ''

      // #then it is optional with no default
      expect(block.length).toBeGreaterThan(0)
      expect(block).toContain('required: false')
      expect(block).not.toContain('default:')
    })
  })

  describe('with invalid inputs', () => {
    it('returns normalized brokered-push extra paths', () => {
      // #given consumer paths supplied through the action input
      mockInputs({'brokered-push-extra-paths': ' apps/, tools/cli '})

      // #when parsing action inputs
      const result = parseActionInputs()

      // #then the paths are normalized and threaded into ActionInputs
      expect(result.success).toBe(true)
      expect(result.success && result.data.brokeredPushExtraPaths).toEqual(['apps', 'tools/cli'])
    })

    it('pins the empty action metadata default for brokered-push extra paths', () => {
      // #given the committed action metadata
      const actionYaml = fs.readFileSync(path.resolve(import.meta.dirname, '../../../action.yaml'), 'utf8')

      // #when locating the brokered-push-extra-paths input block
      const block = actionYaml.slice(actionYaml.indexOf('brokered-push-extra-paths:'))

      // #then its metadata default keeps the opt-in disabled by default
      expect(block.length).toBeGreaterThan(0)
      expect(block.slice(0, block.indexOf('\n\n'))).toContain("default: ''")
    })

    it.each(['../etc', '/abs/path', 'docs/../.github/', '.github/', 'scripts/', 'package.json'])(
      'returns an error naming invalid brokered-push path %s',
      path => {
        // #given a malformed or protected extra path
        mockInputs({'brokered-push-extra-paths': path})

        // #when parsing action inputs
        const result = parseActionInputs()

        // #then parsing fails and identifies the offending entry
        expect(result.success).toBe(false)
        expect(!result.success && result.error.message).toContain(path)
      },
    )

    it('fails identically for malformed paths on workflow_dispatch-style input', () => {
      // #given a malformed path under the normal issue-comment context
      mockInputs({'brokered-push-extra-paths': 'docs/../.github/'})
      vi.stubEnv('GITHUB_EVENT_NAME', 'issue_comment')

      // #when parsing action inputs in the normal context and a manual-dispatch context
      const issueCommentResult = parseActionInputs()
      vi.stubEnv('GITHUB_EVENT_NAME', 'workflow_dispatch')
      const workflowDispatchResult = parseActionInputs()

      // #then the same parser error is returned independently of the trigger
      expect(issueCommentResult.success === false).toBe(true)
      expect(workflowDispatchResult.success === false).toBe(true)
      expect(issueCommentResult.success === false && issueCommentResult.error.message).toContain('docs/../.github/')
      expect(issueCommentResult.success === false && issueCommentResult.error.message).toContain('malformed')
      expect(issueCommentResult.success === false && workflowDispatchResult.success === false).toBe(true)
      expect(
        issueCommentResult.success === false &&
          workflowDispatchResult.success === false &&
          issueCommentResult.error.message,
      ).toBe(workflowDispatchResult.success ? '' : workflowDispatchResult.error.message)
    })

    it('returns error for missing github-token', () => {
      mockInputs({
        'github-token': '',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('github-token')
    })

    it('returns error for missing auth-json', () => {
      mockInputs({
        'auth-json': '',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('auth-json')
    })

    it('does not throw scrubbing INPUT_AUTH-JSON when the env var was never set', () => {
      // #given: valid auth-json input but no INPUT_AUTH-JSON env var present to delete
      expect(process.env['INPUT_AUTH-JSON']).toBeUndefined()
      mockInputs({})

      // #when
      const result = parseActionInputs()

      // #then: delete on a non-existent property is a no-op and does not throw
      expect(result.success).toBe(true)
      expect(process.env['INPUT_AUTH-JSON']).toBeUndefined()
    })

    it('returns error for invalid auth-json (not valid JSON)', () => {
      mockInputs({
        'auth-json': 'not-valid-json',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('auth-json')
      expect(!result.success && result.error.message).toContain('valid JSON')
    })

    it('returns error for invalid output-mode value listing valid values', () => {
      mockInputs({
        'output-mode': 'side-quest',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('Invalid output-mode value')
      expect(!result.success && result.error.message).toContain('auto, working-dir, branch-pr')
    })

    describe('expect-delivery', () => {
      it.each([
        ['', {kind: 'off'}],
        ['  comment:12  ', {kind: 'comment', number: 12}],
        ['update:7', {kind: 'update', number: 7}],
        ['infer', {kind: 'infer'}],
        [' infer\n', {kind: 'infer'}],
      ])('parses %j', (raw, expected) => {
        mockInputs({'expect-delivery': raw})

        const result = parseActionInputs()

        expect(result.success && result.data.expectDelivery).toEqual(expected)
      })

      it('is off when the input is unset', () => {
        mockInputs({})

        const result = parseActionInputs()

        expect(result.success && result.data.expectDelivery).toEqual({kind: 'off'})
      })

      it.each([
        'comment:',
        'comment:0',
        'comment:-1',
        'comment:1.5',
        'comment:01',
        'pr',
        'infer:1',
        'Infer',
        'comment',
      ])('rejects %j with a value-free error naming the input', raw => {
        mockInputs({'expect-delivery': raw})

        const result = parseActionInputs()

        expect(result.success).toBe(false)
        const message = !result.success && result.error.message
        expect(message).toContain('expect-delivery')
        expect(message).not.toContain(`"${raw}"`)
      })

      it('rejects a number beyond the safe integer range', () => {
        mockInputs({'expect-delivery': 'comment:99999999999999999999'})

        const result = parseActionInputs()

        expect(result.success).toBe(false)
      })
    })

    it('returns error for invalid response-mode value listing valid values', () => {
      mockInputs({
        'response-mode': 'post-to-slack',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('Invalid response-mode value')
      expect(!result.success && result.error.message).toContain('github, none')
    })

    it('returns error for invalid session-retention (negative)', () => {
      mockInputs({
        'session-retention': '-5',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('session-retention')
    })

    it('returns error for invalid session-retention (not a number)', () => {
      mockInputs({
        'session-retention': 'abc',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('session-retention')
    })

    it('returns error for invalid server-bootstrap-timeout (negative)', () => {
      mockInputs({
        'server-bootstrap-timeout': '-5',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('server-bootstrap-timeout')
    })

    it('returns error for invalid server-bootstrap-timeout (not a number)', () => {
      mockInputs({
        'server-bootstrap-timeout': 'abc',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('server-bootstrap-timeout')
    })

    it('returns an error when s3-backup is true and s3-bucket is empty without echoing values', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': '   ',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toBe('s3-bucket is required')
      expect(!result.success && result.error.message).not.toContain('   ')
      expect(!result.success && result.error.message).not.toContain('true')
    })

    it('rejects an insecure endpoint by default', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'http://internal',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('https')
    })

    it('rejects a link-local endpoint', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'https://169.254.169.254',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('cloud instance metadata services')
    })

    it('rejects a non-metadata link-local endpoint', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'https://169.254.1.1',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('loopback, link-local, or private network addresses')
    })

    it('rejects cloud metadata service endpoints even when insecure endpoints are allowed', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'http://169.254.169.254',
        's3-allow-insecure-endpoint': 'true',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('cloud instance metadata services')
    })

    it('rejects an invalid prefix', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-prefix': '../other-repo',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('prefix')
      expect(!result.success && result.error.message.startsWith('s3-prefix')).toBe(true)
    })

    it('starts an endpoint error with the s3-endpoint input name', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'http://internal',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message.startsWith('s3-endpoint')).toBe(true)
    })

    it('rejects an unknown s3-sse-encryption value and names the input', () => {
      mockInputs({
        's3-backup': 'false',
        's3-sse-encryption': 'aes256',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toBe("s3-sse-encryption: must be either 'aws:kms' or 'AES256'")
    })

    it('rejects s3-sse-kms-key-id with s3-sse-encryption AES256 and names the key input', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-sse-encryption': 'AES256',
        's3-sse-kms-key-id': 'kms-key-123',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('s3-sse-kms-key-id')
      expect(!result.success && result.error.message).not.toContain('kms-key-123')
    })

    it('rejects s3-sse-kms-key-id with a custom endpoint and no s3-sse-encryption', () => {
      mockInputs({
        's3-backup': 'true',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'https://account.r2.cloudflarestorage.com',
        's3-sse-kms-key-id': 'kms-key-123',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('s3-sse-kms-key-id')
      expect(!result.success && result.error.message).not.toContain('kms-key-123')
    })
  })

  describe('edge cases', () => {
    it('rejects zero for session-retention (must be positive)', () => {
      mockInputs({
        'session-retention': '0',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
    })

    it('rejects zero for server-bootstrap-timeout (must be positive)', () => {
      mockInputs({
        'server-bootstrap-timeout': '0',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
    })

    it('trims whitespace from string inputs', () => {
      mockInputs({
        'github-token': '  ghp_test123  ',
        'auth-json': '  {"anthropic":{"type":"api","key":"sk-ant-test"}}  ',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.githubToken).toBe('ghp_test123')
      expect(result.success && result.data.authJson).toBe('{"anthropic":{"type":"api","key":"sk-ant-test"}}')
    })

    it('handles s3-backup case insensitivity', () => {
      mockInputs({
        's3-backup': 'TRUE',
        's3-bucket': 'my-bucket',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.enabled).toBe(true)
    })

    it('keeps storeConfig disabled when s3-backup is false', () => {
      mockInputs({
        's3-backup': 'false',
        's3-bucket': 'my-bucket',
        's3-endpoint': 'http://internal',
        's3-prefix': '../other-repo',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.storeConfig.enabled).toBe(false)
    })
  })

  describe('RFC-013 SDK execution inputs', () => {
    it('parses agent input with null default when not provided', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.agent).toBeNull()
    })

    it('parses custom agent input', () => {
      mockInputs({
        agent: 'CustomAgent',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.agent).toBe('CustomAgent')
    })

    it('parses model input correctly', () => {
      mockInputs({
        model: 'anthropic/claude-sonnet-4-20250514',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.model).toEqual({
        providerID: 'anthropic',
        modelID: 'claude-sonnet-4-20250514',
      })
    })

    it('returns null model when not specified', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.model).toBeNull()
    })

    it('parses timeout input with default value', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.timeoutMs).toBe(1800000)
    })

    it('parses custom timeout input', () => {
      mockInputs({
        timeout: '300000',
      })

      const result = parseActionInputs()
      expect(result.success).toBe(true)
      expect(result.success && result.data.timeoutMs).toBe(300000)
    })

    it('parses systematic-version input with default value', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.systematicVersion).toBe(DEFAULT_SYSTEMATIC_VERSION)
    })

    it('parses custom systematic-version input', () => {
      mockInputs({
        'systematic-version': '2.2.0',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.systematicVersion).toBe('2.2.0')
    })

    it('accepts zero timeout for no limit', () => {
      mockInputs({
        timeout: '0',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.timeoutMs).toBe(0)
    })

    it('parses server-bootstrap-timeout input with default value', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.serverBootstrapTimeoutMs).toBe(5000) // DEFAULT_SERVER_BOOTSTRAP_TIMEOUT_MS
    })

    it('parses custom server-bootstrap-timeout input', () => {
      mockInputs({
        'server-bootstrap-timeout': '12000',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.serverBootstrapTimeoutMs).toBe(12000)
    })

    it('leaves a server-bootstrap-timeout within the maximum unchanged and does not warn', () => {
      mockInputs({
        'server-bootstrap-timeout': '120000',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.serverBootstrapTimeoutMs).toBe(120_000)
      expect(mocks.warning).not.toHaveBeenCalled()
    })

    it('clips a server-bootstrap-timeout above the maximum and warns', () => {
      mockInputs({
        'server-bootstrap-timeout': '600000',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.serverBootstrapTimeoutMs).toBe(120_000)
      expect(mocks.warning).toHaveBeenCalledWith(
        expect.stringContaining('server-bootstrap-timeout of 600000ms exceeds the maximum of 120000ms'),
      )
    })

    it('leaves the unset server-bootstrap-timeout default unchanged and does not warn', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.serverBootstrapTimeoutMs).toBe(5000) // DEFAULT_SERVER_BOOTSTRAP_TIMEOUT_MS
      expect(mocks.warning).not.toHaveBeenCalled()
    })

    it('parses dedup-window with default value', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.dedupWindow).toBe(600000)
    })

    it('parses custom dedup-window', () => {
      mockInputs({
        'dedup-window': '300000',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.dedupWindow).toBe(300000)
    })

    it('accepts zero dedup-window to disable dedup', () => {
      mockInputs({
        'dedup-window': '0',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.dedupWindow).toBe(0)
    })

    it('returns error for invalid dedup-window value', () => {
      mockInputs({
        'dedup-window': 'not-a-number',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('dedup-window')
    })

    it('returns error for invalid model format (no slash)', () => {
      mockInputs({
        model: 'invalid-model',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('Invalid model format')
    })

    it('returns error for invalid opencode-config (not valid JSON)', () => {
      mockInputs({
        'opencode-config': 'not-valid-json',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('opencode-config')
      expect(!result.success && result.error.message).toContain('valid JSON')
    })

    it('returns error when opencode-config is JSON null literal', () => {
      mockInputs({
        'opencode-config': 'null',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('opencode-config')
      expect(!result.success && result.error.message).toContain('JSON object')
    })

    it('returns error when opencode-config is a JSON array', () => {
      mockInputs({
        'opencode-config': '[1,2,3]',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('opencode-config')
      expect(!result.success && result.error.message).toContain('JSON object')
    })

    it('returns error when opencode-config is a JSON string literal', () => {
      mockInputs({
        'opencode-config': '"literal"',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(false)
      expect(!result.success && result.error.message).toContain('opencode-config')
      expect(!result.success && result.error.message).toContain('JSON object')
    })
  })

  describe('with valid opencode-config', () => {
    it('parses valid JSON object in opencode-config', () => {
      mockInputs({
        'opencode-config': '{"model": "claude-opus-4", "temperature": 0.7}',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.opencodeConfig).toBe('{"model": "claude-opus-4", "temperature": 0.7}')
    })

    it('sets opencodeConfig to null when empty string', () => {
      mockInputs({
        'opencode-config': '',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.opencodeConfig).toBe(null)
    })

    it('parses systematic-config when provided', () => {
      mockInputs({
        'systematic-config': '{"mode":"strict"}',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.systematicConfig).toBe('{"mode":"strict"}')
    })

    it('sets systematicConfig to null when empty string', () => {
      mockInputs({
        'systematic-config': '',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.systematicConfig).toBe(null)
    })
  })

  // --- agent contract tests ---

  describe('agent parsing (no default)', () => {
    it('defaults to null when agent is not provided', () => {
      mockInputs({})

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.agent).toBeNull()
    })

    it('parses explicit agent value', () => {
      mockInputs({
        agent: 'custom-agent',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.agent).toBe('custom-agent')
    })

    it('trims whitespace from agent input', () => {
      mockInputs({
        agent: '  my-agent  ',
      })

      const result = parseActionInputs()

      expect(result.success).toBe(true)
      expect(result.success && result.data.agent).toBe('my-agent')
    })
  })
})

describe('parseModelInput', () => {
  it('parses valid provider/model format', () => {
    const result = parseModelInput('anthropic/claude-sonnet-4-20250514')

    expect(result).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-20250514',
    })
  })

  it('handles model IDs with multiple slashes', () => {
    const result = parseModelInput('openai/gpt-4/turbo')

    expect(result).toEqual({
      providerID: 'openai',
      modelID: 'gpt-4/turbo',
    })
  })

  it('trims whitespace from input', () => {
    const result = parseModelInput('  anthropic/claude-sonnet-4-20250514  ')

    expect(result).toEqual({
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-20250514',
    })
  })

  it('splits the variant off at the first "#" after the first "/"', () => {
    // #given a model id that contains "/" followed by a variant
    const input = ' openai/gpt-4/turbo#xhigh '

    // #when
    const result = parseModelInput(input)

    // #then
    expect(result).toStrictEqual({providerID: 'openai', modelID: 'gpt-4/turbo', variant: 'xhigh'})
  })

  it('omits the variant key for a plain value', () => {
    // #given / #when
    const result = parseModelInput('anthropic/m')

    // #then
    expect(result).toStrictEqual({providerID: 'anthropic', modelID: 'm'})
  })

  it.each([
    ['anthropic/m#', 'Variant cannot be empty'],
    ['anthropic/m#a#b', 'Only one "#"'],
    ['anthropic/m##', 'Only one "#"'],
    ['anthropic/#v', 'Model ID cannot be empty'],
    ['anthro#pic/m', 'Provider cannot contain "#"'],
  ])('rejects %s and names the input', (input, reason) => {
    // #given / #when
    const parse = () => parseModelInput(input)

    // #then
    expect(parse).toThrow('Invalid model format in input "model"')
    expect(parse).toThrow(reason)
  })

  it('throws error for input without slash', () => {
    expect(() => parseModelInput('no-slash')).toThrow('Invalid model format')
    expect(() => parseModelInput('no-slash')).toThrow('provider/model')
  })

  it('throws error for empty provider', () => {
    expect(() => parseModelInput('/claude-sonnet')).toThrow('Provider cannot be empty')
  })

  it('throws error for empty model ID', () => {
    expect(() => parseModelInput('anthropic/')).toThrow('Model ID cannot be empty')
  })

  it('throws error for empty string', () => {
    expect(() => parseModelInput('')).toThrow('Invalid model format')
  })

  it('throws error for whitespace-only string', () => {
    expect(() => parseModelInput('   ')).toThrow('Invalid model format')
  })
})

describe('parseActionInputs tracing inputs', () => {
  const ENDPOINT = 'https://collector-canary.example.test/api/public/otel/v1/traces'
  const HEADERS =
    'Authorization: Basic cGstbGYtY2FuYXJ5LTAwMDE6c2stbGYtY2FuYXJ5LTAwMDItc2VjcmV0\nx-langfuse-ingestion-version: 4'

  beforeEach(() => {
    vi.clearAllMocks()
    setGitHubPayload({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('is off by default, and says nothing and masks nothing for it', () => {
    // #given neither input
    mockInputs({})

    // #when
    const result = parseActionInputs()

    // #then
    expect(result.success && result.data.tracing).toEqual({enabled: false})
    expect(mocks.warning).not.toHaveBeenCalled()
    expect(mocks.notice).not.toHaveBeenCalled()
    // only the github token and the auth json: the tracing inputs add no registration when empty
    expect(mocks.setSecret).toHaveBeenCalledTimes(2)
  })

  it('is on with the endpoint and the headers when both are set, and masks them', () => {
    // #given
    mockInputs({'trace-endpoint': ENDPOINT, 'trace-headers': HEADERS})

    // #when
    const result = parseActionInputs()

    // #then
    expect(result.success && result.data.tracing).toEqual({
      enabled: true,
      url: ENDPOINT,
      headers: [
        {name: 'Authorization', value: 'Basic cGstbGYtY2FuYXJ5LTAwMDE6c2stbGYtY2FuYXJ5LTAwMDItc2VjcmV0'},
        {name: 'x-langfuse-ingestion-version', value: '4'},
      ],
    })
    expect(mocks.setSecret).toHaveBeenCalledWith(ENDPOINT)
    expect(mocks.setSecret).toHaveBeenCalledWith(HEADERS)
    expect(mocks.setSecret).toHaveBeenCalledWith('sk-lf-canary-0002-secret')
    expect(mocks.warning).not.toHaveBeenCalled()
  })

  it('removes both INPUT_ variables from the process environment after parsing', () => {
    // #given the runner's names for the two inputs (hyphen preserved), as for auth-json
    vi.stubEnv('INPUT_TRACE-ENDPOINT', ENDPOINT)
    vi.stubEnv('INPUT_TRACE-HEADERS', HEADERS)
    mockInputs({'trace-endpoint': ENDPOINT, 'trace-headers': HEADERS})

    // #when
    const result = parseActionInputs()

    // #then the server child, which inherits the process environment, cannot see either
    expect(result.success).toBe(true)
    expect(process.env['INPUT_TRACE-ENDPOINT']).toBeUndefined()
    expect(process.env['INPUT_TRACE-HEADERS']).toBeUndefined()
  })

  it('removes both INPUT_ variables when the inputs are refused too', () => {
    vi.stubEnv('INPUT_TRACE-ENDPOINT', 'http://collector.example.test/v1/traces')
    vi.stubEnv('INPUT_TRACE-HEADERS', HEADERS)
    mockInputs({'trace-endpoint': 'http://collector.example.test/v1/traces', 'trace-headers': HEADERS})

    parseActionInputs()

    expect(process.env['INPUT_TRACE-ENDPOINT']).toBeUndefined()
    expect(process.env['INPUT_TRACE-HEADERS']).toBeUndefined()
  })

  it('never fails the run for a bad endpoint or header: tracing is off with one warning and the rest parses', () => {
    // #given an http endpoint to a public host, and a header line with no colon
    mockInputs({'trace-endpoint': 'http://collector.example.test/v1/traces', prompt: 'Still runs'})
    const badEndpoint = parseActionInputs()
    vi.clearAllMocks()
    mockInputs({'trace-endpoint': ENDPOINT, 'trace-headers': 'no colon here', prompt: 'Still runs'})
    const badHeader = parseActionInputs()

    // #then both parse, with tracing off and the other inputs intact
    expect(badEndpoint.success && badEndpoint.data.tracing).toEqual({enabled: false})
    expect(badHeader.success && badHeader.data.tracing).toEqual({enabled: false})
    expect(badHeader.success && badHeader.data.prompt).toBe('Still runs')
    expect(mocks.warning).toHaveBeenCalledTimes(1)
    expect(String(mocks.warning.mock.calls[0]?.[0])).toContain('trace-headers line 1')
  })

  it('is on with one notice, and no headers, for an endpoint with empty headers', () => {
    mockInputs({'trace-endpoint': ENDPOINT})

    const result = parseActionInputs()

    expect(result.success && result.data.tracing).toEqual({enabled: true, url: ENDPOINT, headers: []})
    expect(mocks.notice).toHaveBeenCalledTimes(1)
    expect(mocks.warning).not.toHaveBeenCalled()
  })

  describe('when a required input fails before the tracing inputs are reached', () => {
    const BASIC = 'Basic cGstbGYtY2FuYXJ5LTAwMDE6c2stbGYtY2FuYXJ5LTAwMDItc2VjcmV0'
    const HEADERS = `Authorization: ${BASIC}\nx-langfuse-ingestion-version: 4`

    it.each([
      ['an empty github-token', {'github-token': ''}],
      ['an empty auth-json', {'auth-json': ''}],
      ['an auth-json that is not JSON', {'auth-json': 'not json'}],
    ])('still masks every form of the headers and removes both variables, for %s', (_name, bad) => {
      // #given both tracing inputs set (as the runner exports them) and a required input that fails
      vi.stubEnv('INPUT_TRACE-ENDPOINT', ENDPOINT)
      vi.stubEnv('INPUT_TRACE-HEADERS', HEADERS)
      mockInputs({'trace-endpoint': ENDPOINT, 'trace-headers': HEADERS, ...bad})

      // #when
      const result = parseActionInputs()

      // #then the run fails on the required input, and nothing of the tracing inputs is left unmasked or in the environment
      expect(result.success).toBe(false)
      const masked = mocks.setSecret.mock.calls.map(call => String(call[0]))
      for (const form of [
        ENDPOINT,
        HEADERS,
        BASIC,
        'cGstbGYtY2FuYXJ5LTAwMDE6c2stbGYtY2FuYXJ5LTAwMDItc2VjcmV0',
        'sk-lf-canary-0002-secret',
      ]) {
        expect(masked).toContain(form)
      }
      expect(process.env['INPUT_TRACE-ENDPOINT']).toBeUndefined()
      expect(process.env['INPUT_TRACE-HEADERS']).toBeUndefined()
    })

    it('masks each value once on a run that goes on, and logs no tracing message for a run that fails early', () => {
      // #given a good run, and then a failing one
      mockInputs({'trace-endpoint': ENDPOINT, 'trace-headers': HEADERS})
      parseActionInputs()
      const maskedOnce = mocks.setSecret.mock.calls.map(call => String(call[0])).filter(value => value === ENDPOINT)
      vi.clearAllMocks()
      mockInputs({
        'trace-endpoint': 'http://collector.example.test/v1/traces',
        'trace-headers': HEADERS,
        'github-token': '',
      })
      parseActionInputs()

      // #then the endpoint is registered once for a run that parses, and a run that fails early warns about nothing
      expect(maskedOnce).toEqual([ENDPOINT])
      expect(mocks.warning).not.toHaveBeenCalled()
    })
  })
})

describe('parseActionInputs with the run’s secret registry and trace inputs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setGitHubPayload({})
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  const registryWith = () => {
    const masker = vi.fn<(value: string) => void>()
    return {registry: createSecretRegistry(masker), masker}
  }

  it('masks the GitHub token and the AWS keys through the registry, so the scrubber learns them', () => {
    // #given
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'AKIAEXAMPLEKEY123456')
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret-example-value-0001')
    mockInputs({'github-token': 'ghp_registryToken1234567'})
    const {registry, masker} = registryWith()

    // #when
    const result = parseActionInputs({registry})

    // #then GitHub was told (through the registry's masker), and the registry remembers every one
    expect(result.success).toBe(true)
    for (const value of ['ghp_registryToken1234567', 'AKIAEXAMPLEKEY123456', 'aws-secret-example-value-0001']) {
      expect(masker).toHaveBeenCalledWith(value)
      expect(registry.literals()).toContain(value)
    }
  })

  it('masks auth-json whole with GitHub alone, and gives the registry each of its leaves', () => {
    // #given
    const authJson = '{"anthropic":{"type":"api","key":"sk-ant-registry-leaf-0001"}}'
    mockInputs({'auth-json': authJson})
    const {registry, masker} = registryWith()

    // #when
    parseActionInputs({registry})

    // #then the whole document goes through core.setSecret directly (it may be longer than the scrubber matches)
    expect(mocks.setSecret).toHaveBeenCalledWith(authJson)
    expect(masker).not.toHaveBeenCalledWith(authJson)
    expect(registry.literals()).toContain('sk-ant-registry-leaf-0001')
    expect(registry.literals()).not.toContain(authJson)
    expect(registry.matchable()).toBe(true)
  })

  it('gives the registry the leaves of opencode-config, even when the document is refused afterwards', () => {
    // #given a config that is valid JSON but not an object
    const config = '["mcp-header-token-leaf-0001"]'
    mockInputs({'opencode-config': config})
    const {registry} = registryWith()

    // #when
    const result = parseActionInputs({registry})

    // #then
    expect(result.success).toBe(false)
    expect(registry.literals()).toContain('mcp-header-token-leaf-0001')
  })

  it('gives the registry the header token of a valid opencode-config', () => {
    // #given
    mockInputs({
      'opencode-config': JSON.stringify({mcp: {remote: {headers: {Authorization: 'Bearer mcp-header-token-9999'}}}}),
    })
    const {registry} = registryWith()

    // #when
    const result = parseActionInputs({registry})

    // #then
    expect(result.success).toBe(true)
    expect(registry.literals()).toContain('Bearer mcp-header-token-9999')
  })

  it('uses the trace inputs the run already read: it reads and removes nothing, and never reads them again', () => {
    // #given the run read them first and handed over the result
    vi.stubEnv('INPUT_TRACE-ENDPOINT', 'left-alone-by-bootstrap')
    mockInputs({'trace-endpoint': 'https://never-read.example.test/v1/traces'})
    const handed = {enabled: true, url: 'https://handed.example.test/v1/traces', headers: []} as const

    // #when
    const result = parseActionInputs({tracing: handed})

    // #then
    expect(result.success && result.data.tracing).toEqual(handed)
    expect(mocks.getInput).not.toHaveBeenCalledWith('trace-endpoint')
    expect(mocks.getInput).not.toHaveBeenCalledWith('trace-headers')
    expect(process.env['INPUT_TRACE-ENDPOINT']).toBe('left-alone-by-bootstrap')
  })

  it('reads the trace inputs itself, through the registry, when none were handed over', () => {
    // #given
    mockInputs({'trace-endpoint': 'https://collector-self-read.example.test/v1/traces'})
    const {registry, masker} = registryWith()

    // #when
    const result = parseActionInputs({registry})

    // #then
    expect(result.success && result.data.tracing.enabled).toBe(true)
    expect(masker).toHaveBeenCalledWith('https://collector-self-read.example.test/v1/traces')
  })
})
