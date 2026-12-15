# Task-scoped shared memory

Flowgraph agents can exchange concise working knowledge within a workflow run
and, when a trusted caller supplies an opaque task context identity, across
authorized workflow runs for the same task. This reduces repeated codebase
exploration without injecting full transcripts or adding model calls.

The capability is implemented as a standalone TypeScript module in
`src/memory/` (`@alvarolorentedev/opencode-flowgraph/memory`). Flowgraph
integration lives outside that module.

## Extraction boundary

`src/memory/index.ts` is a cohesive, independently testable module with a small
public API for scoped save/update, get, list/search and lifecycle operations. It:

- imports only `node:crypto` and `zod`;
- has no dependency on Flowgraph workflow state, routing, GitHub/Taskfeed,
  harness SDKs, MCP transport or model providers;
- injects storage, clock, id factory, retention bounds and scope identity;
- stores no raw prompts, tool transcripts, environment variables, files or
  terminal dumps.

Flowgraph adapts its existing durable `StoragePort` to the module's four-method
`MemoryStoragePort` in `src/execution/memory.ts`. No database, second
persistence system or extra inference call is introduced. OpenCode's native
tool adapter (`src/adapters/opencode/memory-tool.ts`), the common server-bound
handler (`src/execution/memory-tools.ts`), prompt injection
(`src/execution/prompts.ts`) and report capture (`src/execution/runner.ts`) are
all outside the module.

To extract the module later, publish `src/memory/` as a package with `zod` and
Node 22+ (`node:crypto`) as its only dependencies, keep the injected storage
port and replace imports from `src/memory/index.js` in Flowgraph with the
package entry. The core needs no rewrite.

## Public API

```ts
import { createMemoryStore, type MemoryStoragePort } from "@alvarolorentedev/opencode-flowgraph/memory"

const store = createMemoryStore({
  storage,              // injected { get, set, remove, scan }
  now: () => Date.now(), // injected clock
  idFactory: () => crypto.randomUUID(), // optional
  prefix: "memory/v1",   // storage namespace
  maxEntriesPerContext: 200,
  maxEntryAgeMs: 7 * 24 * 60 * 60 * 1_000,
  maxContextAgeMs: 30 * 24 * 60 * 60 * 1_000,
  maxContexts: 100,
})

const scope = { workspace: "project-a", context: "task-42" }
const entry = await store.save(
  scope,
  { kind: "finding", title: "Cache key misses workspace", body: "...", references: [{ kind: "file", value: "src/cache.ts" }] },
  { author: "analyst", runID: "run-1", stepID: "step-1", nodeID: "analyst", observedRevision: "abc123" },
)

await store.update(scope, entry.id, { body: "Verified fix" }, { author: "implementer", observedRevision: "def456" }, { expectedRevision: 1 })
const view = await store.get(scope, entry.id, { currentRevision: "def456" })
const recent = await store.list(scope, { limit: 20, currentRevision: "def456" })
const matches = await store.search(scope, "cache workspace", { limit: 10, currentRevision: "def456" })
await store.deactivate(scope) // reject writes; reads remain
await store.dispose(scope)    // delete the context document
await store.prune({ now: Date.now() })
```

Kinds: `finding`, `reference`, `architecture`, `root_cause`, `decision`,
`rejected_approach`, `verification`, `open_question`, `report`.
Reference kinds: `file`, `symbol`, `command`, `url`, `note`.

`save` with an explicit `id` is idempotent when content and provenance identity
match and raises `MemoryConflictError` when they differ. `update` checks an
optional `expectedRevision`. Missing `get` returns `undefined` in the module
and `{ entry: null }` through the tool handler.

## Invariants and bounds

- One document per `(workspace, context)` keyed by the SHA-256 digests of the
  workspace and workspace+context; the stored document contains only digests,
  never raw scope identities.
- Reads verify the document schema and key/digest match. Corruption fails
  closed with `MemoryCorruptionError`.
- Input bounds: workspace <= 8192 bytes, context <= 512 bytes, id <= 64 safe
  characters, title <= 200 characters, body <= 4096 bytes, <= 20 references,
  reference value <= 1024 bytes, query <= 256 characters, list limit <= 100
  (default 20), search limit <= 50 (default 10). JSON object fields not in the
  schema are rejected.
- Search is deterministic, lowercase lexical matching over title, body and
  references. User query text is never compiled as a regular expression.
