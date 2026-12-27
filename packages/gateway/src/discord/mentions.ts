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

import type {Guild, Message} from 'discord.js'

import type {BindingsStore} from '../bindings/store.js'
import type {RunMentionDeps} from '../execute/run.js'
import type {GatewayLogger} from './client.js'
import {toErrorMessage} from '@fro-bot/runtime'
import {PermissionFlagsBits} from 'discord.js'
import {Effect} from 'effect'
import {runMention} from '../execute/run.js'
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

// ---------------------------------------------------------------------------
// Authorization gate
// ---------------------------------------------------------------------------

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

    if (triggerRoleId !== null) {
      return member.roles.cache.has(triggerRoleId)
    }

    // Fallback: guild-level ManageChannels (no channel overwrites — mirrors add-project.ts).
    return member.permissions.has(PermissionFlagsBits.ManageChannels)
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

  return Effect.tryPromise({
    try: async () => {
      // ── Step 2: Trigger authorization gate ──────────────────────────────
      // Guild is always present for guild channel messages; narrowing is defensive.
      const guild = message.guild
      if (guild === null) {
        logger.warn({}, 'mention: guild is null — skipping (DM or uncached guild)')
        return
      }

      const authorized = await userIsAuthorized(guild, message.author.id, triggerRoleId, logger)
      if (authorized === false) {
        logger.info({userId: message.author.id}, 'mention: unauthorized user')
        await sendMessage(message, {content: 'You are not authorized to run tasks here.'}, logger)
        return
      }

      // ── Step 3: Binding lookup ───────────────────────────────────────────
      const bindingResult =
        channelId === null ? {success: true as const, data: null} : await bindingsStore.getBindingByChannelId(channelId)

      if (bindingResult.success === false) {
        // Store error — fail safely without leaking internal details.
        logger.error({channelId, err: bindingResult.error.message}, 'mention: binding store error')
        await sendMessage(message, {content: 'Something went wrong looking up this channel. Please try again.'}, logger)
        return
      }

      if (bindingResult.data === null) {
        // No binding — channel not connected to a repo.
        await sendMessage(
          message,
          {content: 'This channel is not bound to a repository. Use `/fro-bot add-project` first.'},
          logger,
        )
        return
      }

      const binding = bindingResult.data
      logger.info({channelId, repo: `${binding.owner}/${binding.repo}`}, 'mention: binding found')

      // ── Steps 4–12: Execution lifecycle ─────────────────────────────────
      // runMention owns: concurrency gate → ensure-clone → readyz → lock → run-state → execution.
      // Passing the raw binding; the engine derives the canonical session directory from owner/repo and never
      // uses the stored workspacePath as an OpenCode directory.
      await runMention(message, binding, runDeps)
    },
    catch: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  })
}
