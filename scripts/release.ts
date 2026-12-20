#!/usr/bin/env bun
/**
 * Flowgraph release glue around semantic-release.
 *
 * semantic-release owns version allocation, commit analysis, notes, the tag and
 * the GitHub release (see .releaserc.json). This file keeps only what the
 * plugins cannot: syncing the packaged version files, proving and publishing the
 * exact packed tarball, bounded registry reads, recovery and explicit promotion.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compare, gt, lt, prerelease, satisfies, valid } from "semver"

const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.FLOWGRAPH_RELEASE_ROOT ? path.resolve(process.env.FLOWGRAPH_RELEASE_ROOT) : path.resolve(here, "..")
const releaseDir = path.join(root, ".release")
const MARKER = /<!-- release-attempt: ([a-z]+) -->/u
const WAIT_MS = Number(process.env.FLOWGRAPH_RELEASE_WAIT_MS ?? 5_000)

type CommandResult = { code: number; stdout: string; stderr: string }
export type RegistryState = "found" | "missing" | "error"
type AttemptStatus = "attempting" | "accepted" | "published"

function run(command: string, args: string[], env: Record<string, string> = {}): CommandResult {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 180_000, env: { ...process.env, ...env } })
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || result.error?.message || `${command} failed`,
  }
}
const NPM = process.env.FLOWGRAPH_NPM ?? "npm"
const npm = (...args: string[]) => run(NPM, args)
const git = (...args: string[]) => run(process.env.FLOWGRAPH_GIT ?? "git", args)
const gh = (...args: string[]) => run(process.env.FLOWGRAPH_GH ?? "gh", args)
function fail(message: string): never {
  process.stderr.write(`release: ${message}\n`)
  process.exit(1)
}
function need(value: string | undefined): string {
  return value ?? fail("missing argument")
}

export function registryState(result: Pick<CommandResult, "code" | "stdout" | "stderr">): RegistryState {
  if (result.code === 0) return "found"
  return /\bE404\b|404 Not Found|is not in this registry/iu.test(`${result.stdout}\n${result.stderr}`) ? "missing" : "error"
}

/** Keep the packaged and runtime version files in step with semantic-release. */
export function syncVersion(version: string, options: { root?: string; source?: string } = {}): void {
  if (!valid(version) || prerelease(version)) throw new Error(`refusing to write non-stable SemVer version: ${version}`)
  const directory = options.root ?? root
  const source = options.source ?? sourceSha()
  const read = (relative: string) => JSON.parse(readFileSync(path.join(directory, relative), "utf8")) as Record<string, unknown>
  const write = (relative: string, value: unknown) => writeFileSync(path.join(directory, relative), `${JSON.stringify(value, null, 2)}\n`)
  const packageJson = read("package.json")
  packageJson.version = version
  packageJson.gitHead = source
  write("package.json", packageJson)
  const plugin = read("plugin.json")
  plugin.version = version
  write("plugin.json", plugin)
  const runtimeFile = path.join(directory, "src/version.ts")
  const runtime = readFileSync(runtimeFile, "utf8")
  if (!/PLUGIN_VERSION = "[^"]+"/u.test(runtime)) throw new Error("src/version.ts has no PLUGIN_VERSION export")
  writeFileSync(runtimeFile, runtime.replace(/PLUGIN_VERSION = "[^"]+"/u, `PLUGIN_VERSION = "${version}"`))
  const guiManifestFile = path.join(directory, "gui/plugin.toml")
  const guiManifest = readFileSync(guiManifestFile, "utf8")
  if (!/^version = "[^"]+"$/mu.test(guiManifest)) throw new Error("gui/plugin.toml has no version field")
  writeFileSync(guiManifestFile, guiManifest.replace(/^version = "[^"]+"$/mu, `version = "${version}"`))
}

function requireStable(version: string): void {
  if (!valid(version) || prerelease(version)) fail(`expected an exact stable SemVer version, got "${version}"`)
}
function requireTrustedRef(): void {
  if (process.env.GITHUB_ACTIONS && process.env.GITHUB_REF !== "refs/heads/main") {
    fail(`refusing to release from ${process.env.GITHUB_REF ?? "an unknown ref"}; only refs/heads/main is trusted`)
  }
}
function sourceSha(): string {
  const result = git("rev-parse", "HEAD")
  return result.code === 0 ? result.stdout.trim() : fail(`cannot resolve the source commit: ${result.stderr.trim()}`)
}
function tagSource(tag: string): string {
  const result = git("rev-list", "-n", "1", `refs/tags/${tag}`)
  return result.code === 0 ? result.stdout.trim() : ""
}
function trustedSource(version: string): string {
  const tag = `v${version}`
  const source = tagSource(tag)
  if (!source) fail(`release tag ${tag} is missing; refusing to recover or promote`)
  if (git("merge-base", "--is-ancestor", source, "origin/main").code !== 0) fail(`release tag ${tag} is not on main history`)
  return source
}
function published(version: string): { state: RegistryState; gitHead: string; integrity: string } {
  const result = npm("view", `${PACKAGE}@${version}`, "--json")
  if (result.code !== 0) return { state: registryState(result), gitHead: "", integrity: "" }
  const manifest = JSON.parse(result.stdout || "{}") as { gitHead?: string; dist?: { integrity?: string } }
  return { state: "found", gitHead: manifest.gitHead ?? "", integrity: manifest.dist?.integrity ?? "" }
}
function distTags(): { latest?: string; next?: string } {
  const result = npm("view", PACKAGE, "dist-tags", "--json")
  if (result.code !== 0) fail(`npm dist-tags lookup failed for ${PACKAGE}: ${result.stderr.trim()}`)
  return JSON.parse(result.stdout || "{}") as { latest?: string; next?: string }
}
function tarballIntegrity(tarball: string): string {
  return `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`
}
function tarballIdentity(tarball: string): { version?: string; gitHead?: string } {
  const result = run("tar", ["-xOf", tarball, "package/package.json"])
  if (result.code !== 0) fail(`cannot read package.json from ${tarball}: ${result.stderr.trim()}`)
  return JSON.parse(result.stdout) as { version?: string; gitHead?: string }
}
function findTarball(version: string, source: string, download: boolean, strict: boolean): string {
  // npm names a scoped tarball <scope>-<name>-<version>.tgz.
  const file = path.join(releaseDir, `${PACKAGE.slice(1).replace("/", "-")}-${version}.tgz`)
  if (!existsSync(file) && download) {
    mkdirSync(releaseDir, { recursive: true })
    const result = gh("release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", releaseDir, "--clobber")
    if (result.code !== 0) fail(`cannot download the recorded tarball for v${version}; do not rebuild it, fix forward with a new release-bearing commit: ${result.stderr.trim()}`)
  }
  if (!existsSync(file)) fail(`no packed tarball for ${version} in ${releaseDir}`)
  const packed = tarballIdentity(file)
  if (packed.version !== version) fail(`tested tarball records ${packed.version ?? "no version"}, not ${version}`)
  // Tarballs from before the semantic-release migration predate gitHead; the
  // registry gitHead, tag and integrity anchor those instead.
  if ((strict || packed.gitHead) && packed.gitHead !== source) fail(`tested tarball records ${packed.gitHead ?? "no source"}, not ${source}`)
  return file
}
function verifyPack(tarball: string): void {
  const result = run(process.env.FLOWGRAPH_NODE ?? "node", [path.join(here, "verify-pack.mjs"), "--tarball", tarball])
  if (result.code !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`)
    fail("the exact tarball failed verify:pack; refusing to publish it")
  }
}
function requirePublished(version: string, source: string): { tarball: string } {
  const current = published(version)
  if (current.state !== "found") fail(`${PACKAGE}@${version} is not published in the registry`)
  if (!current.gitHead || current.gitHead !== source) fail(`registry gitHead ${current.gitHead || "<unset>"} does not match tag v${version} source ${source}`)
  const tarball = findTarball(version, source, true, false)
  if (current.integrity !== tarballIntegrity(tarball)) fail(`registry integrity of ${PACKAGE}@${version} does not match the recorded tarball`)
  return { tarball }
}
function releaseBody(tag: string): string | undefined {
  const result = gh("release", "view", tag, "--json", "body", "--jq", ".body")
  return result.code === 0 ? result.stdout : undefined
}
function recordAttempt(version: string, status: AttemptStatus): void {
  const tag = `v${version}`
  const body = releaseBody(tag)
  if (body === undefined) fail(`cannot record the publication attempt for ${tag}: the GitHub release is missing`)
  const result = gh("release", "edit", tag, "--notes", `${body.replace(MARKER, "").trimEnd()}\n\n<!-- release-attempt: ${status} -->`)
  if (result.code !== 0) fail(`cannot record the publication attempt for ${tag}: ${result.stderr.trim()}`)
}
function releaseState(version: string): { state: "found" | "missing"; isDraft?: boolean; isPrerelease?: boolean } {
  const view = gh("release", "view", `v${version}`, "--json", "isDraft,isPrerelease")
  if (view.code !== 0) {
    if (/not found|HTTP 404/iu.test(view.stderr)) return { state: "missing" }
    fail(`cannot inspect GitHub release v${version}: ${view.stderr.trim()}`)
  }
  return { state: "found", ...(JSON.parse(view.stdout) as { isDraft?: boolean; isPrerelease?: boolean }) }
}
function stabilizeRelease(version: string): void {
  let state = releaseState(version)
  if (state.state === "missing") fail(`GitHub release v${version} is missing; refusing to invent metadata`)
  if (state.isDraft !== false || state.isPrerelease !== false) {
    const edit = gh("release", "edit", `v${version}`, "--draft=false", "--prerelease=false")
    if (edit.code !== 0) fail(`cannot mark GitHub release v${version} stable: ${edit.stderr.trim()}`)
    state = releaseState(version)
  }
  if (state.isDraft !== false || state.isPrerelease !== false) fail(`GitHub release v${version} is still draft/prerelease: ${JSON.stringify(state)}`)
}

async function waitForIdentity(version: string, source: string, integrity: string, accepted: boolean): Promise<"verified" | "pending" | "error"> {
  for (let attempt = 0; ; attempt += 1) {
    const current = published(version)
    if (current.state === "error") return "error"
    if (current.state === "missing") {
      if (!accepted) return "error"
      if (attempt === 6) return "pending"
      // npm can accept a publish before its metadata is visible; acceptance is
      // not availability, and an accepted version is never republished.
      await new Promise((resolve) => setTimeout(resolve, WAIT_MS))
      continue
    }
    if (current.gitHead !== source || current.integrity !== integrity) return "error"
    return "verified"
  }
}

async function publishExact(version: string, source: string, tarball: string): Promise<void> {
  const integrity = tarballIntegrity(tarball)
  const current = published(version)
  // The draft release is created before npm publish; an unreadable release
  // means the attempt state is unknown, so never infer a missing attempt.
  const release = releaseState(version)
  if (release.state === "missing") fail(`tag v${version} has no GitHub release; refusing to publish without recorded attempt metadata`)
  const body = releaseBody(`v${version}`)
  if (body === undefined) fail(`cannot read GitHub release v${version}; refusing to publish with an unknown attempt state`)
  const status = body.match(MARKER)?.[1] as AttemptStatus | undefined
  if (current.state === "error") fail(`npm version lookup failed for ${PACKAGE}@${version}; refusing to publish`)
  if (current.state === "found") {
    if (current.gitHead !== source || current.integrity !== integrity) fail(`${PACKAGE}@${version} exists with a different source or bytes`)
    console.log(`${PACKAGE}@${version} is already published from ${source}`)
    return
  }
  if (status) fail(`${PACKAGE}@${version} publication was already attempted; refusing to republish it`)
  const tags = distTags()
  if (tags.next && lt(version, tags.next)) fail(`${version} is lower than the current next tag ${tags.next}; refusing to move next backwards`)
  if (tags.latest && !gt(version, tags.latest)) fail(`${version} must be newer than latest ${tags.latest}`)
  // Record the attempt before invoking npm. An interruption after this point is
  // ambiguous, and an ambiguous version is never published again.
  recordAttempt(version, "attempting")
  // npm 11.21.3 attests GITHUB_SHA. A queued run may have checked out a newer
  // main than its event SHA, so attest the bytes' actual source commit.
  const result = run(NPM, ["publish", tarball, "--tag", "next", "--provenance", "--access", "public", "--ignore-scripts"], {
    GITHUB_SHA: source,
  })
  if (result.code !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`)
    process.stderr.write(`npm publish exited ${result.code}; checking whether npm accepted it\n`)
  }
  const outcome = await waitForIdentity(version, source, integrity, result.code === 0)
  if (outcome === "error") fail(`npm did not confirm ${PACKAGE}@${version} from ${source}; publication is unresolved`)
  if (outcome === "pending") {
    recordAttempt(version, "accepted")
    fail(`${PACKAGE}@${version} was accepted by npm but is not visible yet; do not republish it, rerun recovery with the exact version once it is visible`)
  }
  recordAttempt(version, "published")
  const after = distTags()
  if (after.latest !== tags.latest) fail(`latest moved from ${tags.latest ?? "<unset>"} to ${after.latest ?? "<unset>"} during candidate publication`)
  if (!after.next || lt(after.next, version)) fail(`registry next is ${after.next ?? "<unset>"}, not v${version}`)
  console.log(`next=${version}`)
}

async function publishCandidate(version: string): Promise<void> {
  requireTrustedRef()
  requireStable(version)
  const source = sourceSha()
  const tarball = findTarball(version, source, false, true)
  verifyPack(tarball)
  await publishExact(version, source, tarball)
}

function finalize(version: string): void {
  requireTrustedRef()
  requireStable(version)
  const source = trustedSource(version)
  const state = releaseState(version)
  if (state.state === "missing") fail(`tag v${version} has no GitHub release; the exact tarball was never recorded, so fix forward with a new release-bearing commit`)
  if (state.isDraft === false && state.isPrerelease === false) {
    console.log(`v${version}: the GitHub release is already stable; leaving it unchanged`)
    return
  }
  const { tarball } = requirePublished(version, source)
  const tags = distTags()
  if (!tags.next || lt(tags.next, version)) fail(`registry next is ${tags.next ?? "<unset>"}; refusing to finalize v${version}`)
  const file = path.join(releaseDir, "SHA512SUMS")
  writeFileSync(file, `${createHash("sha512").update(readFileSync(tarball)).digest("hex")}  ${path.basename(tarball)}\n`)
  const upload = gh("release", "upload", `v${version}`, file, "--clobber")
  if (upload.code !== 0) fail(`cannot upload SHA512SUMS for v${version}: ${upload.stderr.trim()}`)
  const edit = gh("release", "edit", `v${version}`, "--draft=false", "--prerelease", "--latest=false")
  if (edit.code !== 0) fail(`cannot finalize GitHub release v${version}: ${edit.stderr.trim()}`)
  const after = releaseState(version)
  if (after.isDraft !== false || after.isPrerelease !== true) fail(`GitHub release v${version} is not a published prerelease: ${JSON.stringify(after)}`)
  console.log(`finalized ${PACKAGE}@${version}`)
}

async function recover(version: string): Promise<void> {
  requireTrustedRef()
  requireStable(version)
  const source = trustedSource(version)
  const state = releaseState(version)
  if (state.state === "missing") {
    fail(`tag v${version} exists without a GitHub release; the exact tarball was never recorded. Do not rebuild or republish it; fix forward with a new release-bearing commit`)
  }
  const tarball = findTarball(version, source, true, false)
  verifyPack(tarball)
  await publishExact(version, source, tarball)
  finalize(version)
}

function planPromotion(version: string): { action: "promote" | "already"; next?: string } {
  requireTrustedRef()
  requireStable(version)
  const source = trustedSource(version)
  requirePublished(version, source)
  const tags = distTags()
  // A repeated promotion repairs metadata even when next advanced afterwards.
  if (tags.latest && compare(version, tags.latest) === 0) return { action: "already", next: tags.next }
  if (tags.next && lt(version, tags.next)) fail(`${version} is older than next ${tags.next}; promote the newest candidate`)
  if (tags.latest && !gt(version, tags.latest)) fail(`${version} is lower than latest ${tags.latest}; refusing to downgrade`)
  if (tags.next !== version) fail(`registry next is ${tags.next ?? "<unset>"}, not ${version}; promote the current candidate`)
  const state = releaseState(version)
  if (state.state === "missing") fail(`GitHub release v${version} is missing; refusing to move latest`)
  if (state.isDraft !== false || state.isPrerelease !== true) fail(`GitHub release v${version} is not a finalized candidate; refusing to move latest`)
  return { action: "promote", next: tags.next }
}

function verifyPromotion(version: string, expectedNext: string): void {
  requireTrustedRef()
  requireStable(version)
  const tags = distTags()
  if (tags.latest !== version) fail(`registry latest is ${tags.latest ?? "<unset>"}, not ${version}`)
  // The move keeps next unchanged. A newer candidate may have advanced next
  // after an earlier authorized move; metadata-only reruns repair that safely.
  if (tags.next && lt(tags.next, version)) fail(`registry next ${tags.next} is older than ${version}; refusing to rewind it`)
  if (expectedNext !== "" && tags.next !== expectedNext && !(tags.next && gt(tags.next, expectedNext))) {
    fail(`registry next is ${tags.next ?? "<unset>"}, not ${expectedNext}`)
  }
  // Metadata is part of the same idempotent step: rerunning after the move
  // repairs it, and any unreadable release fails the run.
  stabilizeRelease(version)
  console.log(`Promoted ${PACKAGE}@${version} to latest; next stays at ${tags.next ?? "<unset>"}.`)
}

export function checkNpm(version: string): void {
  if (!satisfies(version, ">=11.21 <12 || >=12.2")) fail(`npm ${version} cannot perform OIDC dist-tag operations; use 11.21+ on 11.x or 12.2+ on 12.x`)
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2)
  const flag = (name: string) => {
    const index = rest.indexOf(`--${name}`)
    return index >= 0 ? rest[index + 1] : undefined
  }
  const version = flag("version") ?? rest.find((value) => !value.startsWith("--"))
  switch (command) {
    case "sync":
      return syncVersion(need(version))
    case "publish":
      return publishCandidate(need(version))
    case "recover":
      return recover(need(version))
    case "finalize":
      return finalize(need(version))
    case "plan-promotion": {
      console.log(JSON.stringify(planPromotion(need(version))))
      return
    }
    case "check-tags":
      return verifyPromotion(need(flag("version") ?? rest[0]), flag("next") ?? rest[1] ?? "")
    case "check-npm":
      return checkNpm(need(flag("version") ?? rest[0]))
    default:
      fail("usage: release.ts sync|publish|recover|finalize|plan-promotion|check-tags|check-npm")
  }
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
