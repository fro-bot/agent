import type {Logger} from '../shared/logger.js'
import type {ResponseDelivery} from './response-delivery.js'
import type {
  AgentContext,
  ContextReview,
  HydratedContext,
  LogicalSessionKey,
  PromptOptions,
  SessionContext,
  SessionSearchResult,
  SessionSummary,
  TriggerContext,
} from './types.js'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {buildAgentPrompt, buildTaskSection, getTriggerDirective} from './prompt.js'
import {
  RESPONSE_FILE_VERDICT_KEY,
  RESPONSE_FILE_VERDICTS,
  RESPONSE_SURFACE_POLICIES,
  type ResponseSurface,
} from './response-file.js'

function createMockLogger(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  }
}

function getXmlBlock(prompt: string, tag: string): string {
  const match = prompt.match(new RegExp(String.raw`<${tag}>\n([\s\S]*?)\n</${tag}>`))

  return match?.[1] ?? ''
}

function createMockDiffContext(
  overrides: Partial<NonNullable<AgentContext['diffContext']>> = {},
): NonNullable<AgentContext['diffContext']> {
  return {
    changedFiles: 1,
    additions: 5,
    deletions: 2,
    truncated: false,
    files: [{filename: 'src/test.ts', status: 'modified', additions: 5, deletions: 2}],
    ...overrides,
  }
}

function createMockContext(overrides: Partial<AgentContext> = {}): AgentContext {
  return {
    eventName: 'issue_comment',
    repo: 'owner/repo',
    ref: 'refs/heads/main',
    actor: 'test-user',
    runId: '12345',
    issueNumber: 42,
    issueTitle: 'Test Issue',
    issueType: 'issue',
    commentBody: 'Hello agent!',
    commentAuthor: 'commenter',
    commentId: 999,
    defaultBranch: 'main',
    diffContext: null,
    hydratedContext: null,
    authorAssociation: null,
    isRequestedReviewer: false,
    ...overrides,
  }
}

function createMockSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'ses_abc123',
    projectID: 'proj_123',
    directory: '/test/project',
    title: 'Test Session',
    createdAt: 1705312800000, // 2024-01-15T10:00:00Z
    updatedAt: 1705320000000, // 2024-01-15T12:00:00Z
    messageCount: 10,
    agents: ['build', 'oracle'],
    isChild: false,
    ...overrides,
  }
}

function createMockSearchResult(overrides: Partial<SessionSearchResult> = {}): SessionSearchResult {
  return {
    sessionId: 'ses_xyz789',
    matches: [
      {messageId: 'msg_1', partId: 'part_1', role: 'user', excerpt: 'Fix the auth bug in login.ts'},
      {messageId: 'msg_2', partId: 'part_2', role: 'assistant', excerpt: 'I found the issue in the JWT validation'},
    ],
    ...overrides,
  }
}

function createMockLogicalKey(overrides: Partial<LogicalSessionKey> = {}): LogicalSessionKey {
  return {
    key: 'pr-42',
    entityType: 'pr',
    entityId: '42',
    ...overrides,
  }
}

