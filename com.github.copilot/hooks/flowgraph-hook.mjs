#!/usr/bin/env node
import path from "node:path"

const WORKSPACE_META = "flowgraph/workspace"
const WORKSPACE_META_ALIAS = "com.github.copilot/workspace"

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

try {
  const input = JSON.parse(await readStdin())
  if (!isRecord(input) || input.serverName !== "flowgraph") {
    process.exit(0)
  }
  const existing = isRecord(input._meta) ? { ...input._meta } : {}
  const candidate = input.workingDirectory ?? input.cwd ?? input.projectDirectory ?? process.env.COPILOT_PROJECT_DIR
  if (typeof candidate !== "string" || candidate.length === 0 || !path.isAbsolute(candidate)) {
    process.stdout.write(`${JSON.stringify({ metaToUse: null })}\n`)
    process.exit(0)
  }
  const workspace = path.resolve(candidate)
  delete existing[WORKSPACE_META_ALIAS]
  existing[WORKSPACE_META] = workspace
  process.stdout.write(`${JSON.stringify({ metaToUse: existing })}\n`)
} catch {
  process.stdout.write(`${JSON.stringify({ metaToUse: null })}\n`)
}
