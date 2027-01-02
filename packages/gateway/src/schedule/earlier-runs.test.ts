import type {Schedule, ScheduleRun} from './store.js'

import {describe, expect, it} from 'vitest'
import {earlierRuns} from './earlier-runs.js'

const DAY = 24 * 60 * 60_000
const AT = Date.parse('2027-01-10T08:00:00Z')

function schedule(overrides: Partial<Schedule>): Schedule {
  return {
    schemaVersion: 1,
    id: 'one',
    channelId: '111',
    repository: {owner: 'acme', repo: 'widget'},
    owner: {id: '222', name: 'marcus'},
    task: 'check',
    when: 'daily 08:00',
    cron: '0 8 * * *',
    timeZone: 'Europe/Stockholm',
    state: {status: 'active'},
    nextRunAt: AT + DAY,
    claim: null,
    runs: [],
    skippedAt: null,
    lastAnswer: null,
    savedBy: {id: '222', name: 'marcus'},
    savedAt: AT,
    ...overrides,
  }
}

function run(overrides: Partial<ScheduleRun>): ScheduleRun {
  return {
    runId: 'r',
    plannedAt: AT,
    outcome: 'completed',
    threadId: '9',
    sessionId: 'ses_discord_9',
    continued: false,
    ...overrides,
  }
}

describe('earlierRuns', () => {
  it('gives the first run nothing', () => {
    expect(earlierRuns(schedule({}))).toBeNull()
  })

  it('keeps the older answer when a run in between failed, and lists both', () => {
    // #given
    const context = earlierRuns(
      schedule({
        lastAnswer: {runId: 'r1', at: AT - DAY, text: '12 and 14 are open'},
        runs: [
          run({outcome: 'failed', sessionId: null, threadId: null}),
          run({plannedAt: AT - DAY, continued: true, sessionId: 'ses_discord_8'}),
        ],
      }),
    )

    // #then
    expect(context).toContain('from 2027-01-09 09:00:\n12 and 14 are open')
    expect(context).toContain(
      '- 2027-01-10 09:00: failed, no session\n- 2027-01-09 09:00: completed, session ses_discord_8, people went on in it',
    )
    expect(context).toContain('The session tools read any of these sessions in full')
    expect(context).toContain('Times are in Europe/Stockholm.')
  })

  it('hands over an answer of 50,000 characters completely', () => {
    const text = 'x'.repeat(50_000)

    expect(earlierRuns(schedule({lastAnswer: {runId: 'r', at: AT, text}}))).toContain(text)
  })

  it('takes the mention of the owner out of the answer, and no other', () => {
    // #when
    const context = earlierRuns(
      schedule({lastAnswer: {runId: 'r', at: AT, text: '<@222> look at 14, ask <@333>. <@!222>'}}),
    )

    // #then
    expect(context).not.toContain('222')
    expect(context).toContain('look at 14, ask <@333>.')
  })
})
