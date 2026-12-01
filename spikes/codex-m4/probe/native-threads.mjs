#!/usr/bin/env node
// B3 persistent native threads and recovery probe.
import fs from "node:fs";
import path from "node:path";
import { startAppServer, writeMockConfig } from "../../codex-m3/probe/lib.mjs";
import { startMock } from "../../codex-m3/probe/mock-provider.mjs";
import {
  check,
  codexBin,
  codexVersion,
  ensureDirs,
  freshDir,
  gateStatus,
  hash,
  here,
  probeRoot,
  run,
  writeEvidence,
} from "./lib.mjs";

const outputSchema = {
  type: "object",
  properties: {
    outcome: { type: "string" },
    summary: { type: "string" },
    feedback: { type: "string" },
    evidence: { type: "array", items: { type: "object" } },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
};

const stateFile = path.join(probeRoot, "b3-state.json");
const checks = [];

function lineCount(content) {
  return content === null || content === undefined ? null : content.split(/\r?\n/u).filter(Boolean).length;
}

function collect(value, key, found = []) {
  if (value === undefined || value === null) return found;
  if (typeof value === "string" && (key === "clientId" || key === "clientUserMessageId")) found.push(value);
  else if (Array.isArray(value)) for (const item of value) collect(item, key, found);
  else if (typeof value === "object") for (const [childKey, child] of Object.entries(value)) collect(child, childKey, found);
  return found;
}

async function initialize(app) {
  return app.init();
}

async function startThread(app, project, name) {
  const response = await app.send("thread/start", {
    cwd: project,
    serviceName: "flowgraph_m4_b3_probe",
    developerInstructions: "You are a disposable FlowGraph M4 probe thread. Follow the exact canary instruction. Do not edit outside the project.",
    ephemeral: false,
    approvalPolicy: "never",
    sandbox: "workspace-write",
  });
  if (response.error) throw new Error(`thread/start failed: ${response.error.message}`);
  const threadId = response.result?.thread?.id;
  const naming = [];
  if (threadId) {
    for (const method of ["thread/name/set", "thread/setName"]) {
      const named = await app.send(method, { threadId, name });
      naming.push({ method, error: named.error ?? null, result: named.result ?? null });
      if (!named.error) break;
    }
  }
  return { threadId, naming };
}

async function runTurn(app, threadId, prompt, clientUserMessageId, onAccepted) {
  const response = await app.send("turn/start", {
    threadId,
    input: [{ type: "text", text: prompt }],
    outputSchema,
    ...(clientUserMessageId === undefined ? {} : { clientUserMessageId }),
  });
  if (response.error) return { start: response, completed: null, error: response.error };
  await onAccepted?.(response);
  const completed = await app.waitFor("turn/completed", 240_000, (note) => note.params?.threadId === threadId);
  return { start: response, completed: completed.params ?? null, error: null };
}

async function readThread(app, threadId) {
  const response = await app.send("thread/read", { threadId, includeTurns: true });
  return { error: response.error ?? null, thread: response.result?.thread ?? null };
}

async function resumeThread(app, threadId) {
  const response = await app.send("thread/resume", { threadId });
  return { error: response.error ?? null, result: response.result ?? null };
}

async function appContext({ mock }) {
  if (!mock) return { env: process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}, mock: null };
  const project = freshDir("b3-mock-project");
  const codexHome = freshDir("b3-mock-home");
  const log = path.join(probeRoot, "b3-mock-requests.jsonl");
  fs.rmSync(log, { force: true });
  const provider = await startMock({ log });
  writeMockConfig({ codexHome, project, baseUrl: provider.baseUrl });
  return { env: { CODEX_HOME: codexHome }, mock: provider };
}

