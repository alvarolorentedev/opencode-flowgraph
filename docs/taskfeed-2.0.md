# Taskfeed integration after FlowGraph 2.0

This is a handoff specification for `alvarolorentedev/opencode-taskfeed`. It does
not change Taskfeed in this release.

## Generic status mapping

Taskfeed must consume the generic execution status and never interpret workflow
outcome names to decide whether execution succeeded, failed, or can continue.

| FlowGraph status | Taskfeed observation |
|---|---|
| `running`, `pausing` | `running` |
| `paused` | `paused` |
| `blocked` | `awaiting_approval` for a quiescent human gate; otherwise `blocked` |
| `completed` | `completed` |
| `failed` | `failed` |
| `cancelled` | `cancelled` |

`paused` is always a user pause after FlowGraph 2.0. Historical terminal route
pauses are reported by FlowGraph as `failed`.

## Required executor changes

Files: `src/executors/flowgraph/executor.ts`.

1. Replace `runInactive` with a cleanup-confirmation check:
   - require `detail.currentSteps.length === 0`;
   - for `cancelled`, require `run.cancel?.nativeStopConfirmed === true`;
   - for `completed`/`failed`, a non-empty `currentSteps` keeps the job blocked
     as `run_cleanup_unconfirmed` and retains capacity.
2. For `failed`, load the step identified by `run.failure?.stepID` and use its
   `result.summary` and `result.evidence`. Do not assume the last recorded step
   caused the failure. Fall back to `failure.message` only when the step record
   is unavailable.
3. For `completed`, use the last completed step or the run summary. Do not infer
   status from outcomes such as `no_change`; repository changes are a delivery
   decision, not a workflow lifecycle decision.
4. Keep the existing trusted-context and session-isolation checks unchanged.
5. Continue forwarding a human decision through `respondRun` with the gate ID,
   current revision, and a declared outcome.

## Admission reconciliation after an abrupt restart

Taskfeed persists the request identity before calling `startRun`. When the
process that admitted a run is killed before the response is recorded, the next
process must reconcile that request instead of guessing:

1. Call `findRun({ requestID })`.
2. `{ state: "found", run }`: adopt `run.runID` and keep observing. Verify
   `run.project.directory`/`canonical` matches the assigned worktree first.
   A record whose canonical project differs from the active project raises
   `invalid_state` rather than `found`; that is an unknown, not an absence.
3. `{ state: "not_found" }`: no run for that request exists in this project
   storage at query time. Never treat this as proof that a previously
   acknowledged run stopped. Distinguish the two cases:
   - Uncertain admission: the request identity is persisted but no run ID or
     other admission receipt was ever observed, the same verified storage is
     intact, and no admission is in flight. Preserve the worktree, branch,
     commits, candidate, and PR, and retire only the stale request before
     retrying.
   - Prior handle or admission receipt: the caller already observed a run ID or
     another receipt for this request, or admission may still be in flight. The
     lookup is inconsistent/unknown, not non-admission. Keep the execution
     reservation and do not retire or retry. Retry only after the provider or
     harness affirmatively settles the original execution; a missing record
     cannot prove that a known execution stopped.
4. An RPC error (`unavailable`, `invalid_state`, ...), a duplicate match, or a
   truncated `listRuns` page is unknown. Keep the execution reservation and
   re-observe; Retry must explain the reason and refuse.

`not_found` is scoped to one project storage and harness context. The OpenCode
plugin and the standalone CLI do not share state, and a different server or
project database is a different scope. `not_found` is affirmative
non-admission only for an uncertain admission on the same verified intact
storage with no in-flight admission; otherwise it is unknown. Do not use the
length of a `listRuns` page as proof of absence: it is capped at 200, while
Flowgraph's project run cap is 500.

## Task context identity and native session reuse contract

FlowGraph can continue an agent's own native conversation across loop revisits
and across separate authorized runs for the same task. Taskfeed owns the
mapping from its stable job/task identity to FlowGraph's opaque `contextID`;
FlowGraph stays GitHub-agnostic and never derives task identity from issues,
PRs, branches, or objectives.

Minimal contract Taskfeed must implement:

1. Generate or persist one opaque `contextID` (1–128 characters, no personal
   data or secrets) per task lifecycle. Pass it on every run for that task:
   `startRun({ workflowID, objective, requestID, contextID }, { location })`.
   The CLI equivalent is `flowgraph run <workflow> "<objective>" --context-id
   <id>`; the Codex MCP `flowgraph_run` tool accepts the same optional
   `contextID`.
2. Keep the same `contextID` for authorized implementation, review-rework and
   external pull-request rework runs of that task in the same project/worktree
   and harness. Do not share a `contextID` across unrelated tasks, projects, or
   worktrees. Use a fresh `requestID` per new run; reusing one `requestID` with
   a different `contextID` returns `idempotency_conflict`.
3. Omitting `contextID` keeps reuse run-local to that one run. That is safe for
   one-shot work; cross-run rework requires the stable context identity.
4. When the task lifecycle ends (completed, failed, or cancelled) and no run for
   that context is active or ambiguous, call `retireContext({ contextID })`
   (CLI: `flowgraph retire-context <id>`). Retirement is idempotent, removes
   only that project's reuse associations, and tombstones the context so old
   native sessions are never resumed. It never deletes native sessions or
   conversation history, and task completion alone does not delete them.
   FlowGraph follows existing retention and harness controls.

