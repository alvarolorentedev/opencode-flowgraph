#!/usr/bin/env bun
/**
 * Flowgraph release glue around semantic-release.
 *
 * semantic-release owns version allocation, commit analysis, notes, the tag and
 * the GitHub release (see .releaserc.json). This file keeps only what the
 * plugins cannot: syncing Flowgraph's extra version files, proving and
 * publishing the exact packed tarball, bounded registry visibility reads,
 * recovery and explicit promotion checks.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compare, gt, lt, prerelease, valid } from "semver"

const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.FLOWGRAPH_RELEASE_ROOT ? path.resolve(process.env.FLOWGRAPH_RELEASE_ROOT) : path.resolve(here, "..")
const releaseDir = path.join(root, ".release")
const MARKER = /<!-- release-attempt: ([a-z]+) -->/u

type CommandResult = { code: number; stdout: string; stderr: string }
export type RegistryState = "found" | "missing" | "error"
export type PublishDecision = "publish" | "existing" | "pending" | "error"
export type AttemptStatus = "attempting" | "accepted" | "published" | "failed"
type PromotionDecision = "promote" | "current" | "downgrade" | "stale" | "invalid"

function run(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", timeout: 180_000 })
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr || result.error?.message || `${command} failed`,
  }
}
const npm = (...args: string[]) => run(process.env.FLOWGRAPH_NPM ?? "npm", args)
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

/** Reuse a published version only when it carries the same source and bytes. */
export function publishOutcome(input: {
  lookup: RegistryState
  accepted: boolean
  source: string
  gitHead?: string
  integrity: string
  publishedIntegrity?: string
}): PublishDecision {
  if (input.lookup === "error") return "error"
  if (input.lookup === "missing") return input.accepted ? "pending" : "publish"
  if (input.gitHead !== input.source || input.publishedIntegrity !== input.integrity) return "error"
  return "existing"
}

/** A recorded attempt prevents a rerun from republishing accepted bytes. */
export function recoveryDecision(input: { state: RegistryState; status?: AttemptStatus }): "existing" | "publish" | "blocked" | "error" {
  if (input.state === "error") return "error"
  if (input.state === "found") return "existing"
  return input.status && input.status !== "failed" ? "blocked" : "publish"
}

export function versionProblem(input: { version: string; latest?: string; next?: string }): string | undefined {
  if (!valid(input.version) || prerelease(input.version)) return `${input.version} is not an exact stable SemVer version`
  if (input.next && lt(input.version, input.next)) return `${input.version} is lower than the current next tag ${input.next}; refusing to move next backwards`
  if (input.latest && !gt(input.version, input.latest)) return `${input.version} must be newer than latest ${input.latest}`
  return undefined
}

export function promotionDecision(input: { version: string; latest?: string; next?: string }): PromotionDecision {
  if (!valid(input.version) || prerelease(input.version)) return "invalid"
  // A repeated promotion repairs metadata even when next advanced afterwards.
  if (input.latest && compare(input.version, input.latest) === 0) return "current"
  if (input.next && lt(input.version, input.next)) return "stale"
  if (!input.latest) return "promote"
  return compare(input.version, input.latest) > 0 ? "promote" : "downgrade"
}

