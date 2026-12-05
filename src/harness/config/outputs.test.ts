import type {ActionOutputs} from '../../shared/types.js'
import type {ExecutePhaseResult} from '../phases/execute.js'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import * as core from '@actions/core'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {parse} from 'yaml'
import {CACHE_SAVE_STATE_VALUES} from '../../shared/cache-save-result.js'
import {withSettledUsage} from '../phases/observed-turn-v2.js'
import {formatUsageOutputs, setActionOutputs, setCacheSaveResultOutput, setUsageOutputs} from './outputs.js'

// Mock @actions/core
vi.mock('@actions/core', () => ({
  setOutput: vi.fn(),
  info: vi.fn(),
}))

describe('setActionOutputs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('sets all output values correctly', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: 'ses_abc123',
      deliveryKind: 'comment',
      resolvedOutputMode: 'working-dir',
      brokeredPushAllowlist: {
        defaultPaths: ['src/'],
        rootFiles: ['README.md'],
        extraPrefixes: [],
      },
      cacheStatus: 'hit',
      duration: 1500,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledTimes(6)
    expect(mockSetOutput).toHaveBeenCalledWith('session-id', 'ses_abc123')
    expect(mockSetOutput).toHaveBeenCalledWith('resolved-output-mode', 'working-dir')
    expect(mockSetOutput).toHaveBeenCalledWith('delivery-kind', 'comment')
    expect(mockSetOutput).toHaveBeenCalledWith(
      'brokered-push-allowlist',
      JSON.stringify({defaultPaths: ['src/'], rootFiles: ['README.md'], extraPrefixes: []}),
    )
    expect(mockSetOutput).toHaveBeenCalledWith('cache-status', 'hit')
    expect(mockSetOutput).toHaveBeenCalledWith('duration', 1500)
  })

  it('handles null session-id', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: null,
      deliveryKind: 'none',
      resolvedOutputMode: null,
      cacheStatus: 'miss',
      duration: 500,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('session-id', '')
    expect(mockSetOutput).toHaveBeenCalledWith('resolved-output-mode', '')
    expect(mockSetOutput).toHaveBeenCalledWith('delivery-kind', 'none')
    expect(mockSetOutput).toHaveBeenCalledWith('brokered-push-allowlist', '')
    expect(mockSetOutput).toHaveBeenCalledWith('cache-status', 'miss')
    expect(mockSetOutput).toHaveBeenCalledWith('duration', 500)
  })

  it('handles corrupted cache status', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: 'ses_xyz789',
      deliveryKind: 'none',
      resolvedOutputMode: 'branch-pr',
      cacheStatus: 'corrupted',
      duration: 2000,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('cache-status', 'corrupted')
  })

  it('handles zero duration', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: null,
      deliveryKind: 'none',
      resolvedOutputMode: null,
      cacheStatus: 'miss',
      duration: 0,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('duration', 0)
  })

  it('emits resolved-output-mode field when set', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: 'ses_output_mode',
      deliveryKind: 'none',
      resolvedOutputMode: 'branch-pr',
      cacheStatus: 'hit',
      duration: 42,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('resolved-output-mode', 'branch-pr')
  })

  it('emits empty string for resolved-output-mode when null', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputs: ActionOutputs = {
      sessionId: 'ses_output_mode',
      deliveryKind: 'none',
      resolvedOutputMode: null,
      cacheStatus: 'hit',
      duration: 42,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('resolved-output-mode', '')
  })

  it('emits the stable machine-readable output-mode migration record when provided', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputModeMigration = {
      requested: 'auto' as const,
      resolved: 'working-dir' as const,
    }
    const outputs: ActionOutputs = {
      sessionId: 'ses_output_mode_migration',
      deliveryKind: 'none',
      resolvedOutputMode: 'working-dir',
      outputModeMigration,
      cacheStatus: 'hit',
      duration: 42,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('output-mode-migration', JSON.stringify(outputModeMigration))
  })

  it('emits an explicit null migration and empty scalar when resolution is unavailable', () => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>
    const outputModeMigration = {
      requested: 'omitted' as const,
      resolved: null,
    }
    const outputs: ActionOutputs = {
      sessionId: null,
      deliveryKind: 'none',
      resolvedOutputMode: null,
      outputModeMigration,
      cacheStatus: 'miss',
      duration: 0,
    }

    setActionOutputs(outputs)

    expect(mockSetOutput).toHaveBeenCalledWith('resolved-output-mode', '')
    expect(mockSetOutput).toHaveBeenCalledWith('output-mode-migration', JSON.stringify(outputModeMigration))
  })
})

