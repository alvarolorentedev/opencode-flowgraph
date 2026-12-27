# Operations and recovery

## Run lifecycle

Statuses: `running`, `pausing`, `paused`, `blocked`, `completed`, `failed`, `cancelled`.

`completed` means a root workflow reached its `complete` terminal. `failed` means a root workflow reached its `fail` terminal or execution failed before a terminal. A historical terminal route pause is reported as `failed`, never as a resumable pause or a cancellation.

`blocked` means all remaining branches need a native permission decision, a human decision, or explicit retry. While a sibling can make progress, the run stays `running` and exposes the blocked step separately.
Flowgraph settles the grouping session when every remaining branch is waiting for human review and no node is active. The run stays available for the review decision. Restart reconciliation observes runs at their recorded location and checks harness ownership before settling a paused or terminal grouping session.


- Each run has a stable root session. Agent steps use fresh native child sessions by default, including steps from called workflows. With a harness that reports `sessions.reuse`, the same node/agent conversation is resumed on internal loop revisits and on authorized later runs sharing the same opaque `contextID`; without `contextID` reuse stays run-local. Separate nodes/agents keep independent sessions and permissions. OpenCode wakes the run-scope session when a child finishes, but the plugin rejects every tool execution in a run-scope session at the `execute.before` boundary, including automatic completion and cancellation wakeups. Run-scope identity comes from durable session metadata or the current adapter's verified registration, so protection survives plugin restarts and covers historical, paused, and terminal root sessions. If run-scope classification cannot be verified, the current tool call fails closed and classification is retried on the next call; ordinary child and unrelated sessions keep their normal tools and native permissions. Human steps use no session; their decision is recorded against the root session.
- Native session reuse is an association only, never a conversation store: the engine persists the native session reference, compatibility continuity key, last run/step/prompt identity, and timestamps per project/context/workspace/harness/workflow/call-path/node/agent. It validates the previous step completed and the adapter proves the native session compatible and quiescent before reuse. Missing, incompatible, or definitively unusable sessions fall back to a fresh session; active or unknown state blocks without a duplicate turn or fresh bypass. Every invocation still has a fresh `stepID`/`promptMessageID` fence and stale reports or tool calls cannot advance a newer invocation. Task completion does not delete native conversations. `retireContext` removes this project's associations and tombstones the context so old sessions are never resumed.
- Separate runs in the same checkout can execute concurrently. They share the files and can conflict if agents write the same paths.
- The root workflow and all referenced definitions and hashes are snapshotted at start. Native agents are resolved when each session starts, so changes to agent definitions affect later steps.
- A user pause drains admitted steps and preserves pending branches. A run blocked on a native permission or human decision is not paused; resolve the permission or answer the human step. The CLI starts the drain loop for a run whose previous process exited, so an interrupted active step becomes an explicit blocker and then pauses. A root `complete` is the only successful terminal; a root `fail` records an unsuccessful execution and every child `fail` follows the caller's declared route.
- A node timeout persists `engine_timeout` stop intent before requesting interruption and keeps observing the same execution. A confirmed stop with safe replay evidence can schedule automatic recovery from the existing node checkpoint. Otherwise the branch waits as `node_interrupted` for `resumeRun` with `confirmRetry: true`. A genuinely uncertain stop retains its session and report access during reconciliation.
- A verified transient interruption or transient provider failure may schedule automatic recovery only when the prior submission is inactive, permissions are known clear, native cleanup is confirmed, replay safety is proven by tool audit, and `max_recovery_attempts` remains. The engine persists the absolute retry time and consumes the attempt when scheduling it, so restart countdown continues without charging again. Backoff is capped exponential with jitter and respects native retry-after. Missing or unsafe audit evidence, unknown cleanup or permissions, user cancellation/pause, and exhausted budgets block for manual recovery.
- The workflow execution budget excludes time when every remaining branch is explicitly waiting. Native permission waits also suspend the affected node clock. The absolute wall-clock limit is seven days from run start. A verified retry can receive one persisted extension of up to its configured node timeout, sized to fill the gap in the remaining workflow budget.
- A waiting human step checkpoints as a branch blocker. It never prompts, never times out as a node, and survives restart until `respondRun` records the decision.
- Cost and token usage are provider-reported estimates. `usage.complete: false` means the numeric usage is only a partial observation; a missing `complete` field on a legacy record is also treated as unknown, never as confirmed zero. A running session is a partial observation. Terminal accounting is complete only when final provider totals were actually retrieved; failed retrieval or missing totals is not confirmed zero. Observed usage and tool audit are retained for successful, failed, interrupted, cancelled, and ambiguous steps. Repeated cumulative observations for one persisted step replace rather than sum; a later unavailable observation preserves prior usage and audit. Multi-turn steps aggregate usage from all distinct persisted native turns. Audit entries carry `nativeID` and are scoped by step/turn for idempotent deduplication. The aggregate mutation count is independent of the 200 retained entries; replay older than the retained window is ignored by timestamp, with a documented limitation for same-timestamp/out-of-order replay.
- Cancellation separates request, acceptance, and confirmed termination. `cancel.interruptAccepted` is not proof that native work stopped. If re-inspection cannot confirm termination, the run is still cancelled but the active step remains visible as `ambiguous` with `native_cleanup_unconfirmed`, `cancel.nativeStopConfirmed` is false, and no graph advance or resume occurs. Native turn termination also does not imply background-work termination; detected background work with unconfirmed cleanup preserves the blocker and execution evidence and blocks advancement/retry until resolved. A valid report that races cancellation is recorded as completed work without advancing.
- New optional state fields are read by newer builds; old records without them remain valid and report unknown completeness. Older strict schemas may reject newer records, so downgrading a store is not supported. FlowGraph does not cap or truncate objectives or prompts; an older strict FlowGraph version cannot read a stored run whose objective exceeds its former 16 KiB limit, and older strict capabilities readers cannot parse `maxObjectiveBytes: null`.
- Restart reconciliation protects workflow state, while external tool effects can still repeat after a confirmed retry.

