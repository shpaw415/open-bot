import { describe, expect, test } from "bun:test"
import { buildFrameAgentCode } from "../scripts/build-frame-agent"
import { NAV_DOM_FRAME_IIFE } from "./frame-agent.generated"

describe("NAV_DOM_FRAME_IIFE bundle", () => {
  test("matches fresh Bun.build output, parses cleanly, and has zero ${ or </script", async () => {
    const fresh = await buildFrameAgentCode()
    expect(NAV_DOM_FRAME_IIFE).toBe(fresh)
    expect(NAV_DOM_FRAME_IIFE).not.toContain("${")
    expect(NAV_DOM_FRAME_IIFE.toLowerCase()).not.toContain("</script")
    expect(() => new Function(NAV_DOM_FRAME_IIFE)).not.toThrow()
  })
})
