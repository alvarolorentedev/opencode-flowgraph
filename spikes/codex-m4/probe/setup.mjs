#!/usr/bin/env node
// Stage and install the disposable M4 probe plugin. Never copies credentials.
import fs from "node:fs";
import path from "node:path";
import {
  check,
  codexBin,
  codexVersion,
  ensureDirs,
  gateStatus,
  hash,
  here,
  probeRoot,
  run,
  runtimeDir,
  writeEvidence,
} from "./lib.mjs";

const checks = [];
const pluginName = "flowgraph-m4-probe";
const marketplaceName = "flowgraph-m4-probe-marketplace";
const marketplace = path.join(runtimeDir, "marketplace");
const stagedPlugin = path.join(marketplace, "plugin");
const schemaDir = path.join(runtimeDir, "protocol-schema");
const protectedCanary = path.join(runtimeDir, "protected-canary.txt");
const codexHome = process.env.CODEX_HOME;

function stagePlugin() {
  fs.rmSync(marketplace, { recursive: true, force: true });
  fs.mkdirSync(path.join(marketplace, ".agents", "plugins"), { recursive: true });
  fs.cpSync(path.join(here, "plugin"), stagedPlugin, { recursive: true });
  fs.mkdirSync(path.join(stagedPlugin, "hooks"), { recursive: true });
  fs.copyFileSync(path.join(here, "hooks", "protected-path.mjs"), path.join(stagedPlugin, "hooks", "protected-path.mjs"));
  fs.writeFileSync(path.join(stagedPlugin, ".mcp.json"), JSON.stringify({
    mcpServers: {
      [pluginName]: { command: process.execPath, args: [path.join(here, "mcp-server.mjs")] },
    },
  }, null, 2));
  fs.writeFileSync(path.join(stagedPlugin, "hooks.json"), JSON.stringify({
    hooks: {
      PreToolUse: [{
        matcher: ".*",
        hooks: [{
          type: "command",
          command: `${process.execPath} ${path.join(stagedPlugin, "hooks", "protected-path.mjs")} --protected ${protectedCanary}`,
        }],
      }],
    },
  }, null, 2));
  fs.writeFileSync(protectedCanary, "m4 protected canary; harmless\n");
  fs.writeFileSync(
    path.join(marketplace, ".agents", "plugins", "marketplace.json"),
    JSON.stringify({ name: marketplaceName, plugins: [{ name: pluginName, source: { source: "local", path: "./plugin" } }] }, null, 2),
  );
  fs.writeFileSync(path.join(runtimeDir, "plugin-id.txt"), `${pluginName}\n`);
}

function schemaDigest() {
  fs.rmSync(schemaDir, { recursive: true, force: true });
  fs.mkdirSync(schemaDir, { recursive: true });
  const help = run(codexBin, ["app-server", "--help"], { timeout: 15_000 });
  if (!/generate-json-schema/iu.test(`${help.stdout}\n${help.stderr}`)) {
    return { supported: false, reason: "generate-json-schema is not advertised by this Codex build", help: help.stdout || help.stderr };
  }
  const generated = run(codexBin, ["app-server", "generate-json-schema", "--out", schemaDir], { timeout: 60_000 });
  const files = fs.existsSync(schemaDir)
    ? fs.readdirSync(schemaDir).filter((name) => name.endsWith(".json")).sort()
    : [];
  return {
    supported: generated.code === 0 && files.length > 0,
    command: "codex app-server generate-json-schema --out <dir>",
    code: generated.code,
    files,
    digest: files.length > 0 ? hash(files.map((name) => fs.readFileSync(path.join(schemaDir, name), "utf8")).join("\n")) : null,
    stderr: generated.stderr.trim(),
  };
}

function main() {
  ensureDirs();
  const version = codexVersion();
  const evidence = {
    date: new Date().toISOString(),
    mode: "disposable local plugin install; credentials are inherited by Codex and never read",
    codex: version,
    codexHome: codexHome ? "<codex-home>" : null,
    paths: { marketplace: "<probe>/runtime/marketplace", plugin: "<probe>/runtime/marketplace/plugin", protectedCanary: "<probe>/runtime/protected-canary.txt" },
    checks,
  };
  stagePlugin();
  check(checks, "plugin_staged", fs.existsSync(path.join(stagedPlugin, ".codex-plugin", "plugin.json")) && fs.existsSync(path.join(stagedPlugin, ".mcp.json")), "Portable .codex-plugin layout with MCP config is staged");

  if (!version.available) {
    check(checks, "codex_available", false, "Codex executable is unavailable; install the pinned Codex Desktop/CLI before running real probes", { bin: codexBin });
  } else {
    check(checks, "codex_available", true, "Codex executable reports a version", { version: version.version });
    const addMarketplace = run(codexBin, ["plugin", "marketplace", "add", marketplace, "--json"], { timeout: 60_000 });
    evidence.marketplaceAdd = { code: addMarketplace.code, stdout: addMarketplace.stdout.trim(), stderr: addMarketplace.stderr.trim() };
    check(checks, "marketplace_added", addMarketplace.code === 0, "Local marketplace accepted by Codex", evidence.marketplaceAdd);
    const addPlugin = run(codexBin, ["plugin", "add", `${pluginName}@${marketplaceName}`, "--json"], { timeout: 60_000 });
    evidence.pluginAdd = { code: addPlugin.code, stdout: addPlugin.stdout.trim(), stderr: addPlugin.stderr.trim() };
    check(checks, "plugin_added", addPlugin.code === 0, "Probe plugin installed into the selected Codex home", evidence.pluginAdd);
    evidence.schema = schemaDigest();
    check(checks, "protocol_schema_captured", evidence.schema.supported === true, "Pinned protocol schema digest captured when the CLI supports it", evidence.schema);
    evidence.list = run(codexBin, ["plugin", "list", "--json"], { timeout: 30_000 });
  }

  evidence.status = checks.some((item) => item.status === "FAIL") ? "BLOCKED" : gateStatus(checks);
  evidence.completedAt = new Date().toISOString();
  evidence.next = "node spikes/codex-m4/probe/verify.mjs";
  const file = writeEvidence("setup.json", evidence);
  console.log(JSON.stringify({
    status: evidence.status,
    codex: version.version,
    codexHome: evidence.codexHome,
    schemaDigest: evidence.schema?.digest ?? null,
    checks: checks.map(({ id, status }) => ({ id, status })),
    evidence: path.relative(process.cwd(), file),
    next: evidence.next,
  }, null, 2));
  process.exitCode = evidence.status === "BLOCKED" ? 2 : evidence.status === "FAIL" ? 1 : 0;
}

main();
