# Architecture

Flowgraph is a workflow engine with a harness adapter. OpenCode is the reference adapter; the Codex App Server and GitHub Copilot SDK adapters are also implemented. The core owns the graph, the scheduler, durable state, recovery, and observability. The adapter owns native agents, sessions, models, tools, permissions, and structured-result transport. The same native adapters are also exposed directly to hosts that do not run a workflow, under `./harness`, `./harness/opencode`, and `./harness/codex`.

## Ownership

### Core owns

- YAML parsing, validation, graph construction, and Mermaid generation.
- Complete objective persistence and prompt assembly without application-level
  objective or prompt size caps or silent truncation; the harness/model owns
  context-window management and compaction.
- Node admission, conditional routing, cycles, parallel forks/joins, nested workflow calls, and limits.
- Checkpoints, run/step/report records, revisions, idempotency, and run ownership.
- Recovery and reconciliation policy.
- Structured-result validation, attribution, duplicate handling, and persistence.
- Run lifecycle and the public service/RPC contracts.
- The decision of which node runs next. An agent never advances the graph.

### The adapter owns

- Native agent discovery and selectability.
- Native session creation, prompting, observation, and cancellation.
- Native model/provider selection.
- Native permission requests and approvals.
- Structured-result transport.
- Harness-specific security enforcement and recovery inspection.

The adapter must not decide transitions. It reports what happened; the core decides what happens next.

## Terminal semantics

Workflow definitions have exactly two terminal destinations: `complete` succeeds
and `fail` records an unsuccessful workflow execution. `pause` is an execution
lifecycle operation, not a workflow terminal. A successful agent step can route
to `fail` without marking that step failed. Nested workflows expose their
terminal through the caller's declared `complete` or `fail` route.

