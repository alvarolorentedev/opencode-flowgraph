import { z } from "zod"
import { Rpc } from "@opencode/plugin/rpc"
import {
  CapabilitiesOutputSchema,
  ControlRunInputSchema,
  DeclaredErrorSchema,
  DeleteWorkflowInputSchema,
  DeleteWorkflowOutputSchema,
  FindRunInputSchema,
  FindRunOutputSchema,
  GetRunGraphInputSchema,
  GetWorkflowInputSchema,
  ListRunsInputSchema,
  ListRunsOutputSchema,
  ListWorkflowsOutputSchema,
  RespondRunInputSchema,
  RetireContextInputSchema,
  RetireContextOutputSchema,
  ResumeRunInputSchema,
  RunControlOutputSchema,
  RunGraphOutputSchema,
  RunInputSchema,
  RunStepInputSchema,
  RunUpdatedEventSchema,
  SaveWorkflowInputSchema,
  SaveWorkflowOutputSchema,
  StartRunInputSchema,
  StartRunOutputSchema,
  ValidateWorkflowInputSchema,
  ValidationViewSchema,
  WorkflowViewSchema,
} from "../../../contract.js"
import { RunDetailSchema, StepRecordSchema } from "../../../state/types.js"
import { HarnessCapabilitiesSchema } from "../../../execution/harness.js"
import { SupervisionOutputSchema } from "../../../supervision.js"

const errors = {
  not_found: DeclaredErrorSchema,
  invalid_input: DeclaredErrorSchema,
  invalid_workflow: DeclaredErrorSchema,
  unsafe_path: DeclaredErrorSchema,
  stale_revision: DeclaredErrorSchema,
  not_owner: DeclaredErrorSchema,
  project_busy: DeclaredErrorSchema,
  idempotency_conflict: DeclaredErrorSchema,
  too_many_runs: DeclaredErrorSchema,
  permission_pending: DeclaredErrorSchema,
  ambiguous_requires_confirmation: DeclaredErrorSchema,
  not_resumable: DeclaredErrorSchema,
  invalid_state: DeclaredErrorSchema,
  unavailable: DeclaredErrorSchema,
} as const

export const FlowgraphRpc = Rpc.define({
  id: "flowgraph",
  methods: {
    capabilities: {
      input: z.object({}).strict().optional(),
      output: CapabilitiesOutputSchema,
    },
    harnessCapabilities: {
      input: z.object({}).strict().optional(),
      output: HarnessCapabilitiesSchema,
    },
    supervision: {
      input: z.object({}).strict().optional(),
      output: SupervisionOutputSchema,
      errors,
    },
    listWorkflows: {
      input: z.object({}).strict().optional(),
      output: ListWorkflowsOutputSchema,
      errors,
    },
    getWorkflow: {
      input: GetWorkflowInputSchema,
      output: WorkflowViewSchema,
      errors,
    },
    validateWorkflow: {
      input: ValidateWorkflowInputSchema,
      output: ValidationViewSchema,
      errors,
    },
    saveWorkflow: {
      input: SaveWorkflowInputSchema,
      output: SaveWorkflowOutputSchema,
      errors,
    },
    deleteWorkflow: {
      input: DeleteWorkflowInputSchema,
      output: DeleteWorkflowOutputSchema,
      errors,
    },
    startRun: {
      input: StartRunInputSchema,
      output: StartRunOutputSchema,
      errors,
    },
    retireContext: {
      input: RetireContextInputSchema,
      output: RetireContextOutputSchema,
      errors,
    },
    listRuns: {
      input: ListRunsInputSchema,
      output: ListRunsOutputSchema,
      errors,
    },
    findRun: {
      input: FindRunInputSchema,
      output: FindRunOutputSchema,
      errors,
    },
    getRun: {
      input: RunInputSchema,
      output: RunDetailSchema,
      errors,
    },
    getRunGraph: {
      input: GetRunGraphInputSchema,
      output: RunGraphOutputSchema,
      errors,
    },
    getRunStep: {
      input: RunStepInputSchema,
      output: StepRecordSchema,
      errors,
    },
    pauseRun: {
      input: ControlRunInputSchema,
      output: RunControlOutputSchema,
      errors,
    },
    resumeRun: {
      input: ResumeRunInputSchema,
      output: RunControlOutputSchema,
      errors,
    },
    respondRun: {
      input: RespondRunInputSchema,
      output: RunControlOutputSchema,
      errors,
    },
    cancelRun: {
      input: ControlRunInputSchema,
      output: RunControlOutputSchema,
      errors,
    },
  },
  events: {
    runUpdated: { schema: RunUpdatedEventSchema },
  },
})

export type FlowgraphRpcDefinition = typeof FlowgraphRpc
export type { WorkflowView, ValidationView, CapabilitiesOutput, RunDetailView, StepView } from "../../../contract.js"
