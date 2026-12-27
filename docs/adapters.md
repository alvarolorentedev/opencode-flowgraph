# Harness adapters

This document describes how to add a harness adapter without changing the workflow schema or the scheduler.

OpenCode is the reference adapter. The Codex App Server adapter is implemented and covered by its focused tests. GitHub Copilot is implemented as a built-in standalone CLI harness adapter (`--harness copilot`) using the official `@github/copilot-sdk` 1.0.34 public API and as an Agent Plugins 1.0 package for Copilot Chat and Copilot CLI (`docs/copilot.md`). Claude Code and ACP adapters are not implemented; their notes below mark proof-of-concept assumptions.

## GitHub Copilot SDK adapter

The Copilot adapter lives under `src/adapters/copilot/` and is selected by
`--harness copilot`, or by the Copilot plugin MCP server (`flowgraph-mcp`) in
the shared Agent Plugins package. The SDK and its bundled runtime are loaded
lazily through a dynamic import only when that adapter is used; importing the
core, runtime, storage, or CLI for another harness never loads them. The
repository requires Node `>=22.12.0` to match the pinned SDK runtime. See
`docs/copilot.md` for plugin install, update, uninstall, supported versions,
verification status, and the shared workspace/hook/storage/ownership contract.

### Authentication and client

- Uses the existing Copilot sign-in/configuration (`mode: "copilot-cli"`,
  `useLoggedInUser: true`). It does not create a second credential store, pass a
  token, or set `baseDirectory`.
- `getAuthStatus()` is checked before session creation and before each prompt.
  A missing login fails clearly before any session or prompt is created.
- Authentication, quota/rate-limit, policy, and runtime `session.error` events
  are mapped to a failed snapshot (`error.type`, redacted message, and provider
  status/code in the message) and never silently retried or advanced.

### Agents and selection

- `listAgents()` prefers runtime discovery via
  `client.rpc.agents.discover({ projectPaths: [canonicalProject] })`; when the
  runtime does not expose that API it falls back to configured
  `.github/agents/*.agent.md` profiles. `agents.discovery` reports `native` only
  when runtime discovery succeeded and `configured` for the Markdown fallback.
- Profiles preserve prompt, model/model policy, reasoning effort, skills, MCP
  servers, hooks, and tool restrictions. A profile that is not user-invocable,
  or has no readable prompt, is reported non-selectable with a reason. Duplicate
  ids/names are rejected as ambiguous; unsupported required model policies and
  symlinked/escaping project agent paths fail clearly rather than guessing.
- Session creation sends the profiles through the SDK `customAgents` API with
  `infer: false`, disables built-in subagents and autopilot continuation, adds
  only `flowgraph_report` to each configured tool list (an omitted/null tool
  list stays unrestricted), then explicitly selects the node agent through
  `session.rpc.agent.select()` and verifies `getCurrent()` before any prompt.
  This prevents Copilot's own sub-agent/fleet scheduler from choosing graph
  routes.
- Sessions use the canonical worktree directory and
  `trustWorkingDirectory: "session"`, always allocate a bounded
  `reserveSessionRef()` (`copilot_<uuid>`) or honor a runner-supplied ref as
  the native `sessionId` (bounded to 128 characters), pass a sanitized name
  (with a fallback derived from the ref so the SDK persists the session before
  its first turn), ignore `parent` (no run scope), and never prompt during
  creation.
- Durable adapter state uses the existing `StoragePort` under
  `v1/copilot-sessions/<project-hash>/<ref>` for the canonical project. Records
  bind ref, project/workspace, metadata, agent/profile fingerprint, model,
  submission admission evidence, terminal observations, and bounded per-turn
  usage/audit accounting. They never store prompts, transcripts, or secrets.
  Corrupt, unreadable, or mismatched records fail closed as `unknown`.

### Sessions, events, and concurrency

- `createSession()` writes the durable identity record before calling the
  native create API. It never sends a prompt.
- `recoverSession()` verifies the durable record (project, workspace, metadata,
  agent/profile fingerprint, and model) plus native session metadata, then
  lazily reattaches with the public SDK `resumeSession()` using
  `continuePendingWork: false` and re-supplies non-persisted configuration
  (tools, permission handler, custom agents, agent, model, skills). It never
  sends. `created` requires verified local and native binding; `missing` is
  returned only when the record proves no submission attempt and native
  metadata proves absence. Any admission attempt with absent native state is
  `unknown`.
- `submit()` subscribes and checks authentication before persisting an
  admission intent strictly before the native send, then passes the complete
  assembled prompt verbatim with `clientTurnId: submission`. Pre-send
  auth/subscription failures record `not_admitted`. A returned message id or a
  matching root `user.message` (including via `getEvents()` when a send throws
  after acceptance) records `admitted`. A persisted intent/unknown without
  native proof stays `unknown`, and an empty transcript after a restart never
  turns a recorded attempt into `not_admitted`. Untracked session references are
  never resumed or implicitly resubmitted; recorded sessions reattach only
  through the recovery path above and never resend.
- Only one active turn is allowed per native session; a second submission is
  rejected without queueing. Parallel branches use independent native sessions
  and isolated durable records. Same-session correction is allowed only after a
  persisted terminal success; it sends only the correction prompt.
- `inspect()` lazily reattaches once after a restart and replays native history
  idempotently. Live success requires a correlated root `session.idle`
  (non-aborted) after an admitted submission was consumed; the terminal
  observation is persisted immediately. An assistant message, report, prose, or
  uncorrelated idle never proves completion; a report-before-idle crash, routine
  shutdown, or unsettled restart is `unknown` and blocks instead of duplicating
  work. Persisted current-submission `session.error` or error shutdown becomes
  `failed`; aborted idle becomes `cancelled`/`interrupted`. A cold restart
  reports a persisted terminal only when native binding is verified and no
  newer or foreign submission/active client is observed. Query or connection
  failures return `unknown`, never a stale `running`.