## Execution model

The scheduler checkpoints the runnable branches, active sessions, pending joins, and call frames. Before prompting an agent, it reserves a step slot and records the session and prompt ID. The root budget applies across all branches and calls. Each completion records the step, then advances its branch and updates the join in one run checkpoint. Cancel, fatal failure, and timeout stop admission and request interrupts for that run's outstanding sessions.

## Structured reports

The first valid report persisted for a run/step is canonical. The store
serializes that check per step:

- an identical resubmission with the same report reference returns the stored
  report and is not persisted twice, even after the per-step attempt cap;
- a conflicting result for the same reference is rejected;
- a different reference for the same step is rejected without changing the
  canonical report;
- invalid or undeclared outcomes and reports outside an active invocation are
  rejected before persistence.

This is single-server serialization, not distributed exactly-once. A retried
node can still repeat external side effects. OpenCode transports reports through
`flowgraph_report`; other transports use their native structured output and
`syntheticReportRef`.

## Storage

Runtime state lives in OpenCode plugin storage, keyed by project:

```text
v1/runs/<projectID>/<runID>
v1/steps/<projectID>/<runID>/<stepID>
v1/reports/<projectID>/<runID>/<stepID>
v1/run-sources/<projectID>/<runID>
v1/run-harness/<projectID>/<runID>
v1/run-context/<projectID>/<runID>
v1/run-reuse/<projectID>/<runID>/<stepID>
v1/workflow-backups/<projectID>/<workflowID>/<hash>
v1/idem/<projectID>/<sha256(requestID)>
v1/session-associations/<projectID>/<scope>/<associationHash>
v1/retired-contexts/<projectID>/<sha256(contextID)>
```

`<scope>` is the run identity when no context is supplied, or a hash of the
opaque `contextID`. Association records contain no transcript or conversation
history; retirement removes only that project's context-scoped associations and
adds a tombstone.

