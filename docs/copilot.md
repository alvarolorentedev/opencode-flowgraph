# Install FlowGraph for GitHub Copilot Chat and Copilot CLI

FlowGraph installs as a standard Agent Plugins 1.0 package for GitHub Copilot in
VS Code and the GitHub Copilot CLI. The same plugin contributes the portable
skills, `mcp.json`, and `com.github.copilot/hooks/hooks.json` hook. It uses the
existing Copilot sign-in and the same workflow engine, runtime, `ReportIntake`,
storage, lifecycle, and contract tests as OpenCode and Codex.

There is no bespoke FlowGraph backend and no dedicated VS Code extension.

## Five-minute onboarding

1. Confirm Node.js `>= 22.12.0` is on `PATH` and your existing Copilot sign-in
   works (`copilot` or `gh auth status`). FlowGraph does not create another
   account or token.
2. Register and install the plugin:

   ```sh
   copilot plugin marketplace add alvarolorentedev/opencode-flowgraph
   copilot plugin install flowgraph@flowgraph-alpha
   ```

3. Open a trusted project in Copilot CLI or VS Code and start a fresh session.
   Ask: `Use FlowGraph to set up a development workflow.` This creates only
   missing starter files under `.flowgraph/` and `.github/agents/`.
4. Ask: `Use the development workflow to implement <your task> and have the
   reviewer validate it.` Answer the human sign-off gate from the chat tools or
   the inline graph controls when the client supports them.
