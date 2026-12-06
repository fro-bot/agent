import {describe, expect, it} from 'vitest'

import {resolveResponseDelivery} from './response-delivery.js'

describe('resolveResponseDelivery', () => {
  it.each(['pull_request', 'issue_comment', 'issues'] as const)(
    'delivers via file-convention and withholds the credential for %s with responseMode github',
    eventName => {
      // #given an affected trigger with github response mode
      // #when resolving delivery
      const decision = resolveResponseDelivery(eventName, 'github')

      // #then delivery goes through the file convention and the credential is withheld
      expect(decision).toStrictEqual({delivery: 'file-convention', credential: 'withhold'})
    },
  )

  it.each(['workflow_dispatch', 'schedule'] as const)(
    'delivers via model-gh and provisions the credential for %s with responseMode github',
    eventName => {
      // #given an autonomous trigger with github response mode
      // #when resolving delivery
      const decision = resolveResponseDelivery(eventName, 'github')

      // #then the model calls gh directly and the credential is provisioned
      expect(decision).toStrictEqual({delivery: 'model-gh', credential: 'provision'})
    },
  )

  it.each(['pull_request', 'issue_comment', 'issues'] as const)(
    'withholds the credential for %s even when responseMode is none',
    eventName => {
      // #given an affected trigger with response mode none
      // #when resolving delivery
      const decision = resolveResponseDelivery(eventName, 'none')

      // #then nothing is delivered but the credential stays withheld
      expect(decision).toStrictEqual({delivery: 'none', credential: 'withhold'})
    },
  )

  it('provisions the credential for an autonomous trigger even when responseMode is none', () => {
    // #given an autonomous trigger with response mode none
    // #when resolving delivery
    const decision = resolveResponseDelivery('workflow_dispatch', 'none')

    // #then nothing is delivered but the credential is still provisioned
    expect(decision).toStrictEqual({delivery: 'none', credential: 'provision'})
  })

  it.each([
    'pull_request_review_comment',
    'discussion_comment',
    'discussion',
    'push',
    'merge_group',
    'Schedule',
    'WORKFLOW_DISPATCH',
    '',
  ] as const)(
    'delivers via file-convention and withholds the credential for the non-allowlisted name %j',
    eventName => {
      // #given an event name outside the provisioning allowlist, known or not
      // #when resolving delivery with github response mode
      const decision = resolveResponseDelivery(eventName, 'github')

      // #then delivery goes through the file convention and the credential is withheld
      expect(decision).toStrictEqual({delivery: 'file-convention', credential: 'withhold'})
    },
  )

  it.each(['pull_request_review_comment', 'discussion_comment', 'push', ''] as const)(
    'selects no delivery and still withholds the credential for the non-allowlisted name %j with responseMode none',
    eventName => {
      // #given a non-allowlisted event name with response mode none
      // #when resolving delivery
      const decision = resolveResponseDelivery(eventName, 'none')

      // #then nothing is delivered but the credential stays withheld
      expect(decision).toStrictEqual({delivery: 'none', credential: 'withhold'})
    },
  )

  describe('with credentialEvents (the credential-events input)', () => {
    const MENTION_EVENTS = ['issue_comment', 'issues', 'pull_request_review_comment', 'discussion_comment'] as const

    it.each(MENTION_EVENTS)(
      'provisions the credential but keeps file-convention delivery for a listed %s, so the Action posts the reply',
      eventName => {
        // #given the operator listed the event
        // #when resolving delivery with github response mode
        const decision = resolveResponseDelivery(eventName, 'github', [eventName])

        // #then the model holds the credential for work, and the reply still goes through the Action's guarded response file
        expect(decision).toStrictEqual({delivery: 'file-convention', credential: 'provision'})
      },
    )

    it.each(MENTION_EVENTS)(
      'selects no delivery but provisions the credential for a listed %s with responseMode none',
      eventName => {
        // #given the operator listed the event, with response mode none
        // #when resolving delivery
        const decision = resolveResponseDelivery(eventName, 'none', [eventName])

        // #then nothing is delivered and the credential follows the event name alone
        expect(decision).toStrictEqual({delivery: 'none', credential: 'provision'})
      },
    )

    it.each(MENTION_EVENTS)('still withholds %s when only the other events are listed', eventName => {
      // #given a list that names every mention event except this one
      const others = MENTION_EVENTS.filter(event => event !== eventName)

      // #when resolving delivery
      const decision = resolveResponseDelivery(eventName, 'github', others)

      // #then only a listed event provisions
      expect(decision).toStrictEqual({delivery: 'file-convention', credential: 'withhold'})
    })

    it('does not provision pull_request, which the input cannot list', () => {
      // #given a list of every mention event
      // #when resolving a pull_request run
      const decision = resolveResponseDelivery('pull_request', 'github', MENTION_EVENTS)

      // #then the credential stays withheld
      expect(decision).toStrictEqual({delivery: 'file-convention', credential: 'withhold'})
    })

    it.each(['schedule', 'workflow_dispatch'] as const)(
      'still provisions %s when the list is empty, and when it lists other events',
      eventName => {
        // #given an empty list, and a list of mention events
        // #when resolving delivery
        const empty = resolveResponseDelivery(eventName, 'github', [])
        const listed = resolveResponseDelivery(eventName, 'github', ['issue_comment'])

        // #then the list only adds events, so these two keep provisioning
        expect(empty).toStrictEqual({delivery: 'model-gh', credential: 'provision'})
        expect(listed).toStrictEqual({delivery: 'model-gh', credential: 'provision'})
      },
    )
  })
})
