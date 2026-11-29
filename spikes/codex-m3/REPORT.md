# FlowGraph M3 — Codex integration Phase 0 report

Date: 2026-11-29
Codex: `codex-cli 0.172.0` (`rust-v0.172.0`, linux x86_64)
FlowGraph: 1.0.2
Host: isolated `CODEX_HOME`, local mock OpenAI Responses provider
Real Codex login/model used: **no** — no `~/.codex/auth.json` or API key was available in this environment.

## Decision

**Recommended M4 execution mode: Codex App Server dispatch.**

M4 should ship one execution mode, not both. Host-driven Codex (plugin + skill + MCP + `spawn_agent`
subagents) is **NO-GO as the reliable graph-driven execution mode**. It produces the best native UX and was proven to select real custom
roles, but it needs two agent files plus multiple lifecycle hooks, and it still has soft continuation
and incomplete native-termination/permission observation. Keep it as a UX experiment, not the M4
execution path.

**M3 status: Phase 0 capability gate passed for App Server mechanics; final M3 GO is withheld**
until a real-auth Codex run proves authentication reuse, real-model schema adherence, and approval
behavior. No workflow integration code was written.

## What was verified

| # | Capability | Result | Evidence |
|---|---|---|---|
| 1 | Codex plugin install from a local marketplace | PASS | `probe/evidence/plugin-install.json` |
| 2 | Plugin-bundled local stdio MCP server starts and is visible in a real Codex thread | PASS | `probe/evidence/plugin-install.json` |
| 3 | Actual `spawn_agent` schema without custom roles | PASS — no `agent_type` parameter | `probe/evidence/spawn-schema.json` |
| 4 | Actual `spawn_agent` schema with custom roles | PASS — `agent_type` appears with role text | `probe/evidence/spawn-schema.json` |
| 5 | Native custom role is genuinely selected, not just labelled | PASS — child uses role model and role developer instructions; rollout records `agent_role` | `probe/evidence/role-selection.json` |
| 6 | Subagents receive the parent’s MCP tools | PASS — child request contains `mcp__flowgraph` | `probe/evidence/role-selection.json` |
| 7 | `SubagentStart` / `SubagentStop` / `Stop` hook payloads | PASS, with terminal caveat | `probe/evidence/hooks.json` |
| 8 | App Server `thread/start` returns a thread id before the first turn | PASS | `probe/evidence/app-server.json` |
| 9 | App Server per-thread `developerInstructions` reach the model | PASS | `probe/evidence/app-server.json` |
| 10 | App Server `turn/start` sends `outputSchema` as strict JSON Schema | PASS | `probe/evidence/app-server.json` |
| 11 | App Server terminal `turn/completed` status | PASS — `completed` and `interrupted` | `probe/evidence/app-server.json` |
| 12 | `turn/interrupt` | PASS — turn ends `interrupted` | `probe/evidence/app-server.json` |
| 13 | `thread/resume` in the same and a new App Server process | PASS | `probe/evidence/app-server.json` |
| 14 | Real Codex authentication reuse | NOT TESTED — no login available | required M3 gate |
| 15 | Fail-closed assignment handoff negative tests | PASS (store only) | `probe/assignment-store.test.mjs`, `probe/NEGATIVE-CASES.md` |

## Source evidence (Codex `rust-v0.172.0`)

- `codex-rs/core/src/tools/spec_plan.rs` — `expose_agent_type: !turn_context.config.agent_roles.is_empty()`.
- `codex-rs/agent-roles/src/loader.rs` — `agent_roles` loads user-defined roles only.
- `codex-rs/core/src/agent/role.rs` — built-in roles; `worker` has no config file, `explorer.toml` is empty.
- `codex-rs/core-plugins/src/manifest.rs` — plugin manifest supports skills, MCP, hooks, apps; no `agents`.
- `codex-rs/codex-mcp/src/plugin_config.rs` — native plugin MCP commands use the session cwd, not the plugin root.
- `codex-rs/hooks/src/events/session_start.rs` — `SubagentStart` is context-injection-only; `continue:false` is ignored.
- `codex-rs/hooks/src/events/stop.rs` — `SubagentStop` payload and continuation decision.
- `codex-rs/hooks/src/events/interrupt.rs` — main-turn scope.
- Generated app-server schema from the 0.172.0 binary — `ThreadStartParams.developerInstructions`, `TurnStartParams.outputSchema`, `turn/interrupt`, `thread/resume`.

