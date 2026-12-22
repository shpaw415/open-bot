import { expect, test } from "bun:test"
import {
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
import { digest, runtimeDigest, sources } from "./runtime"

const inputs = (content: string) => [
  { source: "ui/index.html", content: mount, exec: false },
  { source: "ui/main.tsx", content, exec: false },
]
test("runtime catalog covers the compiler and the production libraries", () => {
  expect(digest(JSON.stringify(sources()))).toBe(runtimeDigest)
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
        for (const invalid of [
          manifest.replace("1.5.0", "1.4.0"),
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
