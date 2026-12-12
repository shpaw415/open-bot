import { expect, test } from "bun:test"
import { helpResults } from "./Help"
import { parseRoute } from "./routes"

test("Help finds accented queries, excludes admin guides for members, and sends users to real pages", () => {
  const paths = (query: string, admin = false) =>
    helpResults(query, admin).flatMap((group) =>
      group.guides.map((guide) => guide.path),
    )
  expect(paths("memoire embedding")).toContain("/config/memory")
  expect(paths("2fa")).toContain("/config/account")
  expect(paths("").some((path) => path.startsWith("/admin"))).toBe(false)
  expect(paths("team", true)).toContain("/admin?tab=team")
  for (const path of paths("", true)) {
    const route = parseRoute(new URL(path, "https://example.org").pathname, [])
    expect(route.redirect).toBeUndefined()
    expect(route.route.view).not.toBe("not-found")
  }
})
