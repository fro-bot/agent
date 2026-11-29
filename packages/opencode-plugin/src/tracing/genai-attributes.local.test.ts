/** What a local trace says about itself: the automation label, the repository and the trace name (fro-bot/agent#2420). */

import type {Scrubber} from './content.js'
import type {ActionIdentity} from './settings.js'
import type {SpanRecord} from './turn-model.js'

import {describe, expect, it} from 'vitest'

import {chat, exported, invoke, rewritingScrubber, scrubber, tool} from './genai-attributes.testing.js'

const ENVIRONMENT = 'langfuse.environment'
const REPOSITORY = 'langfuse.trace.metadata.repository'
const TRACE_NAME = 'langfuse.trace.name'

const IDENTITY: ActionIdentity = {
  repository: 'fro-bot/agent',
  runId: '4242',
  attempt: '2',
  job: 'fro-bot',
  trigger: 'issue_comment',
}

const kinds = (overrides: {sessionId?: string; rootSessionId?: string; parentSpanId?: string} = {}): SpanRecord[] => [
  chat(overrides),
  tool(overrides),
  invoke(overrides),
]

describe('the automation label', () => {
  it('sets the environment on every span of a trace whose root session id starts with ses_aut_', () => {
    // #given each kind of span in an automation root's own session
    const records = kinds({sessionId: 'ses_aut_1f3c', rootSessionId: 'ses_aut_1f3c'})

    // #then Langfuse reads the environment from the span, so every span carries it
    for (const record of records) expect(exported(record).attributes[ENVIRONMENT]).toBe('automation')
  })

  it('labels a subagent of an automation root, which has an ordinary id of its own', () => {
    // #given a child session whose root is an automation session
    const records = kinds({sessionId: 'ses_child', rootSessionId: 'ses_aut_1f3c', parentSpanId: 'span-parent'})

    // #then the trace's root decides, not the span's own session
    for (const record of records) expect(exported(record).attributes[ENVIRONMENT]).toBe('automation')
  })

  it('does not label an automation-looking child of an ordinary root', () => {
    // #given a child session with the prefix under a root that does not have it
    const records = kinds({sessionId: 'ses_aut_1f3c', rootSessionId: 'ses_root', parentSpanId: 'span-parent'})

    // #then the trace is not an automation trace
    for (const record of records) expect(exported(record).attributes[ENVIRONMENT]).toBeUndefined()
  })

  it.each([
    'ses_e05a71eb4ffe5GLGoB4qxt6zeK',
    'ses_aut',
    'ses_auto_1',
    'xses_aut_1',
    'SES_AUT_1',
    ' ses_aut_1',
    'aut_1',
    '',
  ])('leaves the environment unset for the root session id %j', rootSessionId => {
    // #given a root session id that does not start with the prefix
    for (const record of kinds({rootSessionId})) {
      // #then Langfuse falls back to its default
      expect(exported(record).attributes[ENVIRONMENT]).toBeUndefined()
    }
  })

  it('labels in Action mode too', () => {
    // #given an automation root in an Action run
    for (const record of kinds({rootSessionId: 'ses_aut_1f3c'})) {
      // #then
      expect(exported(record, {identity: IDENTITY}).attributes[ENVIRONMENT]).toBe('automation')
    }
  })

  it('is exported whole even when the scrubber would rewrite it', () => {
    // #given a scrubber that rewrites every string it sees
    const span = exported(invoke({rootSessionId: 'ses_aut_1f3c'}), {}, rewritingScrubber)

    // #then the label is fixed text: Langfuse would read a rewritten one as another environment
    expect(span.attributes[ENVIRONMENT]).toBe('automation')
  })
})

