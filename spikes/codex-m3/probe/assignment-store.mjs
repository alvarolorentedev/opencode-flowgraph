// Spike-local assignment handoff for the host-driven option. Not wired to FlowGraph.
// It exists to test the minimum fail-closed correlation semantics:
// offered -> acknowledged (coordinator or native) -> reported -> terminal.
// A report is never terminal. Only a native admission can make a report eligible.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");
const tokenFor = () => crypto.randomBytes(24).toString("base64url");

export function createAssignmentStore({ file, now = Date.now, ttlMs = 120_000 }) {
  const liveTokens = new Map(); // runID -> token; deliberately not persisted
  let state = { version: 1, records: {} };

  const save = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };

  const load = () => {
    if (!fs.existsSync(file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed?.version !== 1 || typeof parsed.records !== "object") throw new Error("invalid store");
      state = parsed;
    } catch {
      state = { version: 1, records: {} };
      throw new Error("assignment store is corrupt");
    }
  };

  const recordFor = (token) => {
    const tokenHash = hash(token);
    return Object.values(state.records).find((record) => record.tokenHash === tokenHash);
  };

  const publicRecord = (record) => ({
    runID: record.runID,
    stepID: record.stepID,
    nodeID: record.nodeID,
    expectedAgentType: record.expectedAgentType,
    state: record.state,
    admission: record.admission,
    agentID: record.agentID,
    report: record.report,
    expiresAt: record.expiresAt,
  });

  const expired = (record) => record.expiresAt <= now();

  return {
    load,

    offer({ runID, stepID, nodeID, expectedAgentType }) {
      const existing = state.records[runID];
      if (existing) {
        if (["unknown", "interrupted", "expired"].includes(existing.state)) {
          throw new Error(`run is ${existing.state}; explicit recovery is required before a new offer`);
        }
        if (existing.state !== "terminal") {
          if (existing.stepID !== stepID) throw new Error("a different assignment is active for this run");
          const live = liveTokens.get(runID);
          if (!live) throw new Error("assignment token is not recoverable after restart");
          return { token: live, reused: true };
        }
      }
      const token = tokenFor();
      const timestamp = now();
      state.records[runID] = {
        runID,
        stepID,
        nodeID,
        expectedAgentType,
        tokenHash: hash(token),
        state: "offered",
        admission: "none",
        agentID: null,
        report: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        expiresAt: timestamp + ttlMs,
      };
      liveTokens.set(runID, token);
      save();
      return { token, reused: false };
    },

    // Coordinator-reported dispatch. It is not native admission.
    acknowledge(token, { agentID, agentType }) {
      const record = recordFor(token);
      if (!record) throw new Error("unknown assignment token");
      if (record.state !== "offered") throw new Error(`cannot acknowledge from ${record.state}`);
      if (expired(record)) {
        record.state = "expired";
        save();
        throw new Error("assignment token expired");
      }
      if (agentType !== record.expectedAgentType) throw new Error("agent profile does not match the assignment");
      record.state = "acknowledged";
      record.admission = "coordinator";
      record.agentID = agentID;
      record.updatedAt = now();
      save();
      return publicRecord(record);
    },

    // Native start signal, e.g. a SubagentStart hook. This does not prevent a spawn;
    // it only proves that the expected native profile started for this token.
    nativeAdmit(token, { agentID, agentType }) {
      const record = recordFor(token);
      if (!record) throw new Error("unknown assignment token");
      if (!["offered", "acknowledged"].includes(record.state)) throw new Error(`cannot admit from ${record.state}`);
      if (expired(record)) {
        record.state = "expired";
        save();
        throw new Error("assignment token expired");
      }
      if (agentType !== record.expectedAgentType) throw new Error("agent profile does not match the assignment");
      record.state = "acknowledged";
      record.admission = "native";
      record.agentID = agentID;
      record.updatedAt = now();
      save();
      return publicRecord(record);
    },

    // A report is accepted only after native admission and before terminal/interrupt.
    report(token, result) {
      const record = recordFor(token);
      if (!record) throw new Error("unknown assignment token");
      if (!["acknowledged", "reported"].includes(record.state)) throw new Error(`cannot report from ${record.state}`);
      if (record.admission !== "native") throw new Error("native admission has not been proven");
      if (expired(record)) {
        record.state = "expired";
        save();
        throw new Error("assignment token expired");
      }
      const serialized = JSON.stringify(result);
      if (record.report !== null) {
        if (JSON.stringify(record.report) === serialized) return publicRecord(record);
        throw new Error("a different report already exists for this assignment");
      }
      record.report = result;
      record.state = "reported";
      record.updatedAt = now();
      save();
      return publicRecord(record);
    },

    // Native terminal signal, e.g. a SubagentStop hook. Never inferred from a report.
    terminal(token, { agentID } = {}) {
      const record = recordFor(token);
      if (!record) throw new Error("unknown assignment token");
      if (record.state !== "reported") throw new Error("a valid report is required before terminal");
      if (agentID !== undefined && record.agentID !== null && agentID !== record.agentID) {
        throw new Error("terminal signal does not match the admitted agent");
      }
      record.state = "terminal";
      record.updatedAt = now();
      save();
      return publicRecord(record);
    },

    interrupt(token) {
      const record = recordFor(token);
      if (!record) throw new Error("unknown assignment token");
      if (record.state === "terminal") throw new Error("assignment already terminal");
      record.state = "interrupted";
      record.updatedAt = now();
      save();
      return publicRecord(record);
    },

    // Restart: in-flight work is unknown, never re-offered and never re-prompted.
    restart() {
      load();
      liveTokens.clear();
      let changed = false;
      for (const record of Object.values(state.records)) {
        if (["offered", "acknowledged", "reported"].includes(record.state)) {
          record.state = "unknown";
          record.updatedAt = now();
          changed = true;
        }
      }
      if (changed) save();
      return this;
    },

    canAdvance(token) {
      const record = recordFor(token);
      return record?.state === "terminal" && record.admission === "native" && record.report !== null;
    },

    status(runID) {
      const record = state.records[runID];
      return record ? publicRecord(record) : null;
    },
  };
}
