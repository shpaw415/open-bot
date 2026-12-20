import { expect, test } from "bun:test"
import { packEventFilter } from "./pack-events"

test("pack event metadata requires a live window and an exact pack/database grant", async () => {
  const headers: Headers[] = []
  const check = packEventFilter("stock-pro", "window-a", (async (_input, init) => {
    headers.push(new Headers(init?.headers))
    if (headers.length > 1) return Response.json({}, { status: 403 })
    return Response.json({ databases: [{ packId: "a", dbId: "stock" }] })
  }) as typeof fetch)
  expect(await Promise.all([
    check("a", "stock"), check("b", "stock"), check("a", "other"),
  ])).toEqual([true, false, false])
  expect(headers).toHaveLength(1)
  expect(headers[0]?.get("x-open-bot-plugin-id")).toBe("stock-pro")
  expect(headers[0]?.get("x-open-bot-desktop-handle")).toBe("window-a")
  expect(await check("a", "stock")).toBe(false)
  expect(headers).toHaveLength(2)
})