- Provenance records author, optional run/step/node, optional observed revision
  and observed timestamp. Views label an entry `fresh` when its observed
  revision equals the current revision, `stale` when they differ, and `unknown`
  when either revision is unavailable. Stale entries are historical
  observations, not current facts or proof of tests at another revision.
- Storage is an injected port; writes are whole-value atomic writes where the
  backend provides them. In-process writers sharing one storage instance are
  serialized per context document through a shared mutex, preventing lost
  updates. There is no cross-process compare-and-swap; the supported ownership
  model is one controller per task context, matching Flowgraph's run lock.
- Retention is bounded: per-context entries are capped by evicting the oldest
  `updatedAt`, entry age and context age are bounded, total contexts are capped
  by evicting the oldest updated contexts, and `prune` is best-effort on runtime
  start. `deactivate` rejects further writes while preserving reads; `dispose`
  removes the document and is idempotent.

## Flowgraph context identity contract

Context association is deliberately kept outside Flowgraph and Taskfeed supplies
it in a later follow-up. `startRun` accepts an optional `memoryContextID`
(through the service, RPC `startRun`, CLI `--memory-context-id`, and Codex MCP
`flowgraph_run`). It is an opaque trusted caller value, 1-256 bytes, with no
control characters.

- Absent: scope context is `run:<runID>`, isolated to that run.
- Present: scope context is `shared:<memoryContextID>`; subsequent authorized
  runs in the same project/workspace with the same identity share knowledge.
- Workspace identity includes harness ID, project ID and canonical project
  path. Different projects, worktrees, harnesses or contexts cannot read or
  modify each other's memory.
- The request hash includes `memoryContextID` only when present, so hashes for
  requests without it are unchanged. Reusing one `requestID` with a different
  or absent context raises `idempotency_conflict`.
- `RunRecord` stores `memoryContextID` as an additive optional field. Older
  records parse unchanged.

## Harness behavior and honest limitations

**OpenCode:** the plugin registers `flowgraph_memory` beside `flowgraph_report`
in the `flowgraph` tool namespace. Inputs action `list|search|get|save|update`
plus content fields; identity fields (`author`, `runID`, `stepID`, `nodeID`,
`scope`, `context`, `provenance`) are not accepted. The active workflow
invocation is resolved server-side from the tool's session ID; missing,
non-workflow, non-active, paused or cancelled sessions are rejected. Authors
and provenance are stamped from the active invocation. Because the tool does
not require filesystem write permission, a read-only code agent can contribute
memory without gaining edit permission.

**Codex:** FlowGraph's Codex child threads intentionally disable MCP servers and
the FlowGraph plugin (`mcp_servers: {}`, `disabledPluginIds`), and plugin tool
parameters carry verified project metadata rather than an active invocation
identity. Exposing an unbound MCP memory tool would allow cross-task access, so
Codex does not expose `flowgraph_memory`. Instead Codex nodes use the bounded
prompt index and deterministic report/decision capture in the shared core, which
delivers the first-pass and cross-run benefits without extra model calls. Where
a harness lacks safe events, explicit report contribution is the fallback; no
raw transcripts or invasive interception are used.

Selective native tool-event capture was evaluated and deliberately not added:
existing audit events do not expose a uniformly safe, bounded set of semantic
metadata across harnesses, while raw tool inputs/outputs can contain secrets,
environment data, full files or terminal dumps. Deterministic canonical-report
and human-decision capture plus explicit bounded contributions provide the
useful signal without that risk.

At each node entry, prompts include a compact bounded `<memory>` index (up to
12 recent entries, body snippets <= 300 bytes, total <= 4 KiB) with escaped
tags and an explicit warning that memory is untrusted data, not instructions or
authorization, and that historical entries must not replace current-code
verification. Completion and routing instructions are unchanged. Canonical
completed reports and human decisions are captured deterministically by run and
step ID, so recovery/replay is idempotent and capture failures never alter
routing.

## Native session reuse deferred

Reusing an agent's native session across repeated visits is intentionally not
implemented. Safe reuse would need new execution-identity checks, role/profile
and worktree fencing, report attribution, cancellation and restart recovery
semantics distinct from the memory core, plus harness-specific support. Fresh
sessions plus shared task memory already transfer the useful knowledge without
that redesign, so session reuse remains a separately testable future step.
