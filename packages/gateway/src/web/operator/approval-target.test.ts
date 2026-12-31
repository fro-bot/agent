/**
 * What the dashboard is told a request is for, and whether it may approve it: from the V2 ask, through the registry
 * and the live frame, to the decision route.
 */

import type {PermissionRequest} from '../../approvals/coordinator.js'
import type {ApprovalFrameData} from '../../operator-contract/approval-frame.js'

import {Hono} from 'hono'
import {describe, expect, it, vi} from 'vitest'
import {APPROVAL_DETAIL_MAX_LENGTH} from '../../approvals/approval-detail.js'
import {parsePermissionRequest} from '../../approvals/coordinator.js'
import {createApprovalRegistry} from '../../approvals/registry.js'
import {approvalCardRejectOnly, buildApprovalEmbed} from '../../discord/approvals.js'
import {synthesizeApprovalMetadata} from '../../execute/permission-detail-v2.js'
import {setOperatorRouteGuard} from '../operator-route.js'
import {buildDecisionRoute} from './decision-route.js'
import {createWebApprovalOnRegistered} from './web-approval.js'

const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}

/** The request as `run-core-v2` builds it from a V2 `permission.asked`. */
function ask(action: string, resources: readonly string[]): PermissionRequest {
  const request = parsePermissionRequest({
    id: 'per_1',
    sessionID: 'ses_1',
    permission: action === 'shell' ? 'bash' : action,
    patterns: resources,
    always: [],
    metadata: synthesizeApprovalMetadata(action, resources),
  })
  if (request === null) throw new Error('malformed ask')
  return request
}

/** A registered request, as both web surfaces show it, with the decision route over it. */
function raise(request: PermissionRequest) {
  const registry = createApprovalRegistry({logger})
  const postReply = vi.fn().mockResolvedValue({ok: true})
  registry.register({
    requestID: request.requestID,
    sessionID: request.sessionID,
    approvalScopeId: 'thread-1',
    runId: 'run-1',
    directory: '/workspace/acme/widget',
    request,
    effects: {postReply},
  })

  const frames: ApprovalFrameData[] = []
  createWebApprovalOnRegistered({observeApproval: (_runId, data) => frames.push(data), logger})({
    approvalRegistry: registry,
    runId: 'run-1',
    repo: 'acme/widget',
  })(request)

  const app = new Hono()
  setOperatorRouteGuard(app, async () => ({ok: true as const, githubUserId: 1, sessionId: 'sess'}))
  buildDecisionRoute(app, {
    sessionStore: {get: () => ({githubUserId: 1, login: 'alice', issuedAt: 0})},
    runIndex: {lookup: async () => ({repo: 'acme/widget', surface: 'web' as const})},
    denylistCache: {getDenylistState: async () => undefined, isRepoDenied: () => false},
    bindingsLookup: {
      getBindingByRepo: async () => ({
        success: true as const,
        data: {
          owner: 'acme',
          repo: 'widget',
          channelId: 'ch',
          channelName: 'widget',
          workspacePath: '/workspace/acme/widget',
          createdAt: '2026-01-01T00:00:00Z',
          createdByDiscordId: 'u',
          databaseId: 42,
          nodeId: 'R_42',
        },
      }),
    },
    registry,
    auditLogger: {info: vi.fn(), warn: vi.fn()},
    logger,
  })

  const decide = async (decision: 'once' | 'reject') => {
    const response = await app.fetch(
      new Request(`http://localhost/operator/runs/run-1/approvals/${request.requestID}/decision`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({decision}),
      }),
    )
    return response.status
  }
  const [frame] = frames
  const [listed] = registry.describePendingForRun('run-1')
  return {registry, postReply, frame, listed, decide}
}

/** Both surfaces carry `detail` and nothing else about the request. */
function expectShown(raised: ReturnType<typeof raise>, permission: string, detail: Record<string, string>): void {
  expect(raised.listed).toEqual({requestID: 'per_1', permission, ...detail})
  expect(raised.frame).toEqual({requestID: 'per_1', permission, ...detail, settled: false})
}

const URL_SHORT = 'https://example.com/api?q=1'
const urlOfLength = (length: number): string => `https://example.com/${'a'.repeat(length - 20)}`

