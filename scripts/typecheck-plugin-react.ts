// Use the generated editor configuration with repository equivalents of the
// desktop's pinned SDK paths. Include pilots and starters in the same check.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scaffold, templates } from "../packages/plugin-build/src/new"

const root = join(import.meta.dir, "..")
const dir = mkdtempSync(join(tmpdir(), "ob-react-types-"))
try {
  for (const template of templates) {
    const target = join(dir, template)
    mkdirSync(target)
    scaffold(target, template, "inventory", "test", "test/inventory", "schema")
  }
  // Compile the creator skill's example against the same generated model agents get.
  const guide = await Bun.file(
    join(root, "images/opencode/seed/skills/plugin-creator/react.md"),
  ).text()
  const example = guide.match(/```tsx\n([\s\S]*?)\n```/)?.[1]
  if (!example)
    throw Error("Missing React starter example in the creator skill")
  await Bun.write(join(dir, "react-dashboard/ui/Summary.tsx"), example)
  const config = await Bun.file(join(dir, "react-full/tsconfig.json")).json()
  const options = config.compilerOptions
  options.typeRoots = [join(root, "node_modules/@types")]
  const paths = options.paths
  paths["@open-bot/plugin-server"] = [
    join(root, "packages/plugin-server/dist/index.d.ts"),
  ]
  paths["@open-bot/plugin-kit/sdk"] = [
    join(root, "packages/plugin-kit/src/sdk.ts"),
  ]
  for (const key of [
    "react",
    "react/*",
    "react-dom/*",
    "@open-bot/plugin-react",
    "@open-bot/plugin-ui",
  ]) {
    paths[key] = [
      paths[key][0]
        .replace("/opt/open-bot/ts/", join(root, "packages/plugin-react/"))
        .replace("/opt/open-bot/", join(root, "packages/")),
    ]
  }
  config.include = [
    "react-*/**/*",
    join(root, "examples/*-react/**/*"),
    join(root, "examples/agent-dialogs/*.tsx"),
  ]
  const path = join(dir, "tsconfig.json")
  await Bun.write(path, JSON.stringify(config))
  const result = Bun.spawnSync(
    [join(root, "node_modules/.bin/tsc"), "-p", path],
    { stdout: "inherit", stderr: "inherit" },
  )
  if (!result.success) process.exitCode = 1
} finally {
  rmSync(dir, { recursive: true, force: true })
}
