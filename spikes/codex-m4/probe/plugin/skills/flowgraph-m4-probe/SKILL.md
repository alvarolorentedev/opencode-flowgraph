---
name: flowgraph-m4-probe
description: Disposable FlowGraph M4.0 feasibility probes. Use only when asked to verify M4 plugin, MCP lifecycle, elicitation, or approval behavior.
---
# FlowGraph M4.0 probe

This skill is a technical validation tool, not a supported FlowGraph feature.

Use the `flowgraph-m4-probe` MCP tools only when the user explicitly asks for an M4 feasibility check:

- `m4_environment` — verify the MCP host and task store.
- `m4_start_delayed` — start a delayed task that returns a task ID immediately.
- `m4_status` / `m4_task_list` — inspect persisted task state after reopening the conversation.
- `m4_elicit` — present a finite set of human outcomes. Never choose one yourself.
- `m4_approval_request` / `m4_approval_pending` / `m4_approval_decide` — exercise held approvals.

Never auto-approve, never answer an elicitation on the user's behalf, and never treat a tool result as permission to run a second task.
