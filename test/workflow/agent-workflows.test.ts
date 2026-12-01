import { describe, expect, it } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { parse as parseYaml } from "yaml"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import type { WorkflowDefinition } from "../../src/workflow/schema.js"
import { validateWorkflow, type AgentDescriptor } from "../../src/workflow/validator.js"
import { PLUGIN_VERSION } from "../../src/version.js"

const ROOT = process.cwd()
const AGENTS_DIR = path.join(ROOT, ".opencode", "agents")
const WORKFLOWS_DIR = path.join(ROOT, ".opencode", "workflows")

const REQUIRED_DOC_REFERENCES: Record<string, string[]> = {
  po: ["README.md", "docs/development.md"],
  designer: ["docs/interfaces.md"],
  implementer: ["README.md", "docs/development.md"],
  reviewer: ["README.md", "docs/development.md"],
}

const EXPECTED_WORKFLOWS: Record<string, {
  entry: string
  maxSteps: number
  routes: Record<string, Record<string, string>>
}> = {
  development: {
    entry: "po",
    maxSteps: 42,
    routes: {
      po: { ready: "designer", blocked: "pause" },
      designer: { approved: "implementer", changes_requested: "po", blocked: "pause" },
      implementer: { ready: "validator", blocked: "pause" },
      validator: { pass: "reviewer", fail: "implementer", needs_definition: "designer", blocked: "pause" },
      reviewer: { approved: "commit", changes_requested: "implementer", blocked: "pause" },
      commit: { committed: "complete", failed: "implementer", blocked: "pause" },
    },
  },
  fix: {
    entry: "implementer",
    maxSteps: 24,
    routes: {
      implementer: { ready: "validator", blocked: "pause" },
      validator: { pass: "commit", fail: "implementer", blocked: "pause" },
      commit: { committed: "complete", failed: "implementer", blocked: "pause" },
    },
  },
}

type Package = { version: string; scripts: Record<string, string> }

function readPackage(): Package {
  return JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as Package
}

function agentFiles(): string[] {
  return readdirSync(AGENTS_DIR)
    .filter((name) => name.endsWith(".md"))
    .sort()
}

function workflowFiles(): string[] {
  return readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith(".yaml"))
    .sort()
}

function frontmatter(source: string, label: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source)
  if (!match) throw new Error(`${label}: missing YAML frontmatter`)
  const value = parseYaml(match[1]!)
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label}: frontmatter must be a YAML object`)
  }
  return value as Record<string, unknown>
}

function inlineCode(source: string): string[] {
  return [...source.matchAll(/`([^`\n]+)`/gu)].map((match) => match[1]!.trim())
}

function isRepoPath(token: string): boolean {
  const value = token.split("#", 1)[0]!.replace(/[.,;:]+$/u, "")
  if (value.length === 0 || /\s/u.test(value) || /[*<>()[\]{}]/u.test(value)) return false
  if (value.startsWith("@") || value.startsWith("http://") || value.startsWith("https://")) return false
  return /^(?:README\.md|AGENTS\.md|LICENSE|package\.json|bun\.lock|docs\/|src\/|test\/|tests\/|\.opencode\/|\.github\/|examples\/)/u.test(value)
}

function pathReferences(source: string): string[] {
  return inlineCode(source)
    .filter(isRepoPath)
    .map((token) => token.split("#", 1)[0]!.replace(/[.,;:]+$/u, ""))
}

function scriptReferences(source: string): string[] {
  return [...source.matchAll(/\b(?:bun|npm|pnpm|yarn)\s+run\s+([a-z0-9:._-]+)/giu)]
    .map((match) => match[1]!)
}

function modelReference(frontmatterValue: Record<string, unknown>): string | undefined {
  return typeof frontmatterValue.model === "string" ? frontmatterValue.model : undefined
}

