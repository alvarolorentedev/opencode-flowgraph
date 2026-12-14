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
