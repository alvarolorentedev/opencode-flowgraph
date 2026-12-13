import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse as parseYAML } from "yaml"
import { describe, expect, it } from "vitest"
import {
  compareVersions,
  incrementVersion,
  parseReleaseBump,
  parseVersion,
  planPromotion,
  planRelease,
  readTagVersion,
  shouldSkipRelease,
  supportsDistTagOIDC,
  verifyVersionFiles,
  writeVersionFiles,
  type PromotionInput,
  type ReleaseInput,
} from "../../scripts/release-decision.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const script = path.join(root, "scripts/release-decision.ts")
// Vitest workers may run under Node, which cannot execute the TypeScript CLI directly.
const bun = process.versions.bun ? process.execPath : "bun"
const packageJSON = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }

function releaseInput(overrides: Partial<ReleaseInput> = {}): ReleaseInput {
  return {
    packageVersion: "2.0.1",
    bump: "patch",
    sourceSHA: "sha-main",
    versions: ["1.0.0", "2.0.1"],
    distTags: { latest: "2.0.1", next: "2.0.1" },
    ...overrides,
  }
}

function promotionInput(overrides: Partial<PromotionInput> = {}): PromotionInput {
  return {
    version: "2.0.2",
    ref: "refs/heads/main",
    latestVersion: "2.0.1",
    nextVersion: "2.0.2",
    published: true,
    // Tarball publishes carry no gitHead; the tag and integrity are the anchors.
    publishedGitHead: null,
    tagSHA: "sha-tag",
    tagVersion: "2.0.2",
    sourceOnMain: true,
    releaseExists: true,
    registryIntegrity: "sha512-abc",
    artifactIntegrity: "sha512-abc",
    ...overrides,
  }
}

function shim(directory: string, body: string): string {
  const file = path.join(directory, "npm")
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

describe("SemVer helpers", () => {
  it("parses, compares, and increments ordinary versions", () => {
    expect(parseVersion("2.0.1")).toMatchObject({ major: 2, minor: 0, patch: 1, prerelease: [] })
    expect(parseVersion("2.0")).toBeNull()
    expect(compareVersions("2.0.1", "2.0.2")).toBe(-1)
    expect(compareVersions("2.1.0", "2.0.9")).toBe(1)
    expect(compareVersions("2.0.1-alpha.2", "2.0.1-alpha.10")).toBe(-1)
    expect(compareVersions("2.0.1-alpha.1", "2.0.1")).toBe(-1)
    expect(incrementVersion("2.0.1", "patch")).toBe("2.0.2")
    expect(incrementVersion("2.0.1", "minor")).toBe("2.1.0")
    expect(incrementVersion("2.0.1", "major")).toBe("3.0.0")
  })

  it("reads explicit bump trailers and bookkeeping markers", () => {
    expect(parseReleaseBump("feat: add thing\n\nRelease-Bump: minor")).toBe("minor")
    expect(parseReleaseBump("chore: nothing")).toBeUndefined()
    expect(shouldSkipRelease("push", "chore(release): v2.0.2 [skip release]")).toBe(true)
    expect(shouldSkipRelease("push", "feat: add thing")).toBe(false)
    expect(shouldSkipRelease("workflow_dispatch", "[skip release]")).toBe(false)
  })

  it("requires a Node-compatible npm for OIDC dist-tag operations", () => {
    expect(supportsDistTagOIDC("11.20.0")).toBe(false)
    expect(supportsDistTagOIDC("11.21.0")).toBe(true)
    expect(supportsDistTagOIDC("12.1.9")).toBe(false)
    expect(supportsDistTagOIDC("12.2.0")).toBe(true)
    expect(supportsDistTagOIDC("13.0.0")).toBe(true)
    expect(supportsDistTagOIDC("garbage")).toBe(false)
  })
})

describe("candidate release planning", () => {
  it("allocates the next patch candidate without moving latest", () => {
    const plan = planRelease(releaseInput({ versions: ["2.0.1", "2.0.2"] }))
    expect(plan).toMatchObject({
      action: "publish",
      version: "2.0.3",
      prepared: false,
      createTag: true,
      latestVersion: "2.0.1",
      nextVersion: "2.0.1",
    })
  })

  it("supports explicit minor and major decisions", () => {
    expect(planRelease(releaseInput({ bump: "minor" })).version).toBe("2.1.0")
    expect(planRelease(releaseInput({ bump: "major" })).version).toBe("3.0.0")
    expect(
      planRelease(
        releaseInput({
          packageVersion: "1.4.2",
          bump: "major",
          versions: ["1.4.2"],
          distTags: { latest: "1.4.2", next: "1.4.2" },
        }),
      ).version,
    ).toBe("2.0.0")
    expect(
      planRelease(releaseInput({ packageVersion: "1.4.2", bump: "major", versions: [], distTags: {} })).version,
    ).toBe("2.0.0")
  })

  it("publishes a version prepared by an earlier failed run", () => {
    const plan = planRelease(releaseInput({ packageVersion: "2.0.2", versions: ["1.0.0", "2.0.1"] }))
    expect(plan).toMatchObject({ action: "publish", version: "2.0.2", prepared: true })
  })

  it("recovers a directory-published version that records gitHead", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1", "2.0.2"],
        publishedGitHead: "sha-main",
      }),
    )
    expect(plan).toMatchObject({ action: "recover", version: "2.0.2", createTag: true })
  })

  it("refuses to rewrite a release that is already latest", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1", "2.0.2"],
        distTags: { latest: "2.0.2", next: "2.0.2" },
        tags: { "2.0.2": "sha-main" },
        publishedGitHead: "sha-main",
      }),
    )
    expect(plan.action).toBe("fail")
    expect(plan.reason).toContain("already latest")
  })

  it("recovers an already published and tagged version without republishing", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1", "2.0.2"],
        tags: { "2.0.2": "sha-main" },
        publishedGitHead: "sha-main",
      }),
    )
    expect(plan).toMatchObject({ action: "recover", createTag: false })
  })

  it("recovers a tagged release commit when npm records no gitHead", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1", "2.0.2"],
        tags: { "2.0.2": "sha-main" },
      }),
    )
    expect(plan).toMatchObject({ action: "recover", version: "2.0.2", createTag: false })
  })

  it("allocates a new version when main still carries the last release", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1", "2.0.2"],
        tags: { "2.0.2": "release-sha" },
        publishedGitHead: "release-sha",
      }),
    )
    expect(plan).toMatchObject({ action: "publish", version: "2.0.3", prepared: false })
  })

  it("refuses to collide with an existing tag", () => {
    const plan = planRelease(releaseInput({ tags: { "2.0.2": "different-sha" } }))
    expect(plan.action).toBe("fail")
    expect(plan.reason).toContain("immutable")
  })

  it("refuses stale candidates that would move next backwards", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.4",
        versions: ["2.0.1", "2.0.5"],
        distTags: { latest: "2.0.1", next: "2.0.5" },
        tags: { "2.0.4": "sha-main" },
      }),
    )
    expect(plan.action).toBe("fail")
    expect(plan.reason).toContain("backwards")
  })

  it("publishes a tagged commit when publish failed after tagging", () => {
    const plan = planRelease(
      releaseInput({
        packageVersion: "2.0.2",
        versions: ["2.0.1"],
        distTags: { latest: "2.0.1", next: "2.0.1" },
        tags: { "2.0.2": "sha-main" },
      }),
    )
    expect(plan).toMatchObject({ action: "publish", version: "2.0.2", prepared: true, createTag: false })
  })
})

