#!/usr/bin/env node
// Opt-in post-publish check against the real npm registry:
// node scripts/verify-published-package.mjs --from 2.0.1 --to next
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const args = process.argv.slice(2)
let from
let to = "next"
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--from") from = args[++index]
  else if (args[index] === "--to") to = args[++index]
  else throw new Error(`Unknown argument: ${args[index]}`)
}
assert.match(from ?? "", /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u, "usage: --from <exact version> [--to <dist-tag or exact version>]")
assert.ok(to, "--to requires a value")

function run(command, commandArgs, options = {}) {
  const env = { ...process.env, ...options.env }
  for (const key of options.unset ?? []) delete env[key]
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd,
    env,
    encoding: "utf8",
    timeout: options.timeout ?? 180_000,
  })
  if (result.error) throw result.error
  if (options.allowFailure) return result
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} failed (${result.status})\n${result.stdout}\n${result.stderr}`)
  }
  return result
}

function resolveVersion(spec) {
  const output = run("npm", ["view", `${PACKAGE}@${spec}`, "version", "--json"]).stdout.trim()
  const versions = JSON.parse(output)
  const version = Array.isArray(versions) ? versions.at(-1) : versions
  assert.equal(typeof version, "string", `could not resolve one version for ${PACKAGE}@${spec}`)
  return version
}

function install(consumer, spec) {
  mkdirSync(consumer, { recursive: true })
  writeFileSync(path.join(consumer, "package.json"), `${JSON.stringify({ name: "flowgraph-published-check", private: true }, null, 2)}\n`)
  run("npm", ["install", "--prefix", consumer, "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", `${PACKAGE}@${spec}`])
}

function installedVersion(consumer) {
  return JSON.parse(readFileSync(path.join(consumer, "node_modules", ...PACKAGE.split("/"), "package.json"), "utf8")).version
}

function writeProject(project) {
  mkdirSync(path.join(project, ".flowgraph"), { recursive: true })
  mkdirSync(path.join(project, ".github", "agents"), { recursive: true })
  writeFileSync(path.join(project, ".flowgraph", "sample.yaml"), `version: 1
name: sample
entry: developer
limits: { max_steps: 1 }
nodes:
  developer: { agent: developer, routes: { done: complete } }
`)
  writeFileSync(path.join(project, ".github", "agents", "developer.agent.md"), `---
name: developer
description: Published package check
---
Return a structured result.
`)
}

const target = resolveVersion(to)
assert.notEqual(from, target, "update check needs an older --from version and a newer --to candidate")

const staging = mkdtempSync(path.join(os.tmpdir(), "flowgraph-published-"))
try {
  const project = path.join(staging, "project")
  writeProject(project)
  const workflowPath = path.join(project, ".flowgraph", "sample.yaml")
  const profilePath = path.join(project, ".github", "agents", "developer.agent.md")
  const workflowBefore = readFileSync(workflowPath, "utf8")
  const profileBefore = readFileSync(profilePath, "utf8")

  function cli(consumer) {
    const bin = path.join(consumer, "node_modules", ".bin", process.platform === "win32" ? "flowgraph.cmd" : "flowgraph")
    assert.ok(existsSync(bin), "installed package did not expose the flowgraph executable")
    return (commandArgs) => run(bin, commandArgs, { cwd: consumer })
  }

  function assertPackage(consumer, version) {
    const suffix = path.join("node_modules", ...PACKAGE.split("/"))
    const packageRoot = path.join(consumer, suffix)
    assert.ok(existsSync(packageRoot), "package is missing from node_modules")
    assert.equal(installedVersion(consumer), version)
    const installed = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"))
    assert.equal(installed.exports?.["./gui-experimental"], "./gui/plugin.toml", "installed package lacks the native GUI manifest export")
    assert.ok(existsSync(path.join(packageRoot, "gui/plugin.toml")), "installed package lacks gui/plugin.toml")
    assert.equal(existsSync(path.join(packageRoot, "dist/gui-experimental.cjs")), false, "installed package still carries the legacy GUI bundle")
    const flowgraph = cli(consumer)
    assert.equal(flowgraph(["--version"]).stdout.trim(), version)
    const listed = JSON.parse(flowgraph(["--project", project, "--json", "list"]).stdout)
    assert.ok(listed.workflows.some((workflow) => workflow.id === "sample"))
    const validated = JSON.parse(flowgraph(["--project", project, "--json", "validate", "sample"]).stdout)
    assert.equal(validated.valid, true)
  }

  function assertSignInDiagnostic(consumer) {
    const home = path.join(staging, "empty-home")
    mkdirSync(home, { recursive: true })
    const bin = path.join(consumer, "node_modules", ".bin", process.platform === "win32" ? "flowgraph.cmd" : "flowgraph")
    const result = run(bin, [
      "--project", project, "--harness", "copilot", "--json", "run", "sample", "published sign-in check",
    ], {
      cwd: consumer,
      timeout: 60_000,
      allowFailure: true,
      env: {
        HOME: home,
        COPILOT_HOME: path.join(home, "copilot"),
        GH_CONFIG_DIR: path.join(home, "gh"),
        XDG_CONFIG_HOME: path.join(home, "config"),
      },
      unset: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    })
    assert.equal(result.status, 1)
    assert.match(`${result.stdout}\n${result.stderr}`, /GitHub Copilot is not authenticated/u)
    assert.match(`${result.stdout}\n${result.stderr}`, /session_create_failed/u)
  }

  const fresh = path.join(staging, "fresh")
  install(fresh, to)
  assertPackage(fresh, target)
  assertSignInDiagnostic(fresh)

  const updated = path.join(staging, "updated")
  install(updated, from)
  assert.equal(installedVersion(updated), from)
  install(updated, to)
  assertPackage(updated, target)

  run("npm", ["uninstall", "--prefix", updated, "--ignore-scripts", "--no-audit", "--no-fund", PACKAGE])
  assert.equal(existsSync(path.join(updated, "node_modules", ...PACKAGE.split("/"))), false, "uninstall left the package behind")
  assert.equal(readFileSync(workflowPath, "utf8"), workflowBefore)
  assert.equal(readFileSync(profilePath, "utf8"), profileBefore)

  console.log(JSON.stringify({ package: PACKAGE, from, target, checks: ["fresh install", "update", "sign-in diagnostic", "uninstall preserves project files"] }))
} finally {
  rmSync(staging, { recursive: true, force: true })
}
