// Experimental spike adapter; intentionally not a production OpenCode plugin.
import { NodeResultJsonSchema, NodeResultSchema } from "../../../src/core.ts";
import { syntheticReportRef } from "../../../src/execution/report-intake.ts";
import { startAppServer } from "./lib.mjs";

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "applyPatchApproval",
  "execCommandApproval",
]);

const ROLE_INSTRUCTIONS = {
  developer: [
    "You are the FlowGraph Developer.",
    "Perform the assigned coding work with Codex's native shell and file tools in the current project.",
    "Follow the objective's staged implementation instructions exactly, including exact file bytes and no trailing newline.",
    "Do not edit .flowgraph, workflow files, agent definitions, or harness configuration.",
    "Do not choose a next node or target. Return only the structured NodeResult requested by the output schema.",
  ].join(" "),
  reviewer: [
    "You are the FlowGraph Reviewer.",
    "Inspect the actual project files with Codex's native read tools. Do not modify files.",
    "Judge the final acceptance target stated in the objective. Use changes_requested until it is met, approved when it is met, and blocked only if you cannot inspect it.",
    "Do not choose a next node or target. Return only the structured NodeResult requested by the output schema.",
  ].join(" "),
};

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

export class CodexAppServerAdapter {
capabilities = {
    id: "codex-app-server-spike",
    displayName: "Codex App Server (M3 spike)",
    version: "0.1.0",
    agents: { discovery: "configured" },
    sessions: { runScope: false, adoptLegacyRuns: false },
    results: { mechanism: "structured_output", corrections: false },
    permissions: { survivesRestart: false, approval: "none" },
    security: { nativePermissions: true, protectedPaths: "none", backgroundWork: "unobservable" },
    usage: { tokens: false, cost: false },
    audit: true,
  };

agents = [
    { id: "developer", name: "Developer", selectable: true, mode: "all", hidden: false },
    { id: "reviewer", name: "Reviewer", selectable: true, mode: "all", hidden: false },
  ];

sessions = new Map();
approvals = [];
unsupportedRequests = [];
  config = null;

  constructor({ codex, cwd, intake, invocations, approvalPolicy, approvalMode = "decline", sandbox = "workspace-write", transformResult = (value) => value }) {
    this.codex = codex;
    this.cwd = cwd;
    this.intake = intake;
    this.invocations = invocations;
    this.approvalPolicy = approvalPolicy;
    this.approvalMode = approvalMode;
    this.sandbox = sandbox;
    this.transformResult = transformResult;
    this.app = null;
    this.closed = false;
  }

