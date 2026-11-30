/**
 * Real-binary proof of where the Action's session instruction entries land (#2456): the invariant policy and the operator's
 * `system-prompt-append` text go into the root session's frozen system baseline, never into the user turn, never into a
 * subagent, and a changed or cleared entry reaches the model as a tail update. Each case drives `executeOpenCodeV2` (the
 * Action's own loop, sync included) against the pinned stock binary and a scripted model that records every request body.
 *
 * Runs only when `FRO_BOT_OPENCODE_V2_BIN` names the stock OpenCode binary pinned in
 * `packages/runtime/src/shared/opencode-v2-pin.json`; see `execute-v2.integration.test.ts` for the shared setup.
 * The plugin install uses the npm registry, so the test needs network access.
 */

import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {PromptOptions} from './types.js'
import {execFileSync} from 'node:child_process'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import {buildSystemPolicy} from '../../../packages/runtime/src/agent/system-policy.js'
import pin from '../../../packages/runtime/src/shared/opencode-v2-pin.json'
import {
  BINARY,
  createSandbox,
  handles,
  hasBinary,
  sharedPluginCacheRoots,
  startRealServer,
  startScriptedProvider,
  type ModelRequest,
  type Provider,
  type Sandbox,
} from '../../harness/phases/execute-v2.integration.fixture.js'
import {disposeSandboxes} from '../../harness/phases/sandbox-dispose.fixture.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {createActionClientV2, executeOpenCodeV2} from './execution-v2.js'

const consoleMock = vi.hoisted(() => ({outputTextContent: vi.fn(), outputToolExecution: vi.fn()}))
vi.mock('../../shared/console.js', () => consoleMock)

const CALLER_MARKER = 'CALLER-POLICY-MARKER-4e1c9a'
const CHILD_TASK_MARKER = 'CHILD-TASK-MARKER-b72d05'
const EARLIER_TURN_MARKER = 'EARLIER-RELEASE-TURN-3f8a61'
const REPLACED_MARKER_A = 'CALLER-MARKER-A-91d3c7'
const REPLACED_MARKER_B = 'CALLER-MARKER-B-5a02fe'
/** The sentence OpenCode 2.4.3 writes into the conversation when an entry is deleted (`instruction-entry.ts`). */
const REMOVAL_NOTICE = 'The context under "frobot-1-caller" no longer applies. Disregard it.'
const CHANGE_NOTICE = 'changed and supersedes the previous value'
const SUBAGENT_PREAMBLE = 'You are a subagent spawned by another session.'

const MODEL_REF = {providerID: 'fake', modelID: 'fixture-model'} as const

// A distinctive phrase of the real policy with no character XML escaping would change (a tail update arrives escaped).
const POLICY_PHRASE = 'in this session decides this run'
const POLICY_MARKER = buildSystemPolicy().includes(POLICY_PHRASE) ? POLICY_PHRASE : undefined

const sandboxes: Sandbox[] = []
const providers: Provider[] = []

interface Turn {
  readonly index: number
  readonly role: string
  readonly text: string
}

/** The request's chat messages, in order, with their text flattened. */
function turnsOf(request: ModelRequest): readonly Turn[] {
  const parsed = JSON.parse(request.raw) as {messages?: {role: string; content?: unknown}[]}
  return (parsed.messages ?? []).map((message, index) => ({
    index,
    role: message.role,
    text:
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content.map(part => (part as {text?: string}).text ?? '').join('')
          : '',
  }))
}

const isChild = (request: ModelRequest): boolean =>
  request.hasTools && turnsOf(request).some(turn => turn.role === 'user' && turn.text.includes(SUBAGENT_PREAMBLE))

/** A root generation request carries the Action's user turn. Title requests offer no tools; a child opens with its preamble. */
const isRootAction = (request: ModelRequest): boolean =>
  request.hasTools && !isChild(request) && turnsOf(request).some(turn => turn.text.includes('<delivery_selector>'))

const rootRequests = (provider: Provider): readonly ModelRequest[] => provider.requests.filter(isRootAction)

