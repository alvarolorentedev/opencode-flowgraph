import { z } from "zod"
import {
  MemoryKindSchema,
  MemoryReferenceSchema,
  type MemoryEntryPatch,
  type MemoryEntryView,
} from "../memory/index.js"
import type { WorkflowStore } from "../state/store.js"
import type { RunRecord } from "../state/types.js"
import type { ActiveInvocation, InvocationRegistry } from "./report-intake.js"
import { isTerminalStatus } from "./lifecycle.js"
import type { WorkflowMemory } from "./memory.js"

export const MemoryToolInputSchema = z
  .object({
    action: z.enum(["list", "search", "get", "save", "update"]),
    id: z.string().min(1).max(64).optional(),
    query: z.string().min(1).max(256).optional(),
    kind: MemoryKindSchema.optional(),
    title: z.string().min(1).max(200).optional(),
    body: z.string().min(1).max(4_096).optional(),
    references: z.array(MemoryReferenceSchema).max(20).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict()

export type MemoryToolInput = z.infer<typeof MemoryToolInputSchema>

export type MemoryToolResult =
  | { action: "list"; entries: MemoryEntryView[] }
  | { action: "search"; entries: MemoryEntryView[] }
  | { action: "get"; entry: MemoryEntryView | null }
  | { action: "save"; entry: MemoryEntryView }
  | { action: "update"; entry: MemoryEntryView }

type ToolRun = Pick<RunRecord, "runID" | "project" | "memoryContextID">

function rejectFields(input: MemoryToolInput, fields: Array<keyof MemoryToolInput>): void {
  for (const field of fields) {
    if (input[field] !== undefined) {
      throw new Error(`memory ${input.action} does not accept "${field}"`)
    }
  }
}

function validateAction(input: MemoryToolInput): void {
  switch (input.action) {
    case "list":
      rejectFields(input, ["id", "query", "title", "body", "references", "expectedRevision"])
      return
    case "search":
      if (input.query === undefined) throw new Error("memory search requires query")
      rejectFields(input, ["id", "title", "body", "references", "expectedRevision"])
      return
    case "get":
      if (input.id === undefined) throw new Error("memory get requires id")
      rejectFields(input, ["query", "kind", "title", "body", "references", "limit", "expectedRevision"])
      return
    case "save":
      if (input.kind === undefined) throw new Error("memory save requires kind")
      if (input.title === undefined) throw new Error("memory save requires title")
      if (input.body === undefined) throw new Error("memory save requires body")
      rejectFields(input, ["query", "limit", "expectedRevision"])
      return
    case "update":
      if (input.id === undefined) throw new Error("memory update requires id")
      if (input.kind === undefined && input.title === undefined && input.body === undefined && input.references === undefined) {
        throw new Error("memory update requires at least one changed field")
      }
      rejectFields(input, ["query", "limit"])
      return
  }
}

export class WorkflowMemoryTools {
  constructor(
    private readonly deps: {
      memory: WorkflowMemory
      store: WorkflowStore
      invocations: InvocationRegistry
    },
  ) {}

  private activeInvocation(sessionID: string): ActiveInvocation {
    const invocation = this.deps.invocations.get(sessionID)
    if (!invocation) {
      throw new Error(
        "flowgraph_memory is only available during an active workflow node session. " +
          "Finish the node normally or use the workflow RPC API to start a run.",
      )
    }
    return invocation
  }

  private async activeRun(invocation: ActiveInvocation): Promise<RunRecord> {
    const run = await this.deps.store.getRun(invocation.projectID, invocation.runID)
    if (!run) throw new Error("workflow run for this session was not found")
    if (isTerminalStatus(run.status) || run.status === "paused" || run.cancel !== null) {
      throw new Error("workflow node is not active or was cancelled")
    }
    if (run.execution !== undefined) {
      const active = run.execution.branches.some((branch) =>
        branch.active?.stepID === invocation.stepID &&
        branch.active.sessionID === invocation.sessionID &&
        branch.active.nodeID === invocation.nodeID)
      if (!active) throw new Error("workflow node is not active or was cancelled")
    }
    return run
  }

  async execute(sessionID: string, rawInput: unknown): Promise<MemoryToolResult> {
    const invocation = this.activeInvocation(sessionID)
    const run = await this.activeRun(invocation)
    const parsed = MemoryToolInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw new Error(`invalid memory tool input: ${issue?.path.join(".") || "input"} ${issue?.message ?? "is invalid"}`)
    }
    const input = parsed.data
    validateAction(input)
    const provenance = async () => this.deps.memory.provenanceFor(run as ToolRun, {
      author: invocation.agentID ?? invocation.nodeID,
      stepID: invocation.stepID,
      nodeID: invocation.nodeID,
    })
    switch (input.action) {
      case "list": {
        const entries = await this.deps.memory.list(run as ToolRun, {
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.limit === undefined ? {} : { limit: Math.min(input.limit, 100) }),
        })
        return { action: "list", entries }
      }
      case "search": {
        const entries = await this.deps.memory.search(run as ToolRun, input.query!, {
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        })
        return { action: "search", entries }
      }
      case "get": {
        const entry = await this.deps.memory.get(run as ToolRun, input.id!)
        return { action: "get", entry: entry ?? null }
      }
      case "save": {
        const saved = await this.deps.memory.save(
          run as ToolRun,
          {
            kind: input.kind!,
            title: input.title!,
            body: input.body!,
            ...(input.references === undefined ? {} : { references: input.references }),
          },
          await provenance(),
          input.id === undefined ? {} : { id: input.id },
        )
        const view = await this.deps.memory.get(run as ToolRun, saved.id)
        if (!view) throw new Error("saved memory entry could not be read back")
        return { action: "save", entry: view }
      }
      case "update": {
        const patch: MemoryEntryPatch = {
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(input.references === undefined ? {} : { references: input.references }),
        }
        const updated = await this.deps.memory.update(
          run as ToolRun,
          input.id!,
          patch,
          await provenance(),
          input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision },
        )
        const view = await this.deps.memory.get(run as ToolRun, updated.id)
        if (!view) throw new Error("updated memory entry could not be read back")
        return { action: "update", entry: view }
      }
    }
  }
}
