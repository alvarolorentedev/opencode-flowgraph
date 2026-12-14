import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { analyzeCommits } from "@semantic-release/commit-analyzer"
import { afterEach, describe, expect, it } from "vitest"
import {
  candidateVersionProblem,
  identityDecision,
  promotionDecision,
  publishDecision,
  registryState,
  syncVersion,
  visibilityOutcome,
} from "../../scripts/release.ts"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const directories: string[] = []

function fixture(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-"))
  directories.push(directory)
  mkdirSync(path.join(directory, ".agents/plugins"), { recursive: true })
  mkdirSync(path.join(directory, "src"), { recursive: true })
  for (const file of ["package.json", "plugin.json", ".agents/plugins/marketplace.json", "src/version.ts"]) {
    writeFileSync(path.join(directory, file), readFileSync(path.join(root, file)))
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
  const config = JSON.parse(readFileSync(path.join(root, ".releaserc.json"), "utf8")) as {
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

  it("keeps exact-artifact validation and publication in the exec hooks", () => {
    const exec = config.plugins.find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === "@semantic-release/exec",
    )
    expect(exec?.[1]).toMatchObject({
      verifyConditionsCmd: "bun run lint:commits",
      prepareCmd: expect.stringContaining("bun scripts/release.ts sync ${nextRelease.version}"),
      publishCmd: "bun scripts/release.ts publish ${nextRelease.version}",
      successCmd: "bun scripts/release.ts finalize ${nextRelease.version}",
    })
    const npm = config.plugins.find(
      (plugin): plugin is [string, Record<string, unknown>] =>
        Array.isArray(plugin) && plugin[0] === "@semantic-release/npm",
    )
    expect(npm?.[1]).toMatchObject({ npmPublish: false, tarballDir: ".release" })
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
    expect(await classify(["feat: add promotion", "fix: correct integrity check", "Merge pull request #11 from topic"])).toBe(
      "minor",
    )
    expect(await classify(["Merge pull request #11 from topic", "docs: explain releases"])).toBeNull()
  })
})

describe("version file sync", () => {
  it("writes one version and source to every release file", () => {
    const directory = fixture()
    syncVersion("3.1.4", { root: directory, source: "deadbeef" })

    const packageJson = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")) as {
      version: string
      gitHead: string
    }
    expect(packageJson.version).toBe("3.1.4")
    expect(packageJson.gitHead).toBe("deadbeef")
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
})

describe("registry decisions", () => {
  it("distinguishes a missing version from a registry error", () => {
    expect(registryState({ code: 0, stdout: "2.0.1", stderr: "" })).toBe("found")
    expect(registryState({ code: 1, stdout: "", stderr: "npm error code E404" })).toBe("missing")
    expect(registryState({ code: 1, stdout: "", stderr: "npm error code E500" })).toBe("error")
  })

  it("reuses only an identical published version and fails closed otherwise", () => {
    const base = { source: "abc", gitHead: "abc", integrity: "sha512-one", publishedIntegrity: "sha512-one" }
    expect(publishDecision({ ...base, lookup: "missing" })).toBe("publish")
    expect(publishDecision({ ...base, lookup: "found" })).toBe("existing")
    expect(publishDecision({ ...base, lookup: "found", gitHead: "other" })).toBe("error")
    expect(publishDecision({ ...base, lookup: "found", publishedIntegrity: "sha512-two" })).toBe("error")
    expect(publishDecision({ ...base, lookup: "error" })).toBe("error")
  })

  it("treats an accepted but not yet visible publish as pending", () => {
    const base = { source: "abc", gitHead: "abc", integrity: "sha512-one", publishedIntegrity: "sha512-one" }
    expect(visibilityOutcome({ ...base, lookup: "found", accepted: true })).toBe("verified")
    expect(visibilityOutcome({ ...base, lookup: "missing", accepted: true })).toBe("pending")
    expect(visibilityOutcome({ ...base, lookup: "missing", accepted: false })).toBe("error")
    expect(visibilityOutcome({ ...base, lookup: "error", accepted: true })).toBe("error")
  })
})

describe("candidate version guards", () => {
  it("refuses lower-than-latest and backwards candidates", () => {
    expect(candidateVersionProblem({ version: "2.0.2", latest: "2.0.1" })).toBeUndefined()
    expect(candidateVersionProblem({ version: "2.0.1", latest: "2.0.1" })).toMatch(/newer than latest/u)
    expect(candidateVersionProblem({ version: "2.0.0", latest: "2.0.1" })).toMatch(/newer than latest/u)
    expect(candidateVersionProblem({ version: "2.0.1", next: "2.0.2" })).toMatch(/move next backwards/u)
    expect(candidateVersionProblem({ version: "2.0.2-rc.1" })).toMatch(/stable SemVer/u)
  })
})

describe("promotion decisions", () => {
  it("promotes a newer tested candidate and accepts a repeated promotion", () => {
    expect(promotionDecision({ version: "2.1.0", latest: "2.0.1", next: "2.1.0" })).toBe("promote")
    expect(promotionDecision({ version: "2.1.0", latest: "2.1.0", next: "2.1.0" })).toBe("current")
  })

  it("refuses downgrades, stale candidates and invalid versions", () => {
    expect(promotionDecision({ version: "2.0.1", latest: "2.1.0" })).toBe("downgrade")
    expect(promotionDecision({ version: "2.0.1", latest: "2.0.0", next: "2.1.0" })).toBe("stale")
    expect(promotionDecision({ version: "2.1.0-rc.1", latest: "2.0.1" })).toBe("invalid")
  })
})

describe("artifact identity", () => {
  it("requires the tag, registry source and tarball bytes to agree", () => {
    const base = {
      tagSource: "abc",
      registryGitHead: "abc",
      registryIntegrity: "sha512-one",
      artifactIntegrity: "sha512-one",
    }
    expect(identityDecision(base)).toBe("match")
    expect(identityDecision({ ...base, tagSource: "" })).toBe("unverified")
    expect(identityDecision({ ...base, registryGitHead: "other" })).toBe("mismatch")
    expect(identityDecision({ ...base, artifactIntegrity: "sha512-two" })).toBe("mismatch")
  })
})

describe("commit policy", () => {
  it("rejects an invalid commit even when a pull request title would be valid", () => {
    const commitlint = path.join(root, "node_modules/commitlint/cli.js")
    const valid = spawnSync(process.execPath, [commitlint], {
      cwd: root,
      input: "feat: add a release channel\n",
      encoding: "utf8",
    })
    expect(valid.status).toBe(0)
    const invalid = spawnSync(process.execPath, [commitlint], {
      cwd: root,
      input: "Update the release process\n",
      encoding: "utf8",
    })
    expect(invalid.status).not.toBe(0)
  }, 120_000)
})
