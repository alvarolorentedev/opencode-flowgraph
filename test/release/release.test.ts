import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { analyzeCommits } from "@semantic-release/commit-analyzer"
import { afterEach, describe, expect, it } from "vitest"
import { parse } from "yaml"
import {
  finalizeProblem,
  promotionDecision,
  publishOutcome,
  recoveryDecision,
  registryState,
  syncVersion,
  versionProblem,
} from "../../scripts/release.ts"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const directories: string[] = []
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), "utf8")

function fixture(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-"))
  directories.push(directory)
  mkdirSync(path.join(directory, ".agents/plugins"), { recursive: true })
  mkdirSync(path.join(directory, "src"), { recursive: true })
  for (const file of ["package.json", "plugin.json", ".agents/plugins/marketplace.json", "src/version.ts"]) {
    writeFileSync(path.join(directory, file), read(file))
  }
  return directory
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function fakeCommand(directory: string, name: string, body: string): string {
  const file = path.join(directory, name)
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require("node:fs")
const statePath = process.env.RELEASE_TEST_STATE
const state = JSON.parse(fs.readFileSync(statePath, "utf8"))
const args = process.argv.slice(2)
state.calls.push([${JSON.stringify(name.slice(5))}, ...args])
fs.writeFileSync(statePath, JSON.stringify(state))
function save() { fs.writeFileSync(statePath, JSON.stringify(state)) }
${body}
`,
    { mode: 0o755 },
  )
  return file
}

function cliFixture(options: {
  version?: string
  source?: string
  distTags?: { latest?: string; next?: string }
  manifest?: { gitHead?: string; integrity?: string } | null
  release?: { isDraft: boolean; isPrerelease: boolean }
  onMain?: boolean
  failReleaseEdit?: boolean
} = {}) {
  const version = options.version ?? "2.1.0"
  const source = options.source ?? "abc123"
  const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-cli-"))
  directories.push(directory)
  mkdirSync(path.join(directory, ".release"), { recursive: true })
  const staging = path.join(directory, "staging")
  mkdirSync(path.join(staging, "package"), { recursive: true })
  writeFileSync(
    path.join(staging, "package", "package.json"),
    JSON.stringify({ name: "@alvarolorentedev/opencode-flowgraph", version, gitHead: source }),
  )
  const tarball = path.join(directory, ".release", `alvarolorentedev-opencode-flowgraph-${version}.tgz`)
  const packed = spawnSync("tar", ["-czf", tarball, "-C", staging, "package"], { encoding: "utf8" })
  if (packed.status !== 0) throw new Error(packed.stderr)
  const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`
  const manifest = options.manifest === undefined ? { gitHead: source, integrity } : options.manifest
  const state = {
    onMain: options.onMain ?? true,
    tags: { [`v${version}`]: source },
    published: manifest ? { [version]: manifest } : {},
    distTags: options.distTags ?? { latest: "2.0.1", next: version },
    release: options.release ?? { isDraft: false, isPrerelease: true },
    failReleaseEdit: options.failReleaseEdit ?? false,
    calls: [] as Array<[string, ...string[]]>,
  }
  const statePath = path.join(directory, "state.json")
  writeFileSync(statePath, JSON.stringify(state))
  const scripts = {
    git: fakeCommand(
      directory,
      "fake-git",
      `const [command, ...rest] = args
if (command === "rev-list") {
  const source = state.tags[(rest[rest.length - 1] || "").replace(/^refs\\/tags\\//, "")]
  if (!source) { process.stderr.write("unknown tag\\n"); process.exit(1) }
  process.stdout.write(source + "\\n")
  process.exit(0)
}
if (command === "merge-base" && rest.includes("--is-ancestor")) process.exit(state.onMain ? 0 : 1)
process.exit(1)`,
    ),
    npm: fakeCommand(
      directory,
      "fake-npm",
      `if (args[0] === "view") {
  if (args[2] === "dist-tags") { process.stdout.write(JSON.stringify(state.distTags)); process.exit(0) }
  const spec = args[1] || ""
  if (spec.startsWith("@")) {
    const manifest = state.published[spec.slice(spec.lastIndexOf("@") + 1)]
    if (!manifest) { process.stderr.write("npm error code E404\\n"); process.exit(1) }
    process.stdout.write(JSON.stringify({ gitHead: manifest.gitHead, dist: { integrity: manifest.integrity } }))
    process.exit(0)
  }
}
process.stderr.write("unexpected npm call: " + args.join(" ") + "\\n")
process.exit(1)`,
    ),
    gh: fakeCommand(
      directory,
      "fake-gh",
      `if (args[0] === "release" && args[1] === "view") {
  process.stdout.write(JSON.stringify({ isDraft: state.release.isDraft, isPrerelease: state.release.isPrerelease }))
  process.exit(0)
}
if (args[0] === "release" && args[1] === "edit") {
  if (state.failReleaseEdit) { process.stderr.write("GitHub API failure\\n"); process.exit(1) }
  if (args.includes("--draft=false")) state.release.isDraft = false
  if (args.includes("--prerelease=false")) state.release.isPrerelease = false
  if (args.includes("--prerelease")) state.release.isPrerelease = true
  save()
  process.exit(0)
}
process.stderr.write("unexpected gh call: " + args.join(" ") + "\\n")
process.exit(1)`,
    ),
  }
  return { directory, statePath, scripts }
}

function runRelease(fixture: ReturnType<typeof cliFixture>, args: string[], ref = "refs/heads/main") {
  const result = spawnSync("bun", [path.join(root, "scripts/release.ts"), ...args], {
    cwd: fixture.directory,
    encoding: "utf8",
    env: {
      ...process.env,
      FLOWGRAPH_RELEASE_ROOT: fixture.directory,
      FLOWGRAPH_NPM: fixture.scripts.npm,
      FLOWGRAPH_GIT: fixture.scripts.git,
      FLOWGRAPH_GH: fixture.scripts.gh,
      RELEASE_TEST_STATE: fixture.statePath,
      GITHUB_ACTIONS: "true",
      GITHUB_REF: ref,
    },
  })
  const state = JSON.parse(readFileSync(fixture.statePath, "utf8")) as {
    calls: Array<[string, ...string[]]>
    release: { isDraft: boolean; isPrerelease: boolean }
  }
  return { result, state }
}

async function classify(messages: string[]): Promise<string | null> {
  return analyzeCommits(
    { preset: "conventionalcommits" },
    {
      cwd: root,
      logger: { log: () => {} },
      commits: messages.map((message, index) => ({ message, hash: String(index) })),
    },
  )
}

describe("semantic-release configuration", () => {
  const config = JSON.parse(read(".releaserc.json")) as {
    branches: unknown
    plugins: Array<string | [string, Record<string, unknown>]>
  }
  const named = config.plugins.map((plugin) => (Array.isArray(plugin) ? plugin[0] : plugin))

  it("publishes ordinary SemVer from main to the next channel", () => {
    expect(config.branches).toEqual([{ name: "main", channel: "next" }])
    expect(named).toEqual([
      "@semantic-release/commit-analyzer",
      "@semantic-release/release-notes-generator",
      "@semantic-release/github",
      "@semantic-release/exec",
      "@semantic-release/npm",
    ])
    expect(JSON.stringify(config)).not.toMatch(/"latest"/u)
  })

  it("publishes only the packed artifact through the exec hooks", () => {
    const exec = config.plugins.find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === "@semantic-release/exec",
    )
    expect(exec?.[1]).toEqual({
      prepareCmd: "bun scripts/release.ts sync ${nextRelease.version} && bun run build",
      publishCmd: "bun scripts/release.ts publish ${nextRelease.version}",
      successCmd: "bun scripts/release.ts finalize ${nextRelease.version}",
    })
    const github = config.plugins.find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === "@semantic-release/github",
    )
    expect(github?.[1]).toMatchObject({ draftRelease: true, assets: [{ path: ".release/*.tgz" }] })
    const npm = config.plugins.find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === "@semantic-release/npm",
    )
    expect(npm?.[1]).toMatchObject({ npmPublish: false, tarballDir: ".release" })
  })
})

