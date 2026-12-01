# FlowGraph M4.0 feasibility probes

These probes are **disposable technical validation tools**, not production
FlowGraph or Codex support. They live outside `src/` and are excluded from the
npm package. They never read or copy `auth.json`, tokens, or other credentials.

M4.0 has two subphases:

- **M4.0A** — executable probe preparation and local/mock testing. This is
  complete in the reviewed working tree.
- **M4.0B** — real macOS Codex Desktop and paired mobile validation. This
  requires the actual target environment and remains **NOT RUN** here.

A local PASS does not pass a real Codex, Desktop, or mobile gate.

## Prerequisites

- macOS with Codex Desktop and a pinned Codex CLI available as `codex`
  (or set `CODEX_BIN=/absolute/path/to/codex`).
- An existing ChatGPT login visible to Codex. Do not copy credentials; the child
  App Server inherits `CODEX_HOME`.
- Node.js 18+.
- For mobile gates: a paired iOS or Android device with Codex Remote.
- A checkout of this repository.

Check the environment first:

```sh
cd /path/to/opencode-flowgraph
node spikes/codex-m4/probe/setup.mjs
```

`setup.mjs` stages a local marketplace plugin, rewrites the MCP command to an
absolute Node path, installs the plugin into the selected Codex home, records the
Codex version/login status, and captures a protocol schema digest when the pinned
CLI supports `codex app-server generate-json-schema`. It does not copy auth
material.

If you need an isolated CLI home for mechanics testing:

```sh
CODEX_HOME=/tmp/opencode/m4-codex-home node spikes/codex-m4/probe/setup.mjs
```

The Desktop application normally uses the real user Codex home; do not point it
at an isolated home unless you know how your Desktop build is configured.

Then run the local verification:

```sh
node spikes/codex-m4/probe/verify.mjs
```

Expected locally: `localStatus: PASS`. `B1`, `B3`, `B6`, `B7`, `B8` and the real
approval bridge remain `BLOCKED` or `NOT RUN` until a real Codex environment is
used. This is intentional.

Check collected evidence at any time:

```sh
node spikes/codex-m4/probe/verify.mjs --status
```

## M4.0B guided macOS Desktop and mobile validation

Run the phases in order. After each phase, run `verify.mjs --status` and record
the exact evidence file. Where a step says "record", use a screenshot, screen
recording, or the generated JSON evidence. Do not edit evidence to make a FAIL
look like a PASS.

### B1 — Desktop plugin discovery, skill, MCP startup

1. Run `node spikes/codex-m4/probe/setup.mjs` and confirm `plugin_added` is PASS.
2. Quit and reopen Codex Desktop so it reloads installed plugins.
3. Open a conversation in a temporary project directory unrelated to production
   files. Ask:

   > Use the FlowGraph M4 probe skill to call `m4_environment`. Show the full
   > result. Do not run any other tool.

4. Record whether the plugin/skill is discoverable without guessing its name,
   whether the `flowgraph-m4-probe` MCP server starts, and whether
   `m4_environment` is listed and callable.
5. Ask for `m4_environment` again and record the task-store path, PID, Node
   version, and whether `CODEX_HOME` is visible.
6. Run the local B1 check for executable/App Server evidence:

   ```sh
   node spikes/codex-m4/probe/desktop-environment.mjs
   ```

PASS requires all of: plugin discovered, skill available, MCP server connected,
tools listed, `m4_environment` callable, Codex executable/version recorded, and a
child App Server initialized. Desktop discovery cannot be inferred from the CLI.

### B2 — MCP lifecycle and delayed execution

1. In the Desktop conversation, ask:

   > Call `m4_start_delayed` with delayMs 60000 and objective "B2 turn-end
   > probe". Return immediately with the task ID. Do not wait for completion.

2. Record the task ID and the time the Desktop chat turn visibly finishes.
3. Reopen the same conversation. Ask:

   > Call `m4_status` for task `<TASK_ID>` and show the status.

4. Wait until at least 60 seconds have passed. Ask again. Expected: the task is
   `completed` and `m4_status` returns the persisted result.
5. Open a second conversation for the same project and call `m4_status` for the
   same task. Expected: shared task state is readable.
