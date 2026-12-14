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
runs typecheck plus the full unit suite. `bun run build` explicitly produces
`dist/core.js`, `dist/runtime.js`, `dist/storage.js`, `dist/cli.js`, and the
experimental GUI bundle. CI, release verification, and `prepublishOnly` reuse
the portable and CLI artifacts from the test hook, then run `bun run build:gui`.
After `bun run check && bun run build:gui`, `bun run verify:pack` packs the
project, installs the tarball in a fresh temporary project, imports the
portable entries, runs the CLI, and executes one workflow through a test
adapter. CI runs that verifier with real `npm pack` and
`npm install`; local environments without npm fall back to Bun.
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

`run`, `pause`, `resume`, `cancel`, and `respond` need
`--adapter-module <local-module>` exporting `createHarnessAdapter(context)`.
Adapter modules are trusted local code; the CLI never downloads them. Unit
tests use a temporary self-contained module and a hanging fixture to exercise
foreground execution and graceful interruption.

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

It installs `@opencode/cli@2.3.2`, verifies the binary version, enables both
integration suites, and requires all ten tests to pass with no skips. One test
loads the plugin from the repository's `opencode.jsonc`. The suites use
isolated local fixtures and a mock provider; no model credentials or paid
inference are needed. The focused `test:smoke` and opt-in
`test:integration` commands remain available for local debugging.

**Verification record (2026-11-22, PO scope execution):** `bun run check` → typecheck plus the full unit suite: 27 files passed, 252 passed, 5 skipped (2 files: the OpenCode smoke and model-integration suites). `bun run build:gui` → pass. `bun run build:portable` → `dist/core.js`, `dist/runtime.js`, `dist/storage.js`. `bun run build:cli` → `dist/cli.js`; `node dist/cli.js --help` and `node dist/cli.js --version` → pass; the built CLI carries the `#!/usr/bin/env node` shebang and the architecture tests pin that it has no `@opencode/*` imports. CLI smoke on the built artifact: temp project `list` → exit 0; `run` without `--adapter-module` → exit 3 with a clear message; foreground run with a fixture adapter module → the run ID is printed immediately and the run completes with exit 0, inspectable via `runs`/`graph`; SIGINT during a hanging run → exit 130. `bun pm pack --dry-run` → `dist/cli.js`, `dist/core.js`, `dist/runtime.js`, `dist/storage.js`, and the GUI bundle are packed, and the packaged `package.json` keeps the `./core`, `./runtime`, `./storage` exports, the `flowgraph` bin, and marks the OpenCode/TUI peers optional; `npm` is not installed in this shell, so `bun pm pack --dry-run` (and one real pack to inspect the tarball) was used instead. The manual real-model E2E and TUI/Desktop checks were outstanding at that time; see the 2026-11-29 record below. Durable-report reconciliation after restart is also covered at the core level by `test/execution/runner.test.ts` ("recovers a node that completed before the run checkpoint").