describe("stable promotion planning", () => {
  it("promotes a verified candidate without rebuilding", () => {
    expect(planPromotion(promotionInput()).action).toBe("promote")
  })

  it("treats an already-promoted version as idempotent metadata recovery", () => {
    expect(planPromotion(promotionInput({ latestVersion: "2.0.2" })).action).toBe("already")
  })

  it("rejects downgrades, ranges, and unknown versions", () => {
    expect(planPromotion(promotionInput({ latestVersion: "2.0.3" })).reason).toContain("backwards")
    expect(planPromotion(promotionInput({ version: "^2.0.0" })).reason).toContain("exact stable SemVer")
    expect(planPromotion(promotionInput({ version: "2.0.2-beta.1" })).reason).toContain("exact stable SemVer")
    expect(planPromotion(promotionInput({ published: false })).reason).toContain("not published")
  })

  it("rejects unauthorized refs and untrusted sources", () => {
    expect(planPromotion(promotionInput({ ref: "refs/heads/feature" })).reason).toContain("refs/heads/main")
    expect(planPromotion(promotionInput({ sourceOnMain: false })).reason).toContain("not on main")
    expect(planPromotion(promotionInput({ tagSHA: null })).reason).toContain("tag")
    expect(planPromotion(promotionInput({ releaseExists: false })).reason).toContain("release")
  })

  it("requires the tag metadata to record the requested version", () => {
    expect(planPromotion(promotionInput({ tagVersion: "2.0.3" })).reason).toContain("records version 2.0.3")
    expect(planPromotion(promotionInput({ tagVersion: null })).reason).toContain("records version missing")
  })

  it("refuses a stale candidate that is older than next", () => {
    expect(planPromotion(promotionInput({ nextVersion: "2.0.3" })).reason).toContain("older than next")
  })

  it("fails closed on identity and integrity mismatches", () => {
    expect(planPromotion(promotionInput({ publishedGitHead: "other" })).reason).toContain("gitHead")
    expect(planPromotion(promotionInput({ registryIntegrity: "sha512-other" })).reason).toContain("integrity")
    expect(planPromotion(promotionInput({ artifactIntegrity: null })).reason).toContain("integrity")
  })
})