describe("release workflows", () => {
  const release = read(".github/workflows/release.yml")
  const promote = read(".github/workflows/promote.yml")
  const parseYaml = (text: string) => parse(text) as Record<string, unknown>

  it("runs every main push and explicit recovery so no merge can be lost", () => {
    const workflow = parseYaml(release) as {
      on: { push: { branches: string[]; paths?: string[] }; workflow_dispatch: { inputs: Record<string, unknown> } }
    }
    expect(workflow.on.push.branches).toEqual(["main"])
    expect(workflow.on.push.paths).toBeUndefined()
    expect(workflow.on.workflow_dispatch.inputs.version).toBeDefined()
    expect(release).not.toMatch(/tags:\s*\n/u)
    expect(release).toContain("npm@11.21.3")
    expect(release).toContain("recover --version")
    expect(release).not.toContain("npm publish")
  })

  it("serializes publication and promotion and never rebuilds during promotion", () => {
    expect(release).toContain("group: npm-publication")
    expect(promote).toContain("group: npm-publication")
    expect(release).toContain("cancel-in-progress: false")
    expect(promote).toContain("cancel-in-progress: false")
    expect(promote).toContain("npm dist-tag add")
    expect(promote).toContain("plan-promotion")
    expect(promote).toContain("check-tags")
    expect(promote).not.toContain("npm publish")
    expect(promote).not.toContain("bun run build")
  })
})