/** Keep every packaged and runtime version in step with semantic-release. */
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
  const marketplace = read(".agents/plugins/marketplace.json") as { plugins?: Array<{ name?: string; source?: { version?: string } }> }
  const entry = marketplace.plugins?.find((item) => item.name === "flowgraph")
  if (!entry?.source) throw new Error("marketplace.json has no flowgraph plugin entry")
  entry.source.version = version
  write(".agents/plugins/marketplace.json", marketplace)
  const runtimeFile = path.join(directory, "src/version.ts")
  const runtime = readFileSync(runtimeFile, "utf8")
  if (!/PLUGIN_VERSION = "[^"]+"/u.test(runtime)) throw new Error("src/version.ts has no PLUGIN_VERSION export")
  writeFileSync(runtimeFile, runtime.replace(/PLUGIN_VERSION = "[^"]+"/u, `PLUGIN_VERSION = "${version}"`))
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
function checkTarball(tarball: string, version: string, source: string, strict: boolean): void {
  const packed = tarballIdentity(tarball)
  if (packed.version !== version) fail(`tested tarball records ${packed.version ?? "no version"}, not ${version}`)
  // Tarballs from before the semantic-release migration predate gitHead; the
  // registry gitHead, tag and integrity anchor those instead.
  if ((strict || packed.gitHead) && packed.gitHead !== source) fail(`tested tarball records ${packed.gitHead ?? "no source"}, not ${source}`)
}
function findTarball(version: string, source: string, download: boolean, strict: boolean): string {
  const matching = () => {
    if (!existsSync(releaseDir)) return []
    return readdirSync(releaseDir)
      .filter((name) => name.endsWith(".tgz") && !name.startsWith("._"))
      .map((name) => path.join(releaseDir, name))
      .filter((file) => tarballIdentity(file).version === version)
  }
  const local = matching()
  if (local.length === 1) return checkTarball(local[0]!, version, source, strict), local[0]!
  if (local.length > 1) fail(`multiple packed tarballs for ${version} in ${releaseDir}`)
  if (!download) fail(`no packed tarball for ${version} in ${releaseDir}`)
  mkdirSync(releaseDir, { recursive: true })
  const result = gh("release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", releaseDir, "--clobber")
  if (result.code !== 0) fail(`cannot download the tested tarball for v${version}: ${result.stderr.trim()}`)
  const downloaded = matching()
  if (downloaded.length !== 1) fail(`expected one tested tarball for v${version}, found ${downloaded.length}`)
  checkTarball(downloaded[0]!, version, source, strict)
  return downloaded[0]!
}
function tagSource(tag: string): string {
  const result = git("rev-list", "-n", "1", `refs/tags/${tag}`)
  return result.code === 0 ? result.stdout.trim() : ""
}
function verifyPack(tarball: string): void {
  const result = run("node", [path.join(here, "verify-pack.mjs"), "--tarball", tarball])
  if (result.code !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`)
    fail("the exact tarball failed verify:pack; refusing to publish it")
  }
}
function releaseBody(tag: string): string {
  const result = gh("release", "view", tag, "--json", "body", "--jq", ".body")
  if (result.code !== 0) fail(`cannot read GitHub release ${tag}: ${result.stderr.trim()}`)
  return result.stdout
}
function attemptStatus(tag: string): AttemptStatus | undefined {
  return releaseBody(tag).match(MARKER)?.[1] as AttemptStatus | undefined
}
function recordAttempt(version: string, status: AttemptStatus): void {
  const tag = `v${version}`
  const body = releaseBody(tag).replace(MARKER, "").trimEnd()
  const result = gh("release", "edit", tag, "--notes", `${body}\n\n<!-- release-attempt: ${status} -->`)
  if (result.code !== 0) fail(`cannot record the publication attempt for ${tag}: ${result.stderr.trim()}`)
}

async function waitForIdentity(version: string, source: string, integrity: string, accepted: boolean): Promise<"verified" | "pending" | "error"> {
  for (let attempt = 0; ; attempt += 1) {
    const current = published(version)
    const outcome = publishOutcome({
      lookup: current.state,
      accepted,
      source,
      gitHead: current.gitHead,
      integrity,
      publishedIntegrity: current.integrity,
    })
    if (outcome === "existing") return "verified"
    if (outcome !== "pending") return "error"
    if (attempt === 6) return "pending"
    // npm can accept a publish before its metadata is visible; acceptance is
    // not availability, and an accepted version is never republished.
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

async function publishExact(version: string, source: string, tarball: string): Promise<void> {
  const integrity = tarballIntegrity(tarball)
  const current = published(version)
  const resume = recoveryDecision({ state: current.state, status: attemptStatus(`v${version}`) })
  if (resume === "error") fail(`npm version lookup failed for ${PACKAGE}@${version}; refusing to publish`)
  if (resume === "blocked") fail(`${PACKAGE}@${version} publication was already attempted; refusing to republish it`)
  if (resume === "existing") {
    if (current.gitHead !== source || current.integrity !== integrity) fail(`${PACKAGE}@${version} exists with a different source or bytes`)
    console.log(`${PACKAGE}@${version} is already published from ${source}`)
    return
  }
  const tags = distTags()
  const problem = versionProblem({ version, latest: tags.latest, next: tags.next })
  if (problem) fail(problem)
  // Record the attempt before invoking npm. An interruption after this point is
  // ambiguous, and an ambiguous version is never published again.
  recordAttempt(version, "attempting")
  const result = npm("publish", tarball, "--tag", "next", "--provenance", "--access", "public", "--ignore-scripts")
  if (result.code !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`)
    process.stderr.write(`npm publish exited ${result.code}; checking whether npm accepted it\n`)
  }
  const outcome = await waitForIdentity(version, source, integrity, result.code === 0)
  if (outcome === "error") {
    if (result.code !== 0 && published(version).state === "missing") recordAttempt(version, "failed")
    fail(`npm did not confirm ${PACKAGE}@${version} from ${source}; publication is unresolved`)
  }
  recordAttempt(version, outcome === "pending" ? "accepted" : "published")
  const after = distTags()
  if (after.latest !== tags.latest) fail("latest moved during candidate publication")
  console.log(
    outcome === "pending"
      ? `${PACKAGE}@${version} was accepted by npm but is not visible yet; do not republish it`
      : `next=${version}`,
  )
}

async function publishCandidate(version: string): Promise<void> {
  requireStable(version)
  const source = sourceSha()
  const tarball = findTarball(version, source, false, true)
  verifyPack(tarball)
  await publishExact(version, source, tarball)
}
async function recover(version: string): Promise<void> {
  requireTrustedRef()
  requireStable(version)
  const tag = `v${version}`
  const source = tagSource(tag)
  if (!source) fail(`tag ${tag} is missing; refusing to recover`)
  if (git("merge-base", "--is-ancestor", source, "origin/main").code !== 0) fail(`tag ${tag} is not on main history; refusing to recover`)
  const tarball = findTarball(version, source, true, false)
  verifyPack(tarball)
  await publishExact(version, source, tarball)
  finalize(version)
}

