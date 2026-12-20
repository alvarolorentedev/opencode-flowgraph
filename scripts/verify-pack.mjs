#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseToml } from "smol-toml"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sourcePackage = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
let PACKAGE = sourcePackage.name
let VERSION = sourcePackage.version

let suppliedTarball
const args = process.argv.slice(2)
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--tarball") {
    suppliedTarball = args[++index]
    if (!suppliedTarball) throw new Error("--tarball requires a path")
  } else {
    throw new Error(`Unknown argument: ${args[index]}`)
  }
}

function log(message) {
  console.log(`verify-pack: ${message}`)
}

function commandExists(command) {
  const result = spawnSync(command, ["--version"], { encoding: "utf8" })
  return !result.error && result.status === 0
}

function commandEnv(options) {
  const env = { ...process.env, ...options.env }
  for (const key of options.unset ?? []) delete env[key]
  return env
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: commandEnv(options),
    timeout: options.timeout ?? 120_000,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    )
  }
  return `${result.stdout ?? ""}`.trim()
}

function runExpectedFailure(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: commandEnv(options),
    timeout: options.timeout ?? 120_000,
  })
  if (result.error) throw result.error
  return result
}

function assertInside(parent, child, label) {
  const realParent = realpathSync(parent)
  const realChild = realpathSync(child)
  const relative = path.relative(realParent, realChild)
  assert.ok(relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative), `${label} resolved outside ${realParent}: ${realChild}`)
}