## Findings that drove the decision

### 1. Built-in `worker` / `explorer` are not genuine role profiles

Codex 0.172.0 exposes `agent_type` only when the user has at least one **configured** agent role:

```rust
// codex-rs/core/src/tools/spec_plan.rs
expose_agent_type: !turn_context.config.agent_roles.is_empty(),
```

`config.agent_roles` is populated from user configuration and `.codex/agents/*.toml`, not from the
built-in roles. With no custom roles, the captured `spawn_agent` schema had **no `agent_type` field**.
With custom roles it appeared and listed:

- `flowgraph_developer` / `flowgraph_reviewer` (custom)
- `default`
- `explorer` — its built-in `explorer.toml` asset is **empty**
- `worker` — no role config file and no developer instructions

The built-ins are selection labels, not distinct instruction profiles. A single plugin install with
no agent files therefore cannot execute Developer and Reviewer as genuinely different roles.

### 2. Custom roles are genuinely applied

A Codex 0.172.0 `codex exec` host run with the local mock provider and a `spawn_agent` call using
`agent_type: "flowgraph_developer"` produced a child request with:

- `model: "role-model-developer"` (the role’s configured model)
- the role’s `developer_instructions` including a unique proof phrase
- a child rollout session with `agent_role: "flowgraph_developer"` and `parent_thread_id`
- the parent’s MCP tool namespace `mcp__flowgraph` visible to the child

This proves the host selected the role; it is not just a prompt label. The cost is that Codex
0.172.0 plugins have no `agents` field, so the two role TOMLs must be installed outside the plugin.

### 3. A valid report is not native termination

The FlowGraph runner only completes a step when `inspect()` returns `succeeded` **and** a persisted
report exists. In host-driven Codex, a `flowgraph_report` MCP call proves only that the report tool
was called. It does not prove the subagent stopped.

`SubagentStop` is the native terminal signal, but it fired only when the child finished naturally and
the parent waited for it. In a run where the parent did not `wait_agent` and the child was
aborted/closed, `SubagentStart` and `Stop` fired but `SubagentStop` did **not**. A host-driven adapter
must therefore:

- keep `inspect()` in `running` after a report until `SubagentStop` is observed;
- block/`unknown` if `SubagentStop` never arrives;
- never advance on a report alone.

This is implementable with a hook, but it is an extra lifecycle dependency.

### 4. Hooks are signals, not a boundary

Source and live payloads confirm:

- `SubagentStart` is context-injection-only; `continue: false` does not stop the subagent.
- `Interrupt` is scoped to the main turn; it does not run for subagents.
- `SubagentStop` supports `decision: "block"` and provides `agent_id`, `agent_type`,
  `agent_transcript_path`, and `last_assistant_message`.
- `Stop` supports a continuation prompt via `decision: "block"`.
- Hook failures or skipped hooks cannot be treated as approval or authorization.

These are useful lifecycle signals for a prototype, but they cannot be the security or correctness
boundary. FlowGraph must continue to own report validation, permitted outcomes, and transitions.

### 5. Host-driven needs substantial machinery

Minimum to satisfy the existing `HarnessAdapter` semantics with host-driven Codex:

1. Plugin with skill + MCP (one install).
2. Two custom agent TOMLs (plugin cannot bundle them).
3. `SubagentStart` for admission evidence.
4. `SubagentStop` for native terminal evidence; block when absent.
5. `PermissionRequest` or equivalent for permission observation; otherwise `pendingPermissions`
   must return `unknown`, which blocks every run.
6. A persisted assignment/token handoff with bounded waiting, idempotency, and fail-closed restart.
7. Hook trust review for the user; hooks make the plugin ineligible for the public plugin directory.

That is more installation and lifecycle surface than App Server, and it still does not give a
deterministic host loop. The spike’s `assignment-store.test.mjs` proves the minimum handoff can be
made fail-closed, but it also shows the extra state machine a host-driven adapter would own. It is not
wired to FlowGraph and is not a recommendation to build it.

### 6. App Server provides the required guarantees directly

A Codex 0.172.0 app-server host with the mock provider proved:

