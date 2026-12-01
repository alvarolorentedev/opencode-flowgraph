# M4.0 gate status

Date: 2026-11-30
Source baseline: `74da41f9047dd4f905aacfc110874b295fd2e678` plus this working tree
Environment: Linux (`node 18.19.1`, `bun 1.4.5`); no Codex CLI, Codex Desktop, macOS, or paired mobile Remote device is available.

This document separates **M4.0A probe preparation and local testing** from
**M4.0B real macOS Desktop and mobile validation**. Completing M4.0A does not
complete M4.0B and authorizes no production Codex adapter support claim.

## Status vocabulary

- **PASS** — the named environment and check were executed and met the criterion.
- **FAIL** — the check ran and did not meet the criterion.
- **BLOCKED** — a required external environment or capability is unavailable.
- **NOT RUN** — prepared but not executed in the required environment.
- **OBSERVED** — evidence was recorded without claiming that a gate passed.

A local or mocked PASS never passes a real Codex, Desktop, or mobile gate.

## M4.0A — executable probe preparation

Probe package: [`spikes/codex-m4/`](../../spikes/codex-m4/README.md)
Local verification entry point:

```sh
node spikes/codex-m4/probe/verify.mjs
```

| Probe | Preparation | Local / mock | Real Codex | Desktop | Mobile |
|---|---|---|---|---|---|
| B1 plugin install, skill, MCP startup, environment | PASS | BLOCKED — no Codex executable; plugin staging and static checks pass | NOT RUN | NOT RUN | NOT RUN |
| B2 MCP lifecycle and delayed execution | PASS | PASS — delayed task, persistence, host termination, new-host read | NOT RUN | NOT RUN | NOT RUN |
| B3 persistent native threads and recovery | PASS | NOT RUN — requires Codex App Server; append-counter and MCP-host-owned probe prepared | NOT RUN | NOT RUN | NOT RUN |
| B4 MCP elicitation and delayed human choice | PASS | PASS — local explicit selection; no auto-selection | NOT RUN | NOT RUN | NOT RUN |
| B5 native approval bridge | PASS | PASS for invalid/duplicate/expired decisions, human elicitation, file-change and permission-subset logic; native bridge NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| B6 `disabledPluginIds` child isolation and authorized host | PASS | NOT RUN — requires real Codex; tool invisibility alone cannot pass this gate | NOT RUN | NOT RUN | NOT RUN |
| B7 protected-path `PreToolUse` hook | PASS | PASS for hook script allow/deny/error; real hook loading NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| B8 experimental background terminals | PASS | NOT RUN — requires real Codex | NOT RUN | NOT RUN | NOT RUN |
| B9 multiple MCP host instances | PASS | PASS — two MCP processes, shared task state, ownership and decisions | NOT RUN | NOT RUN | NOT RUN |

Local evidence is under `spikes/codex-m4/evidence/` and is disposable. It is not
packed into the npm artifact; `scripts/verify-pack.mjs` asserts that `spikes/`
is absent.

### Known M4.0A limitations

- B3–B8 are executable but were not run here because the required Codex binary,
  macOS Desktop host, and mobile device are unavailable. Their status is
  **NOT RUN**, not a pass.
- B2/B4 local tests prove MCP host and local client mechanics. They do not prove
  that a Desktop chat turn can end while work continues, or that Desktop/mobile
  render elicitation.
- B3 uses a non-idempotent append counter and an MCP-host-owned child for host
  termination. Terminal reconciliation is distinguished from active-turn
  recovery; the latter is not claimed without evidence.
- B5's local checks prove invalid-decision rejection, human-elicited decisions,
  file-change requests and permission subsets. The native approval response
  schema for the pinned protocol still requires real validation. Model-supplied
  decision arguments never authorize native execution.
- B6 sends `disabledPluginIds` on initial and correction turns and checks native
  tool/command evidence. It cannot pass on model self-report or tool invisibility
  alone. It will report a **P0 feasibility blocker** unless an enforceable
  authorized-host boundary is demonstrated.
