<p align="center">
  <img src="https://raw.githubusercontent.com/alvarolorentedev/opencode-flowgraph/main/assets/flowgraph-icon.png" width="88" alt="FlowGraph logo" />
</p>

<h1 align="center">FlowGraph</h1>
<p align="center"><strong>Stop prompting agents. Start orchestrating them.</strong></p>

<p align="center">
  Open-source AI agent workflow orchestration for <strong>OpenCode</strong>, <strong>Codex</strong>, and <strong>GitHub Copilot</strong>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@alvarolorentedev/opencode-flowgraph"><img alt="npm version" src="https://img.shields.io/npm/v/@alvarolorentedev/opencode-flowgraph" /></a>
  <a href="https://www.npmjs.com/package/@alvarolorentedev/opencode-flowgraph"><img alt="Monthly npm downloads" src="https://img.shields.io/npm/dm/@alvarolorentedev/opencode-flowgraph" /></a>
  <a href="https://github.com/alvarolorentedev/opencode-flowgraph/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/alvarolorentedev/opencode-flowgraph" /></a>
  <a href="https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/LICENSE"><img alt="Apache 2.0 license" src="https://img.shields.io/badge/license-Apache--2.0-blue" /></a>
</p>

<p align="center">
  <a href="#opencode"><strong>Install for OpenCode</strong></a> ·
  <a href="#codex"><strong>Install for Codex</strong></a> ·
  <a href="#github-copilot-chat-and-cli"><strong>Install for Copilot</strong></a> ·
  <a href="https://github.com/alvarolorentedev/opencode-flowgraph/tree/main/examples">Explore workflows</a>
</p>

Turn your AI coding agents into a coordinated development team. Define your process once, let agents implement and review each other's work, and step in when a human decision is needed.

<p align="center">
  <img width="400" alt="FlowGraph in OpenCode — workflow visualization" src="https://github.com/user-attachments/assets/c94a1795-a283-432c-ae3a-8f51c38f621e" />
  <img width="300" alt="FlowGraph in OpenCode — workflow interface" src="https://github.com/user-attachments/assets/464fbb78-3d71-4853-a4d7-2c4a439233b6" />
</p>

## Build. Review. Improve. Repeat.

```mermaid
flowchart LR
    A[Implement] --> B[Review]
    B -->|Changes requested| A
    B -->|Approved| C[Human decision]
    C -->|Approved| D[Complete]
    C -->|Rejected| A
```

*Example workflow: review and rework until approved.*

- **Repeatable development:** version-control your multi-agent workflows in YAML.
- **Automated review loops:** route findings back to the developer, or run quality and security reviews in parallel.
- **Visual progress:** see active agents, completed steps and blockers.
- **Human control:** introduce decision gates, pause, resume or cancel.
- **Durable execution:** checkpoint progress and block uncertain work rather than silently repeating it.

Your agents. Your models. Your development process. No hosted workflow backend.

## Get started

### OpenCode

**1. Install FlowGraph**

Add FlowGraph to the existing `plugins` array in your project's `opencode.jsonc`:

```jsonc
{
  "plugins": ["@alvarolorentedev/opencode-flowgraph"]
}
```

Use `@alvarolorentedev/opencode-flowgraph@latest` for stable releases, `@alvarolorentedev/opencode-flowgraph@next` for the newest tested candidate, or an exact version such as `@alvarolorentedev/opencode-flowgraph@2.0.1` for reproducible installs. Dist-tags are pointers: an ordinary SemVer range can resolve a published `@next` candidate while `@latest` is unchanged.

**2. Define your agents**

Create `.opencode/agents/developer.md`:

```md
---
description: Implements the requested feature
mode: primary
---

Implement the requested change and run relevant tests.
```

Create `.opencode/agents/reviewer.md`:

```md
---
description: Reviews changes for correctness and missing tests
mode: primary
permissions:
  - action: edit
    resource: "*"
    effect: deny
---

Review the change. Report findings in severity order.
Return changes_requested if fixes are needed, or approved when ready.
```

