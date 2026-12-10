/**
 * Span records to GenAI-convention attributes.
 *
 * Pinned to the OpenTelemetry GenAI semantic conventions at `open-telemetry/semantic-conventions-genai` commit
 * `76e0c19` (attribute registry `docs/registry/attributes/gen-ai.md`; JSON shapes `model/gen-ai/gen-ai-input-messages.json`,
 * `-output-messages.json`, `-system-instructions.json`, `-tool-definitions.json`, `-tool-call-arguments.json`,
 * `-tool-call-result.json`). The conventions are in Development: a revision bump is a deliberate change here.
 *
 * What follows from that revision:
 * - Span names: `chat {model}`, `invoke_agent {agent}`, `execute_tool {tool}`.
 * - `gen_ai.usage.input_tokens` includes cached tokens (`cache_read` and `cache_write` are included in it) and
 *   `gen_ai.usage.output_tokens` includes reasoning tokens. OpenCode reports them split, so they are summed here.
 * - Content (`gen_ai.input.messages`, `output.messages`, `system_instructions`, `tool.definitions`, `tool.call.arguments`,
 *   `tool.call.result`) is an AnyValue; the JavaScript SDK carries attributes as primitives, so each is a JSON string
 *   conforming to the schema, which Langfuse and Tempo both read.
 * - `gen_ai.response.finish_reasons` carries the provider's reason; for a failed generation the revision says to report
 *   `error` rather than omit, and `interrupted` for one that was cut short.
 *
 * An uncaptured field sets no attribute: it is named in `fro_bot.span.gaps` instead. Identity and markers outside the
 * convention use the `fro_bot.` prefix, so they never collide with OpenCode's own `opencode.*` attributes.
 */

import type {ActionIdentity, ActionRunContext} from './settings.js'
import type {ChatRecord, InvokeRecord, SpanRecord, ToolRecord} from './turn-model.js'

import {exportableSessionId} from '@fro-bot/runtime/tracing/session-id'
import {
  actionIdentityAttributes,
  CONTENT_MAX_CHARS,
  contentAttribute,
  extractInputMessages,
  extractOutputMessages,
  extractPromptMessage,
  extractSystemInstructions,
  extractToolArguments,
  extractToolDefinitions,
  extractToolResult,
  scrubSpan,
  type ContentLimits,
  type PendingAttributeValue,
  type PendingSpan,
  type ScrubbedSpan,
  type Scrubber,
} from './content.js'
import {omittedReason} from './snapshot.js'
import {toolDefinitionStats} from './tool-definitions.js'

export const GENAI_SEMCONV_REVISION = 'open-telemetry/semantic-conventions-genai@76e0c19'

export interface AttributeOptions extends ActionRunContext {
  /** Set in Action mode: repository and run identity go on every span. Absent in local mode: none do. */
  readonly identity?: ActionIdentity | undefined
  /** Local mode: the `owner/repo` of the root session's checkout. Only a root span (no parent) carries it; the Action's identity wins. */
  readonly repository?: string | undefined
  /** What a trace's root span is named in Langfuse. Absent: `fro-bot run`, the Action's name. Local mode names its traces itself. */
  readonly traceName?: string | undefined
}

type Attributes = Record<string, PendingAttributeValue>

/** Set only when the value is defined: an uncaptured field sets no attribute. */
function set(attributes: Attributes, name: string, value: PendingAttributeValue | undefined): void {
  if (value !== undefined) attributes[name] = value
}

/** The Langfuse trace metadata key the Action's run identity also sets. Local mode sets it on the root span alone, and only when there is no identity. */
const REPOSITORY_ATTRIBUTE = 'langfuse.trace.metadata.repository'

function identityAttributes(record: SpanRecord, options: AttributeOptions): Attributes {
  const attributes: Attributes = {
    'session.id': record.sessionId,
    'gen_ai.conversation.id': record.sessionId,
    'fro_bot.root_session.id': record.rootSessionId,
    // Langfuse's OTLP ingestion reads the session from `langfuse.session.id` first and from `session.id` only when that is absent
    // (`extractSessionId` in langfuse/langfuse `OtelIngestionProcessor.ts`; the keys are listed in that order, and the docs'
    // attribute-mapping table names both), and it groups its Sessions view by it. Every span of a tree carries the ROOT session's
    // id here, so a subagent shows under its parent's session; `session.id` stays each span's own session. It is set on every span,
    // not only the root: Langfuse filters and aggregates per observation. The turn model sets `rootSessionId` when a child's
    // dispatch link resolves (a child that finished before its link is replayed with it), and an unlinked session is its own root.
    // An Action run overrides it with the launcher's session id, which the Action computed (`<owner>/<repo>:<logical key>`) so the
    // run's own trace and every turn trace share one Langfuse session. It is used verbatim: never derived or altered here. A local
    // session overrides it the same way, with `<owner>/<repo>:<root session>`, when the pipeline knew the repository at the root
    // session's first export; otherwise it keeps the bare root id.
    'langfuse.session.id': options.sessionId ?? record.rootSessionId,
  }
  set(attributes, 'gen_ai.agent.name', record.agent)
  // Local mode's repository is not here: it goes on after the scrub, and only if the scrub leaves it as it is (`withTraceIdentity`).
  if (options.identity !== undefined) {
    Object.assign(attributes, actionIdentityAttributes(options.identity, options.invocationId, options.serverUrl))
  }
  return attributes
}

