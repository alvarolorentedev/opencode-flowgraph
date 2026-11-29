# Negative cases

Phase 0 tests the minimum fail-closed behavior without building a FlowGraph adapter.

## Assignment handoff (host-driven prototype)

`assignment-store.test.mjs` passes all of these:

| Case | Behavior |
|---|---|
| Report while the native agent may still run | `state = reported`, `canAdvance = false`; only a native terminal signal can advance |
| Dispatch acknowledged but native admission unconfirmed | `admission = coordinator`; report rejected with “native admission has not been proven” |
| Wrong agent profile | Native admission rejected |
| Restart with an offered/acknowledged assignment | Becomes `unknown`; no token re-offer; report rejected; `canAdvance = false` |
| Late report after interruption | Rejected; no transition |
| Duplicate report | Idempotent only for identical content |
| Conflicting report | Rejected; canonical report unchanged |
| Stale token after a new offer | Rejected as unknown |
| Expired token | Rejected; state becomes `expired` |

Run:

```sh
node --test spikes/codex-m3/probe/assignment-store.test.mjs
```

## Still required at integration level (M4)

These cannot be proven by the store alone and must be run against the chosen execution mode:

| Case | App Server expectation | Host-driven expectation |
|---|---|---|
| Report before native terminal | `turn/completed` is the terminal proof; a final message alone is not enough | `SubagentStop` must arrive; otherwise block |
| Dispatch/admission unconfirmed | `turn/start` must return a turn id; otherwise fail | `SubagentStart` must arrive; coordinator ack is insufficient |
| Restart with offered/unacknowledged work | `thread/read` must show a terminal/idle state or block; no re-prompt | Persisted assignment becomes unknown; block; no re-offer |
| Late report after interrupt | `turn/interrupt` → `interrupted`; no valid result accepted | Late `flowgraph_report` rejected; no step |
| Duplicate/stale token | Reject duplicate turn ids or stale thread refs | Reject duplicate/stale assignment tokens |

The host-driven negative cases are documented because they are required if that path is ever
revived. The Phase 0 decision is to use App Server, where admission, terminal, interrupt, and resume
are protocol-level rather than hook-level.
