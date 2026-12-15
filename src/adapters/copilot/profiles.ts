import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseYaml } from "yaml"
import type { CustomAgentConfig, MCPServerConfig } from "@github/copilot-sdk"
import type { AgentDescriptor } from "../../workflow/validator.js"
import { isInside } from "../../workflow/root.js"

export type CopilotProfile = {
  descriptor: AgentDescriptor
  config: CustomAgentConfig
  selectName: string
  sourcePath?: string
}

type DiscoveredAgent = {
  id?: string
  name?: string
  displayName?: string
  description?: string
  path?: string
  source?: string
  userInvocable?: boolean
  disableModelInvocation?: boolean
  tools?: string[]
  model?: string
  models?: string[]
  modelPolicy?: string
  reasoningEffort?: string
  mcpServers?: Record<string, unknown>
  skills?: string[]
  prompt?: string
  hooks?: Record<string, Record<string, unknown>[]>
}

type FileProfile = {
  id: string
  displayName?: string
  description?: string
  prompt: string
  tools?: string[] | null
  model?: string
  modelPolicy?: "preferred" | "required"
  reasoningEffort?: string
  skills?: string[]
  mcpServers?: Record<string, MCPServerConfig>
  hooks?: Record<string, Record<string, unknown>[]>
  userInvocable: boolean
  sourcePath: string
}

const REPORT_TOOL = "flowgraph_report"

function isFlowgraphMcpServer(name: string): boolean {
  return /^flowgraph(?:[-_](?:mcp|tools))?$/iu.test(name.trim())
}

function withReportTool(tools: string[] | null | undefined): string[] | null | undefined {
  if (tools === undefined || tools === null) return tools
  const filtered = tools.filter((tool) => tool === REPORT_TOOL || !/^flowgraph_/iu.test(tool.trim()))
  return filtered.includes(REPORT_TOOL) ? filtered : [...filtered, REPORT_TOOL]
}

