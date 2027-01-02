---
title: "feat: Run saved tasks on a schedule in Discord channels"
type: feat
status: active
date: 2027-01-01
origin: docs/brainstorms/2027-01-01-gateway-scheduled-tasks-requirements.md
---

# feat: Run saved tasks on a schedule in Discord channels

## Overview

The gateway gets a small scheduler. It keeps each schedule as one record in the object store, compares its next time with the clock a few times a minute, and starts a due task through the same admission as a mention. The run receives what the schedule's earlier runs found. Two pull requests: first the scheduler, then the commands and notifications.

## Problem Frame

Recurring agent work runs on GitHub's cron, which starts hours late and drops runs. The gateway runs all the time and its tasks have the same GitHub access, but only a person can start them (see origin: `docs/brainstorms/2027-01-01-gateway-scheduled-tasks-requirements.md`).

## Requirements Trace

The requirements R1 to R19 and the examples AE1 to AE10 are those of the origin document.

| Requirements | Units |
|---|---|
| R1, R3, R5, R6 (commands and list) | 6, 7 |
| R2, R4 (times and zones) | 1, 6 |
| R7, R9 (a run like any other) | 3 |
| R8 (owner, binding, pausing itself) | 3, 5, 7 |
| R10, R11, R12 (earlier runs) | 4 |
| R13, R14, R15 (telling the owner) | 5 |
| R16, R17, R18 (missed, overlapping, interrupted) | 3 |
| R19 (survives a restart) | 2 |

## Scope Boundaries

- No workflow dispatch on a schedule, no creation by the agent, no model per schedule, no other triggers (see origin).
- No change to how sessions are pruned, how runs are queued, or how a mention works.
- No change to the operator contract. A scheduled run appears on the dashboard like a run from Discord.

### Deferred to Separate Tasks

- A page for schedules on the dashboard: its own plan, with a contract change, after this one ships.
- Starting GitHub workflows such as `poll-invitations.yaml`: stays in issue #2214.

## Context & Research

### Relevant Code and Patterns

- Starting a run without a message: `openTurn` in `packages/gateway/src/discord/web-threads.ts`, `createThreadRequest` and `launchWork` in `packages/gateway/src/execute/run.ts`.
- Putting text before a new session's first request: `newSession` in `packages/gateway/src/execute/run-core-v2.ts`.
- Records with conditional writes: `packages/gateway/src/bindings/store.ts` for the keys, `packages/gateway/src/web/operator-push/subscription-store.ts` for updates.
- A periodic pass with start, stop and no overlap: `createStrandedRunSweep` in `packages/gateway/src/execute/stranded-run-sweep.ts`.
- What happens to runs at a restart: `closeUnrunRequests` and `recoverStaleRuns` in `packages/gateway/src/execute/recovery.ts`.
- A subcommand group with a confirmed delete: `packages/gateway/src/discord/commands/checkout-backup.ts`.
- Who may start tasks: `userIsAuthorized` in `packages/gateway/src/discord/mentions.ts`.
- A run's full answer: `replySink.buffered()` in `executeWorkOnHeldSlot` in `packages/gateway/src/execute/run.ts`, before the checkout line is added to it.
- A long text split into several messages: `formatWebPrompt` in `packages/gateway/src/discord/web-prompt.ts`.

### Institutional Learnings

- `docs/solutions/logic-errors/thread-id-persistence-gap-in-run-state-2026-07-03.md`: test the real admission path, because filled-in fakes hid a missing thread id.
- `docs/solutions/best-practices/discord-slash-command-orchestration-patterns-2026-05-27.md`: a conditional record does not prevent a second thread. Test the real wiring, not only the handlers.
- `docs/solutions/best-practices/centralize-s3-key-identity-construction-2026-06-09.md`: build keys with the shared key builder.
- `docs/solutions/best-practices/atomic-serial-channel-queue-handoff-2026-06-09.md`: the waiting line is in memory and gone after a restart.

### External References