describe('the local repository', () => {
  const REPO = {repository: 'acme/widget'}

  it('is set on a root span as Langfuse trace metadata, and nothing else of the run identity', () => {
    // #given a root span with the repository its pipeline resolved
    const {attributes} = exported(invoke(), REPO)

    // #then only the one Langfuse key is set
    expect(attributes[REPOSITORY]).toBe('acme/widget')
    expect(attributes['fro_bot.repository']).toBeUndefined()
    expect(Object.keys(attributes).filter(name => name.startsWith('langfuse.trace.metadata'))).toEqual([REPOSITORY])
  })

  it('is never set on a span that has a parent', () => {
    // #given each kind of span under a parent, with the repository on offer
    for (const record of kinds({parentSpanId: 'span-parent'})) {
      // #then none carries it
      expect(exported(record, REPO).attributes[REPOSITORY]).toBeUndefined()
    }
  })

  it('is set on a continuation root, which is parentless too', () => {
    expect(exported(chat({parentSpanId: undefined}), REPO).attributes[REPOSITORY]).toBe('acme/widget')
  })

  it('sets nothing when no repository was resolved', () => {
    expect(exported(invoke()).attributes[REPOSITORY]).toBeUndefined()
  })

  it('never overwrites the Action run’s repository', () => {
    // #given a root span in a run whose launcher declared another repository
    const {attributes} = exported(invoke(), {...REPO, identity: IDENTITY})

    // #then the run's identity stands
    expect(attributes[REPOSITORY]).toBe('fro-bot/agent')
    expect(attributes['fro_bot.repository']).toBe('fro-bot/agent')
  })

  it('is attached only after the scrub, and only when the scrub leaves it exactly as it was', () => {
    // #given a scrubber that rewrites every string it sees
    const span = exported(invoke(), REPO, rewritingScrubber)

    // #then the label is left off: a rewritten slug would group a repository's traces under a name it does not have
    expect(span.attributes[REPOSITORY]).toBeUndefined()
    expect(Object.values(span.attributes).flat()).not.toContain('[REDACTED:11]')
  })

  it.each([
    ['a redaction marker', {ok: true, text: '[REDACTED:11]', redactions: 1} as const],
    ['an omission marker', {ok: true, text: '[omitted]', redactions: 0} as const],
    ['a changed slug', {ok: true, text: 'acme/other', redactions: 0} as const],
    ['a refusal', {ok: false, reason: 'too-long'} as never],
  ])('never exports %s as the repository', (_name, outcome) => {
    // #given a scrubber that answers for the slug with this
    const scrubbing: Scrubber = {...scrubber, scrub: text => (text === 'acme/widget' ? outcome : scrubber.scrub(text))}

    // #then the root goes without the label
    const {attributes} = exported(invoke(), REPO, scrubbing)
    expect(attributes[REPOSITORY]).toBeUndefined()
    expect(Object.values(attributes).flat()).not.toContain('[REDACTED:11]')
  })

  it('leaves the label off when the safety net says a literal of it survived, or the scrubber throws', () => {
    const surviving: Scrubber = {...scrubber, survived: text => text === 'acme/widget'}
    const throwing: Scrubber = {
      ...scrubber,
      scrub: text => {
        if (text === 'acme/widget') throw new Error('boom')
        return scrubber.scrub(text)
      },
    }

    expect(exported(invoke(), REPO, surviving).attributes[REPOSITORY]).toBeUndefined()
    expect(exported(invoke(), REPO, throwing).attributes[REPOSITORY]).toBeUndefined()
  })

  it('scrubs the slug apart from the span, so a scrub of everything else does not decide it', () => {
    // #given a scrubber that rewrites everything except the slug itself
    const selective: Scrubber = {
      ...scrubber,
      scrub: text =>
        text === 'acme/widget' ? scrubber.scrub(text) : {ok: true, text: `[REDACTED:${text.length}]`, redactions: 1},
    }

    expect(exported(invoke(), REPO, selective).attributes[REPOSITORY]).toBe('acme/widget')
  })
})

describe('the trace name option', () => {
  it('names a root with the given name instead of the Action’s', () => {
    // #given a local-mode root
    const span = exported(invoke(), {traceName: 'opencode session'})

    // #then
    expect(span.attributes[TRACE_NAME]).toBe('opencode session')
  })

  it('names a continuation root, which is parentless too, and nothing that has a parent', () => {
    // #given a continuation root: a chat span with no parent, as the turn model gives a closed trace's continuation
    const named = exported(chat({parentSpanId: undefined}), {traceName: 'opencode session'})
    const child = exported(chat({parentSpanId: 'span-parent'}), {traceName: 'opencode session'})

    // #then
    expect(named.attributes[TRACE_NAME]).toBe('opencode session')
    expect(child.attributes[TRACE_NAME]).toBeUndefined()
  })

  it('keeps the Action’s name when none is given', () => {
    // #given an Action-mode root
    const span = exported(invoke(), {identity: IDENTITY})

    // #then
    expect(span.attributes[TRACE_NAME]).toBe('fro-bot run')
  })

  it('is exported whole even when the scrubber would rewrite it', () => {
    // #given
    const span = exported(invoke(), {traceName: 'opencode session'}, rewritingScrubber)

    // #then
    expect(span.attributes[TRACE_NAME]).toBe('opencode session')
  })
})