/** `value` when the scrub returns it exactly and no literal of it survives the safety net, else `undefined`. Never throws. */
function unchangedByScrub(value: string | undefined, scrubber: Scrubber): string | undefined {
  if (value === undefined) return undefined
  try {
    const result = scrubber.scrub(value)
    if (!result.ok || result.text !== value || scrubber.survived?.(value) === true) return undefined
    return value
  } catch {
    return undefined
  }
}

/**
 * Langfuse's observation type, said outright. Its ingestion maps `gen_ai.operation.name` to a type only after
 * `langfuse.observation.type`, and a type named here is not at the mercy of that mapping (which has changed between releases).
 */
const OBSERVATION_TYPE = {chat: 'generation', invoke_agent: 'agent', execute_tool: 'tool'} as const

/**
 * Langfuse's `cost_details`, as the JSON object it reads. Set only for a cost that is a positive, finite number: a supplied cost
 * replaces the cost Langfuse works out from the usage and its price list, and OpenCode reports 0 for a model it has no price for,
 * so a zero is "unknown" as often as "free" and would zero the cost Langfuse could have worked out.
 */
function costDetails(cost: number | undefined): string | undefined {
  return cost !== undefined && Number.isFinite(cost) && cost > 0 ? JSON.stringify({total: cost}) : undefined
}

function outcomeAttributes(record: SpanRecord): Attributes {
  const attributes: Attributes = {'fro_bot.outcome': record.status}
  if (record.marks.length > 0) attributes['fro_bot.span.marks'] = record.marks
  if (record.gaps.length > 0) attributes['fro_bot.span.gaps'] = record.gaps
  if (record.status === 'error' && record.error?.type !== undefined) attributes['error.type'] = record.error.type
  return attributes
}

function statusOf(record: SpanRecord): PendingSpan['status'] {
  if (record.status !== 'error') return {code: 'unset'}
  return {code: 'error', message: record.error?.message ?? record.error?.type ?? 'error'}
}

function eventsOf(record: SpanRecord): PendingSpan['events'] {
  if (record.status !== 'error' || record.error === undefined) return []
  const attributes: Record<string, string> = {'exception.type': record.error.type}
  if (record.error.message !== undefined) attributes['exception.message'] = record.error.message
  return [{name: 'exception', timeMs: record.end, attributes}]
}

/** OpenCode's split counts to the convention's totals. */
function usageAttributes(usage: ChatRecord['usage']): Attributes {
  if (usage === undefined) return {}
  const attributes: Attributes = {
    'gen_ai.usage.input_tokens': usage.input + usage.cacheRead + usage.cacheWrite,
    'gen_ai.usage.output_tokens': usage.output + usage.reasoning,
  }
  if (usage.cacheRead > 0) attributes['gen_ai.usage.cache_read.input_tokens'] = usage.cacheRead
  if (usage.cacheWrite > 0) attributes['gen_ai.usage.cache_write.input_tokens'] = usage.cacheWrite
  if (usage.reasoning > 0) attributes['gen_ai.usage.reasoning.output_tokens'] = usage.reasoning
  return attributes
}

function finishReasons(record: ChatRecord): readonly string[] | undefined {
  // A span whose step data was withheld (binding uncertain) has an unknown response, not an interrupted one.
  if (record.gaps.includes('step-binding-uncertain')) return undefined
  const reported = record.rawFinishReason ?? record.finishReason
  if (reported !== undefined) return [reported]
  if (record.status === 'error') return ['error']
  if (record.status === 'interrupted') return ['interrupted']
  return undefined
}

/**
 * The value of a snapshot field, or undefined when the snapshot could not take it: the omission is then recorded under the
 * attribute's name, and the span says so in its markers.
 */