function isFlowgraphMcpEntry(name: string, config: unknown): boolean {
  if (isFlowgraphMcpServer(name)) return true
  if (!isRecord(config)) return false
  const values = [config.command, ...(Array.isArray(config.args) ? config.args : [])]
  return values.some((value) =>
    typeof value === "string" && /(?:^|[\\/])flowgraph-mcp(?:\.(?:mjs|js|cjs))?(?:$|[\s"'\\/])/iu.test(value))
}

/** Worker profiles may never receive FlowGraph's own orchestration MCP server/tools. */
export function stripFlowgraphMcpServers<T>(mcpServers: Record<string, T> | undefined): Record<string, T> | undefined {
  if (mcpServers === undefined) return undefined
  const kept = Object.fromEntries(
    Object.entries(mcpServers).filter(([name, config]) => !isFlowgraphMcpEntry(name, config)),
  )
  return Object.keys(kept).length > 0 ? kept : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function parseTools(value: unknown, source: string): string[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value === "string") {
    return value.split(",").map((item) => item.trim()).filter(Boolean)
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Copilot agent profile ${source} has an unsupported tools declaration`)
  }
  return value.map((item) => (item as string).trim()).filter(Boolean)
}

function parseStringArray(value: unknown, field: string, source: string): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Copilot agent profile ${source} has an unsupported ${field} declaration`)
  }
  return value.map((item) => (item as string).trim()).filter(Boolean)
}

function parseModelPolicy(value: unknown, source: string): "preferred" | "required" | undefined {
  if (value === undefined) return undefined
  if (value !== "preferred" && value !== "required") {
    throw new Error(`Copilot agent profile ${source} has an unsupported model policy: ${String(value)}`)
  }
  return value
}

function parseFileProfile(source: string, fullPath: string, stem: string): FileProfile {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(source)
  if (!match) throw new Error(`Copilot agent profile ${stem}.agent.md must start with YAML frontmatter`)
  let parsed: unknown
  try {
    parsed = parseYaml(match[1] ?? "")
  } catch (error) {
    throw new Error(`Copilot agent profile ${stem}.agent.md has invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isRecord(parsed)) throw new Error(`Copilot agent profile ${stem}.agent.md frontmatter must be a mapping`)

  const rawName = parsed.name ?? stem
  if (typeof rawName !== "string" || rawName.trim().length === 0 || rawName.length > 128) {
    throw new Error(`Copilot agent profile ${stem}.agent.md has an invalid name`)
  }
  const name = rawName.trim()
  const prompt = source.slice(match[0].length)
  if (prompt.trim().length === 0) throw new Error(`Copilot agent profile ${name} needs a prompt body`)

  const modelRaw = parsed.model
  let model = typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : undefined
  if (modelRaw !== undefined && typeof modelRaw !== "string") {
    throw new Error(`Copilot agent profile ${name} has an unsupported model declaration`)
  }
  const models = parseStringArray(parsed.models, "models", name)
  const modelPolicy = parseModelPolicy(parsed.modelPolicy ?? parsed["model-policy"], name)
  if (models !== undefined && models.length > 0) {
    if (modelPolicy === "required" && models.length > 1) {
      throw new Error(`Copilot agent profile ${name} requires multiple models, which the configured customAgents API cannot preserve`)
    }
    model = model ?? models[0]
  }
  if (modelPolicy === "required" && model === undefined) {
    throw new Error(`Copilot agent profile ${name} requires a model policy but declares no model`)
  }

  const mcpRaw = parsed.mcpServers ?? parsed["mcp-servers"]
  if (mcpRaw !== undefined && !isRecord(mcpRaw)) {
    throw new Error(`Copilot agent profile ${name} has an unsupported mcpServers declaration`)
  }
  const hooksRaw = parsed.hooks
  if (hooksRaw !== undefined && !isRecord(hooksRaw)) {
    throw new Error(`Copilot agent profile ${name} has an unsupported hooks declaration`)
  }
  const reasoningEffortRaw = parsed.reasoningEffort ?? parsed["reasoning-effort"]
  if (reasoningEffortRaw !== undefined && typeof reasoningEffortRaw !== "string") {
    throw new Error(`Copilot agent profile ${name} has an unsupported reasoningEffort declaration`)
  }
  const displayNameRaw = parsed.displayName ?? parsed["display-name"]
  if (displayNameRaw !== undefined && typeof displayNameRaw !== "string") {
    throw new Error(`Copilot agent profile ${name} has an unsupported displayName declaration`)
  }
  const descriptionRaw = parsed.description
  if (descriptionRaw !== undefined && typeof descriptionRaw !== "string") {
    throw new Error(`Copilot agent profile ${name} has an unsupported description declaration`)
  }
  const userInvocable = parsed.userInvocable !== false && parsed["user-invocable"] !== false

  return {
    id: name,
    ...(typeof displayNameRaw === "string" ? { displayName: displayNameRaw } : {}),
    ...(typeof descriptionRaw === "string" ? { description: descriptionRaw } : {}),
    prompt,
    tools: parseTools(parsed.tools, name),
    ...(model === undefined ? {} : { model }),
    ...(modelPolicy === undefined ? {} : { modelPolicy }),
    ...(typeof reasoningEffortRaw === "string" ? { reasoningEffort: reasoningEffortRaw } : {}),
    ...(parsed.skills === undefined ? {} : { skills: parseStringArray(parsed.skills, "skills", name) }),
    ...(mcpRaw === undefined ? {} : { mcpServers: mcpRaw as Record<string, MCPServerConfig> }),
    ...(hooksRaw === undefined ? {} : { hooks: hooksRaw as Record<string, Record<string, unknown>[]> }),
    userInvocable,
    sourcePath: fullPath,
  }
}

async function readProfileFile(file: string, stem: string): Promise<FileProfile> {
  const info = await fs.lstat(file)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`Copilot agent profile must be a regular file: ${file}`)
  }
  return parseFileProfile(await fs.readFile(file, "utf8"), file, stem)
}

export function profileFromFile(profile: FileProfile): CopilotProfile {
  const descriptor: AgentDescriptor = {
    id: profile.id,
    name: profile.displayName ?? profile.id,
    selectable: profile.userInvocable,
    ...(profile.userInvocable ? {} : {
      reason: {
        code: "not_user_invocable",
        message: `Copilot agent "${profile.id}" is not user-invocable and cannot be selected by workflows`,
      },
    }),
    mode: "all",
    hidden: false,
    ...(profile.description === undefined ? {} : { description: profile.description }),
  }
  const config: CustomAgentConfig = {
    name: profile.id,
    displayName: profile.displayName ?? profile.id,
    ...(profile.description === undefined ? {} : { description: profile.description }),
    prompt: profile.prompt,
    tools: withReportTool(profile.tools),
    infer: false,
    ...(profile.model === undefined ? {} : { model: profile.model }),
    ...(profile.modelPolicy === undefined ? {} : { modelPolicy: profile.modelPolicy }),
    ...(profile.reasoningEffort === undefined ? {} : { reasoningEffort: profile.reasoningEffort as CustomAgentConfig["reasoningEffort"] }),
    ...(profile.skills === undefined ? {} : { skills: profile.skills }),
    ...(stripFlowgraphMcpServers(profile.mcpServers) === undefined ? {} : { mcpServers: stripFlowgraphMcpServers(profile.mcpServers) }),
    ...(profile.hooks === undefined ? {} : { hooks: profile.hooks }),
  }
  return { descriptor, config, selectName: profile.id, sourcePath: profile.sourcePath }
}

function assertUnique(profiles: CopilotProfile[], source: string): void {
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const profile of profiles) {
    if (ids.has(profile.descriptor.id)) {
      throw new Error(`ambiguous Copilot agent identity: duplicate id "${profile.descriptor.id}" in ${source}`)
    }
    ids.add(profile.descriptor.id)
    const selectName = profile.selectName
    if (names.has(selectName)) {
      throw new Error(`ambiguous Copilot agent identity: duplicate name "${selectName}" in ${source}`)
    }
    names.add(selectName)
  }
}

export async function discoverProjectProfiles(project: string): Promise<CopilotProfile[]> {
  const projectReal = await fs.realpath(project)
  for (const relative of [".github", ".github/agents"]) {
    const directory = path.join(project, relative)
    let info
    try {
      info = await fs.lstat(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`FlowGraph will not load Copilot profiles through a non-directory or symlink project path: ${relative}`)
    }
    const resolved = await fs.realpath(directory)
    if (!isInside(projectReal, resolved)) {
      throw new Error(`FlowGraph will not load Copilot profiles outside the open project: ${relative}`)
    }
  }
  const directory = path.join(projectReal, ".github", "agents")
  const entries = await fs.readdir(directory, { withFileTypes: true })
  const profiles: CopilotProfile[] = []
  for (const entry of entries) {
    if (!entry.name.endsWith(".agent.md")) continue
    const file = path.join(directory, entry.name)
    const stem = entry.name.slice(0, -".agent.md".length)
    profiles.push(profileFromFile(await readProfileFile(file, stem)))
  }
  assertUnique(profiles, ".github/agents")
  return profiles
}

export async function profilesFromDiscoveredAgents(
  discovered: DiscoveredAgent[],
  project: string,
): Promise<CopilotProfile[]> {
  const projectReal = await fs.realpath(project)
  const profiles: Array<{ id: string; selectName: string; profile: CopilotProfile }> = []
  for (const agent of discovered) {
    const id = typeof agent.id === "string" && agent.id ? agent.id : agent.name
    const selectName = typeof agent.name === "string" && agent.name ? agent.name : agent.id
    if (!id || !selectName) throw new Error("Copilot runtime discovery returned an agent without an identity")
    let fileProfile: FileProfile | undefined
    if (typeof agent.path === "string" && agent.path.length > 0) {
      const resolved = await fs.realpath(agent.path).catch(() => undefined)
      const insideProject = isInside(projectReal, resolved ?? path.resolve(agent.path))
      if (agent.source === "project" && !insideProject) {
        throw new Error(`Copilot agent "${id}" path resolves outside the project: ${agent.path}`)
      }
      if (resolved !== undefined && insideProject && !isInside(projectReal, resolved)) {
        throw new Error(`Copilot agent "${id}" path resolves outside the project: ${agent.path}`)
      }
      if (resolved !== undefined) {
        const stem = path.basename(agent.path, ".agent.md").replace(/\.agent$/u, "")
        fileProfile = await readProfileFile(agent.path, stem)
      }
    }
    const prompt = agent.prompt ?? fileProfile?.prompt
    let model = agent.model ?? fileProfile?.model
    const modelPolicy = parseModelPolicy(agent.modelPolicy, id) ?? fileProfile?.modelPolicy
    if (agent.models !== undefined && agent.models.length > 0) {
      if (modelPolicy === "required" && agent.models.length > 1) {
        throw new Error(`Copilot agent "${id}" requires multiple models, which the configured customAgents API cannot preserve`)
      }
      model = model ?? agent.models[0]
    }
    if (modelPolicy === "required" && model === undefined) {
      throw new Error(`Copilot agent "${id}" requires a model policy but declares no model`)
    }
    const description = agent.description ?? fileProfile?.description
    const displayName = agent.displayName ?? fileProfile?.displayName ?? selectName
    const reasoningEffort = agent.reasoningEffort ?? fileProfile?.reasoningEffort
    const skills = agent.skills ?? fileProfile?.skills
    const mcpServers = agent.mcpServers ?? fileProfile?.mcpServers
    const hooks = agent.hooks ?? fileProfile?.hooks
    const tools = agent.tools !== undefined ? agent.tools : fileProfile?.tools
    const selectable = agent.userInvocable !== false && prompt !== undefined
    const reason = agent.userInvocable === false
      ? { code: "not_user_invocable", message: `Copilot agent "${id}" is not user-invocable and cannot be selected by workflows` }
      : prompt === undefined
        ? { code: "unsupported_agent_source", message: `Copilot agent "${id}" is not backed by a readable profile prompt` }
        : undefined
    const config: CustomAgentConfig = {
      name: selectName,
      displayName,
      ...(description === undefined ? {} : { description }),
      prompt: prompt ?? "",
      tools: withReportTool(tools),
      infer: false,
      ...(model === undefined ? {} : { model }),
      ...(modelPolicy === undefined ? {} : { modelPolicy }),
      ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as CustomAgentConfig["reasoningEffort"] }),
      ...(skills === undefined ? {} : { skills }),
      ...(stripFlowgraphMcpServers(mcpServers as Record<string, MCPServerConfig> | undefined) === undefined
        ? {}
        : { mcpServers: stripFlowgraphMcpServers(mcpServers as Record<string, MCPServerConfig>) }),
      ...(hooks === undefined ? {} : { hooks }),
    }
    const descriptor: AgentDescriptor = {
      id,
      name: displayName,
      selectable,
      ...(reason === undefined ? {} : { reason }),
      mode: "all",
      hidden: false,
      ...(description === undefined ? {} : { description }),
    }
    profiles.push({
      id,
      selectName,
      profile: {
        descriptor,
        config,
        selectName,
        ...(agent.path === undefined ? {} : { sourcePath: agent.path }),
      },
    })
  }
  const ids = new Set<string>()
  const names = new Set<string>()
  for (const item of profiles) {
    if (ids.has(item.id)) throw new Error(`ambiguous Copilot agent identity: duplicate id "${item.id}"`)
    ids.add(item.id)
    if (names.has(item.selectName)) throw new Error(`ambiguous Copilot agent identity: duplicate name "${item.selectName}"`)
    names.add(item.selectName)
  }
  return profiles.map((item) => item.profile)
}
