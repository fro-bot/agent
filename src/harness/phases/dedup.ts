import type {TriggerContext} from '../../features/triggers/types.js'
import type {DeduplicationEntity, DeduplicationMarker} from '../../services/cache/dedup.js'
import type {CacheAdapter} from '../../services/cache/types.js'
import type {Logger} from '../../shared/logger.js'
import * as core from '@actions/core'
import {restoreDeduplicationMarker, saveDeduplicationMarker} from '../../services/cache/dedup.js'
import {toErrorMessage} from '../../shared/errors.js'
import {createLogger} from '../../shared/logger.js'
import {htmlCode, htmlLink, htmlParagraph, htmlStrong} from '../../shared/summary-html.js'

const DEDUP_EVENT_TYPES = new Set(['pull_request', 'issues'])

const DEDUP_BYPASS_ACTIONS = new Set(['synchronize', 'reopened'])

export interface DedupCheckResult {
  readonly shouldProceed: boolean
  readonly entity: DeduplicationEntity | null
}

export function extractDedupEntity(context: TriggerContext): DeduplicationEntity | null {
  if (context.target == null) {
    return null
  }

  if (!DEDUP_EVENT_TYPES.has(context.eventType)) {
    return null
  }

  if (context.eventType === 'pull_request' && context.target.kind === 'pr') {
    return {entityType: 'pr', entityNumber: context.target.number}
  }

  if (context.eventType === 'issues' && context.target.kind === 'issue') {
    return {entityType: 'issue', entityNumber: context.target.number}
  }

  return null
}

export async function runDedup(
  dedupWindow: number,
  triggerContext: TriggerContext,
  repo: string,
  _startTime: number,
  logger: Logger = createLogger({phase: 'dedup'}),
  cacheAdapter?: CacheAdapter,
): Promise<DedupCheckResult> {
  const entity = extractDedupEntity(triggerContext)

  if (dedupWindow === 0) {
    return {shouldProceed: true, entity}
  }

  if (entity == null) {
    return {shouldProceed: true, entity: null}
  }

  const headSha = triggerContext.target?.headSha
  logger.info('Dedup check', {eventType: triggerContext.eventType, action: triggerContext.action, headSha})

  const marker = await restoreDeduplicationMarker(repo, entity, logger, cacheAdapter)
  if (marker == null) {
    return {shouldProceed: true, entity}
  }

  if (marker.runId === triggerContext.runId) {
    return {shouldProceed: true, entity}
  }

  const markerTimestampMs = new Date(marker.timestamp).getTime()
  if (Number.isNaN(markerTimestampMs)) {
    logger.warning('Dedup marker timestamp is invalid; proceeding without dedup', {
      markerTimestamp: marker.timestamp,
    })
    return {shouldProceed: true, entity}
  }

  const CLOCK_SKEW_TOLERANCE_MS = 60_000
  const markerAge = Date.now() - markerTimestampMs
  if (markerAge < -CLOCK_SKEW_TOLERANCE_MS) {
    logger.warning('Dedup marker timestamp is too far in the future; proceeding without dedup', {
      markerTimestamp: marker.timestamp,
      markerAge,
    })
    return {shouldProceed: true, entity}
  }

  const effectiveAge = Math.max(0, markerAge)
  if (effectiveAge > dedupWindow) {
    return {shouldProceed: true, entity}
  }

  // With a known head on both sides, only the same head is a duplicate. Otherwise (legacy marker) fall back to the
  // action bypass so `synchronize`/`reopened` keep running.
  const headsKnown = marker.headSha != null && headSha != null
  const action = triggerContext.action
  if (headsKnown ? marker.headSha !== headSha : action != null && DEDUP_BYPASS_ACTIONS.has(action)) {
    return {shouldProceed: true, entity}
  }

  logger.info('Skipping duplicate trigger within dedup window', {
    eventType: triggerContext.eventType,
    action: triggerContext.action,
    runId: triggerContext.runId,
    markerRunId: marker.runId,
    markerTimestamp: marker.timestamp,
    dedupWindow,
    entityType: entity.entityType,
    entityNumber: entity.entityNumber,
  })

  await writeDedupSkipSummary(triggerContext, entity, marker, effectiveAge, dedupWindow, logger)

  return {shouldProceed: false, entity}
}

export async function saveDedupMarker(
  triggerContext: TriggerContext,
  entity: DeduplicationEntity,
  repo: string,
  logger: Logger = createLogger({phase: 'dedup'}),
  cacheAdapter?: CacheAdapter,
): Promise<void> {
  const marker: DeduplicationMarker = {
    timestamp: new Date().toISOString(),
    runId: triggerContext.runId,
    action: triggerContext.action ?? 'unknown',
    eventType: triggerContext.eventType,
    entityType: entity.entityType,
    entityNumber: entity.entityNumber,
    headSha: triggerContext.target?.headSha,
  }

  await saveDeduplicationMarker(repo, entity, marker, logger, cacheAdapter)
}

async function writeDedupSkipSummary(
  triggerContext: TriggerContext,
  entity: DeduplicationEntity,
  marker: DeduplicationMarker,
  ageMs: number,
  dedupWindow: number,
  logger: Logger,
): Promise<void> {
  try {
    const ageSeconds = Math.round(ageMs / 1000)
    const windowSeconds = Math.round(dedupWindow / 1000)
    const entityLabel = `${entity.entityType} #${entity.entityNumber}`
    const priorRunUrl = `https://github.com/${triggerContext.repo.owner}/${triggerContext.repo.repo}/actions/runs/${marker.runId}`

    core.summary
      .addHeading('Fro Bot Agent Run — Skipped (Dedup)', 2)
      .addRaw(
        `${htmlParagraph(`Execution skipped because the agent already ran for ${htmlStrong(entityLabel)} recently.`)}\n`,
      )
      .addTable([
        [
          {data: 'Detail', header: true},
          {data: 'Value', header: true},
        ],
        ['Current action', htmlCode(`${triggerContext.eventType}.${triggerContext.action ?? 'unknown'}`)],
        ['Prior run', htmlLink(String(marker.runId), priorRunUrl)],
        ['Prior action', htmlCode(`${marker.eventType}.${marker.action}`)],
        ['Time since prior run', `${ageSeconds}s`],
        ['Dedup window', `${windowSeconds}s`],
      ])
      .addRaw(
        '<blockquote>Dedup is best-effort suppression. Use workflow concurrency groups to prevent overlapping runs.</blockquote>\n',
      )

    await core.summary.write()
  } catch (error) {
    logger.warning('Failed to write dedup skip summary', {error: toErrorMessage(error)})
  }
}