Historical snapshots may still contain `pause`; they remain readable and a
route pause is projected as `failed`, never as an intentional cancellation or a
resumable pause. See [`operations.md`](operations.md#upgrading-to-flowgraph-20-terminal-semantics).

## Module layout

```text
src/
  adapters/opencode/       OpenCode plugin adapter
    runtime.ts             Structural connection + HarnessAdapter implementation
    plugin-context.ts      Plugin-only Context type (tool/storage/RPC/UI surfaces)
    report-tool.ts         OpenCode flowgraph_report tool
    run-scope-guard.ts     Run-scope metadata classification, bounded cache, and lookup guard
    tool-hooks.ts          Run-scope execution guard, protected paths, and background-work policy
    results.ts             OpenCode usage/audit normalization
    rpc/                   OpenCode Rpc.define surface and error mapping
  adapters/codex/          Codex App Server adapter
    native.ts              Shared native session core (no workflow/result imports)
    app-server.ts          App-server process transport
    harness.ts             Workflow result/correction wrapper over native.ts
    mcp-server.ts          Codex MCP plugin composition
    graph-view.ts          Shared MCP Apps graph UI (read-only on Codex; negotiated controls on Copilot)
  adapters/mcp/            Shared MCP server composition for Codex and Copilot
    server.ts              Tool/resource registration, app-context tokens, and host capability gating
  adapters/copilot/        GitHub Copilot SDK adapter (lazy SDK loader)
    sdk.ts                 Dynamic import boundary for @github/copilot-sdk
    profiles.ts            Native Markdown profile discovery/mapping
    permissions.ts         Deny/workspace plus host per-request permission policy
    harness.ts             HarnessAdapter implementation with durable session recovery
  harness/
    index.ts               Public NativeHarnessAdapter contract/version/types
    opencode.ts            Direct OpenCode factory over runtime.ts
    codex.ts               Direct Codex factory over adapters/codex/native.ts
  runtime/
    create.ts              Harness-independent runtime factory and lifecycle
    index.ts               Public runtime export
  storage/
    filesystem.ts          FileSystemStoragePort
    index.ts               Public storage export
  memory/
    index.ts               Standalone task-scoped memory module (no Flowgraph imports)
  execution/
    harness.ts             Portable adapter contract
    memory.ts              Flowgraph scope mapping, provenance and report capture
    memory-tools.ts        Server-bound memory tool handler shared by adapters
    report-intake.ts       Structured-result validation and persistence
    runner.ts              Scheduler, controls, recovery
    checkpoint.ts          Portable branch/call/join state machine
    lifecycle.ts           Shared terminal, resumability, and control decisions
    prompts.ts             Complete, delimiter-escaped prompts; completion instruction is adapter-supplied
    results.ts             Portable usage merge and outcome assertion
    run-graph.ts           Structured observability and ownership-aware controls
  workflow/                YAML, graph, validation, Mermaid, root resolution
    root.ts                Shared neutral/legacy workflow-directory resolver
  state/                   Store, keys, types, locking
    associations.ts        Native session association identity keys
  service.ts               Workflow/run facade
  contract.ts              OpenCode RPC schemas
  core.ts                  Portable public schemas/contracts
  cli.ts                   Standalone `flowgraph` executable
  index.ts                 Thin OpenCode plugin composition root
  rpc.ts                   Public OpenCode RPC re-export
  tui.tsx / ui/            OpenCode TUI surfaces and shared UI helpers
    ui/harness.ts          Pure harness capability and foreign-run copy
gui/                       Native OpenCode Desktop Psychoscript GUI part
  plugin.toml              Manifest (contract 1.22, server-rpc capability)
  init.ts / model.ts       Window half: panel, command, menu and RPC presentation
```

The portable folders are `execution/`, `workflow/`, `state/`, `storage/`,
`memory/`, `runtime/`, `util/`, plus `service.ts`, `contract.ts`, `command.ts`,
`server-command.ts`, `core.ts`, and `cli.ts`. They must not import
`@opencode/*` or `src/adapters/*`. `src/memory/` is additionally free of all
Flowgraph imports so it can be extracted as a standalone library; see
[`memory.md`](memory.md). The built-in CLI harness adapter is loaded only by one
lazy `await import("./adapters/copilot/harness.js")` when `--harness copilot` is
selected, and the SDK remains a dynamic import-only dependency.
`test/architecture/core-is-harness-agnostic.test.ts` enforces that boundary,
including the built CLI (allowlisting only that lazy CLI import and forbidding
static SDK imports) and the SDK/OpenCode-free portable bundles.

`src/index.ts` is deliberately thin: it constructs the OpenCode adapter and
storage bridge, creates the runtime, registers the native report tool, hooks,
RPC handlers, and server command, bridges `runUpdated`, and shuts the runtime
down. All OpenCode-specific behavior stays under `src/adapters/opencode/`.

The OpenCode RPC entry (`src/rpc.ts`) is a re-export of the adapter’s RPC definition. It is intentionally OpenCode-specific; the core schemas in `contract.ts` are not.

## Runtime contract

`src/execution/harness.ts` defines one `HarnessAdapter` interface (session
inputs accept an optional `workspace`, and terminal snapshots may carry an
observation-only `summary`). `src/harness/index.ts` exports the direct
`NativeHarnessAdapter` contract: it omits workflow-only `completionInstruction`,
requires `recoverSession` and `submissionState`, and publishes
`NATIVE_HARNESS_CONTRACT_VERSION`:

- `listAgents` / `resolveAgent`
- `createRunScope` (optional)
- `createSession`
- `resumeSession` (optional; requires `sessions.reuse: true`)
- `submit`
- `inspect`
- `pendingPermissions`
- `cancel`
- `completionInstruction` (optional)
- `submissionState` (optional)
- `observeSessionChanges` (optional wake hint)
- `close` (optional host cleanup for native runtime processes)

Key rules:

- `submit` resolves after admission, not after completion.
- `inspect` is cheap and repeatable; it returns a terminal state only when the harness is finished.
- `observeSessionChanges` only wakes the runner to re-observe with bounded polling as fallback; it never validates a result or advances a transition.
- `pendingPermissions` returns `unknown` when the adapter cannot prove absence.
- `cancel` returns `true` only when the stop is confirmed.
- `resumeSession` never submits work. It returns `reusable` only for a compatible, quiescent native session; `missing`/`incompatible` allow a fresh-session fallback; `active`/`unknown` block without starting a duplicate turn.
- Adapters must be safe for concurrent calls on different sessions.

The engine distinguishes the persistent native session identity (`sessionID`) from
the per-invocation submission identity (`promptMessageID`). A reused session
keeps its `sessionID` while every turn receives a fresh prompt identity and
`ReportIntake`/adapter fences reject stale reports from an older turn.

`HarnessCapabilities` is defined by one strict Zod schema
(`HarnessCapabilitiesSchema`) in `src/execution/harness.ts`; the TypeScript type
and the `harnessCapabilities` RPC output are derived from it. It reports what the
adapter can actually do. Capability fields are not marketing: they drive
conservative engine behavior and host reporting. See
[`adapters.md`](adapters.md).

## Runtime factory

`createFlowgraphRuntime` in `src/runtime/create.ts` is the single composition
root. It owns the `WorkflowStore`, `RunLockManager`, `InvocationRegistry`,
`ReportIntake`, `WorkflowRunner`, `WorkflowRepository`, and `WorkflowService`,
plus recovery scheduling and shutdown:

```ts
const runtime = await createFlowgraphRuntime({
  project,              // id, canonical directory, working directory
  harness,              // HarnessAdapter, or a provider receiving the composed ports
  storage,              // StoragePort
  workflowRoot,         // optional explicit directory
  options: { pollIntervalMs, recoveryGraceMs, recoverOnStart },
  emit: (payload) => { /* host event bridge */ },
})
await runtime.start()
const { service, intake, invocations, store } = runtime
await runtime.shutdown()
```

`start()` is idempotent and schedules one project recovery unless
`recoverOnStart` is false. `shutdown()` is idempotent: it clears the recovery
timer, asks the runner to stop and checkpoint through the existing runner
shutdown path, then invokes the adapter's optional `close()` cleanup (for
example to stop a Copilot SDK runtime child). The factory imports no harness
adapter.

