/**
 * Tests for the web approval transport.
 *
 * Verifies that:
 * - `onPending(req)` registers the entry in the approval registry with
 *   `approvalScopeId = ctx.runId` (register-before-fan-out).
 * - `onPending(req)` calls `observeApproval` with the bounded frame data.
 * - `observeApproval` throwing is fail-soft: registration still happened,
 *   no throw escapes `onPending`, a warn is logged.
 * - Oversized command/filepath values are bounded before the frame is built.
 * - The transport does NOT call any visible-output tracking methods.
 */

import type {PermissionRequest} from '../../approvals/coordinator.js'
import type {ApprovalRegistry} from '../../approvals/registry.js'
import type {WebApprovalTransportDeps} from './web-approval.js'
import {describe, expect, it, vi} from 'vitest'
import {APPROVAL_DETAIL_MAX_LENGTH} from '../../approvals/approval-detail.js'
import {createWebApprovalOnRegistered} from './web-approval.js'

// ---------------------------------------------------------------------------
// Stub factories
// ---------------------------------------------------------------------------

function makePermissionRequest(overrides?: Partial<PermissionRequest>): PermissionRequest {
  return {
    requestID: 'req-123',
    sessionID: 'sess-abc',
    permission: 'bash',
    patterns: ['rm -rf /'],
    title: 'Run bash command',
    ...overrides,
  }
}

function makeApprovalRegistry(): ApprovalRegistry {
  return {
    register: vi.fn(),
    attachMessage: vi.fn(),
    markMessagePostFailed: vi.fn(),
    rejectUndeliverable: vi.fn().mockResolvedValue('rejected'),
    has: vi.fn(() => false),
    pending: vi.fn(() => []),
    hasPendingForScope: vi.fn(() => false),
    describePendingForScope: vi.fn(() => []),
    describePendingForRun: vi.fn(() => []),
    handleDecision: vi.fn(async () => 'ok' as const),
    confirmReply: vi.fn(),
    applySettlement: vi.fn(async () => undefined),
    autoApprove: vi.fn().mockResolvedValue('not-found'),
    disposeRun: vi.fn(async () => undefined),
    disposeAll: vi.fn(async () => undefined),
  }
}

function makeDeps(overrides?: Partial<WebApprovalTransportDeps>): WebApprovalTransportDeps {
  return {
    observeApproval: vi.fn(),
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// createWebApprovalOnRegistered — the announce half, for runs another transport registers (Discord)
// ---------------------------------------------------------------------------

function setup(deps = makeDeps()) {
  const approvalRegistry = makeApprovalRegistry()
  const announce = createWebApprovalOnRegistered(deps)({
    approvalRegistry,
    runId: 'run-discord-1',
    repo: 'owner/repo',
  })
  return {approvalRegistry, announce, deps}
}

describe('createWebApprovalOnRegistered', () => {
  it('emits the open frame for the run and registers nothing', () => {
    // #given
    const {approvalRegistry, announce, deps} = setup()

    // #when the Discord transport has registered a request and announces it
    announce(makePermissionRequest({requestID: 'req-d', command: 'ls'}))

    // #then
    expect(deps.observeApproval).toHaveBeenCalledExactlyOnceWith('run-discord-1', {
      requestID: 'req-d',
      permission: 'bash',
      command: 'ls',
      settled: false,
    })
    expect(approvalRegistry.register).not.toHaveBeenCalled()
  })

  it('attaches a settle renderer that emits the settled frame on any settlement', async () => {
    // #given
    const {approvalRegistry, announce, deps} = setup()
    announce(makePermissionRequest({requestID: 'req-d'}))
    const [requestID, render] = vi.mocked(approvalRegistry.attachMessage).mock.calls[0] ?? []
    expect(requestID).toBe('req-d')
    vi.mocked(deps.observeApproval).mockClear()

    // #when the registry settles it (any reason, any actor)
    await render?.(makePermissionRequest({requestID: 'req-d'}), 'reject', null, 'disposed')

    // #then
    expect(deps.observeApproval).toHaveBeenCalledExactlyOnceWith('run-discord-1', {requestID: 'req-d', settled: true})
  })

  it('attaches the settle renderer before the open frame, so a frame that is dropped can still settle', () => {
    // #given
    const order: string[] = []
    const deps = makeDeps({
      observeApproval: vi.fn(() => {
        order.push('observe')
      }),
    })
    const approvalRegistry = makeApprovalRegistry()
    vi.mocked(approvalRegistry.attachMessage).mockImplementation(() => {
      order.push('attach')
    })

    // #when
    createWebApprovalOnRegistered(deps)({approvalRegistry, runId: 'r', repo: 'o/r'})(makePermissionRequest())

    // #then
    expect(order).toEqual(['attach', 'observe'])
  })

  it('is fail-soft: observer throws on open and on settle never escape', async () => {
    // #given
    const deps = makeDeps({
      observeApproval: vi.fn(() => {
        throw new Error('boom')
      }),
    })
    const {approvalRegistry, announce} = setup(deps)

    // #when / #then
    expect(() => announce(makePermissionRequest())).not.toThrow()
    const render = vi.mocked(approvalRegistry.attachMessage).mock.calls[0]?.[1]
    await expect(render?.(makePermissionRequest(), 'reject', null, 'disposed')).resolves.toBeUndefined()
    expect(deps.logger.warn).toHaveBeenCalledTimes(2)
  })
})

describe('createWebApprovalOnRegistered: the frame', () => {
  const framed = (overrides: Partial<PermissionRequest>) => {
    const {announce, deps} = setup()
    announce(makePermissionRequest(overrides))
    return vi.mocked(deps.observeApproval).mock.calls[0]?.[1]
  }

  it('carries the file path', () => {
    expect(framed({filepath: '/etc/hosts', command: undefined})).toMatchObject({filepath: '/etc/hosts'})
  })

  it('omits a command and path the request does not have, and names its patterns instead', () => {
    const frame = framed({command: undefined, filepath: undefined})
    expect(frame).toEqual({
      requestID: expect.any(String) as unknown,
      permission: 'bash',
      target: 'rm -rf /',
      settled: false,
    })
  })

  it('cuts an oversized command and strips its control characters', () => {
    const frame = framed({command: `ls\u0007 ${'x'.repeat(APPROVAL_DETAIL_MAX_LENGTH)}`})
    expect(frame).toMatchObject({settled: false})
    const command = (frame as {command: string}).command
    expect(command).toHaveLength(APPROVAL_DETAIL_MAX_LENGTH)
    expect(command).not.toContain('\u0007')
  })

  it('omits a command that is empty once cleaned', () => {
    expect(framed({command: '\u0007'})).not.toHaveProperty('command')
  })
})
