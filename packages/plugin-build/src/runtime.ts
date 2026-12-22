import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const digest = (input: string) =>
  createHash("sha256").update(input).digest("hex")
export const runtimeDigest =
  "dbca9583164795203618f88097f262aae3bed6c47c6190da4c9afa99fa7fb243"

// Trusted sources only. The desktop builder ships this exact map, including
// licenses. It never resolves a package from the author's checkout.
export function sources() {
  const files: Record<string, string> = {
    compiler: digest(readFileSync(join(import.meta.dir, "index.ts"), "utf8")),
    bun: "1.4.5",
  }
  for (const [name, entries] of [
    ["react", ["react", "react-jsx-runtime"]],
    ["react-dom", ["react-dom", "react-dom-client"]],
    ["scheduler", ["scheduler"]],
  ] as const) {
    const root = dirname(
      Bun.resolveSync(name + "/package.json", import.meta.dir),
    )
    files[name + "/LICENSE"] = readFileSync(join(root, "LICENSE"), "utf8")
    for (const entry of entries) {
      files[entry + ".js"] = readFileSync(
        join(root, "cjs", entry + ".production.js"),
        "utf8",
      )
    }
  }
  for (const path of [
    "plugin-react/src/index.tsx",
    "plugin-react/src/database.ts",
    "plugin-react/src/draft.ts",
    "plugin-ui/src/index.tsx",
    "plugin-ui/src/style.css",
  ]) {
    files[path] = readFileSync(join(import.meta.dir, "../..", path), "utf8")
  }
  return files
}
export function runtime() {
  const files: Record<string, string> = import.meta.path.endsWith(".ts")
    ? sources()
    : JSON.parse(readFileSync(join(import.meta.dir, "react-v1.json"), "utf8"))
  if (
    Bun.version !== files.bun ||
    digest(JSON.stringify(files)) !== runtimeDigest
  )
    throw new Error(
      "React runtime digest mismatch. Rebuild the control and desktop images.",
    )
  return files
}
if (import.meta.main) {
  if (!process.argv[2]) console.log(digest(JSON.stringify(sources())))
  else writeFileSync(process.argv[2], JSON.stringify(runtime()))
}
