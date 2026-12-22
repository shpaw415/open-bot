import { readFileSync, statSync } from "node:fs"
import { join, posix, resolve } from "node:path"
import type { Root } from "mdast"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import { SKIP, visit } from "unist-util-visit"

export const guides = new Map([
  ["docs/standalone-sites.md", "/docs/standalone-sites"],
  ["examples/workers/README.md", "/docs/worker-examples"],
  ["images/worker/README.md", "/docs/worker-runtime"],
  ["docs/open-bot-workers-plan.md", "/docs/open-bot-workers-plan"],
])
const repo = resolve(import.meta.dir, "../../../..")
const markdown = unified().use(remarkParse).use(remarkGfm)

function destination(source: string, url: string) {
  if (/^(?:[a-z]+:|#|\/)/i.test(url)) return url
  const [path = "", fragment] = url.split("#")
  const target = posix.join(posix.dirname(source), path)
  const hash = fragment ? `#${fragment}` : ""
  const page = guides.get(target)
  if (page) return page + hash
  const kind = statSync(join(repo, target)).isDirectory() ? "tree" : "blob"
  const ref = process.env.CF_PAGES_COMMIT_SHA || "main"
  return `https://github.com/shpaw415/open-bot/${kind}/${ref}/${target}${hash}`
}

// Expand the marker before MDX compilation. Parse repository content as
// ordinary Markdown so examples and braces cannot become JSX expressions.
export function repositoryGuides() {
  return (tree: Root, file: { path: string }) => {
    visit(tree, (node, index, parent) => {
      if (
        !("name" in node) ||
        node.name !== "RepositoryGuide" ||
        !parent ||
        index === undefined
      )
        return
      const source = [...guides].find(([, route]) =>
        file.path.replaceAll("\\", "/").endsWith(`${route}.mdx`),
      )?.[0]
      if (!source) throw Error(`Unknown repository guide in ${file.path}`)
      const body = markdown.parse(readFileSync(join(repo, source), "utf8"))
      visit(body, "link", (link) => {
        link.url = destination(source, link.url)
      })
      parent.children.splice(index, 1, ...body.children)
      return [SKIP, index + body.children.length]
    })
  }
}