- `cancel()` reattaches when needed and calls `session.abort()` only for a
  tracked active turn, returning `true` only when the abort was accepted. Stop
  confirmation comes only from an inspected terminal `cancelled`/`interrupted`
  state for that submission; abort acceptance, connection loss, or a
  never-terminal turn is not stop proof and returns `false` on later checks.
  Background cleanup is never inferred from abort acceptance; background work
  remains honestly `unobservable`.
- `pendingPermissions()` combines live `permission.requested` events with
  `session.rpc.permissions.pendingRequests()` and reports `unknown` when the
  query fails and no local pending item is known. Permissions survive restart
  is reported as `false`: CLI has no interactive approval surface, and this
  slice does not claim durable approval state across restart even though
  unresolved requests can be reconstructed from native history after a resume.
- Usage comes from `assistant.usage` receipts deduplicated by usage/api-call,
  event, or content identity into persisted per-turn `turnAccounting`; replay,
  restarts, and corrections do not double count. A public usage-metrics read is
  used only when a single terminal turn has no event receipts and the metric is
  attributable; missing data stays incomplete/omitted and no cost is claimed.
  Tool start/complete events produce audit entries with native id, status, and
  mutating classification.

### Structured result tool

The adapter registers the official SDK `defineTool("flowgraph_report", ...)`
with `NodeResultJsonSchema`, `skipPermission: true`, and no `isTerminal`. The
handler rejects sub-agent attribution, validates with `NodeResultSchema`, and
submits through canonical `ReportIntake` with the invoking session, current
admitted message id (bounded fallback), and native tool-call id (synthetic
fallback when too long). Errors are returned to the model and never persisted;
identical duplicates are idempotent and conflicting reports are rejected.
Prose is never parsed as an outcome.

### Permissions

The default policy is `deny`: every native permission request is rejected with
feedback, so a denied write is never performed. The opt-in
`--copilot-permission-policy workspace` policy is a narrow user-authorized
allowance for one-shot workspace file reads and writes only. It resolves the
symlink-safe canonical path, requires it to stay inside the canonical project,
and rejects FlowGraph/harness protected paths (`.flowgraph`, `.github/agents`,
`.github/copilot`, `.opencode`, `.codex`, `.git`, `AGENTS.md`, harness config).
It always rejects shell, URL, MCP, memory, hook, other custom tools, managed
approval requirements, and sandbox-bypass/escalation requests, and never stores
persistent approvals or calls `approveAll`.

An embedding host can supply `permissionDecision` for explicit per-request
host-authorized decisions (`approve-once`, `reject`, or `pending` to defer);
undefined falls back to the configured policy and handler errors deny. The
Copilot agent plugin harness uses the narrow workspace policy through
`createWorkspacePluginPermissionDecision`: workspace reads/writes are approved
once, protected paths (including `.flowgraph/state` and `.github/agents`) are
rejected, and non-workspace requests such as shell, URL, or MCP calls become
pending instead of being auto-approved. Its `flowgraph_permission` tool requires
explicit user confirmation and only performs one-shot `approve-once` or `reject`
decisions. The negotiated inline MCP Apps panel is read-only on Codex; for
interactive Copilot sessions the shared MCP server enables app actions only when
the host negotiates MCP Apps and `serverTools`. Panel human decisions and
one-shot permissions use app-only `flowgraph_app_respond` and
`flowgraph_app_permission` tools gated by an in-memory opaque app-context token
minted in `flowgraph_graph` result `_meta`, with revision, ownership, declared
outcome, and non-elevated pending-request validation; the token is never in tool
content and dies with the server process.
The adapter also exposes `resolvePermission(ref, requestID, "approve-once"|"reject")`
which resolves exactly one pending request through the public SDK
`rpc.permissions.handlePendingPermissionRequest` API. Only one-shot approval or
rejection is possible: session/location/permanent approvals are never offered
or persisted, and managed-approval or sandbox-escalation requests are always
rejected even if the host asks to approve them. The CLI has no interactive
approval command, so it relies on the deny/workspace policy.

Worker sessions disable runtime config and file-hook discovery, never inject
`pluginDirectories`, disable the `flowgraph` MCP server for the session, and
strip flowgraph MCP servers/tools from every profile (including unrestricted
profiles) while preserving `flowgraph_report` and unrelated profile tools and
MCP servers.

### Capabilities

```json
{
  "id": "copilot",
  "displayName": "GitHub Copilot",
  "agents": { "discovery": "native | configured" },
  "sessions": { "runScope": false, "adoptLegacyRuns": false },
  "results": { "mechanism": "native_tool", "corrections": true },
  "permissions": { "survivesRestart": false, "approval": "none | host" },
  "security": { "nativePermissions": true, "protectedPaths": "none", "backgroundWork": "unobservable" },
  "usage": { "tokens": true, "cost": false },
  "audit": true
}
```

`approval` is `host` only when the embedding host supplies `permissionDecision`;
the CLI reports `none`. `survivesRestart: false` is intentional honesty: the CLI
has no interactive approval surface and real restart approval resolution is not
claimed. `protectedPaths: "none"` is conservative: the workspace policy enforces
its path rules through the SDK permission callback, but the adapter does not
claim a general sandbox or protected-path guarantee beyond native permission
requests. `backgroundWork: "unobservable"` is never upgraded from abort
acceptance or connection loss.

## Implement `HarnessAdapter`

Implement `src/execution/harness.ts`:

```ts
export interface HarnessAdapter {
  readonly capabilities: HarnessCapabilities

  listAgents(): Promise<AgentDescriptor[]>
  resolveAgent(agentRef: string): Promise<AgentDescriptor | undefined>

  createRunScope?(input: {
    title?: string
    metadata: Record<string, string>
  }): Promise<{ ref: SessionRef }>

  createSession(input: {
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<{ ref: SessionRef }>

  resumeSession?(input: {
    ref: SessionRef
    agentRef: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<"reusable" | "missing" | "incompatible" | "active" | "unknown">

  submit(input: {
    session: SessionRef
    submission: SubmissionRef
    text: string
    metadata?: Record<string, string>
  }): Promise<void>

  inspect(session: SessionRef): Promise<ExecutionSnapshot>
  pendingPermissions(session: SessionRef): Promise<PendingPermissions>
  cancel(session: SessionRef): Promise<boolean>

  recoverSession?(input: {
    ref: SessionRef
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<"created" | "missing" | "unknown">

  completionInstruction?(input: {
    nodeID: string
    allowedOutcomes: string[]
  }): string

  submissionState?(
    session: SessionRef,
    submission: SubmissionRef,
  ): Promise<SubmissionState>

  observeSessionChanges?(
    listener: (session: SessionRef) => void,
  ): () => void
}
```

### Method requirements

- `listAgents` returns descriptors. Set `selectable: false` and a `reason` for agents the workflow must not use. If the harness has no native agent catalog, map configured profiles and report `agents.discovery: "configured"`.
- `resolveAgent` re-checks at admission time. Agent configuration may change after validation.
- `createRunScope` is optional. Use it only if the harness has a real grouping session. Otherwise leave `runSessionID` null; the engine supports that.
- `createSession` must not prompt. Parent is optional and may be ignored. `title` is an optional readable fallback: adapters with native session naming may ignore it (the Codex adapter keeps native thread naming), while harnesses without supported native naming use it. The engine never puts internal run or step IDs in visible titles. Naming is presentation-only and must not block, fail, or retry execution. Session inputs accept an optional `workspace` for hosts that supply a workspace per session.
- `ExecutionSnapshot.summary` is optional terminal native text for direct observation only. Workflow nodes still complete only through the canonical structured report; the engine never parses `summary` as a result.
- `submit` receives the complete assembled prompt verbatim; FlowGraph does not truncate objectives, handoffs, or prompts. Pass the text unchanged to the native harness and let the harness/model manage context windows and compaction. If a transport or harness limit rejects a submission, surface an accurate error rather than silently rewriting content. `submit` resolves after admission proof, not completion. If the harness cannot prove admission after a crash, return `unknown` from `submissionState`.
- `inspect` must be cheap. Fetch messages/audit only when the native work is terminal. Use `finishedAt` when the harness exposes an idle/completion timestamp. It may lazily reattach/read a native session after a restart, but must never submit work. It may return per-turn `turnAccounting`, cumulative `usage`/`audit`, and a `backgroundWork` observation.
- `pendingPermissions` must return `unknown` if absence cannot be proven. Never return `none` by default after a restart.
- `cancel` returns `true` only when the harness accepted the interrupt request. Acceptance is not stop confirmation: callers inspect until a terminal state proves termination. Unknown states and errors are never stop proof.
- `resumeSession` (with `sessions.reuse: true`) must never submit work. It verifies the native session still exists, matches the agent/profile/model/workspace/location and `metadata.continuityKey`, has no pending permission or unresolved admission, and is in a usable quiescent terminal turn. Only `reusable` permits continuation; `missing`/`incompatible` allow a fresh-session fallback; `active`/`unknown` must block without a duplicate turn or fresh bypass.
- `submit` must fail closed when the session is active, starting, unknown, or in an unusable terminal state. Do not start overlapping turns in one session.
- `inspect` may report `submission` (and `turnID` when available) so the engine can reject stale snapshots from an older turn of a reused session.
- `completionInstruction` must tell the agent exactly how to return the structured result. It is static adapter text, never derived from agent output.
- `observeSessionChanges` is an optional wake hint for native session state or terminal changes. Call `listener(session)` for relevant sessions in the active location and return an unsubscribe function that aborts the subscription. The engine only uses the hint to re-inspect through the normal observation and durability path; it never treats a hint as completion proof, and subscribes only once per runner. Subscription failures must fall back to bounded polling.

Adapters must be safe for concurrent calls on different sessions. The engine observes parallel branches concurrently.

`SessionRef` and `SubmissionRef` are persisted in `RunRecord`/`StepRecord` fields with a 128-character limit. If a native identifier is longer, map it to a stable bounded key and keep the native value in adapter-local storage.

## Portable runtime

Adapters do not construct the engine directly. A host calls
`createFlowgraphRuntime` and supplies either an adapter instance or a provider:

```ts
const runtime = await createFlowgraphRuntime({
  project: { id, canonical, directory },
  storage,
  harness: myAdapter,
  emit: (event) => hostEventBridge(event),
})
await runtime.start()
```

A provider receives the portable components an adapter legitimately needs:

```ts
const runtime = await createFlowgraphRuntime({
  project,
  storage,
  harness: async ({ project, workflowRoot, store, storage, intake, invocations }) => {
    return createMyAdapter({ project, workflowRoot, store, storage, intake, invocations })
  },
})
```

`intake` is the canonical way to transport a native structured result. The
adapter must not write `ReportRecord`s directly; adapter-local durable records
such as Copilot session identity use the supplied `storage` port under their
own bounded prefix. The runtime factory does not import any harness-specific
module.

## Direct native harness use (without the workflow engine)

A non-FlowGraph caller can construct a supported native adapter directly, run a
single-agent session, observe it, cancel it, and recover it after a restart
without starting the workflow engine or importing plugin UI. The workflow engine
remains the owner of workflows, graph state, structured result tools, and
`ReportIntake`.

### Public entry points

```ts
import {
  NATIVE_HARNESS_CONTRACT_VERSION,
  type NativeHarnessAdapter,
} from "@alvarolorentedev/opencode-flowgraph/harness"
import { createOpenCodeHarnessAdapter } from "@alvarolorentedev/opencode-flowgraph/harness/opencode"
import { createCodexHarnessAdapter } from "@alvarolorentedev/opencode-flowgraph/harness/codex"
```