/** Never turn an already-published stable release back into a candidate. */
export function finalizeProblem(release: { isDraft?: boolean; isPrerelease?: boolean }): string | undefined {
  if (release.isDraft === false && release.isPrerelease === false) return "the GitHub release is already stable"
  return undefined
}
function releaseState(version: string): { isDraft?: boolean; isPrerelease?: boolean } {
  const view = gh("release", "view", `v${version}`, "--json", "isDraft,isPrerelease")
  if (view.code !== 0) fail(`cannot inspect GitHub release v${version}: ${view.stderr.trim()}`)
  return JSON.parse(view.stdout) as { isDraft?: boolean; isPrerelease?: boolean }
}
function finalize(version: string): void {
  requireStable(version)
  const problem = finalizeProblem(releaseState(version))
  if (problem) {
    console.log(`v${version}: ${problem}; leaving it unchanged`)
    return
  }
  const tarball = findTarball(version, tagSource(`v${version}`), true, false)
  const file = path.join(releaseDir, "SHA512SUMS")
  writeFileSync(file, `${createHash("sha512").update(readFileSync(tarball)).digest("hex")}  ${path.basename(tarball)}\n`)
  const upload = gh("release", "upload", `v${version}`, file, "--clobber")
  if (upload.code !== 0) fail(`cannot upload SHA512SUMS for v${version}: ${upload.stderr.trim()}`)
  const edit = gh("release", "edit", `v${version}`, "--draft=false", "--prerelease", "--latest=false")
  if (edit.code !== 0) fail(`cannot finalize GitHub release v${version}: ${edit.stderr.trim()}`)
  const state = releaseState(version)
  if (state.isDraft !== false || state.isPrerelease !== true) fail(`GitHub release v${version} is not a published prerelease: ${JSON.stringify(state)}`)
}

function promotionCheck(version: string): { action: "promote" | "already"; next?: string } {
  requireTrustedRef()
  requireStable(version)
  const tag = `v${version}`
  const source = tagSource(tag)
  if (!source) fail(`release tag ${tag} is missing; refusing to promote`)
  if (git("merge-base", "--is-ancestor", source, "origin/main").code !== 0) fail(`release tag ${tag} is not on main history; refusing to promote`)
  const current = published(version)
  if (current.state === "missing") fail(`${PACKAGE}@${version} is not published`)
  if (current.state === "error") fail(`npm version lookup failed for ${PACKAGE}@${version}`)
  if (!current.gitHead || !current.integrity) fail(`cannot verify the registry identity of ${PACKAGE}@${version}`)
  const tarball = findTarball(version, source, true, false)
  if (current.gitHead !== source) fail(`registry gitHead ${current.gitHead} does not match tag ${tag}`)
  if (current.integrity !== tarballIntegrity(tarball)) fail(`registry integrity of ${PACKAGE}@${version} does not match the recorded tarball`)
  const tags = distTags()
  const decision = promotionDecision({ version, latest: tags.latest, next: tags.next })
  if (decision === "invalid") fail(`${version} is not a stable SemVer version`)
  if (decision === "downgrade") fail(`${version} is lower than latest ${tags.latest}; refusing to downgrade`)
  if (decision === "stale") fail(`${version} is older than next ${tags.next}; promote the newest candidate`)
  return { action: decision === "promote" ? "promote" : "already", next: tags.next }
}

/** Fail closed unless the promoted release ends up stable, not draft or prerelease. */
function stabilizeRelease(version: string): void {
  let state = releaseState(version)
  if (state.isDraft !== false || state.isPrerelease !== false) {
    const edit = gh("release", "edit", `v${version}`, "--draft=false", "--prerelease=false")
    if (edit.code !== 0) fail(`cannot mark GitHub release v${version} stable: ${edit.stderr.trim()}`)
    state = releaseState(version)
  }
  if (state.isDraft !== false || state.isPrerelease !== false) fail(`GitHub release v${version} is still draft/prerelease: ${JSON.stringify(state)}`)
}
function verifyPromotion(version: string, expectedNext: string): void {
  requireStable(version)
  const tags = distTags()
  if (tags.latest !== version) fail(`registry latest is ${tags.latest ?? "<unset>"}, not ${version}`)
  const next = expectedNext === "" ? undefined : expectedNext
  if (tags.next !== next) fail(`registry next is ${tags.next ?? "<unset>"}, not ${next ?? "<unset>"}`)
  // Promotion metadata is part of the same idempotent step: rerunning after
  // the tag move repairs it, and an unreadable release fails the run.
  stabilizeRelease(version)
  console.log(`Promoted ${PACKAGE}@${version} to latest; next stays at ${next ?? "<unset>"}.`)
}
function checkNpm(version: string): void {
  const [major, minor] = version.split(".").map(Number)
  const supported = major === 11 ? Number(minor) >= 21 : major === 12 ? Number(minor) >= 2 : Number(major) > 12
  if (!supported) fail(`npm ${version} cannot perform OIDC dist-tag operations; use 11.21+ or 12.2+`)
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
      const plan = promotionCheck(need(version))
      console.log(JSON.stringify(plan))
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
