import { safeSegment } from "../util/ids.js"

const ROOT = "v1"

export const StorageKeys = {
  runsPrefix(projectID: string): string {
    return `${ROOT}/runs/${safeSegment(projectID)}/`
  },
  run(projectID: string, runID: string): string {
    return `${this.runsPrefix(projectID)}${runID}`
  },
  stepsPrefix(projectID: string, runID: string): string {
    return `${ROOT}/steps/${safeSegment(projectID)}/${runID}/`
  },
  step(projectID: string, runID: string, stepID: string): string {
    return `${this.stepsPrefix(projectID, runID)}${stepID}`
  },
  reportsPrefix(projectID: string, runID: string): string {
    return `${ROOT}/reports/${safeSegment(projectID)}/${runID}/`
  },
  report(projectID: string, runID: string, stepID: string): string {
    return `${this.reportsPrefix(projectID, runID)}${stepID}`
  },
  source(projectID: string, runID: string): string {
    return `${ROOT}/run-sources/${safeSegment(projectID)}/${runID}`
  },
  runHarness(projectID: string, runID: string): string {
    return `${ROOT}/run-harness/${safeSegment(projectID)}/${runID}`
  },
  runContext(projectID: string, runID: string): string {
    return `${ROOT}/run-context/${safeSegment(projectID)}/${runID}`
  },
  runReusePrefix(projectID: string, runID: string): string {
    return `${ROOT}/run-reuse/${safeSegment(projectID)}/${runID}/`
  },
  runReuse(projectID: string, runID: string, stepID: string): string {
    return `${this.runReusePrefix(projectID, runID)}${stepID}`
  },
  sessionAssociationsPrefix(projectID: string): string {
    return `${ROOT}/session-associations/${safeSegment(projectID)}/`
  },
  sessionAssociationScopePrefix(projectID: string, scope: string): string {
    return `${this.sessionAssociationsPrefix(projectID)}${safeSegment(scope)}/`
  },
  sessionAssociation(projectID: string, scope: string, hash: string): string {
    return `${this.sessionAssociationScopePrefix(projectID, scope)}${hash}`
  },
  retiredContextsPrefix(projectID: string): string {
    return `${ROOT}/retired-contexts/${safeSegment(projectID)}/`
  },
  retiredContext(projectID: string, contextHash: string): string {
    return `${this.retiredContextsPrefix(projectID)}${safeSegment(contextHash)}`
  },
  backup(projectID: string, workflowID: string, hash: string): string {
    return `${ROOT}/workflow-backups/${safeSegment(projectID)}/${workflowID}/${hash}`
  },
  backupPrefix(projectID: string, workflowID: string): string {
    return `${ROOT}/workflow-backups/${safeSegment(projectID)}/${workflowID}/`
  },
  idem(projectID: string, requestHash: string): string {
    return `${ROOT}/idem/${safeSegment(projectID)}/${requestHash}`
  },
  lease(projectID: string): string {
    return `${ROOT}/leases/${safeSegment(projectID)}`
  },
}