Workflow definitions are harness-independent YAML files directly in `.flowgraph/`. The resolver falls back to an existing `.flowgraph/workflows/` directory, then an existing `.opencode/workflows/` directory; the existence of `.flowgraph/` alone never shadows them. OpenCode runtime checkpoints stay in OpenCode plugin storage and are never written into the repository. The standalone CLI keeps its state in `.flowgraph/state`, which lives inside the checkout and can contain objectives and native session references; add it to `.gitignore`, and do not commit or share it. State files and nested directories are not workflow definitions. OpenCode keeps its plugin storage as before.

The `run-harness` sidecar records which adapter created a run. `RunRecord` is unchanged, so existing runs remain readable by older binaries; older binaries simply ignore the sidecars. No migration is required. A run without a sidecar is a legacy run: OpenCode adopts it; a different adapter refuses to resume it. This prevents one harness from controlling another harness's native sessions. Foreign run views use the stored sidecar and permissions only; they never query the other harness's live session. The `run-context` sidecar stores the opaque task context identity used for native session reuse; it is likewise ignored by older binaries and never logged or prompted. The `run-reuse` sidecar marks an active step waiting for its associated native session to become reusable; wait state stays outside `RunRecord`, which keeps its existing `prepared` phase for that step. Older binaries can read the run record, but they ignore this sidecar and do not honor the reuse wait, so resuming such a run on an older binary may handle that step without reuse safety checks. Downgrading a store is not supported (see `docs/architecture.md`); roll back by keeping the newer build or restoring a backup.

`FileSystemStoragePort` keeps a 16 MiB per-value size safeguard. An oversized
write is rejected explicitly with a storage-limit error and never truncated;
when this happens during `startRun` before the run record becomes durable, the
source and harness sidecar are cleaned up and no idempotency entry, admitted
run, or runner start is created. The CLI reports this as exit `1` with error
code `storage_limit`; RPC reports `invalid_input`. The objective itself has no
FlowGraph application cap.

Storage has no transactions or compare-and-swap. A host-local file lock protects ownership of each run. The same host-local lock serializes session-reuse admission for one association, so two processes cannot resume one native session at the same time. After an unclean shutdown such as `kill -9`, a run's ownership lock stays claimed until its stale window expires (about 120 s by default); until then, `pause`/`resume`/`cancel` on that run exit 1 with `another instance owns this workflow run`, and the lock is never silently stolen by another controller. In-process serialization protects run transitions, idempotent start admission, and the stored-run cap. Control RPCs require the current revision. Use one OpenCode server per project database. The standalone CLI shares the same host-local run lock but uses `.flowgraph/state`; do not run two CLI controllers for one run. Its filesystem storage writes whole values atomically and resolves same-key concurrent writes last-write-wins; it does not claim distributed compare-and-swap.

The recovery grace (`recoveryGraceMs: 5_000` by default) controls when unresolved restart inspection is shown as ambiguous. A verified live execution keeps its remaining execution budget. Flowgraph continues observing ambiguous executions and gives native stop requests a separate 30-second reconciliation window.

### Migrating workflows to `.flowgraph`

Move supported workflow files directly into `.flowgraph/`. FlowGraph does not
move or delete existing definitions. It selects one directory at a time and
warns when using an old location or when multiple locations contain definitions.
If two directories contain the same workflow name, resolve that conflict before
moving files; FlowGraph does not merge or overwrite them.

For files in the previous nested directory, move them one level up:
```sh
mkdir -p .flowgraph
git mv .flowgraph/workflows/*.yaml .flowgraph/
```

For files in `.opencode/workflows/`, move them into `.flowgraph/` instead:
```sh
mkdir -p .flowgraph
git mv .opencode/workflows/*.yaml .flowgraph/
```

Run only the command for the source directory you use. Keep `.flowgraph/state/`
in place; it is runtime storage and requires no migration.

Workflow file stems and `name` fields do not change. Existing runs keep their
embedded workflow snapshot, so moving the YAML file does not invalidate them.
The plugin logs a warning, Codex includes it with discovery and setup results,
and the CLI prints it to stderr until the old definitions are moved.

