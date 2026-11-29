import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAssignmentStore } from "./assignment-store.mjs";

const nextFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "flowgraph-assignment-")), "assignments.json");
const offer = (store, overrides = {}) =>
  store.offer({
    runID: "run-1",
    stepID: "step-1",
    nodeID: "developer",
    expectedAgentType: "flowgraph_developer",
    ...overrides,
  });
const report = { outcome: "done", summary: "implemented", feedback: "", evidence: [] };

test("report before native terminal does not advance", () => {
  const store = createAssignmentStore({ file: nextFile() });
  const { token } = offer(store);
  store.nativeAdmit(token, { agentID: "agent-1", agentType: "flowgraph_developer" });
  store.report(token, report);
  assert.equal(store.status("run-1").state, "reported");
  assert.equal(store.canAdvance(token), false);
  store.terminal(token, { agentID: "agent-1" });
  assert.equal(store.canAdvance(token), true);
});

test("coordinator acknowledgement is not native admission", () => {
  const store = createAssignmentStore({ file: nextFile() });
  const { token } = offer(store);
  store.acknowledge(token, { agentID: "agent-1", agentType: "flowgraph_developer" });
  assert.equal(store.status("run-1").admission, "coordinator");
  assert.throws(() => store.report(token, report), /native admission has not been proven/);
});

test("wrong agent profile is rejected", () => {
  const store = createAssignmentStore({ file: nextFile() });
  const { token } = offer(store);
  assert.throws(
    () => store.nativeAdmit(token, { agentID: "agent-1", agentType: "flowgraph_reviewer" }),
    /does not match/,
  );
});

test("restart with an offered assignment is fail-closed and does not re-offer", () => {
  const file = nextFile();
  const store = createAssignmentStore({ file });
  const { token } = offer(store);
  store.restart();
  assert.equal(store.status("run-1").state, "unknown");
  assert.equal(store.canAdvance(token), false);
  assert.throws(() => offer(store), /explicit recovery/);
  assert.throws(() => store.report(token, report), /cannot report from unknown/);
});

test("late report after interruption is rejected", () => {
  const store = createAssignmentStore({ file: nextFile() });
  const { token } = offer(store);
  store.nativeAdmit(token, { agentID: "agent-1", agentType: "flowgraph_developer" });
  store.interrupt(token);
  assert.throws(() => store.report(token, report), /cannot report from interrupted/);
  assert.equal(store.canAdvance(token), false);
});

test("duplicate report is idempotent; conflicting report and stale token are rejected", () => {
  const store = createAssignmentStore({ file: nextFile() });
  const { token } = offer(store);
  store.nativeAdmit(token, { agentID: "agent-1", agentType: "flowgraph_developer" });
  store.report(token, report);
  assert.equal(store.report(token, report).state, "reported");
  assert.throws(
    () => store.report(token, { ...report, summary: "different" }),
    /different report/,
  );
  store.terminal(token, { agentID: "agent-1" });
  assert.throws(() => store.report(token, report), /cannot report from terminal/);
  const next = offer(store, { stepID: "step-2" });
  assert.notEqual(next.token, token);
  assert.throws(() => store.report(token, report), /unknown assignment token/);
});

test("expired token fails closed", () => {
  let clock = 0;
  const store = createAssignmentStore({ file: nextFile(), now: () => clock, ttlMs: 10 });
  const { token } = offer(store);
  clock = 20;
  assert.throws(
    () => store.nativeAdmit(token, { agentID: "agent-1", agentType: "flowgraph_developer" }),
    /expired/,
  );
  assert.equal(store.status("run-1").state, "expired");
});
