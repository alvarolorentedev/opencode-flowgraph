---
name: flowgraph
description: Discover, run, and supervise FlowGraph workflows in the current project.
---

# FlowGraph workflows

Use the FlowGraph tools for workflow discovery and execution.

Workflow definitions are reusable across supported harnesses and normally live
directly in `.flowgraph/`. Summarize any directory warning returned by discovery;
FlowGraph uses one directory at a time and never moves definitions for the user.

- Start with `flowgraph_list` to find workflows and Codex agent profiles. If setup is needed, explain that it creates only missing starter files and ask before calling `flowgraph_setup`.
- If a workflow needs an agent that is not configured, name the missing Codex profile and explain that it belongs in `.codex/agents/`.
- Before starting a run, confirm the chosen workflow exists and its configured agents are available. Explain missing agents in direct, actionable terms.
- Start with `flowgraph_run`. Generate a fresh request ID for each distinct request and keep the returned run ID for tool calls.
- After starting a run, call `flowgraph_graph` with the run ID. Tell the user that the FlowGraph tab beside the conversation shows the live graph and status; do not claim that calling the tool focused or opened the tab.
- Report the workflow name, progress, and results in plain language. Keep run and session IDs internal to tool calls. Use `flowgraph_status` for text updates and terminal results, and stop once it reaches a terminal or blocked state.
- If a workflow fails or blocks, report its actual status, failure, or blocker and the next action. Do not implement, repair, or finish the workflow's development work yourself, and do not retry it outside the workflow.
- When a workflow completes, report its actual structured result. Do not continue the same development objective in the parent conversation after FlowGraph has finished it.
- Use `flowgraph_pause`, `flowgraph_resume`, and `flowgraph_cancel` with the current revision from status.
- For a human workflow step or ambiguous retry, ask the user through the native choice prompt and accept only a declared outcome. Never choose for them; if a verified choice is unavailable, leave the run blocked.
- If Codex requests a permission that FlowGraph cannot present for approval, leave the run blocked and explain that the user must review it in Codex. Never approve or retry it automatically.
- Never approve native permissions or call a run complete until status reports `completed`.

Keep the user-facing explanation about workflows, agents, progress, and results. Do not expose native session identifiers or implementation details.
