/**
 * `/fro-bot schedule new` and `list`, and what they show. The buttons, menu and forms they lead to are handled in
 * `../schedule-interactions.ts`.
 */

import type {ChatInputCommandInteraction, Interaction} from 'discord.js'
import type {Schedule, ScheduleStore} from '../../schedule/store.js'
import type {FroBotDeps} from './fro-bot.js'

import {randomUUID} from 'node:crypto'
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  escapeMarkdown,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js'
import {Effect} from 'effect'

import {scheduleTitle} from '../../schedule/store.js'
import {nextTimes} from '../../schedule/when.js'
import {editInteraction, replyInteraction} from '../io.js'
import {userIsAuthorized} from '../mentions.js'
import {makeGuildCommand} from './guild-command.js'

export const SCHEDULE_ID_PREFIX = 'fb-sched:'
/** The most a channel can have: what a Discord menu holds. */
export const SCHEDULES_PER_CHANNEL = 25

export const DENIED_COPY = 'You are not authorized to schedule tasks here.'
export const NOT_LOADED_COPY = 'Scheduled tasks are not loaded yet. Try again in a minute.'

export interface ScheduleForm {
  readonly task: string
  readonly when: string
  readonly zone: string
}

/** The channel schedules belong to: a thread's parent, where the command or button was used in a thread. */
export function scheduleChannelId(interaction: Pick<Interaction, 'channel' | 'channelId'>): string {
  const {channel} = interaction
  return (channel?.isThread() === true ? channel.parentId : null) ?? interaction.channelId ?? ''
}

export function scheduleForm(customId: string, title: string, values: ScheduleForm): ModalBuilder {
  const field = (id: keyof ScheduleForm, label: string, placeholder: string, max: number) => {
    const input = new TextInputBuilder()
      .setCustomId(id)
      .setLabel(label)
      .setPlaceholder(placeholder)
      .setMaxLength(max)
      .setRequired(true)
      .setStyle(id === 'task' ? TextInputStyle.Paragraph : TextInputStyle.Short)
    // Discord refuses an empty value.
    if (values[id].length > 0) input.setValue(values[id].slice(0, max))
    return new ActionRowBuilder<TextInputBuilder>().addComponents(input)
  }
  return new ModalBuilder()
    .setCustomId(customId)
    .setTitle(title)
    .addComponents(
      field('task', 'Task', 'What should be done each time?', 4000),
      field('when', 'When', 'daily 08:00, monday 09:30, every 6 hours, cron', 100),
      field('zone', 'Time zone', 'UTC, Europe/Stockholm, America/New_York', 64),
    )
}

const stamp = (time: number): string => `<t:${Math.floor(time / 1000)}:f>`

/** The next three times, in the schedule's zone and as Discord shows them to whoever reads. */
export function nextRunLines({cron, timeZone}: Schedule, now: number): string {
  const inZone = new Intl.DateTimeFormat('sv-SE', {timeZone, dateStyle: 'short', timeStyle: 'short'})
  return nextTimes(cron, timeZone, now, 3)
    .map(time => `• ${inZone.format(time)} (your time: ${stamp(time)})`)
    .join('\n')
}

const whenText = ({when, cron, timeZone}: Schedule): string =>
  when === cron ? `\`${cron}\`, in ${timeZone}` : `\`${when}\` (cron \`${cron}\`), in ${timeZone}`

export const titleText = (schedule: Schedule): string => `"${escapeMarkdown(scheduleTitle(schedule.task))}"`

export function savedText(schedule: Schedule, now: number): string {
  // Paused can happen to a schedule while its form is open.
  const next =
    schedule.state.status === 'paused'
      ? 'It is paused: nothing runs until it is resumed.'
      : `Next runs:\n${nextRunLines(schedule, now)}`
  return `Saved the scheduled task ${titleText(schedule)}.\nWhen: ${whenText(schedule)}\n${next}`
}

const PAUSED_BECAUSE = {
  operator: 'by an operator',
  'owner-not-allowed': 'its owner may no longer start tasks here',
  'binding-changed': 'this channel is no longer bound to its repository',
} as const

function lastRunText({runs}: Schedule, dated: boolean): string {
  const run = runs[0]
  if (run === undefined) return 'not run yet'
  const thread = run.threadId === null ? '' : ` <#${run.threadId}>`
  return `${run.outcome}${dated ? `, ${stamp(run.plannedAt)}` : ''}${thread}`
}