5. Add `.flowgraph/state/` to `.gitignore`. Report setup friction or missing
   platform support in [GitHub issues](https://github.com/alvarolorentedev/opencode-flowgraph/issues).

If installation or the MCP server is blocked, check the
[prerequisites](#supported-versions-and-prerequisites) and
[troubleshooting](#troubleshooting) below before opening an issue.

## Supported versions and prerequisites

| Component | Supported version | Verification status |
|---|---|---|
| VS Code with GitHub Copilot Chat | 1.150.0 (Copilot Chat 0.78.0) | Manifest, plugin layout, hook behavior, and MCP Apps protocol replies checked locally; authenticated inline graph and plugin MCP smoke are blocked by organization policy (see below). |
| GitHub Copilot CLI | 1.0.63 | Manifest and local plugin layout checked; authenticated plugin MCP smoke is blocked by organization policy. |
| Node.js | `>= 22.12.0` | Package install and CLI checks run in CI on Linux with Node.js 22; local authenticated SDK checks used Node.js 25.4.0 on macOS arm64. |
| Codex Desktop / Codex CLI | Codex CLI `0.172.0+` | Existing Codex plugin path remains supported and tested. |
| Operating systems | Package checked on Linux and macOS arm64 | Authenticated Copilot SDK checks are macOS arm64 only; Windows and authenticated Copilot plugin execution are untested. |

You also need:

- an existing signed-in GitHub Copilot account (GitHub CLI/Copilot sign-in is
  reused; FlowGraph does not store a second credential);
- a project folder opened as a trusted workspace;
- organization policy allowing third-party MCP servers. Copilot CLI reports
  `Third-party MCP servers are disabled by your organization's Copilot policy.
  Only built-in servers are available.` when policy blocks plugin MCP servers;
- Node.js on `PATH` when the Copilot host starts the plugin hook and MCP server.

Add `.flowgraph/state/` to the project's `.gitignore` before running workflows.
The plugin stores runtime state under the canonical project's
`.flowgraph/state`, shared with the standalone `flowgraph` CLI. That state can
contain objectives and native session references and must not be committed.

## Install

### GitHub Copilot CLI

Register the Git-backed marketplace from the repository:

```sh
copilot plugin marketplace add alvarolorentedev/opencode-flowgraph
copilot plugin install flowgraph@flowgraph-alpha
```

Alternatively install directly from the repository:

```sh
copilot plugin install alvarolorentedev/opencode-flowgraph
```

Git installs do not contain the gitignored `dist/` build outputs. The committed
`flowgraph-mcp.mjs` launcher runs the local packaged `dist/flowgraph-mcp.js`
when present (npm/Codex installs) and otherwise launches the published
`@alvarolorentedev/opencode-flowgraph@next` `flowgraph-mcp` bin through `npx`.
No clone, Bun installation, or manual MCP configuration is required.

Start a new Copilot CLI session in the trusted project and ask:

> Use FlowGraph to show the workflows and agents in this project.

### GitHub Copilot in VS Code

1. Enable agent plugins in VS Code (`chat.plugins.enabled`).
2. Open **Chat: Open Customizations** → **Plugins** → **Configure Marketplaces**
   and add `alvarolorentedev/opencode-flowgraph` (or install from source using
   the repository URL).
3. Install **FlowGraph** from the **FlowGraph Alpha** marketplace.
4. Open a trusted project folder, start a fresh Copilot session, and ask:
   `Use FlowGraph to show the workflows and agents in this project.`

Plugins installed with the Copilot CLI are discovered automatically by VS Code.
If the FlowGraph skill or MCP tools do not appear, verify workspace trust,
enterprise third-party MCP policy, and that a fresh session was started after
installation.

### Standalone npm candidate

The published package includes the Copilot SDK dependency, platform runtime,
`flowgraph` CLI, `flowgraph-mcp` server, and all Agent Plugins assets. It installs
without a source checkout or another harness:

```sh
npm install @alvarolorentedev/opencode-flowgraph@next
npx flowgraph --help
```

Use the installed `flowgraph` binary with `--harness copilot` to execute a
workflow through your existing Copilot sign-in. `@latest` remains the promoted
stable channel; `@next` is the candidate channel described in this guide.

## Use the skill without FlowGraph MCP tools

The FlowGraph skill can guide Copilot through the installed `flowgraph` CLI when
the FlowGraph MCP tools are not available in the session. This is an alternative
for environments that permit the Copilot SDK and terminal-launched processes
while third-party MCP servers are disabled. It does not enable MCP, change
organization policy, or supply credentials. If policy blocks both, administrator
authorization is required.

Install the CLI separately with your package manager, for example from the
project with a pinned dependency or globally after confirming that is acceptable
for the machine. A plugin installed from Git does not put the CLI on `PATH`. Use
Node.js 22.12 or later and do not use `npx` to download the CLI implicitly.

With the skill and CLI available, ask Copilot to use FlowGraph in the trusted
project. The skill checks for MCP tools first and uses the existing MCP path when
they are available. Otherwise it checks the CLI, asks before creating starter
files with `flowgraph setup --harness copilot`, validates workflows against the
`.github/agents/` profiles, and runs them through the Copilot SDK. Setup uses
the same starter templates as MCP and preserves existing files.

A CLI run executes in a terminal job and reports JSON progress. Use the terminal
view to follow it. `flowgraph graph <run-id> --json` inspects an active or
finished CLI run without taking control. The JSON includes a static Mermaid
diagram; Copilot Chat may render it as a code block, but it has no interactive
controls. Interactive graphs remain part of the MCP Apps path.

FlowGraph permits only one controller per run. Pause, resume, cancel, and human
responses work after the foreground run exits. To stop an active run, ask
Copilot to interrupt only its terminal job; interruption preserves the
checkpoint but is not a graceful pause. A human decision blocks the run so it can
be answered with `flowgraph respond`. Native permission requests cannot be
answered through the CLI, so an ungranted request stays blocked. Runs listing and
inspection cover CLI state only, not runs started through another integration.

## What the plugin provides

The plugin exposes discovery, setup, validation, run control, status, run
listing, human decisions, and one-shot permission responses:

- `flowgraph_list`, `flowgraph_setup`, `flowgraph_validate`
- `flowgraph_run`, `flowgraph_runs`, `flowgraph_status`, `flowgraph_graph`
- `flowgraph_pause`, `flowgraph_resume`, `flowgraph_cancel`
- `flowgraph_respond` (human workflow decision through confirmed elicitation)
- `flowgraph_permission` (explicit user confirmation; `approve-once` or `reject`
  only; managed, elevated, sandbox-bypass, and persistent approvals are never
  offered)

The server also registers app-only `flowgraph_app_respond` and
`flowgraph_app_permission` tools with `_meta.ui.visibility: ["app"]` for
negotiated inline-panel buttons. They require the opaque panel context token
minted by `flowgraph_graph` and are excluded from every Copilot worker profile,
so model calls fail closed without that token.

`flowgraph_setup` creates only missing starter files without overwriting
existing files: `.flowgraph/development.yaml` and Copilot profiles
`.github/agents/developer.agent.md` and `.github/agents/reviewer.agent.md`.
Codex setup remains `.codex/agents/*.toml`. Existing user files are preserved.

The plugin `com.github.copilot/hooks/hooks.json` `preMcpToolCall` hook passes the
host-attested open workspace in MCP metadata only for the `flowgraph` server.
The server rejects missing, ambiguous, conflicting, or extra workspace roots,
model-supplied workspace tool arguments, symlinked project workspaces, and
state paths that escape the canonical project. Generic MCP `roots` are never
trusted. Cross-project run IDs are not visible in another workspace's state.

Workflow worker profiles run with FlowGraph's narrow workspace permission
policy: workspace file read/write requests may be approved once, protected paths
are denied, and non-workspace requests stay pending rather than being
auto-approved. FlowGraph's own orchestration MCP server and tools are removed
from every worker profile, including unrestricted profiles; `flowgraph_report`
and unrelated profile tools and MCP servers remain.

Only one controller owns a run at a time through the existing host-local run
lock. Another client reading that run gets persisted state and permissions only
(no live adapter attachment or storage writes), and control calls fail with the
ownership error. Graceful shutdown releases the lock. Reconnect reuses the
existing Copilot session recovery path and never re-submits a prompt.

When the client advertises MCP Apps (`io.modelcontextprotocol/ui`), the
`flowgraph_graph` result `_meta` also carries an in-memory opaque app-context
token bound to the exact host-attested workspace context. App-initiated panel
tool calls send it in `_meta`; the hook workspace metadata is not required or
trusted for those calls. The token never appears in tool content or
structured content, dies with the MCP server process, and calls with unknown or
conflicting token/workspace metadata or roots are rejected. Clients without
MCP Apps negotiation receive the existing text result with no token, diagram,
controls, blockers/outcomes, permissions, and identifiers.

Authenticated smoke evidence for this exact plugin MCP path is not available in
this environment because organization policy blocks third-party MCP servers;
that gate is recorded as blocked in
[`docs/verification/copilot-plugin-mcp-smoke-2026-12-15.json`](verification/copilot-plugin-mcp-smoke-2026-12-15.json).
Core adapter smoke and contract tests remain in the earlier Copilot verification
records.

## Follow and control a run inline

When the Copilot Chat client advertises MCP Apps support, `flowgraph_graph`
renders the workflow inline in the conversation: nodes, edges, parallel active
nodes, blockers with declared outcomes, pending permissions, terminal outcome or
failure, ownership/read-only notices, and plain-text run/session/gate
identifiers. It reuses the existing shared graph model and Codex view; there is
no separate Copilot view bundle or VS Code extension. The panel polls only while
visible and non-terminal, stops on `ui/resource-teardown` or page disposal,
ignores stale run/revision responses, bounds retry attempts, and recovers on
re-initialization or a fresh tool result.

The panel offers controls only when all gates allow them: the panel received a
verified app-context token from `flowgraph_graph`, the host negotiated
`hostCapabilities.serverTools`, the server enabled app actions for an
interactive Copilot session, and the run's controls allow the action. Panel
actions are:

- Pause, resume, and cancel through the existing tools with the current
  `expectedRevision`; an ambiguous resume still requires server elicitation.
- Human-decision buttons for declared outcomes, sent through app-only
  `flowgraph_app_respond` with node/gate identity, current revision, and
  ownership/outcome validation.
- One-shot permission buttons through app-only `flowgraph_app_permission`
  (Copilot only; managed, elevated, sandbox-bypass, and persistent approvals are
  never offered; current revision and live pending request are validated).

Clients without `serverTools`, without a token, or with read-only/foreign runs
keep the initial graph and text diagram plus instructions to use the native
chat commands (`flowgraph_pause`, `flowgraph_resume`, `flowgraph_cancel`,
`flowgraph_respond`, `flowgraph_permission`). Native session navigation is not
implemented because no verified public API is available; identifiers are shown
as plain text with no links or custom URIs. Exact client versions, local
protocol/view test evidence, and the blocked authenticated inline gate are
recorded in
[`docs/verification/copilot-vscode-graph-2026-12-15.json`](verification/copilot-vscode-graph-2026-12-15.json).

## Update

- **Copilot CLI:** `copilot plugin update flowgraph@flowgraph-alpha` (or
  `copilot plugin update --all`). FlowGraph Alpha installs from Git source with
  source `./`; updating pulls the latest Git files even if the manifest version
  is unchanged. Reopen a session so the MCP server reconnects.
- **VS Code:** open **Agent Customizations → Plugins** and choose **Check for and
  Apply Updates** (or run **Chat: Update Plugins**). Reopen a Copilot session.
- **npm/CLI standalone users:** update `@alvarolorentedev/opencode-flowgraph`
  with your package manager; FlowGraph candidates publish to npm `@next` and
  stable versions move to `@latest` only by maintainer promotion.
  `npm install @alvarolorentedev/opencode-flowgraph@next` moves an existing
  standalone install to the newest candidate.

## Uninstall

- **Copilot CLI:** `copilot plugin uninstall flowgraph@flowgraph-alpha`.
- **VS Code:** **Agent Customizations → Plugins → FlowGraph → Uninstall**.
- Removing the plugin removes its cached files and stops its MCP server/hook.
  It does **not** delete project workflow definitions in `.flowgraph/`,
  project runtime state in `.flowgraph/state/`, or Copilot agent profiles in
  `.github/agents/`. Review and remove those project files yourself if they are
  no longer wanted.

## Troubleshooting

- **Tools or skills do not appear:** confirm the workspace is trusted, start a
  fresh session after installing or updating, and check that organization policy
  allows third-party MCP servers.
- **`GitHub Copilot is not authenticated`:** sign in with the existing Copilot
  CLI or GitHub CLI. FlowGraph reports this before creating a session or sending
  a prompt and never stores a second credential.
- **The MCP launcher fails from a Git marketplace install:** the launcher runs
  the published `@next` package through `npx` because Git installs omit `dist/`.
  Confirm `node` and `npx` are on `PATH`. An installed npm package uses its local
  `dist/flowgraph-mcp.js` instead.
- **Uninstall removed the plugin but not my workflow:** that is intentional;
  plugin uninstall preserves project definitions, profiles, and state.

## Verification status

The packed npm candidate is verified by `bun run verify:pack`, including
package-only MCP startup, host-workspace checks, the Git-marketplace `@next`
fallback, lazy SDK loading, and the missing sign-in diagnostic. CI verifies
installation and startup on Linux with Node.js 22. After a candidate is
published, maintainers can check fresh install, update, sign-in diagnostics, and
uninstall preservation against the registry:

```sh
bun run verify:published -- --from <previous-version> --to next
```

Authenticated workflow execution through the standalone Copilot SDK is covered
by the opt-in smoke suite. Authenticated execution through the installed
Copilot plugin MCP path remains blocked in the current environment by
organization policy; it is not claimed as verified until that gate is recorded
with a passing result. Do not put credentials in CI. The source-checkout
package checks and remaining unverified gates are recorded in
[`docs/verification/copilot-package-2026-12-18.json`](verification/copilot-package-2026-12-18.json).
