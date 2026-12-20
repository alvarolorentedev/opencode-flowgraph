# Agent guide

Read this file before changing the repository. `docs/architecture.md` defines
module ownership; `docs/adapters.md`, `docs/interfaces.md`, and
`docs/operations.md` define the corresponding contracts.

## Boundaries

- Keep one portable workflow engine and one `HarnessAdapter` contract. The
  engine owns validation, scheduling, persistence, recovery, and transitions;
  OpenCode owns native sessions, tools, models, and permissions.
- Preserve package exports, CLI behavior, RPC names and errors, workflow YAML
  v1, and persisted record layouts unless the task explicitly changes them.
- Preserve recovery, ownership, permissions, cancellation, accounting, and
  filesystem checks. Add the smallest focused regression test for behavior
  changes.
- Keep Codex M4 probes and dated verification evidence intact. Do not report a
  manual or device-only gate as passed when it was not run.

## Local workflow

- Use Node 22 and Bun. If the current checkout is on a network filesystem and
  builds or tests hang, continue from a local-disk worktree or clone while
  preserving the original working tree.
- Start with `bun install --frozen-lockfile`, then run `bun run check` before
  handing off. The native `gui/` sources need no bundle build (`bun run check`
  typechecks them with `bun run typecheck:gui`). Run `bun run verify:pack` for
  package, export, CLI, GUI manifest, or artifact changes.
- Run `bun run test:integration:pinned` for plugin startup, RPC, harness,
  recovery, or model-routing changes. It pins OpenCode 2.3.2 and runs both
  opt-in suites against local fixtures and a mock provider.
- When a gate needs an unavailable OpenCode binary, interactive TUI/Desktop,
  mobile device, or human decision, report the exact gate as blocked or
  unverified. Continue independent work and never claim full verification.
- For CLI runs, confirm the stored or emitted run status is `completed` before
  treating the workflow as successful; a process exit code alone does not
  establish the workflow outcome.
- Keep task changes local. The project workflow commits only after validation
  and review; pushing, tagging, publishing, and releasing are separate actions.
  Do not ask for routine approval or claim an external action occurred.

## Releases

Releases run only through GitHub Actions and follow SemVer 2.0.0 with
Conventional Commits on the commits in `main` history:

- A package-affecting merge to `main` publishes an ordinary immutable SemVer
  candidate to npm `@next` from `.github/workflows/release.yml`.
- `@latest` moves only when a maintainer dispatches
  `.github/workflows/promote.yml` from `main` with an exact verified version.
- Agents never bump version files, push release tags, publish locally or move
  npm dist-tags. Docs-only and bookkeeping commits do not publish.
- Public behavior changes update their documentation in the same change;
  breaking changes include migration notes.

See `docs/development.md#releasing` for the version policy, recovery steps and
the maintainer trusted-publisher setup.

## Useful commands

```sh
bun run check
bun run typecheck:gui
bun run verify:pack
bun run test:integration:pinned
```
