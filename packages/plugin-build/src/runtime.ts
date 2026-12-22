import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export const digest = (input: string) =>
  createHash("sha256").update(input).digest("hex")

// The public react-v1 SDK is independent of the compiler catalog. Keep both
// builders until no installed revision refers to the original digest.
export const runtimeDigest =
  "54b5478e9317a8c8211bd6995f921aada7d7d6fdcbfb2d80f9625228d6b03b35"
export const originalRuntimeDigest =
  "dbca9583164795203618f88097f262aae3bed6c47c6190da4c9afa99fa7fb243"

export function reactBuilder(pin = runtimeDigest) {
  if (pin === runtimeDigest)
    return { binary: undefined, catalog: "react-v2.json" }
  if (pin === originalRuntimeDigest)
    return { binary: "/opt/open-bot/react-v1/bun", catalog: "react-v1.json" }
  throw Error("Unknown React builder")
}

// Only the retained executable can select the original catalog. Its version
// is part of the verified digest, just like the compiler and SDK sources.
export const builderDigest =
  process.execPath === reactBuilder(originalRuntimeDigest).binary
    ? originalRuntimeDigest
    : runtimeDigest

// Trusted sources only. The desktop builder ships this exact map, including
// licenses. It never resolves a package from the author's checkout.
export function sources() {
  const files: Record<string, string> = {
    compiler: digest(readFileSync(join(import.meta.dir, "index.ts"), "utf8")),
    bun: builderDigest === originalRuntimeDigest ? Bun.version : "1.5.0",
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
    : JSON.parse(
        readFileSync(
          join(import.meta.dir, reactBuilder(builderDigest).catalog),
          "utf8",
        ),
      )
  if (
    Bun.version !== files.bun ||
    digest(JSON.stringify(files)) !== builderDigest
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
