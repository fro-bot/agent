---
title: "Size small and medium tasks to the shortest known solution before building machinery"
date: 2026-11-29
category: workflow-issues
module: development-workflow
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - "A small or medium task may already have a short, proven solution in this repo or a sibling package"
  - "A research lane reports a fact about a release, a tag or another artifact"
  - "A review finding proposes a new guard, new state or a CI change"
  - "Review rounds keep finding edge cases in state that the previous round added"
  - "The owner asks a direct question in the middle of the work"
tags:
  - overbuilding
  - scope-control
  - simplest-option
  - review-rounds
  - human-in-the-loop
  - research-verification
  - orchestration
---

# Size small and medium tasks to the shortest known solution before building machinery

## Context

Two small features each took several review rounds because the first design was machinery rather than the obvious short path.

- **#2431 put the Action's release version on its lifecycle trace.**
  - **Start.** A research lane reported that `package.json` says `0.0.0-development`. That is true on `main` only. Release tags carry the real version (`git show v0.153.0:package.json` gives `0.153.0`), because `@semantic-release/git` commits `package.json` with `dist/` (`.releaserc.yaml`).
  - **First design.** The orchestrator built a tsdown build-time `define`, plus a new `.releaserc.yaml` `prepareCmd` that rebuilt `dist/` at release. The baked constant landed in a content-hashed chunk. Then the release commit itself changed chunk names, and the next `next` merge hit a rename/rename conflict under `-Xtheirs`.
  - **Detours.** The orchestrator proposed a sidecar file, then applied the reviewer's workflow edits without asking the owner, then wrongly claimed the case "already happens today".
  - **Shipped fix.** It reads `../package.json` at run time in 22 lines (`src/shared/action-version.ts`). The plugin already does exactly this (`packages/opencode-plugin/src/package-version.ts`). The CI change was written and then reverted.
- **The local repository label (#2422, #2427, #2429, #2432)** went through four review rounds, a closed PR and a redesign.
  - Each round added a guard: async reads with a budget, a per-trace pin, a single lookup slot, a host-session lookup, an anchor frozen at first emission, then a record hold.
  - Each guard added state, and the next round found an edge case in that state.
  - The scope cut to "root span only" came at the fifth round of that pattern instead of the second.

## Guidance

1. **Size the work before you recommend a design.**
   - For a small or medium task, first name the shortest known solution.
   - Check what existing files and release artifacts already carry, and how a sibling package already solves it.
   - Present machinery only once you have shown the short path does not work.
   - A design that touches CI, release workflows or the build config just to deliver a runtime value is a warning sign.
2. **Check a research claim against the artifact it describes.**
   - "What does the release carry" is answered by the tag (`git show <tag>:<file>`), not by `main`.
   - A lane's report is a lead to check, not evidence.
3. **A review finding is an input, not an order.**
   - Weigh each finding against its real risk and its cost in new state.
   - Decide with the owner, and never apply a fix to workflows or a design silently.
   - Prefer a disposition (take it, decline it with evidence, or scope it out) to a new guard.
   - A disposition must rest on verified evidence. A wrong claim costs another round.
4. **Answer the owner's direct question first.** A question such as "why can't this be read from `package.json`?" gets a direct answer, with evidence, before any lane is briefed or redirected.
5. **Scale hardening to the trust boundary.**
   - A file the repo ships beside its own bundle does not need bounded `fstat` reads, a package-name check or a full SemVer parser. Reserve those for untrusted input.
   - Lane briefs should not ask for a revert-check on every guard. Ask for it only on the guards that protect a real boundary.
6. **Cut scope when hardening churns.**
   - When a review round's findings are mostly edge cases in state the previous round added, stop adding state.
   - Cut the feature to its smallest useful form, for example labelling the root span only, or drop it.

## Why This Matters

- **Each guard compounds.** It adds state, every piece of state invites the next edge case, and every edge case costs another review cycle and push.
- **Small features get expensive.** A small feature takes days, CI and release plumbing gets edited for no benefit, and the owner ends up steering details that a first look at the existing artifacts would have settled.
- **Short paths are lower risk.** They are usually the tried-and-true ones: a plain file read, a pattern a sibling package already uses, an artifact the release already produces.

## When to Apply

- Before recommending a design for any task sized small or medium.
- When a recommendation would change CI, release or build configuration.
- When a research lane's claim drives the design.
- When a review comes back with blockers about guards or state added in the previous round.
- When the owner asks a direct question mid-task.

## Examples

Before (#2431, about 100 lines): two candidate paths, `openSync`/`fstatSync`/`readSync` with a 64 KiB bound, a package-name check and a full SemVer 2.0.0 regex. It replaced an earlier build-time `define` and release `prepareCmd`.

After (#2431, shipped):

```ts
export function readActionVersion(url: URL = new URL("../package.json", import.meta.url)): string | undefined {
  try {
    const {version} = JSON.parse(readFileSync(url, "utf8")) as {readonly version?: unknown}
    return parseActionVersion(version) // plain X.Y.Z, and not 0.0.0
  } catch {
    return undefined
  }
}
```

On `main`, `0.0.0-development` fails the check, so no version is reported. On a release tag the real version is reported. The release workflows do not change.

Triage that keeps the owner in the loop (#2432, round 1). Of three blockers:

- Take the two that would give a wrong label or an unbounded key: a later step supplying the repository, and discovery starting before admission.
- Decline the third with a disposition: a stalled file close on a wedged filesystem, with a single process-wide slot already bounding it.

## Related

- [Handle non-blocking review concerns with judgment and batching](review-nbc-batch-discipline-2026-06-26.md): the same judgment, applied to non-blocking notes. This doc extends it to blocking findings and to the first design.
- [A check written from inside its own premise cannot fail](a-check-written-from-inside-its-own-premise-cannot-fail-2026-09-04.md): verifying against the wrong ref is the same trap as checking `main` for a release fact.
