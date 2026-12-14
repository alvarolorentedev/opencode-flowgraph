import { spawnSync } from "node:child_process"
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

  it("triggers candidates only for package-affecting main pushes and explicit recovery", () => {
    const workflow = parseYaml(release) as {
      on: { push: { branches: string[]; paths: string[] }; workflow_dispatch: { inputs: Record<string, unknown> } }
    }
    expect(workflow.on.push.branches).toEqual(["main"])
    for (const entry of ["src/**", "package.json", "bun.lock", "scripts/**", "plugin.json", "!**/*.md"]) {
      expect(workflow.on.push.paths).toContain(entry)
    }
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
