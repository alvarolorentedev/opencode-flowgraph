#!/usr/bin/env bun
// The protected release.yml and promote.yml invoke this path; every command is
// implemented once in release.ts.
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("./release.ts", import.meta.url))
process.exit(spawnSync("bun", [script, ...process.argv.slice(2)], { stdio: "inherit" }).status ?? 1)
