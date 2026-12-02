import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import {
  CODEX_MCP_CAPABILITIES,
  SANDBOX_LAUNCHER,
  SANDBOX_STATE,
  SANDBOX_STATE_META,
  projectContextFromToolParams,
} from "../../../src/adapters/codex/mcp-context.js"

describe("Codex MCP project context", () => {
  it("advertises the sandbox-state capabilities in Codex's negotiated experimental field", () => {
    expect(CODEX_MCP_CAPABILITIES).toEqual({
      tools: {},
      resources: {},
      experimental: { [SANDBOX_STATE]: {}, [SANDBOX_STATE_META]: {} },
    })
  })

  it("resolves the project from Desktop tool-call metadata using the legacy state alias", () => {
    const project = path.join(os.tmpdir(), "flowgraph-desktop-project")
    const sandboxState = {
      permissionProfile: {},
      sandboxCwd: pathToFileURL(project).href,
      codexLinuxSandboxExe: null,
      useLegacyLandlock: false,
      useMxc: false,
    }
    const request = {
      name: "flowgraph_list",
      arguments: {},
      _meta: {
        [SANDBOX_STATE]: sandboxState,
        [SANDBOX_STATE_META]: sandboxState,
        [SANDBOX_LAUNCHER]: { codexExecutable: "/opt/homebrew/bin/codex" },
      },
    }

    expect(projectContextFromToolParams(request)).toEqual({
      projectPath: project,
      codexExecutable: "/opt/homebrew/bin/codex",
    })

    expect(projectContextFromToolParams({
      _meta: { [SANDBOX_STATE_META]: { sandboxCwd: "/verified/project" } },
    }).projectPath).toBe("/verified/project")
  })

  it("does not infer project or launcher paths from tool arguments or process defaults", () => {
    expect(() => projectContextFromToolParams({
      name: "flowgraph_list",
      arguments: { project: "/untrusted/model/path" },
      _meta: {},
    })).toThrow("FlowGraph could not verify the open project")

    expect(projectContextFromToolParams({
      name: "flowgraph_list",
      arguments: {},
      _meta: { [SANDBOX_STATE]: { sandboxCwd: "/verified/project" } },
    }).codexExecutable).toBeUndefined()
  })
})
