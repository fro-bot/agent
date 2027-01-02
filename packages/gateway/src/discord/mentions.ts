/**
 * Discord mention router — handles `@fro-bot` mentions in guild channels and their threads.
 *
 * Responsibility boundary:
 * - Early guards: skip if the bot is not mentioned; in a thread, only a mention typed in the message counts.
 * - Trigger authorization gate: resolve the invoking member via REST and check the
 *   configured trigger role (or guild-level ManageChannels as fallback).
 * - Binding lookup: resolve the repo binding for the source channel, or a thread's parent channel.
 * - Hand off to `runMention` in `execute/run.ts` for the full execution lifecycle.
 *   `runMention` owns: concurrency gate, ensure-clone, readyz, lock, run-state, execution.
 *
 * Security invariants (MUST NOT be weakened):
 * - Authorization gate uses `guild.members.fetch()` (REST) not `members.cache.get()`
 *   (which returns undefined without the GuildMembers privileged intent — documented
 *   false-negative trap). Fail CLOSED: any fetch/permission error → deny.
 * - Unauthorized → terminal "not authorized" reply, no further work.
 * - Every Discord send routes through `sendMessage` (from `discord/io.ts`) which
 *   enforces `allowedMentions: { parse: [] }`.
 * - No internal detail (error messages, IDs, paths) is ever posted to Discord.
 */

import type {Guild, GuildMember, Interaction, Message} from 'discord.js'

import type {BindingsStore} from '../bindings/store.js'
import type {RepoBinding} from '../bindings/types.js'
import type {RunMentionDeps} from '../execute/run.js'
import type {GatewayLogger} from './client.js'
import {toErrorMessage} from '@fro-bot/runtime'
import {PermissionFlagsBits, RESTJSONErrorCodes} from 'discord.js'
import {Effect} from 'effect'
import {runMention} from '../execute/run.js'
import {unlessAborted} from '../execute/session-store.js'
import {inArrivalOrder} from '../execute/waiting-line.js'
import {sendMessage} from './io.js'

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

export interface MentionDeps {
  /** Bindings store for channel → repo resolution. */
  readonly bindingsStore: BindingsStore
  /**
   * Discord role ID that confers trigger authorization.
   *
   * - If set: invoking member must have this role.
   * - If `null`: invoking member must have guild-level `ManageChannels`.
   */
  readonly triggerRoleId: string | null
  /** Run-lifecycle deps forwarded verbatim to `runMention`. */
  readonly run: RunMentionDeps
  readonly logger: GatewayLogger
}

/** How long a mention's lookups may take, which is also how long they can hold back the mentions after it. */
export const LOOKUP_TIMEOUT_MS = 10_000

const LOOKUP_FAILED_REPLY = 'Something went wrong looking up this channel. Please try again.'

/** Keys the per-channel order of mentions, apart from the order of admissions that `runMention` enters. */
const mentionOrder = {}

// ---------------------------------------------------------------------------
// Authorization gate
// ---------------------------------------------------------------------------

/** The configured trigger role, or guild-level `ManageChannels` (no channel overwrites — mirrors add-project.ts). */
function holdsTriggerRole(member: GuildMember, triggerRoleId: string | null): boolean {
  return triggerRoleId === null
    ? member.permissions.has(PermissionFlagsBits.ManageChannels)
    : member.roles.cache.has(triggerRoleId)
}

/**
 * The same rule on the member Discord sends with an interaction, which holds their roles as they are now, for an answer
 * that cannot wait for a lookup. Anything but a full member is refused.
 */
export function memberIsAuthorized(member: Interaction['member'], triggerRoleId: string | null): boolean {
  return member !== null && 'displayName' in member && holdsTriggerRole(member, triggerRoleId)
}

/**
 * Whether `userId` may start tasks now, for work nobody is waiting on. The member is read from Discord, never from the
 * cache, which can still hold a role that was taken away. `unknown` is a lookup that got no answer, not a refusal.
 */
export async function checkTriggerRole(
  guild: Guild,
  userId: string,
  triggerRoleId: string | null,
  logger: GatewayLogger,
): Promise<'allowed' | 'not-allowed' | 'unknown'> {
  try {
    const member = await guild.members.fetch({user: userId, force: true})
    return holdsTriggerRole(member, triggerRoleId) ? 'allowed' : 'not-allowed'
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    // Discord saying there is no such member is an answer.
    if (code === RESTJSONErrorCodes.UnknownMember || code === RESTJSONErrorCodes.UnknownUser) return 'not-allowed'
    logger.warn({err: toErrorMessage(error)}, 'mention: member permission resolution failed')
    return 'unknown'
  }
}

