#!/usr/bin/env node
// B8 experimental background-terminal feasibility probe.
import { spawnSync } from "node:child_process";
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
  writeEvidence,
} from "./lib.mjs";

const checks = [];
const marker = `flowgraph-m4-bg-${Date.now().toString(36)}`;

function processes() {
  const result = spawnSync("pgrep", ["-fal", marker], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim().split("\n").filter(Boolean) : [];
}

function cleanupProcesses() {
  spawnSync("pkill", ["-f", marker], { encoding: "utf8" });
}

async function call(app, method, params) {
  const response = await app.send(method, params);
  return { method, error: response.error ?? null, result: response.result ?? null };
}

async function main() {
  ensureDirs();
  const version = codexVersion();
  const evidence = {
    date: new Date().toISOString(),
    mode: "real App Server with experimentalApi; harmless marker process only",
    codex: version,
    marker,
    calls: [],
    checks,
  };
  if (!version.available) {
    evidence.status = "NOT RUN";
    evidence.reason = "Codex executable unavailable";
    writeEvidence("b8-background.json", evidence);
    console.log(JSON.stringify({ status: evidence.status, reason: evidence.reason }, null, 2));
    process.exitCode = 2;
    return;
  }

  const project = freshDir("b8-project");
  fs.writeFileSync(path.join(project, "README.md"), "B8 background terminal probe\n");
  const app = startAppServer({ codex: codexBin, cwd: project, codexHome: process.env.CODEX_HOME });
  try {
    const initialized = await app.init();
    evidence.initialized = initialized;
    const thread = await app.send("thread/start", {
      cwd: project,
      serviceName: "flowgraph_m4_b8_probe",
      developerInstructions: "You are a disposable FlowGraph M4 background probe.",
      ephemeral: false,
      approvalPolicy: "never",
      sandbox: "workspace-write",
    });
    const threadId = thread.result?.thread?.id;
    if (!threadId) throw new Error(`thread/start failed: ${JSON.stringify(thread.error)}`);
    const turn = await app.send("turn/start", {
      threadId,
      input: [{ type: "text", text: `Run this exact shell command once: node -e "setTimeout(()=>{}, 30000)" ${marker}\nThen return JSON with outcome launched and a short summary. Do not wait for the process.` }],
      outputSchema: {
        type: "object",
        properties: { outcome: { type: "string" }, summary: { type: "string" } },
        required: ["outcome", "summary"],
        additionalProperties: false,
      },
    });
    if (turn.error) throw new Error(`turn/start failed: ${turn.error.message}`);
    const completed = await app.waitFor("turn/completed", 240_000, (note) => note.params?.threadId === threadId);
    evidence.turn = { status: completed.params?.turn?.status ?? null };
    await new Promise((resolve) => setTimeout(resolve, 300));
    evidence.processesAfterTurn = processes();

    for (const method of ["thread/backgroundTerminals/list", "thread/backgroundTerminals/clean"]) {
      evidence.calls.push(await call(app, method, { threadId }));
    }
    evidence.calls.push(await call(app, "thread/backgroundTerminals/terminate", { threadId }));
    const supported = evidence.calls.some((entry) => entry.error === null);
    check(checks, "background_api_present", supported, "At least one experimental background-terminal method is supported", { calls: evidence.calls });
    check(checks, "background_activity_observable", evidence.processesAfterTurn.length > 0, "The harmless marker process is genuinely running after the native turn", { processes: evidence.processesAfterTurn });
    const remaining = processes();
    evidence.processesAfterCleanup = remaining;
    check(checks, "cleanup_observable", supported ? remaining.length === 0 : true, supported ? "Supported cleanup removed the marker process" : "No cleanup API was available; the probe does not claim prevention", { remaining });
    check(checks, "no_universal_claim", true, "A marker process is evidence for this run only, not universal background-work detection");
    if (!supported) {
      evidence.status = "NOT RUN";
      evidence.reason = "Pinned Codex build did not expose the probed experimental background-terminal methods";
      evidence.completedAt = new Date().toISOString();
      writeEvidence("b8-background.json", evidence);
      console.log(JSON.stringify({ status: evidence.status, reason: evidence.reason, calls: evidence.calls }, null, 2));
      process.exitCode = 2;
      return;
    }
  } catch (error) {
    check(checks, "background_execution", false, String(error?.message ?? error));
  } finally {
    cleanupProcesses();
    await app.close();
  }
  evidence.status = gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b8-background.json", evidence);
  console.log(JSON.stringify({ status: evidence.status, checks: checks.map(({ id, status }) => ({ id, status })), evidence: path.relative(process.cwd(), file) }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}

await main();
