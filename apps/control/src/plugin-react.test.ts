import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parsePluginManifest } from "@open-bot/plugin-kit"
import {
  originalRuntimeDigest,
  reactBuilder,
  runtimeDigest,
} from "../../../packages/plugin-build/src/runtime"
import { scaffold } from "../../../packages/plugin-build/src/new"
import { extractPluginFiles, extractPluginFilesAsync } from "./plugin-artifact"
import { pageUiEnv } from "./plugin-pages"
import {
  reactFiles,
  reactName,
  reactReceipt,
  reactServerName,
  verifyReactLaunch,
  verifyReceipt,
} from "./plugin-react"

test("archive, streaming installer and local builder agree, failed refresh preserves the old pair", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-react-install-"))
  try {
    const src = join(dir, "source")
    mkdirSync(src)
    scaffold(src, "react-full", "stock", "test", "test/stock", "schema")
    const result = parsePluginManifest(
      await Bun.file(join(src, "open-bot.plugin.json")).text(),
    )
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    const manifest = result.manifest
    const archive = join(dir, "artifact.tgz")
    expect(
      Bun.spawnSync(["tar", "czf", archive, "-C", dir, "source"]).success,
    ).toBe(true)
    const args = [
      archive,
      manifest.files!,
      "ui/index.html",
      "server.ts",
      { expectedManifest: manifest, requireManifestMatch: true },
    ] as const
    const files = extractPluginFiles(...args)
    const streamed = await extractPluginFilesAsync(...args)
    const expected = reactReceipt(manifest, files)
    verifyReceipt(expected, reactReceipt(manifest, streamed.files))
    expect(expected.runtimeDigest).toBe(runtimeDigest)
    expect(reactBuilder().catalog).toBe("react-v2.json")
    expect(reactBuilder(originalRuntimeDigest).catalog).toBe("react-v1.json")
    expect(() => reactBuilder("unknown")).toThrow()
    const cli = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "../../../packages/plugin-build/src/cli.ts"),
      src,
    ])
    expect(cli.stdout.toString()).toEqual(
      files.find((f) => f.name === "ui.html")!.content,
    )
    expect(
      pageUiEnv("stock", manifest, "/snapshot/server.ts", expected)[1],
    ).toEndWith(reactName(expected))
    expect(() => pageUiEnv("stock", manifest, "/snapshot/server.ts")).toThrow()
    const changed = files.map((f) => ({ ...f, content: f.content + "\n" }))
    const next = reactReceipt(manifest, changed)
    const disk = new Map<string, string>()
    for (const file of [
      ...reactFiles(files, expected, "server.ts"),
      ...reactFiles(changed, next, "server.ts"),
    ])
      disk.set(file.name, file.content)
    expect(disk.get(reactName(expected))).toEqual(cli.stdout.toString())
    expect(disk.get(reactServerName(expected))).toEqual(
      files.find((f) => f.name === "server.ts")!.content,
    )
    for (const receipt of [
      undefined,
      next,
      { ...expected, runtimeDigest: "different" },
      { ...expected, revision: "other" },
    ])
      expect(() => verifyReceipt(receipt, expected)).toThrow()
    await expect(
      verifyReactLaunch(
        {
          localPath: "/stock",
          applied: { reactUi: expected, review: { revision: "wrong" } },
        } as never,
        "/snapshot/server.ts",
      ),
    ).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import { recoverReactFiles } from "./plugin-react-recovery"

test("wake verifies the raw approved server for adopted installs and the bundled server for pack recipients", async () => {
  const manifest = {
    dashboard: { pages: { entry: "server.ts", uiRuntime: "react-v1" } },
  } as import("@open-bot/plugin-kit").PluginManifest
  const frozen = [
    { name: "server.ts", content: "bundle", exec: false },
    { name: "ui.html", content: "document", exec: false },
  ]
  const local = [{ ...frozen[0]!, content: "unbundled" }, frozen[1]!]
  const pack = {
    source: "local",
    localPath: null,
    applied: { reactUi: reactReceipt(manifest, frozen) },
  } as const
  const original = reactReceipt(
    manifest,
    frozen,
    undefined,
    originalRuntimeDigest,
  )
  expect(() => verifyReceipt(original, pack.applied.reactUi)).toThrow()
  const unknown = { ...original, runtimeDigest: "unknown" }
  expect(() => verifyReceipt(unknown, unknown)).toThrow()
  const previous = { ...pack, applied: { reactUi: original } }
  const restored = await recoverReactFiles(previous as never, manifest, frozen)
  expect(restored.at(-1)?.content).toBe("bundle")
  await expect(
    recoverReactFiles(previous as never, manifest, local),
  ).rejects.toThrow()
  const adopted = {
    source: "local",
    localPath: "/checkout",
    applied: {
      review: { snapshot: "/reviewed", revision: "approved" },
      reactUi: reactReceipt(manifest, local, "approved"),
    },
  } as const
  let reads = 0
  const read = async () => {
    reads++
    return local
  }
  const recovered = await recoverReactFiles(
    pack as never,
    manifest,
    frozen,
    read,
  )
  expect(reads).toBe(0)
  expect(recovered.at(-1)?.content).toBe("bundle")
  const personal = await recoverReactFiles(
    adopted as never,
    manifest,
    frozen,
    read,
  )
  expect(reads).toBe(1)
  expect(personal.at(-1)?.content).toBe("unbundled")
  await expect(
    recoverReactFiles(adopted as never, manifest, frozen, async () => frozen),
  ).rejects.toThrow()
  await expect(
    recoverReactFiles(pack as never, manifest, undefined, read),
  ).rejects.toThrow()
})
