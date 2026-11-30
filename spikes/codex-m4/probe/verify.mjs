#!/usr/bin/env node
// Single local verification entry point and evidence summary.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { check, ensureDirs, gateStatus, here, readEvidence, writeEvidence } from "./lib.mjs";

const args = new Set(process.argv.slice(2));
const evidenceFiles = {
  B1: "b1-desktop-environment.json",
  B2: "b2-lifecycle.json",
  B3: "b3-native-threads.json",
  B4: "b4-elicitation.json",
  B5: "b5-approval.json",
  B6: "b6-isolation.json",
  B7: "b7-hooks.json",
  B8: "b8-background.json",
  B9: "b9-multi-host-local.json",
};

function runProbe(script, label) {
  const result = spawnSync(process.execPath, [path.join(here, script)], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 120_000,
  });
  return {
    label,
    code: result.status,
    stdout: result.stdout?.trim() ?? "",
    stderr: result.stderr?.trim() ?? "",
    error: result.error ? String(result.error.message ?? result.error) : undefined,
    status: result.status === 0 ? "PASS" : result.status === 2 ? "BLOCKED" : "FAIL",
  };
}

function statusReport() {
  const checks = [];
  const probes = Object.entries(evidenceFiles).map(([probe, file]) => {
    const evidence = readEvidence(file);
    const status = evidence?.status ?? "NOT RUN";
    check(checks, probe.toLowerCase(), status === "PASS", `${probe} ${status}`, { file, status, date: evidence?.date ?? null, mode: evidence?.mode ?? null });
    return { probe, status, file: evidence ? file : null, mode: evidence?.mode ?? null };
  });
  const setup = readEvidence("setup.json");
  const desktop = readEvidence("b1-desktop-environment.json");
  const result = {
    date: new Date().toISOString(),
    setup: setup ? { status: setup.status, codex: setup.codex?.version ?? null, schemaDigest: setup.schema?.digest ?? null } : null,
    probes,
    realDesktop: desktop?.desktopValidation ?? "NOT RUN",
    mobile: desktop?.mobileValidation ?? "NOT RUN",
    localStatus: probes.filter((probe) => ["B2", "B4", "B5", "B9"].includes(probe.probe)).every((probe) => probe.status === "PASS") ? "PASS" : "NOT RUN",
  };
  return result;
}

function main() {
  ensureDirs();
  if (args.has("--status")) {
    console.log(JSON.stringify(statusReport(), null, 2));
    return;
  }

  const checks = [];
  const result = {
    date: new Date().toISOString(),
    mode: "local probe execution; no real Codex, Desktop, or mobile evidence",
    runs: [],
    checks,
    gates: {},
  };
  const selfTest = runProbe("self-test.mjs", "local-self-test");
  const multiHost = runProbe("multi-host.mjs", "multi-host");
  const environment = runProbe("desktop-environment.mjs", "desktop-environment-check");
  result.runs.push(selfTest, multiHost, environment);
  check(checks, "local_mcp_self_test", selfTest.status === "PASS", "Delayed lifecycle, elicitation, approvals and hook script run locally", selfTest);
  check(checks, "multi_host_local", multiHost.status === "PASS", "Two MCP host processes share persisted task state", multiHost);
  check(checks, "desktop_environment_check", environment.status !== "FAIL", "Environment probe ran; BLOCKED means Codex/Desktop is unavailable", environment);

  result.localStatus = gateStatus(checks);
  result.gates = statusReport().probes.reduce((gates, probe) => ({ ...gates, [probe.probe]: probe.status }), {});
  result.gates.realDesktop = "NOT RUN";
  result.gates.mobile = "NOT RUN";
  result.completedAt = new Date().toISOString();
  const file = writeEvidence("verification-local.json", result);
  console.log(JSON.stringify({
    localStatus: result.localStatus,
    gates: result.gates,
    checks: checks.map(({ id, status }) => ({ id, status })),
    evidence: path.relative(process.cwd(), file),
    next: "Run the real probes in spikes/codex-m4/README.md; local checks never pass Desktop or mobile gates.",
  }, null, 2));
  process.exitCode = result.localStatus === "PASS" ? 0 : 1;
}

main();