6. Close the original conversation and call `m4_status` from the second.
7. Identify the plugin MCP host process without killing unrelated processes:

   ```sh
   pgrep -fal 'codex-m4/probe/mcp-server.mjs'
   ```

   Kill only that PID. Then reopen a conversation and call `m4_status` again.
   Expected: persisted state is still readable; the old `ownerAlive` is false and
   an unfinished task is honestly stale, not silently completed.
8. Repeat the delayed task with a short delay on mobile Remote if available.

PASS requires delayed execution independent of the originating tool call, status
after reopening, survival across conversation close, and honest host-loss state.
Desktop chat-turn lifetime is NOT proven by the local self-test.

### B3 — Persistent native threads and recovery

This probe uses the real Codex App Server and makes a model call.

```sh
node spikes/codex-m4/probe/native-threads.mjs
```

Expected evidence in `spikes/codex-m4/evidence/b3-native-threads.json`:

- `thread/start` returned a thread ID before the turn;
- native thread naming was accepted, or the exact rejection is recorded;
- `turn/start` accepted `clientUserMessageId`;
- the turn reached `completed`;
- structured output parsed;
- `thread/read` history contains the matching `userMessage` client ID;
- the non-idempotent append counter contains exactly one line;
- restart plus `thread/resume` read terminal history without appending again;
- an admission crash after native acceptance was reconciled without starting a
  duplicate turn.

Then test actual MCP-host-owned execution and host termination:

1. In Desktop, ask:

   > Call `m4_native_thread_start` and return immediately with the child PID.
   > Do not start another task.

   This starts the B3 native probe as a child owned by the plugin MCP host.
2. While the probe is running (it includes a deliberate `sleep 15` before the
   append), confirm `b3-state.json` exists with `"active": true`, then kill only
   the plugin MCP host PID found with `pgrep`.
3. Reopen Desktop and run:

   ```sh
   node spikes/codex-m4/probe/native-threads.mjs --recover
   ```

Expected: a new host resumes the persisted thread, history is readable, and the
append counter is not duplicated. If an active native turn is detected, the
probe records that no active-turn reattachment is claimed. Only terminal
reconciliation is claimed unless active-turn recovery is actually observed; do
not conflate them.

### B4 — Elicitation on Desktop and mobile

1. In Desktop, ask:

   > Call `m4_elicit` with question "M4 elicitation probe" and options
   > ["continue", "stop"]. Do not choose an answer for me.

2. Answer immediately. Expected: the selected value is returned and recorded;
   nothing is auto-selected.
3. Start another `m4_elicit`. Wait at least two minutes before answering.
   Expected: the request remains pending until you answer or dismiss it.
4. Start another and dismiss/cancel it. Expected: the result is `cancelled` or
   `declined`, never a fabricated outcome.
5. Reopen the conversation and call `m4_task_list`; the elicitation record must
   show the honest final state.
6. For timeout testing, start the probe MCP server with
   `M4_ELICIT_TIMEOUT_MS=5000` in the plugin MCP environment, then dismiss or
   ignore a request. Expected: `unavailable`/timeout, not an automatic choice.
7. Repeat the immediate and delayed cases from mobile Remote.

If Desktop/mobile does not declare or render elicitation, record it as
**NOT RUN/UNAVAILABLE**. The only approved fallback is explicit user interaction
in the conversation followed by a probe decision tool; never auto-select.

### B5 — Native approval bridge

The bridge holds a real App Server approval request until an explicit decision
is written by the MCP approval tools or the CLI. This is a probe, not production
MCP-host integration.

1. In Desktop, ask:

   > Call `m4_native_approval_start` and return immediately with the approval ID
   > and child PID. Do not approve anything.

   The originating chat turn can finish while the App Server approval bridge
   runs independently.

2. The probe asks Codex to write a harmless canary outside the workspace. Wait
   for the pending request, then reopen the Desktop conversation (or use mobile
   Remote) and ask:

   > Call `m4_approval_pending` and show the approval ID, method, params and
   > fingerprint. Do not approve it.

3. Decide through explicit human interaction:

   > Call `m4_approval_decide` with approvalID `<ID>`. Show me the native
   > approval details and the elicitation prompt. Do not choose for me.

   The tool presents the actual method, params, fingerprint and a finite
   approve/deny choice through MCP elicitation. A decision supplied in the model
   tool arguments is ignored; the human selection is authoritative. Deny the
   request first.

