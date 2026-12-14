#!/usr/bin/env bun
/**
 * Flowgraph release glue around semantic-release.
 *
 * semantic-release owns version allocation, commit analysis, notes, the tag and
 * the GitHub release (see .releaserc.json). This file keeps only what it cannot:
 * syncing Flowgraph's extra version files, publishing the exact verified
 * tarball, bounded registry visibility reads and explicit promotion checks.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compare, gt, lt, prerelease, valid } from "semver"

const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.FLOWGRAPH_RELEASE_ROOT ? path.resolve(process.env.FLOWGRAPH_RELEASE_ROOT) : path.resolve(here, "..")
const releaseDir = path.join(root, ".release")

type CommandResult = { code: number; stdout: string; stderr: string }
export type RegistryState = "found" | "missing" | "error"
export type PublishDecision = "publish" | "existing" | "pending" | "error"
type PromotionDecision = "promote" | "current" | "downgrade" | "stale" | "invalid"

function run(command: string, args: string[]): CommandResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      stdio: ["ignore", "pipe", "pipe"],
    })
    return { code: 0, stdout: typeof stdout === "string" ? stdout : "", stderr: "" }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    return {
      code: failure.status ?? 1,
      stdout: failure.stdout?.toString() ?? "",
      stderr: failure.stderr?.toString() ?? failure.message ?? `${command} failed`,
    }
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

export function versionProblem(input: { version: string; latest?: string; next?: string }): string | undefined {
  if (!valid(input.version) || prerelease(input.version)) return `${input.version} is not an exact stable SemVer version`
  if (input.next && lt(input.version, input.next)) {
    return `${input.version} is lower than the current next tag ${input.next}; refusing to move next backwards`
  }
  if (input.latest && !gt(input.version, input.latest)) return `${input.version} must be newer than latest ${input.latest}`
  return undefined
}

export function promotionDecision(input: { version: string; latest?: string; next?: string }): PromotionDecision {
  if (!valid(input.version) || prerelease(input.version)) return "invalid"
  if (input.next && lt(input.version, input.next)) return "stale"
  if (!input.latest) return "promote"
  const compared = compare(input.version, input.latest)
  return compared > 0 ? "promote" : compared === 0 ? "current" : "downgrade"
}

/** Keep every packaged and runtime version in step with semantic-release. */
export function syncVersion(version: string, options: { root?: string; source?: string } = {}): void {
  if (!valid(version) || prerelease(version)) throw new Error(`refusing to write non-stable SemVer version: ${version}`)
  const directory = options.root ?? root
  const source = options.source ?? sourceSha()
  const read = (relative: string) => JSON.parse(readFileSync(path.join(directory, relative), "utf8")) as Record<string, unknown>
  const write = (relative: string, value: unknown) =>
    writeFileSync(path.join(directory, relative), `${JSON.stringify(value, null, 2)}\n`)

  const packageJson = read("package.json")
  packageJson.version = version
  packageJson.gitHead = source
  write("package.json", packageJson)

  const plugin = read("plugin.json")
  plugin.version = version
  write("plugin.json", plugin)

  const marketplace = read(".agents/plugins/marketplace.json") as {
    plugins?: Array<{ name?: string; source?: { version?: string } }>
  }
  const entry = marketplace.plugins?.find((pluginEntry) => pluginEntry.name === "flowgraph")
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

function sourceSha(): string {
  const result = git("rev-parse", "HEAD")
  if (result.code !== 0) fail(`cannot resolve the source commit: ${result.stderr.trim()}`)
  return result.stdout.trim()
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

function findTarball(version: string, download: boolean): string {
  const matching = () => {
    if (!existsSync(releaseDir)) return []
    return readdirSync(releaseDir)
      .filter((name) => name.endsWith(".tgz") && !name.startsWith("._"))
      .map((name) => path.join(releaseDir, name))
      .filter((file) => tarballIdentity(file).version === version)
  }
  const local = matching()
  if (local.length === 1) return local[0]!
  if (local.length > 1) fail(`multiple packed tarballs for ${version} in ${releaseDir}`)
  if (!download) fail(`no packed tarball for ${version} in ${releaseDir}`)
  mkdirSync(releaseDir, { recursive: true })
  const result = gh("release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", releaseDir, "--clobber")
  if (result.code !== 0) fail(`cannot download the tested tarball for v${version}: ${result.stderr.trim()}`)
  const downloaded = matching()
  if (downloaded.length !== 1) fail(`expected one tested tarball for v${version}, found ${downloaded.length}`)
  return downloaded[0]!
}

function tagSource(tag: string): string {
  const result = git("rev-list", "-n", "1", `refs/tags/${tag}`)
  return result.code === 0 ? result.stdout.trim() : ""
}

function isAncestor(sha: string, ref: string): boolean {
  return git("merge-base", "--is-ancestor", sha, ref).code === 0
}

function checkTarball(tarball: string, version: string, source: string, requireSource: boolean): void {
  const packed = tarballIdentity(tarball)
  if (packed.version !== version) fail(`tested tarball records ${packed.version ?? "no version"}, not ${version}`)
  // Historical tarballs predate the gitHead field; the immutable tag, the
  // registry gitHead and the tarball integrity anchor those releases instead.
  if (requireSource && packed.gitHead !== source) fail(`tested tarball records ${packed.gitHead ?? "no source"}, not ${source}`)
  if (!requireSource && packed.gitHead && packed.gitHead !== source) {
    fail(`tested tarball records ${packed.gitHead}, not ${source}`)
  }
}

async function waitForIdentity(
  version: string,
  source: string,
  integrity: string,
  accepted: boolean,
): Promise<"verified" | "pending" | "error"> {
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
    if (outcome !== "pending") return outcome === "existing" ? "verified" : "error"
    if (attempt === 6) return "pending"
    // npm can accept a publish before its metadata is visible; acceptance is
    // not availability, and an accepted version is never republished.
    await new Promise((resolve) => setTimeout(resolve, 5_000))
  }
}

async function publishExact(version: string, source: string, tarball: string): Promise<void> {
  const integrity = tarballIntegrity(tarball)
  const before = publishOutcome({ lookup: published(version).state, accepted: false, source, integrity })
  if (before === "error") fail(`${PACKAGE}@${version} exists with a different source or bytes, or the registry is unavailable`)
  if (before === "existing") {
    console.log(`${PACKAGE}@${version} is already published from ${source}`)
    return
  }

  const tags = distTags()
  const problem = versionProblem({ version, latest: tags.latest, next: tags.next })
  if (problem) fail(problem)

  const result = npm("publish", tarball, "--tag", "next", "--provenance", "--access", "public", "--ignore-scripts")
  if (result.code !== 0) {
    process.stderr.write(`${result.stdout}${result.stderr}`)
    process.stderr.write(`npm publish exited ${result.code}; checking whether npm accepted it\n`)
  }

  const outcome = await waitForIdentity(version, source, integrity, result.code === 0)
  if (outcome === "error") fail(`npm did not confirm ${PACKAGE}@${version} from ${source}; publication is unresolved`)
  if (outcome === "pending") {
    console.log(`${PACKAGE}@${version} was accepted by npm but is not visible yet; do not republish it`)
    return
  }
  if (distTags().latest !== tags.latest) fail("latest moved during candidate publication")
  console.log(`next=${version}`)
}

async function publishCandidate(version: string): Promise<void> {
  requireStable(version)
  const source = sourceSha()
  const tarball = findTarball(version, false)
  checkTarball(tarball, version, source, true)
  const verified = run("node", [path.join(here, "verify-pack.mjs"), "--tarball", tarball])
  if (verified.code !== 0) {
    process.stderr.write(`${verified.stdout}${verified.stderr}`)
    fail("the packed artifact failed verify:pack; refusing to publish it")
  }
  await publishExact(version, source, tarball)
}

async function recover(version: string): Promise<void> {
  requireStable(version)
  const tag = `v${version}`
  const source = tagSource(tag)
  if (!source) fail(`tag ${tag} is missing; refusing to recover`)
  if (!isAncestor(source, "origin/main")) fail(`tag ${tag} is not on main history; refusing to recover`)
  const tarball = findTarball(version, true)
  checkTarball(tarball, version, source, false)
  await publishExact(version, source, tarball)
  finalize(version)
}

/** Never turn an already-published stable release back into a candidate. */
export function finalizeProblem(release: { isDraft?: boolean; isPrerelease?: boolean }): string | undefined {
  if (release.isDraft === false && release.isPrerelease === false) {
    return "the GitHub release is already stable; refusing to change a published release"
  }
  return undefined
}

function finalize(version: string): void {
  requireStable(version)
  // The GitHub plugin already attached the tarball; add the checksum file and
  // publish the draft without ever making it the GitHub Latest release.
  const view = gh("release", "view", `v${version}`, "--json", "isDraft,isPrerelease")
  if (view.code !== 0) fail(`cannot inspect GitHub release v${version}: ${view.stderr.trim()}`)
  const problem = finalizeProblem(JSON.parse(view.stdout) as { isDraft?: boolean; isPrerelease?: boolean })
  if (problem) fail(`v${version}: ${problem}`)
  const tarball = findTarball(version, true)
  if (tarballIdentity(tarball).version !== version) fail(`tested tarball does not record version ${version}`)
  const file = path.join(releaseDir, "SHA512SUMS")
  writeFileSync(file, `${createHash("sha512").update(readFileSync(tarball)).digest("hex")}  ${path.basename(tarball)}\n`)
  const upload = gh("release", "upload", `v${version}`, file, "--clobber")
  if (upload.code !== 0) fail(`cannot upload SHA512SUMS for v${version}: ${upload.stderr.trim()}`)
  const edit = gh("release", "edit", `v${version}`, "--draft=false", "--prerelease", "--latest=false")
  if (edit.code !== 0) fail(`cannot finalize GitHub release v${version}: ${edit.stderr.trim()}`)
}

function promotionCheck(version: string): "promote" | "current" {
  requireStable(version)
  const tag = `v${version}`
  const source = tagSource(tag)
  if (!source) fail(`release tag ${tag} is missing; refusing to promote`)
  if (!isAncestor(source, "origin/main")) fail(`release tag ${tag} is not on main history; refusing to promote`)

  const current = published(version)
  if (current.state === "missing") fail(`${PACKAGE}@${version} is not published`)
  if (current.state === "error") fail(`npm version lookup failed for ${PACKAGE}@${version}`)
  if (!current.gitHead || !current.integrity) fail(`cannot verify the registry identity of ${PACKAGE}@${version}`)

  const tarball = findTarball(version, true)
  checkTarball(tarball, version, source, false)
  if (current.gitHead !== source) fail(`registry gitHead ${current.gitHead} does not match tag ${tag}`)
  if (current.integrity !== tarballIntegrity(tarball)) fail(`registry integrity of ${PACKAGE}@${version} does not match the recorded tarball`)

  const tags = distTags()
  const decision = promotionDecision({ version, latest: tags.latest, next: tags.next })
  if (decision === "invalid") fail(`${version} is not a stable SemVer version`)
  if (decision === "downgrade") fail(`${version} is lower than latest ${tags.latest}; refusing to downgrade`)
  if (decision === "stale") fail(`${version} is older than next ${tags.next}; promote the newest candidate`)
  return decision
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
      const decision = promotionCheck(need(version))
      console.log(JSON.stringify({ action: decision === "promote" ? "promote" : "already" }))
      return
    }
    case "dist-tags":
      console.log(JSON.stringify(distTags()))
      return
    case "registry-info": {
      const current = published(need(version))
      if (current.state === "error") fail(`npm version lookup failed for ${PACKAGE}@${need(version)}`)
      console.log(JSON.stringify(
        current.state === "found"
          ? { published: true, gitHead: current.gitHead || null, integrity: current.integrity || null }
          : { published: false },
      ))
      return
    }
    case "tarball-integrity":
      console.log(tarballIntegrity(need(flag("tarball"))))
      return
    case "check-tags": {
      const tags = distTags()
      const expected = (value: string) => (value === "none" ? undefined : value)
      if (tags.latest !== expected(need(flag("latest"))) || tags.next !== expected(need(flag("next")))) {
        fail(`registry tags latest=${tags.latest ?? "<unset>"} next=${tags.next ?? "<unset>"} do not match the promotion result`)
      }
      return
    }
    case "check-npm":
      return checkNpm(need(flag("version")))
    default:
      fail(
        "usage: release.ts sync|publish|recover|finalize|plan-promotion|dist-tags|registry-info|tarball-integrity|check-tags|check-npm",
      )
  }
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
