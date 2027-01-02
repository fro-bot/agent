/**
 * What a turn's web subscribers are shown: everything its thread is told, whether it was asked for in Discord or on
 * the web. Nothing is published until the run has a record, and every end of that run goes through `endRun`.
 */

import type {RunState} from '@fro-bot/runtime'

export type ObserveOutput = (text: string, options?: {readonly final?: boolean}) => void

export interface WebMirror {
  /** The run has a record: what was added so far is published, and the rest as it comes. */
  readonly admit: () => void
  readonly append: (text: string) => void
  /** A message of its own in the thread: kept apart from what surrounds it. */
  readonly notice: (text: string) => void
  /** The final frame, once: all of the above. Nothing is added after it. */
  readonly finish: () => void
}

export function createWebMirror(observeOutput: ObserveOutput): WebMirror {
  /** What was added before the run had a record; `undefined` once it has one. */
  let unpublished: string[] | undefined = []
  let finished = false
  let buffer = ''
  /** The last thing added was a notice, so what follows starts a new paragraph. */
  let afterNotice = false

  const push = (text: string, options?: {readonly final?: boolean}): void => {
    try {
      observeOutput(text, options)
    } catch {
      // A subscriber's trouble never reaches the run.
    }
  }
  const add = (text: string, apart: boolean): void => {
    if (finished) return
    const delta = apart && buffer !== '' ? `\n\n${text}` : text
    buffer += delta
    if (unpublished === undefined) push(delta)
    else unpublished.push(delta)
  }

  return {
    admit: () => {
      const held = unpublished ?? []
      unpublished = undefined
      for (const delta of held) push(delta)
    },
    append: text => {
      add(text, afterNotice)
      afterNotice = false
    },
    notice: text => {
      add(text, true)
      afterNotice = true
    },
    finish: () => {
      if (finished || unpublished !== undefined) return
      finished = true
      push(buffer, {final: true})
    },
  }
}

/** The mirrors of the runs that have a record and have not ended, for what is said and written from outside a run. */
const openMirrors = new Map<string, WebMirror>()

/** The run's record exists: publish its mirror. */
export function admitMirror(runId: string, web: WebMirror | undefined): void {
  if (web === undefined) return
  openMirrors.set(runId, web)
  web.admit()
}

/** Show a run's subscribers something its thread is told. A no-op for a run that has no mirror or has ended. */
export function mirrorNotice(runId: string, text: string): void {
  openMirrors.get(runId)?.notice(text)
}

/**
 * The end of a run that has a record, in the order its web subscribers need: what its thread is told, the final output
 * frame, then the terminal status, which closes their streams. `announce` publishes that status.
 */
export async function endRun(
  runId: string,
  announce: () => void | Promise<void>,
  tell?: () => Promise<unknown>,
): Promise<void> {
  try {
    if (tell !== undefined) await tell()
  } finally {
    openMirrors.get(runId)?.finish()
    openMirrors.delete(runId)
    await announce()
  }
}

export interface RunStateObserver {
  readonly observe: (runState: RunState) => Promise<void>
}

const TERMINAL: ReadonlySet<RunState['phase']> = new Set(['COMPLETED', 'FAILED', 'CANCELLED'])

/**
 * An observer that keeps terminal states back until `release`. A run's web subscribers are closed by its terminal
 * status, so a turn with a web mirror announces it only after the last thing its thread is told.
 */
export function holdTerminal(observer: RunStateObserver): RunStateObserver & {readonly release: () => Promise<void>} {
  const held: RunState[] = []
  let released = false
  return {
    observe: async runState => {
      if (released || !TERMINAL.has(runState.phase)) return observer.observe(runState)
      held.push(runState)
    },
    release: async () => {
      released = true
      for (const runState of held.splice(0)) await observer.observe(runState)
    },
  }
}
