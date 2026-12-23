import { posix } from "node:path"
import * as compiler from "./compiler"
import type { Source } from "./compiler"
import { builderDigest, runtimeDigest, withBuilder } from "./runtime"

export { mount, type Source } from "./compiler"
type Schema = Parameters<typeof compiler.prepareReact>[2]

// Mirror the pinned Bun browser resolver within the declared source map only.
// File lookup prefers TSX, but JS extension substitution prefers TS.
function resolveLocal(files: Map<string, Source>, from: string, spec: string) {
  const base = posix.join(posix.dirname(from), spec)
  const candidates = [base, base + ".tsx", base + ".ts"]
  if (/\.jsx?$/.test(base)) {
    const stem = base.slice(0, base.lastIndexOf("."))
    candidates.push(stem + ".ts", stem + ".tsx")
  }
  candidates.push(posix.join(base, "index.tsx"), posix.join(base, "index.ts"))
  for (const path of candidates) {
    const file = files.get(path)
    if (file) return file
  }
  throw Error(from + ": undeclared React import " + spec)
}

function browserFiles(files: readonly Source[], ui: string) {
  const declared = new Map<string, Source>()
  for (const file of files) {
    const path = file.source
    if (file.exec !== false || !/\.(?:tsx?|css|html)$/.test(path)) continue
    if (
      !/^[\w./-]+$/.test(path) ||
      path
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.toLowerCase() === "node_modules",
        ) ||
      declared.has(path)
    )
      throw Error("Unsafe React source: " + path)
    declared.set(path, file)
  }
  const html = declared.get(ui)
  if (html?.content.trim() !== compiler.mount)
    throw Error(ui + ": restore the generated React HTML mount")
  const entry = posix.join(posix.dirname(ui), "main.tsx")
  const main = declared.get(entry)
  if (!main) throw Error("Declare " + entry + " with exec: false")

  // The Set iterator visits newly added dependencies once, including cycles.
  // The immutable compiler validates all reached imports and CSS before staging.
  const graph = new Set([html, main])
  for (const { source, content } of graph) {
    if (!/\.tsx?$/.test(source)) continue
    const scan = new Bun.Transpiler({
      loader: source.endsWith(".tsx") ? "tsx" : "ts",
    })
    for (const item of scan.scanImports(content)) {
      if (item.kind === "import-statement" && /^\.{1,2}\//.test(item.path))
        graph.add(resolveLocal(declared, source, item.path))
    }
  }
  return [...graph]
}

export function prepareReact(
  files: readonly Source[],
  ui: string,
  database?: Schema,
  pin = builderDigest,
) {
  return withBuilder(pin, () =>
    compiler.prepareReact(
      pin === runtimeDigest ? browserFiles(files, ui) : files,
      ui,
      database,
    ),
  )
}

export function buildReact(
  files: readonly Source[],
  ui: string,
  database?: Schema,
  pin = builderDigest,
) {
  return withBuilder(pin, () =>
    compiler.buildReact(
      pin === runtimeDigest ? browserFiles(files, ui) : files,
      ui,
      database,
    ),
  )
}