describe("version files", () => {
  it("writes and verifies package, plugin, marketplace, and runtime versions", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-version-"))
    try {
      mkdirSync(path.join(directory, "src"), { recursive: true })
      mkdirSync(path.join(directory, ".agents/plugins"), { recursive: true })
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "fixture", version: "2.0.1" })}\n`)
      writeFileSync(path.join(directory, "plugin.json"), `${JSON.stringify({ name: "flowgraph", version: "2.0.1" })}\n`)
      writeFileSync(
        path.join(directory, ".agents/plugins/marketplace.json"),
        `${JSON.stringify({ plugins: [{ name: "flowgraph", source: { version: "2.0.1" } }] })}\n`,
      )
      writeFileSync(path.join(directory, "src/version.ts"), 'export const PLUGIN_VERSION = "2.0.1"\n')

      writeVersionFiles(directory, "2.0.2")
      expect(verifyVersionFiles(directory)).toBe("2.0.2")

      writeFileSync(path.join(directory, "plugin.json"), `${JSON.stringify({ name: "flowgraph", version: "2.0.1" })}\n`)
      expect(() => verifyVersionFiles(directory, "2.0.2")).toThrow(/do not agree/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("reads the version recorded by a release tag without checking it out", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-tag-version-"))
    try {
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" })
        expect(result.status, result.stderr).toBe(0)
        return result.stdout.trim()
      }
      mkdirSync(path.join(directory, "src"), { recursive: true })
      mkdirSync(path.join(directory, ".agents/plugins"), { recursive: true })
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "fixture", version: "2.0.2" })}\n`)
      writeFileSync(path.join(directory, "plugin.json"), `${JSON.stringify({ name: "flowgraph", version: "2.0.2" })}\n`)
      writeFileSync(
        path.join(directory, ".agents/plugins/marketplace.json"),
        `${JSON.stringify({ plugins: [{ name: "flowgraph", source: { version: "2.0.2" } }] })}\n`,
      )
      writeFileSync(path.join(directory, "src/version.ts"), 'export const PLUGIN_VERSION = "2.0.2"\n')
      git("init", "-b", "main")
      git("config", "user.name", "Release test")
      git("config", "user.email", "release@example.com")
      git("add", ".")
      git("commit", "-m", "release: v2.0.2")
      git("tag", "-a", "v2.0.2", "-m", "release: v2.0.2")

      expect(readTagVersion(directory, "v2.0.2")).toBe("2.0.2")

      writeFileSync(path.join(directory, "plugin.json"), `${JSON.stringify({ name: "flowgraph", version: "9.9.9" })}\n`)
      git("commit", "-am", "mismatched tag")
      git("tag", "-a", "v9.9.9", "-m", "mismatched tag")
      expect(() => readTagVersion(directory, "v9.9.9")).toThrow(/do not agree/)
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("release CLI", () => {
  it("uses npm registry data and prints a publish plan", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-cli-"))
    try {
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "fixture", version: "2.0.1" })}\n`)
      const npm = shim(
        directory,
        `case "$*" in
  *"dist-tags"*) echo '{"latest":"2.0.1","next":"2.0.1"}' ;;
  *"versions"*) echo '["1.0.0","2.0.1"]' ;;
  *) echo '{"gitHead":"old-release","dist":{"integrity":"sha512-old"}}' ;;
