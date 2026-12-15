declare module "@semantic-release/commit-analyzer" {
  export function analyzeCommits(
    pluginConfig: { preset?: string },
    context: {
      cwd: string
      logger: { log: (message: string, ...args: unknown[]) => void }
      commits: Array<{ message: string; hash: string }>
    },
  ): Promise<string | null>
}