function noting(value: unknown, attribute: string, omitted: string[]): unknown {
  const reason = omittedReason(value)
  if (reason === undefined) return value
  omitted.push(`${attribute}:${reason}`)
  return undefined
}

function chatSpan(record: ChatRecord, options: AttributeOptions): PendingSpan {
  const omitted: string[] = []
  const preDropped: Record<string, number> = {}
  const attributes: Attributes = {
    'gen_ai.operation.name': 'chat',
    'langfuse.observation.type': OBSERVATION_TYPE.chat,
    ...identityAttributes(record, options),
    ...outcomeAttributes(record),
    'fro_bot.request.kind': record.requestKind,
    // The request content is what the hook saw when it fired. A later plugin's edits are not in it.
    'fro_bot.content.view': 'hook-time',
  }
  set(attributes, 'gen_ai.provider.name', record.provider)
  set(attributes, 'gen_ai.request.model', record.model)
  if (record.requestKind === 'primary') attributes['fro_bot.request.attempt'] = record.attempt
  // Retried below the hook where nothing observes it: one span stands for however many provider attempts there were.
  if (record.attemptCountUnknown) attributes['fro_bot.request.attempt_count_unknown'] = true
  set(attributes, 'gen_ai.response.finish_reasons', finishReasons(record))
  Object.assign(attributes, usageAttributes(record.usage))
  if (record.cost !== undefined) attributes['fro_bot.usage.cost_usd'] = record.cost
  set(attributes, 'langfuse.observation.cost_details', costDetails(record.cost))
  if (record.followOnOf.length > 0) attributes['fro_bot.turn.follow_on_of'] = record.followOnOf

  // Content, in the order the span's budget is spent: the small values first, the long history last. The request is the
  // hook-time snapshot; a field it could not take is a sentinel, which becomes a marker on the span.
  const request = (record.request ?? {}) as {
    system?: unknown
    messages?: unknown
    tools?: unknown
    droppedMessages?: unknown
  }
  const system = extractSystemInstructions(noting(request.system, 'gen_ai.system_instructions', omitted))
  if (system !== undefined)
    attributes['gen_ai.system_instructions'] = contentAttribute(system, CONTENT_MAX_CHARS.systemInstructions)
  const tools = noting(request.tools, 'gen_ai.tool.definitions', omitted)
  const definitions = extractToolDefinitions(tools)
  // How much of the request the tools are, when their list is known: the stats are worked out once per snapshot.
  const sizes = toolDefinitionStats(tools)
  if (sizes !== undefined) {
    attributes['fro_bot.tool_definitions.count'] = sizes.count
    attributes['fro_bot.tool_definitions.chars'] = sizes.chars
  }
  if (definitions !== undefined)
    attributes['gen_ai.tool.definitions'] = contentAttribute(definitions, CONTENT_MAX_CHARS.toolDefinitions)
  const output = extractOutputMessages({texts: record.texts, reasoning: record.reasoning, toolCalls: record.toolCalls})
  if (output !== undefined)
    attributes['gen_ai.output.messages'] = contentAttribute(output, CONTENT_MAX_CHARS.outputMessages)
  const input = extractInputMessages(noting(request.messages, 'gen_ai.input.messages', omitted))
  if (typeof request.droppedMessages === 'number' && request.droppedMessages > 0) {
    preDropped['gen_ai.input.messages'] = request.droppedMessages
  }
  if (input !== undefined) {
    if (input.omittedParts > 0) attributes['fro_bot.content.parts_omitted'] = input.omittedParts
    attributes['gen_ai.input.messages'] = contentAttribute(input.messages, CONTENT_MAX_CHARS.inputMessages, true)
  }

  return {
    traceId: record.traceId,
    spanId: record.spanId,
    parentSpanId: record.parentSpanId,
    name: `chat ${record.model ?? record.requestKind}`,
    kind: 'client',
    startMs: record.start,
    endMs: record.end,
    attributes,
    status: statusOf(record),
    events: eventsOf(record),
    ...(omitted.length === 0 ? {} : {omitted}),
    ...(Object.keys(preDropped).length === 0 ? {} : {dropped: preDropped}),
  }
}

