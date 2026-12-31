---
title: The Action has no context-overflow restart, because OpenCode V2 compacts by itself
date: 2026-08-03
last_updated: 2026-12-31
category: best-practices
module: agent-execution
problem_type: architecture_pattern
component: development_workflow
applies_when:
  - "A run fails because the request is longer than the model's context"
  - "Considering a restart in a fresh session for any failed run"
  - "A recovery path depends on an error type that another component must send"
tags:
  - context-overflow
  - compaction
  - session-continuity
  - opencode-v2
---

# The Action has no context-overflow restart, because OpenCode V2 compacts by itself

## Context

The Action once recovered from a context overflow by archiving the session and running the prompt again in a fresh one. It was gated on an error of type `context_overflow`, which came from a structured `ContextOverflowError`. That is an OpenCode V1 name. V2 knows the failure as `ContextOverflow` internally, but reports it as `provider.invalid-request` with a message, so the gate never opened. The restart was dead code from the move to V2 until it was removed, and work on it in that time changed nothing for any run.

## What happens now

Seen with a scripted provider on OpenCode 2.6.7:

- V2 compacts and retries the turn inside the same session. It saved a huge earlier turn, several medium turns and an oversized new prompt.
- When compaction fails too, the run fails: `configuration`, not retryable, `type=provider.invalid-request; status=400`.
- A mention gets the comment saying the run failed before it could write a response. `schedule` and `workflow_dispatch` runs just fail.
- The session is saved and the next run for the same logical key resumes it. It fails the same way for as long as compaction cannot bring it under the limit.

The gateway reads the provider's wording (`context-overflow` with `evidence: 'text'`) to tell the person the conversation is too long.

## Guidance

- **Do not start a restart from the message text.** It is a guess about what failed, and the run may already have acted: edits are in the checkout, and a provisioned run may have written to GitHub. Replaying it repeats that.
- **Trigger a recovery only from a signal the current server sends.** Show it on the real binary with a provider that fails that way, not with a mocked error object. Every test of this restart passed while it could not run.
- **A fresh session helps only when the history is the problem.** It cannot help when the system prompt and tools alone are too large.
- **If a restart is ever added:** keep the logical key, stop the old session's work before the new one writes to the same checkout, spend the remaining deadline rather than a new one, and make sure nothing the first attempt did can be repeated.

## Related

- [Terminal outcomes must survive deadline cleanup](../logic-errors/terminal-outcomes-must-survive-deadline-cleanup-2026-07-24.md)
- [Filter archived/compacting sessions before title match](../logic-errors/resolver-eligibility-ordering-2026-08-03.md)
- [Counters inferred from stream text cannot authorize a replay decision](../logic-errors/inferred-counters-are-not-control-flow-authority-2026-08-08.md)
