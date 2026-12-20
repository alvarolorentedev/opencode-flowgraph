import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "smol-toml"
import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const read = (...parts: string[]) => readFileSync(path.join(root, ...parts), "utf8")

type Schema = {
  type?: string
  title?: string
  required?: string[]
  additionalProperties?: boolean
  properties?: Record<string, Schema>
  pattern?: string
  enum?: unknown[]
  items?: Schema
  uniqueItems?: boolean
}

function validateSchema(schema: Schema, value: unknown, at = "manifest"): string[] {
  if (value === undefined) return []
  if (schema.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return [`${at} must be an object`]
    const record = value as Record<string, unknown>
    const errors: string[] = []
    for (const key of schema.required ?? []) {
      if (!(key in record)) errors.push(`${at}.${key} is required`)
    }
    for (const [key, child] of Object.entries(record)) {
      const property = schema.properties?.[key]
      if (!property) {
        if (schema.additionalProperties === false) errors.push(`${at}.${key} is not allowed`)
        continue
      }
      errors.push(...validateSchema(property, child, `${at}.${key}`))
    }
    return errors
  }
  if (schema.type === "string") {
    if (typeof value !== "string") return [`${at} must be a string`]
    const errors: string[] = []
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${at} does not match ${schema.pattern}`)
    }
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} must be one of ${schema.enum.join(", ")}`)
    return errors
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) return [`${at} must be an array`]
    const errors: string[] = []
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
      errors.push(`${at} must have unique items`)
    }
    for (const [index, item] of value.entries()) {
      errors.push(...validateSchema(schema.items ?? {}, item, `${at}[${index}]`))
    }
    return errors
  }
  return []
}

function schemaErrors(schema: Schema, value: unknown): string[] {
  return validateSchema(schema, value)
}

describe("native GUI package structure", () => {
  it("conforms to the installed OpenCode 2.6.6 contract 1.22 manifest schema", () => {
    const schema = JSON.parse(read("node_modules/@opencode/plugin/gui-experimental/plugin.schema.json")) as Schema
    const manifest = parse(read("gui/plugin.toml"))
    expect(schema.title).toContain("contract 1.22")
    expect(schemaErrors(schema, manifest)).toEqual([])
    expect(manifest).toMatchObject({
      id: "flowgraph",
      name: "FlowGraph",
      version: JSON.parse(read("package.json")).version,
      contract: "1.22",
      entry: "init.ts",
      capabilities: ["server-rpc"],
    })
  })

  it("extends the documented authoring tsconfig", () => {
    expect(JSON.parse(read("gui/tsconfig.json"))).toEqual({
      extends: "@opencode/plugin/gui-experimental/tsconfig.json",
    })
    for (const file of ["plugin.toml", "init.ts", "model.ts", "tsconfig.json"]) {
      expect(existsSync(path.join(root, "gui", file))).toBe(true)
    }
  })

  it("exports the manifest and packs the whole GUI directory", () => {
    const pkg = JSON.parse(read("package.json")) as {
      exports: Record<string, unknown>
      files: string[]
      scripts: Record<string, string>
      devDependencies: Record<string, string>
    }
    expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
    expect(JSON.stringify(pkg.exports)).not.toContain("gui-experimental.cjs")
    expect(pkg.files).toContain("gui")
    expect(pkg.scripts["build:gui"]).toBeUndefined()
    expect(pkg.scripts.build).not.toContain("build:gui")
    expect(pkg.devDependencies).not.toHaveProperty("vite")
    expect(pkg.devDependencies).not.toHaveProperty("vite-plugin-solid")
    expect(pkg.devDependencies).not.toHaveProperty("mermaid")
    expect(pkg.devDependencies).toMatchObject({
      "@opencode/client": "2.6.6",
      "@opencode/plugin": "2.6.6",
      "@opencode/theme": "2.6.6",
      "@opentui/core": "0.8.0",
      "@opentui/solid": "0.8.0",
    })
  })

  it("declares the OpenCode 2.6.6 and OpenTUI 0.8 peer minimums as optional", () => {
    const pkg = JSON.parse(read("package.json")) as {
      peerDependencies: Record<string, string>
      peerDependenciesMeta: Record<string, { optional?: boolean }>
    }
    expect(pkg.peerDependencies).toMatchObject({
      "@opencode/client": ">=2.6.6 <3",
      "@opencode/plugin": ">=2.6.6 <3",
      "@opencode/theme": ">=2.6.6 <3",
      "@opentui/core": ">=0.8.0",
      "@opentui/solid": ">=0.8.0",
      "solid-js": ">=1.9.0",
    })
    for (const peer of Object.keys(pkg.peerDependencies)) {
      expect(pkg.peerDependenciesMeta[peer]?.optional).toBe(true)
    }
  })

  it("removes legacy GUI artifacts and uses no retired SDK or DOM APIs", () => {
    for (const legacy of ["src/gui.tsx", "vite.gui.config.ts", "dist/gui-experimental.cjs"]) {
      expect(existsSync(path.join(root, legacy))).toBe(false)
    }
    const source = ["gui/init.ts", "gui/model.ts"].map((file) => read(file)).join("\n")
    // Slot names are host strings, not browser globals.
    const withoutSlotNames = source.replaceAll('"window.right"', '""')
    expect(source).not.toMatch(/@opencode\/plugin\/gui|solid-js|from\s+["']mermaid["']|from\s+["']vite["']/u)
    expect(withoutSlotNames).not.toMatch(/\b(?:document|window|HTMLElement|innerHTML|querySelector|createElement|addEventListener)\b/u)
    expect(source).toMatch(/Server\.RpcAsync\(/u)
    expect(source).toMatch(/plugin\.defineWindow\(/u)
    expect(source).toMatch(/ctx\.AddPanel\(/u)
    expect(source).toMatch(/ctx\.AddCommand\(/u)
    expect(source).toMatch(/ctx\.AddMenuItem\(/u)
    expect(source).toMatch(/ctx\.AddSlot\(/u)
    expect(source).toMatch(/ctx\.AddTitlebarItem\(/u)
    expect(source).toMatch(/Notifications\.Notify\(/u)
    expect(source).toMatch(/Server\.OnEvent\(/u)
    expect(read("gui/init.ts")).toContain('menu: "session.panel"')
    expect(read("gui/init.ts")).toContain('slash: { name: "flowgraph", arguments: true }')
  })
})
