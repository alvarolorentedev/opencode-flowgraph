#!/usr/bin/env bun
/**
 * Minimal Flowgraph glue around semantic-release.
 *
 * semantic-release owns version selection, commit analysis, release notes,
 * tags and the GitHub release. This file only syncs Flowgraph's version files,
 * publishes the exact packed tarball, and enforces explicit-promotion identity.
 */
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compare, gt, lt, prerelease, valid } from "semver"

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const root = process.env.FLOWGRAPH_RELEASE_ROOT ? path.resolve(process.env.FLOWGRAPH_RELEASE_ROOT) : scriptRoot
const PACKAGE = "@alvarolorentedev/opencode-flowgraph"
const RELEASE_DIR = path.join(root, ".release")

export type RegistryState = "found" | "missing" | "error"
export type PublishDecision = "publish" | "existing" | "error"
export type VisibilityOutcome = "verified" | "pending" | "error"
export type PromotionDecision = "promote" | "current" | "downgrade" | "stale" | "invalid"
export type IdentityDecision = "match" | "mismatch" | "unverified"

interface CommandResult {
  code: number
  stdout: string
  stderr: string
}

interface PublishedVersion {
  state: RegistryState
  gitHead: string
  integrity: string
}

export function registryState(result: Pick<CommandResult, "code" | "stdout" | "stderr">): RegistryState {
  if (result.code === 0) return "found"
  return /\bE404\b|404 Not Found|is not in this registry/iu.test(`${result.stdout}\n${result.stderr}`) ? "missing" : "error"
}

/** Reuse an existing version only when it carries the same source and bytes. */
export function publishDecision(input: {
  lookup: RegistryState
  source: string
  gitHead?: string
  integrity: string
  publishedIntegrity?: string
}): PublishDecision {
  if (input.lookup === "error") return "error"
  if (input.lookup === "missing") return "publish"
  if (input.gitHead !== input.source || input.publishedIntegrity !== input.integrity) return "error"
  return "existing"
}

/** npm can accept a publish before its metadata is visible; acceptance is not availability. */
export function visibilityOutcome(input: {
  lookup: RegistryState
  accepted: boolean
  source: string
  gitHead?: string
  integrity: string
  publishedIntegrity?: string
}): VisibilityOutcome {
  if (input.lookup === "found") return publishDecision(input) === "existing" ? "verified" : "error"
  if (input.lookup === "error") return "error"
  return input.accepted ? "pending" : "error"
}

export function candidateVersionProblem(input: { version: string; latest?: string; next?: string }): string | undefined {
  if (!valid(input.version) || prerelease(input.version)) return `${input.version} is not an exact stable SemVer version`
  if (input.next && lt(input.version, input.next)) {
    return `${input.version} is lower than the current next tag ${input.next}; refusing to move next backwards`
  }
  if (input.latest && !gt(input.version, input.latest)) {
    return `${input.version} must be newer than latest ${input.latest}`
  }
  return undefined
}

export function promotionDecision(input: { version: string; latest?: string; next?: string }): PromotionDecision {
  if (!valid(input.version) || prerelease(input.version)) return "invalid"
  if (input.next && lt(input.version, input.next)) return "stale"
  if (!input.latest) return "promote"
  const compared = compare(input.version, input.latest)
  if (compared > 0) return "promote"
  return compared === 0 ? "current" : "downgrade"
}

export function identityDecision(input: {
  tagSource?: string
  registryGitHead?: string
  registryIntegrity?: string
  artifactIntegrity?: string
}): IdentityDecision {
  if (!input.tagSource || !input.registryGitHead || !input.registryIntegrity || !input.artifactIntegrity) {
    return "unverified"
  }
  if (input.tagSource !== input.registryGitHead || input.registryIntegrity !== input.artifactIntegrity) {
    return "mismatch"
  }
  return "match"
}

function fail(message: string): never {
  process.stderr.write(`release: ${message}\n`)
  process.exit(1)
}

