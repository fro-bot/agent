/**
 * The buttons, menu and forms of scheduled tasks. Custom ids carry the schedule's id, so a list from last week still
 * works after a restart. Every press checks the role again and acts on the record as it is then.
 */

import type {ButtonInteraction, ModalSubmitInteraction, StringSelectMenuInteraction} from 'discord.js'
import type {Scheduler} from '../schedule/scheduler.js'
import type {Schedule, ScheduleStore, StoredSchedule} from '../schedule/store.js'
import type {FroBotDeps} from './commands/fro-bot.js'
import type {ScheduleForm} from './commands/schedule.js'

import {randomUUID} from 'node:crypto'
import {ActionRowBuilder, ButtonBuilder, ButtonStyle} from 'discord.js'

import {nextTimes, parseWhen} from '../schedule/when.js'
import {
  DENIED_COPY,
  detailView,
  nextRunLines,
  NOT_LOADED_COPY,
  savedText,
  SCHEDULE_ID_PREFIX,
  scheduleChannelId,
  scheduleForm,
  SCHEDULES_PER_CHANNEL,
  titleText,
} from './commands/schedule.js'
import {editInteractionAsync, replyInteractionAsync, sendMessage} from './io.js'
import {memberIsAuthorized, userIsAuthorized} from './mentions.js'

export type ScheduleInteraction = ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction

export interface ScheduleInteractionDeps extends Pick<FroBotDeps, 'bindingsStore' | 'triggerRoleId' | 'gatewayLogger'> {
  readonly schedules: {readonly store: ScheduleStore; readonly runNow: Scheduler['runNow']}
  readonly clock?: () => number
}

const GONE_COPY = 'That scheduled task is gone.'
const NOT_SAVED_COPY = 'Could not save the scheduled task. Try again.'
const INPUT_KEPT_MS = 15 * 60_000
const UNCONFIRMED_COPY =
  "The store did not confirm that this was saved. Open the form again and send it once more; it can't be saved twice."

/** Input that was not saved, so that it can be put back in the form. In memory only. */
const refused = new Map<string, {readonly values: ScheduleForm; readonly formId: string; readonly until: number}>()

/**
 * New schedules of a store that are being written, or whose write nobody knows the outcome of, as id to channel. Each
 * holds one of its channel's places until it is known to be stored, or known not to be. A restart reads everything.
 */
const unsettled = new WeakMap<ScheduleStore, Map<string, string>>()

/** `new:<id>` is the form of `schedule new`, `save:<id>` that of an edit. */
const formTitle = (formId: string): string =>
  formId.startsWith(`${SCHEDULE_ID_PREFIX}new:`) ? 'Schedule a task' : 'Edit scheduled task'

