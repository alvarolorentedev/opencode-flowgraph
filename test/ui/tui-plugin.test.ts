import { describe, expect, it } from "vitest"
import plugin from "../../src/tui.tsx"

describe("TUI plugin registration", () => {
  it("registers the command, workflow page, and session panel on the OpenCode 2.6.6 context", async () => {
    const layers: unknown[] = []
    const pages: unknown[] = []
    const slots: unknown[] = []
    const context = {
      keymap: {
        layer: (factory: () => unknown) => {
          layers.push(factory())
        },
        mode: { current: () => "base" },
      },
      ui: {
        router: {
          register: (page: unknown) => {
            pages.push(page)
            return () => {}
          },
          navigate: () => {},
          current: () => ({ type: "home" }),
        },
        slot: (claim: unknown) => {
          slots.push(claim)
          return () => {}
        },
      },
    } as never

    const cleanup = await plugin.setup(context)
    expect(plugin.id).toBe("flowgraph.tui")
    expect(layers).toHaveLength(1)
    expect(layers[0]).toMatchObject({
      commands: [
        expect.objectContaining({
          id: "flowgraph.graph",
          slash: { name: "flowgraph", arguments: true },
        }),
      ],
    })
    expect(pages).toEqual([expect.objectContaining({ name: "workflow" })])
    expect(slots).toEqual([expect.objectContaining({ append: "session.panel" })])
    expect(cleanup).toBeTypeOf("function")
    if (typeof cleanup === "function") await cleanup()
  })
})