- `./harness` is the typed contract and exports `NATIVE_HARNESS_CONTRACT_VERSION`,
  `NativeHarnessAdapter`, `SessionRecoveryState`, `HarnessCapabilitiesSchema`,
  `runHarnessAccess`, and the existing snapshot, permission, submission,
  session, and `AgentDescriptor` types. It imports no harness SDK or plugin UI.
- `./harness/opencode` and `./harness/codex` are separate built Node ESM entries
  with typed source declarations. They stay isolated from each other and from
  `@opencode/plugin`, `@opentui/*`, and plugin UI code. Importing one does not
  load the other harness or its dependencies.
- The package remains one package with the existing `@next` release policy and
  no manual version bump. The Copilot adapter is available as the built-in CLI
  harness (`--harness copilot`) but is not exported under the direct `./harness`
  boundary yet. Do not claim direct-boundary Copilot readiness from the
  interface alone.

`NativeHarnessAdapter` is the `HarnessAdapter` contract without the
workflow-only `completionInstruction` method, with `recoverSession` and
`submissionState` required:

```ts
const adapter: NativeHarnessAdapter = createOpenCodeHarnessAdapter({
  connection: {
    app: { version: openCodeVersion },
    location: { directory: workspace },
    agent: { list: () => client.agent.list() },
    model: { default: () => client.model.default(), list: () => client.model.list() },
    session: {
      create: (input) => client.session.create(input),
      get: (input) => client.session.get(input),
      prompt: (input) => client.session.prompt(input),
      interrupt: (input) => client.session.interrupt(input),
      context: (input) => client.session.context(input),
    },
    permission: { list: (input) => client.permission.list(input) },
  },
  workspace,
})
```

### Host requirements

- **OpenCode:** supply a structural native connection `{ connection, workspace?,
  options? }`. The connection is the used subset of the OpenCode plugin
  context: `app.version`, optional `location`, optional `options`,
  `agent.list`, `model.default/list`, `session.create/get/prompt/interrupt/context`,
  `permission.list`, and optional `event.subscribe`. An existing plugin
  `Context` is assignable. `workspace` overrides the native location used for
  session creation and reserved-session verification, agent/model queries, and
  event filtering. Direct capabilities are honest: results are `none` with no
  corrections, `sessions.runScope` is `false`, `sessions.adoptLegacyRuns` is
  `false`, `protectedPaths` is `none`, `backgroundWork` is `unobservable`, and
  `nativePermissions` is `true`. Direct mode installs no execution hook, so it
  cannot create run scopes or operate sessions linked to them: root-like
  `createSession` metadata is rejected; `createSession`, `submit`,
  `recoverSession`, and `resumeSession` recursively verify native `parentID`
  chains and FlowGraph `runSessionID` associations with cycle detection and a
  32-session bound, failing closed on missing/conflicting metadata or any
  unverifiable lookup. The plugin constructor path keeps its existing workflow
  capabilities and native grouping.
- **Codex:** supply `{ workspace, agentDirectory?, sessionDirectory,
  protectedStateDirectory, codexHome, codex, pluginID?, env? }`. The factory
  starts the Codex app-server and returns a started `NativeHarnessAdapter` with
  `close()`. The workspace must be outside Codex's private state directories and
  the private state must be outside the workspace. Direct mode uses no
  `outputSchema`, `ReportIntake`, or JSON result parsing; it preserves the
  restricted `flowgraph_worker` profile, approval policy `on-request`, and no
  auto-approval. Completed turns become `succeeded` with the final assistant
  text as `summary`; direct capabilities report results `none` and no
  corrections. `close()` denies unresolved approvals and stops the app-server.
- The host owns agent identity, workspace boundaries, native permissions, and
  native connections. FlowGraph does not supply a router, daemon, fake adapter,
  or credential store for direct use.

### Sessions, continuation, and observation

1. `listAgents` / `resolveAgent` report native discovery. Reject unknown,
   hidden, non-primary/subagent, or unconfigured agents before creating work.
2. `createSession` allocates a native session and does not prompt.
3. `submit({ session, submission, text })` passes the prompt verbatim (no
   truncation or rewriting) and resolves after native admission, not
   completion.
4. **Continuation** is a second `submit` on the same session reference with a
   fresh submission reference. The caller confirms the previous turn is
   quiescent before sending it. Codex rejects a second submit while a turn is
   active. OpenCode does not enforce turn exclusivity on the host's behalf.
5. `inspect` is cheap and repeatable. Native states are `starting`, `running`,
   `succeeded`, `failed`, `interrupted`, `cancelled`, or `unknown`; a direct
   terminal snapshot may include `summary` as observation only.
6. `pendingPermissions` returns `unknown` when absence cannot be proven and
   never auto-approves. OpenCode reports native requests; Codex reports
   connection-bound approval requests and denies them on cancel/close. Pending
   approvals do not survive a Codex app-server restart.
7. `submissionState`: OpenCode returns `admitted` only when the exact submission
   is proven in the transcript; absent proof is `unknown`, never a false
   `not_admitted`. Codex returns `admitted` from a matching native turn/record,
   `not_admitted` only when a different submission is proven on that session,
   and `unknown` otherwise.
8. `cancel` returning `true` means the interrupt request was accepted, not that
   native work stopped. Confirmation requires a terminal `inspect` (or snapshot)
   proving `interrupted`/`cancelled`. Errors, non-terminal observations, and
   `unknown` are not proof of stop; callers must keep observing and must not
   start another turn until quiescence is confirmed.