function toolSpan(record: ToolRecord, options: AttributeOptions): PendingSpan {
  const attributes: Attributes = {
    'gen_ai.operation.name': 'execute_tool',
    'langfuse.observation.type': OBSERVATION_TYPE.execute_tool,
    ...identityAttributes(record, options),
    ...outcomeAttributes(record),
    'gen_ai.tool.name': record.tool,
    'gen_ai.tool.call.id': record.callId,
    'gen_ai.tool.type': 'function',
    'fro_bot.tool.outcome': record.outcome,
  }
  set(attributes, 'fro_bot.tool.error_type', record.errorType)
  // Whether the called name was in the asking request's tool list: absent when that list is not known, never false by default.
  set(attributes, 'fro_bot.tool.offered', record.offered)
  set(attributes, 'fro_bot.subagent.session_id', record.childSessionId)
  if (record.providerExecuted) attributes['fro_bot.tool.provider_executed'] = true

  const omitted: string[] = []
  const args = extractToolArguments(noting(record.input, 'gen_ai.tool.call.arguments', omitted))
  if (args !== undefined)
    attributes['gen_ai.tool.call.arguments'] = contentAttribute(args, CONTENT_MAX_CHARS.toolArguments)
  const result = extractToolResult(noting(record.result, 'gen_ai.tool.call.result', omitted))
  if (result !== undefined)
    attributes['gen_ai.tool.call.result'] = contentAttribute(result.value, CONTENT_MAX_CHARS.toolResult)
  // The tool cut its own output: said apart from this plugin's truncation (`fro_bot.content.truncated`).
  if (record.toolTruncated === true || result?.ownTruncation === true)
    attributes['fro_bot.tool.output_truncated'] = true

  return {
    traceId: record.traceId,
    spanId: record.spanId,
    parentSpanId: record.parentSpanId,
    name: `execute_tool ${record.tool}`,
    kind: 'internal',
    startMs: record.start,
    endMs: record.end,
    attributes,
    status: statusOf(record),
    events: eventsOf(record),
    ...(omitted.length === 0 ? {} : {omitted}),
  }
}

/**
 * A turn's root span links to the Action run's root span: a link, not a parent, because the turn is a trace of its own (Langfuse
 * ignores links; Tempo follows them). Any other span of the turn is reached through its root. The link is its two ids and
 * nothing else, as the shared core's `SpanLink` is.
 */
function runLinks(record: InvokeRecord, options: AttributeOptions): Pick<PendingSpan, 'links'> {
  if (record.role !== 'root' || options.rootSpan === undefined) return {}
  return {links: [{traceId: options.rootSpan.traceId, spanId: options.rootSpan.spanId}]}
}

function invokeSpan(record: InvokeRecord, options: AttributeOptions): PendingSpan {
  const omitted: string[] = []
  const attributes: Attributes = {
    'gen_ai.operation.name': 'invoke_agent',
    'langfuse.observation.type': OBSERVATION_TYPE.invoke_agent,
    ...identityAttributes(record, options),
    ...outcomeAttributes(record),
    'fro_bot.agent.role': record.role,
  }
  if (record.standalone !== undefined) attributes['fro_bot.turn.standalone'] = record.standalone
  set(attributes, 'fro_bot.turn.continuation_of', record.continuationOf)
  set(attributes, 'fro_bot.turn.report_delivered_in', record.reportDeliveredInTrace)
  if (record.prompts.length > 0) {
    attributes['fro_bot.prompt.count'] = record.prompts.length
    if (record.prompts.some(prompt => prompt.midTurn)) attributes['fro_bot.prompt.mid_turn'] = true
    const messages = record.prompts.flatMap(prompt => {
      const text = (prompt.content as {text?: unknown} | undefined)?.text
      const reason = omittedReason(text)
      if (reason !== undefined) omitted.push(`gen_ai.input.messages:${reason}`)
      const message = extractPromptMessage(prompt.content)
      return message === undefined ? [] : [message]
    })
    // Langfuse's OTLP ingestion reads input and output from one attribute family: once `langfuse.observation.output` is set it
    // never consults `gen_ai.input.messages`. The brief goes under both names, so the observation keeps its input beside its output.
    if (messages.length > 0) {
      attributes['gen_ai.input.messages'] = contentAttribute(messages, CONTENT_MAX_CHARS.prompt, true)
      attributes['langfuse.observation.input'] = contentAttribute(messages, CONTENT_MAX_CHARS.prompt, true)
    }
  }
  const outputKey = 'langfuse.observation.output'
  if (record.outputOmission !== undefined) omitted.push(`${outputKey}:${record.outputOmission}`)
  if (record.outputTexts !== undefined) {
    const output = extractOutputMessages({texts: record.outputTexts, reasoning: [], toolCalls: []})
    if (output !== undefined) attributes[outputKey] = contentAttribute(output, CONTENT_MAX_CHARS.outputMessages)
  }

  return {
    traceId: record.traceId,
    spanId: record.spanId,
    parentSpanId: record.parentSpanId,
    // The convention names the span `invoke_agent {agent}` when the name is readily available and plain `invoke_agent` when not.
    name: record.agent === undefined || record.agent === '' ? 'invoke_agent' : `invoke_agent ${record.agent}`,
    kind: 'internal',
    startMs: record.start,
    endMs: record.end,
    attributes,
    status: statusOf(record),
    events: eventsOf(record),
    ...runLinks(record, options),
    ...(omitted.length === 0 ? {} : {omitted}),
  }
}

