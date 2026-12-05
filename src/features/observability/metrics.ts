import type {ClassificationPath} from '@fro-bot/runtime'
import type {TokenUsage} from '../../shared/types.js'
import type {ErrorRecord, RunMetrics} from './types.js'

export interface MetricsCollector {
  start: () => void
  end: () => void
  setCacheStatus: (status: 'hit' | 'miss' | 'corrupted') => void
  setCacheSource: (source: 'cache' | 'storage' | null) => void
  addSessionUsed: (sessionId: string) => void
  addSessionCreated: (sessionId: string) => void
  addPRCreated: (prUrl: string) => void
  addCommitCreated: (sha: string) => void
  incrementComments: () => void
  setTokenUsage: (usage: TokenUsage | null, model: string | null, cost: number | null) => void
  recordError: (
    type: string,
    message: string,
    recoverable: boolean,
    classificationPath?: ClassificationPath,
    suggestedAction?: string,
  ) => void
  getMetrics: () => RunMetrics
}

/**
 * Create a metrics collector for tracking agent execution statistics.
 *
 * Uses closure-based approach instead of ES6 classes per project conventions.
 * Tracks timing, cache status, sessions, artifacts, token usage, and errors.
 * Call getMetrics() to retrieve an immutable snapshot of current metrics.
 */
export function createMetricsCollector(): MetricsCollector {
  let startTime = 0
  let endTime: number | null = null
  let cacheStatus: 'hit' | 'miss' | 'corrupted' = 'miss'
  let cacheSource: 'cache' | 'storage' | null = null
  const sessionsUsed: string[] = []
  const sessionsCreated: string[] = []
  const prsCreated: string[] = []
  const commitsCreated: string[] = []
  let commentsPosted = 0
  let tokenUsage: TokenUsage | null = null
  let model: string | null = null
  let cost: number | null = null
  const errors: ErrorRecord[] = []

  return {
    start(): void {
      startTime = Date.now()
    },

    end(): void {
      endTime = Date.now()
    },

    setCacheStatus(status: 'hit' | 'miss' | 'corrupted'): void {
      cacheStatus = status
    },

    setCacheSource(source: 'cache' | 'storage' | null): void {
      cacheSource = source
    },

    addSessionUsed(sessionId: string): void {
      if (!sessionsUsed.includes(sessionId)) {
        sessionsUsed.push(sessionId)
      }
    },

    addSessionCreated(sessionId: string): void {
      if (!sessionsCreated.includes(sessionId)) {
        sessionsCreated.push(sessionId)
      }
    },

    addPRCreated(prUrl: string): void {
      if (!prsCreated.includes(prUrl)) {
        prsCreated.push(prUrl)
      }
    },

    addCommitCreated(sha: string): void {
      if (!commitsCreated.includes(sha)) {
        commitsCreated.push(sha)
      }
    },

    incrementComments(): void {
      commentsPosted++
    },

    setTokenUsage(usage: TokenUsage | null, modelId: string | null, costValue: number | null): void {
      tokenUsage = usage
      model = modelId
      cost = costValue
    },

    recordError(
      type: string,
      message: string,
      recoverable: boolean,
      classificationPath?: ClassificationPath,
      suggestedAction?: string,
    ): void {
      const error: ErrorRecord = {
        timestamp: new Date().toISOString(),
        type,
        message,
        recoverable,
        ...(classificationPath == null ? {} : {classificationPath}),
        ...(suggestedAction == null ? {} : {suggestedAction}),
      }
      errors.push(error)
    },

    getMetrics(): RunMetrics {
      const duration = endTime == null ? Date.now() - startTime : endTime - startTime

      return Object.freeze({
        startTime,
        endTime,
        duration,
        cacheStatus,
        cacheSource,
        sessionsUsed: Object.freeze([...sessionsUsed]),
        sessionsCreated: Object.freeze([...sessionsCreated]),
        prsCreated: Object.freeze([...prsCreated]),
        commitsCreated: Object.freeze([...commitsCreated]),
        commentsPosted,
        tokenUsage,
        model,
        cost,
        errors: Object.freeze([...errors]),
      })
    },
  }
}
