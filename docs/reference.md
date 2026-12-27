# FlowGraph — setup and technical reference

For the product overview and quick start, see the [README](../README.md). For Codex installation, see the [Codex guide](codex-alpha.md).

## How it works

You bring two things:

1. **Agents** — native agents owned by the active harness. OpenCode uses Markdown files in `.opencode/agents`; Codex uses TOML profiles in `.codex/agents`; Copilot uses `.github/agents/*.agent.md` and supported native discovery locations.
2. **A workflow** — a harness-independent YAML graph in `.flowgraph/*.yaml`. Existing workflow definitions remain reusable across OpenCode, Codex, and other supported harnesses.

The plugin validates the graph, then runs one node at a time. Agent nodes use fresh native sessions from the active harness, or resume the same compatible node/agent conversation on loop revisits and later authorized runs sharing an opaque `contextID` when the harness supports safe native reuse; human nodes wait for a decision. Each node reports an outcome. The validated graph — not the agent — decides where the run goes next. State is checkpointed after every step, so runs can pause and recover without losing completed work.

FlowGraph is split into a portable workflow core and a harness adapter. The core owns graphs, scheduling, checkpoints, recovery, and structured outcomes. The adapter owns native agents, sessions, models, permissions, and tools. OpenCode is the stable reference adapter; Codex Desktop is alpha; GitHub Copilot runs through the standalone `--harness copilot` CLI adapter and the Agent Plugins package for Copilot Chat and CLI. The core exposes the active adapter's capabilities and keeps runs written by another harness visible but read-only. A run's first valid structured report is canonical, so duplicate or conflicting reports cannot overwrite it. See [`docs/architecture.md`](architecture.md), [`docs/adapters.md`](adapters.md), and [`docs/copilot.md`](copilot.md).

### Workflow directory

One resolver is shared by the plugin, Codex adapter, and CLI:

1. an explicit workflow directory (`--workflow-dir`);
2. supported workflow files directly inside `.flowgraph/`;
3. the previous `.flowgraph/workflows/` directory;
4. `.opencode/workflows/`;
5. `.flowgraph/` for new installations.

