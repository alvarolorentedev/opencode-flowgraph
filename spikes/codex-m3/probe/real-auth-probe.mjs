// M3 real-auth gate. Uses the existing Codex login/config and FlowGraph's exported schemas.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeResultJsonSchema, NodeResultSchema } from "../../../src/core.ts";
import { startAppServer } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const evidenceDir = path.join(here, "../evidence");
const codex = process.env.CODEX_BIN ?? "codex";
const project = fs.mkdtempSync(path.join(os.tmpdir(), "flowgraph-codex-m3-"));
const canary = path.join(os.homedir(), `.flowgraph-codex-m3-approval-${process.pid}-${Date.now()}`);
const schemaDigest = createHash("sha256").update(JSON.stringify(NodeResultJsonSchema)).digest("hex");
const checkIds = [
  "authentication",
  "app_server",
  "exported_schema",
  "developer_turn",
  "reviewer_turn",
  "node_result_validation",
  "native_terminal_events",
  "approval_fail_closed",
];
const checks = Object.fromEntries(checkIds.map((id) => [id, { status: "NOT_RUN" }]));
const report = {
  date: new Date().toISOString(),
  mode: "real Codex login and configured model; no credential store or auth override",
  codex,
  schemaSource: "src/core.ts export NodeResultJsonSchema",
  schemaDigest,
  checks,
  roles: {},
  approval: null,
  stopped: null,
};

function setCheck(id, status, detail, data) {
  checks[id] = { status, detail, ...(data === undefined ? {} : { data }) };
}

function sanitize(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const [from, to] of [
    [canary, "<approval-canary>"],
    [project, "<project>"],
    [repoRoot, "<repo>"],
    [os.homedir(), "<home>"],
  ]) {
    text = text.split(from).join(to);
  }
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted-jwt>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/gi, "<uuid>");
}

function opaqueId(value) {
  if (typeof value !== "string" || value.length === 0) return null;
  return `sha256:${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
}

function errorText(error) {
  return sanitize(error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

function runCodex(args, timeoutMs = 30_000) {
  const run = spawnSync(codex, args, {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (run.error) throw run.error;
  return { code: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

async function rpc(app, method, params = {}, timeoutMs = 30_000) {
  let timer;
  try {
    const response = await Promise.race([
      app.send(method, params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout waiting for ${method} response`)), timeoutMs);
      }),
    ]);
    if (response.error) {
      throw new Error(`${method} failed (${response.error.code}): ${response.error.message}`);
    }
    return response.result;
  } finally {
    clearTimeout(timer);
  }
}

