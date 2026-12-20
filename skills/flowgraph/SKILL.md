---
name: flowgraph
description: Discover, run, and supervise FlowGraph workflows in the current project.
---

# FlowGraph workflows

Choose the integration from the tools exposed in this session before acting.
If `flowgraph_list` is available, use the MCP instructions below. If the
FlowGraph MCP tools are not available, follow [CLI mode](references/cli.md).
Do not call an MCP tool just to test whether MCP works. A server that is present
but fails a permission or policy check is not permission to bypass that policy
through the terminal; use CLI mode only when it is an allowed alternative.

## MCP mode

Use the FlowGraph tools for workflow discovery and supervision. Never use FlowGraph orchestration tools from inside a workflow node session; node work reports only through `flowgraph_report`.

Workflow definitions are reusable across supported harnesses and normally live directly in `.flowgraph/`. Summarize any directory warning returned by discovery; FlowGraph uses one directory at a time and never moves definitions for the user.

- Start with `flowgraph_list` to find workflows and configured agent profiles. If setup is needed, explain that it creates only missing starter files and ask before calling `flowgraph_setup`.
- If a workflow needs an agent that is not configured, name the missing profile and explain that it belongs in `.github/agents/<name>.agent.md` for Copilot or `.codex/agents/<name>.toml` for Codex.
- In the Copilot plugin, use `flowgraph_validate` to check a workflow against configured agents before starting it. In Codex, confirm the chosen workflow exists and its configured agents are available, explaining missing agents directly.
- Start with `flowgraph_run`. Generate a fresh request ID for each distinct request and keep the returned run ID for tool calls.
- In the Copilot plugin, use `flowgraph_runs` to list runs in this project workspace. In either host, use `flowgraph_status` to inspect progress, blockers, pending permissions, and terminal results. In Codex, call `flowgraph_graph` after starting a run and tell the user that the FlowGraph tab beside the conversation shows the live graph; do not claim that calling the tool focused or opened the tab. In Copilot, call `flowgraph_graph` when the user wants the workflow view: when the client supports MCP Apps it renders the inline panel, and the panel offers controls only when the host negotiates them. If inline rendering or controls are unavailable, summarize the text diagram and tell the user to use the `flowgraph_*` chat commands. Never call the app-only `flowgraph_app_*` panel tools yourself and never claim the panel opened, focused, or showed controls it did not.
- Report the workflow name, progress, and results in plain language. Keep run and session IDs internal to tool calls. Stop once the run reaches a terminal or blocked state.
- If a workflow fails or blocks, report its actual status, failure, or blocker and the next action. Do not implement, repair, or finish the workflow's development work yourself, and do not retry it outside the workflow.
- When a workflow completes, report its actual structured result. Do not continue the same development objective in the parent conversation after FlowGraph has finished it.
- Use `flowgraph_pause`, `flowgraph_resume`, and `flowgraph_cancel` with the current revision from status. Ambiguous retries require explicit confirmation.
- For a human workflow step, ask the user through the native choice prompt and accept only a declared outcome. Never choose for them; if a verified choice is unavailable, leave the run blocked. In the Copilot panel, a human step can instead be answered from the panel only when the host negotiates app tool calls; otherwise use the chat command and an explicit choice prompt.
- In the Copilot plugin, for a pending native permission request, use `flowgraph_permission` only after explicit user confirmation and only for one-shot approve-once or reject. Managed, elevated, sandbox-bypass, or persistent approvals are never offered. In Codex, if a permission cannot be presented for approval, leave the run blocked and explain that the user must review it in Codex; never approve or retry it automatically. If the request cannot be resolved in this client or another controller owns the run, leave it blocked and explain what the user needs to do.
- Never claim a run is complete until status reports `completed`. A run owned by another controller is read-only here; reads show persisted state and controls fail with an ownership error.

Keep the user-facing explanation about workflows, agents, progress, and results. Do not expose native session identifiers or implementation details.

## CLI mode

When the FlowGraph MCP tools are unavailable, read and follow
[CLI mode](references/cli.md). The skill only guides the CLI; the CLI owns
discovery, validation, execution, state, recovery, decisions, permissions, and
inspection.
