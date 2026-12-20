# FlowGraph CLI mode

Use this mode only when the FlowGraph MCP tools are not available in the current
Copilot session. The CLI calls the same FlowGraph runtime and Copilot SDK
adapter; it is not a separate workflow engine.

## Check prerequisites before changing anything

- Use an already installed `flowgraph` executable. Confirm it runs and supports
  setup with `flowgraph --help`. Do not clone FlowGraph, use `npx flowgraph`, or
  install a package without the user's authorization. If it is missing or too
  old, explain the Node.js 22.12 or later requirement and ask before installing
  or updating it.
- Use the trusted open project as the working directory. Do not pass another
  project path unless the user asks to work there.
- Copilot authentication comes from the user's existing Copilot sign-in. Do not
  copy VS Code credentials, set tokens, or add authentication workarounds.
- MCP being disabled does not mean terminal-launched processes or the Copilot
  SDK are allowed. If the organization blocks those capabilities, stop and say
  that administrator authorization is required.

Ask before running setup or changing permissions. Never create starter files,
install software, or change project configuration on your own initiative.

## Discover, set up, and validate

1. List workflows with `flowgraph list --json`. If setup is missing and the user
   authorizes it, run `flowgraph setup --harness copilot --json`. Setup creates
   only missing starter files: `.flowgraph/development.yaml` and the native
   Copilot profiles `.github/agents/developer.agent.md` and
   `.github/agents/reviewer.agent.md`. Report files it created and files it
   preserved. Never overwrite or delete a user's workflows or profiles.
2. Read a workflow with `flowgraph show <workflow-id> --json` when its objective,
   nodes, or declared outcomes are unclear.
3. Validate before running with
   `flowgraph validate <workflow-id> --harness copilot --json`. Require
   `valid: true` and `agentsChecked: true`. Structural validation without an
   adapter does not check agent availability. If a profile is missing, report
   its path under `.github/agents/` and ask how the user wants to provide it.
4. Summarize the workflow's purpose and ask what outcome the user wants. Use the
   user's objective as the run objective.

## Start and monitor

Explain the permission choice before starting. The default `deny` policy does not
grant file writes. The `workspace` policy grants one-shot workspace file reads
and writes outside protected FlowGraph paths; it never grants shell, URL, MCP,
memory, or persistent approval. Use it only after explicit authorization, and
keep the same policy for later control of that run.

Start the run in a terminal job that can keep producing output while Copilot
regains control:

```sh
flowgraph run <workflow-id> "<objective>" --harness copilot --copilot-permission-policy deny --json
```

Use Copilot's terminal job support to follow the NDJSON `started`, `status`, and
`result` records and, when needed, stop only that job. Do not detach it with shell
background operators, `nohup`, PID files, or another runner. If this host cannot
run a terminal job in the background, keep the command in the foreground and
report progress only when it returns.

While the run is active, inspect it without taking ownership:

```sh
flowgraph graph <run-id> --json
```

Read-only `runs` and `graph` see only runs stored in CLI state, not runs owned by
another FlowGraph integration. Use the run ID returned by the CLI; do not hide
it when the user needs it to resume or inspect a run.

## Decisions, blockers, and permissions

A run returns when it finishes, blocks, pauses, or is interrupted. A human step
blocks the run and releases it for a later command. Read the blocker and its
declared outcomes from `flowgraph graph <run-id> --json`, ask the user to choose
one of those outcomes, and then continue the run:

```sh
flowgraph respond <run-id> --outcome <outcome> --harness copilot --copilot-permission-policy deny --json
```

Add `--node <node-id>` when the graph identifies which human step to answer, and
`--feedback "<feedback>"` only when the user supplied feedback. Never invent an
outcome or choose for the user.

A native permission request cannot be approved through the CLI. Leave it blocked,
report the request, and do not retry with a broader policy or another interface.
A failure may be retryable after the user reviews it:

```sh
flowgraph resume <run-id> --harness copilot --copilot-permission-policy deny --json
```

If the CLI reports an ambiguous node, use `--confirm-retry` only after the user
explicitly confirms that the previous node stopped. Keep it separate from an
ordinary resume.

## Pause, interruption, resume, and cancellation

Do not run `pause`, `resume`, `cancel`, or `respond` while the run's terminal job
still owns the run; FlowGraph rejects controls from another controller. Stop only
the job started for this run, wait for the CLI to exit, and report honestly that
this was an interruption, not a graceful pause. The checkpoint is preserved and
the run can later be resumed or cancelled.

Use `flowgraph pause <run-id> --harness copilot --copilot-permission-policy deny --json`
only when no CLI process owns the run and no blocker is present. Confirm the
result is `paused`; if it remains `pausing`, do not claim it paused. A run with a
human or permission blocker must be answered or left blocked instead.

To end a run, wait until the owning job has exited, then use:

```sh
flowgraph cancel <run-id> --harness copilot --copilot-permission-policy deny --json
```

Report interruption, pause, cancellation, and resumption as different outcomes.
Never claim a graceful pause when the user stopped the terminal.

## Inspect the result

Report `completed` only when a CLI result or `flowgraph graph <run-id> --json`
confirms it; a zero exit code alone is not completion. Report the workflow,
confirmed state, completed nodes, any failed or blocked node, and the failure or
blocker details the CLI actually returned. Do not claim that a completed
workflow's full worker report was inspected if the CLI did not expose it. Once a
run is terminal or blocked, stop supervising it.

`flowgraph graph <run-id>` prints the terminal view. The JSON form's `mermaid`
field is a static diagram: show it as a Mermaid code block when the chat renders
Mermaid, or summarize it otherwise. It has no interactive controls. Live,
interactive MCP Apps graph controls are available only in MCP mode.