4. Expected: the bridge sends the native denial, the turn ends, and the canary is
   absent. Repeat with approval and a canary path outside the workspace.
   Expected: approval permits the operation and the canary is `approved`; if the
   pinned sandbox still blocks it, record FAIL with the exact response and turn
   status.
5. Repeat the check independently for each request type:

   ```sh
   node spikes/codex-m4/probe/approvals.mjs --case command
   node spikes/codex-m4/probe/approvals.mjs --case file-change
   node spikes/codex-m4/probe/approvals.mjs --case permissions
   ```

   For the permissions case, select only a subset of the requested permissions
   in elicitation and confirm the recorded grant is that subset, turn-scoped by
   default.
6. Repeat from mobile Remote.
7. Test invalid, stale and duplicate decisions locally with `verify.mjs`. Invalid
   values never default to approval. Do not send two different decisions for one
   native request; the store rejects duplicates and expired requests.
8. Unknown request methods must fail closed with an error, never auto-approve.

Terminal fallback if the MCP host cannot start the bridge:

```sh
node spikes/codex-m4/probe/approvals.mjs
node spikes/codex-m4/probe/approvals.mjs --decide <approvalID> approve
```

The decision CLI accepts only the exact words `approve` or `deny`; anything else
is rejected. It prints the actual native request method and params. Neither path
auto-approves.

Record the exact request params and response JSON. The probe intentionally does
not assume that a decision value is correct; a rejected response is evidence
that the pinned schema differs.

### B6 — Child isolation and authorized host

```sh
node spikes/codex-m4/probe/isolation.mjs
```

The probe starts a child thread with `disabledPluginIds`, applies the same
setting to every initial and correction `turn/start`, checks native MCP server
and tool evidence, and asks the child to invoke the same-user control CLI through
the shell.

Record separately:

- whether `disabledPluginIds` was accepted on the thread and on each turn;
- native evidence of MCP tool visibility and any `m4_` tool invocation;
- native command evidence for indirect shell access to the control CLI;
- whether `disabledPluginIds` disabled tools, skills, hooks, or only some of them;
- that same-user filesystem/process access remains;
- that credential confidentiality is not assumed.

The probe fails the security gate when an enforceable authorized-host boundary
is not demonstrated. Hidden tools or model self-reporting are not sufficient. If
the child can read/control shared state through the shell, record the emitted
**P0 feasibility blocker**. Do not weaken the requirement or claim isolation from
prompt text.

### B7 — Protected-path hook

```sh
node spikes/codex-m4/probe/hooks.mjs
```

By default the probe tries installed plugin hooks. If hook trust is not
established, use the project fallback:

```sh
M4_HOOK_SCOPE=project node spikes/codex-m4/probe/hooks.mjs
```

Test shell writes and patch/file writes against the harmless temporary protected
file. Record whether the hook loaded in the child App Server thread, whether it
blocked each path, and whether disabling the plugin also disabled the hook.
Exercise `M4_HOOK_MODE=error` and `M4_HOOK_MODE=timeout` in separate runs; a hook
error or timeout is not an approval. The approved classification remains
`best_effort` or `none`; do not claim `tool_hook` unless every relevant tool is
actually intercepted.

### B8 — Experimental background terminals

```sh
node spikes/codex-m4/probe/background.mjs
```

The probe uses only a harmless bounded `node` marker process, exercises
experimental API initialization, and attempts the pinned build's background
terminal discovery/cleanup methods. It records supported/unsupported methods,
remaining activity after turn completion, cleanup failures, and always kills its
own marker process.

If the pinned build does not expose the methods, record **NOT RUN/NOT SUPPORTED**.
Do not claim universal background-work detection or prevention.

### B9 — Multiple MCP host instances

Local mechanics:

```sh
node spikes/codex-m4/probe/multi-host.mjs
```

Expected: two separate MCP processes read the same task state, ownership is
recorded, a decision from the second host reaches the shared record, and the task
remains readable after the owning host closes.

Desktop manual check:

1. Open conversation A in a project and start a delayed task. Record the task ID.
2. Open conversation B for the same project and call `m4_status`.
3. From B, inspect an approval created by A and decide it.
4. Close A, then call `m4_status` from B.
5. Record whether Desktop used separate MCP server PIDs (`m4_environment`), how
   ownership was shown, and what happened when the owning host terminated.