### Upgrading to FlowGraph 2.0 terminal semantics

FlowGraph 2.0 replaces the terminal `pause` destination with `complete` and
`fail`. Update authored workflow files:

- replace terminal `pause` targets with `fail`;
- replace call-node routes `{ complete, pause }` with `{ complete, fail }`;
- rename any node whose ID is `fail`, which is now reserved.

Historical snapshots that still contain `pause` remain readable. Existing
terminal route pauses are projected as `failed` with a `workflow_failed`
failure; they are not cancelled or resumable. No state migration is required.
Do not downgrade after a new run contains a `fail` terminal: older engines do
not understand that name.

Add `.flowgraph/state/` to `.gitignore` before starting a CLI run. It holds run
records, objectives, and native session references and must not be committed.

### Upgrading for uncapped objectives

FlowGraph no longer imposes an objective or prompt byte cap or truncates
assembled prompts. Public contract changes:

- `capabilities.limits.maxObjectiveBytes` is now `null` (no application cap)
  instead of `16384`. New clients should accept `number | null` so they can still
  read older servers that report a finite value.
- Older strict client schemas that require a positive integer cannot read
  `null`; upgrade FlowGraph and Taskfeed together and relax that schema before
  connecting an older client to a new server.
- Older strict FlowGraph versions cannot read stored runs with objectives over
  16 KiB and cannot parse the new capability value. Do not downgrade while such
  runs exist; keep a state backup if rollback to an older strict reader is
  required.
- Objective content is preserved in full through admission, persistence,
  restart recovery, nested workflow calls, and harness dispatch. Transports,
  harnesses, and storage backends may still have real infrastructure limits;
  those are reported explicitly without silent truncation or false admission.

## Restart and recovery

| Crash point | Recovery |
|---|---|
| Before prompt admission | Reconcile the exact session and submission. Retry a prompt only when non-admission is proven. |
| Prompt admitted, node still active | Continue observing the same execution under its remaining budget |
| Node succeeded and valid report exists | Persist the step and continue |
| Node succeeded but report is missing | Use the remaining correction attempts where the adapter supports corrections |
| First valid report exists | Complete the step; later duplicate/conflicting submissions cannot replace it |
| Node failed or interrupted | Retry verified temporary native failures automatically when replay is proven safe. Permanent failures fail the run. Unsafe, unknown or exhausted interruptions wait for confirmation. |
| Node timeout | Persist stop intent, interrupt the native session, recover automatically after a confirmed safe stop, or block as `node_interrupted` (or `ambiguous_node` if stop is unconfirmed); unsafe cases require `confirmRetry` before a fresh session (timeout retries stay fresh rather than resuming the interrupted conversation) |
| Reused session active or unverifiable | Block as `ambiguous_node`; never create a fresh substitute or submit a duplicate turn; re-check until quiescent or an explicit safe checkpoint applies |
| Context retired | `retireContext` removes only this project's associations and tombstones the context; old native sessions are never resumed, and native history is never deleted |
| No terminal idle outcome | Block with `ambiguous_node` |
| Branch waiting at a human step | Preserve the `human_input` blocker; do not prompt |
| Branch arrived at a join | Preserve the arrival and reconcile outstanding branches |
| Known permission pending | Wait for explicit approval/denial; `confirmRetry` cannot bypass it |
| Permission state cannot be proven | Block; `resume` refuses without confirmation. A confirmed retry cancels the affected execution, verifies it stopped, and only then retries |
| Run belongs to another harness | Read-only; `resume` and control refuse |
| Copilot active work interrupted by a process exit | The adapter persists identity/admission/terminal evidence and reattaches with `resumeSession` (`continuePendingWork: false`) without resending the prompt. It restores a terminal state only from persisted or verified native evidence with no newer activity; missing/ambiguous admission, unconfirmed sends, report-before-idle, lost connections and mismatched bindings block as `ambiguous_node`. Pending approvals and background cleanup are not assumed to survive restart |
| Automatic recovery attempts exhausted | Preserve the safe checkpoint and require explicit retry confirmation |
| Run deadline expired | Fail with `run_timeout` |