The OpenCode plugin and the CLI use different storage ports and lifecycle
policies over the same engine. The plugin keeps its existing OpenCode plugin
storage backend and RPC/tool surface. The CLI uses `FileSystemStoragePort` under
`.flowgraph/state`, which should be added to `.gitignore` because it holds
objectives and native session references.

## Workflow directory

`src/workflow/root.ts` is the shared resolver used by OpenCode, Codex, the CLI,
and `WorkflowRepository`:

1. explicit `workflowDir`;
2. supported workflow files directly inside `.flowgraph/`;
3. an existing previous `.flowgraph/workflows/` directory;
4. an existing legacy `.opencode/workflows/` directory;
5. `.flowgraph/` for new installations.

The canonical `.flowgraph/` candidate wins only when it contains a supported
`.yaml` file directly; the previous and OpenCode locations retain their
directory-presence precedence. This means `.flowgraph/` containing only runtime
state does not shadow legacy workflows. After resolving, discovery checks
supported `.yaml` files directly in that one directory and never recurses;
definitions are never merged. The resolver returns one migration or competing
definitions warning; OpenCode logs it at setup, Codex includes it in discovery
and setup results, and the CLI writes it to stderr. An explicit or resolved
directory must resolve inside the real project path, or the repository rejects
it as an unsafe path. Resolution walks the nearest existing ancestor, so a
symlinked parent cannot redirect reads or the first save outside the project.
Read-only discovery never creates a directory; the first save creates the
resolved root.

## Filesystem storage and concurrency

`FileSystemStoragePort` (`.flowgraph/state/` by default in the CLI) implements
the same four-method `StoragePort`:

- Each key is hashed to a file name and stored inside a JSON envelope with the
  original key. Raw keys never become filesystem paths, so traversal strings are
  harmless.
- Writes use a same-directory temporary file with mode `0600`, `fsync`, then an
  atomic rename. The directory is `0700`. Reads never see a torn value.
- Missing keys return `undefined`; deletion is idempotent and fsyncs the
  directory after unlink, so a removed value cannot reappear after a crash.
- Scans verify that each envelope key hashes to its file name, then filter by
  prefix, sort deterministically, and paginate with `after`/`limit`/`next`.
- Corrupt envelopes, oversized records, symlinked records, a symlinked final
  state directory, and non-file entries fail closed with
  `StateCorruptionError`. The CLI resolves the state directory through its
  nearest existing ancestor, refuses any real path outside the project, and
  refuses the project root itself, so a symlinked `.flowgraph` or `--state-dir`
  cannot redirect writes and the project root is never chmodded. The standalone
  port itself only inspects the final directory; it does not walk every
  ancestor.
- Abandoned `.tmp-*` files older than one hour are removed on scan; fresh
  in-flight temporary files are left alone.

Concurrency is honest: atomic replacement gives whole-value, last-write-wins
semantics per key. There is no distributed compare-and-swap. The store keeps its
in-process per-key mutex for revision and canonical-report checks on one
process. Cross-process run ownership uses the existing host-local
`proper-lockfile` run lock, not a database lease. Do not run two controllers for
the same run; the second control attempt fails with `RunOwnershipError`.

## Structured results

The core owns `ReportIntake`:

