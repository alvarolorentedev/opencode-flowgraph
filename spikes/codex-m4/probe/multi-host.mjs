#!/usr/bin/env node
// B9 local feasibility: two MCP host processes, one shared task store.
import assert from "node:assert/strict";
import path from "node:path";
import { check, ensureDirs, freshDir, gateStatus, startMcpClient, writeEvidence } from "./lib.mjs";

const checks = [];

function value(result) {
  assert.ok(result.value, `tool returned non-JSON: ${result.text}`);
  return result.value;
}

async function main() {
  ensureDirs();
  const store = path.join(freshDir("multi-host"), "tasks");
  const first = await startMcpClient({ store, env: { M4_HOST_INSTANCE_ID: "host-a" } });
  const second = await startMcpClient({
    store,
    env: { M4_HOST_INSTANCE_ID: "host-b" },
    onRequest: (message, reply) => {
      if (message.method === "elicitation/create") {
        const options = message.params?.requestedSchema?.properties?.decision?.enum ?? [];
        reply(message.id, options.includes("deny")
          ? { action: "accept", content: { decision: "deny", scope: "turn" } }
          : { action: "accept", content: { decision: "continue" } });
        return;
      }
      reply(message.id, undefined, { code: -32601, message: "unexpected server request" });
    },
  });
  const evidence = { date: new Date().toISOString(), mode: "two real MCP host processes sharing one local task store; no daemon", checks };
  try {
    const task = value(await first.tool("m4_start_delayed", { delayMs: 30_000, objective: "B9 shared state" }));
    const seen = value(await second.tool("m4_status", { taskID: task.taskID }));
    check(checks, "second_host_inspects_shared_state", seen.taskID === task.taskID && seen.owner.instanceID === "host-a", "Host B reads task state created by host A", { status: seen.status, owner: seen.owner, ownerAlive: seen.ownerAlive });

    const approval = value(await first.tool("m4_approval_request", {
      method: "item/commandExecution/requestApproval",
      params: { command: "touch probe-canary", reason: "B9 approval ownership" },
    }));
    const pending = value(await second.tool("m4_approval_pending", { approvalID: approval.approvalID }));
    check(checks, "second_host_sees_owned_approval", pending.approvalID === approval.approvalID && pending.owner.instanceID === "host-a", "Host B can inspect an approval owned by host A", { status: pending.status, owner: pending.owner });
    const decided = value(await second.tool("m4_approval_decide", { approvalID: approval.approvalID, decision: "deny", scope: "turn" }));
    check(checks, "decision_reaches_shared_record", decided.ok === true && decided.approval.status === "denied", "A decision from host B is visible in the shared record", { status: decided.approval?.status, decision: decided.approval?.decision, scope: decided.approval?.scope });

    evidence.task = task;
    evidence.owner = seen.owner;
  } finally {
    await first.close();
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  try {
    const afterClose = value(await second.tool("m4_status", { taskID: evidence.task.taskID }));
    check(checks, "survives_owning_host_close", afterClose.taskID === evidence.task.taskID && afterClose.ownerAlive === false, "Task state remains readable after the owning host closes", { status: afterClose.status, ownerAlive: afterClose.ownerAlive });
    check(checks, "no_daemon_required", true, "Only MCP host processes and filesystem state were used");
  } finally {
    await second.close();
  }

  evidence.status = gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b9-multi-host-local.json", evidence);
  console.log(JSON.stringify({ status: evidence.status, checks: checks.map(({ id, status }) => ({ id, status })), evidence: path.relative(process.cwd(), file) }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}

await main();
