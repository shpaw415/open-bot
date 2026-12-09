import { describe, expect, test } from "bun:test"
import { pageStateLabel } from "./Endpoints"

// An always-on page server is never "idle": staying up is what it is for,
// and while it boots the chip says so instead of reading as stopped.
describe("pageStateLabel — the state chip of a public endpoint's server", () => {
  test("without a status the chip names the desktop", () => {
    expect(pageStateLabel(null, "running")).toBe("running")
  })

  test("a lazy server is running or idle", () => {
    expect(pageStateLabel({ running: true }, "running")).toBe("running")
    expect(pageStateLabel({ running: false }, "running")).toBe("idle")
  })

  test("an always-on server is starting, always on, or down — never idle", () => {
    expect(
      pageStateLabel(
        { running: false, alwaysOn: true, starting: true },
        "running",
      ),
    ).toBe("starting")
    expect(pageStateLabel({ running: true, alwaysOn: true }, "running")).toBe(
      "always on",
    )
    expect(pageStateLabel({ running: false, alwaysOn: true }, "running")).toBe(
      "always on · down",
    )
    // A sleeping desktop is where an always-on server is expected to be
    // off: not a fault with the server.
    expect(pageStateLabel({ running: false, alwaysOn: true }, "sleeping")).toBe(
      "always on · asleep",
    )
  })
})
