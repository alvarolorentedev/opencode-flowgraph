#!/usr/bin/env bun
/**
 * Release decisions for the shared npm publication workflow group.
 *
 * Pure planning functions live here so the CI workflows and the tests use the
 * same rules. npm is the only external dependency; FLOWGRAPH_NPM points the
 * CLI at a fixture shim in tests.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

export const PACKAGE_NAME = "@alvarolorentedev/opencode-flowgraph"
export const VERSION_FILES = ["package.json", "plugin.json", ".agents/plugins/marketplace.json"] as const

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/

export type Bump = "patch" | "minor" | "major"

export interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

export function parseVersion(value: string): ParsedVersion | null {
  const match = SEMVER.exec(value.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  }
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left)
  const rightNumeric = /^\d+$/.test(right)
  if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right))
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0
  if (left.length === 0) return 1
  if (right.length === 0) return -1
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    if (left[index] === undefined) return -1
    if (right[index] === undefined) return 1
    const compared = compareIdentifier(left[index], right[index])
    if (compared !== 0) return compared
  }
  return 0
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (!a || !b) throw new Error(`Cannot compare invalid SemVer values: ${left}, ${right}`)
  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return Math.sign(a[key] - b[key])
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

export function incrementVersion(value: string, bump: Bump): string {
  const parsed = parseVersion(value)
  if (!parsed) throw new Error(`Cannot increment invalid SemVer value: ${value}`)
  if (bump === "major") return `${parsed.major + 1}.0.0`
  if (bump === "minor") return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

function maxVersion(values: string[]): string | null {
  let highest: string | null = null
  for (const value of values) {
    if (!parseVersion(value)) continue
    if (highest === null || compareVersions(value, highest) > 0) highest = value
  }
  return highest
}

export function parseReleaseBump(message: string): Bump | undefined {
  const match = /^Release-Bump:\s*(patch|minor|major)\s*$/m.exec(message)
  return match?.[1] as Bump | undefined
}

export function shouldSkipRelease(eventName: string, message: string | null | undefined): boolean {
  return eventName === "push" && /\[skip release\]/iu.test(message ?? "")
}

export function supportsDistTagOIDC(version: string): boolean {
  const parsed = parseVersion(version)
  if (!parsed) return false
  if (parsed.major === 11) return parsed.minor >= 21
  if (parsed.major === 12) return parsed.minor >= 2
  return parsed.major > 12
}

export interface ReleaseInput {
  packageVersion: string
  bump: Bump
  sourceSHA: string
  versions: string[]
  distTags: Record<string, string | undefined>
  /** Tag commits keyed by version (without the leading v). */
  tags?: Record<string, string>
  publishedGitHead?: string | null
}

export interface ReleasePlan {
  action: "publish" | "recover" | "fail"
  version: string | null
  /** True when the checked-out commit already carries the candidate version. */
  prepared: boolean
  createTag: boolean
  bump: Bump
  sourceSHA: string
  latestVersion: string | null
  nextVersion: string | null
  reason: string
}