## Abrupt termination and admission lookup

`startRun` writes the run record, workflow source, harness sidecar, and
idempotency key before it returns the acknowledged run. An abrupt termination
(for example `kill -9`) can therefore leave an admitted run that the client
never received in the `startRun` response.

- Reopen the same project storage and harness context. `getRun(runID)` works when
  the client persisted the run ID; `findRun({ requestID })` works when it
  persisted only the request identity.
- `findRun` reads the idempotency index and falls back to the complete,
  paginated project inventory. A crash between the run record and the index is
  covered by the fallback. A crash before the run record leaves no admission and
  `findRun` returns `not_found`.
- `not_found` is positive evidence only for that project storage. The OpenCode
  plugin and the standalone CLI use different backends; a different server or
  project database is a different scope. A record whose canonical project
  differs from the active project (for example a stale sibling-worktree record)
  is inconsistent evidence: `findRun` raises `invalid_state` instead of
  returning `found` or `not_found`, so the caller cannot mistake it for an idle
  worktree.
- An unreadable or corrupt inventory is an RPC error (`unavailable` or
  `invalid_state`), never `not_found`. Keep the execution reservation and
  re-observe.
- Recovery never re-prompts an admitted node. A checkpoint in `prompting` or
  `ambiguous` whose native admission cannot be proven becomes an
  `ambiguous_node` blocker and requires `resumeRun` with `confirmRetry: true`.
  Confirmed retry verifies the previous execution stopped before it replaces it.
- A killed process can leave its run ownership lock claimed until the stale
  window expires (about 120 s). Recovery waits for that window and never steals
  a live-looking lock.

Reproduction used by the regression suite: start a run with a harness that keeps
the native turn active, `kill -9` the process, then open the same state with a
new runtime. `findRun(requestID)` returns the same run, the checkpoint and any
completed step are intact, and a second `startRun` with the same `requestID`
returns the same run without submitting the prompt again. The suite covers a
crash before any run write, a checkpoint written before acknowledgement, a
checkpoint written after acknowledgement, a terminal run, and an unreadable
inventory. The restart suite uses a real child process and
`FileSystemStoragePort`; the service suite covers the unreadable-inventory,
dangling-index, and failed-idempotency-write cases.

For Taskfeed: persist the request identity before calling `startRun`. After a
restart, call `findRun` with that identity on the same project storage and
harness context, and establish that no admission is still in flight before
acting. `found` means adopt the run and keep observing. `not_found` proves
absence only from that queried storage at that moment:

- Uncertain admission, no contrary evidence: the request identity is persisted
  but no run ID or other admission receipt was ever observed, the verified
  storage is intact and the scope is the same. Retire only the stale request
  and retry while preserving the worktree, commits, candidate, and PR.
- A known or suspected admission followed by `not_found`: a run handle or prior
  admission receipt exists, or admission may still be in flight. The result is
  inconsistent/unknown, not non-admission. Keep the execution reservation, do
  not retire or retry, and re-observe. Retry only after the provider or harness
  affirmatively settles the original execution; a missing record cannot prove
  that a known execution stopped.

Any RPC error, a full `listRuns` page, or an out-of-scope record
(`invalid_state`) stays ambiguous: keep the reservation and re-observe. Do not
infer non-admission from `listRuns`, which is capped at 200 while the project
cap is 500.

Recovery preserves completed steps and join arrivals. A step that finished before the last checkpoint is reconciled from its saved result or native session and report. Existing sequential records are read in place and resume with one branch. A user `pause` drain is not restart reconciliation and does not consume `max_recovery_attempts`; an interrupted or retried pause stays `pausing` and remains resumable. If a native permission appears while the drain waits, the CLI stops with exit `1`, leaves the run `pausing`, and prints the resume command; resolve the permission before resuming.