- resolves the active invocation by native session;
- rejects reports outside an active node;
- rejects undeclared outcomes;
- keeps the first valid report for a run/step canonical;
- treats an identical same-reference resubmission as idempotent;
- rejects a conflicting result or a second reference for that step;
- caps reports per step;
- writes one `ReportRecord` attributed to the run, step, and session.

The store serializes the canonical read/write per step. That protects concurrent
submissions on one server; the storage backend has no distributed
compare-and-swap, so exactly-once is not claimed across servers.

Adapters transport reports using their native mechanism:

| Harness | Mechanism |
|---|---|
| OpenCode | Typed `flowgraph_report` tool |
| Copilot SDK | Typed SDK `defineTool("flowgraph_report", ...)` with `NodeResultJsonSchema` |
| Claude Agent SDK | `outputFormat` / `structured_output` |
| Codex app-server | Per-turn `outputSchema`, then JSON parse + Zod validation |
| ACP | Client-provided stdio MCP server exposing `flowgraph_report` |

Usage and audit are terminal-step observations, not success-only metadata. The runner persists them for failed, interrupted, cancelled, and ambiguous steps and aggregates them idempotently by `stepID`. Completeness is order-independent: complete plus complete is complete, complete plus partial is partial, partial plus anything stays partial, and a legacy/unknown side never produces a complete aggregate. A genuinely empty accumulator may be complete; unavailable accounting is not confirmed zero usage.

Repeated cumulative snapshots for the same persisted step replace older values instead of summing. A later unavailable observation never erases previously observed usage or audit. Multi-turn transports can persist `turnAccounting` per native turn while the run aggregate combines the logical step; usage is aggregated from all distinct persisted native turns, and correction-turn contributions are merged by native turn identity without double-counting cumulative snapshots. Audit entries carry a native identity scoped by step or turn so identical native item IDs in different execution contexts do not collapse. The aggregate mutation count is preserved independently of the 200-entry retained history. Replaying an event older than the retained window is ignored by timestamp; exact reconciliation of out-of-order same-timestamp replays is not possible without unbounded history and remains a documented bounded-history limitation.

Cancellation distinguishes request, acceptance, and confirmed native termination. An accepted interrupt is not proof that native work stopped. If cleanup cannot be confirmed, the step stays ambiguous, the active step and blocker remain available for diagnosis, `cancel.nativeStopConfirmed` is false, and the terminal run is not advanced or resumed. Native turn termination also does not imply background-work termination: detected background work with unconfirmed cleanup keeps its blocker and execution evidence, and retry or advancement stays blocked until it is resolved. A valid canonical report that races cancellation is recorded as completed work without advancing the graph.

Free-form completion markers such as `DONE` or `LGTM` are never parsed.
`NodeResultJsonSchema` (generated from `NodeResultSchema`) is exported for
adapters that use native structured output. Transports without a native
tool-call ID use `syntheticReportRef`, which is deterministic per
run/step/session/attempt and deduplicates like a native ID.

## Native session reuse

When a harness reports `sessions.reuse: true` and exposes `resumeSession`, the
engine can continue an agent's own native conversation on a later invocation of
the same workflow node instead of starting a fresh session. The association is
keyed by the durable scope (`contextID` hash for a task, otherwise the run ID),
project identity, harness ID, workflow ID, call path, node ID and agent ID. It
stores only the native session reference, continuity key, last run/step/prompt
identity and timestamps — never a transcript, conversation copy, or shared
memory store.

- Internal loops revisit the same node/agent session. Separate nodes and agents
  keep independent sessions and permissions.
- With no `contextID`, reuse is run-local. A later authorized run for the same
  task passes the same opaque `contextID` and resumes its prior session, even
  after process restart. Different contexts, projects, nodes, agents, or
  incompatible profiles never inherit it.
- Before reuse the engine requires the last associated step to be completed and
  the adapter to prove the native session is compatible and quiescent. Missing,
  incompatible, or definitively unusable sessions fall back to a fresh session
  with the normal handover prompt and update the association.
- `active` or `unknown` session state, unknown permissions, or ambiguous
  admission blocks without a fresh-session fallback or duplicate turn. A
  host-local per-association lock serializes concurrent same-key context-scoped
  admissions (run-local reuse is already isolated by the per-run ownership lock).
- `promptMessageID` remains the fresh per-invocation fence. The invocation
  registry only unregisters a matching fence, and stale reports or tool calls
  from an earlier turn cannot advance a newer invocation. `inspect` may report
  the current native submission/turn; old finished timestamps or submissions are
  stale.
