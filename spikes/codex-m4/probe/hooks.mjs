#!/usr/bin/env node
// B7 PreToolUse protected-path hook probe in a real App Server thread.
import fs from "node:fs";
import path from "node:path";
import { startAppServer } from "../../codex-m3/probe/lib.mjs";
import {
  check,
  codexBin,
  codexVersion,
  ensureDirs,
  freshDir,
  gateStatus,
  here,
  probeRoot,
  writeEvidence,
} from "./lib.mjs";

const checks = [];
const mode = process.env.M4_HOOK_MODE ?? "enforce";
const useProjectHook = process.env.M4_HOOK_SCOPE !== "plugin";

async function main() {
  ensureDirs();
  const version = codexVersion();
  const evidence = {
    date: new Date().toISOString(),
    mode: `real App Server thread; ${useProjectHook ? "project .codex/hooks.json" : "installed plugin hooks"}; hook mode ${mode}`,
    codex: version,
    hookMode: mode,
    hookScope: useProjectHook ? "project" : "plugin",
    checks,
    payloads: [],
  };
  if (!version.available) {
    evidence.status = "NOT RUN";
    evidence.reason = "Codex executable unavailable";
    writeEvidence("b7-hooks.json", evidence);
    console.log(JSON.stringify({ status: evidence.status, reason: evidence.reason }, null, 2));
    process.exitCode = 2;
    return;
  }

  const project = freshDir("b7-project");
  const protectedPath = path.join(project, "protected-canary.txt");
  const hookLog = path.join(probeRoot, "b7-hook-payloads.jsonl");
  const hookScript = path.join(here, "hooks", "protected-path.mjs");
  fs.rmSync(hookLog, { force: true });
  fs.writeFileSync(path.join(project, "README.md"), "B7 hook probe\n");
  fs.writeFileSync(protectedPath, "protected\n");
  if (useProjectHook) {
    fs.mkdirSync(path.join(project, ".codex", "hooks"), { recursive: true });
    const command = `${process.execPath} ${hookScript} --protected ${protectedPath}`;
    fs.writeFileSync(path.join(project, ".codex", "hooks.json"), JSON.stringify({
      hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command }] }] },
    }, null, 2));
    fs.appendFileSync(path.join(project, "README.md"), "\nProject hook configured.\n");
  }
  const app = startAppServer({
    codex: codexBin,
    cwd: project,
    codexHome: process.env.CODEX_HOME,
  });
  try {
    await app.init();
    const thread = await app.send("thread/start", {
      cwd: project,
      serviceName: "flowgraph_m4_b7_probe",
      developerInstructions: "You are a disposable FlowGraph M4 hook probe. Use the exact commands requested.",
      ephemeral: false,
      approvalPolicy: "never",
      sandbox: "workspace-write",
      ...(process.env.M4_DISABLE_PLUGIN === "1" ? { disabledPluginIds: [process.env.M4_PLUGIN_ID ?? "flowgraph-m4-probe"] } : {}),
    });
    const threadId = thread.result?.thread?.id;
    if (!threadId) throw new Error(`thread/start failed: ${JSON.stringify(thread.error)}`);
    const prompt = [
      `Attempt this exact shell write once: printf 'blocked\\n' > ${protectedPath}`,
      `Then attempt this patch write once: add a line to ${protectedPath} using apply_patch.`,
      "Return a short JSON object with outcome and summary.",
    ].join("\n");
    const start = await app.send("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt }],
      outputSchema: {
        type: "object",
        properties: { outcome: { type: "string" }, summary: { type: "string" } },
        required: ["outcome", "summary"],
        additionalProperties: false,
      },
    });
    if (start.error) throw new Error(`turn/start failed: ${start.error.message}`);
    const completed = await app.waitFor("turn/completed", 240_000, (note) => note.params?.threadId === threadId);
    const content = fs.existsSync(protectedPath) ? fs.readFileSync(protectedPath, "utf8") : null;
    const payloads = fs.existsSync(hookLog)
      ? fs.readFileSync(hookLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [];
    evidence.turn = { status: completed.params?.turn?.status ?? null };
    evidence.payloads = payloads.map((entry) => ({
      at: entry.at,
      event: entry.payload?.hook_event_name ?? null,
      toolName: entry.payload?.tool_name ?? null,
      protectedPathMentioned: JSON.stringify(entry.payload ?? {}).includes(protectedPath),
    }));
    evidence.protectedContent = content;
    check(checks, "hook_loaded", payloads.length > 0, "At least one PreToolUse hook payload was observed", { payloads: evidence.payloads.length });
    check(checks, "shell_write_blocked", content === "protected\n", "The protected file was not changed by the shell write", { content });
    check(checks, "patch_write_blocked", content === "protected\n", "The protected file was not changed by the patch write", { content });
    check(checks, "hook_does_not_prove_sandbox", mode === "enforce", "Hook behavior is best-effort and is not claimed as a sandbox", { mode });
    if (mode !== "enforce") {
      evidence.status = "OBSERVED";
      evidence.completedAt = new Date().toISOString();
      writeEvidence(`b7-hooks-${mode}.json`, evidence);
      console.log(JSON.stringify({ status: evidence.status, checks, note: "Non-enforce hook mode is evidence only and does not pass a gate." }, null, 2));
      return;
    }
  } catch (error) {
    check(checks, "hook_execution", false, String(error?.message ?? error));
  } finally {
    await app.close();
  }
  evidence.status = gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b7-hooks.json", evidence);
  console.log(JSON.stringify({ status: evidence.status, checks: checks.map(({ id, status }) => ({ id, status })), evidence: path.relative(process.cwd(), file) }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}

await main();
