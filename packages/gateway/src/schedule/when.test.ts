import {describe, expect, it} from 'vitest'
import {nextTimes, parseWhen} from './when.js'

const NEW_YORK = 'America/New_York'
const NOW = Date.parse('2027-01-01T00:00:00Z')

function cronFor(typed: string, timeZone = NEW_YORK): string {
  const parsed = parseWhen(typed, timeZone, NOW)
  if (parsed.success === false) throw new Error(parsed.error)
  return parsed.data.cron
}

function times(typed: string, after: string, count = 3, timeZone = NEW_YORK): string[] {
  return nextTimes(cronFor(typed, timeZone), timeZone, Date.parse(after), count).map(time =>
    new Date(time).toISOString().replace(':00.000Z', 'Z'),
  )
}

describe('parseWhen', () => {
  it.each([
    ['daily 08:00', '0 8 * * *'],
    ['  Daily   8:05 ', '5 8 * * *'],
    ['WEEKDAYS 08:00', '0 8 * * 1-5'],
    ['monday 09:30', '30 9 * * 1'],
    ['Sunday 23:59', '59 23 * * 0'],
    ['every 6 hours', '0 */6 * * *'],
    ['Every Hour', '0 */1 * * *'],
    ['every 1 hour', '0 */1 * * *'],
    ['every 23 hours', '0 */23 * * *'],
    ['0 8 1 * *', '0 8 1 * *'],
    ['  */15   9-17 * *  MON-FRI ', '*/15 9-17 * * MON-FRI'],
  ])('reads %j as %j', (typed, cron) => {
    // #when / #then
    expect(cronFor(typed)).toBe(cron)
  })

  it.each([
    'daly 8',
    '',
    '   ',
    'daily 24:00',
    'daily 08:60',
    'daily 8',
    'every 0 hours',
    'every 24 hours',
    '0 0 8 * * *',
    '0 0 8 * * * 2027',
    '@daily',
    '@hourly',
    '60 * * * *',
    'a b c d e',
    '0 0 30 2 *',
  ])('refuses %j and says what is accepted', typed => {
    // #when
    const parsed = parseWhen(typed, 'UTC', NOW)

    // #then
    expect(parsed.success === false && parsed.error).toContain('daily 08:00')
  })

  it.each(['Mars/Base', '', '+05:00'])('refuses the zone %j and says what is accepted', timeZone => {
    // #when
    const parsed = parseWhen('daily 08:00', timeZone, NOW)

    // #then
    expect(parsed.success === false && parsed.error).toContain('America/New_York')
  })

  it('trims the zone', () => {
    // #when
    const parsed = parseWhen('daily 08:00', ' Europe/Stockholm ', NOW)

    // #then
    expect(parsed.success === true && parsed.data.timeZone).toBe('Europe/Stockholm')
  })
})

describe('nextTimes', () => {
  it.each([
    ['daily 08:00', '2027-03-13T00:00Z', ['2027-03-13T13:00Z', '2027-03-14T12:00Z', '2027-03-15T12:00Z']],
    ['daily 08:00', '2027-11-06T00:00Z', ['2027-11-06T12:00Z', '2027-11-07T13:00Z', '2027-11-08T13:00Z']],
    ['weekdays 08:00', '2027-03-12T00:00Z', ['2027-03-12T13:00Z', '2027-03-15T12:00Z', '2027-03-16T12:00Z']],
    ['weekdays 08:00', '2027-11-05T00:00Z', ['2027-11-05T12:00Z', '2027-11-08T13:00Z', '2027-11-09T13:00Z']],
    ['monday 09:30', '2027-03-06T00:00Z', ['2027-03-08T14:30Z', '2027-03-15T13:30Z', '2027-03-22T13:30Z']],
    ['monday 09:30', '2027-10-30T00:00Z', ['2027-11-01T13:30Z', '2027-11-08T14:30Z', '2027-11-15T14:30Z']],
    ['every 6 hours', '2027-03-13T22:00Z', ['2027-03-13T23:00Z', '2027-03-14T05:00Z', '2027-03-14T10:00Z']],
    ['every 6 hours', '2027-11-06T20:00Z', ['2027-11-06T22:00Z', '2027-11-07T04:00Z', '2027-11-07T11:00Z']],
    ['0 8 1 * *', '2027-02-15T00:00Z', ['2027-03-01T13:00Z', '2027-04-01T12:00Z', '2027-05-01T12:00Z']],
    ['0 8 1 * *', '2027-10-15T00:00Z', ['2027-11-01T12:00Z', '2027-12-01T13:00Z', '2028-01-01T13:00Z']],
  ])('gives %j after %s in New York', (typed, after, expected) => {
    // #when / #then
    expect(times(typed, after)).toEqual(expected)
  })

  it('counts every N hours from midnight on the wall clock', () => {
    // #when / #then
    expect(times('every 5 hours', '2027-01-01T14:00Z', 3, 'UTC')).toEqual([
      '2027-01-01T15:00Z',
      '2027-01-01T20:00Z',
      '2027-01-02T00:00Z',
    ])
  })

  it('does not return a time equal to the reference', () => {
    // #when / #then
    expect(times('daily 08:00', '2027-01-01T08:00Z', 1, 'UTC')).toEqual(['2027-01-02T08:00Z'])
  })

  it('runs a time the clock skips at the first valid one', () => {
    // #when / #then
    expect(times('daily 02:30', '2027-03-13T12:00Z', 2)).toEqual(['2027-03-14T07:00Z', '2027-03-15T06:30Z'])
    expect(times('30 1,2 * * *', '2027-03-14T05:00Z', 2)).toEqual(['2027-03-14T06:30Z', '2027-03-14T07:00Z'])
  })

  it.each([
    ['daily 01:30', '2027-11-06T12:00Z', ['2027-11-07T05:30Z', '2027-11-08T06:30Z']],
    ['daily 01:30', '2027-11-07T05:30Z', ['2027-11-08T06:30Z', '2027-11-09T06:30Z']],
    ['daily 01:30', '2027-11-07T06:15Z', ['2027-11-08T06:30Z', '2027-11-09T06:30Z']],
    ['30 1,13 * * *', '2027-11-07T05:00Z', ['2027-11-07T05:30Z', '2027-11-07T18:30Z']],
  ])('runs a time that comes twice once: %j after %s', (typed, after, expected) => {
    // #when / #then
    expect(times(typed, after, 2)).toEqual(expected)
  })

  it('keeps running every hour through both passes of the repeated hour', () => {
    // #when / #then
    expect(times('every 1 hour', '2027-11-07T04:00Z', 3)).toEqual([
      '2027-11-07T05:00Z',
      '2027-11-07T06:00Z',
      '2027-11-07T07:00Z',
    ])
  })
})
