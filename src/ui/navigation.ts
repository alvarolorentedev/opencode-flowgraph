import type { Route } from "@opencode/plugin/tui/context"

/** Leaving the workflow page returns to where it was opened from, or home. */
export function leavePageDestination(returnRoute?: Route): Route {
  return returnRoute ?? { type: "home" }
}