describe('what a request is for, on the web', () => {
  it.each([
    ['a web fetch', 'webfetch', [URL_SHORT], URL_SHORT],
    // An MCP tool's ask names no resource: its arguments are on neither surface.
    ['an MCP tool', 'docs_search', ['*'], '*'],
    ['several patterns', 'skill', ['review', '', 'deploy'], 'review, deploy'],
    ['line breaks in a pattern', 'skill', ['one\ntwo'], 'one ⏎ two'],
  ])('shows the target of %s, and takes either decision', async (_name, action, resources, target) => {
    // #given / #when / #then
    const approved = raise(ask(action, resources))
    expectShown(approved, action, {target})
    expect(await approved.decide('once')).toBe(200)
    expect(approved.postReply).toHaveBeenCalledWith('per_1', '/workspace/acme/widget', 'once')

    const rejected = raise(ask(action, resources))
    expect(await rejected.decide('reject')).toBe(200)
  })

  it('has no target when the request names nothing, and is approved as before', async () => {
    const raised = raise(ask('webfetch', []))
    expectShown(raised, 'webfetch', {})
    expect(await raised.decide('once')).toBe(200)
  })

  it.each([
    ['a command', 'shell', 'ls', 'bash', {command: 'ls'}],
    ['a path', 'read', '/etc/hosts', 'read', {filepath: '/etc/hosts'}],
  ])('keeps %s in its own field, with no target beside it', (_name, action, resource, permission, detail) => {
    expectShown(raise(ask(action, [resource])), permission, detail)
  })

  it('lets the dashboard approve a URL too long for the Discord card, which still cannot', async () => {
    // #given a URL the card would cut
    const url = urlOfLength(2_000)
    const request = ask('webfetch', [url])
    const raised = raise(request)

    // #then Discord offers no approve, and says where one can be given
    expect(approvalCardRejectOnly(request)).toBe(true)
    expect(buildApprovalEmbed(request, 'https://dash.example').data.description).toContain('on the dashboard')
    expect(
      await raised.registry.handleDecision({
        requestID: 'per_1',
        approvalScopeId: 'thread-1',
        decision: 'once',
        actor: {kind: 'discord-user', userId: 'u'},
      }),
    ).toBe('reject-only')

    // #and the dashboard, shown all of it, can
    expectShown(raised, 'webfetch', {target: url})
    expect(await raised.decide('once')).toBe(200)
  })

  it.each([
    ['one URL past the cap', [urlOfLength(APPROVAL_DETAIL_MAX_LENGTH + 1)]],
    ['several patterns past it together, the first too long for the card', [urlOfLength(3_000), urlOfLength(3_000)]],
    ['several patterns past it together, the first short', ['ok', urlOfLength(APPROVAL_DETAIL_MAX_LENGTH)]],
  ])('cuts %s and takes only a reject', async (_name, resources) => {
    const raised = raise(ask('webfetch', resources))
    expectShown(raised, 'webfetch', {target: resources.join(', ').slice(0, APPROVAL_DETAIL_MAX_LENGTH)})
    expect(await raised.decide('once')).toBe(409)
    expect(raised.postReply).not.toHaveBeenCalled()
    expect(await raised.decide('reject')).toBe(200)
  })

  it('names every pattern on the Discord card, and leaves approving to the dashboard when they do not all fit', async () => {
    // #given two requests whose first pattern alone would fit the card
    const short = ask('skill', ['review', '', 'deploy'])
    const long = ask('webfetch', ['ok', urlOfLength(2_000)])

    // #then the card shows both patterns of the first, and offers no approve for the second
    expect(short.title).toBe('skill: review, deploy')
    expect(approvalCardRejectOnly(short)).toBe(false)
    expect(approvalCardRejectOnly(long)).toBe(true)
    expect(await raise(long).decide('once')).toBe(200)
  })

  it.each([
    ['one pattern', ['\u0007'.repeat(2_000)]],
    ['several patterns', ['\u0007'.repeat(2_000), '\u0007']],
  ])('takes only a reject for a long request with nothing to show: %s', async (_name, resources) => {
    // #given patterns that are all control characters: the card's Action is long, the dashboard is sent nothing
    const raised = raise(ask('webfetch', resources))

    // #then
    expectShown(raised, 'webfetch', {})
    expect(await raised.decide('once')).toBe(409)
    expect(await raised.decide('reject')).toBe(200)
  })
})
