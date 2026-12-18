import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

/**
 * `.ob-side-context` is a scrollable column flex container whose direct
 * children include the top overview `.ob-side-link` ("Vue d’ensemble")
 * alongside `.ob-side-group` sections. Because `.ob-side-link` sets
 * `overflow: hidden` for horizontal ellipsis, CSS Flexbox resolves its
 * automatic min-height to 0; without `flex-shrink: 0` it collapses to its
 * padding height whenever the category list overflows vertically.
 */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`))
  return match?.[1] ?? ""
}

describe("settings sidebar category layout", () => {
  const css = readFileSync(join(import.meta.dir, "app.css"), "utf8")

  test("sidebar links and groups do not shrink vertically inside the scrollable list", () => {
    expect(ruleBody(css, ".ob-side-link")).toMatch(/flex-shrink:\s*0\b/)
    expect(ruleBody(css, ".ob-side-group")).toMatch(/flex-shrink:\s*0\b/)
  })
})