9. `recoverSession({ ref, metadata, parent? })` returns `created`, `missing`, or
   `unknown` without submitting work. OpenCode verifies returned identity (when
   reserved), metadata, parent, and workspace, and in direct mode recursively
   verifies the ancestry/association graph before returning `created`; a
   404/not-found is `missing`, and other uncertainty or unsafe ancestry is
   `unknown`. Codex conservatively verifies the durable session
   record, profile, and `thread/resume`; it never submits a prompt and reports
   `unknown` when it cannot prove the native state. Restart recovery observes a
   completed native turn without re-sending the prompt.
10. `observeSessionChanges` is only a wake hint; it is never completion proof.

Workflow-specific structured result tools (`flowgraph_report`, `outputSchema`,
schema validation, corrections) and graph transitions stay in FlowGraph and are
not part of the direct native contract.

## Standalone CLI adapter provider

The standalone CLI supports the built-in Copilot harness and the trusted local
adapter-module path. They are mutually exclusive:

```bash
flowgraph run development "implement it" --harness copilot
flowgraph run development "implement it" --harness copilot --copilot-permission-policy workspace
flowgraph validate development --harness copilot
```

`--harness` currently accepts only `copilot`. `--copilot-permission-policy`
accepts `deny` (default) or `workspace`; it is rejected without `--harness
copilot`. Unknown values and combining `--harness` with `--adapter-module` are
usage errors (exit `2`). Help, missing-adapter errors, and run blocker guidance
include the selected harness and policy. The built CLI keeps the Copilot SDK as
a lazy dynamic import so non-Copilot paths do not load the SDK or its runtime.

The CLI and future native plugins also use the local adapter provider entry
point. A trusted local module must export:

```ts
export async function createHarnessAdapter(context: {
  project: ProjectIdentity
  workflowRoot: string
  store: WorkflowStore
  storage: StoragePort
  intake: ReportIntake
  invocations: InvocationRegistry
}): Promise<HarnessAdapter>
```

Usage:

```bash
flowgraph run development "implement it" --adapter-module ./my-adapter.mjs
```

Rules:

- Only an explicit local file path is loaded. Remote URLs and non-files are rejected.
- Adapter modules execute trusted code in the CLI process. Review them before use.
- The runtime validates `HarnessCapabilitiesSchema` and requires
  `listAgents`, `resolveAgent`, `createSession`, `submit`, `inspect`,
  `pendingPermissions`, and `cancel`.
- Without `--adapter-module`, inspection commands still work and execution
  commands exit with code `3` and a clear message. No fake adapter is shipped.
- A missing or invalid adapter is never reported as workflow validity. The CLI
  distinguishes structural validity from agent resolution.
- CLI state holds only runs started by the CLI. A run owned by another harness
  is not visible, so `pause`, `resume`, `cancel`, and `respond` report it as not
  found in CLI state; the CLI cannot control it.

`submit` must still resolve after admission proof. `inspect` must remain
side-effect free. Foreground `run` polls the engine and never re-submits an
uncertain prompt. `pause` drains through the same engine, including a run
restored after the previous CLI process exited; it refuses while any branch has a
native permission or human decision outstanding. A permission discovered during
the drain stops the wait with exit `1`, leaves the run `pausing`, and prints the
resume command. A persisted active session that
`inspect` reports as `interrupted` or `cancelled` becomes a
`node_interrupted` blocker, then the drained run becomes `paused`. A pause drain
never consumes `max_recovery_attempts`; interrupted or retried pauses remain
resumable.

## Capabilities

`HarnessCapabilities` must be honest:

| Field | Meaning |
|---|---|
| `agents.discovery` | `native` catalog or configured profiles. |
| `sessions.runScope` | The adapter can create a non-node grouping session. |
| `sessions.adoptLegacyRuns` | Only the adapter that wrote pre-identity runs may adopt them. OpenCode only. |
| `sessions.reuse` | The adapter can safely continue a compatible quiescent native session via `resumeSession`. Default false. |
| `results.mechanism` | `native_tool`, `structured_output`, `mcp_tool`, or `none`. `none` makes agent nodes invalid. |
| `results.corrections` | The adapter can submit a correction prompt on the same session. |
| `permissions.survivesRestart` | Pending requests remain queryable after a process restart. |
| `permissions.approval` | `native` UI, `host` callback, or `none`. |
| `security.nativePermissions` | The harness enforces its own permission model. |
| `security.protectedPaths` | `tool_hook`, `approval_hook`, `best_effort`, or `none`. The Copilot adapter conservatively reports `none` while its opt-in workspace permission policy still rejects protected paths. |
| `security.backgroundWork` | `blocked` or `unobservable`. |
| `usage.tokens` / `usage.cost` | What the adapter can actually report. |
| `audit` | The adapter can produce tool-call audit entries. |

Do not set `protectedPaths: "tool_hook"` unless every file-write and shell tool is intercepted. Use `"best_effort"` when known file tools are blocked and shell protection is heuristic; it warns users that the check is not a sandbox. The OpenCode adapter reports `"best_effort"`. Do not set `backgroundWork: "blocked"` unless background work is actually rejected. If the adapter detects background terminals and reports `cleanupConfirmed: false`, the core marks the node ambiguous and does not advance it. Confirmed cleanup allows normal continuation. An `unknown` background observation is allowed only for an adapter that honestly reports `"unobservable"`; an adapter claiming `"blocked"` must fail closed when it cannot prove cleanup.

Recovery and retry use the same safety bar as normal observation. A terminal native turn does not prove its background work stopped. `confirmRetry` may proceed only after the affected native execution is confirmed stopped and detected background work is resolved; otherwise the run keeps an actionable blocker. Unrelated healthy parallel branches are not cancelled by a retry of one ambiguous sibling. Background observations attached to a stale turn (older than the current prompt) are ignored.