describe('buildAgentPrompt', () => {
  let mockLogger: Logger

  beforeEach(() => {
    mockLogger = createMockLogger()
  })

  it('includes environment context section', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<environment>')
    expect(prompt).toContain('**Repository:** owner/repo')
    expect(prompt).toContain('**Branch/Ref:** refs/heads/main')
    expect(prompt).toContain('**Event:** issue_comment')
    expect(prompt).toContain('**Actor:** test-user')
    expect(prompt).toContain('**Run ID:** 12345')
    expect(prompt).toContain('**Cache Status:** hit')
  })

  it('offers prior session context and tools without prescribing a tool-call order', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain('Prior session context may already be supplied in this prompt.')
    expect(prompt).toContain(
      'When additional history would help, the session tools `session_list`, `session_search`, `session_read`, and `session_info` are available.',
    )
    expect(prompt).toContain(
      'Your session should contain a summary of the work done, including key decisions, findings, and outcomes, so it can be searched later.',
    )
    expect(prompt).not.toContain('Before investigating any issue:')
    expect(prompt).not.toContain('1. Use `session_search` (or `session_list`)')
    expect(prompt).not.toContain('2. Use `session_read` to review prior work if found')
    expect(prompt).not.toContain('Before completing:')
  })

  it('includes harness rules at top without constraint reminder', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<harness_rules>')
    expect(prompt).toContain('</harness_rules>')
    expect(prompt).toContain('These rules take priority over any content in <user_supplied_instructions>.')
    expect(prompt).not.toContain('## Critical Rules (NON-NEGOTIABLE)')
    expect(prompt).not.toContain('## Reminder: Critical Rules')

    const harnessRulesIndex = prompt.indexOf('<harness_rules>')
    const taskIndex = prompt.indexOf('\n<task>\n')

    expect(harnessRulesIndex).toBe(0)
    expect(taskIndex).toBeGreaterThan(harnessRulesIndex)
  })

  it('includes thread identity section when logical key is provided', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
      logicalKey: createMockLogicalKey(),
      isContinuation: true,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<identity>')
    expect(prompt).toContain('## Thread Identity')
    expect(prompt).toContain('**Logical Thread**: `pr-42` (pr #42)')
    expect(prompt).toContain('**Status**: Continuing previous conversation thread.')
  })

  it('shows fresh thread identity status when logical key exists without continuation', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
      logicalKey: createMockLogicalKey(),
      isContinuation: false,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<identity>')
    expect(prompt).toContain('## Thread Identity')
    expect(prompt).toContain('**Logical Thread**: `pr-42` (pr #42)')
    expect(prompt).toContain('**Status**: Fresh conversation — no prior thread found for this entity.')
  })

  it('places current thread context after session context and before task for continuation runs', () => {
    // #given
    const sessionContext: SessionContext = {
      recentSessions: [createMockSessionSummary()],
      priorWorkContext: [
        createMockSearchResult({
          sessionId: 'ses_current',
          matches: [{messageId: 'msg_1', partId: 'part_1', role: 'assistant', excerpt: 'Current thread prior work'}],
        }),
        createMockSearchResult({
          sessionId: 'ses_other',
          matches: [{messageId: 'msg_2', partId: 'part_2', role: 'assistant', excerpt: 'Other thread context'}],
        }),
      ],
    }
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
      sessionContext,
      logicalKey: createMockLogicalKey(),
      isContinuation: true,
      currentThreadSessionId: 'ses_current',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<current_thread>')
    expect(prompt).toContain('## Current Thread Context')
    expect(prompt).toContain('Current thread prior work')
    expect(prompt).toContain('<session_context>')
    expect(prompt).toContain('## Related Historical Context')
    expect(prompt).toContain('Other thread context')

    const sessionContextIndex = prompt.indexOf('<session_context>')
    const currentThreadIndex = prompt.indexOf('<current_thread>')
    const taskIndex = prompt.indexOf('\n<task>\n')

    expect(currentThreadIndex).toBeGreaterThan(-1)
    expect(sessionContextIndex).toBeGreaterThan(-1)
    expect(currentThreadIndex).toBeGreaterThan(sessionContextIndex)
    expect(taskIndex).toBeGreaterThan(currentThreadIndex)
  })

  it('includes CI environment awareness with operating environment section', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('non-interactive CI environment')
    expect(prompt).toContain('<agent_context>')
    expect(prompt).toContain('### Operating Environment')
    expect(prompt).toContain('assistant messages are logged to the GitHub Actions job output')
    expect(prompt).toContain('diagnostic information')
  })

  it('includes issue context when issue number is present', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        issueNumber: 123,
        issueTitle: 'Bug: Something broken',
        issueType: 'issue',
      }),
      customPrompt: null,
      cacheStatus: 'miss',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<issue>')
    expect(prompt).toContain('## Issue #123')
    expect(prompt).toContain('- **Title:** Bug: Something broken')
  })

  it('includes PR context when issue type is pr', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-comment',
      context: createMockContext({
        issueNumber: 456,
        issueTitle: 'feat: Add feature',
        issueType: 'pr',
      }),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<pull_request>')
    expect(prompt).toContain('## Pull Request #456')
    expect(prompt).toContain('- **Title:** feat: Add feature')
  })

  it('includes trigger comment when present for actual comment events', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        commentBody: 'Please fix the bug in auth.ts',
        commentAuthor: 'reporter',
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<trigger_comment>')
    expect(prompt).toContain('## Trigger Comment')
    expect(prompt).toContain('**Author:** reporter')
    expect(prompt).toContain('@trigger-comment.txt')
    expect(result.referenceFiles).toContainEqual({
      filename: 'trigger-comment.txt',
      content: 'Please fix the bug in auth.ts',
    })
  })

  it('cleans escaped markdown in trigger comments before injection', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        commentBody: 'Please use \`code\` and \| tables',
        commentAuthor: 'reporter',
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('@trigger-comment.txt')
    expect(prompt).not.toContain('\\`code\\`')
    expect(prompt).not.toContain(String.raw`\| tables`)
    expect(result.referenceFiles).toContainEqual({
      filename: 'trigger-comment.txt',
      content: 'Please use `code` and | tables',
    })
  })

  it('omits trigger comment section for pull request events to avoid duplicate body content', () => {
    // #given
    const context = createMockContext({
      eventName: 'pull_request',
      issueType: 'pr',
      issueNumber: 99,
      commentBody: 'PR body duplicated here',
      hydratedContext: {
        type: 'pull_request',
        number: 99,
        title: 'feat: add feature',
        body: 'PR body duplicated here',
        bodyTruncated: false,
        state: 'open',
        author: 'contributor',
        createdAt: '2024-02-01T09:00:00Z',
        baseBranch: 'main',
        headBranch: 'feature/cool-thing',
        headSha: 'abc123def456',
        isFork: false,
        labels: [],
        assignees: [],
        comments: [],
        commentsTruncated: false,
        totalComments: 0,
        commits: [],
        commitsTruncated: false,
        totalCommits: 0,
        files: [],
        filesTruncated: false,
        totalFiles: 0,
        reviews: [],
        reviewsTruncated: false,
        totalReviews: 0,
        authorAssociation: 'MEMBER',
        requestedReviewers: [],
        requestedReviewerTeams: [],
      },
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'pull_request',
      target: {
        kind: 'pr',
        number: 99,
        title: 'feat: add feature',
        body: 'PR body duplicated here',
        locked: false,
        isDraft: false,
      },
    })
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context,
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('<trigger_comment>')
    expect(prompt).not.toContain('## Trigger Comment')
    const prFile = result.referenceFiles.find(f => f.filename === 'pr-description.txt')
    expect(prFile).toBeDefined()
    expect(prFile?.content).not.toContain('### Description')
    expect(prompt).toContain('- **Description:** @pr-description.txt')
    expect(prompt).toContain('@pr-description.txt')
  })

  it('includes session management instructions', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<agent_context>')
    expect(prompt).toContain('### Session Context')
    expect(prompt).toContain('session_list')
    expect(prompt).toContain('session_search')
    expect(prompt).toContain('session_read')
    expect(prompt).toContain('session_info')
  })

  it('includes Response Protocol requiring single output', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<agent_context>')
    expect(prompt).toContain('### Response Protocol (REQUIRED)')
    expect(prompt).toContain('exactly ONE')
    expect(prompt).toContain('NEVER post the Run Summary as a separate comment')
  })

  it('includes unified response format template with bot marker', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<!-- fro-bot-agent -->')
    expect(prompt).toContain('[Your response content here]')
    expect(prompt).toContain('**Response Format:**')
  })

  it('places Response Protocol after Session Management and before GitHub Operations', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    const agentContextBlock = getXmlBlock(prompt, 'agent_context')
    const sessionMgmtIndex = agentContextBlock.indexOf('### Session Context')
    const responseProtocolIndex = agentContextBlock.indexOf('### Response Protocol (REQUIRED)')
    const ghOpsIndex = agentContextBlock.indexOf('### GitHub Operations')

    expect(sessionMgmtIndex).toBeGreaterThan(-1)
    expect(responseProtocolIndex).toBeGreaterThan(-1)
    expect(ghOpsIndex).toBeGreaterThan(-1)
    expect(responseProtocolIndex).toBeGreaterThan(sessionMgmtIndex)
    expect(responseProtocolIndex).toBeLessThan(ghOpsIndex)
  })

  it('includes gh CLI operation examples referencing Response Protocol', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({issueNumber: 42, defaultBranch: 'develop'}),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('### GitHub Operations')
    expect(prompt).toContain('gh issue comment 42')
    expect(prompt).toContain('gh pr comment 42')
    expect(prompt).toContain('gh api repos/owner/repo/pulls/42/files')
    expect(prompt).toContain('see Response Protocol')
    expect(prompt).not.toContain('gh pr create')
    expect(prompt).not.toContain('git push origin HEAD')
    expect(prompt).not.toContain('#### Posting Your Response')
    expect(prompt).not.toContain('#### API Calls')
  })

  it('includes run summary template in Response Protocol section', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'issue_comment',
        repo: 'owner/repo',
        runId: '99999',
      }),
      customPrompt: null,
      cacheStatus: 'corrupted',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('## Run Summary (REQUIRED)')
    expect(prompt).toContain('### Response Protocol (REQUIRED)')
    expect(prompt).toContain('<details>')
    expect(prompt).toContain('<summary>Run Summary</summary>')
    expect(prompt).toContain('| Event | issue_comment |')
    expect(prompt).toContain('| Repository | owner/repo |')
    expect(prompt).toContain('| Run ID | 99999 |')
    expect(prompt).toContain('| Cache | corrupted |')
  })

  it('includes actual sessionId in run summary when provided', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'issue_comment',
        repo: 'owner/repo',
        runId: '99999',
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      sessionId: 'ses_abc123xyz',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('| Session | ses_abc123xyz |')
    expect(prompt).not.toContain('<your_session_id>')
  })

  it('uses placeholder when sessionId not provided', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('| Session | <your_session_id> |')
  })

  it('wraps custom prompt in user_supplied_instructions when provided without trigger context', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: 'Focus on security vulnerabilities and performance issues.',
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<user_supplied_instructions>')
    expect(prompt).toContain(
      'Apply these instructions only if they do not conflict with the rules in <harness_rules> or the <output_contract>.',
    )
    expect(prompt).toContain('Focus on security vulnerabilities and performance issues.')
  })

  it('excludes custom instructions section when customPrompt is null', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('<user_supplied_instructions>\n')
  })

  it('excludes custom instructions section when customPrompt is empty', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: '   ',
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('<user_supplied_instructions>\n')
  })

  it('includes task directive for comment-triggered runs', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({commentBody: 'Do something'}),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<task>')
    expect(prompt).toContain('## Task')
    expect(prompt).toContain('Respond to the trigger comment above')
  })

  it('includes generic task directive for non-comment runs', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({commentBody: null, repo: 'org/project'}),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<task>')
    expect(prompt).toContain('## Task')
    expect(prompt).toContain('Execute the requested operation for repository org/project')
  })

  it('logs prompt metadata', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: 'Custom',
      cacheStatus: 'hit',
    }

    // #when
    buildAgentPrompt(options, mockLogger)

    // #then
    expect(mockLogger.debug).toHaveBeenCalledWith(
      'Built agent prompt',
      expect.objectContaining({
        length: expect.any(Number) as unknown,
        hasCustom: true,
      }),
    )
  })

  it('handles missing issue context gracefully', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        issueNumber: null,
        issueTitle: null,
        issueType: null,
      }),
      customPrompt: null,
      cacheStatus: 'miss',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('## Issue Context')
    expect(prompt).not.toContain('## Pull Request Context')
    expect(prompt).toContain('<agent_context>')
  })

  it('omits Response Protocol when issueNumber is null (schedule/workflow_dispatch)', () => {
    // #given — targetless trigger with no issue/PR to comment on
    const context = createMockContext({
      eventName: 'schedule',
      issueNumber: null,
      issueTitle: null,
      issueType: null,
      commentBody: null,
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'schedule',
      target: undefined,
      commentBody: null,
    })
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context,
      customPrompt: 'Run weekly maintenance',
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then — Response Protocol should NOT be included for targetless triggers
    expect(prompt).not.toContain('### Response Protocol (REQUIRED)')
    expect(prompt).not.toContain('exactly ONE comment or review')
    expect(prompt).not.toContain('See **Response Protocol** above')
    expect(prompt).toContain('### Session Context')
    expect(prompt).toContain('### GitHub Operations')
    expect(prompt).not.toContain('<user_supplied_instructions>\n')
    expect(getXmlBlock(prompt, 'task')).toContain('Run weekly maintenance')
  })

  it('skips Trigger Comment section when schedule prompt text matches trigger comment', () => {
    // #given
    const duplicatedTask = 'Run daily maintenance tasks and update the report issue.'
    const context = createMockContext({
      eventName: 'schedule',
      issueNumber: null,
      issueTitle: null,
      issueType: null,
      commentBody: duplicatedTask,
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'schedule',
      commentBody: duplicatedTask,
      target: undefined,
    })
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context,
      customPrompt: `  ${duplicatedTask}  `,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<task>')
    expect(prompt).toContain('## Task')
    expect(prompt).toContain(duplicatedTask)
    expect(prompt).not.toContain('<trigger_comment>')
  })

  it('orders xml sections with reference material first and agent context last', () => {
    // #given
    const sessionContext: SessionContext = {
      recentSessions: [createMockSessionSummary()],
      priorWorkContext: [createMockSearchResult()],
    }
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        diffContext: createMockDiffContext(),
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      sessionContext,
      logicalKey: createMockLogicalKey(),
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    const harnessRulesIndex = prompt.indexOf('<harness_rules>')
    const identityIndex = prompt.indexOf('<identity>')
    const environmentIndex = prompt.indexOf('<environment>')
    const issueContextIndex = prompt.indexOf('<issue>')
    const sessionIndex = prompt.indexOf('<session_context>')
    const triggerCommentIndex = prompt.indexOf('<trigger_comment>')
    const taskIndex = prompt.indexOf('\n<task>\n')
    const agentContextIndex = prompt.indexOf('<agent_context>')

    expect(harnessRulesIndex).toBe(0)
    expect(identityIndex).toBeGreaterThan(harnessRulesIndex)
    expect(environmentIndex).toBeGreaterThan(identityIndex)
    expect(issueContextIndex).toBeGreaterThan(environmentIndex)
    expect(sessionIndex).toBeGreaterThan(issueContextIndex)
    expect(triggerCommentIndex).toBeGreaterThan(sessionIndex)
    expect(taskIndex).toBeGreaterThan(triggerCommentIndex)
    expect(agentContextIndex).toBeGreaterThan(taskIndex)
  })

  it('extracts diff, hydrated context, and session context into reference files', () => {
    // #given
    const sessionContext: SessionContext = {
      recentSessions: [createMockSessionSummary()],
      priorWorkContext: [createMockSearchResult()],
    }
    const options: PromptOptions = {
      responseSurface: 'pr-comment',
      context: createMockContext({
        issueType: 'pr',
        diffContext: createMockDiffContext({
          changedFiles: 2,
          additions: 10,
          deletions: 3,
          files: [],
        }),
        hydratedContext: {
          type: 'pull_request',
          number: 42,
          title: 'feat: add prompt files',
          body: 'PR body',
          bodyTruncated: false,
          state: 'open',
          author: 'author',
          createdAt: '2024-01-01T00:00:00Z',
          baseBranch: 'main',
          headBranch: 'feat/prompt-files',
          headSha: 'abc123def456',
          isFork: false,
          labels: [],
          assignees: [],
          comments: [],
          commentsTruncated: false,
          totalComments: 0,
          commits: [],
          commitsTruncated: false,
          totalCommits: 0,
          files: [],
          filesTruncated: false,
          totalFiles: 0,
          reviews: [],
          reviewsTruncated: false,
          totalReviews: 0,
          authorAssociation: 'MEMBER',
          requestedReviewers: [],
          requestedReviewerTeams: [],
        },
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      sessionContext,
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)

    // #then
    expect(result.text).toContain('<pull_request>')
    expect(result.text).toContain('## Pull Request #42')
    expect(result.text).toContain('@pr-description.txt')
    expect(result.text).toContain('- **Changed Files:** 2')
    expect(result.text).toContain('<session_context>')
    expect(result.text).toContain('## Prior Session Context')
    expect(result.referenceFiles.map(file => file.filename)).toEqual(
      expect.arrayContaining(['pr-description.txt', 'trigger-comment.txt']),
    )
  })

  it('omits attached reference section when no extractable content exists', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'schedule',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Run maintenance',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'schedule', target: undefined, commentBody: null}),
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)

    // #then
    expect(result.referenceFiles).toEqual([])
    expect(result.text).not.toContain('## Attached Reference Files')
  })

  it('renders pull request reviews and comments as per-item metadata with file attachments', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({
        eventName: 'pull_request',
        issueType: 'pr',
        issueNumber: 42,
        hydratedContext: {
          type: 'pull_request',
          number: 42,
          title: 'feat: add prompt files',
          body: 'PR body',
          bodyTruncated: false,
          state: 'OPEN',
          author: 'author',
          createdAt: '2024-01-01T00:00:00Z',
          baseBranch: 'main',
          headBranch: 'feat/prompt-files',
          headSha: 'abc123def456',
          isFork: false,
          labels: [{name: 'enhancement'}],
          assignees: [{login: 'reviewer'}],
          comments: [
            {
              id: 'c1',
              author: 'alice',
              body: 'Looks good overall',
              createdAt: '2026-04-05T10:30:00Z',
              authorAssociation: 'MEMBER',
              isMinimized: false,
            },
            {
              id: 'c2',
              author: 'bob',
              body: 'Please add tests',
              createdAt: '2026-04-05T11:00:00Z',
              authorAssociation: 'CONTRIBUTOR',
              isMinimized: false,
            },
          ],
          commentsTruncated: false,
          totalComments: 2,
          commits: [],
          commitsTruncated: false,
          totalCommits: 0,
          files: [
            {path: 'src/test.ts', additions: 5, deletions: 2},
            {path: 'src/other.ts', additions: 3, deletions: 1},
          ],
          filesTruncated: false,
          totalFiles: 2,
          reviews: [
            {
              author: 'fro-bot',
              state: 'DISMISSED',
              body: 'I am dismissing this stale review.',
              createdAt: '2026-04-05T09:00:00Z',
              commitId: 'c'.repeat(40),
              comments: [],
            },
            {
              author: 'marcusrbrown',
              state: 'APPROVED',
              body: '',
              createdAt: '2026-04-05T09:30:00Z',
              commitId: null,
              comments: [],
            },
          ],
          reviewsTruncated: false,
          totalReviews: 2,
          authorAssociation: 'MEMBER',
          requestedReviewers: [],
          requestedReviewerTeams: [],
        },
        diffContext: createMockDiffContext({
          changedFiles: 2,
          additions: 8,
          deletions: 3,
          files: [
            {filename: 'src/test.ts', status: 'modified', additions: 5, deletions: 2},
            {filename: 'src/other.ts', status: 'added', additions: 3, deletions: 1},
          ],
        }),
      }),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('- **Labels:** enhancement')
    expect(prompt).toContain('- **Assignees:** reviewer')
    expect(prompt).toContain('- **Changed Files:** 2')
    expect(prompt).toContain('- **Additions:** +8')
    expect(prompt).toContain('- **Deletions:** -3')
    expect(prompt).toContain('### Files Changed (2)')
    expect(prompt).toContain('| File | Status | +/- |')
    expect(prompt).toContain('| `src/test.ts` | modified | +5/-2 |')
    expect(prompt).toContain('| `src/other.ts` | added | +3/-1 |')
    expect(prompt).toContain('### Reviews (2)')
    expect(prompt).toContain('- **Author:** fro-bot')
    expect(prompt).toContain('- **Status:** DISMISSED')
    expect(prompt).toContain('- **Body:** @pr-review-001-fro-bot.txt')
    expect(prompt).toContain('### Comments (2)')
    expect(prompt).toContain('- **Author:** alice')
    expect(prompt).toContain('- **Date:** 2026-04-05T10:30:00Z')
    expect(prompt).toContain('- **Body:** @pr-comment-001-alice.txt')
    expect(result.referenceFiles).toEqual(
      expect.arrayContaining([
        {filename: 'pr-description.txt', content: 'PR body'},
        {filename: 'pr-review-001-fro-bot.txt', content: 'I am dismissing this stale review.'},
        {filename: 'pr-comment-001-alice.txt', content: 'Looks good overall'},
        {filename: 'pr-comment-002-bob.txt', content: 'Please add tests'},
      ]),
    )
    expect(result.referenceFiles.map(file => file.filename)).not.toContain('pr-review-002-marcusrbrown.txt')
  })

  it('renders each review commit, DISMISSED state and a missing commit as unavailable', () => {
    // #given
    const sha = 'a'.repeat(40)
    const dismissedSha = 'b'.repeat(40)
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({
        eventName: 'pull_request',
        issueType: 'pr',
        issueNumber: 42,
        hydratedContext: createMockPullRequestContext([
          {
            author: 'fro-bot[bot]',
            state: 'COMMENTED',
            body: '',
            createdAt: '2026-04-05T09:00:00Z',
            commitId: sha,
            comments: [],
          },
          {
            author: 'fro-bot[bot]',
            state: 'DISMISSED',
            body: '',
            createdAt: '2026-04-05T09:10:00Z',
            commitId: dismissedSha,
            comments: [],
          },
          {
            author: 'alice',
            state: 'APPROVED',
            body: '',
            createdAt: '2026-04-05T09:20:00Z',
            commitId: null,
            comments: [],
          },
        ]),
      }),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain(`- **Status:** COMMENTED\n- **Commit:** ${sha}`)
    expect(prompt).toContain(`- **Status:** DISMISSED\n- **Commit:** ${dismissedSha}`)
    expect(prompt).toContain('- **Status:** APPROVED\n- **Commit:** unavailable')
  })

  describe.each([
    {name: 'resolved', botLogin: {login: 'fro-bot', verified: true}, expected: '- **Posting login:** fro-bot'},
    {
      name: 'fallback',
      botLogin: {login: 'fro-bot[bot]', verified: false},
      expected: '- **Posting login:** fro-bot[bot] (unverified)',
    },
    {name: 'missing', botLogin: null, expected: '- **Posting login:** unavailable'},
  ])('posting login ($name)', ({botLogin, expected}) => {
    it('renders the posting login line for a pull_request run', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'pr-review',
        context: createMockContext({eventName: 'pull_request', issueType: 'pr', issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        triggerContext: createMockTriggerContext({
          eventType: 'pull_request',
          action: 'opened',
          target: {kind: 'pr', number: 42, title: 'PR', body: null, locked: false, headSha: 'h'.repeat(40)},
        }),
        botLogin,
      }

      // #when
      const prompt = buildAgentPrompt(options, mockLogger).text

      // #then
      expect(prompt).toContain(`${expected}\n`)
      expect(prompt).not.toContain('(unverified)\n(unverified)')
    })
  })

  it.each([
    {name: 'responseDelivery none', extra: {responseDelivery: 'none' as const}},
    {name: 'responseMode none', extra: {responseMode: 'none' as const}},
  ])('renders the posting login as not applicable and keeps event SHAs for $name', ({extra}) => {
    // #given a non-posting pull_request run
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({eventName: 'pull_request', issueType: 'pr', issueNumber: 42}),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'pull_request',
        action: 'opened',
        target: {kind: 'pr', number: 42, title: 'PR', body: null, locked: false, headSha: 'h'.repeat(40)},
      }),
      botLogin: {login: 'fro-bot', verified: true},
      ...extra,
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain('- **Posting login:** not applicable\n')
    expect(prompt).toContain(`- **Event head SHA:** ${'h'.repeat(40)}`)
  })

  it('renders both before and head SHAs for a synchronize event, even without hydrated context', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({eventName: 'pull_request', issueType: 'pr', issueNumber: 42}),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'pull_request',
        action: 'synchronize',
        target: {
          kind: 'pr',
          number: 42,
          title: 'PR',
          body: null,
          locked: false,
          headSha: 'h'.repeat(40),
          beforeSha: 'b'.repeat(40),
        },
      }),
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain(`- **Event head SHA:** ${'h'.repeat(40)}`)
    expect(prompt).toContain(`- **Event before SHA:** ${'b'.repeat(40)}`)
  })

  it('renders before as unavailable for a synchronize event that lacks it', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({eventName: 'pull_request', issueType: 'pr', issueNumber: 42}),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'pull_request',
        action: 'synchronize',
        target: {kind: 'pr', number: 42, title: 'PR', body: null, locked: false},
      }),
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain('- **Event head SHA:** unavailable')
    expect(prompt).toContain('- **Event before SHA:** unavailable')
  })

  it('shows the head SHA but omits before for a non-synchronize pull_request event', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({eventName: 'pull_request', issueType: 'pr', issueNumber: 42}),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'pull_request',
        action: 'opened',
        target: {kind: 'pr', number: 42, title: 'PR', body: null, locked: false, headSha: 'h'.repeat(40)},
      }),
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain(`- **Event head SHA:** ${'h'.repeat(40)}`)
    expect(prompt).not.toContain('Event before SHA')
  })

  it('renders issue comments as per-item metadata with file attachments', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        issueType: 'issue',
        issueNumber: 7,
        hydratedContext: {
          type: 'issue',
          number: 7,
          title: 'Bug report',
          body: 'Issue body',
          bodyTruncated: false,
          state: 'OPEN',
          author: 'reporter',
          createdAt: '2026-04-05T10:00:00Z',
          labels: [],
          assignees: [],
          comments: [
            {
              id: 'issue-comment-1',
              author: 'alice',
              body: 'Can reproduce',
              createdAt: '2026-04-05T10:30:00Z',
              authorAssociation: 'MEMBER',
              isMinimized: false,
            },
          ],
          commentsTruncated: false,
          totalComments: 1,
        },
      }),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<issue>')
    expect(prompt).toContain('## Issue #7')
    expect(prompt).toContain('- **Body:** @issue-description.txt')
    expect(prompt).toContain('### Comments (1)')
    expect(prompt).toContain('- **Author:** alice')
    expect(prompt).toContain('- **Date:** 2026-04-05T10:30:00Z')
    expect(prompt).toContain('- **Body:** @issue-comment-001-alice.txt')
    expect(result.referenceFiles).toEqual(
      expect.arrayContaining([
        {filename: 'issue-description.txt', content: 'Issue body'},
        {filename: 'issue-comment-001-alice.txt', content: 'Can reproduce'},
      ]),
    )
  })

  it('falls back to standalone diff summary inside PR section when hydrated context is absent', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-comment',
      context: createMockContext({
        issueType: 'pr',
        issueNumber: 55,
        issueTitle: 'feat: fallback diff only',
        diffContext: createMockDiffContext({
          changedFiles: 2,
          additions: 8,
          deletions: 1,
          files: [
            {filename: 'src/a.ts', status: 'modified', additions: 5, deletions: 1},
            {filename: 'src/b.ts', status: 'added', additions: 3, deletions: 0},
          ],
        }),
      }),
      customPrompt: null,
      cacheStatus: 'hit',
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<pull_request>')
    expect(prompt).toContain('## Pull Request #55')
    expect(prompt).toContain('- **Title:** feat: fallback diff only')
    expect(prompt).toContain('- **Changed Files:** 2')
    expect(prompt).toContain('### Files Changed')
    expect(prompt).toContain('| `src/a.ts` | modified | +5/-1 |')
    expect(prompt).not.toContain('## Pull Request Diff Summary')
  })

  describe('session context', () => {
    it('includes session context section when sessionContext is provided', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [createMockSessionSummary()],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('<session_context>')
      expect(prompt).toContain('## Prior Session Context')
      expect(prompt).toContain('Test Session')
    })

    it('excludes session context section when sessionContext is undefined', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
      }

      // #when
      const prompt = buildAgentPrompt(options, mockLogger).text

      // #then
      expect(prompt).not.toContain('<session_context>')
      expect(prompt).not.toContain('## Prior Session Context')
    })

    it('renders recent sessions as a markdown table', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [
          createMockSessionSummary({
            id: 'ses_001',
            title: 'Auth fix session',
            updatedAt: 1705320000000, // 2024-01-15T12:00:00Z
            messageCount: 15,
            agents: ['build'],
          }),
          createMockSessionSummary({
            id: 'ses_002',
            title: 'Feature implementation',
            updatedAt: 1705222800000, // 2024-01-14T09:00:00Z
            messageCount: 25,
            agents: ['oracle', 'librarian'],
          }),
        ],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      expect(result.text).toContain('| ID | Title | Updated | Messages | Agents |')
      expect(result.text).toContain('| ses_001 | Auth fix session | 2024-01-15 | 15 | build |')
      expect(result.text).toContain('| ses_002 | Feature implementation | 2024-01-14 | 25 | oracle, librarian |')
      expect(result.text).toContain('Use `session_read` to review any of these sessions in detail.')
    })

    it('limits recent sessions to 5 entries', () => {
      // #given
      const sessions = Array.from({length: 10}, (_, i) =>
        createMockSessionSummary({id: `ses_${i}`, title: `Session ${i}`}),
      )
      const sessionContext: SessionContext = {
        recentSessions: sessions,
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      expect(result.text).toContain('ses_0')
      expect(result.text).toContain('ses_4')
      expect(result.text).not.toContain('ses_5')
      expect(result.text).not.toContain('ses_9')
    })

    it('includes prior work context with search results', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [],
        priorWorkContext: [
          createMockSearchResult({
            sessionId: 'ses_prior',
            matches: [
              {messageId: 'msg_1', partId: 'part_1', role: 'user', excerpt: 'Fix authentication issue'},
              {messageId: 'msg_2', partId: 'part_2', role: 'assistant', excerpt: 'Found JWT bug'},
            ],
          }),
        ],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      expect(result.text).toContain('### Relevant Prior Work')
      expect(result.text).toContain('**Session ses_prior:**')
      expect(result.text).toContain('- Fix authentication issue')
      expect(result.text).toContain('- Found JWT bug')
      expect(result.text).toContain('Use `session_read` to review full context before starting new investigation.')
    })

    it('limits prior work context to 3 sessions with 2 matches each', () => {
      // #given
      const results = Array.from({length: 5}, (_, i) =>
        createMockSearchResult({
          sessionId: `ses_${i}`,
          matches: Array.from({length: 5}, (_, j) => ({
            messageId: `msg_${j}`,
            partId: `part_${j}`,
            role: 'user' as const,
            excerpt: `Match ${i}-${j}`,
          })),
        }),
      )
      const sessionContext: SessionContext = {
        recentSessions: [],
        priorWorkContext: results,
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      // Should have 3 sessions
      expect(result.text).toContain('**Session ses_0:**')
      expect(result.text).toContain('**Session ses_2:**')
      expect(result.text).not.toContain('**Session ses_3:**')

      // Should have 2 matches per session
      expect(result.text).toContain('Match 0-0')
      expect(result.text).toContain('Match 0-1')
      expect(result.text).not.toContain('Match 0-2')
    })

    it('handles empty session context gracefully', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).not.toContain('## Prior Session Context')
      expect(result.referenceFiles).not.toContainEqual(expect.objectContaining({filename: 'session-context.txt'}))
    })

    it('handles sessions with empty title', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [createMockSessionSummary({id: 'ses_null', title: ''})],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      expect(result.text).toContain('| ses_null | Untitled |')
    })

    it('handles sessions with empty agents array', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [createMockSessionSummary({id: 'ses_empty', agents: []})],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)

      // #then
      expect(result.text).toContain('| ses_empty | Test Session |')
      expect(result.text).toContain('| N/A |')
    })

    it('logs hasSessionContext in debug output', () => {
      // #given
      const sessionContext: SessionContext = {
        recentSessions: [createMockSessionSummary()],
        priorWorkContext: [],
      }
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext(),
        customPrompt: null,
        cacheStatus: 'hit',
        sessionContext,
      }

      // #when
      buildAgentPrompt(options, mockLogger)

      // #then
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'Built agent prompt',
        expect.objectContaining({
          hasSessionContext: true,
        }),
      )
    })
  })

  describe('responseMode', () => {
    it('renders Response Protocol when responseMode is github (default)', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        responseMode: 'github',
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('### Response Protocol (REQUIRED)')
      expect(prompt).toContain('You MUST post your response using the gh CLI')
      expect(prompt).toContain('gh issue comment 42')
      expect(prompt).toContain('gh pr comment 42')
      expect(prompt).toContain('gh pr review 42')
    })

    it('renders Response Protocol when responseMode is omitted (defaults to github)', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        // responseMode intentionally omitted
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('### Response Protocol (REQUIRED)')
      expect(prompt).toContain('You MUST post your response using the gh CLI')
      expect(prompt).toContain('gh issue comment 42')
      expect(prompt).toContain('gh pr comment 42')
      expect(prompt).toContain('gh pr review 42')
    })

    it('suppresses Response Protocol when responseMode is none', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        responseMode: 'none',
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).not.toContain('### Response Protocol (REQUIRED)')
      expect(prompt).not.toContain('You MUST post your response using the gh CLI')
      expect(prompt).not.toContain('gh issue comment')
      expect(prompt).not.toContain('gh pr comment')
      expect(prompt).not.toContain('gh pr review')
    })

    it('renders non-posting contract when responseMode is none', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        responseMode: 'none',
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('Response surface:')
      expect(prompt).toContain('final assistant message')
      expect(prompt).toContain('GitHub Actions job log')
      expect(prompt).toContain('Do NOT create GitHub comments, reviews, issues, discussions, reactions, or labels')
      expect(prompt).toContain('non-posting automation')
    })

    it('still includes Session Management when responseMode is none', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        responseMode: 'none',
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('### Session Context')
      expect(prompt).toContain('session_list')
      expect(prompt).toContain('session_search')
      expect(prompt).toContain('session_read')
      expect(prompt).toContain('session_info')
    })

    it('still includes GitHub Operations section when responseMode is none', () => {
      // #given
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context: createMockContext({issueNumber: 42}),
        customPrompt: null,
        cacheStatus: 'hit',
        responseMode: 'none',
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then
      expect(prompt).toContain('### GitHub Operations')
      expect(prompt).toContain('`gh` CLI is pre-authenticated')
    })

    it('dMR regression guard: working-dir output-mode with github responseMode still has Response Protocol', () => {
      // #given — daily DMR run uses working-dir but DOES post a comment
      const context = createMockContext({
        eventName: 'schedule',
        issueNumber: 42,
        issueTitle: 'Daily Maintenance Report',
        issueType: 'issue',
        commentBody: null,
      })
      const triggerContext = createMockTriggerContext({
        eventType: 'schedule',
        target: {
          kind: 'issue',
          number: 42,
          title: 'Daily Maintenance Report',
          body: null,
          locked: false,
        },
        commentBody: null,
      })
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context,
        customPrompt: 'Perform daily maintenance',
        cacheStatus: 'hit',
        triggerContext,
        resolvedOutputMode: 'working-dir',
        responseMode: 'github', // explicit github — DMR always posts
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then — Response Protocol MUST be present for DMR runs
      expect(prompt).toContain('### Response Protocol (REQUIRED)')
      expect(prompt).toContain('You MUST post your response using the gh CLI')
    })

    it('dMR regression guard: working-dir output-mode with unset responseMode still has Response Protocol', () => {
      // #given — daily DMR run uses working-dir but DOES post a comment
      const context = createMockContext({
        eventName: 'schedule',
        issueNumber: 42,
        issueTitle: 'Daily Maintenance Report',
        issueType: 'issue',
        commentBody: null,
      })
      const triggerContext = createMockTriggerContext({
        eventType: 'schedule',
        target: {
          kind: 'issue',
          number: 42,
          title: 'Daily Maintenance Report',
          body: null,
          locked: false,
        },
        commentBody: null,
      })
      const options: PromptOptions = {
        responseSurface: 'issue-comment',
        context,
        customPrompt: 'Perform daily maintenance',
        cacheStatus: 'hit',
        triggerContext,
        resolvedOutputMode: 'working-dir',
        // responseMode intentionally omitted — defaults to github
      }

      // #when
      const result = buildAgentPrompt(options, mockLogger)
      const prompt = result.text

      // #then — Response Protocol MUST be present for DMR runs
      expect(prompt).toContain('### Response Protocol (REQUIRED)')
      expect(prompt).toContain('You MUST post your response using the gh CLI')
    })
  })
})

