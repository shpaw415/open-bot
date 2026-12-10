import { copyFile, mkdir } from "node:fs/promises"
import { dirname, resolve } from "node:path"

// The two SQLite workers of the dashboard, built beside the pinned
// wa-sqlite WASM they load (locateFile → /message-db/v1/<name>):
//   worker.js        the conversation cache (message-db.worker.ts)
//   plugin-worker.js one plugin database mirror (plugin-db.worker.ts)
// Same engine, same VFS, separate files: a plugin's SQL never runs in the
// worker the conversation cache depends on.
const root = resolve(import.meta.dir, "..")
const outdir = resolve(root, process.argv[2] ?? "public", "message-db/v1")
await mkdir(outdir, { recursive: true })
for (const [source, name] of [
  ["src/message-db.worker.ts", "worker.js"],
  ["src/plugin-db.worker.ts", "plugin-worker.js"],
] as const) {
  const result = await Bun.build({
    entrypoints: [resolve(root, source)],
    outdir,
    naming: name,
    target: "browser",
    minify: true,
  })
  if (!result.success) {
    throw new AggregateError(result.logs, `${source} build failed`)
  }
}
const pkg = dirname(Bun.resolveSync("wa-sqlite/package.json", root))
await copyFile(
  resolve(pkg, "dist/wa-sqlite-async.wasm"),
  resolve(outdir, "wa-sqlite-async.wasm"),
)
