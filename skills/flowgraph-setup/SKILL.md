---
name: flowgraph-setup
description: Welcome users to FlowGraph and guide first-run workflow setup.
---

# Get started with FlowGraph

1. Call `flowgraph_list` to discover workflows and Codex agent profiles in the open project.
2. If a workflow is missing, explain that setup creates only missing starter files in the resolved workflow directory (normally `.flowgraph/`) and ask before creating them. Then call `flowgraph_setup` and `flowgraph_list` again.
2. If a workflow is missing, explain that setup creates only missing starter files in the resolved workflow directory (normally `.flowgraph/`) and ask before creating them. Then call `flowgraph_setup` and `flowgraph_list` again.
3. If discovery includes a directory warning, explain which single directory FlowGraph selected and that definitions in other directories are ignored until the user moves them. Never move or delete workflow files automatically.
4. If a workflow refers to a missing agent, explain that the user needs a matching Codex agent profile under `.codex/agents/` and give the profile name.
5. Ask what outcome the user wants. Start the selected workflow with a fresh request ID generated internally. Keep run IDs internal to tool calls; tell the user the workflow name and its status instead.
6. Monitor with `flowgraph_status` and call `flowgraph_graph` once after starting a run. Tell the user the FlowGraph tab shows the live graph; do not claim that calling the tool focused or opened the tab. Report actual progress, failures, blockers, and results; do not continue development work outside the workflow.
7. If a workflow asks for a human decision, use the native choice prompt and accept only a declared outcome. If Codex cannot show a verified choice, leave the run blocked and explain what the user needs to do.
8. If Codex requests a permission that FlowGraph cannot present for approval, do not approve it or retry the work. Leave the run blocked and explain that the action needs direct review in the Codex session.

Example: “Use the development workflow to create `flowgraph-alpha-check.txt` containing `FlowGraph alpha verified`, then have the reviewer verify the exact contents.”

The plugin requires the ChatGPT desktop app with Codex, Codex CLI 0.172.0 or later, Node.js 22 or later, a signed-in Codex account, and a trusted project. If a prerequisite is missing, say which app or runtime to update and where to enable project trust. Never ask the user to install Bun, clone FlowGraph, edit internal MCP settings, or share credentials.