Cancellation also distinguishes request, acceptance, and termination. `cancel()` returning true means the harness accepted the request, not that native work stopped. The core re-inspects; if termination cannot be confirmed it preserves the active step and blocker with an `ambiguous` step and `native_cleanup_unconfirmed`. A successful completion that raced cancellation is reconciled from its canonical report without advancing the graph.

## Usage and audit accounting

`ExecutionSnapshot.usage` and `audit` are retained for every terminal step, not only success. `usage.complete: false` means the numeric fields are partial; an absent `complete` on a legacy record is unknown and never becomes complete through a merge. A running observation is partial. A terminal observation may be complete only when the adapter actually retrieved the final provider accounting; a failed retrieval or missing totals must not be reported as confirmed zero. Run aggregation is idempotent by persisted `stepID`, so a crash between step persistence and run aggregation neither loses nor duplicates accounting. Repeated cumulative observations for the same step replace older values rather than adding them; an unavailable later observation preserves the prior usage and audit.

Transports that use multiple native turns for one logical step, such as the same-thread result correction, may return `turnAccounting` with one entry per native turn. The core persists those entries separately and aggregates usage from every distinct persisted turn, so earlier correction turns are not lost and a repeated snapshot for the same turn is not double-counted. Missing provider data keeps the aggregate explicitly incomplete.

Audit entries can carry `nativeID`; the core scopes it by persisted step for run aggregation and by native turn inside `turnAccounting`, so duplicate item events are idempotent without assuming IDs are globally unique. `mutatingToolCalls` is an aggregate count independent of the 200 retained entries. Replaying an event older than the retained window is ignored by timestamp. Exact reconciliation of same-timestamp or out-of-order replays would require unbounded identity history and is a documented bounded-history limitation.

New additive fields are optional. A newer build reads older records and treats missing completeness as unknown. An older strict schema may reject records written by a newer build; downgrading a store is a documented limitation, not a supported migration.

## Structured results

The core accepts results only through `ReportIntake`. Choose a transport:

### Native tool (OpenCode)

Register a typed tool (`flowgraph_report`) and call:

```ts
await intake.submit({
  session: context.sessionID,
  messageRef: context.messageID,
  toolCallRef: context.id,
  result: input,
})
```

OpenCode validates the tool input, verifies the tool message belongs to the
current submission turn (after the current user prompt and before the next), and
the intake re-validates the result against the submission fence.

### Native structured output (Claude, Codex)

- Claude: set `outputFormat: { type: "json_schema", schema }`, read `structured_output` on the result message, validate with `NodeResultSchema`, then submit. The SDK retries invalid schema output natively.
- Codex app-server: pass `outputSchema` on `turn/start`, parse the final agent message as JSON, validate with `NodeResultSchema`, then submit. The app-server is preferred over the TypeScript SDK because it exposes thread IDs before the first turn, approvals, and `turn/interrupt`.
- Use `NodeResultJsonSchema` exported from `src/workflow/schema.ts`. It is generated by `z.toJSONSchema(NodeResultSchema)`; do not maintain a second definition by hand. `test/execution/result-schema.test.ts` pins its fields and required outcomes.

Set `results.mechanism: "structured_output"`. Missing or invalid output should leave no report; the engine applies its normal correction/failure policy.

### Stable report references

A transport without a native tool-call ID must use
`syntheticReportRef(runID, stepID, sessionID, attempt)` from
`src/execution/report-intake.ts`. It returns a namespaced
(`flowgraph:synthetic:`), SHA-256-derived, 84-character reference that is
deterministic for one run/step/session/attempt and fits the 128-character
`toolCallID` field. Pass it as `toolCallRef`. Canonical persistence and dedupe
are identical to a native tool-call ID.

### Canonical report semantics

Only the first valid report persisted for a run/step is canonical. The store
serializes the read/write check per step, so concurrent submissions cannot
overwrite one another:

- same reference and identical content returns the stored report (idempotent);
- same reference and different content is rejected;
- a different reference for the same step is rejected and the canonical report
  is untouched;
- invalid or undeclared outcomes and reports outside an active invocation are
  rejected before persistence.

This is single-server serialization, not distributed exactly-once. Agents may
still repeat external side effects when a node is explicitly retried.

### Client-provided MCP tool (ACP)

ACP has no native structured output. ACP guarantees stdio MCP support on `session/new`, so an adapter can provide a per-session MCP server that exposes `flowgraph_report`.

A practical design:
- Create a per-session report token.
- Start or configure a stdio MCP server with that token in `env`.
- The server forwards the validated result to `ReportIntake` over a loopback channel.
- The agent calls the tool once; the intake attributes the report by token/session.

This is a proof-of-concept assumption, not a confirmed universal behavior. Validate it against real ACP agents before promising ACP support. If the tool is not visible to an agent, ACP nodes cannot produce structured outcomes; do not fall back to parsing free-form text.

## Agent mapping

| Harness | Mapping |
|---|---|
| OpenCode | Native agent ID from `ctx.agent.list`; hidden and `mode: subagent` agents are not selectable. |
| Codex | No native named-agent catalog in the SDK/app-server; map `agent:` to configured profiles (model, sandbox, instructions) or collaboration modes. |
| Copilot | Runtime `rpc.agents.discover` when available; otherwise configured `.github/agents/*.agent.md` profiles mapped through SDK `customAgents` (prompt/model/skills/MCP/tools preserved, `infer:false`, explicit `agent.select` verification). |
| Claude | Agent name from `supportedAgents()`/settings/`.claude/agents`; define agents programmatically if needed. |
| ACP | No named-agent catalog; map `agent:` to configured ACP profiles (command, args, env, optional mode). |

Do not introduce a universal agent definition. Flowgraph resolves the YAML `agent:` string through the adapter’s native configuration.

## Session and recovery differences