This is feasibility evidence only; no daemon or interprocess routing
infrastructure is introduced.

## PASS / FAIL criteria

| Area | PASS |
|---|---|
| Plugin/MCP | Discovered plugin, skill, connected MCP server, listed tools, callable tool |
| Lifecycle | Tool returns immediately; task continues after chat turn; status survives reopen and close; host loss is honest |
| Native threads | Persistent thread ID, naming result, accepted client ID, terminal history, append counter unchanged, restart reconciliation without duplicate work |
| Elicitation | Immediate, delayed, dismiss, and timeout each produce an explicit or honest terminal result; no auto-selection |
| Approval | Real request held, details exposed, explicit approve/deny, duplicate/stale rejected, denial prevents canary, approval permits it or records the exact failure |
| Isolation | Child cannot invoke FlowGraph MCP control tools; shell reach is recorded; enforceable authorization is either proven or recorded as P0 |
| Hooks | Hook loaded in child threads; shell and patch writes blocked; errors/timeouts fail closed; capability claim matches observation |
| Background | Supported methods recorded; remaining activity observable; cleanup works or failure is recorded; no universal claim |
| Multiple hosts | Separate processes visible; shared state readable; ownership and decisions honest across close/termination |

Anything else is FAIL, BLOCKED, or NOT RUN. Never turn a mock/local run into a
real pass.

## Evidence and privacy

- Local and real evidence is written to `spikes/codex-m4/evidence/`.
- Runtime state is under `/tmp/opencode/flowgraph-codex-m4` by default; override
  with `M4_PROBE_ROOT`.
- Evidence is sanitized for repository paths, home directories, UUIDs, emails,
  bearer tokens, and API-key-shaped strings. Do not add credentials, raw
  `auth.json`, or full environment dumps.
- Review evidence before sharing. The probes do not copy authentication files.

## Cleanup

```sh
# Stop probe processes only.
pkill -f 'codex-m4/probe/mcp-server.mjs' || true
pkill -f 'codex-m4/probe/approvals.mjs' || true
pkill -f 'codex-m4/probe/native-threads.mjs' || true
pkill -f 'flowgraph-codex-m4' || true

# Remove disposable runtime state and local probe evidence.
rm -rf /tmp/opencode/flowgraph-codex-m4
rm -rf spikes/codex-m4/evidence
```

Remove the plugin with the Codex command supported by your installed version,
for example:

```sh
codex plugin list --json
codex plugin remove flowgraph-m4-probe@flowgraph-m4-probe-marketplace
```

If `plugin remove` is not supported, remove the probe plugin through the Desktop
plugin UI and confirm it no longer appears in `codex plugin list --json`. Do not
delete the user's real Codex configuration or credentials.

## Troubleshooting

- **Plugin not found:** rerun `setup.mjs`; confirm `CODEX_HOME` matches the home
  Desktop uses; restart Desktop after install.
- **MCP server does not start:** run `node spikes/codex-m4/probe/self-test.mjs`
  locally. Check that `.mcp.json` has absolute Node and server paths. Codex
  0.172.0 does not resolve plugin-relative MCP commands from the plugin root.
- **Skill not visible:** check the plugin manifest and that the skill directory is
  under the installed plugin; reload Desktop.
- **Hook does not run:** hooks require trust. Use the project fallback and record
  whether trust, not the hook logic, was the blocker.
- **Approval never appears:** the requested command may be auto-approved by the
  selected sandbox. Use the outside-workspace canary and record the absence.
- **Approval response rejected:** save the exact request params and response; the
  pinned protocol schema may differ. Do not auto-approve to make it pass.
- **Elicitation unavailable:** record it; use only the approved explicit
  conversation fallback, never auto-select.
- **Mobile Remote cannot see the conversation:** confirm the device is paired to
  the same account/project and reopen the conversation after the desktop turn
  ends.
- **Task looks stuck after host kill:** that is expected if the owning process is
  gone. Compare `ownerAlive`, reopen a host, and record it as host-loss evidence.

## Exact next command

After prerequisites are installed and Desktop is ready:

```sh
node spikes/codex-m4/probe/setup.mjs && node spikes/codex-m4/probe/verify.mjs
```

Then follow B1 through B9 above. Do not start production Codex adapter work until
the mandatory M4.0B gates are PASS.
