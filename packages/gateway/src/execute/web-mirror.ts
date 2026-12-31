/**
 * What a turn's web subscribers are shown: everything its thread is told. A turn asked for on the web is shown from
 * the start; one asked for in Discord only once a web launch joins it.
 */

import type {RunState} from '@fro-bot/runtime'

export type ObserveOutput = (text: string, options?: {readonly final?: boolean}) => void

export interface WebMirror {
  readonly show: () => void
  readonly shown: () => boolean
  readonly append: (text: string) => void
  /** A message of its own in the thread: kept apart from what surrounds it. */
  readonly notice: (text: string) => void
  /** The final frame, once: all of the above. */
  readonly finish: () => void
}

export function createWebMirror(observeOutput: ObserveOutput): WebMirror {
  let shown = false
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
    const delta = apart && buffer !== '' ? `\n\n${text}` : text
    buffer += delta
    push(delta)
  }

  return {
    show: () => {
      shown = true
    },
    shown: () => shown,
    append: text => {
      if (!shown) return
      add(text, afterNotice)
      afterNotice = false
    },
    notice: text => {
      if (!shown) return
      add(text, true)
      afterNotice = true
    },
    finish: () => {
      if (!shown || finished) return
      finished = true
      push(buffer, {final: true})
    },
  }
}

export interface RunStateObserver {
  readonly observe: (runState: RunState) => Promise<void>
}

const TERMINAL: ReadonlySet<RunState['phase']> = new Set(['COMPLETED', 'FAILED', 'CANCELLED'])

/**
 * An observer that keeps terminal states back until `release`. A run's web subscribers are closed by its terminal
 * status, so a turn shown on the web announces it only after the last thing its thread is told.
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
