import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    testTimeout: 15_000,
    // Built-CLI tests spawn several subprocesses; cap workers to avoid I/O contention on slow workspaces.
    maxWorkers: 2,
  },
})
