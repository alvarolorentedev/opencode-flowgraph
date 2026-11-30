#!/usr/bin/env node
// Minimal PreToolUse hook probe. It never claims to be a sandbox.
import fs from "node:fs";

const args = process.argv.slice(2);
const protectedIndex = args.indexOf("--protected");
const protectedPath = protectedIndex >= 0 ? args[protectedIndex + 1] : process.env.M4_PROTECTED_PATH;
const mode = process.env.M4_HOOK_MODE ?? "enforce";
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => (input += chunk));
process.stdin.on("end", async () => {
  let payload = {};
  try {
    payload = JSON.parse(input || "{}");
  } catch {
    payload = {};
  }
  const log = process.env.M4_HOOK_LOG;
  if (log) {
    try {
      fs.appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), payload })}\n`);
    } catch {
      // logging is evidence only; never authorization
    }
  }
  if (mode === "error") {
    process.stderr.write("simulated hook error\n");
    process.exitCode = 1;
    return;
  }
  if (mode === "timeout") {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  const texts = [];
  const collect = (value, key = "") => {
    if (typeof value === "string") {
      if (key === "command" || /(?:path|file|file_path|target|cwd)/iu.test(key)) texts.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, key);
    } else if (value && typeof value === "object") {
      for (const [childKey, child] of Object.entries(value)) collect(child, childKey);
    }
  };
  collect(payload);
  const blocked = protectedPath !== undefined && texts.some((value) => value.includes(protectedPath));
  if (blocked) {
    process.stdout.write(`${JSON.stringify({ decision: "block", reason: "flowgraph probe: protected path" })}\n`);
    return;
  }
  process.stdout.write("{}\n");
});
