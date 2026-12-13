import { describe, expect, it } from "vitest"
import type { Route } from "@opencode/plugin/tui/context"
import { leavePageDestination } from "../../src/ui/navigation.js"

describe("workflow page navigation", () => {
  it("returns to the route the page was opened from", () => {
    const route: Route = { type: "session", sessionID: "ses_1" }
    expect(leavePageDestination(route)).toBe(route)
  })

  it("returns home when the page has no return route", () => {
    expect(leavePageDestination()).toEqual({ type: "home" })
  })
})
