# Phase 0 probe

These probes verify Codex host capabilities, not a FlowGraph adapter. They use a local
OpenAI-compatible mock provider, so no Codex login, API key, or paid model call is needed.

## Requirements

- Codex CLI **0.172.0** (`CODEX_BIN=/path/to/codex`)
- Node.js 18+
- Linux/macOS shell

All probe state is isolated under `/tmp/opencode/flowgraph-codex-probe` (override with
`PROBE_ROOT`). The real `~/.codex` is not used. The probe plugin is installed only into the
isolated `CODEX_HOME`.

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
```

The probes write summarized evidence to `spikes/codex-m3/probe/evidence/`.

## What each probe proves

| Script | Evidence |
|---|---|
| `role-probe.mjs` | Without custom roles, `spawn_agent` has no `agent_type`. With two custom TOMLs, `agent_type` appears; a real child uses the role model, role developer instructions, and the parent plugin MCP tools. |
| `plugin-install-probe.mjs` | `codex plugin marketplace add` + `codex plugin add` install a plugin with a bundled stdio MCP server; Codex starts it and exposes `flowgraph_probe` in a thread. |
| `hooks-probe.mjs` | Real `SubagentStart`, `SubagentStop`, and `Stop` payloads, including `agent_id`, `agent_type`, and `last_assistant_message`. |
| `app-server-probe.mjs` | Thread id before the first turn, per-thread developer instructions, `outputSchema` transport, `completed`/`interrupted` terminal status, and same-process plus cross-process `thread/resume`. |
| `assignment-store.test.mjs` | Report is not terminal; coordinator acknowledgement is not native admission; restart/offered, late report, duplicate/stale token, and expiry all fail closed. |

## Important limitations

- The mock provider is **not a model**. These probes prove Codex host mechanics and schema transport,
  not real-model instruction following or output-schema adherence.
- No real Codex authentication was available. Auth/config reuse is still an M3 gate.
- The probe plugin rewrites `.mcp.json` with an absolute server path. Codex 0.172.0 does not resolve
  a plugin-relative MCP command from the plugin root; a published plugin needs an installed bin/npx
  command or another portable mechanism.
- `hooks-probe.mjs` uses `--dangerously-bypass-hook-trust` for automation. A real installation must
  review and trust hooks in `/hooks`.
- The assignment store is spike-local and is not wired to FlowGraph. It documents the minimum
  fail-closed host-driven handoff; the M3 recommendation is App Server instead.
