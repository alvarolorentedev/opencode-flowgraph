---
name: flowgraph-setup
description: Welcome users to FlowGraph and guide first-run workflow setup.
---

# Get started with FlowGraph

If `flowgraph_list` is available, use the MCP steps below. If the FlowGraph MCP
tools are not available, follow [CLI mode](../flowgraph/references/cli.md) for
discovery, authorized setup, and validation, then continue with the workflow
work. Do not call an MCP tool just to test availability or move to the CLI after
a policy denial.

## MCP mode

1. Call `flowgraph_list` to discover workflows and configured agent profiles in the open project.
2. If a workflow is missing, explain that setup creates only missing starter files in the resolved workflow directory (normally `.flowgraph/`) and the harness agent directory (`.github/agents/*.agent.md` in Copilot or `.codex/agents/*.toml` in Codex), and ask before creating them. Then call `flowgraph_setup` and `flowgraph_list` again.
3. If discovery includes a directory warning, explain which single directory FlowGraph selected and that definitions in other directories are ignored until the user moves them. Never move or delete workflow files automatically.
4. If a workflow refers to a missing agent, explain which profile is missing and where it belongs: `.github/agents/<name>.agent.md` for Copilot or `.codex/agents/<name>.toml` for Codex.
5. In the Copilot plugin, use `flowgraph_validate` to check a workflow against configured agents before running it. In Codex, confirm the chosen workflow exists and its configured agents are available.
6. Ask what outcome the user wants. Start the selected workflow with `flowgraph_run` and a fresh request ID generated internally. Keep run IDs internal to tool calls; tell the user the workflow name and its status instead. In the Copilot plugin, use `flowgraph_runs` to list the project's runs; in either host use `flowgraph_status` to inspect one.
7. Monitor with `flowgraph_status`. In Codex, call `flowgraph_graph` once after starting a run and explain that the FlowGraph tab shows the live graph; never claim the call focused or opened a tab. In Copilot, call `flowgraph_graph` when a visual view is useful: a host that supports MCP Apps renders the inline panel with controls only when negotiated, while other clients keep the text diagram and `flowgraph_*` chat controls. Never call the app-only `flowgraph_app_*` panel tools yourself or claim unsupported inline controls. Report actual progress, failures, blockers, and results; do not continue development work outside the workflow.
8. If a workflow asks for a human decision, use the native choice prompt and accept only a declared outcome. A negotiated inline Copilot panel can apply an explicit button choice on the same run; otherwise leave the run blocked and explain what the user needs to do.
9. Permission requests that are not automatically covered by FlowGraph's narrow workspace policy stay pending. In the Copilot plugin, use `flowgraph_permission` only with explicit user confirmation, and only for one-shot approve-once or reject decisions; the negotiated inline panel can apply the same one-shot decision for its own run. Never offer persistent, managed, or elevated approval. In Codex, leave the blocked request visible for the user to review in Codex and never approve or retry it automatically.

Example: “Use the development workflow to create `flowgraph-alpha-check.txt` containing `FlowGraph alpha verified`, then have the reviewer verify the exact contents.”

FlowGraph works in VS Code 1.150.0 with Copilot Chat and Copilot CLI 1.0.63 (tested on macOS arm64; other platforms are untested), and in Codex Desktop with Codex CLI 0.172.0 or later. It requires Node.js 22.12 or later, a signed-in native Copilot/Codex account, and a trusted project. Copilot organizations must allow the integration being used; MCP mode needs third-party MCP servers, while CLI mode needs terminal-launched processes and the Copilot SDK to be allowed. If policy blocks both, say that administrator authorization is required. If a prerequisite is missing, say which app or runtime to update and where to enable project trust. Never ask the user to install Bun, clone FlowGraph, edit internal MCP settings, share credentials, or bypass policy.
