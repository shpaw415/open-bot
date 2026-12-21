import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { compile } from "@mdx-js/mdx"
import type { Root } from "hast"
import rehypeSlug from "rehype-slug"
import remarkGfm from "remark-gfm"
import { visit } from "unist-util-visit"
import { docsNav } from "../site.config"
import { guides, repositoryGuides } from "./repository-guides"

test("hosting guides render inside the site with navigable chapters and source links", async () => {
  const navigation = docsNav.flatMap((section) =>
    section.items.map((item) => item.href),
  )
  const anchors = new Map<string, Set<string>>()
  const links: URL[] = []
  const hosting = new Set(["/docs/workers", ...guides.values()])
  for (const route of [
    ...hosting,
    "/docs/plugins",
    "/docs/ob-plugin",
    "/docs/agent",
  ]) {
    expect(navigation).toContain(route)
    const file = join(import.meta.dir, "../pages", `${route}.mdx`)
    const ids = new Set<string>()
    let titles = 0
    function index() {
      return (tree: Root) => {
        visit(tree, (node) => {
          // Explicit MDX headings keep their literal IDs outside HAST properties.
          if (
            node.type === "mdxJsxFlowElement" ||
            node.type === "mdxJsxTextElement"
          ) {
            for (const attr of node.attributes) {
              if (
                attr.type === "mdxJsxAttribute" &&
                attr.name === "id" &&
                typeof attr.value === "string"
              )
                ids.add(attr.value)
            }
          }
          if (node.type !== "element") return
          if (node.tagName === "h1") titles++
          if (typeof node.properties.id === "string")
            ids.add(node.properties.id)
          const href = node.properties.href
          if (hosting.has(route) && typeof href === "string") {
            expect(href).toMatch(/^(?:#|\/docs\/|https:\/\/)/)
            links.push(new URL(href, `https://docs.open-bot.app${route}`))
          }
        })
      }
    }
    await compile(
      { path: file, value: readFileSync(file, "utf8") },
      {
        remarkPlugins: [remarkGfm, repositoryGuides],
        rehypePlugins: [rehypeSlug, index],
      },
    )
    expect(titles).toBe(1)
    anchors.set(route, ids)
  }
  for (const link of links) {
    if (link.host !== "docs.open-bot.app") continue
    expect(navigation).toContain(link.pathname)
    if (link.hash)
      expect(anchors.get(link.pathname), link.href).toContain(
        link.hash.slice(1),
      )
  }
  expect(
    links.some((l) =>
      l.pathname.endsWith("/examples/sites/field-notes/open-bot.app.json"),
    ),
  ).toBeTrue()
  expect(
    links.some((l) =>
      l.pathname.endsWith("/apps/control/src/workers/runner.ts"),
    ),
  ).toBeTrue()
  expect(
    anchors
      .get("/docs/open-bot-workers-plan")
      ?.has("13--hosting-operations-and-release-checks"),
  ).toBeTrue()
})