- Croner 11 computes the next time of a five-field cron expression in an IANA zone, without dependencies. In a probe over both 2027 changes in New York, a time that does not exist moved to the first valid one, and a time that comes twice ran once. An expression that never matches gives no time.
- A Discord form can be opened from a command, a button or a menu, but not from another form's submission. A text input holds 4,000 characters and can be prefilled. A command has 3 seconds to answer.
- A menu holds 25 options of 100 characters. An embed description holds 4,096 characters.

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "packages/gateway/src, packages/runtime/src, plus a term search of src/features/triggers and .github/workflows/fro-bot.yaml",
  "freshness": {"vcs_reference": "6f8e47a71e39d4b9ee570c7e413c124b7b6b109d"},
  "budget": {"max_search_passes": 3, "max_candidate_inspections": 10, "exhausted": false},
  "candidates": [
    {"path_or_symbol": "createThreadRequest / launchWork", "description": "ThreadTurn to LaunchWorkRequest; admission, channel line, run record", "disposition": "extend"},
    {"path_or_symbol": "createWebThreads.openTurn", "description": "web launch: opens a thread and posts the prompt", "disposition": "extend"},
    {"path_or_symbol": "closeUnrunRequests / recoverStaleRuns", "description": "closes PENDING and stale runs after restart", "disposition": "extend"},
    {"path_or_symbol": "createStrandedRunSweep", "description": "periodic pass with start/stop", "disposition": "reuse"},
    {"path_or_symbol": "createBindingsStore / createOperatorPushSubscriptionStore", "description": "object-store records with conditional writes and listing", "disposition": "extend"},
    {"path_or_symbol": "userIsAuthorized", "description": "Discord trigger-role gate", "disposition": "extend"},
    {"path_or_symbol": "acquireMaintenanceRun", "description": "run record with surface discord and empty thread_id", "disposition": "insufficient", "insufficiency_reason": "Holds a maintenance run; the survey found no agent launch or stored time in it"},
    {"path_or_symbol": ".github/workflows/fro-bot.yaml schedule", "description": "GitHub cron for Action runs", "disposition": "insufficient", "insufficiency_reason": "GitHub's late clock, no Discord thread"},
    {"path_or_symbol": "buildPermissionRulesV2 automations:false", "description": "OpenCode timed prompts, turned off", "disposition": "insufficient", "insufficiency_reason": "Disabled, and the requirements rule it out"}
  ]
}
```

## Key Technical Decisions

- **One record per schedule holds everything:** the definition, the next time, the run it owes, the last five runs and the last answer. One conditional write then decides every step, and there is nothing to keep in step with it.
- **A planned run is claimed before it starts.** The claim writes the run's id and the schedule's next time in one conditional write. If it is refused, a button changed the schedule in the meantime, and the tick decides again.
- **The run's own record decides what became of it, at every tick and after a restart** (see the table below). The scheduler only adds which ids it launched in this process. Nothing has to be reported back when a run ends, and a restart needs no code of its own.
- **Every launch passes the same check:** the schedule is active, the owner is allowed, the binding is the same. That includes a run that waited for room or was lost at a restart.
- **One gateway per object store,** as the recovery of runs already assumes. Conditional writes are for a button and a tick at the same moment.
- **A scheduled run is a Discord run.** Surface `discord`, and the owner as requester. A new surface would fail the record checks of older versions. The run record carries the schedule's id in its details.
- **The answer is saved before the run is recorded as completed.** The launch request gains one optional callback for the answer. A restart between the two therefore can't lose it. It counts as the last answer once the run's record says completed.
- **The whole answer is handed over, without a limit.** A model's answer is small compared with its context, and the earlier session can be gone.
- **The agent mentions the owner by writing the owner's mention in its answer.** The prompt says when to. The gateway notices it and posts a new message that really notifies, because the bot's messages notify nobody today and an edited answer would not either. No marker has to be parsed out of the stream. The mention is taken out of an answer before the next run gets it, so that it isn't copied.
- **The owner is notified at most once.** The outcome is saved first and the message is sent after it. If the gateway stops in between, the thread still says what happened.
- **Croner for the times, used only to compute the next one.** The short forms are translated to cron expressions, so there is one kind of schedule. Writing the calculation ourselves means owning the daylight saving rules.
- **The role check reads the member fresh, and has three results.** A member from the cache can still have a role that was taken away. A failed lookup is not a refusal: the run stays due, and the next tick asks again.
- **Two pull requests.** The first has no way to create a schedule, so it changes nothing for anyone. Each is about 450 production lines.

## Open Questions

### Resolved During Planning

- How the agent signals that something needs the owner (R13): by writing the owner's mention in its answer.
- Where the last answer is kept (R10): in the schedule's record, complete, and handed over complete.
- How a run that never began is told from an interrupted one (R16, R18): the run's record says so. Closing a run that had not begun because the gateway stopped is marked in its details.
- Library or own code for the times (R2): Croner.
- How "what people told it later" is known (R12): a mention admitted in a thread of the last five runs marks that run in the schedule's record.

### Deferred to Implementation

- Whether the form uses Discord's newer label components: follow what discord.js 14.29 types without a cast.

## Output Structure

    packages/gateway/src/schedule/
      when.ts          what an operator types, to a cron expression, and the next times
      store.ts         the record, its parsing, conditional saves
      scheduler.ts     the tick, claiming, settling, pausing
      earlier-runs.ts  what a run is told about the runs before it
    packages/gateway/src/discord/commands/
      schedule.ts      new and list
    packages/gateway/src/discord/
      schedule-interactions.ts  the form, the menu and the buttons

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

**What a tick does for one schedule**

```mermaid
flowchart TB
  T[tick] --> C{a claimed run?}
  C -- yes --> S[settle it by the table]
  C -- no --> D{active and due?}
  S -- it never began --> A
  S -- it goes on --> K{due again?}
  K -- yes --> N[note the skip, move the next time]
  S -- it ended --> D
  D -- no --> E[nothing]
  D -- yes --> A{owner allowed, same binding?}
  A -- no --> P[pause, drop the claim, tell the owner]
  A -- lookup failed --> E
  A -- yes --> L[claim: run id and next time in one write]
  L --> R[launch]
