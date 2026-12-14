# Simplification and dependency decisions

Issue #15 reduces FlowGraph's execution paths and infrastructure surface without
changing workflow YAML v1, RPC contracts, persisted record layouts, or native
harness ownership. The engine remains local, deterministic, and
harness-independent.

## Execution state and recovery

- New runs create the canonical branch frontier at admission, including
  sequential workflows. `RunRecord.execution` is the authoritative active state;
  top-level `currentNode`, `nextNode`, `activeStep`, `blocker`, and
  `pendingPermissions` are projections via `projectFrontier` /
  `projectCheckpoint`.
- Historical records are normalized once at the storage boundary
  (`normalizeRunRecord` in `state/store.ts` using `execution/checkpoint.ts`):
  legacy terminal `pause` targets become `fail`, legacy call-node `pause` routes
  become `fail`, and missing frontiers are created from saved fields. Original
  source YAML, workflow hashes, steps, reports, and evidence are not rewritten.
  Historical route pauses remain failed executions. A snapshot containing a
  node named `fail` or `pause` is left unmodified and reported as a reserved-name
  conflict instead of reinterpreting that node as a terminal.
- Active routing accepts only `complete` and `fail`. The runner's optional
  frontier fallbacks, duplicate completion-record construction, duplicate stop
  checks, and duplicate retry-budget checks were removed. One helper builds the
  completed step record, one helper resolves the canonical report for a session,
  and one helper decides whether a native stop is confirmed.
- Accounting is rebuilt from the persisted step records through one path instead
  of an incremental merge path plus a rebuild path. Provider usage, audit
  entries, mutation counts, turn accounting and incomplete-data flags remain
  preserved; a partially persisted history still surfaces an explicitly
  incomplete aggregate.
- All six limit settings remain. They express distinct bounds: steps
  (`max_steps`), wall time (`timeout_seconds`), per-node time
  (`node_timeout_seconds`), same-session structured-result correction
  (`max_result_retries`), transient recovery attempts
  (`max_recovery_attempts`), and route-loop detection
  (`max_repeat_transitions`). `retry_on` remains an explicit route into the same
  bounded retry bookkeeping. Removing a limit would change documented behaviour
  rather than remove duplicated code.

## Protocol infrastructure

### Official MCP TypeScript SDK — adopted

`@modelcontextprotocol/sdk` `1.32.2` (MIT) replaces the handwritten JSON-RPC
framing, initialization/version negotiation, request correlation, client
request timeout handling, tool registration, resource registration, stdio
transport, and clean shutdown in `src/adapters/codex/mcp-server.ts`.

- Tool inputs use Zod schemas rather than parallel hand-written JSON schemas.
- Elicitation uses the SDK's `elicitInput` request flow and still requires an
  accepted, declared outcome before a human decision is applied.
- Codex-specific sandbox state and launcher metadata remain verified through
  `mcp-context.ts`; tool arguments never grant workspace authority.
- The Codex App Server client in `app-server.ts` stays a small native adapter.
  It is a separate protocol with Codex-specific request, notification, and
  approval semantics; replacing it with an MCP client would not fit.
- Compatibility tests spawn the real server over stdio and exercise tool
  discovery, resource discovery/read, long Unicode objectives, elicitation,
  missing Codex context rejection, and shutdown. They use a local fake Codex
  executable, so they verify the MCP boundary and server behavior, not a live
  Codex Desktop installation.

### Official MCP Apps SDK — adopted at the server boundary, view bridge retained

`@modelcontextprotocol/ext-apps` `1.7.5` (MIT) is used for the standard MCP Apps
resource registration and the standard extension/MIME identifiers in
`mcp-server.ts` and `graph-view.ts`.

The embedded HTML view keeps its existing small standard-protocol message bridge
(`ui/initialize`, `ui/notifications/initialized`, `ui/notifications/tool-result`,
and `tools/call`) instead of inlining the SDK's browser `app-with-deps` build.
That build is roughly 337 KB of ESM that would need an extra browser bundle step
and would be added verbatim to the self-contained plugin HTML and `codex-mcp`
artifact. The existing bridge is required for the legacy `openai/ui` thread
surface as well as MCP Apps inline surfaces. This is recorded with a `shortcut:`
comment in `graph-view.ts`.

## Standalone storage — filesystem retained (SQLite rejected)

`node:sqlite` was added in Node.js 22.5.0 and remains release-candidate status in
current Node documentation, while this package supports `node >=22.0.0`.
Using it would either raise the minimum runtime or force a failure on supported
22.0–22.4 runtimes; `bun:sqlite` is runtime-specific and does not cover Node.

`src/storage/filesystem.ts` already implements hashed records, atomic
temp-write/fsync/rename, directory fsync, pagination, corruption checks, temp
cleanup, and file permissions on top of the small `StoragePort`. It is covered by
restart, corruption, concurrency, and scan tests. SQLite would add a storage
format and migration path without removing cross-process run ownership (which
remains `proper-lockfile`) or the in-process mutex. Keep the filesystem adapter
and document the decision.

## Lifecycle state machines — XState rejected

The lifecycle and branch frontier are small explicit TypeScript transitions
already persisted as `RunRecord`/`RunState` fields. XState's persisted actor
snapshot would create a second persisted state representation, and restoring a
machine does not prove that an external native agent stopped or was never
admitted. It also would need migration/compatibility for existing `v1` records.
Plain TypeScript keeps the serialization stable and avoids a second automatic
transition mechanism.

## Commodity dependencies

### CLI parser — node:util.parseArgs adopted

`src/cli.ts` uses Node's `parseArgs` with a small wrapper that preserves the
existing flags, aliases (`-h`, `-v`), `--key=value`, `--` handling, positionals,
exit codes, and `UsageError` messages. This removed the manual argument loop.

### Unicode terminal width — `string-width` adopted

`string-width` 9.0.0 (MIT, `node >=22`, matching the package engine floor)
computes grapheme-aware terminal columns for CJK, combining marks, emoji ZWJ
sequences, regional-indicator flags, zero-width characters, and control
characters. It replaces the custom `charWidth` table in `src/ui/graph.ts` while
the existing grapheme segmentation remains for truncation/cell placement.
Display-width fixtures cover the same outputs as before, and the renderer/canvas
did not change. It adds two small ESM dependencies (`strip-ansi`,
`get-east-asian-width`) and no native addon.

### Graph layout — dagre rejected

The terminal graph renderer depends on deterministic compact boxes, edge rails,
back-edge loops, join routing, and clipping. Replacing its layout only would
introduce a second model or require reimplementing terminal-specific edge
routing; adopting dagre would not remove the renderer. Keep the shared renderer.

### Keyed mutex — retained

`KeyedMutex` is a small in-process serialization helper used for store
revisions, canonical reports, and admission. It is not a replacement for the
cross-process run lock and does not justify a dependency.
