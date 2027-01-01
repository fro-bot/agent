---
date: 2027-01-01
topic: gateway-scheduled-tasks
---

# Scheduled tasks in Discord channels

## Summary

An operator saves a task in a bound channel together with when it runs. The gateway starts it on time, in a new thread, with everything a mention gets. Each run knows what the schedule's earlier runs found.

---

## Problem Frame

Recurring work, such as a daily report or a check of the open pull requests, runs on GitHub's cron today. GitHub starts those jobs late. In `fro-bot/.github`, daily jobs start 2 to 10 hours after their time, and a job declared every 15 minutes ran 55 times in 14 days (issue #2214).

The gateway runs all the time and is not affected by this. Since tasks from Discord have the same GitHub access as a dispatch, they can do the same work. They still need a person to type the request each time.

A report is only useful if it builds on the last one. The daily reports in Marcus's repositories compare themselves with the previous report and mark what is new.

---

## Actors

- A1. Operator: anyone allowed to start a task in the bound channel. Creates and manages schedules.
- A2. Owner: the operator a schedule's runs are in the name of. At first, whoever created it.
- A3. Fro Bot: the agent that carries out a run.

---

## Key Flows

- F1. Create a schedule
  - **Trigger:** A1 uses `/fro-bot schedule new` in a bound channel.
  - **Actors:** A1
  - **Steps:** A form asks for the task, when it runs, and the time zone. The reply repeats the task and shows the next three run times.
  - **Outcome:** The schedule is saved and active.
  - **Escape:** A time or time zone the gateway does not understand saves nothing. The reply says what it accepts and reopens the form with what was entered.
  - **Covered by:** R1, R2, R3, R4
- F2. A planned run
  - **Trigger:** A planned time arrives.
  - **Actors:** A3
  - **Steps:** The gateway checks that the owner may still start tasks and that the channel is still bound. It opens a thread in the channel and starts the task with what earlier runs found. The agent works and answers in the thread.
  - **Outcome:** The answer is in the thread. The owner is mentioned only if something needs them.
  - **Covered by:** R7, R8, R10, R11, R13, R14
- F3. Continue a run
  - **Trigger:** A1 mentions the bot in a run's thread.
  - **Actors:** A1, A3
  - **Steps:** As in any other thread of the channel.
  - **Outcome:** The session goes on. The schedule is not affected.
  - **Covered by:** R7, R12
- F4. Manage schedules
  - **Trigger:** A1 uses `/fro-bot schedule list`.
  - **Actors:** A1
  - **Steps:** The list shows each schedule of the channel. A1 picks one to see it in full, and runs it now, pauses or resumes it, edits it, or deletes it.
  - **Outcome:** The change applies from the next planned time on.
  - **Covered by:** R5, R6, R8

---

## Requirements

**Creating and managing**

- R1. `/fro-bot schedule new` saves a schedule for the channel it is used in: a task, when it runs, and a time zone.
- R2. The time can be written as `daily 08:00`, `weekdays 08:00`, `monday 09:30`, `every 6 hours`, or a cron expression. Hours are counted from midnight.
- R3. Saving or changing a schedule shows its next three run times in its time zone. Input that cannot be read is not lost: the form can be reopened with it.
- R4. The time zone is filled in with the one the operator used last, at first UTC. Planned times follow that zone's daylight saving time.
- R5. `/fro-bot schedule list` shows the channel's schedules with the start of the task, when it runs, whether it is paused, the next run, and how the last run went, with a link to its thread. Picking one shows the whole task.
- R6. Each schedule can be run now, paused, resumed, edited and deleted from the list. Running it now does not move its planned times. Deleting asks for confirmation, and a run in progress finishes.

**Running**

- R7. Each run opens a new thread in the channel and is a new session. It has the same access, limits and dashboard view as a task started by a mention.
- R8. A run is in the owner's name. If the owner may no longer start tasks, or the channel is no longer bound to the same repository, the schedule pauses itself and tells the owner in the channel. Whoever resumes it becomes its owner, and it takes on the channel's current repository. Earlier runs in another repository are not handed over.
- R9. A run takes its place in the channel's waiting line like any other request.

**Knowing earlier runs**

- R10. Every run receives the full answer of the schedule's last successful run, without the task asking for it.
- R11. Every run receives a list of the schedule's last five runs with date, outcome and session, and can open in full each one whose session is still saved. Skipped runs are not in the list.
- R12. The list says which of those sessions got a later mention, so that the agent can read what people told it. A reply that does not mention the bot is not part of the session.

**Telling the owner**

- R13. A run mentions the owner when the agent judges that something needs them. A run with nothing to act on says so in its thread without mentioning anyone.
- R14. A run that fails, or that could not be started, always mentions the owner. A skipped or cancelled run does not.
- R15. An approval or a question in a scheduled run mentions the owner. Without an answer in time, it ends as it does in any other task.