Both agents use your configured OpenCode model. Set a `model:` in each profile if you want different models for implementation and review. Agents must be primary (or `all`) and have the tools needed for their role.

FlowGraph does not depend on a coordinator model; your agent nodes are the only required inference. OpenCode wakes the run-scope session when a child finishes, so set the optional plugin option `coordinatorModel: "provider/model"` to choose that model instead of your global default. The run scope adds no permission rules: each node keeps its configured agent's native permissions, and run-scope errors never fail or block the workflow.

**3. Define your workflow**

Create `.flowgraph/development.yaml`:

```yaml
version: 1
name: development
description: Development with iterative quality checks
entry: developer

limits:
  max_steps: 12
  timeout_seconds: 3600

nodes:
  developer:
    agent: developer
    next: reviewer

  reviewer:
    agent: reviewer
    routes:
      approved: signoff
      changes_requested: developer
      blocked: fail

  signoff:
    human: true
    label: Approve the release
    routes:
      approved: complete
      rejected: developer
```

The developer implements, the reviewer sends back findings, and you decide when the work is ready. `complete` succeeds; `fail` records an unsuccessful workflow. Outcome names stay workflow-owned; the destination determines the lifecycle result. Save the file with the same name as the workflow. [More workflow examples](https://github.com/alvarolorentedev/opencode-flowgraph/tree/main/examples).

**4. Run it**

Restart OpenCode in your project and enter:

```text
/flowgraph run development "Add retry handling to the API client"
```

**5. Watch and steer**

| Interface | How to follow the workflow |
|---|---|
| TUI | Open `/flowgraph`. Press `enter` to inspect the active session, `s` to select a session, or `p` to access workflow controls and human decisions. |
| Desktop | Open **Workflow** from the command palette and select your run. In the Workflow panel, inspect the graph and nodes, and use **Respond** at a human step. |

[Full OpenCode setup and workflow guide](docs/reference.md#onboarding) · [Workflow syntax](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/guide.md) · [RPC and advanced controls](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/interfaces.md).

### Codex

Register the marketplace in Terminal:

```bash
codex plugin marketplace add alvarolorentedev/opencode-flowgraph --ref main
```

Open **Codex Desktop → Plugins Directory → FlowGraph Alpha → FlowGraph → Install**. Open a trusted project and ask:

> Use FlowGraph to set up a development workflow with a developer and reviewer.

Then ask:

> Use the development workflow to implement my next feature and have the reviewer validate it.

Open the **FlowGraph** conversation tab on supported Desktop builds to watch progress, or ask `Show the FlowGraph status`. [Full Codex installation and update guide](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/codex-alpha.md).

### GitHub Copilot Chat and CLI

Install FlowGraph as an agent plugin using the Git-backed marketplace and your
existing GitHub Copilot sign-in:

```bash
copilot plugin marketplace add alvarolorentedev/opencode-flowgraph
copilot plugin install flowgraph@flowgraph-alpha
```

In VS Code, add the same marketplace under **Chat: Open Customizations →
Plugins → Configure Marketplaces**, then install **FlowGraph** from **FlowGraph
Alpha**. Ask `Use FlowGraph to show the workflows and agents in this project.`
`flowgraph_setup` creates the starter workflow and `.github/agents/*.agent.md`
profiles without overwriting existing files. See the
[five-minute onboarding guide](docs/copilot.md#five-minute-onboarding),
[supported versions and prerequisites](docs/copilot.md#supported-versions-and-prerequisites),
and [troubleshooting](docs/copilot.md#troubleshooting). Report onboarding
friction or missing platform support in
[GitHub issues](https://github.com/alvarolorentedev/opencode-flowgraph/issues).

The standalone `flowgraph` CLI can also execute workflows with the official
GitHub Copilot SDK and your existing Copilot sign-in:

```bash
flowgraph run development "Add retry handling" --harness copilot --copilot-permission-policy workspace
```

The Copilot skill also falls back to this installed CLI when the FlowGraph MCP
tools are unavailable. It asks before setup, uses the existing starter templates
and `.github/agents/` profiles, and keeps interactive graphs and native
permission approvals in MCP mode. See [using the skill without FlowGraph MCP
tools](docs/copilot.md#use-the-skill-without-flowgraph-mcp-tools).

The default permission policy is `deny`; `workspace` is a narrow opt-in for
workspace file reads/writes outside protected paths. Copilot sessions never
auto-approve tools, persist bounded session/admission/terminal records, and
recover after restart via SDK `resumeSession` without resubmitting prompts;
unknown admission, report-before-idle crashes, lost connections, and uncertain
cancellation block conservatively instead of duplicating work. See
[`docs/adapters.md`](docs/adapters.md#github-copilot-sdk-adapter).

OpenCode is the established integration. Codex is early access; the read-only conversation graph depends on Desktop support. GitHub Copilot plugin support requires third-party MCP servers to be allowed by organization policy; authenticated plugin MCP verification is recorded as blocked rather than passed. Check the [requirements and limitations](docs/reference.md#honest-limits) and [Copilot verification status](docs/copilot.md#verification-status) before use.

## From AI development to client delivery

Discover complementary tools from the Computalis ecosystem. Each works independently.

| Product | What it does |
|---|---|
| [OpenCode Taskfeed](https://github.com/alvarolorentedev/opencode-taskfeed) | Schedule GitHub issues, run FlowGraph workflows in OpenCode and deliver draft PRs. Experimental integration. |
| [Barklarm](https://www.barklarm.com/?utm_source=flowgraph&utm_medium=github&utm_campaign=ecosystem&utm_content=readme) | Monitor builds, infrastructure and development workflows. |
| [OpenCode Mobile](https://getopencode.app/?utm_source=flowgraph&utm_medium=github&utm_campaign=ecosystem&utm_content=readme) | Supervise OpenCode sessions away from your desk. |
| [Desktop Bridge](https://github.com/alvarolorentedev/opencode-desktop-bridge) | Simplify connectivity to your OpenCode servers. |
| [CloudLink](https://opencodecloud.link/?utm_source=flowgraph&utm_medium=github&utm_campaign=ecosystem&utm_content=readme) | Share application previews and collect client feedback. |

**Ready to share what your agents built? [Try CloudLink](https://opencodecloud.link/?utm_source=flowgraph&utm_medium=github&utm_campaign=ecosystem&utm_content=delivery_cta).**

## Releases

FlowGraph follows [SemVer 2.0.0](https://semver.org/) and [Conventional Commits](https://www.conventionalcommits.org/). Every package-affecting merge to `main` is validated and published to npm `@next` automatically; `@latest` moves only when a maintainer promotes an exact tested version.

- `fix:` and `perf:` are patches.
- `feat:` is a minor release.
- `!` or a `BREAKING CHANGE:` footer is a major release.
- `docs:`, `test:`, `ci:`, `build:`, `chore:` and `refactor:` do not publish by themselves.

```sh
npm install @alvarolorentedev/opencode-flowgraph@next
npm install @alvarolorentedev/opencode-flowgraph@latest
npm install @alvarolorentedev/opencode-flowgraph@2.0.1
```

Public behavior changes update the matching docs in the same pull request; breaking changes include migration notes. See [Development, releases and verification](docs/development.md#releasing).

## Resources

[Workflow examples](https://github.com/alvarolorentedev/opencode-flowgraph/tree/main/examples) · [Workflow guide](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/guide.md) · [Direct harness adapters](docs/adapters.md#direct-native-harness-use-without-the-workflow-engine) · [Setup and technical reference](docs/reference.md) · [Releases](https://github.com/alvarolorentedev/opencode-flowgraph/releases) · [Report an issue](https://github.com/alvarolorentedev/opencode-flowgraph/issues)

**If FlowGraph helps you build better with AI agents, [give it a star](https://github.com/alvarolorentedev/opencode-flowgraph) and share your workflows.**

Open source · [Apache-2.0](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/LICENSE)