```

**Settling a claimed run**

| The run's record | Launched in this process | Not launched in this process |
|---|---|---|
| none | the launch is under way: wait | launch it |
| waiting | wait | it never began: launch it with a new id |
| began | wait | save it as failed, tell the owner: with one gateway per store it is not running |
| completed | save the outcome; the answer counts | the same |
| failed or cancelled, marked "never began" | launch it with a new id | the same |
| failed | save the outcome, tell the owner | the same |
| cancelled | save the outcome | the same |

An id counts as launched from before the launch until its record has ended. A refusal for lack of room takes it out again, so the next tick launches it. Any other failure to launch is a failed run.

## Implementation Units

### Phase 1: the scheduler (first pull request)

- [ ] **Unit 1: Times**

**Goal:** Turn what an operator types into a cron expression, and compute the next times.

**Requirements:** R2, R3, R4

**Dependencies:** None

**Files:**
- Create: `packages/gateway/src/schedule/when.ts`
- Modify: `packages/gateway/package.json`, `bun.lock`
- Test: `packages/gateway/src/schedule/when.test.ts`

**Approach:**
- The short forms are `daily`, `weekdays` and a weekday name with a time, and `every N hours` for 1 to 23. Everything else is read as a five-field cron expression.
- Parsing returns the expression or the sentence that tells the operator what is accepted. An expression without a next time is refused.
- The zone is checked when it is entered.

**Execution note:** Implement test-first.

**Test scenarios:**
- Happy path: `daily 08:00`, `weekdays 08:00`, `monday 09:30`, `every 6 hours` in America/New_York give the expected next three times.
- Happy path: `0 8 1 * *` is taken as it is.
- Edge case: `daily 02:30` on the day the clock goes forward runs once at the first valid time; `daily 01:30` on the day it goes back runs once.
- Edge case: a next time exactly equal to the reference is not returned again.
- Error path: `daly 8`, an empty text, six fields, `0 0 30 2 *` and the zone `Mars/Base` are refused with what is accepted.

**Verification:** Every form in R2 gives three correct times over both clock changes of a year.

- [ ] **Unit 2: The record and its store**

**Goal:** Keep schedules in the object store so that nothing is lost at a restart and a button and a tick can't undo each other.

**Requirements:** R19

**Dependencies:** Unit 1

**Files:**
- Create: `packages/gateway/src/schedule/store.ts`
- Modify: `packages/runtime/src/object-store/types.ts` (a content type for the key), its key builder's test
- Test: `packages/gateway/src/schedule/store.test.ts`

**Approach:**
- One object per schedule, under the gateway's identity and the channel. Loaded once at startup, then kept in memory with its ETag.
- Create only if absent, update and delete only if unchanged. A refused write reloads that record and reports it, so the caller decides again on fresh data.
- A record that can't be read is logged and left alone. It doesn't stop the others.

**Patterns to follow:** `packages/gateway/src/bindings/store.ts`, `packages/gateway/src/web/operator-push/subscription-store.ts`.

**Test scenarios:**
- Happy path: create, load in a second store, update, delete.
- Edge case: two updates start from the same version; the second is refused and sees the first one's data.
- Edge case: an answer of 100,000 characters is kept complete.
- Error path: one damaged record among three; two are loaded, and the log names the id and no content.
- Error path: the store can't be listed at startup; the scheduler doesn't start, says so, and tries again.

**Verification:** A schedule written by one process is complete in the next.

- [ ] **Unit 3: The scheduler**

**Goal:** Start due tasks once, on time, and settle what became of them, across restarts.

**Requirements:** R7, R8, R9, R16, R17, R18

**Dependencies:** Units 1 and 2

**Files:**
- Create: `packages/gateway/src/schedule/scheduler.ts`
- Modify: `packages/gateway/src/execute/run.ts`, `packages/gateway/src/execute/launch-types.ts`, `packages/gateway/src/execute/recovery.ts`, `packages/gateway/src/execute/waiting-line.ts`, `packages/gateway/src/discord/mentions.ts`, `packages/gateway/src/program.ts`
- Test: `packages/gateway/src/schedule/scheduler.test.ts`, `packages/gateway/src/execute/recovery.test.ts`, `packages/gateway/src/program.test.ts`

**Approach:**
- The tick runs every 15 seconds and never overlaps itself. It starts after the startup recovery and stops at the beginning of the shutdown drain.
- After a start it waits until the workspace answers, for at most five minutes, so that a catch-up run doesn't fail because the workspace is still starting.
- A run opens a public thread named after the task's first line and the date, and posts the task in it. A long task takes several messages.
- A scheduled run that the channel's full line would refuse is refused before it gets a record, as one without a global slot already is. Mentions and web launches stay as they are.
- The two places that close a run which never began mark it in its record: `closeUnrunRequests` after a restart, and `closeDropped` in `admit` during a shutdown. For a scheduled run, the waiting thread is told that the task starts again in a new thread, not that somebody should send it again.
- "Run now" is the same claim without moving the next time.

**Patterns to follow:** `createStrandedRunSweep`, `createWebThreads.openTurn`.

**Test scenarios:**
- Happy path: a due schedule starts one run, with the owner as requester and the thread id in its record.
- Edge case: AE4, two missed days give one run and the next planned time.
- Edge case: AE5, the previous run is still going; nothing starts, the skip is noted, the next one starts.
- Edge case: the channel's line is full for three ticks, then has room; exactly one run and one thread.
- Error path: AE7, a run that had begun at the stop is failed once and not started again.
- Error path: AE8, a run that was waiting at the stop starts once, also when another planned time was missed meanwhile.
- Error path: the process dies between the claim and the launch; the next one starts the run once.
- Edge case: a run waits in the line over several ticks; nothing else starts.
- Edge case: a tick falls into the moment in which "run now" opens its thread; one run.
- Edge case: a task of 4,000 characters is posted complete and runs.
- Error path: AE9, the owner lost the role while the member cache still has it; the schedule pauses.
- Error path: the owner lost the role while a run was waiting for room; it isn't launched, and the schedule pauses.
- Error path: Discord doesn't answer the role check; the schedule stays active, and the run starts once it does.
- Error path: run records can't be written; the run fails once, and no second thread is opened.
- Error path: the channel is bound to another repository or not at all; the schedule pauses.
- Integration: a run started by the real admission carries the schedule's id, and its answer is in the schedule's record before the run is recorded as completed.

**Verification:** For every row of the settling table there is a test, and no path starts a planned run twice.

- [ ] **Unit 4: Earlier runs**

**Goal:** Tell every run what the schedule's earlier runs found.

**Requirements:** R10, R11, R12

**Dependencies:** Unit 3

**Files:**
- Create: `packages/gateway/src/schedule/earlier-runs.ts`
- Modify: `packages/gateway/src/execute/run.ts`
- Test: `packages/gateway/src/schedule/earlier-runs.test.ts`, `scripts/gateway-workspace-server.e2e.test.ts`

**Approach:**
- The text goes before the request, through the existing way a new session gets its starting context. It holds the last successful answer with its date, and a line per earlier run: date, outcome, session id, and whether people went on in it.
- It says that the sessions can be read in full, and that one may have been removed.
- The session's title is the thread's name.

**Test scenarios:**
- Happy path: AE1, the second run's prompt holds the first one's answer.
- Edge case: AE2, a failed run in between; the older answer and the failure are both there.
- Edge case: AE3, a mention in yesterday's thread marks that run.
- Edge case: the first run ever gets nothing.
- Edge case: an answer of 50,000 characters is handed over complete.
- Edge case: an answer that mentioned the owner is handed over without the mention.
- Error path: the gateway stops right after the run was recorded as completed; the next run has its answer.
- Integration, on the real OpenCode: the second run reads the first one's session with the session tools after a save and a restore.

**Verification:** A second run can say what changed without the task explaining where to look.

### Phase 2: commands and notifications (second pull request)

- [ ] **Unit 5: Telling the owner**

**Goal:** Reach the owner when something needs them, and only then.

**Requirements:** R8, R13, R14, R15

**Dependencies:** Unit 3

**Files:**
- Modify: `packages/gateway/src/discord/io.ts`, `packages/gateway/src/schedule/scheduler.ts`, `packages/gateway/src/approvals/discord-transport.ts`, `packages/gateway/src/discord/questions.ts`, `packages/gateway/src/execute/run.ts`
- Test: `packages/gateway/src/discord/io.test.ts`, `packages/gateway/src/schedule/scheduler.test.ts`, `packages/gateway/src/approvals/discord-transport.test.ts`

**Approach:**
- One helper posts a new message that may notify exactly one user id. Every other message keeps today's rule that nothing is parsed.
- Every scheduled run, also the first, is told when to write the owner's mention in its final answer. A failed run is announced by the gateway, in the thread, or in the channel when there is none.
- Approvals and questions of a scheduled run carry the mention in the message that holds the card.
- Nothing is announced for a skipped or cancelled run.

**Test scenarios:**
- Happy path: an answer with the owner's mention; one notification after it.
- Edge case: an answer that mentions somebody else, everyone or a role; no notification.
- Edge case: the owner's mention appears in text the agent quotes from a tool but not in the final answer; no notification.
- Error path: a run fails before its thread exists; the channel gets one message that names the schedule.
- Error path: AE7, an interrupted run notifies once, and not again after another restart.
- Integration: an approval in a scheduled run notifies the owner, and one in a normal run does not change.

**Verification:** Every message that can notify somebody is sent by the one helper.

- [ ] **Unit 6: Creating a schedule**

**Goal:** `/fro-bot schedule new` with its form.

**Requirements:** R1, R2, R3, R4

**Dependencies:** Units 1 and 2

**Files:**
- Create: `packages/gateway/src/discord/commands/schedule.ts`, `packages/gateway/src/discord/schedule-interactions.ts`
- Modify: `packages/gateway/src/discord/commands/fro-bot.ts`, `packages/gateway/src/program.ts`
- Test: `packages/gateway/src/discord/commands/schedule.test.ts`, `packages/gateway/src/discord/schedule-interactions.test.ts`, `packages/gateway/src/discord/commands/index.test.ts`

**Approach:**
- The command opens the form at once. The role and the binding are checked when it is sent, because a check before could miss Discord's three seconds.
- The zone is prefilled with the one in the schedule the operator saved last, otherwise UTC.
- Input that is refused is kept in memory for 15 minutes behind a button that opens the form again with it. After a restart the button says that the input is gone.
- The confirmation is visible in the channel, with the next three times.

**Test scenarios:**
- Happy path: a valid form saves the schedule and shows three times in its zone.
- Error path: AE10, `daly 8` with 3,000 characters of task; nothing saved, and the button brings both back.
- Error path: an unbound channel and a person without the role are told so, and nothing is saved.
- Error path: the store refuses the write; the operator is told, and the input is kept.
- Integration: the registered command tree has `schedule new` and `schedule list` next to the existing ones.

**Verification:** A schedule can be created in Discord and runs at its time.

- [ ] **Unit 7: Managing schedules**

**Goal:** `/fro-bot schedule list`, and everything one can do from it.

**Requirements:** R5, R6, R8

**Dependencies:** Units 3 and 6

**Files:**
- Modify: `packages/gateway/src/discord/commands/schedule.ts`, `packages/gateway/src/discord/schedule-interactions.ts`, `packages/gateway/src/schedule/scheduler.ts`
- Test: the tests of Unit 6, `packages/gateway/src/schedule/scheduler.test.ts`

**Approach:**
- The list has a line per schedule and a menu to pick one. The picked one shows the whole task and its buttons.
- A channel can have 25 schedules, the most a menu holds.
- Every button checks the role again and acts on the record as it is then.
- Resuming makes the person the owner and takes the channel's repository. If that is another one than before, the earlier runs are dropped.
- Deleting asks first, in the way `checkout-backup` does.

**Patterns to follow:** `packages/gateway/src/discord/commands/checkout-backup.ts`.

**Test scenarios:**
- Happy path: run now, pause, resume, edit and delete change what the next tick does.
- Edge case: AE6, run now during a run; nothing starts, the reply links the thread.
- Edge case: a run in progress finishes after its schedule was deleted, and its end is ignored.
- Edge case: editing the time moves the next run, editing the task doesn't.
- Edge case: a button of a list from yesterday works; one for a deleted schedule says that it is gone.
- Error path: a person without the role presses a button; nothing changes.
- Error path: AE9, another operator resumes a schedule that paused itself; its next run is in their name.

**Verification:** Every state a schedule can be in is visible in the list and can be left from it.

- [ ] **Unit 8: Documentation**

**Goal:** Say how to use it and how it behaves.

**Requirements:** Success criteria

**Dependencies:** Units 5 to 7

**Files:**
- Modify: `deploy/README.md`, `packages/gateway/AGENTS.md`

**Approach:** A section for operators with the accepted times and the rules for missed, overlapping and failed runs. A section for maintainers with the record and the settling table.

**Test expectation:** none -- documentation only.

**Verification:** An operator can set up a daily report from the guide alone.

## System-Wide Impact

- **Interaction graph:** the launch request, the admission, the startup recovery and the shutdown path each get one small addition. All of them do nothing for a run without a schedule.
- **Error propagation:** A store or Discord failure in a tick is logged and tried again at the next one. It never reaches a running task.
- **State lifecycle risks:** The claim is written before the thread is opened, so a crash can lose a thread but not start a run twice.
- **API surface parity:** The dashboard shows scheduled runs as Discord runs. It can't manage schedules until its own piece.
- **Unchanged invariants:** What the bot posts today notifies nobody, and that stays so for every run without a schedule. The record formats for runs, locks and bindings don't change.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| #2826, the stuck tasks branch and the files branch change the same lines in `run.ts` | Build on `main` after they are merged |
| A new dependency | Croner has none of its own and is used for one function. Pin a release that is at least a week old |
| The agent mentions the owner too often or never | The rule is one sentence in the prompt, and failures don't depend on it. Look at the first week of real runs |
| Two gateways on one store | Not supported, as today: the recovery of runs already assumes one |
| Schedules that run every minute by mistake | Declined — covered by showing the next three times before anything runs, and by skipping overlaps |

## Documentation / Operational Notes

- No new setting and no new secret. Schedules use the gateway's existing object store.
- Nothing to migrate. Rolling back leaves the records in place, and nothing reads them.

## Sources & References

- **Origin document:** [docs/brainstorms/2027-01-01-gateway-scheduled-tasks-requirements.md](../brainstorms/2027-01-01-gateway-scheduled-tasks-requirements.md)
- Related past work: `docs/plans/2026-12-22-001-feat-gateway-conversations-plan.md`, recorded active. This plan builds on its threads, sessions and waiting line, and changes none of them.
- Related issue: #2214. This plan covers its gateway runs, not its workflow starts.
- External docs: <https://github.com/hexagon/croner>, <https://docs.discord.com/developers/interactions/receiving-and-responding>
