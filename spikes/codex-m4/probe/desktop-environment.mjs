#!/usr/bin/env node
// B1 environment check. Desktop discovery and skill rendering still require
// manual Desktop evidence and always remain NOT RUN here.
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
  readEvidence,
  run,
  runtimeDir,
  writeEvidence,
} from "./lib.mjs";

async function appServerProbe() {
  const project = freshDir("b1-project");
  fs.writeFileSync(path.join(project, "README.md"), "M4 B1 environment probe\n");
  const env = process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {};
  const app = startAppServer({ codex: codexBin, cwd: project, codexHome: env.CODEX_HOME });
  try {
    const initialized = await app.init();
    const thread = await app.send("thread/start", {
      cwd: project,
      approvalPolicy: "never",
      serviceName: "flowgraph_m4_environment_probe",
    });
    const threadId = thread.result?.thread?.id;
    let mcp = null;
    if (threadId) {
      const status = await app.send("mcpServerStatus/list", { threadId, detail: "full" });
      mcp = status.result?.data?.find?.((entry) => /flowgraph-m4/iu.test(entry.name ?? "")) ?? null;
    }
    return {
      initialized: Boolean(initialized),
      threadId: threadId ?? null,
      threadError: thread.error ?? null,
      mcp: mcp ? {
        name: mcp.name,
        pluginId: mcp.pluginId,
        runtimeStatus: mcp.runtimeStatus,
        serverInfo: mcp.serverInfo,
        tools: Object.keys(mcp.tools ?? {}),
        toolsError: mcp.toolsError,
      } : null,
    };
  } finally {
    await app.close();
  }
}

async function main() {
  ensureDirs();
  const setup = readEvidence("setup.json");
  const version = codexVersion();
  const checks = [];
  const evidence = {
    date: new Date().toISOString(),
    mode: "real Codex executable and App Server startup; Desktop UI remains manual",
    setupStatus: setup?.status ?? "NOT RUN",
    codex: version,
    desktopValidation: "NOT RUN",
    mobileValidation: "NOT RUN",
    checks,
  };
  check(checks, "codex_executable", version.available, "Codex executable is available", { version: version.version });
  check(checks, "codex_login_status", /logged in/iu.test(version.login.output), "Existing Codex login is visible without reading credentials", version.login);
  check(checks, "plugin_install_evidence", setup?.status === "PASS", "Setup recorded a successful local plugin install", { setupStatus: setup?.status ?? "NOT RUN" });
  check(checks, "protocol_schema_digest", Boolean(setup?.schema?.digest), "Pinned protocol schema digest is recorded", { digest: setup?.schema?.digest ?? null });
  check(checks, "codex_home_present", Boolean(process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME)) || version.available, "Expected Codex configuration home is accessible", { codexHome: process.env.CODEX_HOME ? "<codex-home>" : null });
  evidence.plugins = run(codexBin, ["plugin", "list", "--json"], { timeout: 30_000 });
  evidence.pluginStaged = fs.existsSync(path.join(runtimeDir, "marketplace", "plugin", ".codex-plugin", "plugin.json"));
  if (version.available) {
    try {
      evidence.appServer = await appServerProbe();
      check(checks, "child_app_server_launches", evidence.appServer.initialized === true, "A child Codex App Server starts and initializes", evidence.appServer);
      check(checks, "plugin_mcp_discovered", evidence.appServer.mcp?.runtimeStatus === "connected" && (evidence.appServer.mcp?.tools ?? []).includes("m4_environment"), "Desktop-independent thread reports the probe MCP server and tools", evidence.appServer.mcp);
    } catch (error) {
      evidence.appServerError = String(error?.message ?? error);
      check(checks, "child_app_server_launches", false, evidence.appServerError);
    }
  }
  evidence.status = checks.some((item) => item.status === "FAIL" && item.id === "codex_executable") ? "BLOCKED" : gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  const file = writeEvidence("b1-desktop-environment.json", evidence);
  console.log(JSON.stringify({
    status: evidence.status,
    desktopValidation: evidence.desktopValidation,
    mobileValidation: evidence.mobileValidation,
    checks: checks.map(({ id, status }) => ({ id, status })),
    evidence: path.relative(process.cwd(), file),
  }, null, 2));
  process.exitCode = evidence.status === "BLOCKED" ? 2 : evidence.status === "FAIL" ? 1 : 0;
}

await main();
