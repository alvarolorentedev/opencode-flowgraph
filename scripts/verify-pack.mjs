#!/usr/bin/env node
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sourcePackage = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
const PACKAGE = sourcePackage.name
const VERSION = sourcePackage.version

function log(message) {
  console.log(`verify-pack: ${message}`)
}

function commandExists(command) {
  const result = spawnSync(command, ["--version"], { encoding: "utf8" })
  return !result.error && result.status === 0
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    encoding: "utf8",
    env: { ...process.env, ...options.env },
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
    env: { ...process.env, ...options.env },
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
  for (const artifact of ["dist/core.js", "dist/runtime.js", "dist/storage.js", "dist/cli.js", "dist/gui-experimental.cjs"]) {
    assert.ok(existsSync(path.join(root, artifact)), `${artifact} is missing; run bun run build first`)
  }

  if (npm) {
    log("packing with npm")
    run(npm, ["pack", "--pack-destination", packDir, "--ignore-scripts"], { cwd: root })
  } else {
    log("packing with bun (npm unavailable)")
    run(bun, ["pm", "pack", "--destination", packDir, "--ignore-scripts", "--quiet"], { cwd: root })
  }
  const tarballs = readdirSync(packDir).filter((name) => name.endsWith(".tgz"))
  assert.equal(tarballs.length, 1, `expected one tarball, found ${tarballs.join(", ") || "none"}`)
  const tarball = path.join(packDir, tarballs[0])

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

  for (const file of ["index.ts", "rpc.ts", "src/index.ts", "dist/core.js", "dist/runtime.js", "dist/storage.js", "dist/cli.js", "dist/gui-experimental.cjs"]) {
    assert.ok(existsSync(path.join(installedDir, file)), `installed package is missing ${file}`)
  }
  for (const forbidden of ["spikes", "spikes/codex-m3", "spikes/codex-m4"]) {
    assert.equal(existsSync(path.join(installedDir, forbidden)), false, `experimental probe tooling must not be packed: ${forbidden}`)
  }
  for (const entry of [".", "./rpc", "./contract", "./workflow", "./server", "./tui", "./gui-experimental", "./core", "./runtime", "./storage"]) {
    assert.ok(entry in installedPackage.exports, `installed package lost export ${entry}`)
  }

  const importCheck = path.join(project, "imports.mjs")
  writeFileSync(importCheck, `
import { createRequire } from "node:module"
const require = createRequire(import.meta.url)
const pkg = ${JSON.stringify(PACKAGE)}
const core = await import(pkg + "/core")
const runtime = await import(pkg + "/runtime")
const storage = await import(pkg + "/storage")
if (typeof core.parseWorkflowSource !== "function") throw new Error("core parseWorkflowSource missing")
if (typeof core.validateWorkflowStructure !== "function") throw new Error("core validateWorkflowStructure missing")
if (typeof runtime.createFlowgraphRuntime !== "function") throw new Error("runtime createFlowgraphRuntime missing")
if (typeof storage.FileSystemStoragePort !== "function") throw new Error("storage FileSystemStoragePort missing")
const resolved = ["core", "runtime", "storage"].map((entry) => require.resolve(pkg + "/" + entry))
console.log(JSON.stringify({ resolved }))
`)
  const importOutput = JSON.parse(run(node, [importCheck], { cwd: project, env: { NODE_PATH: "" } }))
  for (const resolved of importOutput.resolved) assertInside(path.join(project, "node_modules"), resolved, "portable import")

  const bin = path.join(project, "node_modules", ".bin", process.platform === "win32" ? "flowgraph.cmd" : "flowgraph")
  assert.ok(existsSync(bin), "flowgraph executable is missing")
  const cli = (args) => run(node, [bin, ...args], { cwd: project })
  assert.match(cli(["--help"]), /Usage: flowgraph/u)
  assert.equal(cli(["--version"]), VERSION)

  const workflowProject = path.join(project, "workflow-project")
  mkdirSync(path.join(workflowProject, ".flowgraph", "workflows"), { recursive: true })
  writeFileSync(
    path.join(workflowProject, ".flowgraph", "workflows", "sample.yaml"),
    `version: 1
name: sample
entry: developer
limits: { max_steps: 3 }
nodes:
  developer: { agent: developer, routes: { done: complete, blocked: pause } }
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