- **OpenCode:** native session IDs, parent/child sessions, queryable permissions, context-based admission proof. OpenCode wakes the run-scope parent after every child completion or cancellation, and no supported API disables that while keeping the native link for grouping and restart recovery. The optional `coordinatorModel` plugin option selects the run-scope model; the run scope adds no permission rules, so each node session keeps its agent's native permissions. The plugin's `execute.before` hook rejects every tool call in a run-scope session (all built-in, custom, MCP, and codemode tools) so automatic wakeups cannot modify the checkout. Root identity is classified from durable session metadata (`kind: workflow-run`) and verified creation registration; lookup failures are `unknown` and fail closed without caching, while bounded successful classifications are cached and concurrent lookups deduplicated. Root model errors and rejected tools never advance or block the workflow. Session titles are presentation-only: the grouping session uses a readable title derived from the workflow name and objective, and child sessions use a short deterministic `<Node> · Step <n>` fallback because supported OpenCode releases (verified on 2.3.2, 2.5.1, and 2.6.6) do not automatically title API-created sessions without a title. Existing sessions and user-renamed titles are never updated. Native reuse continues the same session with `session.prompt` and a fresh idempotent prompt ID; compatibility checks `session.agent`, model, location directory, `metadata.continuityKey`, pending permissions and a quiescent `succeeded`/idle state. A reused child keeps its original `parentID`/run-scope link; that old run scope is not reused as a node conversation, but it still has durable `workflow-run` metadata, so the execution guard also blocks its tools if OpenCode wakes it later. No supported API can reparent or detach the child without losing native grouping and restart ownership; a fresh session avoids the wake entirely, while cross-run reuse still accepts the model wake-up (using the optional `coordinatorModel` or global default) with root tool execution blocked. The report tool verifies the tool message lies in the current submission turn before intake.
- **Codex app-server:** `thread/start` returns a thread ID immediately; `thread/resume` resumes; approvals arrive as server requests; `turn/interrupt` cancels. Pending approvals are not queryable after restart. Native reuse stores a profile fingerprint (developer instructions/model/effort), project, continuity key, submission and turn ID with the session record; resume verifies them through `thread/resume`/`thread/read`. An old completed turn is never consumed as a new invocation's result, and a profile change falls back to a fresh thread.
- **Copilot SDK:** `createSession` accepts an explicit `sessionId` and persists a named session without prompting; `send` resolves with the admitted message ID; `session.on` streams events; `session.abort` requests cancellation; `rpc.permissions.pendingRequests` reconstructs pending permissions. The adapter persists bounded session identity, binding, admission intent, terminal observations and per-turn usage/audit records through `StoragePort` without prompts or transcripts, then reattaches with public `resumeSession` (`continuePendingWork: false`) after restart and replays native events idempotently. Recovery never resends a prompt, re-supplies non-persisted config including the permission policy, and fails closed to `unknown` when admission, terminal state, pending permissions or cleanup cannot be proven (report-before-idle plus crash, in-flight sends, lost connections, mismatched bindings). Routine silent restarts, report prose and uncorrelated idle never prove completion; unknown blocks rather than duplicates work. Pending approvals are not claimed to survive restart, background work stays unobservable, and the CLI has no interactive approval surface.
- **Claude Agent SDK:** sessions persist to disk and can be resumed; `canUseTool` is a host callback; `interrupt()`/`AbortController` cancels. The SDK does not expose a session ID before the first query message, so the adapter may need a durable local-ref → native-session mapping. If the mapping is missing after a crash, return `unknown`.
- **ACP:** `session/new` returns an ID immediately; `session/load`/`session/resume` are optional capabilities; `session/cancel` cancels. Pending permission requests are connection-bound; after a restart they are unknown.

The engine’s rule is absolute: an adapter that cannot prove admission, terminal state, or permission absence returns `unknown`; the engine blocks. It never silently re-prompts or retries.

## Permission approvals

The core does not approve permissions. The adapter must either:

- expose the harness’s native UI (OpenCode), or
- implement a host approval surface (future, for Codex/Claude/ACP), or
- run with a static allow/deny policy.

Do not auto-approve to make a workflow pass. Do not claim a protection the adapter cannot enforce. A known pending approval always waits for an explicit decision; `confirmRetry` never bypasses it. Unknown approval state may be retried only after explicit confirmation, cancellation, and a verified terminal state.

## Recovery matrix

The engine never silently repeats work when admission, execution, permission, or
completion state cannot be proven.

| Point | Adapter signal | Engine behavior | Never |
|---|---|---|---|
| Durable report, terminal success | `inspect` returns `succeeded` and a stored report matches the session | Complete the step, persist it, route — only when the terminal state is proven; a report alone never completes it | Re-prompt |
| Succeeded, no report | `inspect` returns `succeeded` | Use remaining corrections when supported, including after restart | Replay the original work prompt |
| Prompt admission unknown | `submissionState` returns `unknown` or throws | Continue bounded reconciliation as `ambiguous_node` | Guess admitted or re-prompt |
| Permission state unknown | `pendingPermissions` returns `unknown` or throws | Preserve the last known permission state and continue observing | Treat unknown as approval or retry before stop is proven |
| Permission pending | `pendingPermissions` returns items | Block with `permission`; wait for the harness UI | Auto-approve |
| Native terminal state unknown | `inspect` returns `unknown` or idle without an outcome | Block `ambiguous_node` after the recovery grace | Retry the node |
| Native failure | `inspect` returns `failed` | Retry the affected checkpoint when the adapter identifies a temporary failure. Otherwise fail with `native_failure`. | Replay completed nodes |
| Interrupted or cancelled | `inspect` returns `interrupted`/`cancelled` with adapter-proven retryable interruption | Automatic retry only with proven inactive execution, clear permissions, confirmed cleanup, safe tool audit, budget and stop intent not user cancellation/pause; otherwise block `node_interrupted` for `confirmRetry` | Re-prompt automatically only when every proof is present |
| Node timeout | The engine's node deadline expires while execution is active | Request interruption and keep observing. Confirmed stops retain the checkpoint for retry within the hard wall-clock limit. | Retry before termination is confirmed |
| Missing admission after restart | `submissionState` returns `not_admitted` | Reuse the prepared session and exact submission when non-admission is proven. | Treat an empty transcript as proof of non-admission |