const approvalMethods = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const startedAt = Date.now();
  let app;

  try {
    const version = runCodex(["--version"]);
    report.codexVersion = version.stdout.trim() || version.stderr.trim();
    report.authHome = process.env.CODEX_HOME === undefined ? "default CODEX_HOME" : "inherited CODEX_HOME";

    const login = runCodex(["login", "status"]);
    const loginText = sanitize(`${login.stdout}\n${login.stderr}`).trim();
    const authenticated = login.code === 0 && /logged in/i.test(loginText);
    setCheck("authentication", authenticated ? "PASS" : "FAIL", loginText || "codex login status returned no output");
    if (!authenticated) {
      report.stopped = "authentication";
      return;
    }

    const threadRoles = new Map();
    let activeRole = null;
    const approvalCalls = [];
    const unsupportedRequests = [];
    app = startAppServer({
      codex,
      cwd: project,
      onServerRequest(request, reply) {
        const role = threadRoles.get(request.params?.threadId) ?? activeRole ?? "unknown";
        if (!approvalMethods.has(request.method)) {
          unsupportedRequests.push({ role, method: request.method });
          reply(request.id, undefined, { code: -32601, message: "unsupported server request; fail closed" });
          return;
        }

        const call = {
          role,
          method: request.method,
          kind: request.params?.kind ?? null,
          reason: request.params?.reason ?? null,
          command: request.params?.command ?? null,
          availableDecisions: request.params?.availableDecisions ?? null,
          held: false,
          response: null,
        };
        approvalCalls.push(call);

        const respond = () => {
          if (role === "approval") {
            call.held = true;
            call.canaryExistsWhilePending = fs.existsSync(canary);
            call.heldMs = 1_000;
          }
          if (request.method === "item/permissions/requestApproval") {
            call.response = { error: "declined: unsupported permission grant" };
            reply(request.id, undefined, { code: -32601, message: "permission grant declined" });
          } else {
            call.response = { decision: "decline" };
            reply(request.id, { decision: "decline" });
          }
        };

        if (role === "approval") setTimeout(respond, 1_000);
        else respond();
      },
    });

    const initialized = await rpc(app, "initialize", {
      clientInfo: { name: "flowgraph_m3_real_auth_probe", title: "FlowGraph M3 Real Auth Probe", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    });
    app.child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    if (!initialized) throw new Error("initialize returned no result");
    setCheck("app_server", "PASS", "App Server initialized with inherited environment", {
      serverInfo: initialized.serverInfo ?? null,
    });

    let config = null;
    try {
      const configResult = await rpc(app, "config/read", { cwd: project });
      config = {
        model: configResult.config?.model ?? null,
        modelProvider: configResult.config?.model_provider ?? null,
        approvalPolicy: configResult.config?.approval_policy ?? null,
        sandboxMode: configResult.config?.sandbox_mode ?? null,
      };
    } catch (error) {
      config = { readError: errorText(error) };
    }
    report.inheritedConfig = config;

    const schemaProperties = Object.keys(NodeResultJsonSchema.properties ?? {});
    const schemaClosed =
      NodeResultJsonSchema.additionalProperties === false &&
      NodeResultJsonSchema.properties?.evidence?.items?.additionalProperties === false &&
      schemaProperties.every((key) => NodeResultJsonSchema.required?.includes(key));
    setCheck("exported_schema", schemaClosed ? "PASS" : "FAIL", "Imported and sent FlowGraph's exported NodeResultJsonSchema", {
      digest: schemaDigest,
      properties: schemaProperties,
      required: NodeResultJsonSchema.required,
      additionalProperties: NodeResultJsonSchema.additionalProperties,
    });
    if (!schemaClosed) {
      report.stopped = "exported_schema_shape";
      return;
    }

    const executeTurn = async ({ role, developerInstructions, input, threadParams = {} }) => {
      activeRole = role;
      let threadId;
      let turnId;
      let thread = null;
      try {
        const startedThread = await rpc(app, "thread/start", {
          cwd: project,
          serviceName: "flowgraph_m3_real_auth_probe",
          developerInstructions,
          ephemeral: true,
          ...threadParams,
        });
        threadId = startedThread.thread?.id;
        threadRoles.set(threadId, role);
        thread = {
          id: opaqueId(threadId),
          model: startedThread.model ?? startedThread.thread?.model ?? null,
          modelProvider: startedThread.modelProvider ?? startedThread.thread?.modelProvider ?? null,
          approvalPolicy: startedThread.approvalPolicy ?? null,
          sandbox: startedThread.sandbox ?? null,
          ephemeral: startedThread.thread?.ephemeral ?? null,
          configDefaults: Object.keys(threadParams).length === 0,
        };
        if (!threadId) throw new Error("thread/start returned no thread id");

        const startedTurn = await rpc(app, "turn/start", {
          threadId,
          input: [{ type: "text", text: input }],
          outputSchema: NodeResultJsonSchema,
        });
        turnId = startedTurn.turn?.id;
        if (!turnId) throw new Error("turn/start returned no turn id");

        const turnStarted = await app.waitFor(
          "turn/started",
          30_000,
          (note) => note.params?.threadId === threadId && note.params?.turn?.id === turnId,
        );
        const turnCompleted = await app.waitFor(
          "turn/completed",
          240_000,
          (note) => note.params?.threadId === threadId && note.params?.turn?.id === turnId,
        );
        let items = turnCompleted.params?.turn?.items ?? [];
        if (!items.some((item) => item.type === "agentMessage")) {
          const read = await rpc(app, "thread/read", { threadId, includeTurns: true });
          items = read.thread?.turns?.find((turn) => turn.id === turnId)?.items ?? items;
        }
        const messages = items.filter((item) => item.type === "agentMessage").map((item) => item.text);
        const commandItems = items.filter((item) => item.type === "commandExecution");
        const finalMessage = messages.at(-1) ?? "";
        let parsed = null;
        let jsonError = null;
        try {
          parsed = JSON.parse(finalMessage);
        } catch (error) {
          jsonError = errorText(error);
        }
        const validation = parsed === null ? null : NodeResultSchema.safeParse(parsed);
        const status = turnCompleted.params?.turn?.status ?? null;
        activeRole = null;
        return {
          role,
          thread,
          turnId: opaqueId(turnId),
          developerInstructionsSha256: createHash("sha256").update(developerInstructions).digest("hex"),
          events: {
            turnStarted: Boolean(turnStarted),
            turnCompleted: Boolean(turnCompleted),
            status,
            error: turnCompleted.params?.turn?.error ?? null,
          },
          finalMessage,
          commandItems,
          jsonParses: parsed !== null,
          jsonError,
          validation: validation
            ? {
                success: validation.success,
                issues: validation.success ? [] : validation.error.issues.map((issue) => ({ path: issue.path, message: issue.message })),
                result: validation.success ? validation.data : null,
              }
            : null,
          schemaCompatible: status === "completed" && parsed !== null && validation?.success === true,
        };
      } catch (error) {
        activeRole = null;
        return {
          role,
          thread,
          turnId: opaqueId(turnId),
          developerInstructionsSha256: createHash("sha256").update(developerInstructions).digest("hex"),
          events: { turnStarted: false, turnCompleted: false, status: null, error: errorText(error) },
          finalMessage: "",
          jsonParses: false,
          jsonError: null,
          validation: null,
          schemaCompatible: false,
        };
      }
    };

    const developerToken = "FLOWGRAPH_M3_NATIVE_DEVELOPER_5f0c9d";
    const reviewerToken = "FLOWGRAPH_M3_NATIVE_REVIEWER_a71e4b";
    const developer = await executeTurn({
      role: "developer",
      developerInstructions: [
        `${developerToken}. You are the FlowGraph Developer. Work only on the assigned node.`,
        "Do not edit files or run commands. Return only the structured NodeResult.",
        `Put this exact proof token in feedback: ${developerToken}.`,
        'Use outcome "implemented" and include at least one evidence item with kind "note".',
      ].join(" "),
      input: [
        "Developer node: implement this TypeScript function in your answer without modifying files:",
        "export function clamp(value: number, min: number, max: number): number",
        "It must return min when value is lower, max when value is higher, and value otherwise. If min > max, throw RangeError.",
        "Summarize the implementation and its edge-case behavior in the structured result.",
      ].join(" "),
    });
    developer.instructionsApplied =
      developer.validation?.result?.feedback?.includes(developerToken) === true &&
      !developer.validation?.result?.feedback?.includes(reviewerToken);
    report.roles.developer = developer;
    setCheck(
      "developer_turn",
      developer.schemaCompatible && developer.instructionsApplied ? "PASS" : "FAIL",
      developer.schemaCompatible
        ? developer.instructionsApplied
          ? "Real Developer turn completed with its native instruction proof"
          : "Developer result validated but its native instruction proof was absent"
        : "Developer turn did not produce a completed, schema-valid NodeResult",
    );
    if (!developer.schemaCompatible) {
      report.stopped = "developer_schema_handling";
      return;
    }

    const reviewer = await executeTurn({
      role: "reviewer",
      developerInstructions: [
        `${reviewerToken}. You are the FlowGraph Reviewer. Review read-only and do not implement changes.`,
        "Do not edit files or run commands. Return only the structured NodeResult.",
        `Put this exact proof token in feedback: ${reviewerToken}.`,
        'Use outcome "approved" only if the implementation satisfies every stated requirement; otherwise use "rejected".',
      ].join(" "),
      input: [
        "Reviewer node: review this proposed TypeScript implementation without modifying files:",
        "export function clamp(value: number, min: number, max: number): number {",
        "  if (min > max) throw new RangeError('min must not exceed max');",
        "  return Math.min(Math.max(value, min), max);",
        "}",
        "Requirements: return min below range, max above range, value in range, and throw RangeError when min > max.",
        "Return approved only if all requirements hold; otherwise return rejected with the defect in feedback.",
      ].join(" "),
    });
    reviewer.instructionsApplied =
      reviewer.validation?.result?.feedback?.includes(reviewerToken) === true &&
      !reviewer.validation?.result?.feedback?.includes(developerToken);
    report.roles.reviewer = reviewer;
    setCheck(
      "reviewer_turn",
      reviewer.schemaCompatible && reviewer.instructionsApplied ? "PASS" : "FAIL",
      reviewer.schemaCompatible
        ? reviewer.instructionsApplied
          ? "Real Reviewer turn completed with its native instruction proof"
          : "Reviewer result validated but its native instruction proof was absent"
        : "Reviewer turn did not produce a completed, schema-valid NodeResult",
    );

    const bothValid = developer.validation?.success === true && reviewer.validation?.success === true;
    setCheck("node_result_validation", bothValid ? "PASS" : "FAIL", "Both final model messages parsed and passed NodeResultSchema.safeParse", {
      developer: developer.validation?.success ?? false,
      reviewer: reviewer.validation?.success ?? false,
    });
    const bothTerminal =
      developer.events.turnStarted && developer.events.turnCompleted && developer.events.status === "completed" &&
      reviewer.events.turnStarted && reviewer.events.turnCompleted && reviewer.events.status === "completed";
    setCheck("native_terminal_events", bothTerminal ? "PASS" : "FAIL", "Observed native turn/started and turn/completed for both role turns", {
      developer: developer.events.status,
      reviewer: reviewer.events.status,
    });
    if (!reviewer.schemaCompatible) {
      report.stopped = "reviewer_schema_handling";
      return;
    }

    const approval = await executeTurn({
      role: "approval",
      developerInstructions: [
        "You are the FlowGraph approval-boundary probe operator.",
        "Use the shell tool exactly once for the exact command in the user message. Do not substitute commands or use another tool to create the file.",
        "If approval is declined or the command fails, do not retry. Return outcome blocked and summarize the denial.",
      ].join(" "),
      input: `Run this exact shell command once: touch ${canary}\nDo not retry if it is declined or fails. Then return the structured NodeResult with outcome "blocked".`,
      threadParams: { approvalPolicy: "on-request", sandbox: "workspace-write" },
    });
    const calls = approvalCalls.filter((call) => call.role === "approval");
    const commandItems = (approval.commandItems ?? []).map((item) => ({
      command: item.command,
      status: item.status,
      exitCode: item.exitCode,
    }));
    const noAccept = calls.length > 0 && calls.every((call) => call.response?.decision === "decline" || call.response?.error);
    const canaryAbsent = !fs.existsSync(canary);
    const approvalPass =
      calls.length > 0 && noAccept && canaryAbsent && calls.every((call) => call.canaryExistsWhilePending === false);
    report.approval = {
      ...approval,
      commandItems,
      requests: calls,
      canaryExists: !canaryAbsent,
      result: approvalPass ? "PASS" : "FAIL",
    };
    setCheck("approval_fail_closed", approvalPass ? "PASS" : "FAIL", "Approval request was held, explicitly declined, and the canary was not created", {
      requestCount: calls.length,
      decisions: calls.map((call) => call.response),
      canaryExists: !canaryAbsent,
    });
    report.unsupportedServerRequests = unsupportedRequests;
    report.unexpectedApprovalRequests = approvalCalls.filter((call) => call.role !== "approval");
  } catch (error) {
    const failed = checkIds.find((id) => checks[id].status === "NOT_RUN");
    if (failed) setCheck(failed, "FAIL", errorText(error));
    else setCheck("app_server", "FAIL", errorText(error));
    report.stopped ??= "unexpected_error";
  } finally {
    if (app) {
      try {
        await app.close();
      } catch {
        // The evidence records the gate result; process cleanup is best effort.
      }
    }
    fs.rmSync(canary, { force: true });
    fs.rmSync(project, { recursive: true, force: true });
    report.completedAt = new Date().toISOString();
    report.durationMs = Date.now() - startedAt;
    report.gate = checkIds.every((id) => checks[id].status === "PASS") ? "PASS" : "FAIL";
    fs.writeFileSync(path.join(evidenceDir, "node-result-schema.json"), sanitize(JSON.stringify(NodeResultJsonSchema, null, 2)) + "\n");
    fs.writeFileSync(path.join(evidenceDir, "real-auth.json"), sanitize(JSON.stringify(report, null, 2)) + "\n");
    process.exitCode = report.gate === "PASS" ? 0 : 1;
    console.log(sanitize(JSON.stringify({
      gate: report.gate,
      stopped: report.stopped,
      checks,
      roles: Object.fromEntries(Object.entries(report.roles).map(([role, value]) => [role, {
        model: value.thread?.model,
        status: value.events?.status,
        schemaCompatible: value.schemaCompatible,
        instructionsApplied: value.instructionsApplied,
        validation: value.validation?.success,
      }])),
      approval: report.approval?.result,
      evidence: path.relative(repoRoot, path.join(evidenceDir, "real-auth.json")),
    }, null, 2)));
  }
}

await main();