`resumeRun` with `confirmRetry: true` authorizes another attempt at the affected checkpoint. Flowgraph verifies prior execution and background cleanup before replacing a native execution and saves any valid completion that raced the interrupt. The retry preserves prior steps, usage, audit, the grouping session, and healthy sibling branches. Resolve any known pending native permissions before resuming. External tool effects may repeat on a confirmed retry.

An agent node can declare `retry_on` outcomes that route back to that node. Flowgraph saves the report and retries from the same branch within the recovery and step limits. A workflow can route a canonical `no_change` outcome to `complete` when inspection establishes that implementation is unnecessary.

Upgrade Flowgraph and Taskfeed together before enabling these routes in a Taskfeed project. Existing runs retain their saved workflow definitions. Preserve a state backup if rollback to an older, strict record reader is required.

Node sessions are child sessions of the workflow-run session, preserving native grouping, child navigation, and OpenCode's restart ownership rules. OpenCode admits a `<subagent>` or `<background-result>` notice and wakes the parent whenever a child finishes or is cancelled; there is no supported opt-out that keeps the native link. The run-scope session adds no permission rules of its own, so each node session keeps the selected agent's configured native permissions and the host's policy. Instead, the plugin installs an execution-boundary guard: run-scope sessions cannot execute file modification, shell, Git, subagent, MCP, custom, codemode, report, or memory tools. The guard classifies sessions from their durable OpenCode metadata (`plugin: flowgraph`, `kind: workflow-run`), caches bounded successful classifications, deduplicates concurrent lookups, and fails closed as `unknown` without caching when metadata or ancestry cannot be verified. Its model errors and rejected root tools never fail or advance the workflow. Set the optional `coordinatorModel` to choose the model for these run-scope turns. OpenCode's native restart sweep resumes top-level orphaned claims and releases orphaned child claims, so the OpenCode adapter owns node-session reconciliation. Direct OpenCode harness mode installs no hooks, so it reports `sessions.runScope: false`, cannot create a run scope, and refuses `createSession`, `submit`, `recoverSession`, and `resumeSession` when proposed or existing session metadata or recursive parent/`runSessionID` ancestry connects to a workflow-run root, or when that ancestry cannot be verified within the bounded traversal.

Session titles are presentation-only. The grouping session uses a readable title from the workflow name and objective, and child sessions use a concise deterministic `<Node> · Step <n>` fallback because supported OpenCode releases do not automatically title API-created sessions without a title. Titles never affect run/session identity, metadata, navigation, graph association, or recovery, and existing or manually renamed sessions are never modified.

## Failure boundaries

- Missing/invalid report after bounded corrections: node/run fails.
- Explicit workflow `fail`: run fails with `workflow_failed`; the terminating step remains available through `failure.stepID` and `getRunStep`.
- Historical snapshot with a now-reserved node ID: fail with `invalid_workflow_snapshot`; do not reinterpret the node as a terminal.
- Native failure or interruption: explicit failure or blocked state.
- Permission pending: blocked, never auto-approved.
- Human step pending: blocked with `human_input`, never auto-answered.
- Ambiguous active node after restart: blocked, never automatically re-prompted.
- Ambiguous Copilot session/admission or connection loss after restart: blocked as `unknown`; durable records that cannot be read, parsed, or bound are fail-closed.
- Storage corruption: invalid state, fail closed.
- Duplicate runners are excluded by the per-run ownership lock.

## Permissions and Git