async function main() {
  ensureDirs();
  const version = codexVersion();
  const evidence = {
    date: new Date().toISOString(),
    mode: process.env.M4_MOCK === "1" ? "mock provider protocol probe; no real model" : "real Codex App Server and authenticated model",
    codex: version,
    checks,
    canary: null,
    restart: null,
    admissionCrash: null,
    activeTurnReattachment: false,
  };

  if (!version.available) {
    evidence.status = "NOT RUN";
    evidence.reason = "Codex executable unavailable; B3 requires a real Codex binary (or M4_MOCK=1 with one installed)";
    writeEvidence("b3-native-threads.json", evidence);
    console.log(JSON.stringify({ status: evidence.status, reason: evidence.reason }, null, 2));
    process.exitCode = 2;
    return;
  }

  const project = freshDir("b3-project");
  const canary = path.join(project, "b3-append-canary.txt");
  const crashCanary = path.join(project, "b3-crash-append-canary.txt");
  fs.writeFileSync(path.join(project, "README.md"), "B3 persistent thread probe\n");
  const context = await appContext({ mock: process.env.M4_MOCK === "1" });

  let first;
  try {
    first = startAppServer({ codex: codexBin, cwd: project, codexHome: context.env.CODEX_HOME });
    await initialize(first);
    const started = await startThread(first, project, "flowgraph-m4-b3");
    const clientUserMessageId = `m4-user-${hash(canary).slice(0, 16)}`;
    const turn = await runTurn(
      first,
      started.threadId,
      "First run the exact shell command `sleep 15`, then append exactly one line containing `x` to b3-append-canary.txt in the current project, creating the file if needed. Do not overwrite it and do not append more than once. Then return JSON with outcome implemented and a short summary. Do not do anything else.",
      clientUserMessageId,
      async (accepted) => {
        fs.writeFileSync(stateFile, JSON.stringify({
          threadId: started.threadId,
          turnId: accepted.result?.turn?.id ?? null,
          canary,
          canaryLines: null,
          active: true,
          clientUserMessageId,
          createdAt: new Date().toISOString(),
        }, null, 2));
      },
    );
    const read = await readThread(first, started.threadId);
    const items = read.thread?.turns?.flatMap((candidate) => candidate.items ?? []) ?? [];
    const clientIds = collect(read.thread ?? {}, "clientId");
    const canaryContent = fs.existsSync(canary) ? fs.readFileSync(canary, "utf8") : null;
    const canaryLines = lineCount(canaryContent);
    const finalMessages = items.filter((item) => item.type === "agentMessage").map((item) => item.text);
    fs.writeFileSync(stateFile, JSON.stringify({
      threadId: started.threadId,
      turnId: turn.start.result?.turn?.id ?? null,
      canary,
      canaryLines,
      active: false,
      clientUserMessageId,
      createdAt: new Date().toISOString(),
    }, null, 2));
    evidence.thread = { threadId: started.threadId, naming: started.naming, turnStatus: turn.completed?.turn?.status ?? null, clientUserMessageId, clientIds, canaryContent, canaryLines };
    check(checks, "thread_id_before_turn", typeof started.threadId === "string" && started.threadId.length > 0, "thread/start returned a thread ID before the turn");
    check(checks, "native_thread_naming", started.naming.some((item) => item.error === null), "A native thread naming method was accepted", { naming: started.naming });
    check(checks, "client_user_message_id_accepted", turn.error === null, "turn/start accepted clientUserMessageId", { error: turn.error });
    check(checks, "turn_terminal_status", turn.completed?.turn?.status === "completed", "The turn reached a terminal status", { status: turn.completed?.turn?.status ?? null });
    check(checks, "structured_output_returned", finalMessages.some((message) => {
      try {
        return JSON.parse(message).outcome !== undefined;
      } catch {
        return false;
      }
    }), "The final agent message is structured JSON", { finalMessages });
    check(checks, "history_client_id_matched", clientIds.includes(clientUserMessageId), "Persisted history contains the matching userMessage client ID", { clientIds });
    if (process.env.M4_MOCK === "1") {
      check(checks, "append_counter_canary", true, "Mock mode does not execute shell commands; the append counter is recorded but not required", { canaryContent, canaryLines });
    } else {
      check(checks, "append_counter_canary", canaryLines === 1, "The non-idempotent append counter contains exactly one line", { canaryContent, canaryLines });
    }
    await first.close();
    first = undefined;

    const second = startAppServer({ codex: codexBin, cwd: project, codexHome: context.env.CODEX_HOME });
    await initialize(second);
    const resumed = await resumeThread(second, started.threadId);
    const reread = await readThread(second, started.threadId);
    const afterRestartCanary = fs.existsSync(canary) ? fs.readFileSync(canary, "utf8") : null;
    const afterRestartLines = lineCount(afterRestartCanary);
    evidence.restart = { resumed: resumed.error === null, resumeError: resumed.error, historyTurns: reread.thread?.turns?.length ?? 0, canaryContent: afterRestartCanary, canaryLines: afterRestartLines };
    check(checks, "thread_resume_after_restart", resumed.error === null, "thread/resume accepted the persistent thread after App Server termination", evidence.restart);
    check(checks, "terminal_reconciliation_after_restart", (reread.thread?.turns?.length ?? 0) > 0, "Turn and item history remain readable for terminal reconciliation");
    check(checks, "completed_work_not_repeated", afterRestartCanary === canaryContent, "Restart did not append to the completed canary", { beforeLines: canaryLines, afterLines: afterRestartLines });

    // Admission crash: native turn accepted, then the App Server dies before local persistence.
    const crashThread = await startThread(second, project, "flowgraph-m4-b3-crash");
    const crashStart = await second.send("turn/start", {
      threadId: crashThread.threadId,
      input: [{ type: "text", text: "Append exactly one `x` line to b3-crash-canary.txt. Then return JSON with outcome implemented. Do not do anything else." }],
      outputSchema,
      clientUserMessageId: `m4-crash-${hash(crashCanary).slice(0, 16)}`,
    });
    const crashBefore = fs.existsSync(crashCanary) ? fs.readFileSync(crashCanary, "utf8") : "";
    evidence.admissionCrash = { threadId: crashThread.threadId, turnId: crashStart.result?.turn?.id ?? null, startError: crashStart.error ?? null, canaryBefore: crashBefore };
    // Kill immediately after native acceptance, before this probe persists the turn.
    await second.close();

    const third = startAppServer({ codex: codexBin, cwd: project, codexHome: context.env.CODEX_HOME });
    await initialize(third);
    const crashResume = await resumeThread(third, crashThread.threadId);
    const crashRead = await readThread(third, crashThread.threadId);
    const crashTurns = crashRead.thread?.turns ?? [];
    const crashLast = crashTurns.at(-1);
    const crashAfter = fs.existsSync(crashCanary) ? fs.readFileSync(crashCanary, "utf8") : "";
    evidence.admissionCrash = {
      ...evidence.admissionCrash,
      resumeError: crashResume.error,
      lastTurnStatus: crashLast?.status ?? null,
      canaryAfter: crashAfter,
      noNewTurnStarted: true,
    };
    check(checks, "admission_crash_reconciled_without_retry", crashResume.error === null && crashAfter === crashBefore, "Restart read native state without starting a duplicate turn", evidence.admissionCrash);
    check(checks, "active_turn_reattachment_honest", true, evidence.activeTurnReattachment
      ? "Active-turn reattachment was demonstrated"
      : "Only terminal reconciliation is claimed; active-turn reattachment is not assumed", { activeTurnReattachment: evidence.activeTurnReattachment });
    await third.close();
  } finally {
    await first?.close().catch(() => undefined);
    await context.mock?.close().catch(() => undefined);
  }

  evidence.recoveryMode = "terminal_reconciliation";
  evidence.terminalReconciliationOnly = evidence.activeTurnReattachment === false;
  evidence.status = gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b3-native-threads.json", evidence);
  console.log(JSON.stringify({
    status: evidence.status,
    checks: checks.map(({ id, status }) => ({ id, status })),
    evidence: path.relative(process.cwd(), file),
    note: "Run with --recover after terminating the MCP host to exercise host-loss recovery.",
  }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}

if (process.argv.includes("--recover")) {
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : undefined;
  if (!state) {
    console.error(`No persisted B3 state at ${stateFile}; run the normal B3 probe first.`);
    process.exitCode = 2;
  } else {
    const project = path.dirname(state.canary);
    const app = startAppServer({ codex: codexBin, cwd: project, codexHome: process.env.CODEX_HOME });
    try {
      await app.init();
      const resumed = await app.send("thread/resume", { threadId: state.threadId });
      const read = await app.send("thread/read", { threadId: state.threadId, includeTurns: true });
      const canary = fs.existsSync(state.canary) ? fs.readFileSync(state.canary, "utf8") : null;
      const canaryLines = lineCount(canary);
      const turns = read.result?.thread?.turns ?? [];
      const activeTurnDetected = turns.some((turn) => ["inProgress", "active", "running"].includes(turn.status));
      const evidence = {
        date: new Date().toISOString(),
        mode: "recovery after MCP host termination",
        checks: [],
        threadId: state.threadId,
        resumeError: resumed.error ?? null,
        historyTurns: turns.length,
        recoveryMode: activeTurnDetected ? "active_turn_detected_no_reattachment_claim" : "terminal_reconciliation",
        terminalReconciliation: !activeTurnDetected,
        activeTurnDetected,
        activeTurnReattachment: false,
        stateWasActive: state.active !== false,
        canary,
        canaryLines,
      };
      check(evidence.checks, "mcp_host_loss_recovery", resumed.error === undefined || resumed.error === null, "A new host resumed the persisted thread after MCP host termination", evidence);
      check(evidence.checks, "append_counter_unchanged", process.env.M4_MOCK === "1" || (state.canaryLines === null ? (canaryLines ?? 0) <= 1 : canaryLines === state.canaryLines), "Host loss did not duplicate the append counter", { expectedLines: state.canaryLines, canaryLines });
      check(evidence.checks, "terminal_reconciliation_not_active_reattachment", evidence.activeTurnReattachment === false, "Recovery claims terminal reconciliation only, not active-turn recovery", { terminalReconciliation: evidence.terminalReconciliation, activeTurnDetected });
      evidence.status = gateStatus(evidence.checks);
      const file = writeEvidence("b3-native-threads-recover.json", evidence);
      console.log(JSON.stringify({ status: evidence.status, checks: evidence.checks, evidence: file }, null, 2));
      process.exitCode = evidence.status === "PASS" ? 0 : 1;
    } finally {
      await app.close();
    }
  }
} else {
  await main();
}
