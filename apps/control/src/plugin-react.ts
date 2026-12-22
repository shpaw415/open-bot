import type { InstalledPlugin, PluginAppliedLog } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import {
  digest,
  runtimeDigest,
} from "../../../packages/plugin-build/src/runtime"
import { isRunning, opencodeExec, type PluginToolFile } from "./docker"
import { names } from "./env"
import { HttpError } from "./http-error"
import { PLUGIN_UI_FILE_NAME } from "./plugin-artifact"

type Receipt = NonNullable<PluginAppliedLog["reactUi"]>
const invalid = () =>
  new HttpError(
    409,
    "React UI or runtime changed. Refresh the approved plugin and desktop image.",
    "plugin_react_revision",
  )

// Build under the same isolated Desktop boundary as the reviewed source.
export async function desktopReact(userId: string, root: string) {
  const response = await opencodeExec(
    userId,
    [
      "bun",
      "--no-env-file",
      "--install=disable",
      "--config=/opt/open-bot/empty-bunfig.toml",
      "/opt/open-bot/react-build.js",
      root,
      runtimeDigest,
    ],
    125000,
  )
  if (response.code)
    throw new HttpError(
      400,
      "React UI build failed: " + response.stderr.slice(-500),
      "ui_build_failed",
    )
  const result = JSON.parse(response.stdout)
  if (
    typeof result.html !== "string" ||
    !result.html ||
    Buffer.byteLength(result.html) > 33554432 ||
    result.runtimeDigest !== runtimeDigest ||
    result.sha256 !== digest(result.html)
  )
    throw invalid()
  return {
    name: PLUGIN_UI_FILE_NAME,
    content: result.html as string,
    exec: false,
  }
}

export function reactReceipt(
  manifest: PluginManifest,
  files: PluginToolFile[],
  revision?: string,
): Receipt {
  const ui = files.filter((f) => f.name === PLUGIN_UI_FILE_NAME)
  const server = files.find((f) => f.name === manifest.dashboard?.pages?.entry)
  if (!server || ui.length !== 1 || ui[0]!.exec || !ui[0]!.content)
    throw invalid()
  return {
    runtime: "react-v1",
    runtimeDigest,
    html: digest(ui[0]!.content),
    server: digest(server.content),
    revision:
      revision ??
      digest(JSON.stringify(files.map((f) => [f.name, digest(f.content)]))),
  }
}
export function verifyReceipt(expected: Receipt | undefined, actual: Receipt) {
  if (
    !expected ||
    expected.runtime !== "react-v1" ||
    expected.runtimeDigest !== runtimeDigest ||
    actual.runtimeDigest !== runtimeDigest ||
    actual.html !== expected.html ||
    actual.server !== expected.server ||
    actual.revision !== expected.revision
  )
    throw invalid()
}

// Tie approved checkout HTML to its revision so a failed refresh cannot
// overwrite the current server's document before the install row commits.
export function reactName(receipt: Receipt) {
  return "react-" + receipt.html.slice(0, 48) + ".html"
}
export function reactServerName(receipt: Receipt) {
  return "react-" + receipt.server.slice(0, 48) + ".js"
}
export async function checkDesktopRuntime(userId: string) {
  if (!(await isRunning(names(userId).opencode))) return
  const result = await opencodeExec(userId, [
    "sha256sum",
    "/opt/open-bot/react-v1.json",
  ])
  if (result.code || result.stdout.split(" ")[0] !== runtimeDigest)
    throw invalid()
}
export function reactFiles(
  files: PluginToolFile[],
  receipt: Receipt,
  entry: string,
) {
  const server = files.find((f) => f.name === entry)
  if (!server) throw invalid()
  return [
    ...files.map((file) =>
      file.name === PLUGIN_UI_FILE_NAME
        ? { ...file, name: reactName(receipt) }
        : file,
    ),
    { ...server, name: reactServerName(receipt) },
  ]
}

export async function verifyReactLaunch(
  row: InstalledPlugin,
  checkout: string | null,
) {
  const receipt = row.applied.reactUi
  const review = row.applied.review
  if (
    !receipt ||
    receipt.runtimeDigest !== runtimeDigest ||
    receipt.runtime !== "react-v1" ||
    (row.localPath &&
      (!review || review.revision !== receipt.revision || !checkout))
  )
    throw invalid()
  const base = "/usr/local/bin/ob-plugin-" + row.pluginId + "-"
  const result = await opencodeExec(row.userId, [
    "sha256sum",
    "--",
    "/opt/open-bot/react-v1.json",
    base + reactName(receipt),
    checkout ?? base + reactServerName(receipt),
  ])
  const hashes = result.stdout
    .trim()
    .split("\n")
    .map((line) => line.split(" ")[0])
  if (
    result.code ||
    hashes[0] !== runtimeDigest ||
    hashes[1] !== receipt.html ||
    hashes[2] !== receipt.server
  )
    throw invalid()
}
