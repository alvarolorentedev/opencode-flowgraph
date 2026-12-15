import type { Plugin } from "@opencode/plugin"

/** Full plugin Context, including plugin-only surfaces such as tool/storage/RPC. */
export type OpenCodePluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]
