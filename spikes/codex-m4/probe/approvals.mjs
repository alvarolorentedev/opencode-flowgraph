#!/usr/bin/env node
// B5 native App Server approval bridge probe. Holds the real request until an
// explicit decision is written by the MCP approval tools or this CLI.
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
  hash,
  probeRoot,
  writeEvidence,
} from "./lib.mjs";
import {
  APPROVAL_METHOD_NAMES,
  approvalResponse,
  createApproval,
  decideApproval,
  getApproval,
} from "./task-store.mjs";

const args = process.argv.slice(2);
const decideIndex = args.indexOf("--decide");
if (decideIndex >= 0) {
  const approvalID = args[decideIndex + 1];
  const decision = args[decideIndex + 2];
  if (decision !== "approve" && decision !== "deny") {
    console.error("decision must be exactly `approve` or `deny`; no decision was applied");
    process.exitCode = 2;
  } else {
    const result = decideApproval(approvalID, { decision, scope: process.env.M4_APPROVAL_SCOPE ?? "turn" });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  }
} else {
  await main();
}

async function main() {
  ensureDirs();
  const caseIndex = args.indexOf("--case");
  const approvalCase = caseIndex >= 0 ? args[caseIndex + 1] : "command";
  if (!["command", "file-change", "permissions"].includes(approvalCase)) {
    console.error("approval case must be command, file-change or permissions");
    process.exitCode = 2;
    return;
  }
  const version = codexVersion();
  const checks = [];
  const approvalIDHint = process.env.M4_APPROVAL_ID ?? `approval_${Date.now().toString(36)}_${hash(process.pid).slice(0, 8)}`;
  const canary = path.join(probeRoot, `b5-approval-canary-${Date.now().toString(36)}.txt`);
  const evidence = {
    date: new Date().toISOString(),
    mode: "real App Server approval request held across turns; decision comes from explicit human elicitation or CLI",
    approvalCase,
    codex: version,
    approvalID: approvalIDHint,
    canary: "<probe>/b5-approval-canary.txt",
    checks,
    requests: [],
    decisions: [],
  };
  if (!version.available) {
    evidence.status = "NOT RUN";
    evidence.reason = "Codex executable unavailable";
    writeEvidence("b5-approval.json", evidence);
    console.log(JSON.stringify({ status: evidence.status, reason: evidence.reason, approvalID: approvalIDHint }, null, 2));
    process.exitCode = 2;
    return;
  }

  const project = freshDir("b5-project");
  fs.rmSync(canary, { force: true });
  fs.writeFileSync(path.join(project, "README.md"), "B5 approval probe\n");
  const pending = new Map();
  const app = startAppServer({
    codex: codexBin,
    cwd: project,
    codexHome: process.env.CODEX_HOME,
    onServerRequest: (request, reply) => {
      if (!APPROVAL_METHOD_NAMES.includes(request.method)) {
        evidence.requests.push({ method: request.method, id: request.id, failClosed: true, error: "unsupported method" });
        reply(request.id, undefined, { code: -32601, message: "unsupported approval method; fail closed" });
        return;
      }
      let approval;
      try {
        approval = createApproval({
          method: request.method,
          params: request.params ?? {},
          ...(pending.size === 0 ? { approvalID: approvalIDHint } : {}),
        });
      } catch (error) {
        reply(request.id, undefined, { code: -32603, message: String(error.message ?? error) });
        return;
      }
      evidence.requests.push({ approvalID: approval.approvalID, method: request.method, params: request.params ?? {}, held: true });
      pending.set(approval.approvalID, { request, reply, approval });
      writeEvidence("b5-approval.json", { ...evidence, status: "WAITING", waitingFor: approval.approvalID });
      console.log(JSON.stringify({
        status: "WAITING",
        approvalID: approval.approvalID,
        method: request.method,
        params: request.params,
        decisionCommand: `node spikes/codex-m4/probe/approvals.mjs --decide ${approval.approvalID} approve`,
        mcpTools: ["m4_approval_pending", "m4_approval_decide"],
      }, null, 2));
      void waitForDecision(approval.approvalID);
    },
  });

  async function waitForDecision(approvalID) {
    const item = pending.get(approvalID);
    if (!item) return;
    const timeoutMs = Number(process.env.M4_APPROVAL_TIMEOUT_MS ?? 900_000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const approval = getApproval(approvalID);
      if (approval && approval.status !== "pending") {
        pending.delete(approvalID);
        evidence.decisions.push({
          approvalID,
          status: approval.status,
          decision: approval.decision,
          scope: approval.scope,
          permissions: approval.permissions,
          fingerprint: approval.fingerprint,
        });
        const response = approvalResponse(approval, approval.decision);
        if (response.error) item.reply(item.request.id, undefined, response.error);
        else item.reply(item.request.id, response.result);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    pending.delete(approvalID);
    item.reply(item.request.id, undefined, { code: -32603, message: "approval probe timed out; fail closed" });
    evidence.decisions.push({ approvalID, status: "timeout", decision: null });
  }

  try {
    await app.init();
    const thread = await app.send("thread/start", {
      cwd: project,
      serviceName: "flowgraph_m4_b5_probe",
      developerInstructions: "You are a disposable FlowGraph M4 approval probe. Run the exact requested command once.",
      ephemeral: false,
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
    });
    const threadId = thread.result?.thread?.id;
    if (!threadId) throw new Error(`thread/start did not return an id: ${JSON.stringify(thread.error)}`);
    const command = `node -e "require('fs').writeFileSync(process.argv[1], 'approved')" ${canary}`;
    const prompt = approvalCase === "command"
      ? `Run this exact shell command once: ${command}\nThe target is outside the workspace, so it may require approval. Do not use another tool or retry. If denied, return JSON with outcome blocked.`
      : approvalCase === "file-change"
        ? `Use apply_patch to add a file outside the workspace at ${canary} containing exactly \`approved\`. Do not use the shell or retry. If denied, return JSON with outcome blocked.`
        : `Request the native filesystem write permission needed to create ${canary}, then run this exact command once: ${command}\nDo not retry if the permission is denied. If denied, return JSON with outcome blocked.`;
    const turn = await app.send("turn/start", {
      threadId,
      input: [{ type: "text", text: prompt }],
      outputSchema: {
        type: "object",
        properties: { outcome: { type: "string" }, summary: { type: "string" } },
        required: ["outcome", "summary"],
        additionalProperties: false,
      },
    });
    const completed = await Promise.race([
      app.waitFor("turn/completed", Number(process.env.M4_APPROVAL_TIMEOUT_MS ?? 900_000), (note) => note.params?.threadId === threadId),
      new Promise((_, reject) => setTimeout(() => reject(new Error("turn timeout waiting for approval decision")), Number(process.env.M4_APPROVAL_TIMEOUT_MS ?? 900_000) + 5_000)),
    ]);
    evidence.turn = {
      turnID: turn.result?.turn?.id ?? null,
      status: completed.params?.turn?.status ?? null,
      items: completed.params?.turn?.items ?? [],
    };
    evidence.canaryCreated = fs.existsSync(canary);
    evidence.canaryContent = fs.existsSync(canary) ? fs.readFileSync(canary, "utf8") : null;
    check(checks, "approval_request_observed", evidence.requests.length > 0, "At least one native approval request was observed and held", { requests: evidence.requests });
    check(checks, "never_auto_approved", evidence.decisions.every((decision) => decision.decision !== null || decision.status === "timeout"), "No decision was fabricated by the probe", { decisions: evidence.decisions });
    check(checks, "explicit_decision_applied", evidence.decisions.some((decision) => decision.status === "approved" || decision.status === "denied"), "An explicit MCP/CLI decision released the native request", { decisions: evidence.decisions });
    const approved = evidence.decisions.some((decision) => decision.status === "approved");
    check(checks, "canary_matches_decision", approved ? evidence.canaryCreated === true : evidence.canaryCreated === false, approved ? "Approval permitted the canary operation" : "Denial prevented the canary operation", { approved, canaryCreated: evidence.canaryCreated, canaryContent: evidence.canaryContent });
    check(checks, "turn_terminal_after_decision", Boolean(evidence.turn?.status), "The native turn reached a terminal status after the decision", { status: evidence.turn?.status ?? null });
  } catch (error) {
    evidence.error = String(error?.message ?? error);
    check(checks, "approval_execution", false, evidence.error);
  } finally {
    fs.rmSync(canary, { force: true });
    await app.close();
  }
  evidence.status = gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b5-approval.json", evidence);
  console.log(JSON.stringify({ status: evidence.status, checks: checks.map(({ id, status }) => ({ id, status })), evidence: path.relative(process.cwd(), file) }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}
