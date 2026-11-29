# Codex M3 probes

The Phase 0 probes verify Codex host capabilities with a local OpenAI-compatible mock provider. The
real-auth and workflow gates use the existing Codex login/configuration and make real model calls.
The workflow gate includes a spike-only `HarnessAdapter`; it is not a production FlowGraph adapter and
does not create or copy credentials.

## Requirements

- Codex CLI **0.171.0+** (`CODEX_BIN=/path/to/codex`); Phase 0 used 0.172.0 and the real-auth gate used 0.171.0
- Node.js 18+
- Bun (real-auth and workflow gates, to import the exported TypeScript runtime/schema directly)
- Linux/macOS shell

Phase 0 probe state is isolated under `/tmp/opencode/flowgraph-codex-probe` (override with
`PROBE_ROOT`); its plugin is installed only into an isolated `CODEX_HOME`. The real-auth and workflow
gates intentionally inherit the default or environment-provided `CODEX_HOME`. The workflow project is
a fresh temporary directory and is removed after its evidence is saved.

## Run

```sh
cd /path/to/opencode-flowgraph

# 1. spawn schema and native role selection
CODEX_BIN=/path/to/codex node spikes/codex-m3/probe/role-probe.mjs

# 2. local plugin install + plugin MCP visibility
CODEX_BIN=/path/to/codex node spikes/codex-m3/probe/plugin-install-probe.mjs

# 3. lifecycle hook payloads
CODEX_BIN=/path/to/codex node spikes/codex-m3/probe/hooks-probe.mjs

# 4. App Server thread/turn/outputSchema/interrupt/resume
CODEX_BIN=/path/to/codex node spikes/codex-m3/probe/app-server-probe.mjs

# 5. fail-closed assignment handoff negative tests
node --test spikes/codex-m3/probe/assignment-store.test.mjs

# 6. real-auth M3 gate (uses the existing login/config and makes real model calls)
bun spikes/codex-m3/probe/real-auth-probe.mjs

# 7. full routed workflow through createFlowgraphRuntime (real model, temporary project)
bun spikes/codex-m3/probe/workflow-probe.mjs

# 8. failure/recovery gate (real App Server plus labeled fault injection)
bun spikes/codex-m3/probe/recovery-probe.mjs
```

The Phase 0 probes write summarized evidence to `spikes/codex-m3/probe/evidence/`. The real-auth gate
writes sanitized evidence to `spikes/codex-m3/evidence/`; the workflow gate writes to
`spikes/codex-m3/evidence/workflow/`; the failure/recovery gate writes to
`spikes/codex-m3/evidence/recovery/`. Real gates exit non-zero on any failed check. Set
`RECOVERY_ONLY=interrupt,approval-unknown` to run a subset while debugging.

## What each probe proves

| Script | Evidence |
|---|---|
| `role-probe.mjs` | Without custom roles, `spawn_agent` has no `agent_type`. With two custom TOMLs, `agent_type` appears; a real child uses the role model, role developer instructions, and the parent plugin MCP tools. |
| `plugin-install-probe.mjs` | `codex plugin marketplace add` + `codex plugin add` install a plugin with a bundled stdio MCP server; Codex starts it and exposes `flowgraph_probe` in a thread. |
| `hooks-probe.mjs` | Real `SubagentStart`, `SubagentStop`, and `Stop` payloads, including `agent_id`, `agent_type`, and `last_assistant_message`. |
| `app-server-probe.mjs` | Thread id before the first turn, per-thread developer instructions, `outputSchema` transport, `completed`/`interrupted` terminal status, and same-process plus cross-process `thread/resume`. |
| `assignment-store.test.mjs` | Report is not terminal; coordinator acknowledgement is not native admission; restart/offered, late report, duplicate/stale token, and expiry all fail closed. |
| `real-auth-probe.mjs` | Existing ChatGPT login/config reuse, real Developer/Reviewer turns with distinct native instructions, actual exported `NodeResultJsonSchema`, `NodeResultSchema` validation, native terminal events, and explicit approval decline with no canary side effect. |
| `workflow-probe.mjs` | Full `createFlowgraphRuntime` workflow with a spike `HarnessAdapter`, native Codex shell execution, FlowGraph-selected review loop, per-node thread/turn identity, post-terminal `ReportIntake` persistence, and exact final repository contents. |
| `recovery-probe.mjs` | Native interruption without retry, active/completed App Server restart behavior, invalid structured output, duplicate/conflicting report canonicality, and fail-closed unknown approval state. Real execution and injected/simulated cases are labeled per scenario. |

## Important limitations

- The Phase 0 mock provider is **not a model**. Those probes prove Codex host mechanics and schema
  transport, not real-model instruction following or output-schema adherence. The separate real-auth
  gate covers the latter and passed.
- The real-auth gate inherits the default or environment-provided `CODEX_HOME`; it never reads or
  writes `auth.json`. Role turns inherit the existing approval/sandbox settings. Only its dedicated
  approval test overrides the thread to `on-request` + `workspace-write`, explicitly declines the
  request, and verifies the canary file is absent.
- The probe plugin rewrites `.mcp.json` with an absolute server path. Codex 0.172.0 does not resolve
  a plugin-relative MCP command from the plugin root; a published plugin needs an installed bin/npx
  command or another portable mechanism.
- `hooks-probe.mjs` uses `--dangerously-bypass-hook-trust` for automation. A real installation must
  review and trust hooks in `/hooks`.
- The assignment store is spike-local and is not wired to FlowGraph. It documents the minimum
  fail-closed host-driven handoff; the M3 recommendation is App Server instead.
- The workflow adapter is single-process and uses ephemeral native threads. It does not implement
  automatic restart recovery, a production plugin, MCP packaging, or M4. Workflow turns use
  per-thread `workspace-write` sandboxing inside a temporary project; the approval test deliberately
  uses `read-only` to force a native approval request.
- The recovery gate uses real Codex execution for interruption, restart, invalid-output, and approval
  scenarios. SIGKILL, result corruption, and duplicate/conflicting submissions are explicitly labeled
  fault injection; the direct ReportIntake case is simulated and makes no model call.