describe('setCacheSaveResultOutput', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(CACHE_SAVE_STATE_VALUES)('sets cache-save-result to %s', value => {
    const mockSetOutput = core.setOutput as ReturnType<typeof vi.fn>

    setCacheSaveResultOutput(value)

    expect(mockSetOutput).toHaveBeenCalledWith('cache-save-result', value)
  })
})

function outputsSet(): Record<string, unknown> {
  return Object.fromEntries(vi.mocked(core.setOutput).mock.calls)
}

describe('setUsageOutputs', () => {
  const tokenUsage = {input: 1200, output: 340, reasoning: 90, cache: {read: 5000, write: 77}}

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('sets the six outputs and one fixed log line for a known cost', () => {
    // #given / #when
    setUsageOutputs({tokenUsage, cost: 0.0421, model: 'anthropic/claude-sonnet-4-5'})

    // #then
    expect(outputsSet()).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      'tokens-input': '1200',
      'tokens-output': '340',
      'tokens-cache-read': '5000',
      'tokens-cache-write': '77',
      'cost-usd': '0.0421',
    })
    expect(vi.mocked(core.info).mock.calls).toEqual([
      [
        'fro-bot usage: model=anthropic/claude-sonnet-4-5 tokens-input=1200 tokens-output=340 tokens-cache-read=5000 tokens-cache-write=77 cost-usd=0.0421 scope=invocation',
      ],
    ])
  })

  it('leaves cost-usd empty when the cost is unknown, so a missing price never reads as $0', () => {
    // #given tokens were read but no cost was
    setUsageOutputs({tokenUsage, cost: null, model: 'p/m'})

    // #then
    expect(outputsSet()['cost-usd']).toBe('')
    expect(vi.mocked(core.info)).toHaveBeenCalledWith(expect.stringContaining('cost-usd= scope=invocation'))
  })

  it('sets cost-usd to 0 only when the cost is a known zero', () => {
    // #given / #when
    setUsageOutputs({tokenUsage, cost: 0, model: 'p/m'})

    // #then
    expect(outputsSet()['cost-usd']).toBe('0')
    expect(vi.mocked(core.info)).toHaveBeenCalledWith(expect.stringContaining('cost-usd=0 scope=invocation'))
  })

  it('writes the totals it is given, which already include delegated subagents', () => {
    // #given a snapshot whose totals are root + child (see collectRunUsageV2), on a root model
    const totals = {input: 100 + 40, output: 50 + 20, reasoning: 1, cache: {read: 10 + 3, write: 5 + 2}}

    // #when
    setUsageOutputs({tokenUsage: totals, cost: 0.3 + 0.05, model: 'root/model'})

    // #then the child's tokens are in the numbers, and the model stays the root's
    expect(outputsSet()).toMatchObject({
      model: 'root/model',
      'tokens-input': '140',
      'tokens-output': '70',
      'tokens-cache-read': '13',
      'tokens-cache-write': '7',
    })
  })

  it('sets every output to empty and logs no line when no turn usage is known', () => {
    // #given / #when
    setUsageOutputs({tokenUsage: null, cost: null, model: null})
    setUsageOutputs(null)

    // #then
    expect(vi.mocked(core.setOutput).mock.calls.slice(0, 6)).toEqual([
      ['model', ''],
      ['tokens-input', ''],
      ['tokens-output', ''],
      ['tokens-cache-read', ''],
      ['tokens-cache-write', ''],
      ['cost-usd', ''],
    ])
    expect(vi.mocked(core.info)).not.toHaveBeenCalled()
  })

  it('publishes a known model, with empty counters and no line, when the totals could not be completed', () => {
    // #given the collector's answer for an unreadable child, applied as the run applies it
    const settled = withSettledUsage({tokenUsage: null, cost: null, model: null} as ExecutePhaseResult, {
      tokens: null,
      cost: null,
      model: 'anthropic/claude-sonnet-4-5',
    })

    // #when
    setUsageOutputs(settled)

    // #then
    expect(outputsSet()).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      'tokens-input': '',
      'tokens-output': '',
      'tokens-cache-read': '',
      'tokens-cache-write': '',
      'cost-usd': '',
    })
    expect(vi.mocked(core.info)).not.toHaveBeenCalled()
  })

  it('derives the outputs and the log line from the same snapshot', () => {
    // #given
    const snapshot = {tokenUsage, cost: 1.5, model: 'p/m'}

    // #when
    setUsageOutputs(snapshot)

    // #then every value in the line is the value of its output
    const values = outputsSet()
    expect(vi.mocked(core.info).mock.calls).toEqual([
      [
        `fro-bot usage: model=${String(values.model)} tokens-input=${String(values['tokens-input'])} tokens-output=${String(values['tokens-output'])} tokens-cache-read=${String(values['tokens-cache-read'])} tokens-cache-write=${String(values['tokens-cache-write'])} cost-usd=${String(values['cost-usd'])} scope=invocation`,
      ],
    ])
  })

  it('keeps an unknown model empty while the tokens stay known', () => {
    // #given / #when
    setUsageOutputs({tokenUsage, cost: 0.1, model: null})

    // #then
    expect(outputsSet().model).toBe('')
    expect(vi.mocked(core.info)).toHaveBeenCalledWith(
      expect.stringContaining('fro-bot usage: model= tokens-input=1200'),
    )
  })
})

