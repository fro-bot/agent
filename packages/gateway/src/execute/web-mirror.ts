/**
 * What a turn's web subscribers are shown: everything its thread is told, whether it was asked for in Discord or on
 * the web.
 */

import type {RunState} from '@fro-bot/runtime'

export type ObserveOutput = (text: string, options?: {readonly final?: boolean}) => void

export interface WebMirror {
  readonly append: (text: string) => void
  /** A message of its own in the thread: kept apart from what surrounds it. */
  readonly notice: (text: string) => void
  /** The final frame, once: all of the above. */
  readonly finish: () => void
}

export function createWebMirror(observeOutput: ObserveOutput): WebMirror {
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
    append: text => {
      add(text, afterNotice)
      afterNotice = false
    },
    notice: text => {
      add(text, true)
      afterNotice = true
    },
    finish: () => {
      if (finished) return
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