The existence of `.flowgraph/` alone does not shadow workflows in either old directory; it may contain only runtime state. One directory is selected at a time, definitions are not merged, and a warning identifies legacy or competing definitions. FlowGraph never moves files automatically. See [migration](operations.md#migrating-workflows-to-flowgraph).

## Onboarding

Follow the [complete OpenCode quick start](../README.md#opencode), the [Codex installation guide](codex-alpha.md), or the [Copilot onboarding and prerequisites](copilot.md#five-minute-onboarding) for plugin installation, agent profiles, the first workflow, execution and live monitoring.

For reproducible OpenCode installations, pin the desired published version in `opencode.jsonc`. Agents must be primary (or `all`), resolve to a configured model and have access to the tools they need. The workflow file stem must match `name`; every node must be reachable from `entry`. Agent nodes define exactly one of `next` or `routes`; human nodes define `routes`. See the [workflow guide](guide.md) for the full schema and limits.

The TUI and Desktop show the active harness, its capability summary and any security warning. OpenCode reports protected paths as `best_effort`: known file tools are intercepted and shell commands are inspected heuristically, while native permissions remain the security boundary. A run owned by another harness is labeled and read-only in this client. See [interfaces](interfaces.md) for RPC and advanced controls.

## Standalone CLI

The npm package also installs a `flowgraph` executable. It does not load the
OpenCode plugin or an OpenCode server.

```bash
npm install -g @alvarolorentedev/opencode-flowgraph
flowgraph --help
flowgraph list
flowgraph validate development
flowgraph show development
flowgraph runs
flowgraph graph <run-id>
flowgraph setup --harness copilot
```

Workflow inspection, validation, and CLI-state inspection need no adapter.
`flowgraph graph` prints the workflow diagram with node-state colors on a TTY
and falls back to a compact node list when the graph does not fit. `validate`
reports structural validity separately from agent resolution and never claims a
workflow is fully valid without a native agent check. `setup --harness copilot`
creates only missing Copilot starter profiles and `.flowgraph/development.yaml`,
using the same templates as the MCP setup operation. It never overwrites an
existing file and validates existing configuration before finishing.

Execution and run control need the built-in GitHub Copilot harness or an
explicitly configured, trusted local adapter module:

```bash
flowgraph run development "Add retry handling" --harness copilot
flowgraph run development "Add retry handling" --harness copilot --copilot-permission-policy workspace
flowgraph resume <run-id> --harness copilot --confirm-retry
flowgraph pause <run-id> --harness copilot
flowgraph cancel <run-id> --harness copilot
flowgraph respond <run-id> --outcome approved --harness copilot

# Trusted local adapter-module path
flowgraph run development "Add retry handling" --adapter-module ./my-adapter.mjs
flowgraph run development "Continue the task" --context-id task_123 --adapter-module ./my-adapter.mjs
flowgraph run development "Add retry handling" --adapter-module ./my-adapter.mjs --memory-context-id task-42
flowgraph retire-context task_123
flowgraph resume <run-id> --adapter-module ./my-adapter.mjs --confirm-retry
flowgraph respond <run-id> --outcome approved --adapter-module ./my-adapter.mjs
flowgraph pause <run-id> --adapter-module ./my-adapter.mjs
flowgraph cancel <run-id> --adapter-module ./my-adapter.mjs
```

`--context-id` is an opaque task context identity for native session reuse. It is
never logged or prompted; omitting it keeps reuse run-local. `retire-context`
deactivates reuse for that context in this project without deleting native
sessions or conversation history.

`--harness copilot` uses the official `@github/copilot-sdk` 1.0.34 with the
existing Copilot CLI/GitHub sign-in (no second credential store) and the
canonical project directory. It supports `.github/agents/*.agent.md` profiles,
the native SDK `flowgraph_report` tool, structured routing, parallel branches,
rework, human gates, and CLI controls. The default permission policy is `deny`;
`--copilot-permission-policy workspace` is an opt-in narrow policy allowing
one-shot workspace file reads/writes outside protected paths, never shell, URL,
MCP, memory, or persistent approvals. Copilot durable session records
(`v1/copilot-sessions/...`) hold identity, admission/terminal evidence, and
bounded per-turn accounting without prompts or transcripts; restart recovery
rehydrates via SDK `resumeSession` without implicit resubmission, and unknown
state blocks. For other harnesses, `--adapter-module`
loads a trusted local module exporting `createHarnessAdapter(context)`. The two
adapter selectors cannot be combined; unknown harnesses/policies are usage
errors. Adapter modules are trusted code and run in the CLI process; remote
modules are rejected. The CLI does not load the OpenCode or Codex plugin
adapters, so it cannot run a workflow until a harness or trusted local adapter
module is configured. See
[`docs/adapters.md`](adapters.md#github-copilot-sdk-adapter) and
[`docs/adapters.md`](adapters.md#standalone-cli-adapter-provider).

`pause` drains active nodes before it reports `paused`, including a run whose
previous CLI process exited. A run with any branch blocked on a native permission
or human decision must be resolved or answered instead of paused. If a native
permission appears only after the pause starts, the CLI stops waiting with exit
`1`, keeps the run `pausing`, and prints the resume command; resolve the
permission first. A pause drain is not restart reconciliation, so interrupted or
retried pauses never consume the run's recovery budget. While a pause waits for
active nodes, press Ctrl-C to stop waiting; the run stays `pausing` with its
checkpoint and can be resumed.

Useful flags: `--project <dir>`, `--workflow-dir <dir>`, `--state-dir <dir>`,
`--harness <copilot>`, `--copilot-permission-policy <deny|workspace>`,
`--adapter-module <path>`, `--context-id <id>`, `--memory-context-id <id>`, `--json`. Human-readable output is the default;
`--json` prints machine-readable JSON, or NDJSON for `run`. Exit codes are `0`
for success, blocked, or cancelled; `1` for invalid or rejected operations; `2`
for usage or unsafe directories; and `3` when an adapter is missing or rejected.

CLI state lives in `.flowgraph/state/` and is separate from OpenCode's plugin
storage. It holds run records, objectives, and native session references; add
`.flowgraph/state/` to `.gitignore` and do not commit it. Runs started in
OpenCode are managed by the plugin and are not visible to the CLI's
`runs`/`graph` commands, so the CLI cannot control them. Workflow and state
directories must resolve inside the real project path; a symlink that points
outside is rejected with exit code `2` rather than followed.

### Package exports

```text
@alvarolorentedev/opencode-flowgraph             OpenCode plugin entry
@alvarolorentedev/opencode-flowgraph/rpc         OpenCode RPC contract
@alvarolorentedev/opencode-flowgraph/contract    Shared RPC/Zod schemas
@alvarolorentedev/opencode-flowgraph/workflow    Workflow schemas, graph, Mermaid, and validation helpers
@alvarolorentedev/opencode-flowgraph/server      OpenCode server entry
@alvarolorentedev/opencode-flowgraph/tui         TUI entry
@alvarolorentedev/opencode-flowgraph/gui-experimental  Native Desktop GUI plugin manifest (gui/plugin.toml)
@alvarolorentedev/opencode-flowgraph/core        Portable schemas, workflow loader, validator, and harness contract
@alvarolorentedev/opencode-flowgraph/runtime     Portable runtime factory
@alvarolorentedev/opencode-flowgraph/storage     StoragePort and FileSystemStoragePort
@alvarolorentedev/opencode-flowgraph/memory      Standalone task-scoped shared memory module
```

Use `/core` for workflow file loading; `/workflow` exports schema, graph,
Mermaid, and validation helpers.

## Before you start

- OpenCode V2 with `@opencode/plugin` versions `>=2.6.6 <3`, `@opencode/client` `>=2.6.6 <3`, `@opencode/theme` `>=2.6.6 <3`, and OpenTUI `@opentui/core` and `@opentui/solid` `>=0.8.0` for the TUI.
- Agents must be visible, `mode: primary` or `mode: all`, have a model, and be able to use tools.
- `mode: subagent` agents are not supported directly. Change them to `mode: all` if you want them in a workflow.
- The plugin registers `flowgraph_report`, the typed tool agents use to report outcomes, and `flowgraph_memory` for task-scoped shared findings. You do not add them yourself. Codex uses the bounded prompt index and report capture fallback without an MCP memory tool; see [`memory.md`](memory.md).

## Honest limits

- OpenCode is the stable reference adapter. Codex Desktop is alpha; GitHub Copilot provides the standalone CLI SDK adapter and an Agent Plugins package whose authenticated plugin MCP execution is currently blocked by organization policy; Claude Code and ACP adapters are not included.
- The CLI can inspect and validate workflows without an adapter; it cannot run one until `--harness copilot` or a trusted local adapter module is supplied. Copilot persists bounded session/admission/terminal records in the CLI storage port and recovers after restart through SDK `resumeSession` without resubmitting prompts; unreconciled admission, report-before-idle crashes, lost connections, and unknown terminal state block conservatively as `unknown`. Pending permission requests can be reconstructed, but the CLI has no interactive approval command and Copilot reports `permissions.survivesRestart: false`.
- CLI state (`.flowgraph/state/`) is separate from OpenCode plugin storage. The CLI cannot see or control runs started by OpenCode.
- Parallel branches and concurrent runs share the checkout. Overlapping file writes can conflict.
- Execution supports one OpenCode server per project database.
- Report persistence is canonical per step on one server; distributed exactly-once is not promised.
- Runs written by another harness are visible and read-only.
- No hosted workflow execution, visual editor, or browser UI.
- Exactly-once external side effects are not promised. Cost is reported, not capped.
- Native session reuse depends on adapter proof of quiescence and compatibility. Missing/incompatible sessions use a fresh-session fallback; active or unknown native state blocks rather than starting a duplicate turn. OpenCode reused children keep their original parent/run-scope link, so finishing a turn still wakes that old run scope even though it is no longer reused as a node conversation; its durable `workflow-run` metadata keeps its tool execution blocked by the plugin guard, while a fresh session is still the only way to avoid the root model wake-up. Codex resume verifies a saved profile fingerprint and never re-consumes an old completed turn. Native conversation history remains harness-owned; FlowGraph stores only the session association and never deletes conversations.
- FlowGraph imposes no application-level objective or prompt byte cap and never truncates task context. The filesystem state backend still rejects a single stored value over 16 MiB before admission with an explicit storage-limit error.
- The Desktop GUI is experimental; the TUI and RPC are the stable surfaces.

## Ready-made examples

[`examples/.opencode`](../examples/.opencode) contains OpenCode agent profiles, while [`examples/.flowgraph`](../examples/.flowgraph) contains reusable workflows you can copy and adapt, including `parallel-review` for forks, joins, and calls. The Codex-specific profiles and starter workflow are under [`examples/codex`](../examples/codex). The Copilot developer/reviewer fixture (rework route, parallel validation, human sign-off, and denied-write check) is under [`examples/copilot`](../examples/copilot).

## Documentation

| Read this | For |
|---|---|
| [Copilot plugin and CLI](copilot.md) | Copilot onboarding, prerequisites, plugin install, compatibility, update, uninstall, and verification status |
| [Codex alpha installation](codex-alpha.md) | Codex Desktop install, first run, mobile Remote, updates, and removal |
| [Workflow guide](guide.md) | Agents, human steps, YAML schema, routing, outcomes, limits, examples |
| [Operations](operations.md) | Execution, recovery, storage, concurrency, permissions, guardrails |
| [Interfaces](interfaces.md) | RPC, `/flowgraph` command, TUI, Desktop GUI, Mermaid |
| [Architecture](architecture.md) | Core/adapter boundary, runtime contract, storage, recovery, security |
| [Adapters](adapters.md) | Implementing a harness adapter, result transports, compatibility notes |
| [Memory](memory.md) | Task-scoped shared memory module, context identity, bounds, Codex fallback |
| [Roadmap](roadmap.md) | Harness parity status, contract, capabilities, and second-harness gates |
| [Development](development.md) | Module map, local development, migration, releasing |
| [Simplification](simplification.md) | Execution/state consolidation and dependency decisions |
| [Release notes](releases/v1.0.2.md) | Portable runtime, CLI, compatibility, and 1.0.2 limitations |

## License

Apache-2.0. See [`LICENSE`](../LICENSE).
