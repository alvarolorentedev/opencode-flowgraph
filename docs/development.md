# Development

## Architecture and ownership

- OpenCode owns agents, sessions, permissions, models, and tools.
- The plugin owns workflow YAML parsing, graph validation, orchestration, run state, recovery, and Mermaid generation.
- New workflow definitions live directly in `.flowgraph`; the resolver also reads the previous `.flowgraph/workflows` and legacy `.opencode/workflows` locations. See [workflow directory resolution](architecture.md#workflow-directory).
- OpenCode runtime state stays in OpenCode plugin storage, keyed by project.
- The standalone CLI keeps its state in `.flowgraph/state`.

See [Architecture](architecture.md#module-layout) for the module map and
ownership boundaries. See [Harness adapters](adapters.md#structured-results)
for structured-result validation, attribution, and transport guidance.

## Local development

```sh
bun install --frozen-lockfile
bun run check
node dist/cli.js --help
```

`bun run test` runs `pretest`, which builds the portable entries and the CLI
first. That keeps the built-artifact architecture assertion and
`test/cli/built.test.ts` meaningful in CI and on a fresh clone. `bun run check`
runs typecheck (including the native GUI authoring types via
`bun run typecheck:gui`) plus the full unit suite. `bun run build` explicitly
produces `dist/core.js`, `dist/runtime.js`, `dist/storage.js`, `dist/harness.js`,
`dist/harness-opencode.js`, `dist/harness-codex.js`, `dist/cli.js`,
`dist/codex-mcp.js`, and `dist/flowgraph-mcp.js`; the GUI is native source in
`gui/` and needs no bundle build. After `bun run check && bun run build`,
`bun run verify:pack` packs the project, installs the tarball in a fresh
temporary project, imports the portable entries, runs the CLI, validates the
packed GUI manifest and files, checks the absence of the legacy `.cjs` GUI
entrypoint, exercises Copilot package MCP startup and the missing sign-in
diagnostic, checks the Git-marketplace `@next` fallback, and executes one
workflow through a test adapter. CI runs that verifier with real `npm pack` and
`npm install`; local environments without npm fall back to Bun.
After a release is published, an opt-in registry check verifies a fresh
candidate install, an update from an older version, the sign-in diagnostic, and
uninstall preservation:

```sh
bun run verify:published -- --from 2.0.1 --to next
```

The authenticated Copilot SDK smoke remains opt-in and credential-dependent;
the installed Copilot plugin MCP path is a separate real-host gate.
`bun pm pack --dry-run` (or `npm pack --dry-run` with npm 11.5.1+) must list the
CLI, portable bundles, and the existing OpenCode plugin files.

M4.0 feasibility probes are disposable tools under `spikes/codex-m4/` and are
explicitly excluded from the package. They add no production runtime or
dependency:

```sh
node spikes/codex-m4/probe/self-test.mjs
node spikes/codex-m4/probe/multi-host.mjs
node spikes/codex-m4/probe/verify.mjs
node spikes/codex-m4/probe/verify.mjs --status
```

`setup.mjs` stages a local Codex plugin and installs it into the selected
`CODEX_HOME` when a Codex binary is available. The real B3–B8 probes require
Codex and are `NOT RUN` without it. See
[`spikes/codex-m4/README.md`](../spikes/codex-m4/README.md) for the guided
macOS Desktop and mobile procedure. `scripts/verify-pack.mjs` asserts that no
`spikes/` content is present in the packed artifact.

The CLI smoke path needs no OpenCode binary:

```sh
node dist/cli.js --project . list
node dist/cli.js --project . validate development
node dist/cli.js --project . runs
```

`run`, `pause`, `resume`, `cancel`, and `respond` need either the built-in
`--harness copilot` (optionally `--copilot-permission-policy deny|workspace`) or
`--adapter-module <local-module>` exporting `createHarnessAdapter(context)`.
Adapter modules are trusted local code; the CLI never downloads them. Unit
tests use a temporary self-contained module and a hanging fixture to exercise
foreground execution and graceful interruption. The Copilot SDK dependency is
pinned to `@github/copilot-sdk@1.0.34` and loaded only by the adapter's lazy
dynamic import; the repository requires Node `>=22.12.0`.

The opt-in authenticated Copilot smoke test uses the existing Copilot
sign-in, copies the checked-in `examples/copilot` fixture into a disposable
project, runs the developer/reviewer workflow with rework, parallel branches,
and human sign-off, verifies the developer's file edit and reviewer outcome,
checks a denied write is not performed, and exercises direct-harness restart
after a terminal turn (no resubmission) and live cancellation confirmation
(terminal cancelled/interrupted, background work still unknown). It is not part
of default CI:

```bash
COPILOT_SMOKE=1 bun x vitest run test/smoke/copilot-smoke.test.ts
```

**Copilot SDK verification (2026-12-15):** `@github/copilot-sdk@1.0.34`
(bundled runtime 1.0.112; local Copilot CLI 1.0.63; Node 25.4.0) with existing
`gh-cli` sign-in as `alvarolorentedev`. `COPILOT_SMOKE=1 bun x vitest run
test/smoke/copilot-smoke.test.ts --disableConsoleIntercept` → 2 passed.
The checked-in `examples/copilot` developer/reviewer fixture completed
(`run_00mxohqyxj_865e67465ff6`): developer reported `done`, reviewer
independently approved, parallel verification/documentation branches joined
`integrate`, and human signoff was approved; the developer edited the requested
file with model `gpt-5.3-codex`. The standalone CLI path
(`--harness copilot validate development` exited 0 with agents checked) also ran
the `denied-write` workflow with the default deny policy: exit `1`,
`workflow_failed` because the write was denied, and `denied-write.txt` did not
exist. This model run approved on the first review; the fixture includes the
`changes_requested` rework route and the mocked SDK contract suite exercises
rework cycles. The record is in
[`verification/copilot-sdk-smoke-2026-12-15.json`](verification/copilot-sdk-smoke-2026-12-15.json).
Smoke is opt-in, lives outside `test/integration` so the pinned OpenCode gate
stays eleven tests, and is not run in default CI.

**Copilot durable recovery smoke (2026-12-15, issue #29):** the same
authenticated command above passed 4 tests (`--disableConsoleIntercept`):
the developer/reviewer fixture completed again (`run_00mxokocjp_48d56532ae54`),
the default-deny denied-write CLI path still failed without creating the file,
a direct harness restarted after a terminal turn with the same `finishedAt` and
one stored submission entry, and a live turn was cancelled only after
`inspect()` confirmed terminal `cancelled`/`interrupted` while background work
remained `unknown`. The record is in
[`verification/copilot-durable-smoke-2026-12-15.json`](verification/copilot-durable-smoke-2026-12-15.json).

The optional real OpenCode plugin-loading/RPC smoke test:

```sh
OPENCODE_SMOKE=1 OPENCODE_BIN=/path/to/opencode bun run test:smoke
```

It starts an isolated `opencode serve`, loads the plugin from this repository, and calls `capabilities`, `listWorkflows`, and the workflow CRUD methods. It also covers a no-model human-only lifecycle: start, human decision, a second approval through to `completed`, pause, resume, and a separate run that is cancelled at its blocker. It does not make model calls.

The opt-in model-routing integration uses a local OpenAI-compatible mock server and makes no paid model calls:

```sh
OPENCODE_MODEL_INTEGRATION=1 OPENCODE_BIN=/path/to/opencode bun run test:integration
```

It checks the model IDs and variant sent in actual inference requests, and restarts `opencode serve` mid-agent-step twice: with a persisted `flowgraph_report`, recovery reconciles the report and completes the run; without a report, recovery blocks or fails conservatively. Neither path re-sends the prompt. The mock provider cannot deterministically produce an unknown prompt admission or an unknown permission state, so those recovery cases are covered only by the `FakeHarness` contract suite. The default unit suite still uses `FakeHarness` and does not require an OpenCode binary.

The native workflow consistency test can also check the configured agent models
against installed OpenCode discovery:

```sh
OPENCODE_MODEL_CHECK=1 OPENCODE_BIN=/path/to/opencode \
  bun x vitest run test/workflow/agent-workflows.test.ts
```

Without that flag the model check is skipped; the path, script, workflow-agent,
route, and step-limit checks always run.

CI and agent validation use a pinned OpenCode gate:

```sh
bun run test:integration:pinned
```

It installs `@opencode/cli@2.6.6`, verifies the binary version, enables both
integration suites, and requires all fourteen tests to pass with no skips. One test
loads the plugin from the repository's `opencode.jsonc`. The suites use
isolated local fixtures and a mock provider; no model credentials or paid
inference are needed. The focused `test:smoke` and opt-in
`test:integration` commands remain available for local debugging.

**Verification record (2026-11-22, PO scope execution):** `bun run check` → typecheck plus the full unit suite: 27 files passed, 252 passed, 5 skipped (2 files: the OpenCode smoke and model-integration suites). `bun run build:gui` → pass. `bun run build:portable` → `dist/core.js`, `dist/runtime.js`, `dist/storage.js`. `bun run build:cli` → `dist/cli.js`; `node dist/cli.js --help` and `node dist/cli.js --version` → pass; the built CLI carries the `#!/usr/bin/env node` shebang and the architecture tests pin that it has no `@opencode/*` imports. CLI smoke on the built artifact: temp project `list` → exit 0; `run` without `--adapter-module` → exit 3 with a clear message; foreground run with a fixture adapter module → the run ID is printed immediately and the run completes with exit 0, inspectable via `runs`/`graph`; SIGINT during a hanging run → exit 130. `bun pm pack --dry-run` → `dist/cli.js`, `dist/core.js`, `dist/runtime.js`, `dist/storage.js`, and the GUI bundle are packed, and the packaged `package.json` keeps the `./core`, `./runtime`, `./storage` exports, the `flowgraph` bin, and marks the OpenCode/TUI peers optional; `npm` is not installed in this shell, so `bun pm pack --dry-run` (and one real pack to inspect the tarball) was used instead. The manual real-model E2E and TUI/Desktop checks were outstanding at that time; see the 2026-11-29 record below. Durable-report reconciliation after restart is also covered at the core level by `test/execution/runner.test.ts` ("recovers a node that completed before the run checkpoint").

**Portable runtime/CLI verification (2026-11-22):** `bun run check` → typecheck plus `pretest` builds and the full unit suite: 28 files passed, 279 passed, 5 skipped (30 files; the two opt-in integration suites remain skipped). `bun run build:gui` → pass (Node 18.19.1 below Vite's recommendation). The built CLI reports `1.0.1` for `--version`, lists and validates this repository's legacy workflows, runs a stored workflow through a temporary adapter module in a temp project, and lists/inspects the resulting CLI state. Manual built-artifact checks: `.flowgraph` and `.flowgraph/state` symlinks plus a `--state-dir` symlink outside the project exit `2` and write nothing outside; `--state-dir .` is rejected; explicit and neutral workflow roots that are symlinks outside exit `2`; `runs | head -1` exits `0` with no stack; a CLI-owned run's graph prints `Harness: smoke`, not `read-only`. `bun pm pack --dry-run` lists `dist/cli.js`, `dist/core.js`, `dist/runtime.js`, `dist/storage.js`, and the existing OpenCode plugin files. The opt-in OpenCode smoke/model suites were not re-run for this change; no OpenCode runtime or model behavior changed.

Follow-up regression coverage: structural `list`/`validate` now walk referenced workflows (missing child and recursive calls are file errors, not agent resolution); `pause` starts the drain loop for a run restored after a process exit and the CLI refuses a run with any branch blocked on a native permission or human decision, including a fork; a permission that appears only after the drain starts stops the wait with exit `1` and leaves the run `pausing`; a pause drain never consumes `max_recovery_attempts`, so four interrupted pauses stay resumable; blocker hints include the adapter module and distinguish respond, resume, and `--confirm-retry`, and print every applicable hint for a fork; validation diagnostics print on a failed `run`; `.flowgraph` is a protected path and `.flowgraph/state` is git-ignored; runtime auto-recovery has tests for a persisted running run and for shutdown before the recovery timer. Filesystem scans reject a record whose key no longer matches its hashed file name, and read-only commands terminate on SIGINT/SIGTERM even while an adapter module is loading.

**OpenCode 2.3.2 gate:** `@opencode/cli` 2.3.2 now loads plugins lazily, so the request that triggers loading can lose the race and return either `rpc.unavailable` or a `503` with `{"code":"service_starting"}`; a retry within the 20-second deadline succeeds. Both opt-in suites retry both transient responses and ignore OpenCode's parent-session subagent-completion turn. Where native agents must be registered, they wait for workflow validity first: the smoke suite waits for `sample` before asserting it, and the model-suite `startRun` calls wait for their workflow. The smoke lifecycle is human-only, so its runs need no agent wait. With those readiness waits, `OPENCODE_SMOKE=1 ...` → 2 passed and `OPENCODE_MODEL_INTEGRATION=1 ...` → 3 passed on 2.3.2. The waits do not skip or weaken assertions.

**Parent-inference regression (2026-12-08):** OpenCode wakes a native parent after every child completion, so FlowGraph's run scope was inferring on the global default model. No supported OpenCode API disables that wake while keeping the parent link needed for grouping and conservative restart recovery. The OpenCode adapter accepts an optional `coordinatorModel` for the run scope and leaves node agents on their configured models. The model suite adds an explicit-agent workflow whose global default model fails; the run still completes with only the two agent models supplying node results.

**Run-scope permission regression (2026-12-09):** OpenCode V2 child sessions inherit their parent session's permission rules. FlowGraph's run scope denied `edit`, `shell`, and `subagent`, so every workflow node inherited those denies and implementers could not modify files or run shell commands. The adapter now creates the run scope without permission rules, preserving native parent/child grouping while each node keeps its selected agent's configured permissions and the host's policy. The model suite adds an implementer allowed to write and run shell commands and a reviewer denied both: the implementer's tools complete, the reviewer's write fails, and the run scope and node sessions carry no injected permissions. The pinned gate then expected ten passing integration tests.

**Session-title regression (2026-12-14):** Session titles are presentation-only and no longer embed run or step IDs. The OpenCode adapter accepts an optional title, but verified released OpenCode 2.3.2 and 2.5.1 do not automatically name API-created sessions when `session.create` receives no title: after a completed child prompt the native session title remained `undefined` and the mock provider saw no title-generation request. The upstream development title generator (which requires an existing user message) is not assumed available. The runner therefore gives grouping sessions a readable title from the workflow name and objective (`Development · Implement dark mode`) and gives child sessions a concise deterministic fallback (`Analyst · Step 1`). Codex continues to ignore the title and keep its existing native thread naming. The model suite adds a real 2.3.2 run asserting parent and child titles, absent run/step IDs, parent linkage, and unchanged metadata; the pinned gate now expects eleven passing integration tests. No session update, rename, or manual-title overwrite was added.

**OpenCode 2.6.6 compatibility (2026-12-20):** Upgraded `@opencode/plugin`, `@opencode/client`, and `@opencode/theme` to `2.6.6` and `@opentui/core`/`@opentui/solid` to `0.8.0`, with optional peer minimums `@opencode/plugin`/`@opencode/client`/`@opencode/theme` `>=2.6.6 <3` and OpenTUI `>=0.8.0`. The Desktop GUI is a native `gui/` Psychoscript plugin (contract `1.22`, `server-rpc` capability) with fenced native Mermaid Markdown and clickable node navigation; `./gui-experimental` points at `gui/plugin.toml` and the legacy Vite/Solid bundle is removed. Reserved native session identities are enabled for OpenCode `2.6.6`, and the model integration mock recognizes the 2.6.6 `<background-result>` parent notification. Validation: `bun run typecheck` passed (including GUI authoring types), `bun run test` passed 661 tests with 17 skipped, `bun run test:integration:pinned` passed 12 tests with zero skipped on OpenCode `2.6.6`, `bun run build` passed, and `bun run verify:pack` passed with npm pack/install. The packed package loaded on an OpenCode `2.6.6` server and answered `capabilities`, `listWorkflows`, and `harnessCapabilities`; Desktop `2.6.6 --plugin-index` discovered `flowgraph 2.0.1 (contract 1.22)` and registered the `Workflow graph` panel and `Workflow` command from both `gui/` and the packed installed package. Interactive Desktop local/remote/Web windows and the TUI were not manually exercised in this environment; permission approval prompts, live reload, reconnection, and remote file transfer remain unverified here.

**Run-scope execution guard (2026-12-27):** The OpenCode plugin now classifies run-scope sessions from durable `workflow-run` metadata plus verified creation/recovery registration, rejects every `execute.before` tool call in a run scope, fails closed on unverifiable classification without caching, retries failed lookups on the next invocation, and uses a bounded (1,024-entry) successful classification cache with in-flight lookup deduplication. Creation verification is unconditional without requiring a reserved session ID. Direct OpenCode mode reports `sessions.runScope: false`, omits `createRunScope`, rejects root-like creation metadata, and recursively verifies native `parentID`/`runSessionID` ancestry with cycle detection and a 32-session bound for create, submit, recover, and resume, failing closed on unverifiable links. Plugin mode keeps native parent/child grouping and adds no session permission rules, so implementer sessions retain their configured native tools. Validation with Node 26.13.0 and Bun 1.4.5: `bun run check` passed typecheck, pretest builds, and 695 tests with 19 skipped (74 files passed, 3 skipped); `bun run test:integration:pinned` passed 14 tests with zero skipped on OpenCode 2.6.6, including deterministic actual completion and cancellation wakeups attempting root writes/shell commands plus plugin restart protection; `bun run build && bun run verify:pack` passed npm pack/install. Taskfeed's direct OpenCode harness consumer test (`tests/unit/native-harness-adapter.test.ts`, 9 tests) passed against the local built package via a temporary node_modules symlink that was restored afterward. Root model wake turns remain possible and are controlled with the existing `coordinatorModel` option; direct mode cannot install execution hooks, so it refuses run-scope creation and any verified or unverifiable run-root link instead. No new dependencies, persistent state, or workflow engine changes were added.

The adapter contract suite is reusable. `test/contract/harness-suite.ts` exports `describeHarnessContract`; a new adapter supplies a fixture factory and runs it without touching the core tests. `test/contract/harness-contract.test.ts` runs it on two `FakeHarness` capability variants, including a parentless-session variant, and includes capability-honesty and unknown-terminal recovery checks.

### Manual verification checklist

The real-model E2E and interactive UI checks are manual. Do not add paid model
calls to CI. Record the OpenCode version, each agent's model, and the date with
the result.

- [x] Define at least two primary agents and a workflow that routes between
  them; start it through RPC.
- [x] Confirm each agent returns a structured outcome and the graph follows the
  declared route.
- [x] Exercise a review/rework loop: `changes_requested` returns work to the
  implementer and a later `approved` advances.
- [x] Interrupt the client and stop `opencode serve` while a node is active.
- [x] Restart `opencode serve`.
- [x] Verify checkpoint recovery preserves completed steps: the restart run
  kept author `2` and critic `1` steps.
- [x] Confirm an ambiguous node blocks or fails conservatively and the prompt is
  not sent again: it blocked as `node_interrupted` with no new step.
- [x] Test a human approval step and workflow cancellation.
- [ ] In the TUI, check workflow discovery, graph inspection, native session
  navigation, pause, resume, respond, and cancel.
- [ ] In Desktop, check the same run controls and graph behavior, plus
  foreign-run read-only rendering and harness capability warnings.

See [`operations.md`](operations.md) and [`interfaces.md`](interfaces.md) for
the run and UI contracts.

**M4 core stabilization (2026-11-30):** terminal-step usage/audit preservation, crash-idempotent aggregation by `stepID`, native audit identity dedupe, per-turn correction accounting, race-safe `confirmRetry`, and detected-background-work blocking are implemented with focused tests. `bun run check` → typecheck plus 304 passed / 6 skipped; `bun run build` → pass; `bun run verify:pack` → pass with Bun fallback. Codex Desktop/mobile M4.0 gates remain outstanding because this environment is Linux without Codex Desktop, mobile Remote, or a Codex binary.

**1.2.0-alpha.3 verification (2026-12-02):** the Codex correction turn now uses the dedicated `flowgraph_correction` profile. The focused test rejects undefined profiles, verifies the correction turn, and completes the developer/reviewer workflow. The read-only MCP Apps panel is covered by graph snapshot/capability/HTML tests and a local browser mock of the MCP Apps bridge (initialization, visual SVG rendering, live status refresh, fixed-run behavior, no console errors). The CLI `graph` command now prints the existing TUI diagram with TTY colors. `bun run check` → typecheck plus 370 passed / 7 skipped (38 files); `bun run build` → pass, including the Codex bundle; `bun run verify:pack` → pass with npm and Node 22, including MCP UI capability negotiation, resource reads, panel-originated project context, and rejection of tool calls without verified project metadata. Codex Desktop tab rendering, focus behavior, and mobile behavior remain manual gates.

**1.0.2 stabilization verification (2026-11-29):** `bun run check` → typecheck
plus 29 files passed, 2 skipped; 283 tests passed, 6 skipped. The skipped files
are the opt-in OpenCode smoke and model-integration suites when their flags are
off. `bun run build` → pass, including the experimental GUI bundle; Node
18.19.1 is below Vite's recommendation, so the build logs that warning. The
packed-install verifier passed with Bun fallback and with real `npm pack` plus
`npm install`; it imported `/core`, `/runtime`, and `/storage`, ran the CLI,
validated structurally without an adapter, returned exit `3` without one, and
completed a run through a supplied adapter. `OPENCODE_SMOKE=1 ...` → 2 passed on
OpenCode 2.3.2. `OPENCODE_MODEL_INTEGRATION=1 ...` → 3 passed, 2 skipped; the
skipped smoke file was disabled for that command. `OPENCODE_MODEL_CHECK=1 ...`
→ 5 passed, confirming every configured agent model with `opencode models`.

**Manual real-model E2E (2026-11-29):** OpenCode 2.3.2, model
`opencode-go/hungerg-free`, isolated project and database copy
([record](verification/1.0.2-manual-e2e.json)). Two actual agents ran
`author → critic → author → critic`: the critic requested rework on the first
pass and approved on the second, then a human approval completed the run. The
run graph recorded two author steps and two critic steps. A separate human-only
run was cancelled at its blocker. A third run completed two review
steps, then `opencode serve` was stopped during the second author step; after
restart it blocked as `node_interrupted` with the same author `2` and critic `1`
counts and did not send a new prompt. This covers conservative recovery, not
provider-specific permission recovery.

The interactive TUI and Desktop GUI checks remain pending: this verification
environment has no interactive TUI or Desktop session. Automated RPC, UI model,
and read-only presentation tests pass, but they do not replace that manual check.

A local plugin entry needs a root `index.ts` (server) and `rpc.ts` (shared contract); this repository provides both.

### Development workflows

The project's `.opencode/agents` and `.opencode/workflows` run FlowGraph on
itself. The project workflows remain in the legacy directory as a compatibility
fixture, so the plugin logs a migration warning. `opencode.jsonc` loads `./`, so
the project runs the plugin source in the current checkout rather than a stale
published package version.

- `development` — PO scope, UX contract, implementer, validator, reviewer, and
  a local commit.
- `fix` — implementer, validator, and a local commit. Use it for small isolated
  changes.

Run `/flowgraph run development "<objective>"` or
`/flowgraph run fix "<objective>"`. `/flowgraph` lists runs, opens node
sessions, and pauses or resumes them. The workflows use native permissions and
never approve a request for you. Implementers can update repository and agent
configuration when the task requires it. The final workflow step commits only
reviewed task files locally; it does not push, tag, publish, or require `gh`
authentication. Follow the run's persisted status and only treat `completed`
as success; a CLI exit code by itself does not prove that the workflow finished.

The OpenCode server process needs `bun`, `node`, and `npm` on `PATH`; the agents
run repository checks directly. `gh` is needed only for a separately invoked
release or remote GitHub operation.

## Migrating from 0.1.x

Version `0.2.1` is a full rename:

- npm package: `opencode-agent-workflows` → `opencode-flowgraph`
- plugin ID: `agent-workflows` → `flowgraph`
- RPC ID: `agent_workflows` → `flowgraph`
- reporting tool: `agent_workflows_report` → `flowgraph_report`

Update the plugin entry in `opencode.json(c)` and any agent prompts that call the reporting tool. Runs stored under the old plugin ID are not visible to `0.2.1`; start new runs.

## Releasing

FlowGraph uses [semantic-release](https://semantic-release.gitbook.io/) as the
release engine. `.releaserc.json` defines the policy. `scripts/release.ts` is the
minimal project glue for packaged version-file sync, exact-tarball publication,
bounded registry visibility reads, recovery and explicit promotion.
semantic-release owns version allocation, Conventional Commit classification,
release notes, the immutable tag and the GitHub release.

### Version policy

Releases follow [SemVer 2.0.0](https://semver.org/) and
[Conventional Commits](https://www.conventionalcommits.org/) on the commits
semantic-release analyzes, not only on pull-request titles:

- `fix:` and `perf:` publish a patch.
- `feat:` publishes a minor.
- `!` or a `BREAKING CHANGE:` footer publishes a major.
- `docs:`, `test:`, `ci:`, `build:`, `chore:`, `refactor:` and merge commits do
  not publish by themselves.

Do not bump `package.json`, `plugin.json`, `src/version.ts` or
`gui/plugin.toml` by hand. The Git-backed Codex catalog at
`.agents/plugins/marketplace.json` deliberately
selects the npm `next` dist-tag instead of a frozen version, so it never needs a
release commit. `bun run lint:commits` runs commitlint over the commits since
the previous release tag, skipping an empty range when the tag points at `HEAD`
for recovery; CI and the release workflow reject an invalid commit even when the
pull-request title is valid. Public behavior changes must update the matching
documentation in the same pull request; breaking changes need migration notes.

### Candidate release (`@next`)

Every push to `main` runs `.github/workflows/release.yml`, including docs-only,
test-only and bookkeeping merges. Those commits are analyzed by
semantic-release and produce no version or tag, but their queued run still
follows an earlier package-affecting merge so a final non-package merge cannot
strand a release. Pull-request branches never publish.

1. `bun install --frozen-lockfile`.
2. `bun run check` (typecheck and the full unit suite) plus the pinned OpenCode
   2.6.6 integration suite. A failed check never reaches publication.
3. `bun run lint:commits` over the actual commit range.
4. npm **11.21.3**, checked against the trusted-publishing range (11.21+ on
   11.x or 12.2+ on 12.x).
5. `semantic-release` with `{ "name": "main", "channel": "next" }`. It allocates
   an ordinary SemVer version, generates notes, creates the immutable
   `v<version>` tag and a draft GitHub release with the packed tarball.
6. The exec prepare hook syncs `package.json`, `plugin.json`,
   `src/version.ts` and `gui/plugin.toml` and builds. `@semantic-release/npm`
   packs once into `.release/` without publishing. The Codex marketplace
   selector stays `next`; it is not rewritten to a version that the tagged tree
   cannot contain.
7. The exec publish hook verifies that exact file with
   `verify:pack --tarball`, records a publication attempt on the draft release,
   and runs `npm publish <tarball> --tag next --provenance --access public`.
   It passes the checked-out source commit as `GITHUB_SHA` so provenance, the
   tarball `gitHead`, the tag and the registry `gitHead` agree even when a
   queued run checked out a newer `main` than its event SHA. It retries bounded
   registry reads, never publishes a second pack, never moves `latest` and
   fails closed on registry errors.
8. The exec success hook verifies the registry `gitHead` and integrity against
   the tag and recorded tarball, requires `next` to point at this version (or a
   newer candidate to have advanced it), then uploads `SHA512SUMS` and marks a
   non-latest GitHub prerelease. An accepted but still invisible version is a
   failed run, not a success; promotion later turns the finalized release stable.

`concurrency: npm-publication` serializes candidate publication and promotion.
The workflow checks out `main` after acquiring the lock, so accumulated merges
release from the newest commit. Every push to `main` queues its own run: if
`main` moves during the gates, semantic-release exits without tagging when its
checkout is behind, and the queued run checks out the newest commit and
analyzes any newer release-bearing commits, so a final merge is not silently
lost. The workflow has no tag trigger and writes no branch; semantic-release
only creates and pushes the immutable version tag.

An npm version can be accepted before its metadata is visible. The release body
records `attempting`, `accepted` or `published`; any recorded attempt, including
a nonzero or interrupted publish, is never republished from a later registry
miss. Acceptance without visibility fails the run and leaves the candidate for
a later exact-version recovery once the registry confirms it.

### Recovering a failed candidate

Dispatch the release workflow from `main` with the exact version:

```sh
gh workflow run release.yml --ref main -f version=2.1.0
```

Recovery requires the `v<version>` tag on `main`, checks the GitHub release
exists, downloads the recorded tarball and verifies its version, source and
`verify:pack` result. It attests the tag's source commit, never the newer
`main` checkout. An already-published identical version only repairs the
release metadata. A recorded attempt that is still invisible is reported and
never republished. Only a version with no recorded publication attempt is
published. Recovery never rebuilds, repacks or moves the tag.

If semantic-release pushed the tag but the workflow stopped before creating the
GitHub release or uploading the tarball, the exact bytes were never recorded.
Recovery fails closed with a fix-forward instruction: merge a new
release-bearing commit so semantic-release allocates the next version. Never
rebuild or republish a version inferred from a missing asset.

### Explicit stable promotion (`@latest`)

Promotion is a separate maintainer action. A normal release never moves
`latest`.

```sh
gh workflow run promote.yml --ref main -f version=2.1.0
```

The workflow must run from `main` and requires an exact stable version. It
refuses a version that is unknown, unverified, older than `next`, lower than the
current `latest`, not the current `next` candidate for a new move, or whose
registry `gitHead` and integrity do not match the tag and the recorded tarball.
It also refuses a new move unless the matching GitHub release is already a
finalized non-draft prerelease, so an unfinalized draft can never become stable.
It then moves only `latest` with
`npm dist-tag add @alvarolorentedev/opencode-flowgraph@<version> latest`, verifies
that `next` was not rewound, and marks the matching GitHub prerelease stable. It
does not rebuild, republish or bump the version.

Rerunning after a partial failure is idempotent: an already-moved `latest` is
accepted and only the release metadata is repaired. That metadata-only repair
still works after a newer candidate has advanced `next`; it never moves `next`
backwards. A promotion preflight failure before the move leaves stable users on
the previous `latest`.

There is no implicit rollback or downgrade. Recover from a bad stable release by
publishing and promoting a new higher version, then deprecating the bad one:

```sh
npm deprecate @alvarolorentedev/opencode-flowgraph@2.1.0 "Broken release; use 2.1.1"
```

### Install channels

- `@next` for dogfooding:
  `npm install @alvarolorentedev/opencode-flowgraph@next`.
- `@latest` for stable users; candidates never move it.
- An exact version (`@alvarolorentedev/opencode-flowgraph@2.1.0`) for
  reproducible installs.
- The Git-backed Codex Alpha marketplace catalog selects `next`, so adding it at
  `main` or a release tag resolves the current validated candidate and never
  carries a stale exact pin. Use the exact npm version when reproducibility
  matters (for example in `opencode.jsonc`).
- Dist-tags are pointers. A normal SemVer range can resolve a published `@next`
  candidate while `latest` is unchanged. Pin exactly if that matters.

Published versions and tags are never removed, moved or republished.

### Prerequisites and trusted publishing

- Public GitHub repository and a cloud-hosted Ubuntu runner.
- Node 22.14+.
- npm 11.21+ on 11.x or 12.2+ on 12.x for OIDC dist-tag operations. Both
  workflows install npm 11.21.3 and fail closed outside the supported range.
- npm account with 2FA enabled.

Both workflows use npm Trusted Publishing (OIDC); the repository has no
long-lived npm token. Configure one trusted-publisher entry per workflow file at
`https://www.npmjs.com/package/@alvarolorentedev/opencode-flowgraph` ->
**Settings** -> **Trusted Publisher** -> GitHub Actions:

- `.github/workflows/release.yml` with **Allow npm publish**
- `.github/workflows/promote.yml` with **Allow npm dist-tag**

Use the workflow filenames `release.yml` and `promote.yml` in the
**Workflow filename** fields. Both jobs run in the `npm` GitHub environment.
Set **Environment name** to `npm` in both trusted-publisher entries, create the
`npm` environment, and add required reviewers if promotion needs a manual
approval gate. An existing trusted publisher configured with a blank environment
must be updated to `npm` or the OIDC exchange fails with `ENEEDAUTH`.

Configure `release.yml` with npm CLI 11.21+:

```sh
npm trust github @alvarolorentedev/opencode-flowgraph \
  --repo alvarolorentedev/opencode-flowgraph \
  --file release.yml \
  --environment npm \
  --allow-publish
```

Configure `promote.yml` in the npm **Trusted Publisher** UI: npm CLI 11.21.3
supports only `--allow-publish` and `--allow-stage-publish` for
`npm trust github`, not **Allow npm dist-tag**. Use workflow filename
`promote.yml`, repository `alvarolorentedev/opencode-flowgraph`, environment
`npm`, and enable **Allow npm dist-tag**.

Verify with `npm trust list @alvarolorentedev/opencode-flowgraph`. A new
trusted-publisher configuration must complete its first successful OIDC action
within **2 days**; recreate it if it expires.

### Branch protection and local release command

semantic-release creates and pushes only the immutable `v<version>` tag; it does
not push a release commit, so `main` needs no bookkeeping bypass. The workflows
need `contents: write` and `id-token: write`. They never force-push, move a tag
or write a branch.

Never bump version files, create a tag, publish locally or move a dist-tag. To
inspect what semantic-release would do, run a read-only dry run:

```sh
GITHUB_TOKEN="$(gh auth token)" bun run release -- --dry-run --no-ci
```

`publishConfig.tag` is `next`, so even an accidental local `npm publish` cannot
move `latest`; it is still forbidden. The OpenCode `/release` command delegates
to the workflows and does not publish locally.

### Release implementation scope

The handwritten release implementation is limited to the guarantees the
standard plugins do not provide:

| Component | Lines | Responsibility |
| --- | ---: | --- |
| `scripts/release.ts` | 357 | Sync the packaged version files (including the GUI manifest), prove and publish the exact tarball, attest the source SHA, bounded visibility reads, attempt marker, recovery and promotion identity checks. |
| `.github/workflows/release.yml` | 92 | Candidate gates, semantic-release run and exact-version recovery. |
| `.github/workflows/promote.yml` | 89 | Exact-version promotion, tag verification and release stabilization. |
| `.releaserc.json` | 25 | Declarative semantic-release policy and `main` -> `next`. |
| `commitlint.config.js` | 6 | Conventional Commit enforcement policy. |
| `scripts/verify-pack.mjs` (release delta) | 27 | `--tarball` verification without rebuilding. |
| **Total** | **596** | |

Each remaining piece covers a guarantee standard plugins do not provide:
`scripts/release.ts` keeps `package.json`, `plugin.json`, `src/version.ts` and
`gui/plugin.toml` consistent, proves and publishes the already-packed tarball
while attesting the actual source SHA, reads bounded registry visibility,
records publication
attempts, recovers, and checks promotion identity; the workflows add gates,
serialized ordering and exact-version dispatch; `.releaserc.json` and
`commitlint.config.js` declare the standard release policy; and
`verify-pack.mjs --tarball` verifies the exact bytes without rebuilding. The
Codex marketplace catalog carries the `next` selector instead of a version, so
`syncVersion` no longer rewrites it. Tests (674 lines: a 664-line release suite
plus a 10-line type declaration), documentation and generated lockfiles are
excluded from this count and reported separately.

This round removed the duplicate version allocator, commit classifier,
release-note generator and the pure decision wrappers, leaving semantic-release,
npm and GitHub as the release engine and only the exact-artifact, visibility,
recovery and promotion glue above. The Git-backed Codex catalog follows the
`next` selector because semantic-release tags the analyzed source commit and
does not write a version-bump commit to protected `main`; an exact pin in a tag
tree would require a branch write or tag rewrite, which the release policy
forbids. This incompatibility is documented for maintainer decision; exact
reproducibility remains available through the npm version.

Measured against the tracked `main` baseline
(a single 128-line latest-only workflow with no candidate allocation, promotion
or exact-artifact guarantees), the combined scope diff is +553/-89 lines (net
**+464**, 592 after): the baseline did not contain these guarantees, so a net
reduction against it is not achievable without dropping them. The smallest
viable implementation and its tradeoff are recorded here for maintainer
decision; it is 24 lines smaller than the pre-correction branch state (616).
Do not add a second commit classifier, release-note generator or release script.

### Read-only candidate check

Before this change, at source `84b363c4cdb94fa56be12111af3041bf541128c9`
(47 commits after `v2.0.1`), a read-only run of the configured
`@semantic-release/commit-analyzer` selected a **minor** release, predicting
`2.1.0` from `2.0.1`. The candidate is unused: `npm view
@alvarolorentedev/opencode-flowgraph@2.1.0 version` returns `E404`. The tracked
merge of #18, `c4b53013e9c89893ed22d18699ff2a70abac2443`, is an ancestor of that
source. Run the same check with:

```sh
git describe --tags --abbrev=0 --match 'v[0-9]*'
npm view @alvarolorentedev/opencode-flowgraph@2.1.0 version
```

A full `bun run release -- --dry-run` also ran, but semantic-release refused to
select a version because the local `main` branch is behind `origin/main`; no tag,
publish or dist-tag move happened.

### Verify

```sh
npm view @alvarolorentedev/opencode-flowgraph dist-tags
npm audit signatures
```

### Troubleshooting

- **`ENEEDAUTH`**: the trusted-publisher fields do not match the workflow. Check repository, workflow filename, environment and `id-token: write`.
- **Provenance missing**: the repository must be public and the action must use OIDC.
- **Configuration expired**: recreate the trusted publisher and act within 2 days.
- **`latest moved` / `next ahead`**: the candidate step refuses to continue. Inspect `npm view ... dist-tags`; do not move a tag by hand.
- **Integrity mismatch**: never republish the version. Investigate, then release a new version.
- **Accepted but not visible**: the candidate run fails; the version is pending at npm. Do not rerun a publish. Dispatch `release.yml` with the exact version once the registry shows it; promotion also refuses it until it is visible.
- **Tag without a release or tarball**: recovery fails closed with a fix-forward instruction. Merge a new release-bearing commit; never rebuild or republish the missing bytes.
- **Unfinalized draft candidate**: promotion refuses it. Finish candidate publication/recovery so the release is a verified non-draft prerelease first.
- **Failed publish with an existing tag**: dispatch `release.yml` with the exact version; recovery publishes the recorded tarball without rebuilding.
- **Newer `next` candidate**: promote the newest candidate; a lower version is refused as stale. Metadata-only promotion reruns still work after `next` advances.

## Agent-first readiness verification (2026-12-01)

On Node 22.23.3 and Bun 1.4.5, `bun install --frozen-lockfile` made no changes;
`bun run check` passed with 354 tests passed and 7 skipped in the two opt-in
integration files; `bun run test:integration:pinned` passed all six tests on
OpenCode 2.3.2 with zero skips; `bun run build:gui` and the real npm
pack/install `bun run verify:pack` both passed. The pinned integration command
is also in CI, release verification, and the agent validator instructions.

Interactive TUI/Desktop and Codex Desktop/mobile M4 gates remain unverified in
this environment. The known OpenCode 2.4.3 model-routing discrepancy remains a
separate compatibility finding; 2.3.2 is the pinned integration version.

## Durable admitted-run recovery verification (2026-12-14)

On Node 25.4.0 and Bun 1.4.5 (the repository still targets Node 22):

- `bun run check` typechecked and ran 428 tests: 415 passed, 11 skipped, and 2
  failed in `test/workflow/agent-workflows.test.ts`. Both failures are the
  pre-existing `commit` agent/route mismatch in the tracked
  `.flowgraph/development.yaml`; the same two failures reproduce at HEAD
  `103956d` in the main worktree. They are unrelated to this change. Excluding
  that file, the suite passed 413 tests with 10 skipped.
- The new forced-termination suite `test/execution/restart-kill.test.ts` passed
  both cases. It SIGKILLs a child runtime over `FileSystemStoragePort`, then
  reopens the same state with a fresh runtime: a checkpoint written before
  acknowledgement, a checkpoint written after acknowledgement, a terminal run,
  request-scoped lookup, duplicate prevention, and no re-prompt are all checked.
- `bun run test:integration:pinned` on OpenCode 2.3.2 reported 9 passed and 1
  failed. The failure is the pre-existing `loads the plugin source configured by
  the project` smoke timeout; it reproduces identically at HEAD `103956d` in the
  main worktree. The model restart cases pass, including the persisted-report
  case that now uses a real SIGKILL, clears the simulated stale ownership lock
  before restart, and verifies `findRun` through the restarted OpenCode RPC
  (found for the admitted request, `not_found` for an unknown one).
- `bun run build` and `bun run verify:pack` passed, including the real npm
  pack/install check.
- The report-scoped lookup is additive: existing `listRuns`/`getRun` clients are
  unchanged. `findRun` returns `not_found` only after a complete readable
  project inventory; storage failures remain RPC errors.

After Flowgraph #12 merged (`d0c3c10`), `origin/main` was merged into this branch
and the gates were rerun on the merged tree:

- `bun run check`: 417 passed, 11 skipped, 0 failed.
- `bun run test:integration:pinned` on OpenCode 2.3.2: ten tests passed, none
  skipped.
- `findRun` now applies the same `project.id`/`project.canonical` scope check as
  `getRun` and `listRuns` on both its idempotency-index and fallback-inventory
  paths. An out-of-scope record raises `invalid_state`, so it is never returned
  as an in-scope run and never counted as evidence that no run was admitted.

## Uncapped objective verification (2026-12-14)

Verified locally with Bun 1.4.5:

- `bun run check` — typecheck plus 41 passed / 2 skipped test files
  (484 passed, 11 skipped; the skipped files are the opt-in OpenCode
  integration suites).
- `bun run build:gui`, `bun run build:codex`, and the real npm
  pack/install `bun run verify:pack` all passed.
- `bun run test:integration:pinned` on OpenCode 2.3.2 passed ten tests with
  zero skips, including the `limits.maxObjectiveBytes: null` capability and a
  17,735-byte Unicode objective roundtrip through RPC.
- Unit coverage includes the exact 18,937- and 17,735-byte objectives,
  objectives above 24 KiB and 128 KiB, multibyte Unicode, complete prompt
  forwarding through OpenCode, Codex App Server, MCP, server command, RPC, and
  CLI adapters, nested workflow calls, restart persistence, delimiter escaping,
  and pre-admission storage-limit rejection with no orphaned run, source,
  harness sidecar, or idempotency entry. The companion Taskfeed repository is
  outside this workspace; `docs/taskfeed-2.0.md` records its required schema and
  objective-cap changes.