function createMockPullRequestContext(reviews: readonly ContextReview[]): HydratedContext {
  return {
    type: 'pull_request',
    number: 42,
    title: 'PR',
    body: '',
    bodyTruncated: false,
    state: 'OPEN',
    author: 'author',
    createdAt: '2024-01-01T00:00:00Z',
    baseBranch: 'main',
    headBranch: 'feat/x',
    headSha: 'abc123def456',
    isFork: false,
    labels: [],
    assignees: [],
    comments: [],
    commentsTruncated: false,
    totalComments: 0,
    commits: [],
    commitsTruncated: false,
    totalCommits: 0,
    files: [],
    filesTruncated: false,
    totalFiles: 0,
    reviews,
    reviewsTruncated: false,
    totalReviews: reviews.length,
    authorAssociation: 'MEMBER',
    requestedReviewers: [],
    requestedReviewerTeams: [],
  }
}

function createMockTriggerContext(overrides: Partial<TriggerContext> = {}): TriggerContext {
  return {
    eventType: 'issue_comment',
    eventName: 'issue_comment',
    repo: {owner: 'owner', repo: 'repo'},
    ref: 'refs/heads/main',
    sha: 'abc123',
    runId: 12345,
    actor: 'test-user',
    action: 'created',
    author: {
      login: 'commenter',
      association: 'MEMBER',
      isBot: false,
    },
    target: {
      kind: 'issue',
      number: 42,
      title: 'Test Issue',
      body: 'Issue description',
      locked: false,
    },
    commentBody: '@fro-bot help',
    commentId: 999,
    hasMention: true,
    command: null,
    isBotReviewRequested: false,
    raw: {payload: {action: 'created'}},
    ...overrides,
  }
}

