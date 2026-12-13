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

Candidates and stable releases are separate. Every package-affecting merge to
`main` is validated and published to npm under the `next` dist-tag by
`.github/workflows/release.yml`. Stable users stay on `latest` until a
maintainer dispatches `.github/workflows/promote.yml`. Both workflows share the
`npm-publication` concurrency group, so a promotion can never race a candidate
publication.

- `@next` is the default for dogfooding: `npm install @alvarolorentedev/opencode-flowgraph@next`.
- Stable users install the package normally and stay on `latest`; candidate
  releases never move it.
- Use an exact version (`@alvarolorentedev/opencode-flowgraph@2.0.2`) for
  reproducible installs.
- Dist-tags are only pointers. A normal SemVer range can resolve a `next`
  candidate while `latest` is unchanged, because a candidate is a regular
  published version. Pin exactly if that matters.
- Published versions and tags are never removed or rewritten. Do not move,
  delete, or republish an existing tag.

### Prerequisites

- Public GitHub repository
- npm CLI **11.21+** on 11.x, or **12.2+** on 12.x (both workflows assert this)
- Node **22**
- npm account with 2FA enabled

### How a candidate is produced

A push to `main` that touches packaging inputs (`src/**`, `package.json`,
`bun.lock`, `plugin.json`, `skills/**`, `scripts/**`, the release workflow, and
the other paths listed in `release.yml`) runs the full gate set on the exact
versioned commit:

1. `bun install --frozen-lockfile`
2. version allocation and a local `release: v<version>` commit plus annotated
   tag (patch by default; `Release-Bump: minor` or `Release-Bump: major` in the
   merged commit message, or the dispatch `bump` input on a recovery run)
3. typecheck, tests, pinned OpenCode integration
4. build, then one `npm pack` verified with `verify:pack --tarball`
5. atomic push of the commit and tag, without force
6. `npm publish <tarball> --tag next --provenance`, and a GitHub prerelease with
   the tarball and `SHA512SUMS`

The workflow skips docs-only changes, its own release commits, and commits marked
`[skip release]`. It never publishes to `latest`, never moves `next` backwards,
and fails closed if the registry integrity of an existing version does not match
the local tarball. `package.json` sets `publishConfig.tag` to `next`, so even a
manual `npm publish` cannot move `latest` by accident.

You normally do not bump versions locally. To preview a version, run
`npm version <version> --no-git-tag-version` and remember that the workflow owns
`package.json`, `src/version.ts`, `plugin.json`, and
`.agents/plugins/marketplace.json`. Publication happens only in GitHub Actions;
there is no local tag-push release path. The legacy OpenCode `/release` command
predates candidate releases: do not use it, because pushing a tag no longer
triggers publication.

### Recovering a failed candidate run

Dispatch `release.yml` for a specific main commit:

```sh
gh workflow run release.yml --ref main -f sha=<full-main-sha> -f bump=patch
```

A recovery run re-validates that commit. The commit must be on `main` history;
a dispatch for an unmerged branch commit is rejected before version allocation.
If the commit's version is already tagged and published it verifies and reuses
it (the tag identifies the release commit because npm records no `gitHead` for
tarball publishes); if the tag exists but publication failed it retries
publication; otherwise it allocates the requested bump. It refuses to overwrite
a published version, move a tag, or move `next` backwards.

### Promoting a candidate

Promotion is a separate, explicit maintainer action:

```sh
gh workflow run promote.yml --ref main -f version=2.0.2
```

It only runs from `main` and requires the exact SemVer version. It refuses to
promote unless the tag is on `main` history, the tag's package metadata records
that same version, the GitHub prerelease exists, the npm tarball integrity
matches the release asset, and the version is greater than the current `latest`
(equal is accepted only to finish metadata after a partial promotion) and not
older than `next`. npm does not record `gitHead` for tarball publishes, so
candidate identity is anchored on the immutable tag and matching integrity; a
recorded `gitHead` is corroboration only when present. It then moves only the
`latest` dist-tag (`npm dist-tag add ... latest`), leaves `next` untouched,
verifies both tags, and marks the GitHub release stable. Rerunning it after a partial failure
finishes the remaining metadata step without moving tags again.

There is no downgrade path. To roll back, publish a new higher version and
promote it, then deprecate the bad one:

```sh
npm deprecate @alvarolorentedev/opencode-flowgraph@2.0.2 "Broken release; use 2.0.3"
```

### First publish (one-time bootstrap)

Trusted publishing can only be configured after the package exists on npm:

```sh
npm login
npm publish --access public --tag next
```

`npm publish` runs `prepublishOnly` (typecheck, tests, build). The package is
already published, so this section is historical. A fresh package also needs a
`v<version>` tag and a GitHub prerelease before `promote.yml` can move `latest`.
Then configure the trusted publishers below. Do not add an `NPM_TOKEN`; both
workflows intentionally use OIDC only.

### Trusted publishing setup

Both workflows publish with npm Trusted Publishing (OIDC); the repository has no
long-lived npm token. Configure one trusted-publisher entry per workflow file at
`https://www.npmjs.com/package/@alvarolorentedev/opencode-flowgraph` →
**Settings** → **Trusted Publisher** → GitHub Actions:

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
within **2 days**; recreate it if it expires. The first bootstrap publish (see
the earlier section) does not validate it. Leave **Environment name** blank
unless you add the same environment and its approval rules to the workflow job;
a mismatch makes the OIDC exchange fail with `ENEEDAUTH`.

### Branch protection

The candidate workflow pushes the version commit and tag to `main`. Protected
branches must allow the GitHub Actions app to bypass the push rule (or use a
ruleset bypass) for this to work. If that bypass is withheld, the workflow fails
loudly by design; it never force-pushes or works around branch protection.

### Verify

```sh
npm view @alvarolorentedev/opencode-flowgraph dist-tags
npm audit signatures
```

### Troubleshooting

- **`ENEEDAUTH`**: the trusted-publisher fields do not match the workflow exactly. Check repository, workflow filename, and `id-token: write`.
- **Provenance missing**: the repository must be public and the action must use OIDC.
- **Configuration expired**: recreate the trusted publisher and act within 2 days.
- **Push rejected**: `main` moved or branch protection blocked the release commit. The queued run for the newer commit releases it; do not force-push.
- **`latest moved` / `next ahead`**: the candidate step refuses to continue. Inspect `npm view ... dist-tags` and fix the tag by hand only with an explicit promotion decision.
- **Integrity mismatch**: never republish the version. Investigate, bump to a new version, and release again.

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
