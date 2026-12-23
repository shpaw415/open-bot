import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"
import { runtime } from "./runtime"

const imports: Record<string, string> = {
  react: "react.js",
  "react/jsx-runtime": "react-jsx-runtime.js",
  "react-dom": "react-dom.js",
  "react-dom/client": "react-dom-client.js",
  scheduler: "scheduler.js",
  "@open-bot/plugin-react": "plugin-react/src/index.tsx",
  "@open-bot/plugin-ui": "plugin-ui/src/index.tsx",
}
export const mount =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="./main.tsx"></script></body></html>'
export type Source = { source: string; content: string; exec?: boolean }
const max = 32 * 1024 * 1024

// Restrict the opt-in compiler to one HTML mount and static module graph.
// No executable server payloads, custom resolvers or unreviewed neighbors.
type Schema = {
  tables: readonly {
    name: string
    columns: readonly { name: string; primaryKey?: boolean }[]
  }[]
}
export function prepareReact(
  files: readonly Source[],
  ui: string,
  database?: Schema,
) {
  const staged = new Map<string, string>()
  const prefix = dirname(ui) + "/"
  for (const { source, content, exec } of files) {
    if (exec !== false || !/\.(?:tsx?|css|html)$/.test(source)) continue
    if (
      !/^[\w./-]+$/.test(source) ||
      source.startsWith("/") ||
      source
        .split("/")
        .some(
          (part) =>
            !part ||
            part === "." ||
            part === ".." ||
            part.toLowerCase() === "node_modules",
        ) ||
      staged.has(source)
    )
      throw Error("Unsafe React source: " + source)
    staged.set(source, content)
  }
  if (staged.get(ui)?.trim() !== mount)
    throw Error(ui + ": restore the generated React HTML mount")
  const entry = posix.normalize(prefix + "main.tsx")
  if (!staged.has(entry)) throw Error("Declare " + entry + " with exec: false")
  for (const [file, source] of staged) {
    if (file.endsWith(".html")) continue
    if (file.endsWith(".css")) {
      if (/@import|url\s*\(|<\/style|\\/i.test(source))
        throw Error(file + ": use local CSS without external assets")
      continue
    }
    const scan = new Bun.Transpiler({
      loader: file.endsWith("tsx") ? "tsx" : "ts",
    })
    for (const item of scan.scanImports(source)) {
      const spec =
        item.path === "react/jsx-dev-runtime" ? "react/jsx-runtime" : item.path
      const local =
        /^\.{1,2}\/[\w./-]+$/.test(spec) &&
        !posix.join(dirname(file), spec).startsWith("../")
      if (
        item.kind === "require-call" &&
        (spec === "react" || spec === "react/jsx-runtime")
      )
        continue
      if (
        item.kind !== "import-statement" ||
        !(local || (Object.hasOwn(imports, spec) && spec !== "scheduler"))
      )
        throw Error(file + ": unsupported React import " + spec)
    }
  }
  const trusted = runtime()
  const cwd = mkdtempSync(join(tmpdir(), "ob-react-"))
  const cleanup = () => rmSync(cwd, { recursive: true, force: true })
  try {
    const allowed = new Set<string>()
    function put(path: string, content: string) {
      allowed.add(path)
      mkdirSync(dirname(join(cwd, path)), { recursive: true })
      writeFileSync(join(cwd, path), content)
    }
    for (const [path, content] of staged) put("src/" + path, content)
    for (const [path, content] of Object.entries(trusted))
      if (path !== "bun" && path !== "compiler") put("sdk/" + path, content)
    const schema = Object.fromEntries(
      (database?.tables ?? []).map((t) => [
        t.name,
        {
          columns: t.columns.map((c) => c.name),
          keys: t.columns.filter((c) => c.primaryKey).map((c) => c.name),
        },
      ]),
    )
    put(
      "sdk/plugin-react/src/schema.ts",
      "export const schema = " + JSON.stringify(schema),
    )
    const paths = Object.fromEntries(
      Object.entries(imports).map(([id, path]) => [id, ["./sdk/" + path]]),
    )
    writeFileSync(
      join(cwd, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { paths, jsx: "react-jsx" } }),
    )
    writeFileSync(join(cwd, "bunfig.toml"), "")
    const cmd = [
      process.execPath,
      "build",
      "--target=browser",
      "--production",
      "--minify",
      "--no-install",
      "--no-macros",
      "--no-env-file",
      "--config=./bunfig.toml",
      "--tsconfig-override=./tsconfig.json",
      "--metafile=meta.json",
      "--outdir=out",
      "./src/" + entry,
    ]
    function finish() {
      const meta = JSON.parse(readFileSync(join(cwd, "meta.json"), "utf8"))
      for (const path of Object.keys(meta.inputs)) {
        if (!allowed.has(path)) throw Error("Undeclared React input: " + path)
      }
      for (const [path, output] of Object.entries(meta.outputs) as [
        string,
        { imports: unknown[] },
      ][]) {
        if (!/^\.\/main\.(js|css)$/.test(path) || output.imports.length)
          throw Error("Unexpected React output: " + path)
      }
      // React DOM contains a literal script tag. Keep the frame proxy from adding attributes inside JS strings.
      const js = readFileSync(join(cwd, "out/main.js"), "utf8")
        .replace(/<script(?=[\s>])/gi, (match) => "\\x3c" + match.slice(1))
        .replace(/<\/script/gi, (match) => "<\\/" + match.slice(2))
      const css =
        trusted["plugin-ui/src/style.css"] +
        (meta.outputs["./main.css"]
          ? readFileSync(join(cwd, "out/main.css"), "utf8")
          : "")
      if (!js || /<\/script/i.test(js) || /<\/style/i.test(css))
        throw Error("Unsafe inline script or style")
      const licenses = Object.entries(trusted)
        .filter(([key]) => key.endsWith("/LICENSE"))
        .map(([, text]) => text)
        .join("\n")
      const html = mount
        .replace("</head>", () => `<style>${css}</style></head>`)
        .replace(' src="./main.tsx">', () => `>/*!\n${licenses}*/\n${js}`)
      if (Buffer.byteLength(html) > max) throw Error("React UI exceeds 32 MiB")
      return html
    }
    return { cmd, cwd, cleanup, finish }
  } catch (e) {
    cleanup()
    throw e
  }
}
export function buildReact(
  files: readonly Source[],
  ui: string,
  database?: Schema,
) {
  const job = prepareReact(files, ui, database)
  try {
    const result = Bun.spawnSync(job.cmd, {
      cwd: job.cwd,
      env: { HOME: job.cwd },
      timeout: 120000,
    })
    if (!result.success)
      throw Error(
        "React build failed: " + result.stderr.toString().slice(0, 500),
      )
    return job.finish()
  } finally {
    job.cleanup()
  }
}