export function planRelease(input: ReleaseInput): ReleasePlan {
  const { packageVersion, bump, sourceSHA, versions, distTags } = input
  const latestVersion = distTags.latest ?? null
  const nextVersion = distTags.next ?? null
  const fail = (reason: string): ReleasePlan => ({
    action: "fail",
    version: null,
    prepared: false,
    createTag: false,
    bump,
    sourceSHA,
    latestVersion,
    nextVersion,
    reason,
  })

  if (!parseVersion(packageVersion)) return fail(`Invalid package version: ${packageVersion}`)
  if (latestVersion && !parseVersion(latestVersion)) return fail(`Invalid latest dist-tag: ${latestVersion}`)
  if (nextVersion && !parseVersion(nextVersion)) return fail(`Invalid next dist-tag: ${nextVersion}`)

  const tags = input.tags ?? {}
  const published = versions.includes(packageVersion)
  const publishedGitHead = input.publishedGitHead || null
  const packageTagSHA = tags[packageVersion] ?? null
  const highestPublished = maxVersion(versions)

  // Main's package version normally equals the last release. npm does not
  // record gitHead for tarball publishes, so the release tag at this commit is
  // the durable identity when gitHead is absent.
  if (published && (publishedGitHead === sourceSHA || packageTagSHA === sourceSHA)) {
    if (latestVersion === packageVersion) {
      return fail(`Version ${packageVersion} is already latest; run promote.yml for metadata changes instead of the candidate workflow`)
    }
    if (packageTagSHA && packageTagSHA !== sourceSHA) {
      return fail(`Tag v${packageVersion} points to ${packageTagSHA}, not ${sourceSHA}; existing tags are immutable`)
    }
    return {
      action: "recover",
      version: packageVersion,
      prepared: true,
      createTag: !packageTagSHA,
      bump,
      sourceSHA,
      latestVersion,
      nextVersion,
      reason: packageTagSHA
        ? "Version is already published and tagged from this commit"
        : "Version is already published from this commit; finish the tag and release metadata",
    }
  }

  // A version above everything published was prepared by an earlier run (or a
  // maintainer) and only needs publishing. An unpublished tag at this commit
  // is the same case after a publish failure.
  const prepared =
    !published &&
    (packageTagSHA === sourceSHA ||
      (highestPublished ? compareVersions(packageVersion, highestPublished) > 0 : bump === "patch"))
  if (!published && packageTagSHA && packageTagSHA !== sourceSHA) {
    return fail(`Tag v${packageVersion} points to ${packageTagSHA}, not ${sourceSHA}; existing tags are immutable`)
  }

  const base = !highestPublished || compareVersions(packageVersion, highestPublished) >= 0 ? packageVersion : highestPublished
  const version = prepared ? packageVersion : incrementVersion(base, bump)

  if (versions.includes(version)) return fail(`Version ${version} is already published`)
  const candidateTagSHA = tags[version] ?? null
  if (candidateTagSHA && candidateTagSHA !== sourceSHA) {
    return fail(`Tag v${version} points to ${candidateTagSHA}, not ${sourceSHA}; existing tags are immutable`)
  }
  if (nextVersion && compareVersions(version, nextVersion) <= 0) {
    return fail(`Publishing ${version} would move next backwards from ${nextVersion}`)
  }
  if (latestVersion && compareVersions(version, latestVersion) <= 0) {
    return fail(`Candidate ${version} is not newer than latest ${latestVersion}`)
  }

  return {
    action: "publish",
    version,
    prepared: version === packageVersion,
    createTag: !candidateTagSHA,
    bump,
    sourceSHA,
    latestVersion,
    nextVersion,
    reason: prepared ? "Publish the prepared version from main" : `Allocate ${bump} candidate ${version}`,
  }
}

export interface PromotionInput {
  version: string
  ref: string
  latestVersion: string | null
  nextVersion: string | null
  published: boolean
  publishedGitHead: string | null
  tagSHA: string | null
  /** Version recorded by the tag's package metadata (null when unreadable). */
  tagVersion: string | null
  sourceOnMain: boolean
  releaseExists: boolean
  registryIntegrity: string | null
  artifactIntegrity: string | null
}

export interface PromotionPlan {
  action: "promote" | "already" | "fail"
  version: string
  latestVersion: string | null
  nextVersion: string | null
  reason: string
}