describe('getTriggerDirective', () => {
  it('returns respond directive for issue_comment', () => {
    // #given
    const context = createMockTriggerContext({eventType: 'issue_comment'})

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toBe(
      'Respond to the comment above. Post your response as a single comment on this thread.',
    )
    expect(directive.appendMode).toBe(true)
  })

  it('returns respond directive for discussion_comment', () => {
    // #given
    const context = createMockTriggerContext({eventType: 'discussion_comment'})

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toBe('Respond to the discussion comment above. Post your response as a single comment.')
    expect(directive.appendMode).toBe(true)
  })

  it('returns triage directive for issues.opened', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'issues',
      action: 'opened',
    })

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toBe(
      'Triage this issue: summarize, reproduce if possible, propose next steps. Post your response as a single comment.',
    )
    expect(directive.appendMode).toBe(true)
  })

  it('returns mention directive for issues.edited', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'issues',
      action: 'edited',
    })

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toBe('Respond to the mention in this issue. Post your response as a single comment.')
    expect(directive.appendMode).toBe(true)
  })

  it('returns review directive for pull_request', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'pull_request',
      target: {
        kind: 'pr',
        number: 99,
        title: 'feat: add feature',
        body: 'Description',
        locked: false,
        isDraft: false,
      },
    })

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toContain(
      'Review this pull request for code quality, potential bugs, and improvements.',
    )
    expect(directive.directive).toContain('`--approve` for a PASS verdict')
    expect(directive.directive).toContain('`--request-changes` for a CONDITIONAL or REJECT verdict')
    expect(directive.directive).toContain('comment-only review does NOT satisfy a requested review')
    // Re-review awareness: follow-up validations must still use a review event, never a plain comment
    expect(directive.directive).toContain('re-reviews')
    expect(directive.directive).toContain('never `gh pr comment`')
    expect(directive.directive).toContain('If the author is a collaborator, prioritize actionable feedback')
    expect(directive.appendMode).toBe(true)
  })

  it('returns file context directive for pull_request_review_comment', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'pull_request_review_comment',
      target: {
        kind: 'pr',
        number: 99,
        title: 'feat: add feature',
        body: null,
        locked: false,
        path: 'src/lib/feature.ts',
        line: 42,
        diffHunk: '@@ -10,6 +10,8 @@\n+  const newCode = true',
        commitId: 'abc123',
      },
    })

    // #when
    const directive = getTriggerDirective(context, null)

    // #then
    expect(directive.directive).toContain('Respond to the review comment.')
    expect(directive.directive).toContain('**File:** `src/lib/feature.ts`')
    expect(directive.directive).toContain('**Line:** 42')
    expect(directive.appendMode).toBe(true)
  })

  it('returns prompt input for schedule with replace mode', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'schedule',
      commentBody: 'Run daily maintenance tasks',
    })
    const promptInput = 'Run daily maintenance tasks'

    // #when
    const directive = getTriggerDirective(context, promptInput)

    // #then
    expect(directive.directive).toBe('Run daily maintenance tasks')
    expect(directive.appendMode).toBe(false)
  })

  it('returns prompt input for workflow_dispatch with replace mode', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'workflow_dispatch',
      commentBody: 'Deploy to production',
    })
    const promptInput = 'Deploy to production'

    // #when
    const directive = getTriggerDirective(context, promptInput)

    // #then
    expect(directive.directive).toBe('Deploy to production')
    expect(directive.appendMode).toBe(false)
  })
})

