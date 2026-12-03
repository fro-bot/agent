---
date: 2026-11-30
topic: delivery-check
---

# Delivery check for runs that post to GitHub themselves

## Summary

Callers can opt in to a delivery check on runs where the agent posts to GitHub itself. The caller names a comment or an update the run owes on a given issue or PR, or chooses `infer`, in which case the agent lists what it delivered in a run-scoped receipt. After the run, the Action reads each target back and confirms it exists, belongs to this repository, and was written by the run's identity after the run started. If any target fails, the job fails and the trace records why.

---

## Problem Frame

A scheduled or manually dispatched run with `response-mode` other than `none` uses `model-gh` delivery. The agent holds the GitHub credential and writes the comment, issue update or PR itself. The Action only sees that the agent exited. Finalize returns success whenever execution succeeds, and the run's final assessment derives delivery success from the exit code alone. A run that delivered nothing ends green, with `action.main` recorded as `succeeded`.

A 30-day trace review (#2414) found about 8% of summarized runs with a missing or wrong deliverable. Three of the groups it found were runs that deliver themselves:

- the agent had no working credential;
- the agent posted its result as assistant text instead of the required comment or issue write;
- the run stopped before its final write.

A later check against job logs confirmed fewer cases than the review first counted, but it confirmed the gap. The credential group now fails fast (`github-auth-unavailable`). The other two still end green.

Existing signals don't close the gap:

- The comment counter matches `gh issue comment` and `gh pr comment` in shell text. It misses issue creation, issue edits, `gh api` writes, reviews and pushes.
- `fro_bot.delivery.activity_seen` reads recent repository events and is informational only. It misses edits, reports `unknown` for App-token logins, and can't tell the right target from the wrong one.
- Intercepting the agent's writes, for example with a `gh` wrapper or a GitHub API proxy, can't see everything while the agent holds its own token.

---

## Requirements

**Opting in and declaring the deliverable**

- R1. A caller can declare one of three deliverables:
  - a comment on a named issue or PR;
  - an update to a named issue, meaning a body edit or a comment;
  - `infer`.
- R2. A caller that declares nothing keeps today's behaviour exactly.
- R3. The check applies only to `model-gh` delivery. Under `file-convention`, brokered push or `none`, a declaration is ignored with one warning. The first two already verify their own post, and `none` posts nothing on purpose.

**Agent receipt for `infer`**

- R4. Under `infer`, the agent is told to write a run-scoped receipt listing the URL of each GitHub item it delivered: comments, issues, PRs, or edits to existing issues.
- R5. The receipt is a claim. The Action parses each URL into owner, repository, item number and, where present, comment id. Any URL that doesn't parse, or that names another repository, fails as `wrong-target` before any API call. The Action never requests a receipt URL as written.
- R6. A missing, empty or unreadable receipt fails as `not-delivered`.
- R7. `infer` proves only that the listed items are real writes, in this repository, by this run's identity, after the run started. It does not prove they are the deliverable the run owed. It catches a run that delivered nothing, left its report as assistant text, or stopped before the write. It does not catch a run that wrote the wrong thing and listed it.

**Read-back**

- R8. After the run, the Action reads back each declared target or receipt item. Each kind verifies differently:
  - A comment verifies when its author is the run's identity and it was created after the run started.
  - A new issue or PR listed in a receipt verifies when its creator is the run's identity and it was created after the run started. An older item edited during the run does not count as new.
  - An issue body edit verifies when any of the issue's recent body edits (its `userContentEdits` history) was made by the run's identity at or after the run started. If the edit history can't be read, the edit fails as `unverifiable`. Edits to existing PRs don't count.
  - "After the run started" means at or after the run's start, rounded down to whole seconds, because GitHub timestamps have one-second precision. Clock skew between the runner and GitHub moves this boundary by the size of the skew.
- R9. The run's identity is resolved from the token the run holds. The first release verifies this for PATs. If it can't be resolved, every target fails as `unverifiable`, and the check never falls back to a guessed login.
- R10. Read-back has a bounded total time. An API error or a timeout fails the target as `unverifiable`.

**Outcome**

- R11. When any required target fails, the job fails with a short message naming the target kind and the reason. The message contains no content.
- R12. The lifecycle trace records the result on `action.main`, with the outcome, one reason (`not-delivered`, `wrong-target` or `unverifiable`) and the targets checked.
- R13. A run that already failed for another reason keeps that earlier failure as its outcome. A delivery check never turns a failed run into a success.

---

## Acceptance Examples

- AE1. **Covers R1, R8, R11.** A run is declared to comment on issue #12. It exits cleanly, but #12 has no comment by its identity since the run started. The job fails with `not-delivered`.
- AE2. **Covers R4, R6.** A run declared `infer` posts its report only as assistant text and writes no receipt. The job fails with `not-delivered`.
- AE3. **Covers R5.** Under `infer`, the receipt lists a comment URL on another repository's issue. That item fails as `wrong-target`, and the Action makes no API call for it.
- AE4. **Covers R8.** A daily-report run declared `infer` edits the body of the rolling report issue and lists that issue's URL. One of the issue's recent body edits was made by the run's identity after the run started, so the target verifies.
- AE5. **Covers R8.** Under `infer`, the receipt lists an issue the bot opened last week and only labelled during this run. That issue doesn't count as new and has no qualifying edit, so it fails as `not-delivered`.
- AE6. **Covers R9.** A run uses a token whose identity the Action can't resolve. Every target fails as `unverifiable`.
- AE7. **Covers R2.** A caller with no declaration sees no new API calls, no new warning, and the same outcome as today.
- AE8. **Covers R3.** An `issue_comment` run uses `file-convention` and declares a deliverable. One warning says the declaration is ignored for that delivery mode, and the response-file post decides the outcome as today.
- AE9. **Covers R13.** A run whose execution failed also delivered nothing. It reports its original failure, not `not-delivered`.

---

## Success Criteria

- A run that owes a deliverable and doesn't produce one ends red, with a reason that names what was missing.
- None of the runs the #2414 review confirmed as delivered would have failed under the check.
- fro-bot/.github's daily jobs can adopt `infer` without the caller workflow knowing the rolling issue's number.
- Callers that don't opt in see no change.

---

## Scope Boundaries

- Review-verdict completeness is out. That covers a verdict written before every reviewer reported, and it belongs to Systematic's review flow.
- `file-convention`, brokered push and `none` are out. They already fail loudly or post nothing on purpose.
- Intercepting writes is out. That means no `gh` wrapper, no GitHub API proxy, and no change to how the agent gets its credential.
- Checking content is out. The check proves an item was written, not that it is the right item or that it is good.
- Turning `activity_seen` into a gate is out. It stays a corroborating trace signal.
- Explicit declarations of a new issue or new PR are out. Creations go through `infer`, which supplies their URLs.
- Caller adoption is out. It happens in separate caller PRs, starting with fro-bot/.github's daily jobs.

---

## Key Decisions

- **Verify the deliverable instead of intercepting writes.** While the agent holds its own token, any interception point can be bypassed. A read-back of a named or listed target can't pass without a real write by the run's identity.
- **Two explicit forms plus `infer`.** Explicit declarations name a target that already exists, either a comment on it or an update to it, so the read-back always has something concrete to read. Creations have no URL before the run, so they come through the receipt.
- **`infer`'s guarantee is stated narrowly.** It verifies that the agent's claimed writes are real. That catches the confirmed #2414 failures, all of which delivered nothing. It doesn't judge whether the claimed writes were the right ones.
- **Body edits use edit metadata, not activity time.** REST shows an issue's creator and its last activity, which can't prove who edited the body or when. GraphQL exposes an issue's body-edit history, with an editor and time for each edit. The "last editor" fields describe only the latest edit and can be overwritten by a later edit from another login, so the check reads the history. Planning checked this with a real PAT. A check that can't read them fails closed.
- **Fail closed when uncertain.** An unresolved identity, missing edit metadata, an API error or a timeout all fail the run as `unverifiable`. The caller opted in to a red check, so an unproven delivery doesn't pass.
- **The caller opts in, and a failed check fails the job.** A caller who opts in wants a red check when delivery is missing. Callers who don't opt in see nothing new.
- **Prior work:** #2428 made a lost GitHub login fail fast for `model-gh`. #2438 shipped `activity_seen` as an informational read-back after a shell-text guard was rejected. This design replaces neither. It adds the check those two couldn't make.

---

## Outstanding Questions

- How the declaration is expressed: one input with a small grammar, or separate inputs.
- Where the receipt lives, how the agent learns its path, and whether the agent can pre-seed or replace it before the Action reads it.
- How the run's identity is resolved for `GITHUB_TOKEN` and for an App installation token. The first release covers PATs only, and the current `GET /user` lookup fails for installation tokens.
- Whether a declared target is also passed to the agent's prompt, so the agent knows what it owes without `infer`.
- How the run-start boundary handles GitHub's one-second timestamps and runner clock skew.

---

## Sources / Research

- #2414: the issue, its triage comment and the follow-up correlation comment.
- `src/harness/phases/finalize.ts`: the `model-gh` success path and the `activity_seen` read-back. `src/harness/run.ts`: `deliverySucceeded` derived from the exit code. `packages/runtime/src/agent/response-delivery.ts`: which triggers resolve to `model-gh`.
- `docs/solutions/workflow-issues/verify-behavior-not-signal-2026-08-23.md`: verify the effect, not the signal.
- `docs/plans/2026-11-17-001-fix-credential-trigger-allowlist-plan.md`: only `schedule` and `workflow_dispatch` provision `model-gh`.
