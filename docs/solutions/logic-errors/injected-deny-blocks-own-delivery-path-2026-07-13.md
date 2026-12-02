---
title: An injected permission deny blocked the harness's own response-file delivery path
date: 2026-07-13
category: logic-errors
module: response-delivery
problem_type: logic_error
component: development_workflow
severity: high
symptoms:
  - "Consumer-repo PR reviews fail with 'file-read-failed — ENOENT' on the response file after the agent completes its review"
  - "The model reports its response-file write is blocked at the tool-permission layer (external_directory deny) while OS-level permissions allow the write"
  - "Run fails fail-closed; the review verdict appears in the agent transcript but is never delivered"
root_cause: logic_error
resolution_type: code_fix
tags:
  - security-composition
  - external-directory
  - permission-config
  - response-file
  - runner-temp
  - fail-closed
---

# An injected permission deny blocked the harness's own response-file delivery path

## Problem

Two security features composed into a self-block. First, the response-file delivery convention deliberately places the model's response file outside the checkout — `$RUNNER_TEMP/fro-bot-response/<runId>-<attempt>/<nonce>.md` — so a hostile checkout can never preseed or tamper with it. Second, the CI config builder injects an `external_directory` deny (a hardening measure that predates the file convention) into every consumer's OpenCode config. OpenCode's shell-command scanner and write/edit tools raise an `external_directory` permission ask for any external directory a command touches, so the flat deny blocked the model from writing to the exact path the harness later reads back.

First observed live on a consumer repo's PR review run: the model correctly diagnosed the permission-layer block (OS-writable, directory exists, tool-layer deny), recorded an undelivered verdict in its transcript, and finalize failed fail-closed with `file-read-failed` ENOENT.

## What Didn't Work

The failure was invisible in the repo that shipped the change — reviews on the harness's own repo succeeded, because per-repo `opencode-config` secrets differ and permission evaluation outcomes differed with them. CI green plus a passing self-review did not prove the delivery path worked across consumers.

Code review of the delivery feature did not catch the collision: the review evaluated the new feature's security in isolation. Nobody enumerated the existing denies the harness itself injects and checked the new out-of-boundary write requirement against them.

## Solution

The flat deny became an ordered rule list: `buildCIConfigV2` (`src/services/setup/ci-config-v2.ts`) builds it through `buildPermissionRulesV2({outsideEffect: 'deny', allowedExternalDirectories, …})` (`packages/runtime/src/agent/permission-rules-v2.ts`). The outside deny comes first and each harness-owned directory adds an allow after it:

```
{action: 'external_directory', resource: '*', effect: 'deny'}
{action: 'external_directory', resource: '<RUNNER_TEMP>/fro-bot-response/<runId>-<attempt>/*', effect: 'allow'}
```

At the tool-permission layer everything external stays denied except the harness-owned response and attachment areas and the other configured exception directories. This is OpenCode tool permission, not filesystem write confinement: it gates what the tools ask about, not what the OS lets the process write, and `external_directory` allows are not read-only, so a shell command can write to an allowed directory. OS-level isolation is a separate layer (the sandbox account of an `isolate-agent` run). Key mechanics, verified against the vendored OpenCode source:

- A config pattern's `*` compiles to regex `.*` and matches `/`, so a single pattern covers both the shell scanner's directory glob and the write tool's parent-directory glob.
- Permission evaluation is last-match-wins (`rules.findLast` in `evaluatePermissionV2`, `packages/runtime/src/agent/permission-gate-v2.ts`), so the `'*'` deny is deliberately placed *before* the specific allow.
- The `fro-bot-response` path segment is a shared exported constant (`RESPONSE_FILE_DIR_SEGMENT` in `packages/runtime/src/agent/response-file.ts`) used by both the path builder and the config builder, so the two cannot drift apart.
- If `RUNNER_TEMP` is unset, `buildCIConfigV2` skips only the exceptions derived from it: the response-file and attachment directories, their workspace-relative `edit` shadows, and the integration workdir. The exceptions configured independently (`agentTmpDirectory`, `agentOutputDirectories` and the bundled skills directories) are still applied, and the repo skills directory is applied only when supplied; the outside deny stays first.

## Why This Works

The trust argument is unchanged at the tool-permission layer: the tools still refuse every external directory except the configured exceptions, which include the nonce-named, run-scoped response directory the harness itself created and asserted empty. The workspace-preseed defense is untouched. The fail-closed delivery assertion still catches a missing file.

## Prevention

Security features compose. When a change gives the agent a new required capability across a boundary — here, write access outside the checkout — the review checklist must enumerate every existing deny or restriction the harness itself injects (permission config, env scrub allowlists, egress allowlists, file-system boundaries) and check the new requirement against each one. A feature that passes review in isolation can be dead-on-arrival against the system's own hardening.

A delivery-path change must also be proven on a consumer repo (or a simulated consumer config), not just the home repo — per-repo config secrets make permission outcomes repo-specific.

## Related

- [Treat a model-authored response file as untrusted input and bind posting to the trusted event context](../best-practices/response-file-is-untrusted-input-2026-07-11.md) — the delivery-path trust design this fix preserves.
- [A same-job phase split is not a security boundary](../best-practices/same-job-phase-split-not-a-security-boundary-2026-07-04.md) — a related lesson on where trust boundaries actually live.