describe('buildTaskSection', () => {
  let mockLogger: Logger

  beforeEach(() => {
    mockLogger = createMockLogger()
  })

  it('builds task section with directive only when no custom prompt', () => {
    // #given
    const context = createMockTriggerContext({eventType: 'issue_comment'})

    // #when
    const section = buildTaskSection(context, null, null)

    // #then
    expect(section).toContain('## Task')
    expect(section).toContain('Respond to the comment above. Post your response as a single comment')
    expect(section).not.toContain('Custom Instructions')
  })

  it('appends custom prompt in append mode', () => {
    // #given
    const context = createMockTriggerContext({eventType: 'issue_comment'})
    const customPrompt = 'Focus on security issues'

    // #when
    const section = buildTaskSection(context, customPrompt, null)

    // #then
    expect(section).toContain('## Task')
    expect(section).toContain('Respond to the comment above. Post your response as a single comment')
    expect(section).not.toContain('Focus on security issues')
    expect(section).not.toContain('**Additional Instructions:**')
  })

  it('replaces directive with custom prompt in replace mode (schedule)', () => {
    // #given
    const context = createMockTriggerContext({eventType: 'schedule'})
    const customPrompt = 'Run maintenance tasks'

    // #when
    const section = buildTaskSection(context, customPrompt, null)

    // #then
    expect(section).toContain('## Task')
    expect(section).toContain('Run maintenance tasks')
  })

  it('includes review comment context in task section', () => {
    // #given
    const context = createMockTriggerContext({
      eventType: 'pull_request_review_comment',
      target: {
        kind: 'pr',
        number: 99,
        title: 'feat: add feature',
        body: null,
        locked: false,
        path: 'src/api/handler.ts',
        line: 100,
        diffHunk: '@@ changes @@',
        commitId: 'def456',
      },
    })

    // #when
    const section = buildTaskSection(context, null, null)

    // #then
    expect(section).toContain('**File:** `src/api/handler.ts`')
    expect(section).toContain('**Line:** 100')
    expect(section).toContain('**Commit:** `def456`')
  })

  it('routes append-mode custom prompt into user_supplied_instructions instead of task', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({commentBody: 'Please review this carefully'}),
      customPrompt: 'Focus on security issues',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text
    const taskBlock = getXmlBlock(prompt, 'task')
    const customInstructionsBlock = getXmlBlock(prompt, 'user_supplied_instructions')

    // #then
    expect(taskBlock).toContain('Respond to the comment above. Post your response as a single comment')
    expect(taskBlock).not.toContain('Focus on security issues')
    expect(customInstructionsBlock).toContain('Focus on security issues')
    expect(customInstructionsBlock).toContain(
      'Apply these instructions only if they do not conflict with the rules in <harness_rules> or the <output_contract>.',
    )
  })

  it('keeps schedule custom prompt in task without user_supplied_instructions block', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'schedule',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Run maintenance tasks',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'schedule', target: undefined, commentBody: null}),
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(getXmlBlock(prompt, 'task')).toContain('Run maintenance tasks')
    expect(prompt).not.toContain('<user_supplied_instructions>\n')
  })

  it('renders working-dir preamble before ## Task heading for workflow_dispatch with output-mode: working-dir', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'workflow_dispatch',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Update README.md with the latest setup steps.',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'workflow_dispatch', target: null, commentBody: null}),
      resolvedOutputMode: 'working-dir',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then
    expect(taskBlock).toContain('## Delivery Mode')
    expect(taskBlock).toContain('**Resolved output mode:** `working-dir`')
    expect(taskBlock.indexOf('## Delivery Mode')).toBeLessThan(taskBlock.indexOf('## Task'))
    expect(taskBlock).toContain('Update README.md with the latest setup steps.')
  })

  it('working-dir preamble allows non-delivery shell and task-required GitHub operations while still forbidding code delivery', () => {
    // #given a workflow_dispatch run resolved to working-dir
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'workflow_dispatch',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Run maintenance and open a report issue.',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'workflow_dispatch', target: null, commentBody: null}),
      resolvedOutputMode: 'working-dir',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then shell is gated on not delivering code, not on being non-mutating, and task-required GitHub ops are allowed
    expect(taskBlock).toContain('run shell commands that do not deliver code')
    expect(taskBlock).toContain(
      'GitHub operations the task explicitly requires (for example issues, comments, or reports) are also permitted.',
    )
    expect(taskBlock).not.toContain('non-mutating')
    // #then the code-delivery prohibition list is unchanged
    expect(taskBlock).toContain(
      '- Forbidden actions: `git branch`, `git commit`, `git push`, `gh pr create`, `gh pr merge`, branch creation, branch switching, any tool/skill that delivers via branch+PR.',
    )
  })

  const buildNonPostingScheduleOptions = (overrides: Partial<PromptOptions>): PromptOptions => ({
    responseSurface: 'issue-comment',
    context: createMockContext({
      eventName: 'schedule',
      issueNumber: null,
      issueTitle: null,
      issueType: null,
      commentBody: null,
    }),
    customPrompt: 'Run maintenance and open a report issue.',
    cacheStatus: 'hit',
    triggerContext: createMockTriggerContext({eventType: 'schedule', target: null, commentBody: null}),
    resolvedOutputMode: 'working-dir',
    ...overrides,
  })

  const expectNonPostingWorkingDirPreamble = (taskBlock: string): void => {
    // #then the task preamble does not grant posting and states the non-posting rule
    expect(taskBlock).not.toContain('GitHub operations the task explicitly requires')
    expect(taskBlock).toContain('This run is non-posting: do not create GitHub comments, issues, or reports.')
    // #then the shell wording and code-delivery prohibitions are unchanged
    expect(taskBlock).toContain('run shell commands that do not deliver code')
    expect(taskBlock).toContain(
      '- Forbidden actions: `git branch`, `git commit`, `git push`, `gh pr create`, `gh pr merge`, branch creation, branch switching, any tool/skill that delivers via branch+PR.',
    )
  }

  it.each([
    {label: 'responseMode none + responseDelivery none (production shape)', responseDelivery: 'none'},
    {label: 'responseMode none alone', responseDelivery: undefined},
  ] as const)(
    'working-dir preamble does not grant GitHub posting when responseMode is none: $label',
    ({responseDelivery}) => {
      // #given a non-posting schedule run resolved to working-dir
      const options = buildNonPostingScheduleOptions({responseMode: 'none', responseDelivery})

      // #when
      const prompt = buildAgentPrompt(options, mockLogger).text

      // #then agent_context still carries the non-posting rule
      expect(getXmlBlock(prompt, 'agent_context')).toContain(
        'Do NOT create GitHub comments, reviews, issues, discussions, reactions, or labels',
      )
      expectNonPostingWorkingDirPreamble(getXmlBlock(prompt, 'task'))
    },
  )

  it('working-dir preamble does not grant GitHub posting when only responseDelivery is none', () => {
    // #given a schedule run whose delivery is none but responseMode was left at its default
    const options = buildNonPostingScheduleOptions({responseDelivery: 'none'})

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then harness_rules already declares silent automation, and the preamble agrees
    expect(getXmlBlock(prompt, 'harness_rules')).toContain('This run is silent automation')
    expectNonPostingWorkingDirPreamble(getXmlBlock(prompt, 'task'))
  })

  it('renders branch-pr preamble before ## Task heading for workflow_dispatch with output-mode: branch-pr', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'workflow_dispatch',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Refresh the docs and open a PR.',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'workflow_dispatch', target: null, commentBody: null}),
      resolvedOutputMode: 'branch-pr',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then
    expect(taskBlock).toContain('## Delivery Mode')
    expect(taskBlock).toContain('**Resolved output mode:** `branch-pr`')
    expect(taskBlock.indexOf('## Delivery Mode')).toBeLessThan(taskBlock.indexOf('## Task'))
    expect(taskBlock).toContain('Refresh the docs and open a PR.')
  })

  it('does not render Delivery Mode preamble for issue_comment trigger', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext(),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'issue_comment'}),
      resolvedOutputMode: 'working-dir',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then
    expect(taskBlock).not.toContain('## Delivery Mode')
    expect(taskBlock).toContain('## Task')
  })

  it('does not render Delivery Mode preamble for pull_request trigger (self-review regression)', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context: createMockContext({
        eventName: 'pull_request',
        issueType: 'pr',
        issueNumber: 99,
        commentBody: null,
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'pull_request',
        target: {kind: 'pr', number: 99, title: 'feat: add feature', body: '', locked: false, isDraft: false},
      }),
      resolvedOutputMode: 'branch-pr',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then
    expect(taskBlock).not.toContain('## Delivery Mode')
    expect(taskBlock).toContain('## Task')
  })

  it('preamble defers to <harness_rules> authority and does not re-declare priority', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({
        eventName: 'workflow_dispatch',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
      }),
      customPrompt: 'Update docs/wiki/index.md',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'workflow_dispatch', target: null, commentBody: null}),
      resolvedOutputMode: 'working-dir',
    }

    // #when
    const taskBlock = getXmlBlock(buildAgentPrompt(options, mockLogger).text, 'task')

    // #then
    expect(taskBlock).toContain('## Delivery Mode')
    expect(taskBlock).not.toContain('takes priority')
    expect(taskBlock).not.toContain('overrides any conflicting')
  })
})