`test/execution/runner.test.ts` and the contract suite cover these transitions.
The OpenCode integration restart cases cover both a persisted report that
completes the step and an unprovable native terminal state that blocks, and
assert that the prompt is not re-sent.

## Contract tests

`test/contract/harness-suite.ts` exports `describeHarnessContract(name, factory)`.
A new adapter writes a small factory that returns its `HarnessAdapter`, store,
invocation registry, intake, runner, optional security probe, and a stop
function; the shared suite does the rest. It imports no `@opencode/*` module.

`test/contract/copilot-contract.test.ts` runs the same suite against the
Copilot adapter with an injected fake SDK, including capability honesty and
the non-adopting legacy-run refusal. Focused mocked-SDK tests live under
`test/adapters/copilot/`.

The suite runs these scenarios on the adapter's capability variants:

- agent discovery and selectability;
- session creation and submission/admission proof;
- successful completion and a structured result;
- undeclared-outcome rejection;
- duplicate report dedupe and conflicting-report rejection;
- conditional routing and cycles;
- parallel branches and joins;
- nested workflow calls;
- missing results with and without corrections;
- pending and unknown permissions;
- cancellation and node timeout;
- native failure without retry;
- restart with a missing report, an unknown terminal state, ambiguous admission,
  and a missing admission that is abandoned and re-admitted;
- duplicate `start` calls (no accidental re-execution);
- concurrent run isolation;
- harness ownership, foreign-run refusal, and legacy-run adoption.

Capability honesty is part of the suite. A fixture supplies a
`capabilityProbe` that returns one finding per security claim it cannot
demonstrate. The suite fails if a claim such as `backgroundWork: "blocked"` or
`protectedPaths: "tool_hook"`/`"best_effort"` has no probe, and
`test/contract/harness-contract.test.ts` proves a deliberate lie is reported.
The real OpenCode adapter's values are asserted in
`test/adapters/opencode/runtime.test.ts`, and its enforcement paths in
`test/execution/tool-hooks.test.ts`.

`test/fixtures/fake-harness.ts` shows a configurable adapter. The OpenCode RPC
re-export is not part of the suite. `test/architecture/core-is-harness-agnostic.test.ts`
enforces the core import boundary.

## Proof-of-concept checklist for ACP

Before implementing a full ACP adapter:

1. Spawn one real ACP agent over stdio.
2. `initialize` and `session/new` with a per-session MCP report server.
3. Prompt a node; confirm the agent sees `flowgraph_report` and the intake receives a validated result.
4. Trigger `session/request_permission`; confirm Flowgraph blocks and does not auto-approve.
5. `session/cancel`; confirm the stop reason and interruption mapping.
6. Kill the process mid-turn; confirm recovery blocks and does not re-prompt.
7. If `loadSession`/`resume` is advertised, confirm whether a completed report can be recovered from the transcript.
8. If the MCP tool is not visible, document the limitation and defer ACP support.

## Direct contract tests

`test/harness/opencode.test.ts` and `test/harness/codex.test.ts` exercise the
public factory entry points directly with structural OpenCode mocks and a fake
Codex app-server. They cover discovery and invalid-agent rejection, session
creation without prompting, exact long multibyte prompt transport (Codex direct
without `outputSchema`), same-session continuation, terminal summaries, native
pending permissions and no auto-approval, accepted cancellation versus confirmed
terminal interruption (including never-terminal uncertainty), restart recovery
without duplicate prompts, `submissionState` tri-state, and `recoverSession`
created/missing/unknown. `scripts/verify-pack.mjs` imports all three packaged
harness entries from a clean install without `@opencode` or `@opentui`, and the
built harness bundles are checked to stay free of plugin UI and workflow-engine
imports.

## Compatibility snapshot

| Capability | OpenCode | Codex | Copilot | Claude | ACP |
|---|---|---|---|---|---|
| Agent catalog | native | configured | native/configured | native/probe | configured |
| Parent sessions | yes | no | no | no | optional subagents |
| Structured output | native tool | outputSchema | native tool | native | MCP tool (POC) |
| Permissions after restart | queryable | unknown | unknown | unknown | unknown |
| Approval UI | native | host | deny/workspace policy | host | host |
| Protected paths | tool hook | approval/sandbox | none (workspace policy) | PreToolUse | permission/fs |
| Background work blocked | yes | no | no | no | no |
| Native session reuse | yes | yes (profile verified) | capability-dependent | capability-dependent | capability-dependent |
| Cost reporting | yes | no | no | yes | optional |

This table is a design aid, not a support claim. OpenCode and Codex App Server are implemented, and Copilot is implemented as the built-in CLI harness. Claude and ACP are not. Copilot is not exposed under the direct harness boundary yet.

## Next native integration

A Codex adapter will not change the workflow schema, scheduler, persistence
abstractions, or CLI. It supplies a `HarnessAdapter` over the Codex app-server
(agent discovery, sessions, `outputSchema` structured results, cancel, and
permission reporting), then either:

- wraps it in an OpenCode-like plugin that creates the runtime itself, or
- publishes a trusted local CLI adapter module exporting
  `createHarnessAdapter(context)`.

The adapter must report `sessions.adoptLegacyRuns: false` and map its native
session IDs into the `SessionRef` fields. The Codex workflow wrapper lives in
`src/adapters/codex/harness.ts` over the shared native core in
`src/adapters/codex/native.ts`; the direct entry is `./harness/codex`. The
Copilot SDK adapter follows this pattern as a built-in CLI harness. Claude Code
and ACP remain unsupported.