const staging = mkdtempSync(path.join(os.tmpdir(), "flowgraph-pack-verify-"))
try {
  const packDir = path.join(staging, "pack")
  mkdirSync(packDir, { recursive: true })

  const npm = commandExists("npm") ? "npm" : undefined
  const bun = process.versions.bun ? process.execPath : commandExists("bun") ? "bun" : undefined
  const node = commandExists("node") ? "node" : undefined
  assert.ok(bun, "bun is required to build and pack the project")
  assert.ok(node, "node is required to run the installed package")

  let tarball
  if (suppliedTarball) {
    tarball = path.resolve(suppliedTarball)
    assert.ok(existsSync(tarball), `supplied tarball does not exist: ${tarball}`)
    // Recheck only the bytes being published: a recovery checkout has no dist.
    const packed = JSON.parse(run("tar", ["-xOf", tarball, "package/package.json"]))
    PACKAGE = packed.name
    VERSION = packed.version
    log(`verifying supplied tarball ${tarball}`)
  } else {
    for (const artifact of ["dist/core.js", "dist/runtime.js", "dist/storage.js", "dist/memory.js", "dist/harness.js", "dist/harness-opencode.js", "dist/harness-codex.js", "dist/cli.js", "dist/codex-mcp.js", "dist/flowgraph-mcp.js"]) {
      assert.ok(existsSync(path.join(root, artifact)), `${artifact} is missing; run bun run build first`)
    }
    for (const file of ["gui/plugin.toml", "gui/init.ts", "gui/model.ts", "gui/tsconfig.json"]) {
      assert.ok(existsSync(path.join(root, file)), `GUI source is missing ${file}`)
    }
    assert.equal(existsSync(path.join(root, "dist/gui-experimental.cjs")), false, "the legacy dist/gui-experimental.cjs bundle must not exist")
    if (npm) {
      log("packing with npm")
      run(npm, ["pack", "--pack-destination", packDir, "--ignore-scripts"], { cwd: root })
    } else {
      log("packing with bun (npm unavailable)")
      run(bun, ["pm", "pack", "--destination", packDir, "--ignore-scripts", "--quiet"], { cwd: root })
    }
    const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz"))
    assert.equal(tarballs.length, 1, `expected one tarball, found ${tarballs.join(", ") || "none"}`)
    tarball = path.join(packDir, tarballs[0])
  }

  const project = path.join(staging, "consumer")
  mkdirSync(project, { recursive: true })
  copyFileSync(tarball, path.join(project, "package.tgz"))
  writeFileSync(
    path.join(project, "package.json"),
    `${JSON.stringify({ name: "flowgraph-pack-verification", private: true, type: "module" }, null, 2)}\n`,
  )

  if (npm) {
    log("installing with npm")
    run(npm, ["install", "./package.tgz", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], { cwd: project })
  } else {
    log("installing with bun (npm unavailable)")
    run(bun, ["add", "./package.tgz", "--ignore-scripts"], { cwd: project })
  }

  for (const forbidden of ["@opencode", "@opentui"]) {
    assert.equal(existsSync(path.join(project, "node_modules", forbidden)), false, `${forbidden} must not be installed`)
  }

  const installedDir = path.join(project, "node_modules", ...PACKAGE.split("/"))
  const installedPackage = JSON.parse(readFileSync(path.join(installedDir, "package.json"), "utf8"))
  assert.equal(installedPackage.version, VERSION, "installed package version differs from the source package")
  assert.equal(installedPackage.engines?.bun, undefined, "end users must not need Bun to install the package")
  assert.equal(installedPackage.peerDependencies?.["@opencode/plugin"], ">=2.6.6 <3", "the package must require the OpenCode 2.6.6 plugin SDK")
  assert.equal(installedPackage.peerDependencies?.["@opencode/client"], ">=2.6.6 <3", "the package must require the OpenCode 2.6.6 client")
  assert.equal(installedPackage.peerDependencies?.["@opencode/theme"], ">=2.6.6 <3", "the package must require the OpenCode 2.6.6 theme")
  assert.equal(installedPackage.peerDependencies?.["@opentui/core"], ">=0.8.0", "the package must require OpenTUI 0.8")
  assert.equal(installedPackage.peerDependencies?.["@opentui/solid"], ">=0.8.0", "the package must require OpenTUI Solid 0.8")
  assert.equal(installedPackage.peerDependenciesMeta?.["@opencode/plugin"]?.optional, true, "OpenCode plugin peers must stay optional")

  for (const file of ["index.ts", "rpc.ts", "src/index.ts", "gui/plugin.toml", "gui/init.ts", "gui/model.ts", "gui/tsconfig.json", "dist/core.js", "dist/runtime.js", "dist/storage.js", "dist/memory.js", "dist/harness.js", "dist/harness-opencode.js", "dist/harness-codex.js", "dist/cli.js", "dist/codex-mcp.js", "dist/flowgraph-mcp.js", "flowgraph-mcp.mjs", "com.github.copilot/hooks/hooks.json", "com.github.copilot/hooks/flowgraph-hook.mjs", "plugin.json", "mcp.json", ".github/plugin/marketplace.json", "skills/flowgraph/SKILL.md", "skills/flowgraph/references/cli.md", "skills/flowgraph-setup/SKILL.md", "assets/flowgraph-icon.png", "examples/.flowgraph/development.yaml", "examples/codex/.flowgraph/development.yaml", "examples/codex/agents/developer.toml", "examples/codex/agents/reviewer.toml"]) {
    assert.ok(existsSync(path.join(installedDir, file)), `installed package is missing ${file}`)
  }
  for (const forbidden of ["spikes", "spikes/codex-m3", "spikes/codex-m4", "codex-plugin", "scripts", "scripts/install-codex-plugin.mjs", "src/gui.tsx", "vite.gui.config.ts", "dist/gui-experimental.cjs"]) {
    assert.equal(existsSync(path.join(installedDir, forbidden)), false, `legacy or probe tooling must not be packed: ${forbidden}`)
  }
  assert.equal(installedPackage.exports["./gui-experimental"], "./gui/plugin.toml", "the GUI export must point at gui/plugin.toml")
  assert.equal(JSON.stringify(installedPackage.exports).includes("gui-experimental.cjs"), false, "the package must not export a legacy GUI bundle")
  assert.ok(Array.isArray(installedPackage.files) && installedPackage.files.includes("gui"), "the packaged files list must include the whole gui directory")
  const guiManifest = parseToml(readFileSync(path.join(installedDir, "gui/plugin.toml"), "utf8"))
  assert.equal(guiManifest.id, "flowgraph")
  assert.equal(guiManifest.name, "FlowGraph")
  assert.equal(guiManifest.version, VERSION)
  assert.equal(guiManifest.contract, "1.22")
  assert.equal(guiManifest.entry, "init.ts")
  assert.deepEqual(guiManifest.capabilities, ["server-rpc"])
  assert.equal(typeof guiManifest.description, "string")
  assert.equal(guiManifest.os, undefined, "the GUI must not restrict platforms")
  const guiTsconfig = JSON.parse(readFileSync(path.join(installedDir, "gui/tsconfig.json"), "utf8"))
  assert.equal(guiTsconfig.extends, "@opencode/plugin/gui-experimental/tsconfig.json")
  const guiSource = [
    readFileSync(path.join(installedDir, "gui/init.ts"), "utf8"),
    readFileSync(path.join(installedDir, "gui/model.ts"), "utf8"),
  ].join("\n")
  assert.doesNotMatch(guiSource, /@opencode\/plugin\/gui|solid-js|from\s+["']mermaid["']|from\s+["']vite["']/u, "the GUI must use the native Psychoscript runtime and components")
  // The host slot name "window.right" is a string, not a browser global.
  assert.doesNotMatch(guiSource.replaceAll('"window.right"', '""'), /\b(?:document|window|HTMLElement|innerHTML|querySelector|createElement|addEventListener)\b/u, "the GUI must not use browser DOM APIs")
  assert.match(guiSource, /Server\.RpcAsync\(/u, "the GUI must call the server plugin through Server.RpcAsync")
  assert.match(guiSource, /plugin\.defineWindow\(/u, "the GUI must use the documented plugin.defineWindow API")
  assert.equal("flowgraph-codex" in installedPackage.bin, false, "development-oriented Codex installer must not be exposed as a bin")
  assert.equal(installedPackage.bin["flowgraph-mcp"], "./dist/flowgraph-mcp.js")
  const pluginManifest = JSON.parse(readFileSync(path.join(installedDir, "plugin.json"), "utf8"))
  const mcpManifest = JSON.parse(readFileSync(path.join(installedDir, "mcp.json"), "utf8"))
  const marketplaceManifest = JSON.parse(readFileSync(path.join(root, ".agents", "plugins", "marketplace.json"), "utf8"))
  const copilotMarketplace = JSON.parse(readFileSync(path.join(installedDir, ".github", "plugin", "marketplace.json"), "utf8"))
  const copilotHooks = JSON.parse(readFileSync(path.join(installedDir, "com.github.copilot", "hooks", "hooks.json"), "utf8"))
  assert.equal(pluginManifest.name, "flowgraph")
  assert.equal(pluginManifest.version, VERSION)
  // The Git-backed Codex marketplace follows the npm `next` channel, so a tag
  // copied from main never carries a stale exact version. Recovery checks a
  // supplied tarball whose catalog may predate this selector.
  if (!suppliedTarball) {
    assert.equal(marketplaceManifest.plugins.find((plugin) => plugin.name === "flowgraph")?.source.version, "next")
  }
  assert.equal(pluginManifest.extensions["com.openai"].interface.displayName, "FlowGraph")
  assert.equal(pluginManifest.extensions["com.openai"].interface.developerName, "Alvaro Lorente")
  assert.equal(mcpManifest.mcpServers.flowgraph.command, "node")
  assert.equal(mcpManifest.mcpServers.flowgraph.args[0], "${PLUGIN_ROOT}/flowgraph-mcp.mjs")
  assert.equal(mcpManifest.mcpServers.flowgraph.cwd, "${PLUGIN_ROOT}")
  assert.doesNotMatch(JSON.stringify(mcpManifest), /(?:\/Users\/|\/Volumes\/|[A-Z]:\\\\)/u, "MCP config must not contain a development-machine path")
  assert.equal(copilotMarketplace.name, "flowgraph-alpha")
  assert.equal(copilotMarketplace.plugins.find((plugin) => plugin.name === "flowgraph")?.source, "./")
  assert.match(JSON.stringify(copilotHooks), /\$\{PLUGIN_ROOT\}\/com\.github\.copilot\/hooks\/flowgraph-hook\.mjs/u)
  const codexBundle = readFileSync(path.join(installedDir, "dist/codex-mcp.js"), "utf8")
  assert.doesNotMatch(codexBundle, /(?:from\s*["']|import\s*\()["'](?:proper-lockfile|smol-toml|yaml|zod|string-width|@modelcontextprotocol\/)(?:\/|["'])/u, "Codex runtime dependencies must be bundled")
  assert.equal(existsSync(path.join(installedDir, "node_modules")), false, "the plugin bundle must not rely on an installed node_modules tree")
  for (const entry of [".", "./rpc", "./contract", "./workflow", "./server", "./tui", "./gui-experimental", "./core", "./runtime", "./storage", "./memory", "./harness", "./harness/opencode", "./harness/codex", "./codex"]) {
    assert.ok(entry in installedPackage.exports, `installed package lost export ${entry}`)
  }
  for (const file of ["dist/harness.js", "dist/harness-opencode.js", "dist/harness-codex.js"]) {
    assert.doesNotMatch(readFileSync(path.join(installedDir, file), "utf8"), /from\s*["']@opencode\//u, `${file} must not import OpenCode`)
  }
  assert.doesNotMatch(readFileSync(path.join(installedDir, "dist/harness-opencode.js"), "utf8"), /codex-app-server/u, "the OpenCode harness must stay isolated from Codex")
  assert.doesNotMatch(readFileSync(path.join(installedDir, "dist/harness.js"), "utf8"), /codex-app-server|createOpenCodeHarnessAdapter/u, "the shared harness export must stay adapter-neutral")
  for (const file of ["dist/core.js", "dist/runtime.js", "dist/storage.js", "dist/memory.js", "dist/harness.js", "dist/harness-opencode.js", "dist/harness-codex.js", "dist/cli.js", "dist/flowgraph-mcp.js"]) {
    assert.doesNotMatch(
      readFileSync(path.join(installedDir, file), "utf8"),
      /(?:^|\n)\s*import\s[^\n]*["']@github\/copilot-sdk["']|from\s*["']@github\/copilot-sdk["']/u,
      `${file} must load the Copilot SDK lazily`,
    )
  }

  const importCheck = path.join(project, "imports.mjs")
  writeFileSync(importCheck, `
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
const pkg = ${JSON.stringify(PACKAGE)}
const core = await import(pkg + "/core")
const runtime = await import(pkg + "/runtime")
const storage = await import(pkg + "/storage")
const memory = await import(pkg + "/memory")
const harness = await import(pkg + "/harness")
const opencode = await import(pkg + "/harness/opencode")
const codex = await import(pkg + "/harness/codex")
if (typeof core.parseWorkflowSource !== "function") throw new Error("core parseWorkflowSource missing")
if (typeof core.validateWorkflowStructure !== "function") throw new Error("core validateWorkflowStructure missing")
if (typeof runtime.createFlowgraphRuntime !== "function") throw new Error("runtime createFlowgraphRuntime missing")
if (typeof storage.FileSystemStoragePort !== "function") throw new Error("storage FileSystemStoragePort missing")
if (typeof memory.createMemoryStore !== "function") throw new Error("memory createMemoryStore missing")
if (harness.NATIVE_HARNESS_CONTRACT_VERSION !== 1) throw new Error("harness contract version missing")
if (typeof harness.HarnessCapabilitiesSchema?.parse !== "function") throw new Error("harness capabilities schema missing")
if (typeof opencode.createOpenCodeHarnessAdapter !== "function") throw new Error("OpenCode harness factory missing")
if (typeof codex.createCodexHarnessAdapter !== "function") throw new Error("Codex harness factory missing")
const direct = opencode.createOpenCodeHarnessAdapter({ connection: {
  app: { version: "2.2.5" }, location: { directory: "/workspace" },
  agent: { list: async () => ({ data: [{ id: "developer", name: "Developer", mode: "primary", hidden: false }] }) },
  model: { default: async () => undefined, list: async () => ({ data: [] }) },
  session: {
    create: async () => ({ id: "ses_1", location: { directory: "/workspace" }, time: { created: 1 } }),
    get: async () => ({ id: "ses_1" }), prompt: async () => ({}), interrupt: async () => ({ interrupted: true }), context: async () => [],
  },
  permission: { list: async () => [] },
} })
if ((await direct.listAgents())[0]?.id !== "developer") throw new Error("direct OpenCode harness discovery failed")
if (direct.capabilities.results.mechanism !== "none") throw new Error("direct OpenCode capabilities are not isolated from workflow results")
const resolved = ["core", "runtime", "storage", "memory", "harness", "harness/opencode", "harness/codex"].map((entry) => require.resolve(pkg + "/" + entry))
const copilotSdk = require.resolve("@github/copilot-sdk", { paths: [${JSON.stringify(installedDir)}] })
console.log(JSON.stringify({ resolved, copilotSdk }))
`)
  const importOutput = JSON.parse(run(node, [importCheck], { cwd: project, env: { NODE_PATH: "" } }))
  for (const resolved of importOutput.resolved) assertInside(path.join(project, "node_modules"), resolved, "portable import")
  assertInside(path.join(project, "node_modules"), importOutput.copilotSdk, "Copilot SDK dependency")

  const bin = path.join(project, "node_modules", ".bin", process.platform === "win32" ? "flowgraph.cmd" : "flowgraph")
  assert.ok(existsSync(bin), "flowgraph executable is missing")
  const cli = (args) => run(node, [bin, ...args], { cwd: project })
  assert.match(cli(["--help"]), /Usage: flowgraph/u)
  assert.equal(cli(["--version"]), VERSION)
  const pluginCache = path.join(staging, "codex-plugin-cache", "flowgraph-alpha", "flowgraph", VERSION)
  mkdirSync(pluginCache, { recursive: true })
  run("tar", ["-xzf", tarball, "-C", pluginCache, "--strip-components=1"], { cwd: project })
  const cachedManifest = JSON.parse(readFileSync(path.join(pluginCache, "plugin.json"), "utf8"))
  const cachedMCP = JSON.parse(readFileSync(path.join(pluginCache, "mcp.json"), "utf8"))
  assert.equal(cachedManifest.name, "flowgraph", "installed plugin manifest has the wrong identity")
  assert.equal(cachedManifest.version, VERSION)
  assert.equal(cachedMCP.mcpServers.flowgraph.args[0], "${PLUGIN_ROOT}/flowgraph-mcp.mjs")
  assert.equal(cachedMCP.mcpServers.flowgraph.env.FLOWGRAPH_PLUGIN_ID, "flowgraph@flowgraph-alpha")
  assert.deepEqual(readFileSync(path.join(pluginCache, "dist", "codex-mcp.js")), readFileSync(path.join(installedDir, "dist", "codex-mcp.js")), "the native plugin cache must contain the same versioned runtime artifact")
  assert.ok(existsSync(path.join(pluginCache, "com.github.copilot", "hooks", "hooks.json")), "the native plugin cache must include Copilot hook configuration")
  assert.ok(existsSync(path.join(pluginCache, "flowgraph-mcp.mjs")), "the native plugin cache must include the MCP launcher")

  const mcpProject = path.join(staging, "codex-mcp-project")
  const codexHome = path.join(staging, "codex-home")
  mkdirSync(codexHome, { recursive: true })
  mkdirSync(path.join(mcpProject, ".flowgraph"), { recursive: true })
  mkdirSync(path.join(mcpProject, ".codex", "agents"), { recursive: true })
  writeFileSync(path.join(mcpProject, ".flowgraph", "sample.yaml"), `version: 1
name: sample
entry: developer
limits: { max_steps: 1 }
nodes:
  developer: { agent: developer, routes: { done: complete } }
`)
  writeFileSync(path.join(mcpProject, ".codex", "agents", "developer.toml"), `name = "developer"
description = "Fixture developer"
developer_instructions = "Return a structured result."
`)
  const fakeCodex = path.join(staging, "codex-fixture.mjs")
  writeFileSync(fakeCodex, `#!/usr/bin/env node
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.method === "initialize") process.stdout.write(JSON.stringify({ id: message.id, result: { serverInfo: { name: "pack-fixture", version: "1" } } }) + String.fromCharCode(10))
})
`)
  run("chmod", ["+x", fakeCodex])
  const mcpSmoke = path.join(staging, "mcp-smoke.mjs")
  writeFileSync(mcpSmoke, `import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
const [server, codex, project, codexHome, pluginRoot] = process.argv.slice(2)
const child = spawn(process.execPath, [server], { cwd: project, env: { ...process.env, CODEX_HOME: codexHome, FLOWGRAPH_PLUGIN_ID: "flowgraph@flowgraph-alpha", FLOWGRAPH_PLUGIN_ROOT: pluginRoot }, stdio: ["pipe", "pipe", "inherit"] })
const reader = createInterface({ input: child.stdout })
const pending = new Map()
reader.on("line", (line) => { const message = JSON.parse(line); if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) } })
let id = 0
const request = (method, params = {}) => new Promise((resolve, reject) => {
  const requestID = ++id
  const timer = setTimeout(() => reject(new Error("MCP request timed out: " + method)), 15000)
  pending.set(requestID, (message) => { clearTimeout(timer); message.error ? reject(new Error(message.error.message)) : resolve(message.result) })
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestID, method, params }) + String.fromCharCode(10))
})
try {
  const initialized = await request("initialize", { protocolVersion: "2024-11-05", capabilities: {
    extensions: {
      "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
      "openai/ui": { entrypoints: [{ type: "thread" }] },
    },
  }, clientInfo: { name: "pack-smoke", version: "1" } })
  assert.equal(initialized.serverInfo.name, "flowgraph")
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + String.fromCharCode(10))
  const listed = await request("tools/list")
  assert.ok(listed.tools.some((tool) => tool.name === "flowgraph_run"))
  assert.equal(listed.tools.some((tool) => tool.name === "flowgraph_memory"), false, "Codex MCP must not expose an unbound memory tool")
  const graphTool = listed.tools.find((tool) => tool.name === "flowgraph_graph")
  assert.ok(graphTool, "flowgraph_graph must be listed")
  assert.equal(graphTool.title, "FlowGraph")
  assert.equal(graphTool._meta.ui.resourceUri, "ui://flowgraph/graph.html")
  assert.equal(graphTool._meta["openai/ui"].entrypoints[0].type, "thread")
  assert.ok(initialized.capabilities.resources, "resources capability must be advertised")
  assert.ok(initialized.capabilities.experimental["codex/sandbox-state"])
  assert.ok(initialized.capabilities.experimental["codex/sandbox-state-meta"])
  assert.equal(initialized.capabilities.experimental["codex/sandbox-launcher"], undefined)
  const resources = await request("resources/list")
  assert.ok(resources.resources.some((resource) => resource.uri === "ui://flowgraph/graph.html" && resource.mimeType === "text/html;profile=mcp-app"))
  const resource = await request("resources/read", { uri: "ui://flowgraph/graph.html" })
  assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app")
  assert.ok(resource.contents[0].text.includes("ui/initialize"))
  assert.ok(resource.contents[0].text.includes("ui/notifications/tool-result"))
  assert.ok(resource.contents[0].text.includes("flowgraph_status"))
  const result = await request("tools/call", { name: "flowgraph_list", arguments: {}, _meta: {
    "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(project).href },
    "codex/sandbox-launcher": { codexExecutable: codex },
  } })
  const value = JSON.parse(result.content[0].text)
  assert.ok(value.workflows.some((workflow) => workflow.id === "sample"))
  assert.ok(value.agents.some((agent) => agent.id === "developer"))
  const setup = await request("tools/call", { name: "flowgraph_setup", arguments: {}, _meta: {
    "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(project).href },
    "codex/sandbox-launcher": { codexExecutable: codex },
  } })
  const setupResult = JSON.parse(setup.content[0].text)
  assert.ok(setupResult.created.includes(".flowgraph/development.yaml"))
  assert.ok(setupResult.alreadyPresent.includes(".codex/agents/developer.toml"))
  assert.match(readFileSync(path.join(project, ".codex/agents/developer.toml"), "utf8"), /Fixture developer/u)
  assert.ok(existsSync(path.join(project, ".codex/agents/reviewer.toml")))
  assert.ok(existsSync(path.join(project, ".flowgraph/development.yaml")))
  const setupAgain = await request("tools/call", { name: "flowgraph_setup", arguments: {}, _meta: {
    "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(project).href },
    "codex/sandbox-launcher": { codexExecutable: codex },
  } })
  assert.deepEqual(JSON.parse(setupAgain.content[0].text).created, [])
  const graphEmpty = await request("tools/call", { name: "flowgraph_graph", arguments: {}, _meta: {
    "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(project).href },
    "codex/sandbox-launcher": { codexExecutable: codex },
  } })
  assert.equal(graphEmpty.structuredContent.empty, true)
  assert.equal(graphEmpty._meta.ui.resourceUri, "ui://flowgraph/graph.html")
  const missingContext = await request("tools/call", { name: "flowgraph_graph", arguments: {} })
  assert.equal(missingContext.isError, true)
  assert.match(missingContext.content[0].text, /could not verify the open project/u)
} finally {
  child.kill("SIGTERM")
  await new Promise((resolve) => child.once("exit", resolve))
}
`)
  run(node, [mcpSmoke, path.join(pluginCache, "flowgraph-mcp.mjs"), fakeCodex, mcpProject, codexHome, pluginCache], { cwd: project, timeout: 30_000 })

  const marketplacePlugin = path.join(staging, "copilot-marketplace-plugin")
  cpSync(pluginCache, marketplacePlugin, { recursive: true })
  rmSync(path.join(marketplacePlugin, "dist"), { recursive: true, force: true })
  const fakeBin = path.join(staging, "fake-bin")
  const fakeArgs = path.join(staging, "fake-npx-args")
  mkdirSync(fakeBin, { recursive: true })
  const fakeNpx = path.join(fakeBin, "npx")
  writeFileSync(fakeNpx, `#!/bin/sh\nprintf '%s\\n' "$@" > "$FLOWGRAPH_FAKE_NPX_ARGS"\n`)
  run("chmod", ["+x", fakeNpx])
  run(node, [path.join(marketplacePlugin, "flowgraph-mcp.mjs")], {
    cwd: staging,
    env: { PATH: `${fakeBin}:${process.env.PATH}`, FLOWGRAPH_FAKE_NPX_ARGS: fakeArgs },
    timeout: 15_000,
  })
  assert.deepEqual(
    readFileSync(fakeArgs, "utf8").trim().split("\n"),
    ["--yes", "--package", "@alvarolorentedev/opencode-flowgraph@next", "flowgraph-mcp"],
    "a Git marketplace install without dist must launch the published @next MCP binary",
  )

  const copilotProject = path.join(staging, "copilot-plugin-project")
  mkdirSync(path.join(copilotProject, ".flowgraph"), { recursive: true })
  mkdirSync(path.join(copilotProject, ".github", "agents"), { recursive: true })
  writeFileSync(path.join(copilotProject, ".flowgraph", "sample.yaml"), `version: 1
name: sample
entry: developer
limits: { max_steps: 1 }
nodes:
  developer: { agent: developer, routes: { done: complete } }
`)
  writeFileSync(path.join(copilotProject, ".github", "agents", "developer.agent.md"), `---
name: developer
description: Fixture developer
tools: [view, grep, glob]
---
Return a structured result.
`)
  const copilotMcpSmoke = path.join(staging, "copilot-mcp-smoke.mjs")
  writeFileSync(copilotMcpSmoke, `import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
const [server, project] = process.argv.slice(2)
const child = spawn(process.execPath, [server], { cwd: project, stdio: ["pipe", "pipe", "inherit"] })
const reader = createInterface({ input: child.stdout })
const pending = new Map()
reader.on("line", (line) => { const message = JSON.parse(line); if (pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id) } })
let id = 0
const request = (method, params = {}) => new Promise((resolve, reject) => {
  const requestID = ++id
  const timer = setTimeout(() => reject(new Error("MCP request timed out: " + method)), 15000)
  pending.set(requestID, (message) => { clearTimeout(timer); message.error ? reject(new Error(message.error.message)) : resolve(message.result) })
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestID, method, params }) + String.fromCharCode(10))
})
try {
  const initialized = await request("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: { name: "pack-smoke", version: "1" } })
  assert.equal(initialized.serverInfo.name, "flowgraph")
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + String.fromCharCode(10))
  const listed = await request("tools/list")
  assert.ok(listed.tools.some((tool) => tool.name === "flowgraph_run"))
  assert.ok(listed.tools.some((tool) => tool.name === "flowgraph_app_respond"))
  const meta = { "flowgraph/workspace": project }
  const result = await request("tools/call", { name: "flowgraph_list", arguments: {}, _meta: meta })
  const value = JSON.parse(result.content[0].text)
  assert.ok(value.workflows.some((workflow) => workflow.id === "sample"))
  assert.ok(value.agents.some((agent) => agent.id === "developer"))
  const missingContext = await request("tools/call", { name: "flowgraph_list", arguments: {} })
  assert.equal(missingContext.isError, true)
} finally {
  child.kill("SIGTERM")
  await new Promise((resolve) => child.once("exit", resolve))
}
`)
  run(node, [copilotMcpSmoke, path.join(installedDir, "dist", "flowgraph-mcp.js"), copilotProject], { cwd: project, timeout: 30_000 })

  const emptyHome = path.join(staging, "copilot-empty-home")
  mkdirSync(emptyHome, { recursive: true })
  const unauthenticated = runExpectedFailure(
    node,
    [bin, "--project", copilotProject, "--harness", "copilot", "--json", "run", "sample", "pack sign-in check"],
    {
      cwd: project,
      timeout: 60_000,
      env: {
        HOME: emptyHome,
        COPILOT_HOME: path.join(emptyHome, "copilot"),
        GH_CONFIG_DIR: path.join(emptyHome, "gh"),
        XDG_CONFIG_HOME: path.join(emptyHome, "config"),
      },
      unset: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    },
  )
  assert.equal(unauthenticated.status, 1, "an unauthenticated Copilot run must fail instead of running")
  const signInOutput = `${unauthenticated.stdout}\n${unauthenticated.stderr}`
  assert.match(signInOutput, /GitHub Copilot is not authenticated/u)
  assert.match(signInOutput, /Sign in with the existing Copilot CLI or GitHub CLI/u)
  assert.match(signInOutput, /session_create_failed/u)

  const workflowProject = path.join(project, "workflow-project")
  mkdirSync(path.join(workflowProject, ".flowgraph"), { recursive: true })
  writeFileSync(
    path.join(workflowProject, ".flowgraph", "sample.yaml"),
    `version: 1
name: sample
entry: developer
limits: { max_steps: 3 }
nodes:
  developer: { agent: developer, routes: { done: complete, blocked: fail } }
`,
  )

  const cliProject = (args) => cli(["--project", workflowProject, ...args])
  assert.match(cliProject(["list"]), /Workflows \(1\)[\s\S]*sample[\s\S]*structurally valid/u)
  assert.match(cliProject(["validate", "sample"]), /Structurally valid; agent compatibility not checked/u)

  const missingAdapter = runExpectedFailure(node, [bin, "--project", workflowProject, "run", "sample", "pack verification"], {
    cwd: project,
  })
  assert.equal(missingAdapter.status, 3)
  assert.match(missingAdapter.stderr, /No execution adapter configured/u)

  writeFileSync(
    path.join(project, "adapter.mjs"),
    `export async function createHarnessAdapter(context) {
  const agents = [{ id: "developer", name: "Developer", selectable: true, mode: "primary", hidden: false }]
  const sessions = new Map()
  let counter = 0
  return {
    capabilities: {
      id: "pack-verification",
      displayName: "Pack verification adapter",
      agents: { discovery: "configured" },
      sessions: { runScope: false, adoptLegacyRuns: true },
      results: { mechanism: "native_tool", corrections: false },
      permissions: { survivesRestart: false, approval: "none" },
      security: { nativePermissions: false, protectedPaths: "none", backgroundWork: "blocked" },
      usage: { tokens: false, cost: false },
      audit: false,
    },
    async listAgents() { return agents },
    async resolveAgent(id) { return agents.find((agent) => agent.id === id) },
    async createSession(input) {
      const ref = "sess_" + (++counter)
      sessions.set(ref, { reported: false, node: input.metadata?.nodeID })
      return { ref }
    },
    async submit({ session }) {
      setTimeout(async () => {
        await context.intake.submit({
          session,
          messageRef: "msg_" + session,
          toolCallRef: "call_" + session,
          result: { outcome: "done", summary: "ok", feedback: "", evidence: [] },
        })
        sessions.get(session).reported = true
      }, 5)
    },
    async inspect(session) {
      const state = sessions.get(session)
      return { sessionRef: session, state: state?.reported ? "succeeded" : "running" }
    },
    async pendingPermissions() { return { state: "none" } },
    async cancel() { return true },
  }
}
`,
  )

  const execution = run(node, [bin, "--project", workflowProject, "run", "sample", "pack verification", "--adapter-module", "./adapter.mjs"], {
    cwd: project,
    timeout: 60_000,
  })
  assert.match(execution, /Run /u)
  assert.match(cliProject(["runs"]), /completed/u)

  log(`verified ${PACKAGE}@${VERSION} from ${path.basename(tarball)} with ${npm ? "npm" : "bun"}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
