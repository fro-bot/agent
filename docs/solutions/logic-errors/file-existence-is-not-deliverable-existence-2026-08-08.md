---
title: File existence is not deliverable existence, and an unknown status must fail closed
date: 2026-08-08
last_updated: 2026-12-31
category: logic-errors
module: response-delivery
problem_type: logic_error
component: service_object
symptoms:
  - "A recovery path is suppressed, and then delivery fails, so nothing is produced at all"
  - "A partially written artifact counts as a completed one"
  - 'A permission or I/O error on a safety gate is treated as "not there"'
root_cause: logic_error
resolution_type: code_fix
severity: high
tags:
  - fail-closed
  - safety-gate
  - filesystem
  - response-file
  - three-state
---

## Problem

The gate described here guarded the Action's context-overflow restart. Both have [since been removed](../best-practices/overflow-recovery-architecture-2026-08-03.md), with `inspectResponseFile` and its three states. The rule stands for any gate that asks whether something was already delivered.

A recovery gate needed to know whether the agent had already produced a response, so that recovery would not duplicate a delivery. It asked the filesystem:

```ts
async function responseFileExists(responseFilePath: string | null | undefined): Promise<boolean> {
  if (responseFilePath == null) return false
  try {
    await fs.access(responseFilePath)
    return true
  } catch {
    return false
  }
}
```

Two distinct defects, in opposite directions.

**Existence is weaker than the property being gated.** An agent that created the file and then failed before writing a body leaves an empty file. `fs.access` reports it present, so recovery is suppressed. Delivery then reads the same file and rejects it, because the parser refuses empty content:

```ts
if (raw.trim().length === 0) {
  return err(createResponseFileError("empty", "Response file is empty"))
}
```

Recovery declined because a deliverable existed; delivery declined because it did not. Nothing was posted — strictly worse than the gate this replaced.

**`catch { return false }` fails open on a safety gate.** `EACCES`, `EIO`, and `EBUSY` are reported as "no deliverable", which is the permissive answer. The gate exists to prevent duplicate work, so an unreadable file should make it _more_ cautious, not less.

## What Didn't Work

**Treating the cheap check as a conservative one.** `fs.access` feels like the safe, minimal question. It is only safe when existence and the gated property coincide, and here they diverge exactly in the failure case the gate is for.

**Collapsing errors to a boolean.** A two-state return has nowhere to put "I could not find out", so that case has to be assigned to one of the two answers. Whichever is chosen is wrong half the time; the type forces the bug.

## Solution

Return three states, and make the affirmative answer require actually parsing the artifact:

```ts
export type ResponseFileStatus = 'present' | 'absent' | 'unknown'
```

Callers proceed only on `absent`:

```ts
if (responseFileStatus !== "absent") break
```

`unknown` declines, because an unreadable file is not evidence of absence.

## Sharing the parser was not enough

The first version of this fix read the primary file, ran `parseResponseFile` on it, and called the gate and delivery agreed. They were not ([#2795](https://github.com/fro-bot/agent/issues/2795)). Delivery did more around the parser than the gate did: it read fallback paths when the primary was missing, and it posted the text of a response whose verdict it had to drop. In both cases the gate said `absent` over an answer that delivery would post, so the run could be replayed, and the replay deleted the primary file first.

The fix had the gate and delivery call one function, `readResponseFile` in `response-file.ts`, which covers everything that decides the question: which paths are read, the workspace boundary on the fallbacks, the parse and both verdict recoveries. It logs nothing and returns what it found, and each caller mapped that:

| Read                                          | Gate      | Delivery           |
| --------------------------------------------- | --------- | ------------------ |
| Accepted, from any path, verdict kept or not  | `present` | posts              |
| Every path missing                            | `absent`  | `file-read-failed` |
| Read, but not deliverable                     | `absent`  | `parse-failed`     |
| No verdict where the surface requires one     | `absent`  | `missing-verdict`  |
| A path unreadable while those before it miss  | `unknown` | `file-read-failed` |

The `missing-verdict` row came later still: delivery refused a review without a verdict after the shared read had accepted it, so the gate said `present` and the one retry was lost. A rule about what is in the file belongs in the read, wherever delivery would otherwise apply it.

`readResponseFile` is still delivery's read, and a table of inputs in `response-file.test.ts` runs through `runResponsePost`.

## Why This Works

The gate now measures the property it is gating on rather than a proxy that usually correlates with it. The three-state return gives the uncertain case its own home, so it can be routed by policy — decline — instead of being silently folded into an answer.

## Prevention

- **Ask whether the cheap predicate and the gated property can ever diverge.** If they can, the divergence will happen exactly in the failure case the gate exists for, because that is when partial states occur.
- **Gate on the consumer's whole decision, not one step of it.** Sharing the validator is not sharing the answer: which inputs are tried, and what is recovered after a rejection, decide it too. Put all of that in the function both call.
- **A boolean cannot express "unknown".** When a check can fail for reasons other than the answer being no, use three states and decide the uncertain case deliberately.
- **On a safety gate, unknown takes the cautious branch.** Fail-soft is right for observability; fail-closed is right for anything preventing duplicate or destructive work.
- **Test the partial-artifact case.** An empty or truncated file is the state that distinguishes existence from validity, and a test that only covers present-and-valid versus absent will pass against the broken gate.

## Related Issues

- [A gate that cannot fail manufactures confidence](../workflow-issues/non-failing-gates-are-worse-than-no-gates-2026-08-07.md) — the same theme from the other end: there, a gate no input could fail; here, a gate whose predicate was too weak.
- [Absence of an outcome is not a failed outcome](../workflow-issues/absence-of-outcome-is-not-a-failed-outcome-2026-08-07.md) — the same three-state discipline applied to run scoring.
- [A failed run reported success with no delivery surface](failed-run-reported-success-with-no-delivery-surface-2026-08-07.md) — an adjacent way the delivery path can produce nothing while looking fine.
