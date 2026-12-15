# Install FlowGraph Alpha

FlowGraph Alpha runs locally in Codex Desktop and uses the same versioned
workflow runtime as the OpenCode npm plugin. The Git-backed **FlowGraph Alpha**
marketplace selects npm's `next` channel, so a fresh install resolves the current
validated candidate instead of a stale version pinned in an old release tag.
Package-affecting merges publish candidates to `next`; a stable version moves
`latest` only through explicit maintainer promotion. Use an exact npm version
(for example in `opencode.jsonc`) when you need reproducibility.

## Requirements

- macOS with the ChatGPT desktop app and Codex mode.
- Codex CLI `0.172.0` or later, signed in to the same account.
- Node.js `22` or later on `PATH` when the desktop app starts.
- A project folder that Codex trusts.

FlowGraph does not require Bun or a FlowGraph source checkout.

## Register the marketplace once

In Terminal, register the FlowGraph GitHub marketplace from `main` (or from a
release tag created after this selector was introduced):

```sh
codex plugin marketplace add alvarolorentedev/opencode-flowgraph --ref main
```

This adds the Git-backed marketplace catalog to Codex. FlowGraph itself is
installed from the npm `next` candidate selected by that catalog; the npm
package carries its own exact version.

Exact tag-pinned catalogs are intentionally not used for Alpha.
semantic-release tags the analyzed source commit and the release does not
write a version-bump commit to protected `main`, so the tagged tree cannot
carry a newly allocated exact version without a branch write or tag rewrite.
The `next` selector keeps the Git-backed install path working without a stale
pin; use an exact npm version in `opencode.jsonc` (or `npm install
@alvarolorentedev/opencode-flowgraph@<version>`) when byte-for-byte
reproducibility is required. A maintainer can add a separate post-release pin
update workflow if exact tag catalogs become mandatory.

## Install in Codex Desktop

1. Open the ChatGPT desktop app and choose **Codex**.
2. Open **Plugins Directory** and choose the **FlowGraph Alpha** marketplace.
3. Select **FlowGraph** and choose **Install**.
4. Open an existing project folder, trust it when Codex asks, then start a
   Codex conversation for that project.
5. Ask: `Use FlowGraph to show the workflows and agents in this project.`

The setup skill lists any missing requirements or project configuration. If
there is no starter workflow, ask FlowGraph to create one; it keeps existing
files. No manual MCP, skill, agent, or plugin-path setup is needed.

## Run a first workflow

In the project conversation, ask:

> Use the development workflow to create `flowgraph-alpha-check.txt` containing
> `FlowGraph alpha verified`, then have the reviewer verify the exact contents.

If the project has no starter workflow, FlowGraph explains what it will create
and asks first. After setup, repeat the request. A failed prerequisite or
unavailable approval/decision stays blocked and includes the next action.
FlowGraph never approves a permission or chooses a human decision
automatically.

## Follow the live graph

This release adds a read-only **FlowGraph** tab beside the conversation, next to
**Sources**. Open the tab after starting a run to see the workflow graph, the
active agent, node states, blockers, and pending permissions. The panel refreshes
while it is visible and stops updating when the run reaches a terminal state.

The panel is read-only in this release. The shared MCP Apps view shows run,
session, node-session, and review-gate identifiers as plain text; it does not
open native sessions or external links. Use the conversation to pause, resume,
cancel, or answer a human step. It does not approve permissions or choose a
workflow outcome. Calling a FlowGraph tool does not guarantee that Codex focuses
the panel, so open the FlowGraph tab yourself. The panel keeps the run it opened
with; close and reopen the tab to follow a different run. App-only Copilot panel
actions remain disabled for Codex sessions.

If the tab is unavailable in the current Codex build, or you are supervising from
mobile, ask `Show the FlowGraph status`; FlowGraph reports the workflow and
result in plain language. Desktop panel rendering and focus behavior are
version-dependent and still require manual acceptance testing.

Project workflows live directly under `.flowgraph/`; Codex profiles live under
`.codex/agents/`.
They are regular project files and are not deleted when the plugin is removed.

## Supervise from mobile

On the Mac, open **Settings → Connections → Control this Mac or PC** and choose
**Set up** or **Add**. Scan the QR code with the ChatGPT mobile app and choose
the connected Mac. Keep the Mac awake, online, and signed in to the same account
and workspace. In the mobile app's **Remote** tab, open the active Codex task and
ask for FlowGraph status, review the result, or answer a supported prompt.

Mobile supervision depends on Codex Remote availability for the account and
workspace. FlowGraph's mobile path has not yet been device-validated.

## Update or uninstall

- **Move from an older alpha release:** replace the marketplace snapshot pinned
  to the old tag and reinstall FlowGraph:

  ```sh
  codex plugin remove flowgraph@flowgraph-alpha
  codex plugin marketplace remove flowgraph-alpha
  codex plugin marketplace add alvarolorentedev/opencode-flowgraph --ref main
  codex plugin add flowgraph@flowgraph-alpha
  ```

  Reopen a project conversation so Codex starts a fresh MCP connection, then
  ask FlowGraph to list the workflows and agents.

- **Refresh a marketplace already pinned to an older release:**
  `codex plugin marketplace upgrade flowgraph-alpha`.
- **Uninstall:** open **Plugins Directory → Installed**, select FlowGraph, and
  choose **Remove**.

Uninstalling removes the plugin from Codex. It leaves project workflows and
agent profiles in place. New candidates publish to npm's `next` tag, while
`latest` changes only through explicit promotion; this marketplace follows the
`next` selector, and an installed plugin keeps the exact npm package version it
resolved.

## OpenCode alternative

OpenCode keeps the standard npm plugin experience. Pin the release in
`opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@alvarolorentedev/opencode-flowgraph@2.0.1"]
}
```

Restart OpenCode after saving the configuration. To update, change the pinned
version to the desired release (or omit the version to follow `latest`). To
uninstall, remove the package from `plugins` and restart OpenCode.