export function planPromotion(input: PromotionInput): PromotionPlan {
  const fail = (reason: string): PromotionPlan => ({
    action: "fail",
    version: input.version,
    latestVersion: input.latestVersion,
    nextVersion: input.nextVersion,
    reason,
  })
  const parsed = parseVersion(input.version)
  if (input.ref !== "refs/heads/main") return fail(`Promotion must run from refs/heads/main, got ${input.ref}`)
  if (!parsed || parsed.prerelease.length > 0) return fail(`Promotion requires an exact stable SemVer version, got ${input.version}`)
  if (!input.published) return fail(`Version ${input.version} is not published`)
  if (!input.tagSHA) return fail(`Release tag v${input.version} does not exist`)
  if (!input.sourceOnMain) return fail(`Release tag v${input.version} is not on main`)
  if (!input.tagVersion || input.tagVersion !== input.version) {
    return fail(`Tag v${input.version} records version ${input.tagVersion ?? "missing"}, not ${input.version}`)
  }
  if (!input.releaseExists) return fail(`GitHub release v${input.version} does not exist`)
  // npm omits gitHead for tarball publishes; when present it must corroborate
  // the tag, and integrity remains the required check either way.
  if (input.publishedGitHead && input.publishedGitHead !== input.tagSHA) {
    return fail(`Published gitHead ${input.publishedGitHead} does not match tag commit ${input.tagSHA}`)
  }
  if (!input.registryIntegrity || !input.artifactIntegrity || input.registryIntegrity !== input.artifactIntegrity) {
    return fail(
      `Registry integrity ${input.registryIntegrity ?? "missing"} does not match recorded artifact ${input.artifactIntegrity ?? "missing"}`,
    )
  }
  if (input.latestVersion) {
    const compared = compareVersions(input.version, input.latestVersion)
    if (compared < 0) return fail(`Refusing to move latest backwards from ${input.latestVersion} to ${input.version}`)
    if (compared === 0) {
      return {
        action: "already",
        version: input.version,
        latestVersion: input.latestVersion,
        nextVersion: input.nextVersion,
        reason: "Version is already latest; finish release metadata idempotently",
      }
    }
  }
  if (input.nextVersion && compareVersions(input.version, input.nextVersion) < 0) {
    return fail(`Candidate ${input.version} is older than next ${input.nextVersion}; promote the newest candidate`)
  }
  return {
    action: "promote",
    version: input.version,
    latestVersion: input.latestVersion,
    nextVersion: input.nextVersion,
    reason: `Move latest from ${input.latestVersion ?? "none"} to ${input.version}`,
  }
}

function readJSON(root: string, relative: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(root, relative), "utf8")) as Record<string, unknown>
}

function writeJSON(root: string, relative: string, value: unknown): void {
  writeFileSync(path.join(root, relative), `${JSON.stringify(value, null, 2)}\n`)
}

export function readPackageVersion(root = process.cwd()): string {
  return String(readJSON(root, "package.json").version)
}

export function writeVersionFiles(root: string, version: string): void {
  if (!parseVersion(version) || parseVersion(version)?.prerelease.length) {
    throw new Error(`Refusing to write non-stable SemVer version: ${version}`)
  }
  const pkg = readJSON(root, "package.json")
  pkg.version = version
  writeJSON(root, "package.json", pkg)

  const plugin = readJSON(root, "plugin.json")
  plugin.version = version
  writeJSON(root, "plugin.json", plugin)

  const marketplace = readJSON(root, ".agents/plugins/marketplace.json")
  const plugins = marketplace.plugins as Array<{ name?: string; source?: { version?: string } }> | undefined
  const entry = plugins?.find((pluginEntry) => pluginEntry.name === "flowgraph")
  if (!entry?.source) throw new Error("marketplace.json has no flowgraph plugin entry")
  entry.source.version = version
  writeJSON(root, ".agents/plugins/marketplace.json", marketplace)

  const versionFile = path.join(root, "src/version.ts")
  const source = readFileSync(versionFile, "utf8")
  if (!/PLUGIN_VERSION = "[^"]+"/u.test(source)) throw new Error("src/version.ts has no PLUGIN_VERSION export")
  writeFileSync(versionFile, source.replace(/PLUGIN_VERSION = "[^"]+"/u, `PLUGIN_VERSION = "${version}"`))
}

function versionRecord(read: (relative: string) => string): Record<string, string> {
  const marketplace = JSON.parse(read(".agents/plugins/marketplace.json")) as {
    plugins?: Array<{ name?: string; source?: { version?: string } }>
  }
  return {
    "package.json": String((JSON.parse(read("package.json")) as { version?: string }).version),
    "plugin.json": String((JSON.parse(read("plugin.json")) as { version?: string }).version),
    ".agents/plugins/marketplace.json": String(marketplace.plugins?.find((entry) => entry.name === "flowgraph")?.source?.version),
    "src/version.ts": /PLUGIN_VERSION = "([^"]+)"/u.exec(read("src/version.ts"))?.[1] ?? "missing",
  }
}