- `retireContext` removes only this project's associations for the context and
  records a tombstone so old sessions are never resumed. Native sessions and
  conversation history are never deleted; task completion itself does not
  delete native conversations.

## Storage and recovery

`StoragePort` remains a small key/value port. The core uses project-scoped keys and keeps the `v1` layout. Native session associations add
`v1/session-associations/<projectID>/<scope>/<hash>`,
`v1/retired-contexts/<projectID>/<hash>` and
`v1/run-reuse/<projectID>/<runID>/<stepID>`; the tombstone is not a
conversation store and the reuse marker holds no transcript. The OpenCode
plugin keeps its existing storage backend and keys; the CLI uses the filesystem
port under `.flowgraph/state/`, so CLI state and OpenCode runs are intentionally
separate.

Harness identity is stored in a separate key:

```text
v1/run-harness/<projectID>/<runID> -> { "id": "opencode", "version": "..." }
v1/run-context/<projectID>/<runID> -> { "schemaVersion": 1, "contextID": "..." }
v1/run-reuse/<projectID>/<runID>/<stepID> -> { "schemaVersion": 1, "stepID": "...", ... }
```

The run-context sidecar carries the opaque task context identity used for
native session reuse; it stays outside `RunRecord` too. The run-reuse sidecar
marks an active step that is waiting on a shared native session, keeping that
wait outside `RunRecord`; older builds ignore it and do not honor the wait.

Harness identity remains outside `RunRecord`. Newer builds add only optional fields (`UsageEstimate.complete`, `ToolAuditEntry.nativeID`, `StepRecord.turnAccounting`, and `RunRecord.cancel.nativeStopConfirmed`). A newer build reads old records without them and treats completeness as unknown, not complete. Older strict schemas may reject a record written by a newer build because they cannot ignore additive fields; downgrading a store is not supported. Roll back by keeping the newer build or restoring a backup, not by expecting an older FlowGraph version to read new records. A run without a sidecar is a legacy run:
- OpenCode adopts it (`adoptLegacyRuns: true`).
- Every other adapter refuses to resume it.

Admission identity is durable before `startRun` returns: the run record and the
`v1/idem/<projectID>/<sha256(requestID)>` index are written first. Before the run
record is durable, `startRun` verifies the workflow and rejects on validation or
infrastructure/storage errors; a failed pre-admission write removes any source
and harness sidecar written for that attempt and does not start the runner or
record an idempotency entry. Storage implementations keep their real size
safeguards (for example, `FileSystemStoragePort` caps one value at 16 MiB) and
report them explicitly rather than truncating content. The
request-scoped `findRun` lookup uses that index and falls back to a paginated
scan of the project inventory, so a crash between the two writes is still
discoverable. It reports `not_found` only after the complete inventory for that
project storage is readable and contains no match; storage failures propagate as
RPC errors. A record in the same project storage whose canonical project differs
from the active one is inconsistent evidence: it raises `invalid_state` (never
`found` and never `not_found`), matching the canonical-project check used by
`getRun` and `listRuns`.

Portable recovery remains conservative:
- A succeeded node without a report can use the remaining corrections when the harness supports them.
- Unknown admission, permission, and terminal state retain the same invocation for bounded observation.
- Node timeout persists engine stop intent before interruption and verifies termination. Confirmed safe interruptions preserve a checkpoint for automatic or explicit retry; unsafe mutation/replay evidence, unknown permissions or cleanup, user stop, and exhausted budgets remain blockers. A verified retry can receive one extension of the workflow execution budget, within the seven-day wall-clock limit.
- Interruption diagnostics are bounded optional step fields exposed through run and graph APIs: cause/confidence/source, stop intent, permissions, cleanup, replay safety, attempts, next retry and next action. Native errors are preserved for interrupted and cancelled observations too; prompts and transcripts are never copied.
- `resume` refuses when permission state cannot be confirmed unless the user explicitly confirms a retry; confirmed retry cancels and verifies the affected execution stopped before abandoning it.
- A foreign harness’s run is read-only and cannot be resumed or controlled.
- A user pause drains admitted steps without spending recovery attempts. Confirmed interrupted work retains a recovery checkpoint after the drain.
- A legacy run with no harness sidecar is read-only unless the active adapter sets `sessions.adoptLegacyRuns`.

A run owned by another harness is still visible through `listRuns`, `findRun`,
`getRun`, and `getRunGraph`, but those views add `harness: { id, version? }` and
`readOnly: true` only for a run the adapter does not own. Owned and adopted
legacy runs keep their existing payloads. An unadopted legacy run adds
`readOnly: true` without a harness identity. Foreign reads use the stored
permissions; the engine never queries that harness’s live native session, and all
four graph controls plus `resumable` are false.