**Portable runtime/CLI verification (2026-11-22):** `bun run check` → typecheck plus `pretest` builds and the full unit suite: 28 files passed, 279 passed, 5 skipped (30 files; the two opt-in integration suites remain skipped). `bun run build:gui` → pass (Node 18.19.1 below Vite's recommendation). The built CLI reports `1.0.1` for `--version`, lists and validates this repository's legacy workflows, runs a stored workflow through a temporary adapter module in a temp project, and lists/inspects the resulting CLI state. Manual built-artifact checks: `.flowgraph` and `.flowgraph/state` symlinks plus a `--state-dir` symlink outside the project exit `2` and write nothing outside; `--state-dir .` is rejected; explicit and neutral workflow roots that are symlinks outside exit `2`; `runs | head -1` exits `0` with no stack; a CLI-owned run's graph prints `Harness: smoke`, not `read-only`. `bun pm pack --dry-run` lists `dist/cli.js`, `dist/core.js`, `dist/runtime.js`, `dist/storage.js`, and the existing OpenCode plugin files. The opt-in OpenCode smoke/model suites were not re-run for this change; no OpenCode runtime or model behavior changed.

Follow-up regression coverage: structural `list`/`validate` now walk referenced workflows (missing child and recursive calls are file errors, not agent resolution); `pause` starts the drain loop for a run restored after a process exit and the CLI refuses a run with any branch blocked on a native permission or human decision, including a fork; a permission that appears only after the drain starts stops the wait with exit `1` and leaves the run `pausing`; a pause drain never consumes `max_recovery_attempts`, so four interrupted pauses stay resumable; blocker hints include the adapter module and distinguish respond, resume, and `--confirm-retry`, and print every applicable hint for a fork; validation diagnostics print on a failed `run`; `.flowgraph` is a protected path and `.flowgraph/state` is git-ignored; runtime auto-recovery has tests for a persisted running run and for shutdown before the recovery timer. Filesystem scans reject a record whose key no longer matches its hashed file name, and read-only commands terminate on SIGINT/SIGTERM even while an adapter module is loading.

**OpenCode 2.3.2 gate:** `@opencode/cli` 2.3.2 now loads plugins lazily, so the request that triggers loading can lose the race and return either `rpc.unavailable` or a `503` with `{"code":"service_starting"}`; a retry within the 20-second deadline succeeds. Both opt-in suites retry both transient responses and ignore OpenCode's parent-session subagent-completion turn. Where native agents must be registered, they wait for workflow validity first: the smoke suite waits for `sample` before asserting it, and the model-suite `startRun` calls wait for their workflow. The smoke lifecycle is human-only, so its runs need no agent wait. With those readiness waits, `OPENCODE_SMOKE=1 ...` → 2 passed and `OPENCODE_MODEL_INTEGRATION=1 ...` → 3 passed on 2.3.2. The waits do not skip or weaken assertions.

**Parent-inference regression (2026-12-08):** OpenCode wakes a native parent after every child completion, so FlowGraph's run scope was inferring on the global default model. No supported OpenCode API disables that wake while keeping the parent link needed for grouping and conservative restart recovery. The OpenCode adapter accepts an optional `coordinatorModel` for the run scope and leaves node agents on their configured models. The model suite adds an explicit-agent workflow whose global default model fails; the run still completes with only the two agent models supplying node results.

**Run-scope permission regression (2026-12-09):** OpenCode V2 child sessions inherit their parent session's permission rules. FlowGraph's run scope denied `edit`, `shell`, and `subagent`, so every workflow node inherited those denies and implementers could not modify files or run shell commands. The adapter now creates the run scope without permission rules, preserving native parent/child grouping while each node keeps its selected agent's configured permissions and the host's policy. The model suite adds an implementer allowed to write and run shell commands and a reviewer denied both: the implementer's tools complete, the reviewer's write fails, and the run scope and node sessions carry no injected permissions. The pinned gate now expects ten passing integration tests.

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
release engine. `.releaserc.json` defines the policy; `scripts/release.ts` is
the small project glue for version-file sync, exact-tarball publication and
explicit promotion.

### Release implementation scope

semantic-release plugins own version allocation, Conventional Commit
classification, release notes, the immutable tag and the GitHub release. The
remaining handwritten release implementation is deliberately limited to the
guarantees those plugins do not provide. At the semantic-release adoption:

| Component | Lines | Responsibility |
| --- | ---: | --- |
| `scripts/release.ts` | 392 | Sync the four Flowgraph version files, verify and publish the exact packed tarball, bounded npm visibility reads, recovery and promotion identity checks. |
| `scripts/release.mjs` | 8 | Entry point for the protected workflows; delegates to `release.ts`. |
| `.releaserc.json` | 26 | Declarative semantic-release plugin configuration and `main` -> `next`. |
| `.github/workflows/release.yml` | 86 | Gates, npm CLI check, candidate publication and exact-version recovery. |
| `.github/workflows/promote.yml` | 123 | Exact-version promotion, registry verification and release metadata. |

This replaces the superseded custom engine (982 lines:
`scripts/release-decision.ts` 552, `release.yml` 290, `promote.yml` 140), a
347-line (35.3%) net reduction with no lost release guarantee. Do not add a
second version allocator, commit classifier, release-note generator or release
script. Prefer a maintained semantic-release plugin, and keep custom code to
exact-artifact identity, bounded registry visibility and explicit promotion.

### Version policy

Releases follow [SemVer 2.0.0](https://semver.org/) and
[Conventional Commits](https://www.conventionalcommits.org/) on the commits
semantic-release analyzes, not only on pull-request titles:

- `fix:` and `perf:` publish a patch.
- `feat:` publishes a minor.
- `!` or a `BREAKING CHANGE:` footer publishes a major.
- `docs:`, `test:`, `ci:`, `build:`, `chore:`, `refactor:` and merge commits do
  not publish by themselves.

Do not bump `package.json`, `plugin.json`,
`.agents/plugins/marketplace.json` or `src/version.ts` by hand. `bun run
lint:commits` and CI's commitlint step reject an invalid commit even when the
pull-request title is valid. Public behavior changes must update the matching
documentation in the same pull request; breaking changes need migration notes.
The legacy OpenCode `/release` command in `opencode.jsonc` predates candidate
releases, and that file is protected from agent edits. Do not use it. A
maintainer should replace its template with the flow described below:

```text
Use Conventional Commits; package-affecting merges to main publish to npm @next
through .github/workflows/release.yml. Do not bump version files, push a tag or
publish locally. Recover a failed candidate by dispatching release.yml with the
exact version. Promote @latest only by dispatching promote.yml with that verified
version; never move latest, tags or versions by hand.
```

### Candidate release (`@next`)

A push to `main` runs `.github/workflows/release.yml`. It publishes only when
the analyzed commits include a release-bearing change, so docs-only and
bookkeeping merges run the gates and then stop without a version or tag:

1. `bun install --frozen-lockfile`.
2. `bun run typecheck` and `bun run test`, so a failed check never reaches
   publication.
3. the pinned OpenCode 2.3.2 integration suite, before the npm CLI upgrade.
4. the newest npm CLI, accepted only inside the trusted-publishing range
   (11.21+ on 11.x or 12.2+ on 12.x).
5. `semantic-release` with a normal release branch
   (`{ "name": "main", "channel": "next" }`). It re-lints the commit range it
   analyzes, selects the version, generates notes and the tag; the exec prepare
   hook syncs the four version files and builds, and `@semantic-release/npm`
   packs once into `.release/`.
6. the exec publish hook verifies that exact tarball with
   `verify:pack --tarball`, publishes it with
   `npm publish <tarball> --tag next --provenance --access public`, and waits for
   bounded fresh registry reads after npm accepts the write.
7. the GitHub release is a prerelease with the tarball and `SHA512SUMS`; `latest`
   is never moved.

`concurrency: npm-publication` serializes candidate publication and promotion.
The workflow checks out `main` after acquiring the lock, so accumulated merges
release from the newest commit instead of a stale queued one. npm records the
source SHA as `gitHead` in the tarball; the immutable `v<version>` tag, the
GitHub release asset and the registry integrity anchor the candidate.

An npm version can be accepted before its metadata is visible. The publish glue
polls the registry for a bounded time and treats acceptance separately from
visibility: it never republishes an accepted version and fails closed on
registry errors. A failed publish leaves the tag and draft release; recovery
does not rebuild.

### Recovering a failed candidate

Dispatch the release workflow with the exact version whose publication failed:

```sh
gh workflow run release.yml --ref main -f version=2.1.0
```

Recovery checks the tag is on `main`, downloads the tested tarball from the
GitHub release, verifies its recorded source and version, and publishes that
exact asset if npm still does not have it. If the version is already published
with the same integrity it is left alone. The tag is never moved and the
tarball is never rebuilt or repacked. Do not create a new tag by hand.

### Explicit stable promotion (`@latest`)

Promotion is a separate maintainer action. A normal release never moves
`latest`.

```sh
gh workflow run promote.yml --ref main -f version=2.1.0
```

The workflow must run from `main`, requires an exact published version, and
refuses a version that is unknown, unverified, older than `next`, or lower than
the current `latest`. It verifies that `v<version>` is on `main`, that the npm
`gitHead` matches the tag, that the release tarball integrity matches the
registry, and that the GitHub release exists. It then moves only `latest` with
`npm dist-tag add @alvarolorentedev/opencode-flowgraph@<version> latest`, verifies
that `next` is unchanged, and marks the matching GitHub release stable. It does
not rebuild, republish or bump the version.

Rerunning promotion after a partial failure is idempotent: an already-moved
`latest` is accepted as `current`, then the remaining metadata step runs. There
is no implicit rollback. To recover from a bad stable release, publish and
promote a new higher version and deprecate the bad one:

```sh
npm deprecate @alvarolorentedev/opencode-flowgraph@2.1.0 "Broken release; use 2.1.1"
```

### Install channels

- `@next` for dogfooding: `npm install @alvarolorentedev/opencode-flowgraph@next`.
- `latest` for stable users; candidates never move it.
- An exact version (`@alvarolorentedev/opencode-flowgraph@2.1.0`) for
  reproducible installs.
- Dist-tags are pointers. A normal SemVer range can resolve a published `@next`
  candidate while `latest` is unchanged. Pin exactly if that matters.

Published versions and tags are never removed, moved or republished.

### Prerequisites and trusted publishing

- Public GitHub repository and a cloud-hosted Ubuntu runner.
- Node 22.14+ (semantic-release 25 supports Node 22.14+ and 24.10+).
- npm 11.21+ on 11.x or 12.2+ on 12.x for OIDC dist-tag operations. Both
  workflows install the newest npm CLI and fail closed outside that range.
- npm account with 2FA enabled.

Both workflows use npm Trusted Publishing (OIDC); the repository has no
long-lived npm token. Configure one trusted-publisher entry per workflow file at
`https://www.npmjs.com/package/@alvarolorentedev/opencode-flowgraph` ->
**Settings** -> **Trusted Publisher** -> GitHub Actions:

- `.github/workflows/release.yml` with **Allow npm publish**
- `.github/workflows/promote.yml` with **Allow npm dist-tag**

or with npm CLI 11.15+:

```sh
npm trust github @alvarolorentedev/opencode-flowgraph \
  --repo alvarolorentedev/opencode-flowgraph \
  --file release.yml \
  --allow-publish
npm trust github @alvarolorentedev/opencode-flowgraph \
  --repo alvarolorentedev/opencode-flowgraph \
  --file promote.yml \
  --allow-dist-tag
```

Verify with `npm trust list @alvarolorentedev/opencode-flowgraph`. A new
trusted-publisher configuration must complete its first successful OIDC action
within **2 days**; recreate it if it expires. Leave **Environment name** blank
unless you add the same environment and its approval rules to both workflow
jobs; a mismatch makes the OIDC exchange fail with `ENEEDAUTH`. If you want a
manual approval gate for promotion, create an `npm` environment with required
reviewers and add `environment: npm` to the `promote` job; document that change
with the trusted publisher.

### Branch protection

semantic-release creates and pushes the immutable `v<version>` tag; it does not
push a release commit, so main does not need a bypass for bookkeeping commits.
Tags must be allowed to be created by the Actions app, and the workflow needs
`contents: write` and `id-token: write`. It never force-pushes, moves a tag or
writes a branch.

### Verify

```sh
npm view @alvarolorentedev/opencode-flowgraph dist-tags
npm audit signatures
```

### Troubleshooting

- **`ENEEDAUTH`**: the trusted-publisher fields do not match the workflow exactly. Check repository, workflow filename, and `id-token: write`.
- **Provenance missing**: the repository must be public and the action must use OIDC.
- **Configuration expired**: recreate the trusted publisher and act within 2 days.
- **`latest moved` / `next ahead`**: the candidate step refuses to continue. Inspect `npm view ... dist-tags`; do not move a tag by hand.
- **Integrity mismatch**: never republish the version. Investigate, then release a new version.
- **Accepted but not visible**: the candidate is pending at npm. Do not rerun a publish; promotion will fail until the version is visible.
- **Failed publish with an existing tag**: dispatch `release.yml` with the exact version; recovery publishes the recorded tarball without rebuilding.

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