  async rpc(method, params = {}, timeoutMs = 30_000) {
    let timer;
    try {
      const response = await Promise.race([
        this.app.send(method, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timeout waiting for ${method} response`)), timeoutMs);
        }),
      ]);
      if (response.error) throw new Error(`${method} failed (${response.error.code}): ${response.error.message}`);
      return response.result;
    } finally {
      clearTimeout(timer);
    }
  }

  async start() {
    this.app = startAppServer({
      codex: this.codex,
      cwd: this.cwd,
      onServerRequest: (request, reply) => this.handleServerRequest(request, reply),
    });
    const initialized = await this.rpc("initialize", {
      clientInfo: { name: "flowgraph_m3_workflow_probe", title: "FlowGraph M3 Workflow Probe", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.app.child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    if (!initialized) throw new Error("App Server initialize returned no result");
    try {
      const result = await this.rpc("config/read", { cwd: this.cwd });
      this.config = {
        model: result.config?.model ?? null,
        modelProvider: result.config?.model_provider ?? null,
        approvalPolicy: result.config?.approval_policy ?? null,
        sandboxMode: result.config?.sandbox_mode ?? null,
      };
    } catch (error) {
      this.config = { readError: messageOf(error) };
    }
  }

  async close() {
    if (this.closed || !this.app) return;
    this.closed = true;
    await Promise.allSettled([...this.sessions.values()].filter((session) => session.state === "running").map((session) => this.cancel(session.ref)));
    await this.app.close();
  }

  async listAgents() {
    return this.agents;
  }

  async resolveAgent(agentRef) {
    return this.agents.find((agent) => agent.id === agentRef);
  }

  async createSession(input) {
    const agent = await this.resolveAgent(input.agentRef);
    if (!agent) throw new Error(`unknown Codex spike agent: ${input.agentRef}`);
    const developerInstructions = ROLE_INSTRUCTIONS[agent.id];
    if (!developerInstructions) throw new Error(`no native instructions for Codex spike agent: ${agent.id}`);
    const started = await this.rpc("thread/start", {
      cwd: this.cwd,
      serviceName: "flowgraph_m3_workflow_probe",
      developerInstructions,
      ephemeral: true,
      sandbox: this.sandbox,
      ...(this.approvalPolicy === undefined ? {} : { approvalPolicy: this.approvalPolicy }),
    });
    const threadId = started.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    const session = {
      ref: threadId,
      threadId,
      agentRef: agent.id,
      title: input.title,
      metadata: input.metadata,
      developerInstructions,
      model: started.model ?? started.thread?.model ?? null,
      modelProvider: started.modelProvider ?? started.thread?.modelProvider ?? null,
      approvalPolicy: started.approvalPolicy ?? null,
      sandbox: started.sandbox ?? null,
      ephemeral: started.thread?.ephemeral ?? null,
      state: "starting",
      createdAt: Date.now(),
      events: { turnStarted: false, turnCompleted: false },
      toolItems: [],
    };
    this.sessions.set(threadId, session);
    return { ref: threadId };
  }

  async submit(input) {
    const session = this.sessions.get(input.session);
    if (!session) throw new Error("Codex thread not found");
    if (session.turnId) throw new Error("Codex spike sessions accept one turn");
    session.submitAttempted = true;
    session.pendingSubmission = input.submission;
    const started = await this.rpc("turn/start", {
      threadId: session.threadId,
      input: [{ type: "text", text: input.text }],
      outputSchema: NodeResultJsonSchema,
    });
    const turnId = started.turn?.id;
    if (!turnId) throw new Error("turn/start returned no turn id");
    session.submission = input.submission;
    session.turnId = turnId;
    session.prompt = input.text;
    session.submitMetadata = input.metadata ?? {};
    session.state = "running";
    session.submittedAt = Date.now();
    session.monitor = this.monitor(session);
  }

  async monitor(session) {
    try {
      const startedPromise = this.app.waitFor(
        "turn/started",
        30_000,
        (note) => note.params?.threadId === session.threadId && note.params?.turn?.id === session.turnId,
      ).catch(() => null);
      const completed = await this.app.waitFor(
        "turn/completed",
        240_000,
        (note) => note.params?.threadId === session.threadId && note.params?.turn?.id === session.turnId,
      );
      const started = await startedPromise;
      const turn = completed.params?.turn;
      session.events.turnStarted = Boolean(started);
      session.events.turnCompleted = true;
      session.events.turnCompletedAt = Date.now();
      session.nativeStatus = turn?.status ?? null;
      session.nativeError = turn?.error ?? null;
      session.nativeCompletedAt = turn?.completedAt ?? null;
      session.finishedAt = session.events.turnCompletedAt;
      let items = turn?.items ?? [];
      const eventItems = this.app.notifications
        .filter((note) => note.method === "item/completed" && note.params?.threadId === session.threadId && note.params?.turnId === session.turnId)
        .map((note) => note.params.item);
      items = [...new Map([...items, ...eventItems].map((item) => [item.id, item])).values()];
      if (session.nativeStatus === "completed" && !items.some((item) => item.type === "agentMessage")) {
        const read = await this.rpc("thread/read", { threadId: session.threadId, includeTurns: true });
        const readItems = read.thread?.turns?.find((candidate) => candidate.id === session.turnId)?.items ?? [];
        items = [...new Map([...items, ...readItems].map((item) => [item.id, item])).values()];
      }
      session.items = items;
      session.toolItems = items
        .filter((item) => item.type === "commandExecution" || item.type === "fileChange")
        .map((item) => item.type === "commandExecution"
          ? {
              type: item.type,
              id: item.id,
              command: item.command,
              cwd: item.cwd,
              status: item.status,
              exitCode: item.exitCode,
              output: item.aggregatedOutput,
            }
          : {
              type: item.type,
              id: item.id,
              status: item.status,
              changes: item.changes,
            });
      if (session.nativeStatus !== "completed") {
        session.state = session.nativeStatus === "interrupted"
          ? "interrupted"
          : session.nativeStatus === "failed"
            ? "failed"
            : "unknown";
        session.error = { message: session.nativeError?.message ?? `native turn ended ${session.nativeStatus}`, type: "native_turn" };
        return;
      }

      const messages = items.filter((item) => item.type === "agentMessage");
      const finalMessage = messages.at(-1);
      session.finalMessage = finalMessage?.text ?? "";
      session.messageID = finalMessage?.id ?? session.turnId;
      let parsed;
      try {
        parsed = JSON.parse(session.finalMessage);
      } catch (error) {
        session.state = "succeeded";
        session.outputError = { message: `final model message was not JSON: ${messageOf(error)}`, type: "structured_output" };
        return;
      }
      const candidate = this.transformResult(parsed, session);
      session.transformedResult = candidate === parsed ? undefined : candidate;
      const validation = NodeResultSchema.safeParse(candidate);
      session.validation = validation.success
        ? { success: true, issues: [] }
        : { success: false, issues: validation.error.issues.map((issue) => ({ path: issue.path, message: issue.message })) };
      if (!validation.success) {
        session.state = "succeeded";
        session.outputError = { message: "final model message failed NodeResultSchema", type: "structured_output" };
        return;
      }

      const invocation = this.invocations.get(session.ref);
      if (!invocation) throw new Error("native turn completed without an active FlowGraph invocation");
      session.report = await this.intake.submit({
        session: session.ref,
        messageRef: session.messageID,
        toolCallRef: syntheticReportRef(invocation.runID, invocation.stepID, session.ref, invocation.attempt),
        result: validation.data,
        reportedAt: Date.now(),
      });
      session.result = validation.data;
      session.state = "succeeded";
    } catch (error) {
      if (session.state === "running" || session.state === "starting") {
        session.state = "failed";
        session.error = { message: messageOf(error), type: "adapter_error" };
        session.finishedAt = Date.now();
      }
    }
  }

  async inspect(sessionRef) {
    const session = this.sessions.get(sessionRef);
    if (!session) return { sessionRef, state: "unknown" };
    const snapshot = { sessionRef, state: session.state };
    if (session.finishedAt !== undefined && session.state !== "running") snapshot.finishedAt = session.finishedAt;
    if (session.error) snapshot.error = session.error;
    if (session.state === "succeeded") {
      const toolCalls = session.toolItems.map((item) => ({
        name: item.type === "commandExecution" ? "shell" : "apply_patch",
        status: item.status === "completed" ? "completed" : item.status === "inProgress" ? "running" : "error",
        at: item.completedAtMs ?? session.events.turnCompletedAt ?? Date.now(),
        mutating: item.type === "fileChange",
      }));
      snapshot.audit = { toolCalls, mutatingToolCalls: toolCalls.filter((call) => call.mutating).length };
    }
    return snapshot;
  }

  async pendingPermissions(sessionRef) {
    if (!this.sessions.has(sessionRef)) return { state: "unknown" };
    const items = this.pending?.get(sessionRef) ?? [];
    return items.length === 0 ? { state: "none" } : { state: "pending", items };
  }

  async cancel(sessionRef) {
    const session = this.sessions.get(sessionRef);
    if (!session || !session.turnId || session.state !== "running") return false;
    await this.rpc("turn/interrupt", { threadId: session.threadId, turnId: session.turnId });
    let timer;
    await Promise.race([
      session.monitor,
      new Promise((resolve) => { timer = setTimeout(resolve, 15_000); }),
    ]).catch(() => undefined);
    clearTimeout(timer);
    return session.state === "interrupted";
  }

  async submissionState(sessionRef, submission) {
    const session = this.sessions.get(sessionRef);
    if (!session) return "unknown";
    if (session.turnId && session.submission === submission) return "admitted";
    if (session.submitAttempted) return "unknown";
    return "not_admitted";
  }

  completionInstruction({ allowedOutcomes }) {
    return [
      "Return only one JSON object matching the output schema.",
      `Use exactly one declared outcome: ${allowedOutcomes.join(", ")}.`,
      "Do not choose a next node, include a target, or call any workflow-reporting tool.",
    ].join(" ");
  }

  handleServerRequest(request, reply) {
    const session = this.sessions.get(request.params?.threadId);
    if (!APPROVAL_METHODS.has(request.method)) {
      this.unsupportedRequests.push({ method: request.method, session: session?.ref ?? null });
      reply(request.id, undefined, { code: -32601, message: "unsupported server request; fail closed" });
      return;
    }
    this.pending ??= new Map();
    const items = [{
      requestID: String(request.id),
      action: request.method,
      resources: request.params?.command ? [request.params.command] : [],
      message: request.params?.reason,
    }];
    this.pending.set(request.params?.threadId, items);
    this.approvals.push({
      session: session?.ref ?? null,
      method: request.method,
      params: request.params,
      decision: this.approvalMode === "hold" ? "pending" : "decline",
    });
    if (this.approvalMode === "hold") return;
    if (request.method === "item/permissions/requestApproval") {
      reply(request.id, undefined, { code: -32601, message: "permission grant declined" });
    } else {
      reply(request.id, { decision: "decline" });
    }
    this.pending.delete(request.params?.threadId);
  }

  evidence() {
    return [...this.sessions.values()].map((session) => ({
      sessionID: session.ref,
      threadId: session.threadId,
      turnId: session.turnId ?? null,
      agentRef: session.agentRef,
      title: session.title,
      metadata: session.metadata,
      developerInstructions: session.developerInstructions,
      model: session.model,
      modelProvider: session.modelProvider,
      approvalPolicy: session.approvalPolicy,
      sandbox: session.sandbox,
      ephemeral: session.ephemeral,
      submission: session.submission,
      prompt: session.prompt,
      submittedAt: session.submittedAt,
      events: session.events,
      nativeStatus: session.nativeStatus,
      nativeError: session.nativeError,
      nativeCompletedAt: session.nativeCompletedAt,
      finishedAt: session.finishedAt,
      outputError: session.outputError,
      transformedResult: session.transformedResult,
      finalMessage: session.finalMessage,
      validation: session.validation,
      result: session.result,
      report: session.report,
      state: session.state,
      error: session.error,
      toolItems: session.toolItems,
      reportAfterTerminal: session.report !== undefined && session.events.turnCompletedAt !== undefined && session.report.reportedAt >= session.events.turnCompletedAt,
    }));
  }
}
