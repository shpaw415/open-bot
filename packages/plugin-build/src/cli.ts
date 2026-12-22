import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { parsePluginManifest } from "../../plugin-kit/src"
import { buildReact } from "./index"
import { digest, builderDigest as runtimeDigest } from "./runtime"

const root = realpathSync(resolve(process.argv[2]!))
function read(source: string) {
  const path = join(root, source)
  const st = lstatSync(path)
  if (
    !path.startsWith(root + "/") ||
    realpathSync(path) !== path ||
    !st.isFile() ||
    st.size > 32 * 1024 * 1024
  )
    throw Error("Unsafe or oversized React source: " + source)
  return readFileSync(path, "utf8")
}
const result = parsePluginManifest(read("open-bot.plugin.json"))
if (!result.ok) throw Error(JSON.stringify(result.issues).slice(0, 500))
const { dashboard, files } = result.manifest
if (dashboard?.pages?.uiRuntime !== "react-v1" || !dashboard.pages.ui)
  throw Error("Expected react-v1")
if (process.argv[3] && process.argv[3] !== runtimeDigest)
  throw Error("React runtime mismatch. Update the desktop.")
const inputs = (files ?? [])
  .filter((f) => f.exec === false && /\.(tsx?|css|html)$/.test(f.source))
  .map((f) => ({ ...f, content: read(f.source) }))
const html = buildReact(inputs, dashboard.pages.ui, dashboard.database)
if (process.argv[3])
  process.stdout.write(
    JSON.stringify({ html, runtimeDigest, sha256: digest(html) }),
  )
else process.stdout.write(html)
