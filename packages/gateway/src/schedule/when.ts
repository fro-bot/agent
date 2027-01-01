/**
 * When a schedule runs: what an operator types becomes a five-field cron expression, and croner computes the times in
 * an IANA zone. croner is only used to compute them, never for its timers.
 *
 * Daylight saving: a time of day the clock skips runs at the first valid one, and one that comes twice runs once. An
 * expression with a wildcard or a step in its minutes or hours (`every 1 hour`) runs through both passes.
 */

import type {Result} from '@fro-bot/runtime'

import {err, ok} from '@fro-bot/runtime'
import {Cron} from 'croner'

export interface When {
  readonly cron: string
  readonly timeZone: string
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const AT_TIME = new RegExp(String.raw`^(daily|weekdays|${WEEKDAYS.join('|')}) (\d{1,2}):(\d{2})$`)
const EVERY_HOURS = /^every(?: (\d{1,2}))? hours?$/

const ACCEPTED_TIMES =
  'Enter `daily 08:00`, `weekdays 08:00`, a weekday such as `monday 09:30`, `every 6 hours` (1 to 23), or a five-field cron expression that has a next time.'
const ACCEPTED_ZONES = 'Enter a time zone by its IANA name, such as `UTC` or `America/New_York`.'

function shortFormToCron(text: string): string | null {
  const every = EVERY_HOURS.exec(text)
  if (every !== null) {
    const hours = Number(every[1] ?? 1)
    return hours >= 1 && hours <= 23 ? `0 */${hours} * * *` : null
  }

  const at = AT_TIME.exec(text)
  if (at === null) return null
  const [, day = '', hour, minute] = at
  if (Number(hour) > 23 || Number(minute) > 59) return null
  const weekday = day === 'daily' ? '*' : day === 'weekdays' ? '1-5' : String(WEEKDAYS.indexOf(day))
  return `${Number(minute)} ${Number(hour)} * * ${weekday}`
}

function isZone(timeZone: string): boolean {
  // Intl also takes a fixed offset such as +05:00, which is not a zone and never changes for daylight saving.
  if (/^[+-]/.test(timeZone)) return false
  try {
    return new Intl.DateTimeFormat('en-US', {timeZone}).resolvedOptions().timeZone.length > 0
  } catch {
    return false
  }
}

/**
 * The first `count` times after `after` (epoch milliseconds, exclusive), for a cron expression and zone that
 * {@link parseWhen} accepted.
 */
export function nextTimes(cron: string, timeZone: string, after: number, count: number): readonly number[] {
  // 'no-wildcard' treats lists and ranges as times of day too; by default `30 1,13 * * *` runs twice in a repeated hour.
  const pattern = new Cron(cron, {timezone: timeZone, mode: '5-part', fixedTimeRule: 'no-wildcard'})
  return pattern.nextRuns(count, new Date(after)).map(time => time.getTime())
}

/** The error is one sentence saying what is accepted. */
export function parseWhen(typed: string, timeZone: string, after: number): Result<When, string> {
  const zone = timeZone.trim()
  if (isZone(zone) === false) return err(ACCEPTED_ZONES)

  const fields = typed.trim().split(/\s+/)
  const cron = shortFormToCron(fields.join(' ').toLowerCase()) ?? fields.join(' ')
  // croner would take a nickname such as @daily even in five-part mode.
  if (cron.split(' ').length !== 5) return err(ACCEPTED_TIMES)
  try {
    if (nextTimes(cron, zone, after, 1).length === 0) return err(ACCEPTED_TIMES)
  } catch {
    return err(ACCEPTED_TIMES)
  }
  return ok({cron, timeZone: zone})
}