esac`,
      )
      const result = spawnSync(
        bun,
        [script, "plan-release", "--bump", "patch", "--source-sha", "sha-main", "--tags", "{}", "--cwd", directory],
        { encoding: "utf8", env: { ...process.env, FLOWGRAPH_NPM: npm, GITHUB_ACTIONS: "" } },
      )
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ action: "publish", version: "2.0.2", prepared: false })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("rejects a recovery dispatch for a commit outside main history", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-cli-"))
    try {
      const git = (...args: string[]) => {
        const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" })
        expect(result.status, result.stderr).toBe(0)
        return result.stdout.trim()
      }
      git("init", "-b", "main")
      git("config", "user.name", "Release test")
      git("config", "user.email", "release@example.com")
      writeFileSync(path.join(directory, "package.json"), '{"name":"fixture","version":"2.0.1"}\n')
      git("add", "package.json")
      git("commit", "-m", "initial")
      git("update-ref", "refs/remotes/origin/main", git("rev-parse", "HEAD"))
      git("checkout", "-b", "feature")
      writeFileSync(path.join(directory, "feature.txt"), "feature\n")
      git("add", "feature.txt")
      git("commit", "-m", "feature")
      const result = spawnSync(
        bun,
        [script, "plan-release", "--source-sha", git("rev-parse", "HEAD"), "--tags", "{}", "--cwd", directory],
        { encoding: "utf8", env: { ...process.env, FLOWGRAPH_NPM: path.join(directory, "missing-npm") } },
      )
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("not on main")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("fails closed when the registry is unavailable", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-cli-"))
    try {
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "fixture", version: "2.0.1" })}\n`)
      const npm = shim(directory, `echo "EAI_AGAIN registry unavailable" >&2; exit 1`)
      const result = spawnSync(
        bun,
        [script, "plan-release", "--bump", "patch", "--source-sha", "sha-main", "--tags", "{}", "--cwd", directory],
        { encoding: "utf8", env: { ...process.env, FLOWGRAPH_NPM: npm, GITHUB_ACTIONS: "" } },
      )
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("registry unavailable")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it("fails closed when Actions cannot verify origin/main", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "flowgraph-release-cli-"))
    try {
      writeFileSync(path.join(directory, "package.json"), `${JSON.stringify({ name: "fixture", version: "2.0.1" })}\n`)
      const result = spawnSync(
        bun,
        [script, "plan-release", "--bump", "patch", "--source-sha", "sha-main", "--tags", "{}", "--cwd", directory],
        { encoding: "utf8", env: { ...process.env, FLOWGRAPH_NPM: path.join(directory, "missing-npm"), GITHUB_ACTIONS: "true" } },
      )
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain("origin/main is unavailable")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})

describe("release workflows", () => {
  const readWorkflow = (name: string) => parseYAML(readFileSync(path.join(root, ".github/workflows", name), "utf8")) as any

  it("publishes only package-affecting main pushes to next", () => {
    const release = readWorkflow("release.yml")
    expect(release.on.push.branches).toEqual(["main"])
    expect(release.on.push.tags).toBeUndefined()
    expect(release.on.push.paths).toContain("src/**")
    expect(release.on.push.paths).toContain("package.json")
    expect(release.on.push.paths).toContain("scripts/**")
    expect(release.on.workflow_dispatch.inputs.bump.default).toBe("patch")
    expect(release.on.workflow_dispatch.inputs.sha).toBeDefined()
    expect(release.concurrency.group).toBe("npm-publication")
    expect(release.permissions).toMatchObject({ contents: "write", "id-token": "write" })
    expect(JSON.stringify(release)).not.toContain("--tag latest")
    expect(JSON.stringify(release)).toContain("--tag next")
  })

  it("runs every gate before packaging and publishing", () => {
    const release = readWorkflow("release.yml")
    const steps = release.jobs.candidate.steps as Array<{ name?: string }>
    const names = steps.map((step) => step.name ?? "")
    const typecheck = names.indexOf("Typecheck")
    const tests = names.indexOf("Tests")
    const pinned = names.indexOf("Pinned OpenCode integration")
    const build = names.indexOf("Build package")
    const pack = names.indexOf("Pack and verify candidate tarball")
    const publish = names.indexOf("Publish candidate to next")
    expect(typecheck).toBeGreaterThan(-1)
    expect(tests).toBeGreaterThan(typecheck)
    expect(pinned).toBeGreaterThan(tests)
    expect(build).toBeGreaterThan(pinned)
    expect(pack).toBeGreaterThan(build)
    expect(publish).toBeGreaterThan(pack)
  })

  it("promotes only explicit versions from main without publishing or rebuilding", () => {
    const promote = readWorkflow("promote.yml")
    const release = readWorkflow("release.yml")
    expect(promote.on.workflow_dispatch.inputs.version.required).toBe(true)
    expect(promote.jobs.promote.if).toContain("refs/heads/main")
    expect(promote.concurrency.group).toBe(release.concurrency.group)
    expect(promote.permissions).toMatchObject({ contents: "write", "id-token": "write" })
    const text = JSON.stringify(promote)
    expect(text).toContain("npm dist-tag add")
    expect(text).not.toContain("npm publish")
    expect(text).not.toContain("bun run build")
    expect(text).toContain("--prerelease=false")
  })

  it("keeps local npm publish on the next tag", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { publishConfig?: { tag?: string } }
    expect(pkg.publishConfig?.tag).toBe("next")
    expect(packageJSON.version).toMatch(/^\d+\.\d+\.\d+$/u)
  })
})