/** The span as it would be exported if nothing needed scrubbing. Not exportable: `toExportSpan` is. */
export function toPendingSpan(record: SpanRecord, options: AttributeOptions = {}): PendingSpan {
  switch (record.kind) {
    case 'chat':
      return chatSpan(record, options)
    case 'execute_tool':
      return toolSpan(record, options)
    case 'invoke_agent':
      return invokeSpan(record, options)
  }
}

const SESSION_ATTRIBUTE = 'langfuse.session.id'

/**
 * The trace's name in Langfuse, whose OTLP ingestion reads it from this attribute on the trace's root span (the span names
 * `invoke_agent <agent>` name observations, not the trace). One fixed string per mode (`traceName` replaces it in local mode), so it holds no content.
 */
export const TRACE_NAME_ATTRIBUTE = 'langfuse.trace.name'
export const TRACE_NAME = 'fro-bot run'

/**
 * OpenCode's own prefix for an automation session (`isRunSession` in core: such a session is an automation child that finishes
 * quietly). It is a naming convention, not proof of where a session came from: any caller may pick a session id.
 */
const AUTOMATION_SESSION_PREFIX = 'ses_aut_'
export const ENVIRONMENT_ATTRIBUTE = 'langfuse.environment'
export const AUTOMATION_ENVIRONMENT = 'automation'

/**
 * What the trace says about itself, added to a span after its scrub: its name, on the span that is its root, and its environment,
 * on every span of an automation trace.
 *
 * A span with no parent is the root: the turn model opens every trace with a parentless `invoke_agent` (a continuation of a closed
 * trace included) and gives every other span a parent. The environment follows the trace's ROOT session, not the span's own, so a
 * subagent of an automation session is labelled with it; any other trace sets none, which Langfuse reads as `default`.
 *
 * Both values are fixed text, never passed through the scrub: a scrubber that rewrote one (a registered value that happens to
 * match a word of it) would split one name or environment into several in Langfuse. The one value that is not fixed, the local
 * repository (the root span's alone), is scrubbed once here, apart from the span, and attached only if it comes back exactly as
 * it went in and no literal of it survived: a label the scrub would change is left off, never exported as a redaction marker or
 * a half-rewritten slug. A span with nothing to add is returned as is.
 */
function withTraceIdentity(
  span: ScrubbedSpan,
  record: SpanRecord,
  options: AttributeOptions,
  scrubber: Scrubber,
): ScrubbedSpan {
  const added: Record<string, string> = {}
  if (options.identity === undefined && span.parentSpanId === undefined) {
    const repository = unchangedByScrub(options.repository, scrubber)
    if (repository !== undefined) added[REPOSITORY_ATTRIBUTE] = repository
  }
  if (record.rootSessionId.startsWith(AUTOMATION_SESSION_PREFIX)) added[ENVIRONMENT_ATTRIBUTE] = AUTOMATION_ENVIRONMENT
  if (span.parentSpanId === undefined) added[TRACE_NAME_ATTRIBUTE] = options.traceName ?? TRACE_NAME
  return Object.keys(added).length === 0 ? span : {...span, attributes: {...span.attributes, ...added}}
}

/**
 * Record to an exportable span: attributes, then the one scrubbing pass.
 *
 * The launcher's session id skips the scrub's name/value rule only, and only when `exportableSessionId` accepts it: the rule
 * would read `tokentoilet:` in `acme/tokentoilet:issue-3` as a credential and redact the id, merging conversations into one
 * Langfuse session. An id outside the grammar, or one a registered literal or another scrub rule matches, is not exported:
 * the span keeps OpenCode's root session, as it does with no id (a local session whose repository is unknown). Everything else is scrubbed.
 */
export function toExportSpan(
  record: SpanRecord,
  options: AttributeOptions,
  scrubber: Scrubber,
  limits?: ContentLimits,
): ScrubbedSpan {
  const span = scrubSpan(toPendingSpan(record, {...options, sessionId: undefined}), scrubber, limits)
  const sessionId = exportableSessionId(options.sessionId, scrubber)
  return withTraceIdentity(
    sessionId === undefined ? span : {...span, attributes: {...span.attributes, [SESSION_ATTRIBUTE]: sessionId}},
    record,
    options,
    scrubber,
  )
}