function versionRecordValue(versions: Record<string, string>, expected?: string): string {
  const first = expected ?? Object.values(versions)[0]
  if (Object.values(versions).some((value) => value !== first)) {
    const detail = Object.entries(versions)
      .map(([file, value]) => `${file}=${value}`)
      .join(", ")
    throw new Error(`Version files do not agree on ${first}: ${detail}`)
  }
  return first
}

export function verifyVersionFiles(root: string, expected?: string): string {
  return versionRecordValue(versionRecord((relative) => readFileSync(path.join(root, relative), "utf8")), expected)
}

/** Read the version recorded by a release tag without checking it out. */
export function readTagVersion(root: string, tag: string): string {
  const git = process.env.FLOWGRAPH_GIT || "git"
  return versionRecordValue(
    versionRecord((relative) => execFileSync(git, ["show", `${tag}:${relative}`], { cwd: root, encoding: "utf8" })),
  )
}

function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (!argument.startsWith("--")) throw new Error(`Unexpected argument: ${argument}`)
    const [key, inline] = argument.slice(2).split("=", 2)
    const value = inline ?? argv[++index]
    if (value === undefined) throw new Error(`Missing value for --${key}`)
    flags[key] = value
  }
  return flags
}

function npmJSON(root: string, args: string[]): unknown {
  const npm = process.env.FLOWGRAPH_NPM || "npm"
  try {
    const output = execFileSync(npm, args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    return JSON.parse(output)
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string }
    const stderr = failure.stderr?.toString().trim()
    throw new Error(`npm ${args.join(" ")} failed: ${stderr || failure.message || "unknown error"}`)
  }
}

function publishedVersions(root: string): string[] {
  const result = npmJSON(root, ["view", PACKAGE_NAME, "versions", "--json"])
  return Array.isArray(result) ? result.map(String) : [String(result)]
}

function distTags(root: string): Record<string, string> {
  return npmJSON(root, ["view", PACKAGE_NAME, "dist-tags", "--json"]) as Record<string, string>
}

function verifySourceOnMain(root: string): void {
  if (process.env.FLOWGRAPH_ALLOW_NON_MAIN === "1") return
  const git = process.env.FLOWGRAPH_GIT || "git"
  try {
    execFileSync(git, ["rev-parse", "--verify", "origin/main"], { cwd: root, stdio: "ignore" })
  } catch {
    // Local checkouts without an origin/main ref cannot gate on history; a CI
    // checkout without one could hide an off-main dispatch, so fail closed.
    if (process.env.GITHUB_ACTIONS === "true") {
      throw new Error("origin/main is unavailable; cannot verify the candidate is on main")
    }
    return
  }
  try {
    execFileSync(git, ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { cwd: root, stdio: "ignore" })
  } catch {
    throw new Error("Candidate HEAD is not on main; release dispatch must use a commit from main")
  }
}

function releaseTags(root: string): Record<string, string> {
  const git = process.env.FLOWGRAPH_GIT || "git"
  const output = execFileSync(
    git,
    ["for-each-ref", "--format=%(refname:short)%09%(*objectname)%09%(objectname)", "refs/tags/v*"],
    { cwd: root, encoding: "utf8" },
  )
  const tags: Record<string, string> = {}
  for (const line of output.split("\n")) {
    const [ref, peeled, tagObject] = line.split("\t")
    if (!ref?.startsWith("v")) continue
    const sha = peeled || tagObject
    if (sha) tags[ref.slice(1)] = sha
  }
  return tags
}

function failCLI(message: string): never {
  process.stderr.write(`release-decision: ${message}\n`)
  process.exit(1)
}

