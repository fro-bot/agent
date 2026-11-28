/** What a local trace says about itself: the automation label, the repository and the trace name (fro-bot/agent#2420). */

import type {ActionIdentity} from './settings.js'
import type {SpanRecord} from './turn-model.js'

import {describe, expect, it} from 'vitest'

import {chat, exported, invoke, rewritingScrubber, tool} from './genai-attributes.testing.js'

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
  const resolved = (record: SpanRecord): string | undefined =>
    record.rootSessionId === 'ses_root' ? 'acme/widget' : undefined

  it('sets the repository as Langfuse trace metadata on every span, and nothing else of the run identity', () => {
    // #given a resolver that knows the span's root session
    for (const record of kinds()) {
      const {attributes} = exported(record, {repositoryOf: resolved})

      // #then only the one Langfuse key is set
      expect(attributes[REPOSITORY]).toBe('acme/widget')
      expect(attributes['fro_bot.repository']).toBeUndefined()
      expect(Object.keys(attributes).filter(name => name.startsWith('langfuse.trace.metadata'))).toEqual([REPOSITORY])
    }
  })

  it('sets nothing when the resolver has no answer, or throws', () => {
    // #given
    const records = kinds({rootSessionId: 'ses_elsewhere'})

    for (const record of records) {
      // #then an unknown repository is an absent attribute, and a failing resolver never fails the export
      expect(exported(record, {repositoryOf: resolved}).attributes[REPOSITORY]).toBeUndefined()
      expect(
        exported(record, {
          repositoryOf: () => {
            throw new Error('disk on fire')
          },
        }).attributes[REPOSITORY],
      ).toBeUndefined()
    }
  })

  it('never overwrites the Action run’s repository', () => {
    // #given both the run identity and a resolver that disagrees with it
    for (const record of kinds()) {
      const {attributes} = exported(record, {identity: IDENTITY, repositoryOf: () => 'acme/widget'})

      // #then the run's identity stands
      expect(attributes[REPOSITORY]).toBe('fro-bot/agent')
      expect(attributes['fro_bot.repository']).toBe('fro-bot/agent')
    }
  })

  it('goes through the scrub like every other attribute', () => {
    // #given a scrubber that rewrites every string it sees
    const span = exported(invoke(), {repositoryOf: () => 'acme/widget'}, rewritingScrubber)

    // #then the value is what the scrubber made it
    expect(span.attributes[REPOSITORY]).toBe('[REDACTED:11]')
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