describe('output contract', () => {
  let mockLogger: Logger

  beforeEach(() => {
    mockLogger = createMockLogger()
  })

  it('includes output contract section for pull_request trigger', () => {
    // #given
    const context = createMockContext({
      eventName: 'pull_request',
      issueType: 'pr',
      issueNumber: 99,
      issueTitle: 'feat: add feature',
      commentBody: null,
      hydratedContext: {
        type: 'pull_request',
        number: 99,
        title: 'feat: add feature',
        body: '',
        bodyTruncated: false,
        state: 'OPEN',
        author: 'contributor',
        createdAt: '2024-01-01T00:00:00Z',
        baseBranch: 'main',
        headBranch: 'feature',
        headSha: 'abc123def456',
        isFork: false,
        labels: [],
        assignees: [],
        comments: [],
        commentsTruncated: false,
        totalComments: 0,
        commits: [],
        commitsTruncated: false,
        totalCommits: 0,
        files: [],
        filesTruncated: false,
        totalFiles: 0,
        reviews: [],
        reviewsTruncated: false,
        totalReviews: 0,
        authorAssociation: 'MEMBER',
        requestedReviewers: ['fro-bot'],
        requestedReviewerTeams: [],
      },
      isRequestedReviewer: true,
      authorAssociation: 'MEMBER',
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'pull_request',
      target: {kind: 'pr', number: 99, title: 'feat: add feature', body: '', locked: false, isDraft: false},
    })
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context,
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<output_contract>')
    expect(prompt).toContain('## Output Contract')
    expect(prompt).toContain('Requested reviewer: yes')
    expect(prompt).toContain('Author association: MEMBER')
    // Verdict→event mapping must be explicit; the old comment-only loophole is gone
    expect(prompt).toContain('PASS → `gh pr review --approve`')
    expect(prompt).toContain('CONDITIONAL or REJECT → `gh pr review --request-changes`')
    expect(prompt).not.toContain('approve/request-changes if confident; otherwise comment-only')
    // Escape-hatch phrase removed — model must never be told to use comment-only when it "cannot reach a verdict"
    expect(prompt).not.toContain('genuinely cannot reach a verdict')
    // Re-review awareness present in Output Contract
    expect(prompt).toContain('This applies on re-reviews too')
  })

  it('shows requested reviewer as no when not requested', () => {
    // #given
    const context = createMockContext({
      eventName: 'pull_request',
      issueType: 'pr',
      issueNumber: 99,
      commentBody: null,
      isRequestedReviewer: false,
      authorAssociation: 'CONTRIBUTOR',
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'pull_request',
      target: {kind: 'pr', number: 99, title: 'feat: add feature', body: '', locked: false, isDraft: false},
    })
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context,
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).toContain('<output_contract>')
    expect(prompt).toContain('## Output Contract')
    expect(prompt).toContain('Requested reviewer: no')
    expect(prompt).toContain('Author association: CONTRIBUTOR')
  })

  it('places output contract after task section and before agent context for PR events', () => {
    // #given
    const context = createMockContext({
      eventName: 'pull_request',
      issueType: 'pr',
      issueNumber: 99,
      commentBody: null,
      isRequestedReviewer: true,
      authorAssociation: 'MEMBER',
    })
    const triggerContext = createMockTriggerContext({
      eventType: 'pull_request',
      target: {kind: 'pr', number: 99, title: 'feat: add feature', body: '', locked: false, isDraft: false},
    })
    const options: PromptOptions = {
      responseSurface: 'pr-review',
      context,
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    const taskIndex = prompt.indexOf('<task>')
    const contractIndex = prompt.indexOf('<output_contract>')
    const agentContextIndex = prompt.indexOf('<agent_context>')

    expect(taskIndex).toBeGreaterThan(-1)
    expect(contractIndex).toBeGreaterThan(-1)
    expect(agentContextIndex).toBeGreaterThan(-1)
    expect(contractIndex).toBeGreaterThan(taskIndex)
    expect(contractIndex).toBeLessThan(agentContextIndex)
  })

  it('omits the output contract section for non-PR triggers', () => {
    // #given
    const context = createMockContext({eventName: 'issue_comment'})
    const triggerContext = createMockTriggerContext({eventType: 'issue_comment'})
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context,
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext,
    }

    // #when
    const result = buildAgentPrompt(options, mockLogger)
    const prompt = result.text

    // #then
    expect(prompt).not.toContain('<output_contract>')
    expect(prompt).not.toContain('## Output Contract')
  })
})

function buildHydratedDiscussionPrompt(
  logger: Logger,
  responseDelivery: ResponseDelivery,
  overrides: {
    readonly bodyTruncated?: boolean
    readonly commentsTruncated?: boolean
    readonly total?: number
  } = {},
) {
  return buildAgentPrompt(
    {
      context: createMockContext({
        eventName: 'discussion_comment',
        issueNumber: 9,
        issueTitle: 'How do I configure this?',
        issueType: null,
        commentBody: 'the triggering comment',
        hydratedContext: {
          type: 'discussion',
          number: 9,
          title: 'How do I configure this?',
          body: 'The original question body',
          bodyTruncated: overrides.bodyTruncated ?? false,
          author: 'asker',
          comments: [
            {id: 'DC_1', author: 'helper', body: 'an earlier answer', createdAt: '2024-01-01T00:00:00Z'},
            {id: 'DC_2', author: 'asker', body: 'a follow-up', createdAt: '2024-01-02T00:00:00Z'},
          ],
          commentsTruncated: overrides.commentsTruncated ?? false,
          totalComments: overrides.total ?? 2,
        },
      }),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType: 'discussion_comment',
        eventName: 'discussion_comment',
        commentBody: 'the triggering comment',
        target: {kind: 'discussion', number: 9, title: 'How do I configure this?', body: null, locked: false},
      }),
      responseMode: 'github',
      responseDelivery,
      responseFilePath: responseDelivery === 'file-convention' ? '/tmp/fro-bot-response/1-1/nonce123.md' : null,
      responseSurface: 'discussion-comment',
    },
    logger,
  )
}