- `thread/start` returns a thread id before the first turn.
- Per-thread `developerInstructions` are sent to the model; the probe created a Developer thread and a
  Reviewer thread, and the captured requests contained each proof phrase. No agent files are needed.
- `turn/start` sends `outputSchema` as `text.format = { type: "json_schema", strict: true, ... }`.
- `turn/completed` reports `completed`, `failed`, or `interrupted`.
- `turn/interrupt` ends the turn as `interrupted`.
- `thread/resume` works in the same process and after starting a new app-server process; a later turn
  completes.
- The child app-server uses the same `CODEX_HOME`; with a real login it inherits the user’s Codex
  authentication and configuration. This last point still needs the real-auth run.

### 7. Packaging constraints

- Plugin manifests support `skills`, `mcpServers`, `hooks`, `apps`, and commands; they do **not**
  support `agents` in 0.172.0.
- Plugin-native local stdio MCP servers do not resolve `command`/`args` relative to the plugin root;
  relative commands use the session cwd. The probe used an absolute path. A published plugin needs an
  installed bin / `npx` command or another packaging mechanism.
- Plugins containing lifecycle hooks are not eligible for the public plugin directory and need a
  manual install plus hook trust review. App Server needs neither.
- Only a **local** marketplace install was executed. A public Git marketplace/public-directory
  install remains untested; the manifest and path findings above come from the 0.172.0 source/docs.

## Host-driven vs App Server

| Dimension | Host-driven plugin + subagents | App Server dispatch |
|---|---|---|
| Native UX | Best: subagents visible in `/agents` | Medium: child app-server threads are native Codex threads, but they live in a separate app-server process and are not automatically the main session’s `/agents` subagents |
| Genuine Developer/Reviewer roles | Requires two `.codex/agents/*.toml` files; built-ins are labels | Per-thread `developerInstructions`; no files |
| Admission proof | `SubagentStart` hook; otherwise coordinator-reported | `turn/start` returns a turn id |
| Terminal proof | `SubagentStop` hook; absent on abort/close → block | `turn/completed` status |
| Interrupt | Main turn only; subagents not covered by `Interrupt` | `turn/interrupt` per turn |
| Permissions | Needs an approval hook; otherwise `unknown` blocks | Approval requests are protocol events; static host policy; unknown after restart |
| Structured result | MCP `flowgraph_report` + Zod; report is not terminal | `outputSchema` + parse + Zod |
| Automatic continuation | Main model loop; optional `Stop` hook; soft | Host code loop; deterministic |
| Installation steps | Plugin + 2 agent files + 3 hook events + trust review + MCP bin | Plugin + MCP bin; no agent files/hooks |
| Maintenance surfaces | Plugin, skill, MCP, hooks, custom agents, subagents | Plugin, skill, MCP, app-server protocol |
| Auth/config | Same Codex process | Child app-server with same `CODEX_HOME` |
| Public distribution | Hooks disqualify public directory; agents not bundleable | No hooks/agents; still a local stdio MCP packaging constraint |

## Minimum host integration contract

For the recommended App Server mode:

1. **Invoke** a named workflow and objective from the normal Codex session via a skill/MCP tool.
2. **Create or resume** a native Codex thread with `cwd`, model/provider, and per-node
   `developerInstructions`.
3. **Start a turn** with the node prompt and the generated `NodeResultJsonSchema` as `outputSchema`.
4. **Observe** `turn/completed` terminal status (`completed`, `failed`, `interrupted`); collect the
   final agent message and validate it with `NodeResultSchema`.
5. **Interrupt** an in-flight turn with `turn/interrupt`; map `interrupted` to a conservative block.
6. **Handle approvals** via app-server server requests or a static deny policy; never auto-approve;
   return `unknown`/block when approval state cannot be proven after restart.
7. **Persist** thread ids and turn ids for restart; use `thread/resume` and `thread/read`.
8. **Inherit auth/config** from `CODEX_HOME`; no separate credential store.
9. **Keep FlowGraph authoritative**: the host returns a result; FlowGraph chooses the next node.
   The host never receives a next-node choice.

### Capability values for the recommended adapter

These are the only values supported by this Phase 0 evidence. Anything not proven stays false.

