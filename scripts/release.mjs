#!/usr/bin/env node
// Compatibility entry point for the currently protected release.yml and
// promote.yml. The proposed workflow rewrite calls scripts/release.ts directly
// and deletes this file; keep this file limited to argument mapping.
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const script = fileURLToPath(new URL("./release.ts", import.meta.url))
const args = process.argv.slice(2)
const command = args[0]
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}
const npm = (...npmArgs) => JSON.parse(execFileSync("npm", npmArgs, { encoding: "utf8" }) || "null")

function runRelease(...releaseArgs) {
  return execFileSync("bun", [script, ...releaseArgs], { encoding: "utf8" })
}

if (command === "check-npm") {
  const [major, minor] = String(flag("version") ?? "").split(".").map(Number)
  const supported = major > 12 || (major === 12 && minor >= 2) || (major === 11 && minor >= 21)
  process.exit(supported ? 0 : 1)
}

if (command === "dist-tags") {
  const tags = npm("view", PACKAGE, "dist-tags", "--json")
  process.stdout.write(`${JSON.stringify({ latest: tags.latest ?? null, next: tags.next ?? null })}\n`)
  process.exit(0)
}

if (command === "registry-info") {
  const version = flag("version")
  try {
    const manifest = npm("view", `${PACKAGE}@${version}`, "--json")
    process.stdout.write(
      `${JSON.stringify({
        published: true,
        gitHead: manifest.gitHead ?? null,
        integrity: manifest.dist?.integrity ?? null,
      })}\n`,
    )
  } catch (error) {
    if (!/E404/u.test(error.stderr?.toString() ?? "")) {
      process.stderr.write(error.stderr?.toString() ?? String(error))
      process.exit(1)
    }
    process.stdout.write('{"published":false}\n')
  }
  process.exit(0)
}

if (command === "tarball-integrity") {
  const file = flag("tarball")
  process.stdout.write(`sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}\n`)
  process.exit(0)
}

if (command === "plan-promotion") {
  try {
    const output = runRelease("promote-check", flag("version"))
    const decision = /^decision=(.+)$/mu.exec(output)?.[1] ?? "fail"
    process.stdout.write(
      `${JSON.stringify({ action: decision === "promote" ? "promote" : "already", reason: output.trim() })}\n`,
    )
    process.exit(0)
  } catch (error) {
    process.stderr.write(error.stdout?.toString() ?? "")
    process.stderr.write(error.stderr?.toString() ?? String(error))
    process.exit(1)
  }
}

if (command === "check-tags") {
  const tags = npm("view", PACKAGE, "dist-tags", "--json")
  const expected = (name) => {
    const value = flag(name)
    return value === "none" ? null : (value ?? null)
  }
  if ((tags.latest ?? null) !== expected("latest") || (tags.next ?? null) !== expected("next")) process.exit(1)
  process.exit(0)
}

if (command === "recover") {
  const result = spawnSync("bun", [script, "recover", flag("version")], { stdio: "inherit" })
  process.exit(result.status ?? 1)
}

const result = spawnSync("bun", [script, ...args], { stdio: "inherit" })
process.exit(result.status ?? 1)
