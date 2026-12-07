---
title: Langfuse agent observations were missing their final answer
date: 2026-12-05
category: logic-errors
module: setup
problem_type: logic_error
component: tooling
symptoms:
  - The Langfuse AGENT observation showed a brief but no answer.
  - A judge could not select one observation containing both the brief and the final answer.
root_cause: logic_error
resolution_type: code_fix
severity: medium
tags: [tracing, langfuse, subagents, opentelemetry]
---

# Langfuse agent observations were missing their final answer

## Problem

The OpenCode plugin exported the answer on the final GENERATION span, not on the `invoke_agent` span that carried the brief. A Langfuse evaluator selecting the AGENT observation could not see both.

## Solution

- Retain only settled primary text whose chat belongs to the active invoke. The `settleInvokeOutput` helper in `packages/opencode-plugin/src/tracing/turn-model.ts:1628` gives retained answers a separate bounded pool so they do not consume the existing chat capture budget.
- Use the server's execution-end time to dismiss stale candidates: `onExecutionEnded` in `packages/opencode-plugin/src/tracing/turn-model.ts:1256` checks for later primary hooks from that execution, including time-only hooks recorded after a loss. A hook for the next execution can arrive before the end event and must not replace the previous answer.
- Export no answer for an invoke if any primary step ended with `length`: a continuation after the output limit would otherwise publish only its tail as the whole answer.
- Known gap: when the next execution's hook arrives before the previous execution ends and nothing keeps the previous trace open (no pending title or child), that request closes with the previous trace, so the next invoke exports no answer. This fails closed: nothing is misattributed.
- The `invokeSpan` builder in `packages/opencode-plugin/src/tracing/genai-attributes.ts:298` puts text-only assistant messages in `langfuse.observation.output` via `contentAttribute(output, CONTENT_MAX_CHARS.outputMessages)`. That path scrubs and caps the content before serialization for export. Oversized raw parts are omitted whole; serialized content can instead be marked truncated.
- The same builder sends the brief under both `gen_ai.input.messages` and `langfuse.observation.input`. Langfuse's OTLP ingestion reads input and output from one attribute family and skips the GenAI input once `langfuse.observation.output` is set, so an invoke span that set only the output lost its input (#2557). Any span that sets one of the two `langfuse.observation.*` keys must set the other when it has the content.

## Prevention

Replay a parent/subagent trace with different final answers and assert on the scrubbed span attributes, not just the span tree. Include a dropped later request and a next-turn hook that arrives early. Then use a distinctive synthetic answer to check the deployed Langfuse evaluator and Topics transcript, and verify that Tempo strips the new attribute. Local replay does not establish those backend behaviors.

## Related

- [Issue #2538](https://github.com/fro-bot/agent/issues/2538)
- [Check run tracing end to end](../workflow-issues/run-tracing-live-check-2026-11-23.md)
