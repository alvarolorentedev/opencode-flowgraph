<p align="center">
  <img src="https://raw.githubusercontent.com/alvarolorentedev/opencode-flowgraph/main/assets/flowgraph-icon.png" width="88" alt="FlowGraph logo" />
</p>

<h1 align="center">FlowGraph</h1>
<p align="center"><strong>Stop prompting agents. Start orchestrating them.</strong></p>

<p align="center">
  Open-source AI agent workflow orchestration for <strong>OpenCode</strong> and <strong>Codex</strong>.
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

Add FlowGraph to the `plugins` array in your `opencode.jsonc`:

```json
{
  "plugins": ["@alvarolorentedev/opencode-flowgraph"]
}
```

Restart OpenCode. Add the [development workflow and agent profiles](https://github.com/alvarolorentedev/opencode-flowgraph/tree/main/examples) to your project, then run:

```text
/flowgraph run development "Implement my next feature"
```

Open `/flowgraph` to follow the live graph. [Full OpenCode setup and workflow guide](docs/reference.md#onboarding).

### Codex

Register the marketplace in Terminal:

```bash
codex plugin marketplace add alvarolorentedev/opencode-flowgraph --ref v1.2.0
```

Open **Codex Desktop → Plugins Directory → FlowGraph Alpha → FlowGraph → Install**. Open a trusted project and ask:

> Use FlowGraph to set up a development workflow with a developer and reviewer.

Then ask it to run the workflow for your next feature. [Full Codex installation and update guide](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/codex-alpha.md).

OpenCode is the established integration. Codex is early access; the read-only conversation graph depends on Desktop support. Check the [requirements and limitations](docs/reference.md#honest-limits) before use.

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

## Resources

[Workflow examples](https://github.com/alvarolorentedev/opencode-flowgraph/tree/main/examples) · [Workflow guide](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/docs/guide.md) · [Setup and technical reference](docs/reference.md) · [Releases](https://github.com/alvarolorentedev/opencode-flowgraph/releases) · [Report an issue](https://github.com/alvarolorentedev/opencode-flowgraph/issues)

**If FlowGraph helps you build better with AI agents, [give it a star](https://github.com/alvarolorentedev/opencode-flowgraph) and share your workflows.**

Open source · [Apache-2.0](https://github.com/alvarolorentedev/opencode-flowgraph/blob/main/LICENSE)
