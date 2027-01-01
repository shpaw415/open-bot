import { expect, test } from "bun:test"
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePluginManifest } from "../../plugin-kit/src"
import { buildReact, mount, prepareReact } from "./index"
import { scaffold, templates } from "./new"
import {
  digest,
  runtimeDigest,
  previousRuntimeDigest,
  originalRuntimeDigest,
  sources,
} from "./runtime"

const inputs = (content: string) => [
  { source: "ui/index.html", content: mount, exec: false },
  { source: "ui/main.tsx", content, exec: false },
]
test("runtime catalog covers the compiler and the production libraries", () => {
  for (const pin of [
    originalRuntimeDigest,
    previousRuntimeDigest,
    runtimeDigest,
  ])
    expect(digest(JSON.stringify(sources(pin)))).toBe(pin)
})
test("only the declared browser graph enters the isolated build", () => {
  for (const source of [
    'import "./missing"',
    'import "../../outside"',
    'import "https://example.invalid/x.js"',
    'import "react-dom/server"',
    'import "@open-bot/plugin-server"',
    'import "/etc/example.ts"',
    'import "./server"',
    'import("https://example.invalid/dynamic.js")',
  ]) {
    expect(() =>
      buildReact(
        [
          ...inputs(source),
          { source: "ui/server.ts", content: "", exec: true },
        ],
        "ui/index.html",
      ),
    ).toThrow()
  }
  for (const source of [
    "ui/node_modules/react/index.ts",
    "../escape.ts",
    "ui/main.tsx",
  ]) {
    expect(() =>
      prepareReact(
        [...inputs(""), { source, content: "", exec: false }],
        "ui/index.html",
      ),
    ).toThrow()
  }
  expect(() => prepareReact(inputs(""), "wrong.html")).toThrow()
})
const file = (source: string, content: string) => ({
  source,
  content,
  exec: false,
})
const sqlite =
  'import { Database } from "bun:sqlite"; export const db = new Database()'

test("scan and stage only the UI graph, including re-exports, cycles and CSS", () => {
  const graph = [
    ...inputs(
      'import type { Row } from "../server/db"; import "./style.css"; import { value } from "../shared"; console.log(value)',
    ),
    file("shared/index.ts", 'export { value } from "./value.js"'),
    file(
      "shared/value.ts",
      'import "./index"; export const value = "UI_VALUE"',
    ),
    file("ui/style.css", ".selected { color: red }"),
    file("server/db.ts", sqlite),
    file("ui/unrelated.tsx", "this isn't TypeScript"),
    file("ui/unused.css", '@import "remote.css";'),
  ]
  const job = prepareReact(graph, "ui/index.html")
  try {
    expect(existsSync(join(job.cwd, "src/server/db.ts"))).toBe(false)
    expect(existsSync(join(job.cwd, "src/ui/unused.css"))).toBe(false)
  } finally {
    job.cleanup()
  }
  const html = buildReact(graph, "ui/index.html")
  expect(html).toContain("UI_VALUE")
  expect(html).toContain(".selected")
  expect(html).not.toContain("bun:sqlite")
  for (const [path, message] of [
    ["../server/db", "unsupported React import bun:sqlite"],
    ["../ui/unused.css", "use local CSS"],
    ["./missing", "missing"],
  ] as const) {
    const nested = graph.map((f) =>
      f.source === "shared/value.ts" ? file(f.source, `import "${path}"`) : f,
    )
    expect(() => prepareReact(nested, "ui/index.html")).toThrow(message)
  }
})

test("only Bun's winning file is checked for ambiguous imports", () => {
  for (const [spec, winner, other] of [
    ["./mod", "mod.tsx", "mod.ts"],
    ["./mod.js", "mod.ts", "mod.tsx"],
    ["./mod.jsx", "mod.ts", "mod.tsx"],
    ["./mod", "mod.ts", "mod/index.ts"],
    ["./mod/", "mod/index.tsx", "mod.ts"],
  ] as const) {
    const graph = (selected: string, shadow: string) => [
      ...inputs(`import "${spec}"`),
      file("ui/" + winner, selected),
      file("ui/" + other, shadow),
    ]
    expect(
      buildReact(graph('console.log("WINNER")', sqlite), "ui/index.html"),
    ).toContain("WINNER")
    expect(() => prepareReact(graph(sqlite, ""), "ui/index.html")).toThrow(
      "unsupported React import bun:sqlite",
    )
  }
})