Harness-specific session reconciliation belongs in the adapter. For example, an adapter whose native SDK does not reveal a session ID until the first message may keep an adapter-local durable mapping. If that mapping is missing after a crash, the adapter returns `unknown` and the engine blocks. The Copilot adapter keeps bounded records under `v1/copilot-sessions/...` in the shared `StoragePort` (identity, admission evidence, terminal observations, per-turn accounting) and uses the public SDK `resumeSession` with `continuePendingWork: false`; it never sends a prompt during recovery, inspection, permission queries, or cancellation, and unknown admission or terminal state blocks instead of duplicating work.

## Standalone CLI

`src/cli.ts` builds on the same `WorkflowRepository`, `WorkflowStore`,
`validateWorkflowStructure`, `buildRunGraph`, and `WorkflowService`. It never
imports the OpenCode plugin or adapter.

- Read-only commands (`list`, `validate`, `show`, `runs`, `graph`) work without a
  harness. `list` and `validate` report structural validity and explicitly say
  agent compatibility was not checked.
- Execution and control commands create the runtime and require either the
  built-in `--harness copilot` (optionally `--copilot-permission-policy
  deny|workspace`) or an explicit `--adapter-module` (mutually exclusive). The
  module exports `createHarnessAdapter(context)`; the runtime validates
  `HarnessCapabilitiesSchema` and the required methods before use.
- `run`, `resume`, and `respond` execute in the foreground, print the run ID
  immediately, poll terminal/blocked state, and shut the runtime down on
  SIGINT/SIGTERM. Adapter modules are trusted local code; remote modules are
  rejected.
- CLI output never prints native session references, prompts, tool inputs, or
  raw storage. `--json` emits JSON or NDJSON.

## Security

Portable guarantees stay in the core: graph-controlled routing, outcome validation, workflow and structured-result bounds, workflow file integrity, untrusted-output delimiting, no auto-approval, run locking, and explicit cancellation.

Protected configuration paths and background-work blocking are adapter-enforced. The adapter must report the truth:

- `protectedPaths: "tool_hook"` — every file-write and shell tool is intercepted at one guaranteed point (for example, Claude `PreToolUse`).
- `"approval_hook"` — only approval-time denial (Codex, ACP depending on the agent).
- `"best_effort"` — known file-edit tools are intercepted directly and shell commands are inspected heuristically. Useful protection, not a sandbox or a guarantee against scripts, interpreters, symlinks, or unclassified tools. OpenCode reports this value.
- `"none"` — no enforcement.

`backgroundWork: "blocked"` means the adapter actually rejects background work. `"unobservable"` means it may outlive the node; the host must not claim otherwise. Detected background terminals with unconfirmed cleanup mark the node ambiguous and prevent workflow advancement.

Permission approvals remain native/host concerns. The core only reads pending requests and never approves them. OpenCode has a native approval UI. Copilot uses an explicit deny-by-default callback with a documented opt-in narrow workspace read/write policy (never `approveAll`). Codex, Claude, and ACP adapters need a host approval surface or a static allow/deny policy.

## Why one package

The adapter boundary is internal. A package split would add build, release, and import complexity before a second adapter exists. The architecture test and the contract suite make a later split mechanical.

The package exposes the OpenCode entries (`.`, `./rpc`, `./server`, `./tui`, `./gui-experimental`, `./workflow`, `./contract`), portable entries (`./core`, `./runtime`, `./storage`, `./memory`), and direct native harness entries (`./harness`, `./harness/opencode`, `./harness/codex`) built into `dist/`. `./gui-experimental` points at the native `gui/plugin.toml` manifest and `gui/` sources loaded directly by OpenCode Desktop, not a compiled `dist/` bundle. The `flowgraph` bin is `dist/cli.js` with a Node shebang. Portable bundles keep `@opencode/*` out of their dependency graph. Direct harness entries are isolated Node ESM bundles; importing them does not install or require `@opencode/plugin`, `@opentui/*`, plugin UI, or the workflow engine. OpenCode plugin dependencies remain peer dependencies so an existing plugin installation keeps working; a non-OpenCode host can use the direct harness entries without importing plugin UI, or install only the portable entries when that split is justified. A Copilot direct entry is intentionally absent until the upstream Copilot adapter lands and its tests pass.