| Capability | Value | Reason |
|---|---|---|
| `agents.discovery` | `configured` | Per-thread `developerInstructions`; no native agent catalog is exposed to this client. |
| `sessions.runScope` | `false` | No grouping/root session is required or proven. |
| `sessions.adoptLegacyRuns` | `false` | Only OpenCode may adopt pre-identity runs. |
| `results.mechanism` | `structured_output` | `turn/start` `outputSchema` was captured as strict JSON Schema. |
| `results.corrections` | `false` | A correction turn is possible but not yet proven; do not claim it before testing. |
| `permissions.survivesRestart` | `false` | App-server approvals are connection-bound; pending approvals are not queryable after restart. |
| `permissions.approval` | `none` | M4 uses a static host policy with no interactive approval surface; a request must block, never auto-approve. Change to `host` only when an approval surface exists. |
| `security.nativePermissions` | `true` | Codex sandbox/approval model is present. |
| `security.protectedPaths` | `none` | No FlowGraph-enforced path hook was implemented; native sandbox is not a FlowGraph hook claim. |
| `security.backgroundWork` | `unobservable` | Child threads and commands can outlive the node. |
| `usage.tokens` / `usage.cost` | `false` | Not implemented. |
| `audit` | `false` | Not implemented. |

## Installation and invocation design

- **Install:** `codex plugin marketplace add <flowgraph-marketplace>` then
  `codex plugin add flowgraph@<marketplace>`. The plugin contains the skill and local MCP server.
  No agent files and no hooks.
- **MCP server:** ship it as a package bin / `npx` command; do not rely on a plugin-relative path in
  `.mcp.json` (not resolved by Codex 0.172.0).
- **Invoke:** `$flowgraph run <workflow> "<objective>"` or natural language. The MCP server starts a
  child `codex app-server`, creates Developer/Reviewer threads with developer instructions, and drives
  turns with `outputSchema`.
- **Observe:** `flowgraph_status` shows run/node/blocker; `flowgraph_cancel` maps to
  `turn/interrupt`. The main session shows the orchestration tool call and final result.
- **Auth:** the child app-server uses the user’s existing `CODEX_HOME` login and config. No API keys
  are read or stored by the plugin.
- **UX cost:** child threads are not the main session’s `/agents` subagents. A future host could
  surface them; this is the main reason to keep the host-driven UX experiment alive.

## Negative tests required before any M4 claim

These are adapter/acceptance tests for the next phase; they were not run against FlowGraph because no
workflow integration exists yet. The spike-local handoff store passes the corresponding state-level
tests in `probe/assignment-store.test.mjs`; see `probe/NEGATIVE-CASES.md`.

| Case | Required behavior |
|---|---|
| Report before native terminal | `inspect` stays `running`; no transition; block if terminal never arrives |
| Dispatch reported but admission unconfirmed | Do not treat coordinator ack as native admission; block/fail |
| MCP restart with offered/unacknowledged assignment | Mark unknown; block; do not re-offer or re-prompt |
| Late report after interruption | Reject; no new step; no transition |
| Duplicate or stale assignment token | Reject; idempotent only for the exact active token |
| App Server turn completed without valid `outputSchema` output | No report; correction or failure per FlowGraph policy |
| App Server restart with an in-flight turn | `unknown`/block; never auto-retry |
| App Server approval after restart | `unknown`; block; never assume none |

## GO / NO-GO

### Host-driven plugin + subagents

**NO-GO for reliable M4 execution.**

What works: plugin install, MCP visibility, genuine custom-role selection, subagent MCP inheritance,
native hook payloads.

What fails the bar: requires two manually installed agent files plus multiple hooks; continuation is
model-driven; native terminal observation is missing on abort/close; permission observation requires
another hook; installation and trust surface are larger than App Server.

### App Server dispatch

**GO for M4, conditional on the real-auth gate.**

What works: one-plugin installation, no agent files, no hooks, deterministic admission/terminal/
interrupt, per-thread profiles, structured output, cross-process resume.

Remaining costs: child app-server threads are not the main session’s `/agents` subagents; a JSON-RPC
client and approval policy are required; pending approvals are unknown after restart and must block.

### M3

**Not yet signed off.** Phase 0 host mechanics are proven with the mock provider. The final M3 gate is
one real Codex session using an existing login and a real model, exercising the app-server path end to
end. If that fails auth reuse or schema adherence, M3 is NO-GO and M4 should not start.

## Reproduction

See `probe/README.md`. All probe code is under `spikes/codex-m3/`; no production code was changed.
