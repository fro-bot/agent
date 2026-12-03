import {describe, expect, it} from 'vitest'

import {createScrubber} from './scrub.js'
import {exportableSessionId, isTraceSessionId} from './session-id.js'

const GITHUB_PAT = ['ghp_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('')

describe('isTraceSessionId', () => {
  it.each([
    'fro-bot/agent:issue-42',
    'marcusrbrown/tokentoilet:pr-1793',
    'acme/secret-santa:issue-3',
    'acme/api-key-manager:pr-2',
    'acme/password-manager:issue-42',
    'acme/repo.name_x:discussion-7',
    'acme/repo:schedule-1a2b3c4d-9001',
    'acme/repo:dispatch-77-build_and_test',
    `acme/repo:pr-${'k'.repeat(200 - 'acme/repo:pr-'.length)}`,
  ])('accepts %s verbatim', id => {
    expect(isTraceSessionId(id)).toBe(true)
  })

  it.each([
    ['a space', 'acme/repo:issue 42'],
    ['a newline', 'acme/repo:issue-42\n'],
    ['a control character', 'acme/repo:issue-\u000042'],
    ['a bracket', 'acme/repo:issue-[42]'],
    ['a redaction marker', 'acme/tokentoilet:[REDACTED]'],
    ['no key', 'acme/repo:'],
    ['no repository', 'acme:issue-42'],
    ['an owner with an underscore', 'ac_me/repo:issue-42'],
    ['an owner over 39 characters', `${'a'.repeat(40)}/repo:issue-42`],
    ['a repository over 100 characters', `acme/${'r'.repeat(101)}:issue-42`],
    ['a total length over 200', `acme/repo:pr-${'k'.repeat(200)}`],
    ['the old hashed form', 'sha256:0123456789abcdef0123456789abcdef'],
    ['a lone high surrogate', 'acme/repo:issue-\uD800'],
    ['a lone low surrogate', 'acme/repo:issue-\uDC00'],
    ['a well-formed astral character', 'acme/repo:issue-\u{1F600}'],
    ['an empty string', ''],
  ])('refuses %s', (_label, id) => {
    expect(isTraceSessionId(id)).toBe(false)
  })

  it('refuses a credential in the owner position, which is over 39 characters and holds an underscore', () => {
    expect(isTraceSessionId(`${GITHUB_PAT}/repo:issue-42`)).toBe(false)
  })

  it.each([undefined, null, 42, {}])('refuses a non-string: %s', value => {
    expect(isTraceSessionId(value)).toBe(false)
  })
})

describe('exportableSessionId', () => {
  it.each(['marcusrbrown/tokentoilet:pr-1793', 'acme/secret-santa:issue-3', 'acme/api-key-manager:pr-2'])(
    'returns %s whole, though the name/value rule would redact it',
    id => {
      const scrubber = createScrubber({env: {}})
      expect(scrubber.scrub(id)).not.toMatchObject({text: id})
      expect(exportableSessionId(id, scrubber)).toBe(id)
    },
  )

  it.each([
    ['the repository', `acme/${GITHUB_PAT}:issue-1`],
    ['the key', `acme/repo:${GITHUB_PAT}`],
  ])('drops an id with a GitHub token shape in %s', (_label, id) => {
    expect(isTraceSessionId(id)).toBe(true)
    expect(exportableSessionId(id, createScrubber({env: {}}))).toBeUndefined()
  })

  it('drops an id holding a literal registered at creation', () => {
    const scrubber = createScrubber({env: {}, extraSecrets: ['post-entry-password-0002']})
    expect(exportableSessionId('fro-bot/agent:issue-post-entry-password-0002', scrubber)).toBeUndefined()
  })

  it('drops an id holding a literal added after creation', () => {
    const id = 'fro-bot/agent:issue-post-entry-password-0002'
    const scrubber = createScrubber({env: {}})
    expect(exportableSessionId(id, scrubber)).toBe(id)
    scrubber.addLiterals?.(['post-entry-password-0002'])
    expect(exportableSessionId(id, scrubber)).toBeUndefined()
  })

  it('drops an id outside the grammar, whatever the scrubber says', () => {
    expect(exportableSessionId('acme/repo:issue 42', createScrubber({env: {}}))).toBeUndefined()
  })
})