describe("release classification", () => {
  it.each([
    [["fix: correct workflow recovery"], "patch"],
    [["perf: speed up graph rendering"], "patch"],
    [["feat: add a release channel"], "minor"],
    [["feat!: replace the plugin API"], "major"],
    [["feat: replace the plugin API\n\nBREAKING CHANGE: old manifests no longer load"], "major"],
    [["docs: explain releases"], null],
    [["chore: update internal tooling"], null],
    [["test: cover release recovery"], null],
    [["ci: lint commits"], null],
  ])("classifies %j as %s", async (messages, expected) => {
    expect(await classify(messages)).toBe(expected)
  })

  it("takes the highest release type across multiple merged commits", async () => {
    expect(await classify(["feat: add promotion", "fix: correct integrity check", "Merge pull request #19 from topic"])).toBe("minor")
    expect(await classify(["Merge pull request #19 from topic", "docs: explain releases"])).toBeNull()
  })
})

describe("version file sync", () => {
  it("writes one version and source to every release file", () => {
    const directory = fixture()
    syncVersion("3.1.4", { root: directory, source: "deadbeef" })

    const packageJson = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as { version: string; gitHead: string }
    expect(packageJson).toMatchObject({ version: "3.1.4", gitHead: "deadbeef" })
    expect(JSON.parse(readFileSync(path.join(directory, "plugin.json"), "utf8")).version).toBe("3.1.4")
    expect(
      JSON.parse(readFileSync(path.join(directory, ".agents/plugins/marketplace.json"), "utf8")).plugins.find(
        (plugin: { name: string }) => plugin.name === "flowgraph",
      ).source.version,
    ).toBe("3.1.4")
    expect(readFileSync(path.join(directory, "src/version.ts"), "utf8")).toContain('PLUGIN_VERSION = "3.1.4"')
  })

  it("rejects prerelease versions", () => {
    expect(() => syncVersion("3.1.4-rc.1", { root: fixture(), source: "deadbeef" })).toThrow(/non-stable/u)
  })

  it("keeps the source SHA when semantic-release/npm bumps the version", () => {
    const directory = fixture()
    syncVersion("3.1.4", { root: directory, source: "deadbeef" })
    const result = spawnSync(
      "npm",
      ["version", "3.1.4", "--no-git-tag-version", "--allow-same-version"],
      { cwd: directory, encoding: "utf8" },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")).gitHead).toBe("deadbeef")
  }, 120_000)
})

describe("registry decisions", () => {
  it("distinguishes a missing version from a registry error", () => {
    expect(registryState({ code: 0, stdout: "2.0.1", stderr: "" })).toBe("found")
    expect(registryState({ code: 1, stdout: "", stderr: "npm error code E404" })).toBe("missing")
    expect(registryState({ code: 1, stdout: "", stderr: "npm error code E500" })).toBe("error")
  })

  it("publishes only a missing version and never republishes an accepted one", () => {
    const base = { source: "abc", gitHead: "abc", integrity: "sha512-one", publishedIntegrity: "sha512-one" }
    expect(publishOutcome({ ...base, lookup: "missing", accepted: false })).toBe("unresolved")
    expect(publishOutcome({ ...base, lookup: "missing", accepted: true })).toBe("pending")
    expect(publishOutcome({ ...base, lookup: "found", accepted: false })).toBe("existing")
    expect(publishOutcome({ ...base, lookup: "found", accepted: true, gitHead: "other" })).toBe("error")
    expect(publishOutcome({ ...base, lookup: "found", accepted: true, publishedIntegrity: "sha512-two" })).toBe("error")
    expect(publishOutcome({ ...base, lookup: "error", accepted: true })).toBe("error")
  })

  it("fails closed when a failed publish is not visible in the registry", () => {
    const base = { source: "abc", integrity: "sha512-one" }
    expect(publishOutcome({ ...base, lookup: "missing", accepted: false })).toBe("unresolved")
    expect(recoveryDecision({ state: "missing", status: "attempting" })).toBe("blocked")
  })

  it("repairs an existing release but never retries an ambiguous attempt", () => {
    expect(recoveryDecision({ state: "found", status: "published" })).toBe("existing")
    expect(recoveryDecision({ state: "missing", status: undefined })).toBe("publish")
    expect(recoveryDecision({ state: "missing", status: "attempting" })).toBe("blocked")
    expect(recoveryDecision({ state: "missing", status: "accepted" })).toBe("blocked")
    expect(recoveryDecision({ state: "missing", status: "published" })).toBe("blocked")
    expect(recoveryDecision({ state: "error", status: undefined })).toBe("error")
  })
})

describe("release CLI with mocked registry", () => {
  it("refuses promotion planning off main and for unverified, invalid or unknown versions", () => {
    const offMain = runRelease(cliFixture(), ["plan-promotion", "--version", "2.1.0"], "refs/heads/topic")
    expect(offMain.result.status).not.toBe(0)
    expect(offMain.result.stderr).toContain("only refs/heads/main is trusted")

    const invalid = runRelease(cliFixture(), ["plan-promotion", "--version", "2.1.0-rc.1"])
    expect(invalid.result.status).not.toBe(0)
    expect(invalid.result.stderr).toContain("stable SemVer")

    const unpublished = runRelease(cliFixture({ manifest: null }), ["plan-promotion", "--version", "2.1.0"])
    expect(unpublished.result.status).not.toBe(0)
    expect(unpublished.result.stderr).toContain("is not published")

    const tampered = runRelease(
      cliFixture({ manifest: { gitHead: "abc123", integrity: "sha512-other" } }),
      ["plan-promotion", "--version", "2.1.0"],
    )
    expect(tampered.result.status).not.toBe(0)
    expect(tampered.result.stderr).toContain("does not match the recorded tarball")

    const offMainTag = runRelease(cliFixture({ onMain: false }), ["plan-promotion", "--version", "2.1.0"])
    expect(offMainTag.result.status).not.toBe(0)
    expect(offMainTag.result.stderr).toContain("is not on main history")
  })

  it("plans only a newer verified candidate and treats a repeated promotion as current", () => {
    const planned = runRelease(cliFixture(), ["plan-promotion", "--version", "2.1.0"])
    expect(planned.result.status, planned.result.stderr).toBe(0)
    expect(JSON.parse(planned.result.stdout)).toEqual({ action: "promote", next: "2.1.0" })

    const current = runRelease(
      cliFixture({ distTags: { latest: "2.1.0", next: "2.2.0" } }),
      ["plan-promotion", "--version", "2.1.0"],
    )
    expect(current.result.status, current.result.stderr).toBe(0)
    expect(JSON.parse(current.result.stdout)).toEqual({ action: "already", next: "2.2.0" })
  })

  it("refuses stale candidates and accidental downgrades", () => {
    const stale = runRelease(
      cliFixture({ distTags: { latest: "2.0.1", next: "2.2.0" } }),
      ["plan-promotion", "--version", "2.1.0"],
    )
    expect(stale.result.status).not.toBe(0)
    expect(stale.result.stderr).toContain("older than next 2.2.0")

    const downgrade = runRelease(
      cliFixture({ distTags: { latest: "2.2.0", next: "2.1.0" } }),
      ["plan-promotion", "--version", "2.1.0"],
    )
    expect(downgrade.result.status).not.toBe(0)
    expect(downgrade.result.stderr).toContain("refusing to downgrade")
  })

  it("repairs release metadata idempotently after a partial promotion without republishing", () => {
    const fixture = cliFixture({
      distTags: { latest: "2.1.0", next: "2.1.0" },
      release: { isDraft: false, isPrerelease: true },
    })
    const repaired = runRelease(fixture, ["check-tags", "--version", "2.1.0", "--next", "2.1.0"])
    expect(repaired.result.status, repaired.result.stderr).toBe(0)
    expect(repaired.result.stdout).toContain("next stays at 2.1.0")
    expect(repaired.state.release).toEqual({ isDraft: false, isPrerelease: false })
    expect(repaired.state.calls.some(([name, ...args]) => name === "npm" && args[0] !== "view")).toBe(false)
    expect(repaired.state.calls.some(([name, ...args]) => name === "gh" && args.includes("download"))).toBe(false)
  })

  it("fails closed when release metadata cannot be repaired or next changed", () => {
    const failing = runRelease(
      cliFixture({
        distTags: { latest: "2.1.0", next: "2.1.0" },
        release: { isDraft: false, isPrerelease: true },
        failReleaseEdit: true,
      }),
      ["check-tags", "--version", "2.1.0", "--next", "2.1.0"],
    )
    expect(failing.result.status).not.toBe(0)
    expect(failing.result.stderr).toContain("cannot mark GitHub release v2.1.0 stable")

    const movedNext = runRelease(
      cliFixture({
        distTags: { latest: "2.1.0", next: "2.2.0" },
        release: { isDraft: false, isPrerelease: false },
      }),
      ["check-tags", "--version", "2.1.0", "--next", "2.1.0"],
    )
    expect(movedNext.result.status).not.toBe(0)
    expect(movedNext.result.stderr).toContain("registry next is 2.2.0, not 2.1.0")
  })
})

describe("candidate and promotion guards", () => {
  it("refuses lower-than-latest and backwards candidates", () => {
    expect(versionProblem({ version: "2.0.2", latest: "2.0.1" })).toBeUndefined()
    expect(versionProblem({ version: "2.0.1", latest: "2.0.1" })).toMatch(/newer than latest/u)
    expect(versionProblem({ version: "2.0.0", latest: "2.0.1" })).toMatch(/newer than latest/u)
    expect(versionProblem({ version: "2.0.1", next: "2.0.2" })).toMatch(/move next backwards/u)
    expect(versionProblem({ version: "2.0.2-rc.1" })).toMatch(/stable SemVer/u)
  })

  it("promotes a newer tested candidate and accepts a repeated promotion", () => {
    expect(promotionDecision({ version: "2.1.0", latest: "2.0.1", next: "2.1.0" })).toBe("promote")
    expect(promotionDecision({ version: "2.1.0", latest: "2.1.0", next: "2.2.0" })).toBe("current")
  })

  it("refuses downgrades, stale candidates and invalid versions", () => {
    expect(promotionDecision({ version: "2.0.1", latest: "2.1.0" })).toBe("downgrade")
    expect(promotionDecision({ version: "2.0.1", latest: "2.0.0", next: "2.1.0" })).toBe("stale")
    expect(promotionDecision({ version: "2.1.0-rc.1", latest: "2.0.1" })).toBe("invalid")
  })

  it("finalizes drafts and candidates but refuses to change a stable release", () => {
    expect(finalizeProblem({ isDraft: true, isPrerelease: false })).toBeUndefined()
    expect(finalizeProblem({ isDraft: false, isPrerelease: true })).toBeUndefined()
    expect(finalizeProblem({ isDraft: false, isPrerelease: false })).toMatch(/already stable/u)
  })
})

describe("commit policy", () => {
  it("rejects an invalid commit even when a pull request title would be valid", () => {
    const commitlint = path.join(root, "node_modules/commitlint/cli.js")
    const valid = spawnSync(process.execPath, [commitlint], { cwd: root, input: "feat: add a release channel\n", encoding: "utf8" })
    expect(valid.status).toBe(0)
    const invalid = spawnSync(process.execPath, [commitlint], { cwd: root, input: "Update the release process\n", encoding: "utf8" })
    expect(invalid.status).not.toBe(0)
  }, 120_000)

  function history(messages: string[]): string {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-lint-"))
    directories.push(directory)
    const git = (...args: string[]) =>
      spawnSync("git", ["-c", "user.name=Lint", "-c", "user.email=lint@example.com", ...args], { cwd: directory, encoding: "utf8" })
    git("init", "--quiet")
    git("commit", "--allow-empty", "--message", "chore: start the release history", "--quiet")
    git("tag", "v1.0.0")
    for (const message of messages) git("commit", "--allow-empty", "--message", message, "--quiet")
    copyFileSync(path.join(root, "commitlint.config.js"), path.join(directory, "commitlint.config.js"))
    writeFileSync(path.join(directory, "package.json"), read("package.json"))
    symlinkSync(path.join(root, "node_modules"), path.join(directory, "node_modules"), "dir")
    return directory
  }

  it("skips an empty range when the last release tag points at HEAD", () => {
    const directory = history([])
    const result = spawnSync("bun", ["run", "lint:commits"], { cwd: directory, encoding: "utf8" })
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
  }, 120_000)

  it("lints the commits since the last release tag, not only a release-bearing subject", () => {
    const directory = history(["feat: add a release channel", "Update the release process"])
    const result = spawnSync("bun", ["run", "lint:commits"], { cwd: directory, encoding: "utf8" })
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain("Update the release process")
  }, 120_000)

  it("accepts a history of release-bearing and non-release commits", () => {
    const directory = history(["feat: add a release channel", "docs: explain releases", "Merge pull request #19 from topic"])
    const result = spawnSync("bun", ["run", "lint:commits"], { cwd: directory, encoding: "utf8" })
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
  }, 120_000)
})