Reuse is conservative: only the same task, project/worktree, harness, workflow
node/call path and agent with compatible profile/workspace and a proven
quiescent native session is resumed. Missing or incompatible sessions fall back
to a fresh session with the normal handover prompt; active or unknown native
state blocks without creating a duplicate turn. Every invocation keeps a fresh
step/prompt identity, so old reports or tool calls cannot advance a new
invocation. The client never sees conversation history through FlowGraph; the
harness owns history, compaction, prompt caching and model context.

`contextID` is never logged, prompted, or emitted in run events. FlowGraph does
not require any shared-memory storage implementation for native reuse; existing
workflow results remain the handover fallback.

## Uncapped objective compatibility

FlowGraph no longer imposes an application-level objective or prompt byte cap.
The companion Taskfeed change must:

1. Remove any client-side objective cap (including 16 KiB / 24 KiB checks) and
   remove `objective.max(...)` bounds from Taskfeed's FlowGraph run summary/detail
   schemas so large objectives round-trip unchanged.
2. Update the strict capabilities schema to accept
   `limits.maxObjectiveBytes: number | null` (legacy servers send a positive
   number; new servers send `null` for unbounded). Treat `null` or an absent
   field as no application limit, not as a finite fallback.
3. Forward the complete objective to `startRun`; do not truncate or rewrite
   Unicode or multibyte content.
4. Distinguish a definitive pre-admission rejection from uncertain admission.
   A filesystem storage size rejection from `startRun` is `invalid_input` and
   creates no run, source, harness sidecar, or idempotency reservation, so the
   request can be retired/retried. Existing uncertain errors
   (`unavailable`, `invalid_state`, transport timeouts) still require keeping the
   execution reservation and re-observing.
5. Upgrade FlowGraph and Taskfeed together: older strict Taskfeed schemas cannot
   parse `limits.maxObjectiveBytes: null` or run records with objectives above
   16 KiB. Older strict FlowGraph schemas likewise cannot read those stored runs
   or the new capability value.

## Taskfeed workflow configuration

Update the maintained `.flowgraph/development.yaml` in Taskfeed:

```yaml
analyst:
  routes:
    ready: implementer
    no_change: complete
    blocked: fail

implementer:
  routes:
    ready: quality
    needs_definition: analyst
    blocked: fail

quality:
  routes:
    approved: commit
    changes_requested: implementer
    needs_definition: analyst
    blocked: fail

commit:
  routes:
    committed: complete
    failed: implementer
    blocked: fail
```

Call-node routes, if present, become `{ complete, fail }`. Rename any node whose
ID is `fail`.

## Native harness availability (FlowGraph #33)

FlowGraph now exposes reusable, typed direct harness entries for single-agent
use without running a workflow:

```ts
import {
  NATIVE_HARNESS_CONTRACT_VERSION,
  type NativeHarnessAdapter,
} from "@alvarolorentedev/opencode-flowgraph/harness"
import { createOpenCodeHarnessAdapter } from "@alvarolorentedev/opencode-flowgraph/harness/opencode"
import { createCodexHarnessAdapter } from "@alvarolorentedev/opencode-flowgraph/harness/codex"
```

- Contract version: `NATIVE_HARNESS_CONTRACT_VERSION` is `1`. Taskfeed should
  feature-detect the exported version and factory functions, and treat an
  unknown/missing version as unavailable rather than guessing.
- Availability: the entries ship in the ordinary package under the existing
  `@next` release policy after the `feat(harness): ...` merge to `main`; there
  is no separate package or manual version bump. Consumers should install the
  published `@next` candidate (or an exact promoted version) and not assume the
  entries exist in an older `@latest` release.
- OpenCode direct use takes a host structural connection plus optional
  `workspace`/`options`; Codex direct use starts the app-server via
  `createCodexHarnessAdapter` and requires `close()`. Both support discovery,
  session creation without prompting, verbatim prompt submission, same-session
  continuation, inspection, cancellation, submission-state tri-state, and
  conservative recovery. OpenCode direct mode reports `sessions.runScope: false`
  because it cannot install the plugin execution guard; it rejects root-like
  metadata and refuses create/submit/recover/resume when recursive ancestry or
  `runSessionID` links a session to a workflow-run root or cannot be verified.
  OpenCode absent submission proof is `unknown` (never
  `not_admitted`); Codex can report `admitted`, `not_admitted`, or `unknown`.
  `cancel()` true only means accepted; confirmation requires a terminal
  inspection.
- Workflow result tools and graph state stay in FlowGraph. Taskfeed must keep
  its own workspace, identity, permissions, quiescence checks, and persistence
  around the native session references.
- Copilot is not exposed yet. Do not probe for or claim `./harness/copilot`
  until FlowGraph #28/#29 land and the Copilot adapter tests pass.
- See [`adapters.md`](adapters.md#direct-native-harness-use-without-the-workflow-engine)
  for host requirements, capability truth, and state semantics.

## Verification

- Update `tests/unit/flowgraph-executor.test.ts` for:
  - failed run evidence from `failure.stepID`;
  - legacy route pause shown as failed;
  - terminal status with active steps retaining capacity;
  - cancelled run requiring `nativeStopConfirmed`.
- Run the real Flowgraph OpenCode test for a workflow whose declared outcome
  routes to `fail`.
- Upgrade FlowGraph and Taskfeed together; Taskfeed's documented workflow must
  validate under FlowGraph 2.0.