test("source and desktop CLIs select the pinned compiler catalog", () => {
  const root = mkdtempSync(join(tmpdir(), "ob-react-catalog-"))
  try {
    const src = join(root, "plugin")
    scaffold(
      src,
      "react-dashboard",
      "inventory",
      "test",
      "test/inventory",
      "schema",
    )
    const cli = join(import.meta.dir, "cli.ts")
    const bundle = join(root, "react-build.js")
    const run = (...args: string[]) =>
      Bun.spawnSync([process.execPath, ...args])
    expect(run("build", cli, "--target=bun", "--outfile", bundle).success).toBe(
      true,
    )
    const catalog = join(import.meta.dir, "runtime.ts")
    expect(run(catalog, join(root, "react-v3.json")).success).toBe(true)
    expect(
      run(catalog, join(root, "react-v2.json"), "--previous").success,
    ).toBe(true)
    const html = run(cli, src).stdout.toString()
    expect(html).toContain("<script")
    for (const entry of [cli, bundle]) {
      for (const pin of [previousRuntimeDigest, runtimeDigest]) {
        const result = run(entry, src, pin)
        expect(JSON.parse(result.stdout.toString())).toEqual({
          html,
          runtimeDigest: pin,
          sha256: digest(html),
        })
      }
      for (const wrong of ["unknown", originalRuntimeDigest])
        expect(run(entry, src, wrong).success).toBe(false)
    }
    writeFileSync(join(root, "react-v2.json"), JSON.stringify(sources()))
    expect(run(bundle, src, previousRuntimeDigest).success).toBe(false)
    expect(run(bundle, src, runtimeDigest).success).toBe(true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

for (const template of templates)
  test(
    template + " compiles offline, validates tours and refuses symlinks",
    () => {
      const root = mkdtempSync(join(tmpdir(), "ob-react-test-"))
      try {
        scaffold(
          root,
          template,
          "inventory",
          "test",
          "test/inventory",
          "schema",
        )
        const read = (file: string) => readFileSync(join(root, file), "utf8")
        const manifest = read("open-bot.plugin.json")
        const parsed = parsePluginManifest(manifest)
        if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
        const { dashboard, files } = parsed.manifest
        expect(dashboard?.pages?.uiRuntime).toBe("react-v1")
        // Exercise the separate minimum versions for new CLI workflows and
        // existing React releases, independent of the scaffold's API version.
        const atVersion = (minApiVersion: string, configuration?: unknown) =>
          JSON.stringify({ ...JSON.parse(manifest), compatibility: { minApiVersion }, configuration })
        expect(parsePluginManifest(atVersion("1.5.0")).ok).toBe(true)
        for (const invalid of [
          atVersion("1.4.0"),
          atVersion("1.12.0", parsed.manifest.configuration),
          manifest.replace("react-v1", "react-v99"),
          manifest.replace("main.tsx", "ui.html"),
        ])
          expect(parsePluginManifest(invalid).ok).toBe(false)
        const ui = buildReact(
          files!.map((file) => ({ ...file, content: read(file.source) })),
          "ui/index.html",
          dashboard?.database,
        )
        expect(ui.match(/<script\b/gi)).toHaveLength(1)
        const run = (cli: string, ...args: string[]) =>
          Bun.spawnSync([process.execPath, join(import.meta.dir, cli), ...args])
        const cli = "./cli.ts"
        const result = run(cli, root)
        expect(result.stdout.toString()).toEqual(ui)
        const simulation = run("../../../scripts/plugin-dev.ts", "test", root)
        expect(simulation.exitCode).toBe(0)
        expect(JSON.parse(simulation.stdout.toString()).tours[0].steps).toBe(2)
        expect(run(cli, root, "wrong-digest").success).toBe(false)
        const path = join(root, "ui/main.tsx")
        rmSync(path)
        writeFileSync(join(root, "other.tsx"), "")
        symlinkSync(join(root, "other.tsx"), path)
        expect(run(cli, root).success).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
