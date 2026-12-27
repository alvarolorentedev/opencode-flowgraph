import { spawnSync } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

const directory = await mkdtemp(path.join(os.tmpdir(), "flowgraph-opencode-integration-"))
const report = path.join(directory, "vitest.json")
const command = [
  'version="$(opencode --version)"',
  'if [ "$version" != "opencode v2.6.6" ]; then echo "Expected OpenCode 2.6.6, got $version" >&2; exit 1; fi',
  'export OPENCODE_BIN="$(command -v opencode)"',
  "export OPENCODE_SMOKE=1 OPENCODE_MODEL_INTEGRATION=1",
  'bun x vitest run test/integration --reporter=json --outputFile="$FLOWGRAPH_INTEGRATION_REPORT"',
].join(" && ")

try {
  const result = spawnSync(
    "npm",
    ["exec", "--yes", "--package=@opencode/cli@2.6.6", "--", "sh", "-c", command],
    {
      env: { ...process.env, FLOWGRAPH_INTEGRATION_REPORT: report },
      stdio: "inherit",
    },
  )
  if (result.error) throw result.error
  let resultFile
  try {
    resultFile = JSON.parse(await readFile(report, "utf8"))
  } catch (error) {
    if (result.status === 0) throw error
  }
  if (
    result.status !== 0 ||
    resultFile?.numTotalTests !== 14 ||
    resultFile?.numPassedTests !== 14 ||
    resultFile?.numFailedTests !== 0 ||
    resultFile?.numPendingTests !== 0
  ) {
    const failures = (resultFile?.testResults ?? []).flatMap((suite) =>
      (suite.assertionResults ?? [])
        .filter((test) => test.status === "failed")
        .map((test) => `${suite.name}: ${test.fullName}\n${(test.failureMessages ?? []).join("\n")}`),
    )
    throw new Error(
      `Expected fourteen passing integration tests and no skips; got ${resultFile?.numPassedTests ?? 0} passed, ` +
        `${resultFile?.numFailedTests ?? 0} failed, ${resultFile?.numPendingTests ?? 0} skipped ` +
        `(${resultFile?.numTotalTests ?? 0} total).${failures.length ? `\n${failures.join("\n\n")}` : ""}`,
    )
  }
  console.log("Pinned OpenCode 2.6.6 integration passed: fourteen tests, zero skipped.")
} finally {
  await rm(directory, { recursive: true, force: true })
}
