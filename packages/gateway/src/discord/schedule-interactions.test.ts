import type {Schedule} from '../schedule/store.js'
import type {FakeInteractionInit} from './schedule-interactions.fixture.js'

import {randomUUID} from 'node:crypto'
import {err, ok} from '@fro-bot/runtime'
import {Effect} from 'effect'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createScheduleStore} from '../schedule/store.js'
import {createTestObjectStore} from '../web/auth/test-object-store.js'
import {createScheduleCommand, detailView, listView} from './commands/schedule.js'
import {makeFakeInteraction, ROLE} from './schedule-interactions.fixture.js'
import {handleScheduleInteraction} from './schedule-interactions.js'

const CHANNEL = '111111111111111111'
const NOW = Date.parse('2027-01-10T12:00:00Z')
const TASK = 'check the open pull requests\nand say what needs me'
const FORM = {task: TASK, when: 'daily 08:00', zone: 'Europe/Stockholm'}
const storeConfig = {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'}

async function setup() {
  const objects = createTestObjectStore()
  const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
  const store = createScheduleStore({adapter: objects.adapter, storeConfig, identity: 'discord-gateway', logger})
  await store.load()
  let now = NOW
  const binding: {current: {owner: string; repo: string; channelId: string} | null} = {
    current: {owner: 'acme', repo: 'widget', channelId: CHANNEL},
  }
  const runNow = vi.fn()
  const deps = {
    schedules: {store, runNow},
    bindingsStore: {getBindingByChannelId: vi.fn(async () => ok(binding.current))} as never,
    triggerRoleId: ROLE,
    gatewayLogger: logger,
    clock: () => now,
  }

  async function press(init: FakeInteractionInit) {
    const fake = makeFakeInteraction(init)
    await handleScheduleInteraction(fake.interaction, deps)
    return fake
  }
  /** A new form each time, as `schedule new` opens it. */
  const send = async (fields: Record<string, string> = FORM, init: FakeInteractionInit = {}) =>
    press({kind: 'modal', customId: `fb-sched:new:${randomUUID()}`, fields, ...init})
  async function command(init: FakeInteractionInit) {
    const fake = makeFakeInteraction(init)
    await Effect.runPromise(createScheduleCommand(deps)(fake.interaction))
    return fake
  }
  const all = (): Schedule[] => store.list().map(record => record.schedule)
  const only = (): Schedule => {
    const [schedule, ...others] = all()
    if (schedule === undefined || others.length > 0) throw new Error(`expected one schedule, got ${all().length}`)
    return schedule
  }

  return {
    store,
    objects,
    deps,
    press,
    send,
    command,
    all,
    only,
    binding,
    runNow,
    advance: (ms: number) => {
      now += ms
    },
  }
}

let t: Awaited<ReturnType<typeof setup>>

beforeEach(async () => {
  t = await setup()
})

describe('/fro-bot schedule new', () => {
  it('opens the form as its only response, with UTC until this person has saved a zone', async () => {
    // #when
    const first = await t.command({subcommand: 'new'})

    // #then
    expect(first.calls).toEqual(['showModal'])
    expect(first.modals[0]?.custom_id).toMatch(/^fb-sched:new:[\da-f-]{36}$/)
    expect(first.form()).toEqual({task: '', when: '', zone: 'UTC'})

    // #when
    await t.send()
    const again = await t.command({subcommand: 'new'})
    const other = await t.command({subcommand: 'new', userId: '333'})

    // #then: each form makes its own schedule
    expect(again.modals[0]?.custom_id).not.toBe(first.modals[0]?.custom_id)
    expect(again.form().zone).toBe('Europe/Stockholm')
    expect(other.form().zone).toBe('UTC')
  })

  it('saves the schedule and shows the channel the next three times in its zone', async () => {
    // #when
    const sent = await t.send()

    // #then
    expect(t.only()).toMatchObject({
      channelId: CHANNEL,
      repository: {owner: 'acme', repo: 'widget'},
      owner: {id: '222', name: 'user 222'},
      task: TASK,
      cron: '0 8 * * *',
      timeZone: 'Europe/Stockholm',
      state: {status: 'active'},
      nextRunAt: Date.parse('2027-01-11T07:00:00Z'),
    })
    expect(sent.posted).toEqual([
      [
        'Saved the scheduled task "check the open pull requests".',
        'When: `daily 08:00` (cron `0 8 * * *`), in Europe/Stockholm',
        'Next runs:',
        '• 2027-01-11 08:00 (your time: <t:1799650800:f>)',
        '• 2027-01-12 08:00 (your time: <t:1799737200:f>)',
        '• 2027-01-13 08:00 (your time: <t:1799823600:f>)',
      ].join('\n'),
    ])
    expect(sent.content()).toBe('Saved.')
  })

  it('saves for the channel of the thread it was used in', async () => {
    // #when
    await t.send(FORM, {channelId: '999', parentId: CHANNEL})

    // #then
    expect(t.only().channelId).toBe(CHANNEL)
  })

  it('keeps input it refuses, and brings all of it back', async () => {
    // #given
    const task = 'x'.repeat(3_000)

    // #when
    const refused = await t.send({task, when: 'daly 8', zone: 'UTC'})
    const reopened = await t.press({customId: refused.offered()[0]})

    // #then
    expect(t.all()).toEqual([])
    expect(refused.posted).toEqual([])
    expect(refused.content()).toContain('Nothing was saved. Enter `daily 08:00`')
    expect(reopened.calls).toEqual(['showModal'])
    expect(reopened.form()).toEqual({task, when: 'daly 8', zone: 'UTC'})
    expect(reopened.modals[0]?.custom_id).toMatch(/^fb-sched:new:/)
  })

  it('opens refused input again at once, without asking Discord who is pressing', async () => {
    // #given
    const refused = await t.send({...FORM, when: 'daly 8'})

    // #when
    const pressed = await t.press({customId: refused.offered()[0]})

    // #then
    expect(pressed.calls).toEqual(['showModal'])
    expect(pressed.fetchMember).not.toHaveBeenCalled()
  })

  it('says after 15 minutes that the input is gone', async () => {
    // #given
    const refused = await t.send({...FORM, zone: 'Mars/Base'})
    t.advance(15 * 60_000)

    // #when
    const pressed = await t.press({customId: refused.offered()[0]})

    // #then
    expect(pressed.calls).toEqual(['reply'])
    expect(pressed.content()).toContain('That input is gone.')
  })

  it.each([
    ['the channel is unbound', 'No repo is bound to this channel.'],
    ['the store refuses the write', 'The store did not confirm that this was saved.'],
    ['the schedules are not loaded', 'not loaded yet'],
  ])('saves nothing and keeps the input when %s', async (what, says) => {
    // #given
    if (what === 'the channel is unbound') t.binding.current = null
    if (what === 'the store refuses the write') t.objects.failNext('conditionalPut')
    if (what === 'the schedules are not loaded') vi.spyOn(t.store, 'loaded').mockReturnValue(false)

    // #when
    const sent = await t.send()

    // #then
    expect(t.all()).toEqual([])
    expect(sent.posted).toEqual([])
    expect(sent.content()).toContain(says)
    expect(sent.offered()[0]).toMatch(/^fb-sched:retry:/)
  })

  it('saves once when the store refuses a retry of a create that had succeeded', async () => {
    // #given: the answer to the write was lost, and the client sent it again
    const write = t.objects.adapter.conditionalPut as NonNullable<typeof t.objects.adapter.conditionalPut>
    vi.spyOn(t.objects.adapter, 'conditionalPut').mockImplementationOnce(async (...args) => {
      await write(...args)
      return write(...args)
    })

    // #when
    const sent = await t.send()

    // #then
    expect(sent.content()).toBe('Saved.')
    expect(t.all()).toHaveLength(1)
    expect(t.objects.objects.size).toBe(1)
  })

  it('cannot save twice when the store did not confirm a write that it made', async () => {
    // #given: the write is made, and the answer is an error
    const write = t.objects.adapter.conditionalPut as NonNullable<typeof t.objects.adapter.conditionalPut>
    vi.spyOn(t.objects.adapter, 'conditionalPut').mockImplementationOnce(async (...args) => {
      await write(...args)
      return err(new Error('socket hang up'))
    })

    // #when
    const sent = await t.send()

    // #then
    expect(sent.content()).toBe(
      "The store did not confirm that this was saved. Open the form again and send it once more; it can't be saved twice.",
    )

    // #when: sent again later, with a change
    t.advance(60_000)
    const reopened = await t.press({customId: sent.offered()[0]})
    const again = await t.press({
      kind: 'modal',
      customId: reopened.modals[0]?.custom_id,
      fields: {...FORM, task: 'second try'},
    })

    // #then
    expect(again.content()).toBe('Saved.')
    expect(t.only().task).toBe('second try')
    expect(t.objects.objects.size).toBe(1)
  })

  it('lets only one of two forms sent at once take the 25th place', async () => {
    // #given
    for (let i = 0; i < 24; i += 1) await t.send()

    // #when
    const both = await Promise.all([t.send(), t.send()])

    // #then
    expect(t.all()).toHaveLength(25)
    expect(both.filter(sent => sent.content().includes('25 scheduled tasks'))).toHaveLength(1)
  })

  it('keeps the place of a write that was not confirmed, until the same form settles it', async () => {
    // #given: the 25th write is made, and the answer is an error
    for (let i = 0; i < 24; i += 1) await t.send()
    const write = t.objects.adapter.conditionalPut as NonNullable<typeof t.objects.adapter.conditionalPut>
    vi.spyOn(t.objects.adapter, 'conditionalPut').mockImplementationOnce(async (...args) => {
      await write(...args)
      return err(new Error('socket hang up'))
    })
    const unconfirmed = await t.send()

    // #when: another form
    const other = await t.send()

    // #then
    expect(other.content()).toContain('25 scheduled tasks')
    expect(t.objects.objects.size).toBe(25)

    // #when: the same form again
    const reopened = await t.press({customId: unconfirmed.offered()[0]})
    const again = await t.press({kind: 'modal', customId: reopened.modals[0]?.custom_id, fields: FORM})

    // #then
    expect(again.content()).toBe('Saved.')
    expect(t.all()).toHaveLength(25)
    expect(t.objects.objects.size).toBe(25)
  })

  it('counts a form sent again only once while nothing is known about it', async () => {
    // #given: the 25th write was not made, and nobody knows
    for (let i = 0; i < 24; i += 1) await t.send()
    t.objects.failNext('conditionalPut')
    const unconfirmed = await t.send()

    // #when
    const reopened = await t.press({customId: unconfirmed.offered()[0]})
    const again = await t.press({kind: 'modal', customId: reopened.modals[0]?.custom_id, fields: FORM})

    // #then
    expect(again.content()).toBe('Saved.')
    expect(t.all()).toHaveLength(25)
  })

  it('says that a paused schedule is paused, and not when it would run', async () => {
    // #given: paused while its edit form was open
    await t.send()
    const {id} = t.only()
    await t.store.change(id, current => ({...current, state: {status: 'paused', reason: 'operator'}}))

    // #when
    const sent = await t.press({kind: 'modal', customId: `fb-sched:save:${id}`, fields: FORM})

    // #then
    expect(sent.posted[0]).toContain('It is paused: nothing runs until it is resumed.')
    expect(sent.posted[0]).not.toContain('Next runs')
  })

  it('refuses the 26th schedule of a channel', async () => {
    // #given
    for (let i = 0; i < 25; i += 1) await t.send()

    // #when
    const sent = await t.send()

    // #then
    expect(t.all()).toHaveLength(25)
    expect(sent.content()).toContain('This channel has 25 scheduled tasks, the most it can have. Delete one first.')
  })

  it('tells a person without the role so, and saves nothing', async () => {
    // #when
    const sent = await t.send(FORM, {allowed: false})

    // #then
    expect(t.all()).toEqual([])
    expect(sent.content()).toBe('You are not authorized to schedule tasks here.')
    expect(sent.offered()).toEqual([])
  })
})

async function saved() {
  await t.send()
  return t.only()
}

describe('buttons and the menu', () => {
  it.each([
    'fb-sched:pick',
    'fb-sched:run:ID',
    'fb-sched:pause:ID',
    'fb-sched:resume:ID',
    'fb-sched:edit:ID',
    'fb-sched:save:ID',
    'fb-sched:delete:ID',
    'fb-sched:confirm:ID',
    'fb-sched:keep:ID',
  ])('refuses %s from a person without the role, and changes nothing', async template => {
    // #given: paused, so that resume would change something
    const {id} = await saved()
    await t.store.change(id, current => ({...current, state: {status: 'paused', reason: 'operator'}}))
    const before = t.only()
    const kind = template === 'fb-sched:pick' ? 'select' : template === 'fb-sched:save:ID' ? 'modal' : 'button'

    // #when
    const pressed = await t.press({
      customId: template.replace('ID', id),
      kind,
      values: [id],
      fields: {...FORM, task: 'other'},
      userId: '333',
      allowed: false,
    })

    // #then
    expect(pressed.content()).toBe('You are not authorized to schedule tasks here.')
    expect(pressed.modals).toEqual([])
    expect(pressed.embed()).toBeUndefined()
    expect(t.only()).toEqual(before)
    expect(t.runNow).not.toHaveBeenCalled()
  })

  it.each(['pick', 'run', 'pause', 'resume', 'edit', 'delete', 'confirm', 'keep'])(
    'says that a deleted schedule is gone: %s',
    async action => {
      // #when
      const pressed = await t.press({
        customId: action === 'pick' ? 'fb-sched:pick' : `fb-sched:${action}:nothing`,
        kind: action === 'pick' ? 'select' : 'button',
        values: ['nothing'],
      })

      // #then
      expect(pressed.content()).toBe('That scheduled task is gone.')
    },
  )

  it('opens the edit form at once, without asking Discord who is pressing', async () => {
    // #given
    const {id} = await saved()

    // #when
    const pressed = await t.press({customId: `fb-sched:edit:${id}`})

    // #then
    expect(pressed.calls).toEqual(['showModal'])
    expect(pressed.fetchMember).not.toHaveBeenCalled()
  })

  it('shows nobody the task whose member the interaction does not carry in full', async () => {
    // #given
    const {id} = await saved()
    const fake = makeFakeInteraction({customId: `fb-sched:edit:${id}`})
    Object.assign(fake.interaction, {member: {roles: [ROLE], permissions: '8'}})

    // #when
    await handleScheduleInteraction(fake.interaction, t.deps)

    // #then
    expect(fake.modals).toEqual([])
    expect(fake.content()).toBe('You are not authorized to schedule tasks here.')
  })

  it('does not act on the schedule of another channel', async () => {
    // #given
    const {id} = await saved()

    // #when
    const pressed = await t.press({customId: `fb-sched:confirm:${id}`, channelId: '999'})

    // #then
    expect(pressed.content()).toBe('That scheduled task is gone.')
    expect(t.all()).toHaveLength(1)
  })

  it('shows the whole task with its buttons when picked', async () => {
    // #given
    const {id} = await saved()

    // #when
    const picked = await t.press({kind: 'select', customId: 'fb-sched:pick', values: [id]})

    // #then
    expect(picked.embed()?.description).toBe(TASK)
    expect(picked.offered()).toEqual([
      `fb-sched:run:${id}`,
      `fb-sched:pause:${id}`,
      `fb-sched:edit:${id}`,
      `fb-sched:delete:${id}`,
    ])
  })

  it.each([
    [{kind: 'started', threadId: '5'}, 'Started: <#5>'],
    [{kind: 'running', threadId: '5'}, 'Nothing was started: a run is already going: <#5>'],
    [{kind: 'waiting'}, "The run can't start right now. It starts by itself as soon as it can."],
    [{kind: 'paused', reason: 'operator'}, 'Nothing was started: the task is paused. Resume it first.'],
    [{kind: 'failed'}, 'The run could not be started.'],
    [{kind: 'unavailable'}, 'Could not check or save just now, and nothing was started. Try again.'],
    [{kind: 'gone'}, 'That scheduled task is gone.'],
  ])('answers run now with %j', async (result, says) => {
    // #given
    const {id} = await saved()
    t.runNow.mockResolvedValue(result)

    // #when
    const pressed = await t.press({customId: `fb-sched:run:${id}`})

    // #then
    expect(t.runNow).toHaveBeenCalledExactlyOnceWith(id)
    expect(pressed.calls).toEqual(['deferReply', 'editReply'])
    expect(pressed.content()).toBe(says)
  })

  it('moves the next run when the time is edited, and not when only the task is', async () => {
    // #given: the run is due, and the edit comes before the tick
    const schedule = await saved()
    t.advance(24 * 60 * 60_000)
    const opened = await t.press({customId: `fb-sched:edit:${schedule.id}`, userId: '333'})
    const customId = opened.modals[0]?.custom_id as string
    expect(opened.form()).toEqual(FORM)

    // #when
    await t.press({kind: 'modal', customId, fields: {...FORM, task: 'new task'}, userId: '333'})

    // #then: the owner stays
    expect(t.only()).toMatchObject({task: 'new task', nextRunAt: schedule.nextRunAt, owner: {id: '222'}})
    expect(t.only().savedBy.id).toBe('333')

    // #when
    const moved = await t.press({kind: 'modal', customId, fields: {...FORM, when: 'daily 20:00'}})

    // #then
    expect(t.only().nextRunAt).toBe(Date.parse('2027-01-11T19:00:00Z'))
    expect(moved.posted[0]).toContain('• 2027-01-11 20:00')
  })

  it('keeps refused input of an edit, and saves nothing', async () => {
    // #given
    const schedule = await saved()

    // #when
    const refused = await t.press({
      kind: 'modal',
      customId: `fb-sched:save:${schedule.id}`,
      fields: {...FORM, task: 'new', when: 'daly 8'},
    })
    const reopened = await t.press({customId: refused.offered()[0]})

    // #then
    expect(t.only()).toEqual(schedule)
    expect(reopened.form()).toEqual({...FORM, task: 'new', when: 'daly 8'})
    expect(reopened.modals[0]?.custom_id).toBe(`fb-sched:save:${schedule.id}`)
  })

  it('deletes only after the confirmation', async () => {
    // #given
    const {id} = await saved()

    // #when
    const asked = await t.press({customId: `fb-sched:delete:${id}`})

    // #then
    expect(asked.offered()).toEqual([`fb-sched:confirm:${id}`, `fb-sched:keep:${id}`])
    expect(t.all()).toHaveLength(1)

    // #when
    const kept = await t.press({customId: `fb-sched:keep:${id}`})

    // #then
    expect(kept.embed()?.description).toBe(TASK)

    // #when
    const confirmed = await t.press({customId: `fb-sched:confirm:${id}`})

    // #then
    expect(confirmed.content()).toBe('Deleted the scheduled task "check the open pull requests".')
    expect(t.all()).toEqual([])
    expect(t.objects.objects.size).toBe(0)
  })

  it('makes whoever resumes the owner, and drops what belongs to another repository', async () => {
    // #given: it paused itself, with runs in the repository the channel was bound to before
    const {id} = await saved()
    await t.store.change(id, current => ({
      ...current,
      state: {status: 'paused', reason: 'binding-changed'},
      claim: {runId: 'r2', plannedAt: 2, answer: null, needsOwner: false, ownerId: null, continued: false},
      runs: [{runId: 'r1', plannedAt: 1, outcome: 'completed', threadId: 't', sessionId: 's', continued: false}],
      lastAnswer: {runId: 'r1', at: 1, text: 'old'},
      skippedAt: 1,
    }))
    t.binding.current = {owner: 'acme', repo: 'gadget', channelId: CHANNEL}
    t.advance(3 * 24 * 60 * 60_000)

    // #when
    const resumed = await t.press({customId: `fb-sched:resume:${id}`, userId: '333'})

    // #then
    expect(t.only()).toMatchObject({
      state: {status: 'active'},
      owner: {id: '333', name: 'user 333'},
      repository: {owner: 'acme', repo: 'gadget'},
      claim: null,
      runs: [],
      lastAnswer: null,
      skippedAt: null,
      nextRunAt: Date.parse('2027-01-14T07:00:00Z'),
    })
    expect(resumed.content()).toContain(
      'Resumed. It now runs in your name. Its earlier runs were in acme/widget and are not carried over.',
    )
  })

  it('keeps the earlier runs on resume in the same repository, and changes nothing on an active one', async () => {
    // #given
    const {id} = await saved()
    const lastAnswer = {runId: 'r1', at: 1, text: 'old'}
    await t.store.change(id, current => ({...current, lastAnswer, state: {status: 'paused', reason: 'operator'}}))

    // #when
    await t.press({customId: `fb-sched:resume:${id}`})
    const resumed = t.only()
    await t.press({customId: `fb-sched:resume:${id}`, userId: '333'})

    // #then
    expect(resumed.lastAnswer).toEqual(lastAnswer)
    expect(t.only()).toEqual(resumed)
  })
})

describe('what the list shows', () => {
  it('has a line and a menu entry per schedule, and fits 25 of the longest', async () => {
    // #given
    await t.send({...FORM, task: '*'.repeat(4_000), when: '0,5,10,15,20,25,30,35,40,45,50,55 1-23 * * 1-5'})
    const long: Schedule = {
      ...t.only(),
      runs: [
        {runId: 'r', plannedAt: NOW, outcome: 'cancelled', threadId: '1'.repeat(19), sessionId: 's', continued: false},
      ],
    }

    // #when
    const view = listView(Array.from({length: 25}, (_, i) => ({...long, id: String(i)})))
    const embed = view.embeds[0]?.toJSON()

    // #then
    expect(embed?.description?.split('\n')).toHaveLength(25)
    expect(embed?.description).toContain(`last: cancelled <#${'1'.repeat(19)}>`)
    expect(embed?.description?.length).toBeLessThanOrEqual(4096)
    expect(view.components[0]?.toJSON().components[0]).toMatchObject({custom_id: 'fb-sched:pick'})
  })

  it('says a paused state with its reason, the skip and the last run', async () => {
    // #given
    await t.send()

    // #when
    const fields = detailView({
      ...t.only(),
      state: {status: 'paused', reason: 'owner-not-allowed'},
      skippedAt: NOW,
    }).embeds[0]?.toJSON().fields

    // #then
    expect(fields?.map(field => `${field.name}: ${field.value}`)).toEqual([
      'When: `daily 08:00` (cron `0 8 * * *`), in Europe/Stockholm',
      'State: paused: its owner may no longer start tasks here',
      'Next run: none while paused',
      'Last run: not run yet',
      `Last skipped: <t:${NOW / 1000}:f>, the run before was still going`,
      'Runs in the name of: user 222',
    ])
  })

  it('shows the list to a person with the role only', async () => {
    // #given
    await t.send()

    // #when
    const allowed = await t.command({subcommand: 'list'})
    const denied = await t.command({subcommand: 'list', allowed: false})

    // #then
    expect(allowed.offered()).toEqual(['fb-sched:pick'])
    expect(denied.content()).toBe('You are not authorized to schedule tasks here.')
    expect(denied.embed()).toBeUndefined()
  })
})
