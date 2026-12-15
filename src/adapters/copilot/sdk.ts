/**
 * Isolated, lazy loader for the official Copilot SDK. Importing the adapter
 * or CLI must not load the SDK or its bundled runtime for other harnesses.
 */
export type CopilotSdk = typeof import("@github/copilot-sdk")

export async function loadCopilotSdk(): Promise<CopilotSdk> {
  return await import("@github/copilot-sdk")
}
