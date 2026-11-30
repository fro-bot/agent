import type {CacheSaveResult} from './cache-save-result.js'
import type {SpanResult} from './lifecycle-tracer.js'

// Its own module, not part of `cache-save-result.ts`: that file is reachable from the runtime package's declaration build, and
// a type import of the tracer there pulls the Action's tracer into a package that must not depend on it.
/**
 * A cache save span's result: the save's own outcome is the reason, and only a save that left nothing persisted is a failure.
 * A rejected or errored Actions cache write whose object store persisted is not: the state is durable, so it succeeded with
 * reason `store-only`.
 */
export function cacheSaveSpanResult(saved: CacheSaveResult): SpanResult {
  switch (saved.outcome) {
    case 'persisted':
      return {outcome: 'succeeded', reason: saved.outcome}
    case 'cache-error':
    case 'cache-rejected':
      return saved.storePersisted
        ? {outcome: 'succeeded', reason: 'store-only'}
        : {outcome: 'failed', reason: saved.outcome}
    case 'skipped-by-configuration':
    case 'skipped-empty':
    case 'checkpoint-declined':
    case 'ownership-declined':
      return {outcome: 'skipped', reason: saved.outcome}
  }
}