function promptOptions(systemPromptAppend: string | null): PromptOptions {
  return {
    context: {
      eventName: 'issue_comment',
      repo: 'owner/repo',
      ref: 'refs/heads/main',
      actor: 'user',
      runId: '1',
      issueNumber: 1,
      issueTitle: 'T',
      issueType: 'issue',
      commentBody: 'hi',
      commentAuthor: 'c',
      commentId: 1,
      defaultBranch: 'main',
      diffContext: null,
      hydratedContext: null,
      authorAssociation: null,
      isRequestedReviewer: false,
    },
    customPrompt: null,
    systemPromptAppend,
    cacheStatus: 'hit',
    responseSurface: 'issue-comment',
  }
}

/** One Action execution: the real loop, the real client, and the entry sync before its prompt. */
async function runAction(
  handle: OpenCodeV2ServerHandle,
  systemPromptAppend: string | null,
  continueSessionId?: string,
) {
  return executeOpenCodeV2(
    promptOptions(systemPromptAppend),
    createMockLogger(),
    {
      agent: null,
      model: MODEL_REF,
      timeoutMs: 120_000,
      ...(continueSessionId === undefined ? {} : {continueSessionId}),
    },
    handle,
    undefined,
    createActionClientV2(handle),
  )
}

async function eventually<T>(read: () => T | undefined, what: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function newBox(
  script: Parameters<typeof startScriptedProvider>[0],
  permissions: Parameters<typeof startRealServer>[2] = [],
): Promise<{readonly box: Sandbox; readonly provider: Provider; readonly handle: OpenCodeV2ServerHandle}> {
  const box = createSandbox()
  sandboxes.push(box)
  const provider = await startScriptedProvider(script, 'Fixture answer.')
  providers.push(provider)
  const handle = await startRealServer(box, provider, permissions)
  return {box, provider, handle}
}

/** The indexes of the turns whose text holds `needle`. */
const where = (turns: readonly Turn[], needle: string): readonly string[] =>
  turns.filter(turn => turn.text.includes(needle)).map(turn => `${turn.role}#${turn.index}`)

describe.skipIf(!hasBinary)('the system policy against the real stock binary', () => {
  beforeAll(() => {
    const reported = execFileSync(BINARY as string, ['--version'], {encoding: 'utf8'}).trim()
    if (reported !== `opencode v${pin.version}`) {
      throw new Error(`FRO_BOT_OPENCODE_V2_BIN reports "${reported}", expected opencode v${pin.version}`)
    }
    if (POLICY_MARKER === undefined) throw new Error(`the policy no longer contains "${POLICY_PHRASE}"`)
  })

  afterAll(async () => {
    await disposeSandboxes({
      handles,
      providers,
      roots: [...sandboxes.map(box => box.root), ...sharedPluginCacheRoots()],
    })
  }, 60_000)

  it('puts the policy, then the caller text, in the root system content, and leaves both out of the user turn and out of a subagent', async () => {
    // #given a root that launches one subagent on its first step
    const {provider, handle} = await newBox(
      [{tool: 'subagent', args: {agent: 'general', description: 'Probe child', prompt: CHILD_TASK_MARKER}}],
      [{action: 'subagent', resource: '*', effect: 'allow'}],
    )

    // #when the Action runs a fresh session with the caller text set
    const result = await runAction(handle, CALLER_MARKER)
    expect(result).toMatchObject({success: true})

    // #then the root's first generation request holds both entries in its system content, policy first
    const root = turnsOf(rootRequests(provider)[0] as ModelRequest)
    const system = root.filter(turn => turn.role === 'system')
    const policyAt = system.findIndex(turn => turn.text.includes(POLICY_MARKER as string))
    const callerAt = system.findIndex(turn => turn.text.includes(CALLER_MARKER))
    expect(policyAt).toBeGreaterThanOrEqual(0)
    expect(callerAt).toBeGreaterThanOrEqual(0)
    const combined = system.map(turn => turn.text).join('\n')
    expect(combined.indexOf(POLICY_MARKER as string)).toBeLessThan(combined.indexOf(CALLER_MARKER))
    expect(combined).toContain('<context key="frobot-0-policy">')
    expect(combined).toContain('<context key="frobot-1-caller">')

    // #and neither is in the user turn that was just submitted
    const submitted = root.findLast(turn => turn.role === 'user')
    expect(submitted?.text).toContain('<delivery_selector>')
    expect(submitted?.text).not.toContain(POLICY_MARKER as string)
    expect(submitted?.text).not.toContain(CALLER_MARKER)

    // #and the subagent's request exists and carries neither entry
    const child = await eventually(() => provider.requests.find(isChild), 'the subagent request')
    expect(turnsOf(child).some(turn => turn.text.includes(CHILD_TASK_MARKER))).toBe(true)
    expect(child.raw).not.toContain(POLICY_MARKER as string)
    expect(child.raw).not.toContain(CALLER_MARKER)
    expect(child.raw).not.toContain('frobot-0-policy')
    expect(child.raw).not.toContain('frobot-1-caller')
  }, 180_000)

  describe('on a resumed or earlier-release session', () => {
    let provider: Provider
    let handle: OpenCodeV2ServerHandle
    let box: Sandbox

    beforeAll(async () => {
      ;({provider, handle, box} = await newBox([]))
    }, 180_000)

    it('adds no update notice when the entries are unchanged, and a removal notice when the caller text is cleared', async () => {
      // #given a fresh run with the caller text set
      const first = await runAction(handle, CALLER_MARKER)
      expect(first).toMatchObject({success: true})
      const sessionId = first.sessionId as string
      const afterFirst = rootRequests(provider).length

      // #when it resumes with the same entries
      const unchanged = await runAction(handle, CALLER_MARKER, sessionId)
      expect(unchanged).toMatchObject({success: true, sessionId})

      // #then the next request carries no instruction update at all, and the baseline still holds both entries
      const resumed = turnsOf(rootRequests(provider)[afterFirst] as ModelRequest)
      expect(resumed.filter(turn => turn.text.includes(CHANGE_NOTICE))).toEqual([])
      expect(resumed.filter(turn => turn.text.includes('no longer applies'))).toEqual([])
      expect(where(resumed, '<context key="frobot-0-policy">')).toHaveLength(1)
      expect(where(resumed, '<context key="frobot-1-caller">')).toHaveLength(1)

      // #when it resumes with the caller input cleared
      const afterResume = rootRequests(provider).length
      const cleared = await runAction(handle, null, sessionId)
      expect(cleared).toMatchObject({success: true, sessionId})

      // #then the request carries the removal notice for the caller entry, and the policy stays untouched
      const removal = turnsOf(rootRequests(provider)[afterResume] as ModelRequest)
      expect(where(removal, REMOVAL_NOTICE)).toHaveLength(1)
      expect(removal.filter(turn => turn.text.includes('"frobot-0-policy" no longer applies'))).toEqual([])
      expect(removal.filter(turn => turn.text.includes('"frobot-0-policy" changed'))).toEqual([])
      expect(where(removal, '<context key="frobot-0-policy">')).toHaveLength(1)
    }, 180_000)

    it('writes no caller entry and no removal notice when the caller text is unset on a fresh root run', async () => {
      // #given a fresh session
      const before = rootRequests(provider).length

      // #when the Action runs it with `systemPromptAppend` unset: the sync DELETEs a key that was never written
      const result = await runAction(handle, null)
      expect(result).toMatchObject({success: true})

      // #then the policy is in the root's system content
      const request = rootRequests(provider)[before] as ModelRequest
      const root = turnsOf(request)
      expect(
        where(
          root.filter(turn => turn.role === 'system'),
          POLICY_MARKER as string,
        ),
      ).toHaveLength(1)
      expect(where(root, '<context key="frobot-0-policy">')).toHaveLength(1)

      // #and no caller entry or removal notice appears anywhere in the request
      expect(request.raw).not.toContain('frobot-1-caller')
      expect(request.raw).not.toContain(CALLER_MARKER)
      expect(request.raw).not.toContain(REMOVAL_NOTICE)
      expect(request.raw).not.toContain('no longer applies')
      expect(request.raw).not.toContain('Disregard it')
    }, 180_000)

    it('sends a replaced caller value as a tail update with the old value left in the frozen baseline', async () => {
      // #given a fresh run with caller value A
      const first = await runAction(handle, REPLACED_MARKER_A)
      expect(first).toMatchObject({success: true})
      const sessionId = first.sessionId as string
      const before = rootRequests(provider).length

      // #when it resumes with caller value B
      const replaced = await runAction(handle, REPLACED_MARKER_B, sessionId)
      expect(replaced).toMatchObject({success: true, sessionId})

      // #then the next root request carries a change update for the caller entry holding B
      const request = turnsOf(rootRequests(provider)[before] as ModelRequest)
      const updates = request.filter(turn => turn.text.includes(CHANGE_NOTICE))
      expect(updates).toHaveLength(1)
      const update = updates[0] as Turn
      expect(update.role).toBe('user')
      expect(update.text).toContain('"frobot-1-caller" changed')
      expect(update.text).toContain(REPLACED_MARKER_B)
      expect(update.text).not.toContain('"frobot-0-policy" changed')
      expect(update.text).not.toContain(REMOVAL_NOTICE)

      // #and B appears only in that update; A appears only in the frozen system baseline, never in the update
      expect(where(request, REPLACED_MARKER_B)).toEqual([`${update.role}#${update.index}`])
      const aTurns = request.filter(turn => turn.text.includes(REPLACED_MARKER_A))
      expect(aTurns.length).toBeGreaterThan(0)
      expect(aTurns.every(turn => turn.role === 'system')).toBe(true)
      expect(aTurns.some(turn => turn.text.includes('<context key="frobot-1-caller">'))).toBe(true)
      expect(update.text).not.toContain(REPLACED_MARKER_A)

      // #and the policy stays in the system baseline
      expect(
        where(
          request.filter(turn => turn.role === 'system'),
          POLICY_MARKER as string,
        ),
      ).toHaveLength(1)
      expect(where(request, '<context key="frobot-0-policy">')).toHaveLength(1)
    }, 180_000)

    it('gives a session that already ran a step without entries the policy as a tail update, with its earlier turn kept', async () => {
      // #given a session an earlier release left: it ran one step and no entry was ever written
      const client = createActionClientV2(handle)
      const created = await client.createSession({directory: box.repo, model: MODEL_REF})
      if (!created.success) throw new Error(`createSession failed: ${created.error.kind}`)
      const sessionId = created.data.id
      const sent = await client.prompt({sessionId, text: EARLIER_TURN_MARKER, directory: box.repo})
      if (!sent.success) throw new Error(`prompt failed: ${sent.error.kind}`)
      await eventually(
        () => provider.requests.find(request => request.hasTools && request.raw.includes(EARLIER_TURN_MARKER)),
        'the earlier release step',
      )
      // The step is over once the session is idle and the model has seen no further request for a moment.
      let seen = -1
      await eventually(() => {
        const settled = seen === provider.requests.length
        seen = provider.requests.length
        return settled ? true : undefined
      }, 'the earlier release step to settle')
      await client.waitSession({sessionId})
      const before = rootRequests(provider).length

      // #when the Action path resumes it with the caller text set
      const result = await runAction(handle, CALLER_MARKER, sessionId)
      expect(result).toMatchObject({success: true, sessionId})

      // #then the policy is in no baseline system turn: it arrives later in the conversation, after the earlier turn
      const request = turnsOf(rootRequests(provider)[before] as ModelRequest)
      const earlier = request.find(turn => turn.role === 'user' && turn.text.includes(EARLIER_TURN_MARKER))
      expect(earlier).toBeDefined()
      expect(request.filter(turn => turn.role === 'system' && turn.text.includes(POLICY_MARKER as string))).toEqual([])
      const policyTurns = request.filter(turn => turn.text.includes(POLICY_MARKER as string))
      expect(policyTurns).toHaveLength(1)
      const update = policyTurns[0] as Turn
      expect(update.index).toBeGreaterThan((earlier as Turn).index)
      expect(update.text.startsWith('<system-update>')).toBe(true)
      // The update is XML-escaped text in a user-role turn; the caller entry rides in the same update.
      expect(update.text).toContain('&lt;context key="frobot-0-policy"&gt;')
      expect(update.text).toContain(CALLER_MARKER)
      // The user turn this run submitted still comes last, after the update.
      expect(request.at(-1)?.text).toContain('<delivery_selector>')
      expect(request.at(-1)?.index).toBeGreaterThan(update.index)
    }, 180_000)
  })
})