function main(argv: string[]): void {
  const [command, ...rest] = argv
  const flags = parseFlags(rest)
  const root = flags.cwd ?? process.cwd()

  if (command === "plan-release") {
    const packageVersion = flags["package-version"] ?? readPackageVersion(root)
    const bump = (flags.bump ?? "patch") as Bump
    if (bump !== "patch" && bump !== "minor" && bump !== "major") failCLI(`Invalid bump: ${bump}`)
    try {
      verifySourceOnMain(root)
    } catch (error) {
      failCLI((error as Error).message)
    }
    const versions = publishedVersions(root)
    const tags = distTags(root)
    let gitHead: string | null = null
    if (versions.includes(packageVersion)) {
      const result = npmJSON(root, ["view", `${PACKAGE_NAME}@${packageVersion}`, "--json"]) as { gitHead?: string }
      gitHead = result.gitHead ?? null
    }
    const plan = planRelease({
      packageVersion,
      bump,
      sourceSHA: flags["source-sha"] ?? "",
      versions,
      distTags: tags,
      tags: flags.tags ? (JSON.parse(flags.tags) as Record<string, string>) : releaseTags(root),
      publishedGitHead: gitHead,
    })
    process.stdout.write(`${JSON.stringify(plan)}\n`)
    if (plan.action === "fail") process.exit(1)
    return
  }

  if (command === "write-version") {
    const version = flags.version
    if (!version) failCLI("write-version requires --version")
    writeVersionFiles(root, version)
    return
  }

  if (command === "verify-version") {
    const version = verifyVersionFiles(root, flags.version)
    process.stdout.write(`${version}\n`)
    return
  }

  if (command === "check-npm") {
    const version = flags.version
    if (!version || !supportsDistTagOIDC(version)) {
      failCLI(`npm ${version ?? "(missing)"} does not support OIDC dist-tag operations (need 11.21+ or 12.2+)`)
    }
    return
  }

  if (command === "check-tags") {
    const tags = distTags(root)
    const latest = tags.latest ?? "none"
    const next = tags.next ?? "none"
    if (latest !== (flags.latest ?? "none")) {
      failCLI(`latest is ${latest}, expected ${flags.latest ?? "none"}`)
    }
    if (flags["next-mode"] === "at-least") {
      if (next === "none" || compareVersions(next, flags.next ?? "0.0.0") < 0) {
        failCLI(`next is ${next}, expected at least ${flags.next}`)
      }
    } else if (next !== (flags.next ?? "none")) {
      failCLI(`next is ${next}, expected ${flags.next ?? "none"}`)
    }
    return
  }

  if (command === "plan-promotion") {
    const version = flags.version ?? ""
    let tagVersion: string | null = null
    if (flags["tag-sha"] && flags["tag-sha"] !== "none" && version) {
      try {
        tagVersion = readTagVersion(root, `v${version}`)
      } catch {
        tagVersion = null
      }
    }
    const plan = planPromotion({
      version,
      ref: flags.ref ?? "",
      latestVersion: flags.latest && flags.latest !== "none" ? flags.latest : null,
      nextVersion: flags.next && flags.next !== "none" ? flags.next : null,
      published: flags.published === "true",
      publishedGitHead: flags["published-git-head"] && flags["published-git-head"] !== "none" ? flags["published-git-head"] : null,
      tagSHA: flags["tag-sha"] && flags["tag-sha"] !== "none" ? flags["tag-sha"] : null,
      tagVersion,
      sourceOnMain: flags["source-on-main"] === "true",
      releaseExists: flags["release-exists"] === "true",
      registryIntegrity: flags["registry-integrity"] && flags["registry-integrity"] !== "none" ? flags["registry-integrity"] : null,
      artifactIntegrity: flags["artifact-integrity"] && flags["artifact-integrity"] !== "none" ? flags["artifact-integrity"] : null,
    })
    process.stdout.write(`${JSON.stringify(plan)}\n`)
    if (plan.action === "fail") process.exit(1)
    return
  }

  failCLI(`Unknown command: ${command ?? "(missing)"}`)
}

const entrypoint = process.argv[1]
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  main(process.argv.slice(2))
}