/**
 * Resolve whether the invoking user is authorized to trigger an execution.
 *
 * Uses `guild.members.fetch()` (REST call) — NOT `members.cache.get()` — to
 * guarantee correct resolution regardless of intent configuration.
 * Fails CLOSED: any resolution error returns `false`.
 *
 * Exported so program.ts can reuse the same auth gate for button interactions.
 */
export async function userIsAuthorized(
  guild: Guild,
  userId: string,
  triggerRoleId: string | null,
  logger: GatewayLogger,
): Promise<boolean> {
  try {
    // REST call — works without the privileged GuildMembers intent.
    // Do NOT use guild.members.cache.get() — returns undefined without the intent.
    const member = await guild.members.fetch(userId)
    return holdsTriggerRole(member, triggerRoleId)
  } catch (error) {
    // Fail closed: if we cannot resolve member permissions, deny.
    logger.warn({err: toErrorMessage(error)}, 'mention: member permission resolution failed — denying')
    return false
  }
}

// ---------------------------------------------------------------------------
// Public handler
// ---------------------------------------------------------------------------

/**
 * Handle a direct `@fro-bot` mention in a guild channel or one of its threads.
 *
 * Returns an `Effect` so the caller (program.ts) can handle failures uniformly.
 * Internal errors are logged; coarse user-visible messages are posted to Discord.
 *
 * Ordering: binding lookup → authorization → hand off to runMention.
 * runMention owns: concurrency gate → ensure-clone → readyz → execution.
 * This ordering ensures duplicate mentions are rejected by the concurrency gate
 * before any GitHub App token is minted or workspace clone is attempted.
 */
export function handleMention(message: Message, botUserId: string, deps: MentionDeps): Effect.Effect<void, Error> {
  const {bindingsStore, triggerRoleId, run: runDeps, logger} = deps

  // ── Guard: skip if the bot is not mentioned ──────────────────────────────
  // In a thread only a typed mention counts: a reply ping, @everyone or a role ping reaches the bot too, and would turn
  // ordinary talk into a task.
  const inThread = message.channel.isThread()
  const mentioned = inThread ? new RegExp(`<@!?${botUserId}>`).test(message.content) : message.mentions.has(botUserId)
  if (mentioned === false) {
    return Effect.void
  }
  // A thread has no binding or permissions of its own: both are its parent channel's.
  const channelId = message.channel.isThread() ? message.channel.parentId : message.channel.id

  /** The repo to run in, or the reply that says why not. */
  const lookUp = async (guild: Guild): Promise<RepoBinding | string> => {
    // ── Step 2: Trigger authorization gate ──────────────────────────────
    const authorized = await userIsAuthorized(guild, message.author.id, triggerRoleId, logger)
    if (authorized === false) {
      logger.info({userId: message.author.id}, 'mention: unauthorized user')
      return 'You are not authorized to run tasks here.'
    }

    // ── Step 3: Binding lookup ───────────────────────────────────────────
    const bindingResult =
      channelId === null ? {success: true as const, data: null} : await bindingsStore.getBindingByChannelId(channelId)

    if (bindingResult.success === false) {
      // Store error — fail safely without leaking internal details.
      logger.error({channelId, err: bindingResult.error.message}, 'mention: binding store error')
      return LOOKUP_FAILED_REPLY
    }

    if (bindingResult.data === null) {
      // No binding — channel not connected to a repo.
      return 'This channel is not bound to a repository. Use `/fro-bot add-project` first.'
    }

    const binding = bindingResult.data
    logger.info({channelId, repo: `${binding.owner}/${binding.repo}`}, 'mention: binding found')
    return binding
  }

  return Effect.tryPromise({
    try: async () => {
      // Guild is always present for guild channel messages; narrowing is defensive.
      const guild = message.guild
      if (guild === null) {
        logger.warn({}, 'mention: guild is null — skipping (DM or uncached guild)')
        return
      }

      // Lookups run at once; what follows them takes its turn, so mentions are admitted in the order they arrived.
      const found = unlessAborted(lookUp(guild), AbortSignal.timeout(LOOKUP_TIMEOUT_MS))
      found.catch(() => {})
      let handedOn: Promise<unknown> = Promise.resolve()
      await inArrivalOrder(mentionOrder, channelId ?? message.channel.id, async () => {
        const answer = (await found) ?? LOOKUP_FAILED_REPLY
        // ── Steps 4–12: Execution lifecycle ───────────────────────────────
        // runMention owns: concurrency gate → ensure-clone → readyz → lock → run-state → execution. It gets the raw
        // binding, and never uses the stored workspacePath as an OpenCode directory. Not awaited here: its admission
        // is entered before this turn ends.
        handedOn =
          typeof answer === 'string'
            ? sendMessage(message, {content: answer}, logger)
            : runMention(message, answer, runDeps)
      })
      await handedOn
    },
    catch: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  })
}