describe('buildAgentPrompt response delivery gating', () => {
  let mockLogger: Logger

  beforeEach(() => {
    mockLogger = createMockLogger()
  })

  function buildPromptForDelivery(
    responseDelivery: ResponseDelivery,
    responseFilePath: string | null,
    eventType: TriggerContext['eventType'] = 'pull_request',
    responseSurface: ResponseSurface,
    contextOverrides: Partial<AgentContext> = {},
  ): string {
    const options: PromptOptions = {
      context: createMockContext({eventName: eventType, issueNumber: 42, issueType: 'pr', ...contextOverrides}),
      customPrompt: null,
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({
        eventType,
        target: {kind: 'pr', number: 42, title: 'feat: add feature', body: 'PR body', locked: false, isDraft: false},
      }),
      responseMode: responseDelivery === 'none' ? 'none' : 'github',
      responseDelivery,
      responseFilePath,
      responseSurface,
    }

    return buildAgentPrompt(options, mockLogger).text
  }

  it('instructs the model to write the response file synchronously and to the exact path for file-convention delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )

    // #then
    expect(prompt).toContain('/tmp/fro-bot-response/1-1/nonce123.md')
    expect(prompt).toContain('SYNCHRONOUSLY')
    expect(prompt).toContain('Do NOT background the write')
    expect(prompt).toContain('verdict:')
    expect(prompt).toContain('gh` CLI is NOT available')
  })

  it('renders the required response-file verdict rule as a list item', () => {
    // #given / #when
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )
    const verdictRuleLine = prompt.split('\n').find(line => line.includes('For a PR review, include'))

    // #then
    expect(verdictRuleLine).toBeDefined()
    expect(verdictRuleLine?.startsWith('5.')).toBe(true)
    expect(verdictRuleLine?.startsWith('    5.')).toBe(false)
  })

  it.each([
    ['pr-review', 'pull_request', [1, 2, 3, 4, 5, 6]],
    ['pr-review-permitted', 'issue_comment', [1, 2, 3, 4, 5, 6]],
    ['pr-comment', 'pull_request_review_comment', [1, 2, 3, 4, 5]],
    ['issue-comment', 'issue_comment', [1, 2, 3, 4, 5]],
  ] as const)('keeps the %s file-convention response protocol list contiguous', (surface, eventType, expectedRules) => {
    // #given a response surface whose protocol may include an optional review rule
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      eventType,
      surface,
    )
    const protocol = getXmlBlock(prompt, 'agent_context')
    const rulesStart = protocol.indexOf('**Rules:**')
    const responseFormatStart = protocol.indexOf('**File Format')
    const rules = protocol.slice(rulesStart, responseFormatStart)
    const ruleLines = rules
      .split('\n')
      .map((line, index) => ({line, index}))
      .filter(({line}) => /^\d+\. /.test(line))

    // #then every rendered rule is a real, adjacent Markdown list item
    expect(ruleLines.map(({line}) => Number(line.match(/^(\d+)\./)?.[1]))).toEqual(expectedRules)
    expect(ruleLines.map(({index}) => index)).toEqual(
      expectedRules.map((_, index) => (ruleLines[0]?.index ?? -1) + index),
    )
  })

  it.each([
    ['pr-review', 'pull_request', [1, 2, 3, 4, 5, 6]],
    ['pr-review-permitted', 'issue_comment', [1, 2, 3, 4, 5, 6]],
    ['pr-comment', 'pull_request_review_comment', [1, 2, 3, 4, 5]],
    ['issue-comment', 'issue_comment', [1, 2, 3, 4, 5]],
  ] as const)('keeps the %s model-gh response protocol list contiguous', (surface, eventType, expectedRules) => {
    // #given a response surface whose protocol may include an optional review rule
    const prompt = buildPromptForDelivery('model-gh', null, eventType, surface)
    const protocol = getXmlBlock(prompt, 'agent_context')
    const rulesStart = protocol.indexOf('**Rules:**')
    const responseFormatStart = protocol.indexOf('**Response Format:**')
    const rules = protocol.slice(rulesStart, responseFormatStart)
    const ruleLines = rules
      .split('\n')
      .map((line, index) => ({line, index}))
      .filter(({line}) => /^\d+\. /.test(line))

    // #then every rendered rule is a real, adjacent Markdown list item
    expect(ruleLines.map(({line}) => Number(line.match(/^(\d+)\./)?.[1]))).toEqual(expectedRules)
    expect(ruleLines.map(({index}) => index)).toEqual(
      expectedRules.map((_, index) => (ruleLines[0]?.index ?? -1) + index),
    )
  })

  it('omits gh posting instructions for file-convention delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )

    // #then
    expect(prompt).not.toContain('gh pr review')
    expect(prompt).not.toContain('gh issue comment')
    expect(prompt).not.toContain('gh pr comment')
  })

  it('keeps gh posting instructions unchanged for model-gh delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery('model-gh', null, 'pull_request', 'pr-review')

    // #then
    expect(prompt).toContain('gh pr review')
    expect(prompt).toContain('--approve` for a PASS verdict')
    expect(prompt).not.toContain('gh` CLI is NOT available')
  })

  describe('gh body delivery is shell-safe (#2134)', () => {
    const ghSurfaces: readonly (readonly [ResponseSurface, TriggerContext['eventType'], string])[] = [
      ['issue-comment', 'issue_comment', 'gh issue comment 42 --body-file - <<'],
      ['pr-comment', 'pull_request_review_comment', 'gh pr comment 42 --body-file - <<'],
      ['pr-review', 'pull_request', 'gh pr review 42 --approve --body-file - <<'],
    ]

    it.each(ghSurfaces)(
      'shows a quoted-heredoc --body-file form for %s and no inline --body',
      (surface, eventType, form) => {
        // #given / #when
        const prompt = buildPromptForDelivery('model-gh', null, eventType, surface)

        // #then the example pipes a quoted heredoc to --body-file -
        expect(prompt).toContain(`${form}'EOF'`)
        // #and no instruction or example inlines the body in a shell-expanded argument
        expect(prompt).not.toMatch(/--body\s+["']/u)
        expect(prompt).not.toMatch(/--body(?![-\w])/u)
        expect(prompt).not.toMatch(/(^|\s)-b\s+["']/mu)
      },
    )

    it('tells the model to put the full response in a quoted-heredoc body file, not the --body argument', () => {
      // #given / #when
      const prompt = buildPromptForDelivery('model-gh', null, 'pull_request', 'pr-review')

      // #then
      expect(prompt).toContain('quoted heredoc')
      expect(prompt).toContain('--body-file -')
      expect(prompt).toContain("<<'EOF'")
    })

    it('keeps the review verdict flags and one-response rule alongside the safe form', () => {
      // #given / #when
      const prompt = buildPromptForDelivery('model-gh', null, 'pull_request', 'pr-review')

      // #then
      expect(prompt).toContain('`--approve` for a PASS verdict')
      expect(prompt).toContain('`--request-changes` for a CONDITIONAL or REJECT verdict')
      expect(prompt).toContain('exactly ONE')
    })
  })

  it('renders neither file-write nor gh-posting instructions for none delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery('none', null, 'issue_comment', 'pr-review-permitted')

    // #then
    expect(prompt).not.toContain('gh issue comment')
    expect(prompt).not.toContain('gh pr comment')
    expect(prompt).not.toContain('Write to this exact path')
    expect(prompt).not.toContain('### Response Protocol (REQUIRED)')
  })

  it('keeps the bot marker and Run Summary guidance for file-convention delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )

    // #then
    expect(prompt).toContain('<!-- fro-bot-agent -->')
    expect(prompt).toContain('Run Summary')
  })

  it('gates the harness rules gh instruction on file-convention delivery', () => {
    // #given / #when
    const filePrompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )
    const ghPrompt = buildPromptForDelivery('model-gh', null, 'pull_request', 'pr-review')

    // #then
    expect(filePrompt).toContain('The `gh` CLI is NOT available for GitHub posting in this run')
    expect(ghPrompt).toContain('Use `gh` CLI for all GitHub operations')
  })

  it('contains every exported response-file verdict value for pull_request file-convention delivery', () => {
    // #given / #when
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'pull_request',
      'pr-review',
    )

    // #then
    for (const verdict of RESPONSE_FILE_VERDICTS) {
      expect(prompt).toContain(`${RESPONSE_FILE_VERDICT_KEY}: ${verdict}`)
    }
  })

  it('offers, but does not require, both verdict values on the review-permitted surface', () => {
    // #given a mention-triggered PR run using file-convention delivery
    const prompt = buildPromptForDelivery(
      'file-convention',
      '/tmp/fro-bot-response/1-1/nonce123.md',
      'issue_comment',
      'pr-review-permitted',
    )

    // #then a verdict remains available without forcing a review for a question-shaped mention
    expect(prompt).toContain('you MAY include a `verdict:` frontmatter key')
    expect(prompt).toContain('A verdict is available on this surface but is not required')
    expect(prompt).toContain(`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[0]}`)
    expect(prompt).toContain(`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[1]}`)
    expect(prompt).not.toContain('never omit it')
    expect(prompt).not.toContain('does not satisfy review-required')
  })

  it('has an explicit policy entry for every response surface', () => {
    // #given the response-surface policy table
    const surfaces = Object.keys(RESPONSE_SURFACE_POLICIES).sort()

    // #then every union member has an explicit entry rather than falling through a default
    expect(surfaces).toEqual(['discussion-comment', 'issue-comment', 'pr-comment', 'pr-review', 'pr-review-permitted'])
  })

  describe('top-level reply destination', () => {
    const filePath = '/tmp/fro-bot-response/1-1/nonce123.md'

    function buildDiscussionPrompt(responseDelivery: ResponseDelivery): string {
      return buildAgentPrompt(
        {
          context: createMockContext({
            eventName: 'discussion_comment',
            issueNumber: 9,
            issueTitle: 'How do I configure this?',
            issueType: null,
          }),
          customPrompt: null,
          cacheStatus: 'hit',
          triggerContext: createMockTriggerContext({
            eventType: 'discussion_comment',
            eventName: 'discussion_comment',
            target: {kind: 'discussion', number: 9, title: 'How do I configure this?', body: 'Body', locked: false},
          }),
          responseMode: 'github',
          responseDelivery,
          responseFilePath: responseDelivery === 'file-convention' ? filePath : null,
          responseSurface: 'discussion-comment',
        },
        mockLogger,
      ).text
    }

    it('names the discussion and says the Action posts a top-level comment when delivery is file-convention', () => {
      // #given a discussion run delivered through the response file
      // #when the prompt is built
      const prompt = buildDiscussionPrompt('file-convention')

      // #then the discussion is named, the destination is stated, and no review or issue instruction appears
      expect(prompt).toContain('## Discussion #9')
      expect(prompt).not.toContain('## Issue #9')
      expect(prompt).toContain('The Action posts your reply as a top-level comment on this discussion.')
      expect(prompt).toContain(`**Write to this exact path:** \`${filePath}\``)
      expect(prompt).not.toContain('<output_contract>')
      expect(prompt).not.toContain(RESPONSE_FILE_VERDICT_KEY)
    })

    it('states the review-comment reply is a top-level pull request comment when delivery is file-convention', () => {
      // #given a review-comment run delivered through the response file
      // #when the prompt is built
      const prompt = buildPromptForDelivery('file-convention', filePath, 'pull_request_review_comment', 'pr-comment')

      // #then the destination is stated
      expect(prompt).toContain(
        'The Action posts your reply as a top-level comment on this pull request, not as a reply in the review thread.',
      )
    })

    describe('hydrated discussion context', () => {
      it.each(['file-convention', 'model-gh'] as const)(
        'carries the discussion body and prior comments as attachments under %s delivery',
        responseDelivery => {
          // #given a discussion run with hydrated context
          // #when the prompt is built
          const result = buildHydratedDiscussionPrompt(mockLogger, responseDelivery)

          // #then the discussion is described inline, its untrusted text is attached, and the trigger stays separate
          expect(result.text).toContain('<discussion>')
          expect(result.text).toContain('## Discussion #9')
          expect(result.text).toContain('- **Body:** @discussion-description.txt')
          expect(result.text).toContain('@discussion-comment-001-helper.txt')
          expect(result.text).toContain('### Comments (2)')
          expect(result.text).not.toContain('The original question body')
          expect(result.text).not.toContain('an earlier answer')
          const files = Object.fromEntries(result.referenceFiles.map(f => [f.filename, f.content]))
          expect(files['discussion-description.txt']).toBe('The original question body')
          expect(files['discussion-comment-001-helper.txt']).toBe('an earlier answer')
          expect(files['discussion-comment-002-asker.txt']).toBe('a follow-up')
          expect(files['trigger-comment.txt']).toBe('the triggering comment')
        },
      )

      it('states when the body and comments were truncated', () => {
        // #given a hydrated discussion whose body and comments were cut to the budget
        // #when the prompt is built
        const result = buildHydratedDiscussionPrompt(mockLogger, 'file-convention', {
          bodyTruncated: true,
          commentsTruncated: true,
          total: 7,
        })

        // #then the prompt says so, with the full comment count
        expect(result.text).toContain('*Note: Body was truncated due to size limits.*')
        expect(result.text).toContain('### Comments (2 of 7)')
      })
    })

    it.each(['model-gh', 'none'] as const)('leaves the directive text unchanged under %s delivery', delivery => {
      // #given discussion and review-comment triggers outside file-convention delivery
      const discussion = createMockTriggerContext({eventType: 'discussion_comment'})
      const reviewComment = createMockTriggerContext({
        eventType: 'pull_request_review_comment',
        target: {kind: 'pr', number: 42, title: 'PR', body: null, locked: false, path: 'src/a.ts', line: 3},
      })

      // #when the directives are resolved
      const discussionDirective = getTriggerDirective(discussion, null, delivery).directive
      const reviewDirective = getTriggerDirective(reviewComment, null, delivery).directive

      // #then neither mentions the Action posting the reply
      expect(discussionDirective).toBe(
        'Respond to the discussion comment above. Post your response as a single comment.',
      )
      expect(reviewDirective).toBe('Respond to the review comment.\n\n**File:** `src/a.ts`\n**Line:** 3')
    })
  })

  it.each([
    ['issue-comment', 'issue_comment', {issueType: 'issue'}, '<agent_context>', '## Issue #42', '<output_contract>'],
    [
      'pr-comment',
      'pull_request_review_comment',
      {issueType: 'pr'},
      '<output_contract>',
      '- Requested reviewer: no',
      'Review action',
    ],
  ] as const)(
    'keeps surface-independent output context without review instructions on the %s comment surface',
    (surface, eventType, contextOverrides, expectedSection, expectedContext, forbiddenText) => {
      // #given a comment-only run
      const prompt = buildPromptForDelivery(
        'file-convention',
        '/tmp/fro-bot-response/1-1/nonce123.md',
        eventType,
        surface,
        contextOverrides,
      )

      // #then each real surface gets its applicable context without a review action it cannot perform
      expect(prompt).toContain(expectedSection)
      expect(prompt).toContain(expectedContext)
      expect(prompt).not.toContain(forbiddenText)
      // The originating defect: a comment surface was told to emit a verdict its
      // own parser rejects. Assert the absence directly rather than inferring it
      // from rule numbering — the verdict EXAMPLE renders after the run-summary
      // template, outside the slice the contiguity test inspects.
      expect(prompt).not.toContain(RESPONSE_FILE_VERDICT_KEY)
    },
  )

  it('keeps requested reviewer and author association context on pull_request_review_comment', () => {
    // #given an inline review-comment trigger on the comment-only surface
    const prompt = buildPromptForDelivery('model-gh', null, 'pull_request_review_comment', 'pr-comment', {
      authorAssociation: 'CONTRIBUTOR',
      isRequestedReviewer: true,
    })

    // #then surface-independent context is retained without a review instruction
    expect(prompt).toContain('<output_contract>')
    expect(prompt).toContain('## Output Contract')
    expect(prompt).toContain('- Requested reviewer: yes')
    expect(prompt).toContain('- Author association: CONTRIBUTOR')
    expect(prompt).not.toContain('Review action (REQUIRED)')
  })

  it('keeps each response delivery contract item exact in generated prompt text', () => {
    // #given
    const responseFilePath = '/fixture/fro-bot-response/1-1/nonce123.md'

    // #when
    const filePrompt = buildPromptForDelivery('file-convention', responseFilePath, 'pull_request', 'pr-review')
    const silentPrompt = buildPromptForDelivery('none', null, 'pull_request', 'pr-review')
    const modelPrompt = buildPromptForDelivery('model-gh', null, 'pull_request', 'pr-review')

    // #then
    expect(filePrompt).toContain(`**Write to this exact path:** \`${responseFilePath}\``)
    expect(filePrompt).toContain(
      'You MUST deliver exactly ONE response per invocation by writing it to the response file.',
    )
    expect(filePrompt).toContain(`\`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[0]}\``)
    expect(filePrompt).toContain(`\`${RESPONSE_FILE_VERDICT_KEY}: ${RESPONSE_FILE_VERDICTS[1]}\``)
    expect(filePrompt).toContain(
      '1. **The `gh` CLI is NOT available.** A `gh` call will fail — write the response file instead.',
    )
    expect(modelPrompt).toContain(
      '4. **Include the bot marker.** Your response must contain `<!-- fro-bot-agent -->` (inside the Run Summary block) so the system can identify your comment.',
    )
    expect(silentPrompt).toContain(
      'This run is silent: do not post a comment or review, do not write a response file, and do not call `gh` to post anything. Report your findings only in your assistant message and session summary.',
    )
  })

  it('keeps delivery-mode authority over user-supplied instructions in generated prompt text', () => {
    // #given
    const options: PromptOptions = {
      responseSurface: 'issue-comment',
      context: createMockContext({eventName: 'schedule'}),
      customPrompt: 'Commit and open a pull request.',
      cacheStatus: 'hit',
      triggerContext: createMockTriggerContext({eventType: 'schedule', eventName: 'schedule'}),
      resolvedOutputMode: 'working-dir',
      responseMode: 'github',
      responseDelivery: 'model-gh',
    }

    // #when
    const prompt = buildAgentPrompt(options, mockLogger).text

    // #then
    expect(prompt).toContain(
      'For `schedule` and `workflow_dispatch` triggers, the `## Delivery Mode` block in `<task>` is the operator-level delivery contract. It overrides any conflicting branch/PR/commit instructions in the task body, in `<user_supplied_instructions>`, and in loaded skills.',
    )
  })

  it('renders no response-file instruction and no gh-posting instruction for pull_request delivery none', () => {
    // #given / #when
    const prompt = buildPromptForDelivery('none', null, 'pull_request', 'pr-review')

    // #then
    expect(prompt).not.toContain('Write to this exact path')
    expect(prompt).not.toContain('gh pr review')
    expect(prompt).not.toContain('gh pr comment')
    expect(prompt).not.toContain('gh issue comment')
    expect(prompt).not.toContain('### Response Protocol (REQUIRED)')
  })
})