function auditAgent(id: string, source: string, scripts: readonly string[]): string[] {
  const issues: string[] = []
  const data = frontmatter(source, `.opencode/agents/${id}.md`)
  if (data.mode !== undefined && data.mode !== "primary" && data.mode !== "all") {
    issues.push(`${id}: workflow agent must be mode primary or all`)
  }
  const model = modelReference(data)
  if (model === undefined || !/^[^/\s#]+\/[^#\s]+(?:#[A-Za-z0-9._-]+)?$/u.test(model)) {
    issues.push(`${id}: missing or invalid model reference`)
  }
  for (const required of REQUIRED_DOC_REFERENCES[id] ?? []) {
    if (!source.includes(`\`${required}\``)) issues.push(`${id}: must reference ${required}`)
  }
  for (const reference of pathReferences(source)) {
    if (!existsSync(path.join(ROOT, reference))) issues.push(`${id}: missing path ${reference}`)
  }
  for (const script of scriptReferences(source)) {
    if (!scripts.includes(script)) issues.push(`${id}: undefined package script ${script}`)
  }
  return issues
}

function loadAgents(): Map<string, { source: string; descriptor: AgentDescriptor }> {
  const agents = new Map<string, { source: string; descriptor: AgentDescriptor }>()
  for (const file of agentFiles()) {
    const id = file.replace(/\.md$/u, "")
    const source = readFileSync(path.join(AGENTS_DIR, file), "utf8")
    const data = frontmatter(source, file)
    agents.set(id, {
      source,
      descriptor: {
        id,
        name: typeof data.description === "string" ? data.description : id,
        ...(data.mode === "primary" || data.mode === "subagent" || data.mode === "all" ? { mode: data.mode } : {}),
      },
    })
  }
  return agents
}

function loadWorkflows(): Map<string, WorkflowDefinition> {
  const workflows = new Map<string, WorkflowDefinition>()
  for (const file of workflowFiles()) {
    const id = file.replace(/\.yaml$/u, "")
    const source = readFileSync(path.join(WORKFLOWS_DIR, file), "utf8")
    const parsed = parseWorkflowSource(source, { workflowID: id })
    expect(parsed.errors, `${file}: ${parsed.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`).toEqual([])
    if (parsed.workflow === undefined) throw new Error(`${file}: no workflow parsed`)
    workflows.set(id, parsed.workflow)
  }
  return workflows
}

describe("native agent workflow consistency", () => {
  it("keeps release version references aligned", () => {
    const version = readPackage().version
    expect(PLUGIN_VERSION).toBe(version)
    expect(readFileSync(path.join(ROOT, "README.md"), "utf8")).toContain(
      `@alvarolorentedev/opencode-flowgraph@${version}`,
    )
  })

  it("references only existing repository paths and defined package scripts", () => {
    const scripts = Object.keys(readPackage().scripts)
    const agents = loadAgents()
    expect([...agents.keys()].sort()).toEqual(["commit", "designer", "implementer", "po", "reviewer", "validator"])

    const issues = [...agents].flatMap(([id, agent]) => auditAgent(id, agent.source, scripts))
    expect(issues).toEqual([])
  })

  it("keeps every workflow agent, route, and step limit valid", () => {
    const agents = loadAgents()
    const workflows = loadWorkflows()
    expect([...workflows.keys()].sort()).toEqual(Object.keys(EXPECTED_WORKFLOWS).sort())

    for (const [id, expected] of Object.entries(EXPECTED_WORKFLOWS)) {
      const workflow = workflows.get(id)
      expect(workflow, id).toBeDefined()
      expect(workflow!.entry, `${id}: entry`).toBe(expected.entry)
      expect(workflow!.limits.max_steps, `${id}: max_steps`).toBe(expected.maxSteps)

      const validation = validateWorkflow(workflow!, [...agents.values()].map((agent) => agent.descriptor))
      expect(
        validation.errors,
        `${id}: ${validation.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`,
      ).toEqual([])

      expect(
        Object.fromEntries(
          Object.entries(workflow!.nodes).map(([nodeID, node]) => [
            nodeID,
            "agent" in node ? node.routes ?? { next: node.next } : {},
          ]),
        ),
        `${id}: routes`,
      ).toEqual(expected.routes)
    }
  })

  it("rejects the foreign references introduced in b5f3acb", () => {
    const source = `---
description: broken planner
mode: primary
model: opencode-go/hungerg-free
---

Read \`AGENTS.md\`, \`docs/README.md\`, and \`docs/design/design-system.md\`.
Run \`npm run validate:commit\` and update \`shared/i18n/locales/\`.
`
    const issues = auditAgent("po", source, Object.keys(readPackage().scripts))
    expect(issues.some((issue) => issue.includes("AGENTS.md"))).toBe(false)
    expect(issues.some((issue) => issue.includes("docs/README.md"))).toBe(true)
    expect(issues.some((issue) => issue.includes("docs/design/design-system.md"))).toBe(true)
    expect(issues.some((issue) => issue.includes("validate:commit"))).toBe(true)
  })

  it.skipIf(process.env.OPENCODE_MODEL_CHECK !== "1")("resolves configured models with OpenCode discovery", () => {
    const bin = process.env.OPENCODE_BIN ?? "opencode"
    let output: string
    try {
      output = execFileSync(bin, ["models"], { encoding: "utf8", timeout: 20_000 })
    } catch (error) {
      throw new Error(`OpenCode model discovery failed for ${bin}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const available = new Set(
      output
        .replace(/\u001b\[[0-9;]*m/gu, "")
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => /^[^/\s]+\/\S+$/u.test(line)),
    )
    const missing = [...loadAgents()]
      .map(([id, agent]) => ({ id, model: modelReference(frontmatter(agent.source, id)) }))
      .filter((entry): entry is { id: string; model: string } => entry.model !== undefined)
      .map((entry) => ({ ...entry, base: entry.model.split("#", 1)[0]! }))
      .filter((entry) => !available.has(entry.base))
      .map((entry) => `${entry.id}: ${entry.base}`)
    expect(missing, "configured model(s) are not available in OpenCode").toEqual([])
  })
})
