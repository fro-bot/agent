import type {AgentContext} from '../../features/agent/types.js'
import type {SkipReason, TriggerContext, TriggerResultProcess} from '../../features/triggers/types.js'
import type {Octokit} from '../../services/github/types.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import * as core from '@actions/core'
import {collectAgentContext} from '../../features/agent/index.js'
import {routeEvent} from '../../features/triggers/index.js'
import {getRepositoryPermission} from '../../services/github/api.js'
import {BOT_LOGIN_FALLBACK} from '../../services/github/client.js'
import {createClient, getBotLogin, parseGitHubContext} from '../../services/github/index.js'
import {createLogger} from '../../shared/logger.js'

export interface RoutingPhaseResult {
  readonly githubClient: Octokit
  readonly triggerResult: TriggerResultProcess
  readonly agentContext: AgentContext
  readonly botLogin: string | null
  /** The run's GitHub server (`GITHUB_SERVER_URL`) from the parsed context, for the trace's run link. */
  readonly serverUrl?: string
}

/** Routing declined the event; carries the skip reason so the run can surface it outside the logs. */
export interface RoutingPhaseSkip {
  readonly skipped: true
  readonly skipReason: SkipReason
  readonly skipMessage: string
  /**
   * The trigger context the router built even for an event it declined, so a skipped run can still compute its logical key
   * (and so its trace session) like a processed one.
   */
  readonly context: TriggerContext
}

/** Visibility only: one workflow annotation, never a comment or reaction. Best-effort, never throws. */
function emitSkipNotice(skipReason: SkipReason, skipMessage: string): void {
  try {
    core.notice(`Fro Bot skipped this event (${skipReason}): ${skipMessage}`, {title: 'Fro Bot skipped event'})
  } catch {
    // Annotation is best-effort; the reason is also logged and written to the job summary.
  }
}

export async function runRouting(
  bootstrap: BootstrapPhaseResult,
  _startTime: number,
): Promise<RoutingPhaseResult | RoutingPhaseSkip> {
  const contextLogger = createLogger({phase: 'context'})
  const githubContext = parseGitHubContext(contextLogger)
  const githubClient = createClient({token: bootstrap.inputs.githubToken, logger: contextLogger})
  const botLogin = await getBotLogin(githubClient, contextLogger)

  let senderAssociation: string | null = null
  if (
    githubContext.event.type === 'pull_request' &&
    (githubContext.event.action === 'review_requested' || githubContext.event.action === 'ready_for_review')
  ) {
    const {owner, repo} = githubContext.repo
    senderAssociation = await getRepositoryPermission(
      githubClient,
      owner,
      repo,
      githubContext.event.sender.login,
      contextLogger,
    )
  }

  const triggerLogger = createLogger({phase: 'trigger'})
  const triggerResult = routeEvent(githubContext, triggerLogger, {
    botLogin,
    // getBotLogin returns BOT_LOGIN_FALLBACK when GET /user fails; that default is not a resolved identity.
    botLoginVerified: botLogin !== BOT_LOGIN_FALLBACK,
    requireMention: true,
    promptInput: bootstrap.inputs.prompt,
    senderAssociation,
    reviewSkipLabel: bootstrap.inputs.reviewSkipLabel,
  })

  if (!triggerResult.shouldProcess) {
    triggerLogger.info('Skipping event', {
      reason: triggerResult.skipReason,
      message: triggerResult.skipMessage,
    })
    emitSkipNotice(triggerResult.skipReason, triggerResult.skipMessage)
    return {
      skipped: true,
      skipReason: triggerResult.skipReason,
      skipMessage: triggerResult.skipMessage,
      context: triggerResult.context,
    }
  }

  triggerLogger.info('Event routed for processing', {
    eventType: triggerResult.context.eventType,
    hasMention: triggerResult.context.hasMention,
    command: triggerResult.context.command?.action ?? null,
  })

  const agentContext = await collectAgentContext({
    logger: contextLogger,
    octokit: githubClient,
    triggerContext: triggerResult.context,
    botLogin,
  })

  return {
    githubClient,
    triggerResult,
    agentContext,
    botLogin,
    serverUrl: githubContext.serverUrl,
  }
}