- Native permissions are respected.
- Pending permission requests are surfaced through `getRun` and native sessions.
- The plugin never auto-approves a permission.
- The Copilot CLI adapter denies every tool request by default. Its opt-in `--copilot-permission-policy workspace` approves only one-shot symlink-safe canonical workspace reads/writes outside FlowGraph/harness protected paths, and rejects shell, URL, MCP, memory, hooks, other custom tools, managed approvals, sandbox bypasses, and persistent approvals. `flowgraph_report` remains available as the structured result tool. Pending approvals are listed from native events plus `pendingRequests`; query failure is `unknown`, never `none`. An embedding host may supply explicit per-request `approve-once`/`reject` decisions through `permissionDecision` or `resolvePermission`; the CLI has no interactive approval command, and durable permission survival across restart is not claimed (`permissions.survivesRestart: false`).
- Copilot sessions persist bounded adapter records via the shared storage port (`v1/copilot-sessions/...`) with native session/submission identity, admission evidence, terminal observations, and per-turn usage/audit, never prompts or transcripts. After a restart, `recoverSession`/`inspect` lazily reattach with SDK `resumeSession` (`continuePendingWork: false`), re-supply non-persisted configuration, and never send. Crash before intent or a proven absence remains `not_admitted`; recorded intents/admitted turns without terminal proof, report-before-idle crashes, routine shutdowns, and lost connections block as `unknown` instead of re-prompting. Persisted terminal evidence is restored only after binding is verified with no newer submission. Abort acceptance is not stop confirmation; only an inspected terminal `cancelled`/`interrupted` proves cancellation. Copilot background work remains `unobservable`, so cleanup is never inferred from abort acceptance or lost connection.
- The plugin adds no Git side effects: no branches, commits, pushes, pull requests, worktrees, or release process.
- Agents may use Git under their own native permissions and project policy.
- Background `subagent` and `shell` calls are rejected inside workflow sessions by default because they would outlive the agent step. Set the plugin option `allowBackgroundWork: true` to opt out; the reported `security.backgroundWork` then becomes `unobservable` and the TUI/GUI show the background-work warning.
- The optional `coordinatorModel` plugin option sets a model only for the run-scope session. Node agents keep their own configured models. It accepts `"provider/model"` (optionally `"provider/model#variant"`) or an object `{ "providerID": "...", "id": "...", "variant": "..." }`:
  ```jsonc
  {
    "plugins": [
      {
        "package": "@alvarolorentedev/opencode-flowgraph",
        "options": { "coordinatorModel": "opencode-go/deepseek-v4.1-flash" }
      }
    ]
  }
  ```
  It is not required for workflows with explicitly configured agents. Node sessions stay native children of the run scope for grouping and restart recovery, and OpenCode wakes the run scope after child activity; this option chooses the model used for those run-scope turns instead of the global default. Without it, the run scope uses the global default and any error from that turn is ignored. A run-scope model error never fails, blocks, or advances workflow execution. Root model turns are still allowed to wake, but the execution guard rejects every tool call they attempt.
- The run-scope session adds no permission rules. Workflow nodes use each selected agent's configured native permissions and the host's policy; Flowgraph does not redefine them. The root-only execution guard is enforced in the OpenCode adapter hook, never through inherited session permissions, so child sessions keep their configured capabilities.
- If an adapter detects background terminals but cannot confirm cleanup, the affected node is marked ambiguous and the workflow does not advance. Confirmed cleanup allows normal continuation. Incomplete detection remains covered by the honest `unobservable` capability.
- Workflow nodes cannot modify protected configuration paths: `.opencode`, `.flowgraph`, `opencode.json`, `opencode.jsonc`, `AGENTS.md`, `.git`, and `.github`. This covers workflow definitions and CLI state. Known file tools (`edit`, `write`, `patch`, `apply_patch`) are blocked directly; shell commands are matched by a best-effort command-text guard. Reads remain allowed.
- Add project-specific protected paths with the plugin option `protectedPaths: ["infra", ".env"]`. The reported capability is `security.protectedPaths: "best_effort"`, not `"tool_hook"`.
- The shell guard is heuristic, not a sandbox. It can miss interpreters and scripts (`python -c`, `node -e`, a checked-in script), commands it cannot classify, tools other than the named file tools, and symlinked paths; it can also reject a harmless command that reads a protected path next to a redirect. Native OpenCode permissions remain the security boundary. A full filesystem sandbox or native restriction would be a separate architectural change.
- Workflow file writes are restricted to the resolved workflow directory (`.flowgraph`, the previous `.flowgraph/workflows`, or legacy `.opencode/workflows`), reject symlinks/path traversal, use atomic replacement, and require the current content hash.