export function listView(schedules: readonly Schedule[]) {
  if (schedules.length === 0) {
    return {content: 'No scheduled tasks in this channel. Use `/fro-bot schedule new`.', embeds: [], components: []}
  }
  const shown = [...schedules].sort((a, b) => a.nextRunAt - b.nextRunAt).slice(0, SCHEDULES_PER_CHANNEL)
  // Short enough that 25 lines fit in one embed.
  const lines = shown.map(schedule => {
    const title = scheduleTitle(schedule.task)
    const next = schedule.state.status === 'active' ? `next ${stamp(schedule.nextRunAt)}` : 'paused'
    const short = escapeMarkdown(title.length > 30 ? `${title.slice(0, 29)}…` : title)
    return `• **${short}** · \`${schedule.when.slice(0, 24)}\` · ${next} · last: ${lastRunText(schedule, false)}`
  })
  const menu = new StringSelectMenuBuilder()
    .setCustomId(`${SCHEDULE_ID_PREFIX}pick`)
    .setPlaceholder('Pick a scheduled task')
    .addOptions(
      shown.map(schedule => ({
        label: scheduleTitle(schedule.task),
        value: schedule.id,
        description: `${schedule.when} (${schedule.timeZone})`.slice(0, 100),
      })),
    )
  return {
    content: '',
    embeds: [new EmbedBuilder().setTitle('Scheduled tasks').setDescription(lines.join('\n').slice(0, 4096))],
    components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)],
  }
}

export function detailView(schedule: Schedule) {
  const {state, skippedAt} = schedule
  const paused = state.status === 'paused'
  const embed = new EmbedBuilder()
    .setTitle('Scheduled task')
    .setDescription(schedule.task.slice(0, 4096))
    .addFields(
      {name: 'When', value: whenText(schedule)},
      {name: 'State', value: state.status === 'paused' ? `paused: ${PAUSED_BECAUSE[state.reason]}` : 'active'},
      {name: 'Next run', value: paused ? 'none while paused' : stamp(schedule.nextRunAt)},
      {name: 'Last run', value: lastRunText(schedule, true)},
      ...(skippedAt === null
        ? []
        : [{name: 'Last skipped', value: `${stamp(skippedAt)}, the run before was still going`}]),
      {name: 'Runs in the name of', value: escapeMarkdown(schedule.owner.name)},
    )
  const button = (action: string, label: string, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(`${SCHEDULE_ID_PREFIX}${action}:${schedule.id}`).setLabel(label).setStyle(style)
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button('run', 'Run now', ButtonStyle.Primary),
    paused ? button('resume', 'Resume') : button('pause', 'Pause'),
    button('edit', 'Edit'),
    button('delete', 'Delete', ButtonStyle.Danger),
  )
  return {content: '', embeds: [embed], components: [row]}
}

export interface ScheduleCommandDeps extends Pick<FroBotDeps, 'triggerRoleId' | 'gatewayLogger'> {
  readonly schedules: {readonly store: ScheduleStore}
}

export function createScheduleCommand(
  deps: ScheduleCommandDeps,
): (interaction: ChatInputCommandInteraction) => Effect.Effect<void, Error> {
  const {store} = deps.schedules
  const list = makeGuildCommand(
    {
      name: 'schedule-list',
      authorize: ctx =>
        Effect.promise(async () => ({
          authorized: await userIsAuthorized(ctx.guild, ctx.interaction.user.id, deps.triggerRoleId, ctx.log),
        })),
      denialCopy: DENIED_COPY,
      work: ctx =>
        editInteraction(
          ctx.interaction,
          store.loaded()
            ? listView(store.listForChannel(scheduleChannelId(ctx.interaction)).map(record => record.schedule))
            : {content: NOT_LOADED_COPY},
          ctx.log,
        ),
    },
    deps,
  )

  return interaction => {
    if (interaction.options.getSubcommand(true) === 'list') return list(interaction)
    if (interaction.guild === null) {
      return replyInteraction(
        interaction,
        {content: 'This command must be used in a server.', ephemeral: true},
        deps.gatewayLogger,
      )
    }
    // The zone this person saved last.
    const last = store
      .list()
      .map(record => record.schedule)
      .filter(schedule => schedule.savedBy.id === interaction.user.id)
      .sort((a, b) => b.savedAt - a.savedAt)[0]
    // The form has to be the first response, within three seconds, so the checks are made when it is sent.
    // The new schedule's id is made here, so that sending the form again cannot make a second one.
    const form = scheduleForm(`${SCHEDULE_ID_PREFIX}new:${randomUUID()}`, 'Schedule a task', {
      task: '',
      when: '',
      zone: last?.timeZone ?? 'UTC',
    })
    return Effect.tryPromise({
      try: async () => interaction.showModal(form),
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })
  }
}