export async function handleScheduleInteraction(
  interaction: ScheduleInteraction,
  deps: ScheduleInteractionDeps,
): Promise<void> {
  const {schedules, gatewayLogger: logger, clock = Date.now} = deps
  const {store} = schedules
  const [action = '', arg = null] = interaction.customId.slice(SCHEDULE_ID_PREFIX.length).split(':')
  const channelId = scheduleChannelId(interaction)
  const person = {id: interaction.user.id, name: interaction.user.displayName}

  const authorized = async (): Promise<boolean> =>
    interaction.guild !== null && (await userIsAuthorized(interaction.guild, person.id, deps.triggerRoleId, logger))

  const find = (id: string | null): StoredSchedule | null => {
    const stored = id === null ? null : store.get(id)
    return stored?.schedule.channelId === channelId ? stored : null
  }

  /** Replies to a press or a form, or replaces what the deferred reply or update shows. */
  const show = async (content: string, view: Partial<ReturnType<typeof detailView>> = {}): Promise<void> => {
    const message = {embeds: [], components: [], ...view, content}
    if (interaction.deferred || interaction.replied) await editInteractionAsync(interaction, message, logger)
    else await replyInteractionAsync(interaction, {...message, ephemeral: true}, logger)
  }

  /** The record, or why there is none to show. Reads memory only. */
  const lookUp = (id: string | null): StoredSchedule | string =>
    store.loaded() ? (find(id) ?? GONE_COPY) : NOT_LOADED_COPY

  /** Says what became of a form that was sent, and offers it again with everything in it. */
  const offerAgain = async (content: string, values: ScheduleForm): Promise<void> => {
    for (const [token, entry] of refused) {
      if (entry.until <= clock()) refused.delete(token)
    }
    const token = randomUUID()
    refused.set(token, {values, formId: interaction.customId, until: clock() + INPUT_KEPT_MS})
    const retry = new ButtonBuilder()
      .setCustomId(`${SCHEDULE_ID_PREFIX}retry:${token}`)
      .setLabel('Open the form again')
      .setStyle(ButtonStyle.Primary)
    await show(content, {components: [new ActionRowBuilder<ButtonBuilder>().addComponents(retry)]})
  }

  const refuse = async (why: string, values: ScheduleForm): Promise<void> =>
    offerAgain(`Nothing was saved. ${why}`, values)

  /** The confirmation is for the channel to see; the reply stands in for it when it cannot be posted there. */
  const confirm = async (schedule: Schedule): Promise<void> => {
    const text = savedText(schedule, clock())
    const {channel} = interaction
    const posted = channel?.isSendable() === true && (await sendMessage(channel, {content: text}, logger)).success
    await show(posted ? 'Saved.' : text)
  }

  async function submit(values: ScheduleForm, id: string): Promise<void> {
    await interaction.deferReply({ephemeral: true})
    if (!(await authorized())) return show(DENIED_COPY)
    if (!store.loaded()) return refuse(NOT_LOADED_COPY, values)
    if (action !== 'new' && find(id) === null) return show(GONE_COPY)

    const task = values.task.trim()
    if (task.length === 0) return refuse('Enter the task.', values)
    const now = clock()
    const parsed = parseWhen(values.when, values.zone, now)
    if (!parsed.success) return refuse(parsed.error, values)
    const {cron, timeZone} = parsed.data
    const typed = values.when.trim()
    const nextRunAt = nextTimes(cron, timeZone, now, 1)[0] ?? now
    const saved = {task, when: typed, cron, timeZone, savedBy: person, savedAt: now}

    const places = unsettled.get(store) ?? new Map<string, string>()
    unsettled.set(store, places)

    // A new schedule, unless an earlier send of its form made it: then these values are saved into it, as an edit.
    if (find(id) === null) {
      const binding = await deps.bindingsStore.getBindingByChannelId(channelId)
      if (!binding.success) return refuse('Could not look up this channel. Try again.', values)
      if (binding.data === null) {
        return refuse('No repo is bound to this channel. Use `/fro-bot add-project` first.', values)
      }
      const taken = new Set(store.listForChannel(channelId).map(record => record.schedule.id))
      for (const [other, channel] of places) {
        if (channel === channelId) taken.add(other)
      }
      // Sending the same form again does not count twice.
      taken.delete(id)
      if (taken.size >= SCHEDULES_PER_CHANNEL) {
        const why = `This channel has ${SCHEDULES_PER_CHANNEL} scheduled tasks, the most it can have. Delete one first.`
        return refuse(why, values)
      }
      places.set(id, channelId)
      const created = await store.create({
        ...saved,
        schemaVersion: 1,
        id,
        channelId,
        repository: {owner: binding.data.owner, repo: binding.data.repo},
        owner: person,
        state: {status: 'active'},
        nextRunAt,
        claim: null,
        runs: [],
        skippedAt: null,
        lastAnswer: null,
      })
      if (created.success) {
        places.delete(id)
        return confirm(created.data.schedule)
      }
      // The store may hold it from an earlier send, which the refused write has just read.
      if (find(id) === null) {
        // Refused with nothing there: it is not stored. Any other failure leaves that unknown.
        if (created.error.kind === 'refused') places.delete(id)
        return offerAgain(UNCONFIRMED_COPY, values)
      }
    }
    places.delete(id)

    // Only a new time moves the next run, so that editing the task cannot swallow a run that is due.
    const changed = await store.change(id, current => ({
      ...current,
      ...saved,
      nextRunAt: current.cron === cron && current.timeZone === timeZone ? current.nextRunAt : nextRunAt,
    }))
    const stored = find(id)
    if (stored === null) return show(GONE_COPY)
    return changed === 'saved' ? confirm(stored.schedule) : offerAgain(UNCONFIRMED_COPY, values)
  }

  if (interaction.isModalSubmit()) {
    const field = (id: string): string => interaction.fields.getTextInputValue(id)
    return submit({task: field('task'), when: field('when'), zone: field('zone')}, arg ?? '')
  }

  // These two answer with the form, which has to be the first response, within three seconds: no role lookup first.
  // The input a retry puts back is the presser's own. An edit shows the saved task, so the roles that came with the
  // press are checked. Either form is checked again when it is sent.
  if (action === 'retry') {
    const entry = arg === null ? undefined : refused.get(arg)
    if (entry === undefined || entry.until <= clock() || !interaction.isButton()) {
      return show('That input is gone. Start again with `/fro-bot schedule new` or `/fro-bot schedule list`.')
    }
    await interaction.showModal(scheduleForm(entry.formId, formTitle(entry.formId), entry.values))
    return
  }
  if (action === 'edit' && interaction.isButton()) {
    const stored = memberIsAuthorized(interaction.member, deps.triggerRoleId) ? lookUp(arg) : DENIED_COPY
    if (typeof stored === 'string') return show(stored)
    const {task, when, timeZone} = stored.schedule
    const values = {task, when, zone: timeZone}
    const formId = `${SCHEDULE_ID_PREFIX}save:${stored.schedule.id}`
    await interaction.showModal(scheduleForm(formId, formTitle(formId), values))
    return
  }

  // Run now answers beside the schedule; everything else changes what is shown.
  await (action === 'run' ? interaction.deferReply({ephemeral: true}) : interaction.deferUpdate())
  const id = interaction.isStringSelectMenu() ? (interaction.values[0] ?? null) : arg
  const stored = (await authorized()) ? lookUp(id) : DENIED_COPY
  if (typeof stored === 'string') return show(stored)
  const {schedule} = stored
  const showCurrent = async (note: string): Promise<void> => {
    const current = find(schedule.id)
    return current === null ? show(GONE_COPY) : show(note, detailView(current.schedule))
  }

  if (action === 'pick' || action === 'keep') return showCurrent('')

  if (action === 'run') {
    const result = await schedules.runNow(schedule.id)
    const thread = 'threadId' in result && result.threadId !== null ? `: <#${result.threadId}>` : '.'
    const replies: Record<typeof result.kind, string> = {
      started: `Started${thread}`,
      running: `Nothing was started: a run is already going${thread}`,
      waiting: "The run can't start right now. It starts by itself as soon as it can.",
      paused: 'Nothing was started: the task is paused. Resume it first.',
      failed: 'The run could not be started.',
      unavailable: 'Could not check or save just now, and nothing was started. Try again.',
      gone: GONE_COPY,
    }
    return show(replies[result.kind])
  }

  if (action === 'pause') {
    const changed = await store.change(schedule.id, current =>
      current.state.status === 'paused'
        ? null
        : {...current, state: {status: 'paused', reason: 'operator'}, savedBy: person, savedAt: clock()},
    )
    return showCurrent(changed === 'failed' ? NOT_SAVED_COPY : 'Paused.')
  }

  if (action === 'resume') {
    const binding = await deps.bindingsStore.getBindingByChannelId(channelId)
    if (!binding.success) return showCurrent('Could not look up this channel. Try again.')
    if (binding.data === null) {
      return showCurrent('No repo is bound to this channel. Use `/fro-bot add-project` first.')
    }
    const {owner, repo} = binding.data
    let dropped = ''
    const changed = await store.change(schedule.id, current => {
      if (current.state.status === 'active') return null
      const now = clock()
      const moved = current.repository.owner !== owner || current.repository.repo !== repo
      const {owner: from, repo: was} = current.repository
      dropped = moved ? ` Its earlier runs were in ${from}/${was} and are not carried over.` : ''
      return {
        ...current,
        ...(moved ? {runs: [], lastAnswer: null, claim: null, skippedAt: null} : {}),
        state: {status: 'active'},
        owner: person,
        repository: {owner, repo},
        nextRunAt: nextTimes(current.cron, current.timeZone, now, 1)[0] ?? now,
        savedBy: person,
        savedAt: now,
      }
    })
    const current = find(schedule.id)
    if (changed !== 'saved' || current === null) return showCurrent(changed === 'failed' ? NOT_SAVED_COPY : '')
    return showCurrent(
      `Resumed. It now runs in your name.${dropped}\nNext runs:\n${nextRunLines(current.schedule, clock())}`,
    )
  }

  if (action === 'delete') {
    const button = (name: string, label: string, style: ButtonStyle) =>
      new ButtonBuilder().setCustomId(`${SCHEDULE_ID_PREFIX}${name}:${schedule.id}`).setLabel(label).setStyle(style)
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      button('confirm', 'Delete', ButtonStyle.Danger),
      button('keep', 'Cancel', ButtonStyle.Secondary),
    )
    return show(`Delete the scheduled task ${titleText(schedule)}? This can't be undone.`, {components: [row]})
  }

  if (action === 'confirm') {
    let deleted = await store.delete(stored)
    // Changed under the press, by a tick or somebody else.
    if (!deleted.success && deleted.error.kind === 'refused' && deleted.error.current !== null) {
      deleted = await store.delete(deleted.error.current)
    }
    if (!deleted.success && find(schedule.id) !== null) return showCurrent('Could not delete it. Try again.')
    const going = schedule.claim === null ? '' : ' A run that is going finishes.'
    return show(`Deleted the scheduled task ${titleText(schedule)}.${going}`)
  }
}
