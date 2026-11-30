# M4.0 gate status

Date: 2026-11-30
Source commit: `730ccc140fef023210323ddb5a24bf40e3b979c8`
Environment: Linux; no Codex CLI, Codex Desktop, or mobile Remote device is available.

## Existing evidence

The M3 spike records prior evidence for Codex App Server mechanics, real ChatGPT authentication on `codex-cli 0.171.0`, structured output, native terminal events, interruption, fail-closed approval handling, a Developer/Reviewer loop, and mock-provider cross-process `thread/resume`. See `spikes/codex-m3/REPORT.md` and `spikes/codex-m3/evidence/`.

That evidence does not pass the Desktop/mobile M4.0 gates.

## Mandatory gates

| Gate | Status | Reason |
|---|---|---|
| macOS Codex Desktop plugin install and MCP startup | BLOCKED | No macOS Desktop host |
| Main conversation turn ends while workflow continues | BLOCKED | Requires Desktop host |
| Mobile Remote pairing and supervision | BLOCKED | No paired mobile device |
| MCP elicitation approval UI on Desktop | BLOCKED | Requires Desktop host |
| MCP elicitation approval UI on mobile Remote | BLOCKED | Requires paired mobile device |
| `disabledPluginIds` child isolation on real Codex | BLOCKED | No Codex binary; source/schema only |
| Plugin `PreToolUse` hook in child App Server threads | BLOCKED | No Codex binary or Desktop host |
| Child App Server termination/restart on real Codex | BLOCKED | No Codex binary |
| MCP host termination/restart on real Codex Desktop | BLOCKED | No Desktop host |
| Delayed approval after `flowgraph_run` returns | BLOCKED | Requires the production MCP host and Desktop/mobile UI |

No blocked or skipped gate is counted as passed.

## Completion instructions

Run the approved M4.0 checklist on a macOS host with the pinned Codex version, a real ChatGPT account, and a paired iOS or Android device. Record:

- macOS and Codex versions;
- protocol schema digest;
- plugin install source and package checksum;
- Desktop screenshots or recording for run/status/human/permission flows;
- mobile recording for supervision and decisions;
- child App Server and MCP host termination/restart evidence;
- child tool-isolation evidence, including indirect shell invocation attempts;
- hook loading and protected-path evidence;
- delayed execution after the originating conversation turn ends.

Production Codex implementation that depends on a failed gate remains blocked until that gate passes.