describe('formatUsageOutputs model', () => {
  const tokenUsage = {input: 1, output: 1, reasoning: 0, cache: {read: 0, write: 0}}

  it('replaces whitespace, control characters and the field separators so one model stays one token', () => {
    // #given a model string that tries to add a field and a second line
    const model = 'p/m tokens-input=9\nfro-bot\tusage: x\u0000'

    // #when
    const values = formatUsageOutputs({tokenUsage, cost: 0.1, model})

    // #then
    expect(values?.model).toBe('p/m_tokens-input_9_fro-bot_usage:_x_')
    setUsageOutputs({tokenUsage, cost: 0.1, model})
    const line = String(vi.mocked(core.info).mock.calls.at(-1)?.[0])
    expect(line).not.toMatch(/\p{Cc}/u)
    expect(line.match(/ tokens-input=/g)).toHaveLength(1)
  })

  it('leaves an ordinary provider/model untouched', () => {
    // #given / #when / #then
    expect(formatUsageOutputs({tokenUsage, cost: 0, model: 'anthropic/claude-sonnet-4-5'})?.model).toBe(
      'anthropic/claude-sonnet-4-5',
    )
  })
})

describe('formatUsageOutputs cost', () => {
  const tokenUsage = {input: 1, output: 1, reasoning: 0, cache: {read: 0, write: 0}}

  it.each([
    [0.5, '0.5'],
    [12, '12'],
    [0.000001234, '0.000001234'],
    [5e-7, '0.0000005'],
    [1.5e-9, '0.0000000015'],
    [1.5e21, '1500000000000000000000'],
  ])('prints cost %s as the plain decimal %s, with no exponent', (cost, expected) => {
    // #given / #when / #then
    expect(formatUsageOutputs({tokenUsage, cost, model: null})?.costUsd).toBe(expected)
  })

  it('treats a non-finite cost as unknown', () => {
    // #given / #when / #then
    expect(formatUsageOutputs({tokenUsage, cost: Number.NaN, model: null})?.costUsd).toBe('')
  })
})

describe('outputs written by this module are declared in action.yaml', () => {
  // A drift here means an output some caller relies on silently stops existing in the
  // metadata GitHub Actions actually reads (or a typo diverges the two), and nothing else
  // catches it: every existing test here mocks core.setOutput and never touches action.yaml.
  it('every core.setOutput key in outputs.ts has a matching action.yaml output', () => {
    const outputsSource = readFileSync(join(import.meta.dirname, 'outputs.ts'), 'utf8')
    const declaredKeys = [...outputsSource.matchAll(/core\.setOutput\(\s*'([^']+)'/g)]
      .map(match => match[1])
      .filter((key): key is string => key != null)
    expect(declaredKeys.length).toBeGreaterThan(0)

    const actionYaml = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'action.yaml'), 'utf8')) as {
      outputs?: Record<string, unknown>
    }
    expect(actionYaml.outputs).toBeDefined()

    for (const key of new Set(declaredKeys)) {
      expect(actionYaml.outputs).toHaveProperty(key)
    }
  })
})

describe('cache-save-result output description documents every CacheSaveStateValue', () => {
  // The type, the action.yaml declaration, and runtime behaviour have already drifted
  // apart once in this change set (see CacheSaveStateValue's doc comment). Pinned to
  // CACHE_SAVE_STATE_VALUES -- the type's own value set -- rather than a hand-written list
  // here, which would carry the same blind spot the type itself has: a list maintained
  // alongside the type can go stale exactly the way the type did.
  it('mentions every CacheSaveStateValue in the cache-save-result output description', () => {
    const actionYaml = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'action.yaml'), 'utf8')) as {
      outputs?: Record<string, {description?: string}>
    }
    const description = actionYaml.outputs?.['cache-save-result']?.description

    if (typeof description !== 'string') {
      throw new TypeError('action.yaml: cache-save-result output has no description to check')
    }

    // Asserted as a filtered list, not a per-value expect(...).toBe(true): a failing
    // assertion then names every undocumented value in one diff instead of stopping at
    // the first.
    const undocumentedValues = CACHE_SAVE_STATE_VALUES.filter(value => !description.includes(value))
    expect(undocumentedValues).toEqual([])
  })
})