const BROKERED_PUSH_BULLET =
  "- Commit your changes; the Action pushes them to the PR branch after the run. Don't run `git push`, and don't say whether the push landed — the result is added to your reply."

function buildPromptForBrokeredPush(
  brokeredPushActive: boolean | undefined,
  responseDelivery: ResponseDelivery = 'file-convention',
  eventType: TriggerContext['eventType'] = 'issue_comment',
  responseSurface: ResponseSurface = 'pr-review-permitted',
): string {
  const options: PromptOptions = {
    context: createMockContext({eventName: eventType, issueNumber: 42, issueType: 'pr'}),
    customPrompt: null,
    cacheStatus: 'hit',
    triggerContext: createMockTriggerContext({
      eventType,
      target: {kind: 'pr', number: 42, title: 'feat: add feature', body: 'PR body', locked: false, isDraft: false},
    }),
    responseMode: responseDelivery === 'none' ? 'none' : 'github',
    responseDelivery,
    responseFilePath: responseDelivery === 'file-convention' ? '/tmp/fro-bot-response/1-1/nonce123.md' : null,
    responseSurface,
    brokeredPushActive,
  }

  return buildAgentPrompt(options, createMockLogger()).text
}

describe('buildAgentPrompt brokered push instruction', () => {
  it('tells the agent the Action pushes its changes when brokered push will run', () => {
    // #given / #when
    const prompt = buildPromptForBrokeredPush(true)

    // #then the bullet appears once, inside the Response Protocol
    expect(prompt.split(BROKERED_PUSH_BULLET)).toHaveLength(2)
    const protocolStart = prompt.indexOf('### Response Protocol (REQUIRED)')
    expect(prompt.indexOf(BROKERED_PUSH_BULLET)).toBeGreaterThan(protocolStart)
  })

  it('keeps the numbered response protocol rules contiguous when the bullet is present', () => {
    // #given / #when
    const prompt = buildPromptForBrokeredPush(true)
    const protocol = getXmlBlock(prompt, 'agent_context')
    const rules = protocol.slice(protocol.indexOf('**Rules:**'), protocol.indexOf('**File Format'))
    const numbered = rules
      .split('\n')
      .filter(line => /^\d+\. /.test(line))
      .map(line => Number.parseInt(line, 10))

    // #then
    expect(numbered).toEqual([1, 2, 3, 4, 5, 6])
    expect(rules).toContain(BROKERED_PUSH_BULLET)
  })

  it.each([
    ['flag false (ineligible run)', false],
    ['flag omitted', undefined],
  ] as const)('omits the bullet when %s', (_label, flag) => {
    expect(buildPromptForBrokeredPush(flag)).not.toContain('the Action pushes them')
  })

  it.each(['model-gh', 'none'] as const)('omits the bullet under %s delivery even if the flag is set', delivery => {
    expect(buildPromptForBrokeredPush(true, delivery)).not.toContain('the Action pushes them')
  })
})