- B7 hook loading and trust remain fail-closed questions. No stronger protection
  than the observed behavior may be claimed; the approved classification stays
  `best_effort` or `none`.
- B8 may report that the pinned build does not expose the probed experimental
  methods. That is not universal background-work detection.
- B9 proves local process sharing, not Desktop's actual per-conversation process
  creation.

## M4.0B — real macOS Desktop and mobile validation

Status: **BLOCKED / awaiting manual validation.** No Desktop or mobile evidence
has been created.

The guided procedure is in
[`spikes/codex-m4/README.md`](../../spikes/codex-m4/README.md#m40b-guided-macos-desktop-and-mobile-validation).

| Gate | Probe preparation | Mock / local | Real Codex | Desktop | Mobile |
|---|---|---|---|---|---|
| Desktop plugin discovery, skill, MCP startup | PASS | BLOCKED | NOT RUN | NOT RUN | NOT RUN |
| `flowgraph`/probe task continues after main conversation turn ends | PASS | PASS locally | NOT RUN | NOT RUN | NOT RUN |
| Reopen/close conversation and new conversation for same project | PASS | PASS locally for MCP host | NOT RUN | NOT RUN | NOT RUN |
| MCP elicitation immediate/delayed/dismiss/timeout | PASS | PASS locally for protocol | NOT RUN | NOT RUN | NOT RUN |
| Delayed native approval after originating turn | PASS | NOT RUN for native bridge | NOT RUN | NOT RUN | NOT RUN |
| `disabledPluginIds` child isolation on real Codex | PASS | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| Protected-path hook in child App Server threads | PASS | PASS for hook script | NOT RUN | NOT RUN | NOT RUN |
| Child App Server termination/restart | PASS | NOT RUN | NOT RUN | NOT RUN | NOT RUN |
| MCP host termination/restart | PASS | PASS locally | NOT RUN | NOT RUN | NOT RUN |
| Two Desktop conversations / multiple MCP hosts | PASS | PASS locally | NOT RUN | NOT RUN | NOT RUN |

No blocked or skipped gate is counted as passed.

## Preserved M3 evidence

The M3 spike (`spikes/codex-m3/REPORT.md`) remains valid for its original version
boundary: Phase 0 used `codex-cli 0.172.0` with a mock provider, and the M3
real-auth gate used `codex-cli 0.171.0` on macOS arm64 with the existing ChatGPT
login and `gpt-6-luna`. It records App Server mechanics, real structured output,
native terminal events, interruption, a Developer/Reviewer loop, and prior
fail-closed recovery. It does not pass any M4.0 Desktop or mobile gate and its
version boundary does not transfer automatically to the pinned M4 version.

## Completion instructions for the project owner

Prerequisites:

- macOS with Codex Desktop and the pinned Codex CLI version;
- an existing ChatGPT login visible to Codex (the probes never read or copy
  credentials);
- a paired iOS or Android device for the mobile gates;
- Node.js 18+ and this checkout.

Run, in order:

```sh
node spikes/codex-m4/probe/setup.mjs
node spikes/codex-m4/probe/verify.mjs
```

Then follow the exact Desktop/mobile steps in
[`spikes/codex-m4/README.md`](../../spikes/codex-m4/README.md#m40b-guided-macos-desktop-and-mobile-validation).
Record:

- macOS, Codex Desktop, Codex CLI, Node, and probe versions;
- plugin install source and package/plugin checksum;
- protocol schema digest when the pinned CLI can generate it;
- Desktop screenshots or recording for discovery, skill, MCP tool, delayed
  status, elicitation, and approval;
- mobile recording for supervision, elicitation, and approval;
- MCP host and child App Server termination/restart evidence;
- child isolation evidence including direct shell invocation attempts;
- hook loading and protected-path evidence;
- two-conversation ownership evidence.

Run `node spikes/codex-m4/probe/verify.mjs --status` after each probe. Evidence
must not contain authentication material. Do not copy `auth.json` or tokens.

Production Codex implementation that depends on a failed or unrun gate remains
blocked until that exact real-environment gate passes.
