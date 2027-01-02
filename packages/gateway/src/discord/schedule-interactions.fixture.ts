/**
 * Stand-ins for the buttons, menus, forms and commands of scheduled tasks, for tests that run the real handlers.
 */

import type {ChatInputCommandInteraction} from 'discord.js'
import type {ScheduleInteraction} from './schedule-interactions.js'

import {vi} from 'vitest'

export interface FakeInteractionInit {
  readonly customId?: string
  readonly kind?: 'button' | 'select' | 'modal'
  readonly userId?: string
  readonly channelId?: string
  /** The thread the press was made in; `channelId` is then the thread's. */
  readonly parentId?: string
  readonly values?: readonly string[]
  readonly fields?: Readonly<Record<string, string>>
  /** Whether the person holds the role, as Discord answers now. */
  readonly allowed?: boolean
  readonly inGuild?: boolean
  readonly subcommand?: 'new' | 'list'
}

interface Shown {
  readonly content: string
  readonly embeds?: readonly {toJSON: () => {description?: string; fields?: {name: string; value: string}[]}}[]
  readonly components?: readonly {toJSON: () => {components: {custom_id?: string; label?: string}[]}}[]
  readonly ephemeral?: boolean
  readonly allowedMentions?: unknown
}

export interface FakeModal {
  readonly custom_id: string
  readonly title: string
  readonly components: readonly {readonly components: readonly {custom_id: string; value?: string}[]}[]
}

export const ROLE = 'role'

export function makeFakeInteraction(init: FakeInteractionInit = {}) {
  const {kind = 'button', channelId = '111111111111111111', parentId} = init
  /** Every reply, edit and form, in order. */
  const shown: Shown[] = []
  const modals: FakeModal[] = []
  /** What was posted in the channel for everybody. */
  const posted: string[] = []
  const calls: string[] = []
  const state = {deferred: false, replied: false}
  const answer = (name: string) =>
    vi.fn(async (message: Shown) => {
      calls.push(name)
      state.replied = true
      shown.push(message)
    })
  const defer = (name: string) =>
    vi.fn(async () => {
      calls.push(name)
      state.deferred = true
    })

  const fetchMember = vi.fn(async () => ({
    roles: {cache: {has: (id: string) => init.allowed !== false && id === ROLE}},
    permissions: {has: () => false},
  }))

  const interaction = {
    customId: init.customId ?? '',
    channelId,
    channel: {
      isThread: () => parentId !== undefined,
      parentId: parentId ?? null,
      isSendable: () => true,
      send: vi.fn(async ({content}: {content: string}) => {
        posted.push(content)
      }),
    },
    user: {id: init.userId ?? '222', displayName: `user ${init.userId ?? '222'}`},
    guild: init.inGuild === false ? null : {members: {fetch: fetchMember}},
    /** What Discord sends along with the press: the presser's roles as they are now. */
    member:
      init.inGuild === false
        ? null
        : {
            displayName: `user ${init.userId ?? '222'}`,
            roles: {cache: {has: (id: string) => init.allowed !== false && id === ROLE}},
            permissions: {has: () => false},
          },
    values: init.values ?? [],
    fields: {getTextInputValue: (id: string) => init.fields?.[id] ?? ''},
    options: {getSubcommand: () => init.subcommand ?? 'list', getSubcommandGroup: () => 'schedule'},
    get deferred() {
      return state.deferred
    },
    get replied() {
      return state.replied
    },
    isButton: () => kind === 'button',
    isStringSelectMenu: () => kind === 'select',
    isModalSubmit: () => kind === 'modal',
    isChatInputCommand: () => false,
    reply: answer('reply'),
    editReply: answer('editReply'),
    deferReply: defer('deferReply'),
    deferUpdate: defer('deferUpdate'),
    showModal: vi.fn(async (modal: {toJSON: () => unknown}) => {
      calls.push('showModal')
      modals.push(modal.toJSON() as FakeModal)
    }),
  }

  const last = () => shown.at(-1)
  return {
    interaction: interaction as unknown as ScheduleInteraction & ChatInputCommandInteraction,
    shown,
    modals,
    fetchMember,
    posted,
    calls,
    content: () => last()?.content ?? '',
    /** The custom ids of the buttons and menus the last message offers. */
    offered: () =>
      (last()?.components ?? []).flatMap(row => row.toJSON().components.map(component => component.custom_id ?? '')),
    embed: () => last()?.embeds?.[0]?.toJSON(),
    /** What the fields of the last form were filled in with. */
    form: () =>
      Object.fromEntries(
        (modals.at(-1)?.components ?? []).flatMap(row => row.components.map(c => [c.custom_id, c.value ?? ''])),
      ),
  }
}
