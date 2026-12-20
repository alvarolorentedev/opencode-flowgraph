# Interfaces

The plugin exposes the same run model through four OpenCode surfaces: RPC, the server `/flowgraph` command, the TUI, and the experimental Desktop GUI. The portable engine also has a standalone CLI surface.

Hosts that need a single native agent without the workflow engine can import the typed direct harness entries `@alvarolorentedev/opencode-flowgraph/harness`, `/harness/opencode`, and `/harness/codex`. The contract version, host requirements, session/continuation/recovery states, and cancellation semantics are documented in [`adapters.md`](adapters.md#direct-native-harness-use-without-the-workflow-engine). These entries are not RPC surfaces and do not require plugin UI.

## RPC

The plugin registers the `flowgraph` RPC at each OpenCode location where it is loaded. The shared contract is exported from `@alvarolorentedev/opencode-flowgraph/rpc`.

```ts
import { OpenCode } from "@opencode/client"
import { FlowgraphRpc } from "@alvarolorentedev/opencode-flowgraph/rpc"

const client = OpenCode.make({ baseUrl, headers })
const workflows = client.rpc(FlowgraphRpc)
const location = { directory: "/workspace/project" }

const workflowsList = await workflows.listWorkflows(undefined, { location })

const started = await workflows.startRun(
  {
    workflowID: "development",
    objective: "Implement the requested change.",
    requestID: crypto.randomUUID(),
    // Optional opaque task context identity for native session reuse across runs.
    // Taskfeed maps its stable task/job identity to this value.
    contextID: "task_7f3c9a",
    // Optional trusted task identity; omit for run-local isolated memory.
    memoryContextID: "task-42",
  },
  { location },
)

// Idempotent; removes only this project's reuse associations and tombstones the
// context. Native sessions and conversation history are never deleted.
await workflows.retireContext({ contextID: "task_7f3c9a" }, { location })

let detail = await workflows.getRun({ runID: started.runID }, { location })
while (detail.run.status === "running" || detail.run.status === "pausing") {
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  detail = await workflows.getRun({ runID: started.runID }, { location })
}

const unsubscribe = workflows.events.on("runUpdated", (event) => {
  if (event.location.directory !== location.directory) return
  console.log(event.data.runID, event.data.status, event.data.currentNode)
})
```

Events are live-only. After reconnecting, call `listRuns` or `getRun`.

### Human steps

A run waiting on a `human: true` node exposes a `human_input` blocker with its declared `outcomes`. A human node may opt into `review: content` or `review: commit`. For opted-in gates, `getRun().blockers[]` adds `review: { gateID, type, content? }`. Content is the immediately preceding completed agent step's report summary. It is omitted at an entry gate, after another human gate, or when the branch joined multiple sources. Commit gates expose their identity and leave pull-request lookup to the consumer.

Use the opaque `gateID` with the current revision to select one exact gate, including when parallel or nested branches wait at the same node ID:

```ts
await workflows.respondRun(
  {
    runID,
    requestID: crypto.randomUUID(),
    expectedRevision,
    gateID: blocker.review.gateID,
    outcome: "approved",
    summary: "Approved",
  },
  { location },
)
```

Legacy callers can continue selecting by `nodeID` when it identifies exactly one waiting branch. Ambiguous selectors and outcomes not declared by the workflow are rejected. Flowgraph applies the outcome and chooses the next transition.

An unannotated human node remains a normal Flowgraph decision gate. Answer it with the current revision:

```ts
await workflows.respondRun(
  {
    runID,
    requestID: crypto.randomUUID(),
    expectedRevision,
    nodeID: "signoff",
    outcome: "approved",
    summary: "Approved",
    feedback: "Ship it",
  },
  { location },
)
```

Omit `nodeID` when exactly one human step is waiting. A decision is stored as a completed step with `agentID: "human"` and counts toward `max_steps`.

### Methods

| Method | Purpose |
|---|---|
| `capabilities` | Plugin, RPC, schema, feature, and limit versions (`limits.maxObjectiveBytes` is `null` when no application objective cap is imposed) |
| `harnessCapabilities` | Active adapter's validated harness capabilities (identity, agents, sessions, results, permissions, security, usage, audit) |
| `supervision` | Project-key executions across its worktrees, with engine-derived attention and progress facts |
| `listWorkflows` | Discover project workflows and validation state |
| `getWorkflow` | Raw YAML, validated graph, agents, Mermaid |
| `validateWorkflow` | Validate YAML without writing |
| `saveWorkflow` | Create/update with a hash precondition |
| `deleteWorkflow` | Delete with a hash precondition |
| `startRun` | Start a run with an objective, idempotency key, and optional opaque `contextID` |
| `retireContext` | Idempotently deactivate native session reuse for one task context in this project |
| `listRuns` | List project runs (capped page; not proof of absence) |
| `findRun` | Find the run admitted for one `requestID`, or prove none was admitted |
| `getRun` | Current state, step summaries, Mermaid, live permissions |
| `getRunGraph` | Structured graph, active steps, blockers, grouped child sessions, Mermaid mapping, controls |
| `getRunStep` | Full persisted step result |
| `pauseRun` | Safe pause between nodes |
| `resumeRun` | Resume, with explicit confirmation for ambiguous retries |
| `respondRun` | Answer a waiting human step with a declared outcome and feedback |
| `cancelRun` | Cancel future execution and interrupt active work |

Every `RunSummary` includes the client `requestID`, so `listRuns` and control responses can be correlated without a second read.

Event: `runUpdated` with project, run, workflow, status, current node, revision, timestamp, and blocker. Events are live-only notifications; reconnecting clients must call `getRun` or `listRuns`.

### Objective and prompt size

FlowGraph imposes no application-level objective or node prompt byte limit and
never truncates objectives, handoffs, or the final prompt. The complete
objective and assembled prompt are persisted and forwarded unchanged (apart
from delimiter escaping) to the active harness. Harness/model context-window
management and compaction remain the harness's responsibility. Structured
results, evidence, workflow files, and other unrelated safeguards keep their
existing bounds.

`capabilities().limits.maxObjectiveBytes` is `null` to report the absence of an
application limit. New clients should accept `number | null` so they still read
an older server that advertised a finite value. Older strict client schemas
that require a positive integer cannot parse `null`; upgrade FlowGraph and
Taskfeed together and relax the field before pointing an older client at a new
server. The same strict-schema limitation applies to stored runs whose objective
exceeds 16 KiB: an older FlowGraph cannot read those records.

A real transport or storage safeguard is not removed or hidden by truncation.
The filesystem state backend still rejects one stored value over 16 MiB with an
explicit size-limit error. A run rejected before durable admission leaves no
run, source, harness sidecar, or idempotency entry; a filesystem storage-size
rejection is reported as `invalid_input` rather than admitting an ambiguous
run. Generic storage/transport failures remain `unavailable` for conservative
client reconciliation.

### Request-scoped admission lookup

`findRun({ requestID })` returns `{ state: "found", run }` or
`{ state: "not_found" }`. It exists so a client that persisted only the request
identity before `startRun` can reconcile an admission after an abrupt process
restart without treating a capped inventory page as proof.

- The lookup checks the durable `v1/idem/<projectID>/<sha256(requestID)>` index
  first, then falls back to a paginated scan of the project run inventory. The
  fallback covers a crash between the durable run write and the idempotency
  index write.
- `not_found` means the complete inventory for this project storage contains no
  run for that request. It is scoped to one project key and storage backend: the
  OpenCode plugin and the standalone CLI do not share state, and a different
  server/project database is a different scope. It does not prove anything about
  another scope.
- A record whose canonical project differs from the active project (for example
  a stale record from a sibling worktree that shares this project key) is
  inconsistent evidence: `findRun` raises `invalid_state`, never `found` and
  never `not_found`. It is not proof of absence, so the caller must keep its
  execution reservation and re-observe.
- An unreadable or corrupt inventory is an RPC error (`unavailable` or
  `invalid_state`), never `not_found`. Clients must keep an execution
  reservation on that error and re-observe.
- `findRun` is additive; clients that only call `listRuns`/`getRun` keep working.
  Do not use the length of a `listRuns` page as proof of absence: that page is
  capped at 200, while the project run cap is 500.

Run details and graphs expose all active steps and blockers. The singular fields remain a primary view for existing callers. Step records from called workflows include `workflowID` and `callPath`.

Usage is provider-reported. `usage.complete: false` means the values are partial; an absent `complete` on a legacy record is unknown and never becomes complete through a merge. Step records preserve observed usage and audit for every terminal state and may include `turnAccounting` for transports that use multiple native turns in one logical step; usage is aggregated from every distinct persisted turn. Audit entries may include `nativeID` for idempotent native-event deduplication; run aggregation scopes it by step and turn accounting scopes it by native turn. `mutatingToolCalls` is an aggregate count independent of the 200 retained entries; replay older than the retained window is ignored by timestamp, with a documented same-timestamp/out-of-order limitation. Legacy records without these new optional fields are accepted. An older FlowGraph version may reject a newer record because its schemas are strict; store downgrades are not supported.

A run owned by another harness is visible through `listRuns`, `findRun`, `getRun`,
and `getRunGraph`, with additive `harness: { id, version? }` and `readOnly: true`
fields on that run only. OpenCode-owned and adopted legacy runs omit both, so
their payloads are unchanged. A foreign run reports `resumable: false`, all five
controls false, and the stored permissions; the plugin never queries the other
harness's native session. A legacy run with no sidecar is read-only with
`readOnly: true` and no `harness` field when the active adapter has
`sessions.adoptLegacyRuns: false`. `pauseRun`, `resumeRun`, `respondRun`, and
`cancelRun` still return `not_resumable` for both.

All methods are location-scoped. The plugin rejects runs that belong to another project or canonical checkout. No `projectID` is accepted from the client.

### HTTP

The generic RPC route is:

```text
POST /api/rpc/flowgraph/{method}
```

The body is `{ "input": ... }`, and the response is `{ "output": ... }`. Pass `location[directory]` as a query parameter when the request is not already location-scoped.

### Errors

Declared errors include:

- `not_found`
- `invalid_input`
- `invalid_workflow`
- `unsafe_path`
- `stale_revision`
- `not_owner`
- `project_busy` (legacy)
- `idempotency_conflict`
- `too_many_runs`
- `permission_pending`
- `ambiguous_requires_confirmation`
- `not_resumable`
- `invalid_state`
- `unavailable`

Error data contains IDs, validation diagnostics, the current revision, or redacted permission summaries. It never contains prompts, objectives, YAML source, tool inputs, provider bodies, or credentials.

### Control semantics

- `pauseRun` sets `pausing` while admitted sessions drain, then sets `paused` with the remaining branches checkpointed.
- `resumeRun` requires the current `expectedRevision`.
- `resumeRun` returns `permission_pending` while a native permission request is outstanding.
- `resumeRun` requires `confirmRetry: true` to retry ambiguous steps. Other branches retain their checkpoints and live sessions.
- `resumeRun` returns `not_resumable` when the only remaining work is a human step; use `respondRun`.
- `respondRun` accepts a `nodeID` when several human steps wait, records the decision as a step, and routes like an agent outcome. An undeclared outcome returns `invalid_input`.
- `cancelRun` marks the run cancelled and requests interruption of every outstanding session in that run. `cancel.interruptAccepted` records request acceptance only. `cancel.nativeStopConfirmed` is true only when re-inspection confirmed native termination; otherwise the active step and blocker remain visible with an `ambiguous` step and unconfirmed-cleanup evidence. A cancelled run is terminal and is never advanced or resumed.
- A valid completion that races cancellation is retained as completed work without advancing the graph.
- `getRun.executionElapsedMs` and `getRun.executionBudgetMs` expose the effective workflow clock, including any verified retry allowance. `getRun.recoveryRequiresConfirmation` identifies a quiescent blocked checkpoint that needs explicit retry authorization. Interrupted steps and run-graph nodes expose bounded `interruption` diagnostics: confirmed/inferred/unknown cause and evidence source, stop intent, permission/cleanup/replay-safety evidence, recovery mode/status, attempts and next retry/action. Older records omit the optional field.
- `getRunGraph().controls.resumeRequiresConfirmation` is true when resume is available but must carry `confirmRetry: true`. Clients must use this field instead of inferring retry requirements from blocker names.
- A `failed` run carries `failure.stepID` when an agent or human step caused the termination. An explicit `fail` terminal uses `failure.code: "workflow_failed"`. The terminating step remains a completed step record, available through `getRunStep`; do not assume the last recorded step caused the failure.
- An idempotent retry with the same `requestID` returns the current run.
- `startRun` uses `requestID` plus the workflow/objective/context hashes to detect conflicting retries. Reusing one `requestID` with a different `contextID` or `memoryContextID` returns `idempotency_conflict`. An optional trusted `memoryContextID` (1-256 bytes, no control characters) joins the hash only when present; see [`memory.md`](memory.md).
- `contextID` is an opaque caller value (1–128 characters). It is never logged, included in prompts, or emitted in events. Omitting it limits reuse to the current run. Passing the same value for later authorized runs of the same task/project resumes compatible node/agent sessions after restart; different contexts, projects, nodes, agents, or incompatible profiles never share sessions. `retireContext` is idempotent and never deletes native sessions or history.
- OpenCode registers `flowgraph_memory` beside `flowgraph_report`; its scope, author, run and step are bound server-side to the active invocation. Codex deliberately has no MCP memory tool and uses the bounded prompt index plus report capture fallback.
- A definitive pre-admission `startRun` rejection such as a filesystem storage
  size limit returns `invalid_input` and leaves no admitted run or admission
  reservation. Do not treat uncertain/transport `unavailable` errors as proven
  non-admission.
- A foreign-harness run is read-only: control methods return `not_resumable` even if a client ignores the false graph controls.

## Server /flowgraph command

The server part registers a `flowgraph` slash command, so API-driven clients (mobile, web) that only see server commands via `command.list` can use the plugin without the TUI or Desktop GUI:

- `/flowgraph list` — list workflows
- `/flowgraph run <workflow-id> <objective...>` — start a run
- `/flowgraph runs` — list runs
- `/flowgraph graph <runID>` — describe one run

The command replies with plain text in the invoking session as a notice that does not resume the agent. It cannot open panels or dialogs; pause, resume, and cancel stay on RPC (`pauseRun`, `resumeRun`, `cancelRun`) and the TUI/GUI surfaces.

A foreign-harness run is marked with ` · [<id>]` in `runs` output. A run
without a harness identity is marked ` · [read-only]`. `graph` adds
`Harness: <id> (read-only via RPC)` (or `Run is read-only via RPC (no harness
identity).`) and omits the `respondRun` hint. OpenCode output is unchanged.

## Standalone CLI

The `flowgraph` executable uses the portable service; it does not load the OpenCode plugin or RPC surface.

```text
flowgraph [--project <dir>] [--workflow-dir <dir>] [--state-dir <dir>] <command>
flowgraph list
flowgraph validate <workflow-id>
flowgraph show <workflow-id>
flowgraph run <workflow-id> "<objective>" [--context-id <id>] --adapter-module <path>
flowgraph runs
flowgraph graph <run-id>
flowgraph pause <run-id> --adapter-module <path>
flowgraph resume <run-id> --adapter-module <path> [--confirm-retry]
flowgraph cancel <run-id> --adapter-module <path>
flowgraph respond <run-id> --outcome <outcome> [--node <id>] [--feedback <text>] --adapter-module <path>
flowgraph retire-context <context-id>
```

- Inspection commands work without an adapter. `list` says
  `structurally valid; agents unchecked`; `validate` says
  `Structurally valid; agent compatibility not checked (no execution adapter).`
  and exits `0`. It never claims agent compatibility it has not checked.
- Execution and control commands without an adapter exit `3` with
  `No execution adapter configured: ... --adapter-module <path> ...`.
- `run`, `resume`, and `respond` execute in the foreground. `run` prints the run
  ID immediately, then waits for completed, blocked, cancelled, or failed.
  A blocked run exits `0` and prints the next command for its blocker: `respond`
  for a human step, `resume` after a native permission, or `resume
  --confirm-retry` for an interrupted or ambiguous node. A failure exits `1` and
  prints validation diagnostics when the workflow is invalid.
- `pause` drains active nodes and refuses while any branch has a permission or
  human decision outstanding. It starts the drain for a run restored after a
  process exit. If a native permission appears only after the drain starts, the
  wait stops with exit `1`; the run stays `pausing`, and the resume command is
  printed. A drain never consumes `max_recovery_attempts`, so an interrupted
  pause stays resumable.
  SIGINT/SIGTERM stop the runtime gracefully and exit `130`/`143`; an interrupt
  before the run or action starts says so instead of claiming a checkpoint.
- `--json` prints one JSON document; `run` emits NDJSON
  `started`/`status`/`result` events. Errors use
  `{"error":{"code","message","diagnostics?"}}` on stdout with the same exit code.
- Output never includes native session references, prompts, tool inputs, or raw
  storage. `show` prints only the workflow YAML. `--context-id` is accepted for
  `run` and never echoed; `retire-context` works without an adapter and removes
  only this project's reuse associations for that opaque context.
- CLI state is `.flowgraph/state`; add it to `.gitignore` because it holds
  objectives plus native session references. OpenCode runs are not visible to
  `runs`/`graph`.

The adapter module contract, trusted-code rules, and capability validation are in
[`adapters.md`](adapters.md#standalone-cli-adapter-provider).

## TUI

The package ships a TUI part. It adds a full-screen `Workflow` page, a `Workflow graph` session panel, and a `/flowgraph` command.

### Open it

1. Run `/flowgraph` or use the command palette: **Workflow**.
2. If the current session belongs to a workflow run, the graph opens in its session panel.
3. Otherwise the full-screen workflow page opens. No session is required.

The page lists every workflow run visible on the connected server, including runs in other projects and worktrees. Select a run to see its structured graph.

### Commands

| Command | Action |
|---|---|
| `/flowgraph` or `/flowgraph graph` | Open the current workflow session panel, or the all-runs page. |
| `/flowgraph visuals` | Same as `graph`. |
| `/flowgraph runs` | Open the all-runs page. |
| `/flowgraph list` | List available workflows and start one. |
| `/flowgraph run <workflow-id> <objective...>` | Start a run. |
| `/flowgraph <workflow-id> <objective...>` | Shorthand for `run`. |

Starting a workflow asks for a missing workflow ID or objective with a dialog, then opens the new run's own session and graph panel.

### What it shows

- Every run on the server: workflow, status, directory, and objective. A foreign
  run appends ` · [<id>]` after the status.
- The active harness under the page header: `Active harness: <id> <version>`,
  then its result mechanism, approval surface, protected-path level, and
  background-work behavior. While loading it shows `Active harness: loading…`;
  a missing or failed method shows `Active harness capabilities unavailable.`
  without blocking runs. Warnings appear when background work is unobservable,
  protected paths are not intercepted, or protected paths are only
  `best_effort` (shell inspection is heuristic; native permissions remain the
  boundary). `best_effort` is an additive capability value: the published 1.0.0
  client has no capability display and ignores it. A plugin-running TUI whose
  version differs from the server's shows its version-mismatch restart message
  instead of loading a graph (see [Loading](#loading)); some Desktop versions
  render the capability lines only as text.
- Workflow and run identity for the selected run.
- Status, revision, step count, blocker, and pending native permissions.
- A boxed top-down diagram: nodes are boxes, branches sit side by side, cycles route around a left-hand rail, long jumps around a right-hand rail, and rail edges enter boxes from the side.
- Outcome labels sit on their own row, or beside a vertical edge, so lines stay unbroken.
- Nodes with completed (green), active (yellow), failed or routed-back (red), paused, and pending markers and colours.
- Outcome-labelled edges, including cycles and terminal edges.
- Active nodes are highlighted. Called workflows show child progress under their call nodes.
- The session panel repeats the active harness lines once. The page and panel
  add `Harness <id> · read-only in this client` for a foreign run; an unadopted
  legacy run adds `Read-only in this client · harness identity unavailable`. Its
  controls and session keys are gated with a toast and its native session is
  never opened.

The TUI does not render Mermaid. It renders the structured graph from `getRunGraph` directly. If the diagram does not fit the available width or height, the page falls back to a compact text list and says why.

### Keys

Workflow page:

| Key | Action |
|---|---|
| `up` / `down` | Select a run |
| `o` | Open the selected run's session with its graph panel |
| `enter` | Open the primary active session |
| `s` | Pick any workflow session, grouped by graph node |
| `u` | Answer a human step, resume, or retry ambiguous steps while siblings run |
| `p` | Answer a blocked human step; otherwise pause or resume |
| `c` | Cancel the run |
| `r` | Refresh |
| `esc` / `q` | Leave the page: return to the session it was opened from, otherwise home. A dialog keeps `esc` until it closes. |

Session panel:

| Key | Action |
|---|---|
| `enter` | Open the primary active session |
| `s` | Pick any workflow session, grouped by graph node |
| `u` | Answer a human step, resume, or retry ambiguous steps while siblings run |
| `p` | Answer a blocked human step; otherwise pause or resume |
| `c` | Cancel the run |
| `r` | Refresh |

The page and panel receive `runUpdated` events and refresh periodically as a fallback.

For a foreign run, `u`, `p`, `c`, `s`, `o`, and `enter` explain why the action is
unavailable instead of acting; `r` still refreshes. The page and session panel
never open a foreign native session. An unadopted legacy run with no harness
identity is gated the same way.

### Loading

The TUI part is exported as `./tui`. OpenCode loads it with the package's server part. For a TUI connected to a remote server, make sure the plugin is available in the TUI's plugin configuration as documented by OpenCode.

If no run appears, the page shows an explicit message. Runs are stored in the plugin storage of the server that started them; a TUI connected to a different server will not see another server's runs.

The page and panel also check the server plugin version through `capabilities`. If the TUI and server parts differ, they show a version-mismatch message instead of loading forever. Restart OpenCode after updating the plugin, and make sure the old `opencode-agent-workflows` package is removed from `opencode.json(c)` and `cli.json`.

## Desktop GUI

The package ships a native OpenCode Desktop GUI part, `./gui-experimental`,
implemented in Psychoscript for the OpenCode Desktop 2.6.6 plugin contract
`1.22`.

### What it shows

- The generated Mermaid graph rendered with native `ui.markdown` as a fenced
  `mermaid` block; its source carries state classes for renderers that support
  them.
- An adjacent native node list with theme-token state badges for active,
  completed, rejected, failed, paused and pending nodes, node details, and
  child sessions grouped under their call nodes.
- Run status, current node, revision, failure reason, blocker, and pending
  permission count.
- The active harness capability lines and warnings in the panel header, labeled
  **Active harness**.
- Click a node to open its native session. A node without a session shows a toast instead.
- Buttons for changing runs, opening the active session, pause, resume, respond to a human step, and cancel.
- Live updates from `rpc.flowgraph.runUpdated`, with polling as a fallback.

A foreign-harness run adds a read-only line to the header; its picker title
appends ` · <id>`. Selecting it opens its graph read-only in the current
session's Workflow panel, loaded by that run's directory and ID. A run without a
harness identity is labeled ` · read-only` and opens the same way. The header
shows the run ID, full directory, revision, and ownership line; Open active
session, Pause, Resume, Respond, Cancel, and child session buttons are disabled
with the reason `Unavailable for <id> runs` (or `Read-only run` without an
identity). Node clicks and the run picker do not open a foreign native session,
and a foreign/legacy run never triggers a native session lookup or waits for a
run session. The Runs button remains enabled. Desktop cannot open a panel without a
session, so selecting a read-only run with no session open shows
`Open a session first: the read-only graph opens in that session's Workflow panel.`
The target clears when the panel closes or an owned run is selected; it is not
persisted. Owned runs keep their existing session-opening flow; the graph title
reads `Inspecting <workflow>` and the metadata line adds the run directory.

### Multiple runs

Each workflow run has its own root session. Opening a run opens that session's tab and adds a graph panel to it, so several runs can stay open as separate graph tabs.

The **Workflow** command opens a run picker containing every run on the current server, across projects and worktrees. The **Runs** button in the graph panel reopens it. An unrelated session never silently shows another run's graph; a foreign run appears only when explicitly opened into that session's Workflow panel. If some project or worktree locations cannot be listed, the picker title appends ` · N location(s) unavailable`, and an empty picker says `No workflow runs visible; N location(s) unavailable.` instead of claiming there are no runs.

Runs are stored in the plugin storage of the server that started them. The GUI calls the server plugin through `Server.RpcAsync` on the panel's server, so the TUI and Desktop must use the same server to see the same runs.

### Global supervision and notifications

The Desktop part starts one execution supervisor per window when the plugin
loads, independent of whether a FlowGraph graph or the global panel is mounted.
It enumerates the directories of known sessions across servers and calls
`supervision` for each distinct project directory. The server method reads the
project key's complete run inventory, so sibling worktrees appear as separate
executions grouped under their shared project identity. Only projects that
return executions are shown; unrelated OpenCode workspaces are not.

The portable projection in `src/supervision.ts` derives attention from engine
facts: a human gate, a confirmed terminal failure, a confirmed interruption or
manual recovery, and a permission wait. Automatic recovery retries are not
attention. Connection failures preserve the last snapshot and show a stale
warning; they never turn an execution into a failure or completion. Progress is
shown as active node/agent stages, branch count, completed activity count and
elapsed execution time, never as a percentage.

The native right-hand panel opens from **Workflow activity** or from the compact
titlebar attention item. It groups by logical project, filters by project, and
collapses recent terminal executions. Opening a card targets that run in the
existing Workflow graph panel in its session. An associated session header can
show its own workflow stage or attention condition and links to the same graph;
there is no per-conversation copy of the global overview.

Native notifications are emitted only for new notifiable attention conditions.
A deterministic ID based on server, project and condition occurrence lets the
host deduplicate repeated observations and multiple windows. Hydration and
reconnection snapshots are silent, so neither a reload nor a disconnect replays
old alerts. Notification clicks open the session and target the execution's
graph. Dismissing an OS notification does not change execution state.
Permission waits stay visible in the panel but use the harness's native
permission notification instead of a second FlowGraph alert. Completion and
cancellation notifications are not emitted.

FlowGraph owns workflow-level intervention notifications. When a Taskfeed job
contains a FlowGraph execution with an actionable condition, Taskfeed should
suppress its generic task-failure notification and link to the FlowGraph run;
FlowGraph does not inspect Taskfeed metadata or require Taskfeed to operate.

### Requirements

- OpenCode Desktop 2.6.6, which implements GUI plugin contract `1.22`.
- The plugin must be configured in `opencode.json(c)` (global or the active local project).
- The GUI manifest declares only `capabilities = ["server-rpc"]` for `Server.RpcAsync`.
- The server part must load successfully. A plugin whose server part fails has no GUI.

### Native plugin layout

The package exports `./gui-experimental` as `./gui/plugin.toml`; OpenCode Desktop
loads and types-strips the folder directly, with no bundle build step:

```text
gui/
├── plugin.toml   FlowGraph manifest (contract 1.22, entry init.ts, server-rpc)
├── init.ts       plugin.defineWindow: panel, global activity, session chip, notifications
├── model.ts      RPC/presentation helpers for the existing FlowGraph RPC
├── supervision.ts project grouping, stale handling, notification deduplication
└── tsconfig.json extends @opencode/plugin/gui-experimental/tsconfig.json
```

The panel uses native `ui.*` components (`ui.col`, `ui.markdown`, `ui.frame`,
`ui.badge`, `ui.collapsible`, `ui.button`) and formats state with semantic
tokens. It does not inject CSS, manipulate the DOM, or bundle a browser
Markdown/Mermaid renderer. The server RPC and TUI graph use the stable
structured `getRunGraph` model, so changes to the GUI part do not affect the
orchestrator.

Run `bun run typecheck:gui` (also part of `bun run typecheck` and CI) and
`bun run verify:pack` to validate the authoring types and packed manifest. Local
Desktop development uses the documented flags:

```sh
opencode-desktop --plugin-dir ./gui --plugin-hot
opencode-desktop --plugin-index --plugin-dir ./gui
```

The Desktop GUI API is experimental and may change between OpenCode releases.

## Mermaid

Mermaid is derived output, never an input or execution format. `renderMermaid(graph)` is a pure exported function; the RPC returns the same string. Output is deterministic, uses synthetic safe node IDs, and escapes labels. No `click`, `style`, or other executable directives are emitted.

```mermaid
flowchart TD
    n0["Developer"]
    n1["Reviewer"]
    n2["Security"]
    complete["Complete"]
    fail["Failed"]
    n0 --> n1
    n1 -->|approved| n2
    n1 -->|changes_requested| n0
    n1 -->|blocked| fail
    n2 -->|approved| complete
    n2 -->|changes_requested| n0
    n2 -->|blocked| fail
```