function run(command: string, args: string[], inherit = false): CommandResult {
  try {
    const stdout = execFileSync(command, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 180_000,
      stdio: inherit ? ["ignore", "inherit", "pipe"] : ["ignore", "pipe", "pipe"],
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

const npm = (args: string[], inherit = false) => run(process.env.FLOWGRAPH_NPM || "npm", args, inherit)
const git = (args: string[]) => run(process.env.FLOWGRAPH_GIT || "git", args)
const gh = (args: string[]) => run(process.env.FLOWGRAPH_GH || "gh", args)

function sourceSha(): string {
  const result = git(["rev-parse", "HEAD"])
  if (result.code !== 0) fail(`cannot resolve the source commit: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

function requireExactVersion(version: string): void {
  if (!valid(version) || prerelease(version)) fail(`expected an exact stable SemVer version, got "${version}"`)
}

function lookup(args: string[]): { state: RegistryState; value: string } {
  const result = npm(["view", ...args])
  return { state: registryState(result), value: result.stdout.trim() }
}

function publishedVersion(version: string): PublishedVersion {
  const result = npm(["view", `${PACKAGE}@${version}`, "--json"])
  if (result.code !== 0) return { state: registryState(result), gitHead: "", integrity: "" }
  const manifest = JSON.parse(result.stdout || "{}") as { gitHead?: string; dist?: { integrity?: string } }
  return { state: "found", gitHead: manifest.gitHead ?? "", integrity: manifest.dist?.integrity ?? "" }
}

function distTag(name: string): string {
  const result = lookup([PACKAGE, `dist-tags.${name}`])
  if (result.state === "found") return result.value
  if (result.state === "missing") return ""
  fail(`npm ${name} lookup failed for ${PACKAGE}: ${result.value}`)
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
    if (!existsSync(RELEASE_DIR)) return []
    return readdirSync(RELEASE_DIR)
      .filter((name) => name.endsWith(".tgz") && !name.startsWith("._"))
      .map((name) => path.join(RELEASE_DIR, name))
      .filter((file) => tarballIdentity(file).version === version)
  }
  const local = matching()
  if (local.length === 1) return local[0]!
  if (local.length > 1) fail(`multiple packed tarballs for ${version} in ${RELEASE_DIR}`)
  if (!download) fail(`no packed tarball for ${version} in ${RELEASE_DIR}`)
  mkdirSync(RELEASE_DIR, { recursive: true })
  const result = gh(["release", "download", `v${version}`, "--pattern", "*.tgz", "--dir", RELEASE_DIR, "--clobber"])
  if (result.code !== 0) fail(`cannot download the tested tarball for v${version}: ${result.stderr.trim()}`)
  const downloaded = matching()
  if (downloaded.length !== 1) fail(`expected one tested tarball for ${version}, found ${downloaded.length}`)
  return downloaded[0]!
}

function localTagSha(tag: string): string {
  const result = git(["rev-list", "-n", "1", `refs/tags/${tag}`])
  return result.code === 0 ? result.stdout.trim() : ""
}

function isAncestor(sha: string, ref: string): boolean {
  return git(["merge-base", "--is-ancestor", sha, ref]).code === 0
}

function writeChecksums(tarball: string): string {
  const file = path.join(RELEASE_DIR, "SHA512SUMS")
  writeFileSync(file, `${createHash("sha512").update(readFileSync(tarball)).digest("hex")}  ${path.basename(tarball)}\n`)
  return file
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

async function awaitPublished(version: string): Promise<PublishedVersion> {
  let result = publishedVersion(version)
  for (let attempt = 0; attempt < 6 && result.state === "missing"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    result = publishedVersion(version)
  }
  return result
}

async function publishTarball(version: string, source: string, tarball: string, integrity: string): Promise<void> {
  const existing = publishedVersion(version)
  const decision = publishDecision({
    lookup: existing.state,
    source,
    gitHead: existing.gitHead,
    integrity,
    publishedIntegrity: existing.integrity,
  })
  if (decision === "error") fail(`${PACKAGE}@${version} already exists with a different source or tarball; refusing to republish it`)
  if (decision === "existing") {
    console.log(`${PACKAGE}@${version} is already published from ${source}; skipping publication`)
    return
  }

  const latestBefore = distTag("latest")
  const problem = candidateVersionProblem({ version, latest: latestBefore, next: distTag("next") })
  if (problem) fail(problem)

  const published = npm(
    ["publish", tarball, "--tag", "next", "--provenance", "--access", "public", "--ignore-scripts"],
    true,
  )
  const accepted = published.code === 0
  if (!accepted) process.stderr.write(`npm publish exited ${published.code}; checking whether npm accepted it\n`)

  const visible = await awaitPublished(version)
  const outcome = visibilityOutcome({
    lookup: visible.state,
    accepted,
    source,
    gitHead: visible.gitHead,
    integrity,
    publishedIntegrity: visible.integrity,
  })
  if (outcome === "error") fail(`npm did not confirm ${PACKAGE}@${version} from ${source}; publication state is unresolved`)
  if (outcome === "pending") {
    console.log(`${PACKAGE}@${version} was accepted by npm but is not visible yet; pending=${version}`)
    return
  }
  if (distTag("latest") !== latestBefore) fail("latest moved during candidate publication")
  console.log(`next=${version}`)
}

async function publishCandidate(version: string): Promise<void> {
  requireExactVersion(version)
  const source = sourceSha()
  const tarball = findTarball(version, false)
  const packed = tarballIdentity(tarball)
  if (packed.version !== version) fail(`packed tarball records ${packed.version ?? "no version"}, not ${version}`)
  if (packed.gitHead !== source) fail(`packed tarball records ${packed.gitHead ?? "no source"}, not ${source}`)

  const verified = run("node", ["scripts/verify-pack.mjs", "--tarball", tarball], true)
  if (verified.code !== 0) fail("the packed artifact failed verify:pack; refusing to publish it")
  await publishTarball(version, source, tarball, tarballIntegrity(tarball))
}

async function recover(version: string): Promise<void> {
  requireExactVersion(version)
  const tag = `v${version}`
  const tagSource = localTagSha(tag)
  if (!tagSource) fail(`tag ${tag} is missing; refusing to recover`)
  if (!isAncestor(tagSource, "origin/main")) fail(`tag ${tag} is not on main history; refusing to recover`)

  const tarball = findTarball(version, true)
  const packed = tarballIdentity(tarball)
  if (packed.version !== version) fail(`tested tarball records ${packed.version ?? "no version"}, not ${version}`)
  // Historical tarballs predate the gitHead field; the tag, registry gitHead
  // and integrity remain the identity anchors when it is absent.
  if (packed.gitHead && packed.gitHead !== tagSource) fail(`tested tarball records ${packed.gitHead}, not tag ${tagSource}`)

  await publishTarball(version, tagSource, tarball, tarballIntegrity(tarball))
  finalize(version)
}

function finalize(version: string): void {
  requireExactVersion(version)
  const tarball = findTarball(version, true)
  const upload = gh(["release", "upload", `v${version}`, tarball, writeChecksums(tarball), "--clobber"])
  if (upload.code !== 0) fail(`cannot upload the tested tarball for v${version}: ${upload.stderr.trim()}`)
  const prereleaseFlag = distTag("latest") === version ? "--prerelease=false" : "--prerelease"
  const edit = gh(["release", "edit", `v${version}`, "--draft=false", prereleaseFlag, "--latest=false"])
  if (edit.code !== 0) fail(`cannot finalize GitHub release v${version}: ${edit.stderr.trim()}`)
}

function promoteCheck(version: string): void {
  requireExactVersion(version)
  const tag = `v${version}`
  const tagSource = localTagSha(tag)
  if (!tagSource) fail(`release tag ${tag} is missing; refusing to promote`)
  if (!isAncestor(tagSource, "origin/main")) fail(`release tag ${tag} is not on main history; refusing to promote`)

  const published = publishedVersion(version)
  if (published.state === "missing") fail(`${PACKAGE}@${version} is not published`)
  if (published.state === "error") fail(`npm version lookup failed for ${PACKAGE}@${version}`)

  const tarball = findTarball(version, true)
  const packed = tarballIdentity(tarball)
  if (packed.version !== version) fail(`recorded tarball records ${packed.version ?? "no version"}, not ${version}`)
  if (packed.gitHead && packed.gitHead !== tagSource) fail(`recorded tarball records ${packed.gitHead}, not tag ${tag}`)
  const identity = identityDecision({
    tagSource,
    registryGitHead: published.gitHead,
    registryIntegrity: published.integrity,
    artifactIntegrity: tarballIntegrity(tarball),
  })
  if (identity === "unverified") fail(`cannot verify the tag and registry identity for ${PACKAGE}@${version}`)
  if (identity === "mismatch") fail(`release tag ${tag}, source and tarball identity do not match`)

  const latest = distTag("latest")
  const next = distTag("next")
  const decision = promotionDecision({ version, latest, next })
  if (decision === "invalid") fail(`${version} is not a stable SemVer version`)
  if (decision === "downgrade") fail(`${version} is lower than latest ${latest}; refusing to downgrade`)
  if (decision === "stale") fail(`${version} is older than next ${next}; promote the newest candidate`)
  console.log(`decision=${decision}`)
  console.log(`next=${next}`)
}

function verifyPromotion(version: string, expectedNext: string): void {
  const latest = distTag("latest")
  if (latest !== version) fail(`latest is ${latest || "<unset>"}, not ${version}`)
  const next = distTag("next")
  if (next !== expectedNext) fail(`next moved from ${expectedNext || "<unset>"} to ${next || "<unset>"}; promotion must not change next`)
  console.log(`latest=${version}`)
  console.log(`next=${next || "<unset>"}`)
}

async function main(): Promise<void> {
  const [command, argument, extra] = process.argv.slice(2)
  if (command === "sync" && argument) return syncVersion(argument)
  if (command === "publish" && argument) return publishCandidate(argument)
  if (command === "recover" && argument) return recover(argument)
  if (command === "finalize" && argument) return finalize(argument)
  if (command === "promote-check" && argument) return promoteCheck(argument)
  if (command === "verify-promotion" && argument) return verifyPromotion(argument, extra ?? "")
  fail(
    "usage: release.ts sync <version> | publish <version> | recover <version> | finalize <version> | promote-check <version> | verify-promotion <version> <next>",
  )
}

const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
