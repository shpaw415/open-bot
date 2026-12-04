import { mkdir, copyFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const outdir = resolve(root, process.argv[2] ?? "public", "message-db/v1")
await mkdir(outdir, { recursive: true })
const result = await Bun.build({
  entrypoints: [resolve(root, "src/message-db.worker.ts")],
  outdir,
  naming: "worker.js",
  target: "browser",
  minify: true,
})
if (!result.success) throw new AggregateError(result.logs, "message worker build failed")
const pkg = dirname(Bun.resolveSync("wa-sqlite/package.json", root))
await copyFile(resolve(pkg, "dist/wa-sqlite-async.wasm"), resolve(outdir, "wa-sqlite-async.wasm"))