**When things do not go to plan**

- R16. If planned times passed while the gateway was down, the schedule runs once when the gateway is back, however many times were missed. A run that was still waiting in the line when the gateway stopped counts as one of them.
- R17. If a schedule's previous run is still going or waiting at the next planned time, that planned run is skipped. The list shows the skip next to the last run.
- R18. A run that had begun when the gateway stopped is not started again. It counts as failed.
- R19. Schedules survive a restart, a redeploy and a move to a new server.

---

## Acceptance Examples

- AE1. **Covers R10, R13.** Given a daily task "check the open pull requests and tell me what needs me", when yesterday's run listed pull requests 12 and 14 and today only 14 is still open, then today's answer can say that 12 is done. It does not mention the owner if 14 needs nothing from them.
- AE2. **Covers R10.** Given yesterday's run failed and the one before succeeded, when today's run starts, then it receives the answer from two days ago and sees that yesterday's run failed.
- AE3. **Covers R12.** Given the owner mentioned the bot in yesterday's thread with "ignore pull request 14 from now on", when today's run starts, then it sees that this session went on, and can read what the owner said.
- AE4. **Covers R16.** Given `daily 08:00` and a gateway that was down from Monday 07:00 to Wednesday 10:00, when it is back, then the task runs once on Wednesday at about 10:00 and next on Thursday at 08:00.
- AE5. **Covers R17.** Given `every 1 hour` and a run that takes 80 minutes, when the next planned time arrives, then nothing starts, and the run after that starts on time.
- AE6. **Covers R17, R6.** Given a run that is still going, when the operator presses "run now", then nothing starts and the reply links the running thread.
- AE7. **Covers R18.** Given a run that is working when the gateway is redeployed, when the gateway is back, then the run is not started again, its thread says that it was interrupted, and the owner is mentioned.
- AE8. **Covers R16, R18.** Given a run that was still waiting in the channel's line when the gateway stopped, when the gateway is back, then it runs once.
- AE9. **Covers R8.** Given a schedule whose owner lost the Fro Bot role, when the planned time arrives, then nothing runs, the schedule is paused, and the channel is told why. When another operator resumes it, its runs are in that operator's name.
- AE10. **Covers R3.** Given a task of 3,000 characters and the time `daly 8`, when the form is sent, then nothing is saved, and one press brings the form back with the task in it.

---

## Success Criteria

- A daily report runs from a Discord channel within a minute of its planned time, unless another task of the channel is ahead of it.
- The second report says what changed since the first, without the task explaining how to find it.
- After a redeploy, the operator has nothing to set up again and no planned day is silently missing.
- A planner can work from this document without inventing behavior for missed, overlapping or failed runs.

---

## Scope Boundaries

- Starting GitHub workflows on a schedule, such as `poll-invitations.yaml`. Issue #2214 stays open for it.
- A page for schedules on the dashboard. It follows as its own piece, in `fro-bot/dashboard` and the operator contract.
- Creating a schedule by asking the agent.
- One continuing thread or session per schedule.
- A model or agent per schedule. Runs use the deployment's model.
- Triggers other than time, such as GitHub events.

---

## Key Decisions

- **A new session per run, with the earlier answer handed over.** In one continuing session, every run sends all earlier runs to the model again until they are summarized and details are lost. Handing over the last answer keeps each run's cost about the same.
- **Earlier runs are part of every run, not something the task has to ask for.** Reports depend on it. The Action gives its scheduled runs recent sessions and related excerpts today; here the gateway knows exactly which runs belong to the schedule.
- **A command, not the agent, creates schedules.** What is saved is exactly what was entered, and no task can create work for later.
- **The gateway's clock, not OpenCode's automations.** OpenCode runs only while a task does, and its automations are turned off in the gateway.
- **One catch-up run.** Several late runs of one report would describe the same state.
- **Interrupted runs are not repeated.** Recorded in `docs/brainstorms/2026-12-22-gateway-conversations-requirements.md` for every task: its effects could happen twice.

---

## Dependencies / Assumptions

- The Discord form can hold a task of up to 4,000 characters.
- Saved sessions are pruned (the newest 50 per repository stay, others for 30 days). A monthly schedule's earlier session can be gone, so the last answer must not depend on it. Pruning itself does not change.
- The channel's waiting line is in memory. Today a request that was waiting at a restart is closed, and its sender is asked to send it again. R16 needs something else for scheduled runs.

---

## Outstanding Questions

### Deferred to Planning

- [Affects R13][Technical] How the agent signals that something needs the owner.
- [Affects R10][Technical] Where the last answer is kept, and what a run receives when the answer is very long.
- [Affects R16, R18][Technical] How the gateway tells a run that never began from one that was interrupted.
- [Affects R2][Needs research] Whether an existing small library covers cron expressions with time zones, or the accepted forms are few enough to write.
