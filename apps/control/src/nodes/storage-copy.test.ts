import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { copyDesktopStorage } from "../../../../scripts/copy-desktop-storage"
import { desktopPlacement } from "../desktop-placement"

const storageTest = test.skipIf(process.env.TEST_NODE_STORAGE !== "1")
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function prepare(personal = true) {
  const dir = mkdtempSync(join(tmpdir(), "ob cold move "))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, "pilot.sqlite")
  const db = openDatabase(path)
  cleanups.push(() => db.close())
  const store = db.placement
  for (const id of ["a", "b"])
    store.register({
      id,
      region: "east",
      kinds: ["desktop"],
      cpuMillis: 4000,
      memoryMiB: 8192,
      diskMiB: 500,
      volumeSlots: 3,
    })
  store.quota("desktop", 1, 1)
  const roles = {
    home: "profile",
    usrLocal: "tools",
    personalMemory: personal ? "viking" : null,
  }
  const request = desktopPlacement(
    { userId: "alice", cpuCores: null, memoryMb: null },
    { ...roles, region: "east", pinnedNode: null, diskMiB: 500 },
    "first",
  )
  const { placement } = store.reserve(request, ["a"])
  const sourceRoot = join(dir, "original")
  const targetRoot = join(dir, "stage")
  for (const root of [sourceRoot, targetRoot]) mkdirSync(root, { mode: 0o700 })
  for (const id of request.volumes) {
    mkdirSync(join(sourceRoot, id))
  }

  function reserve(stopped: boolean) {
    store.desktopIntent(placement, "sleeping")
    store.observe("a", "first", "sleeping", "sleeping", 1)
    const { move } = store.reserveMove(
      {
        ...roles,
        source: "first",
        generation: "second",
        node: "a",
        destination: "b",
        owner: "alice",
        revision: 1,
      },
      ["b"],
    )
    if (stopped) store.stopped("a", "first")
    const approval = join(dir, "approval.json")
    const input = { move, sourceRoot, targetRoot }
    const save = (value: unknown) =>
      writeFileSync(approval, JSON.stringify(value), { mode: 0o600 })
    save(input)
    const args = [path, approval]
    const copy = () => copyDesktopStorage(["copy", ...args])
    const verify = () => copyDesktopStorage(["verify", ...args])
    const destination = join(targetRoot, move.generation)
    return { db, store, save, input, copy, verify, args, destination, ...input }
  }
  return {
    db,
    store,
    sourceRoot,
    targetRoot,
    volumes: request.volumes,
    reserve,
  }
}

function fixture(personal = true, stopped = true) {
  const { sourceRoot, volumes, reserve } = prepare(personal)
  for (const id of volumes)
    writeFileSync(join(sourceRoot, id, "record"), id, { mode: 0o700 })
  return reserve(stopped)
}

storageTest(
  "copies retained storage, preserves links and metadata and leaves placement reserved",
  () => {
    const { store, copy, verify, move, sourceRoot, destination } = fixture()
    const home = join(sourceRoot, "profile")
    const out = join(destination, "profile")
    mkdirSync(join(home, ".config"))
    writeFileSync(join(home, ".config/plugins"), "settings")
    writeFileSync(join(home, "報告"), "report")
    linkSync(join(home, "報告"), join(home, "alias"))
    symlinkSync("/unmounted/browser", join(home, "browser"))
    expect(copy()).toEqual({ ok: true, volumes: 3 })
    expect(verify()).toEqual({ ok: true, volumes: 3 })
    expect(readlinkSync(join(out, "browser"))).toBe("/unmounted/browser")
    expect(readFileSync(join(out, ".config/plugins"), "utf8")).toBe("settings")
    expect(lstatSync(join(out, "alias")).ino).toBe(
      lstatSync(join(out, "報告")).ino,
    )
    for (const id of ["profile", "tools", "viking"]) {
      const record = join(destination, id, "record")
      const before = lstatSync(join(sourceRoot, id, "record"), { bigint: true })
      const after = lstatSync(record, { bigint: true })
      expect(after.ino).not.toBe(before.ino)
      for (const field of ["uid", "gid", "mode", "mtimeNs"] as const)
        expect(after[field]).toBe(before[field])
      expect(readFileSync(record, "utf8")).toBe(id)
    }
    expect(store.pendingMoves()).toEqual([move])
    expect(store.activeByGeneration("second")).toBeUndefined()
    expect(copy).toThrow()
    writeFileSync(join(out, "record"), "changed")
    expect(readFileSync(join(home, "record"), "utf8")).toBe("profile")
  },
)

storageTest(
  "two-volume move detects same-size damage with matching times, never repairs it",
  () => {
    const { sourceRoot, copy, verify, destination } = fixture(false)
    utimesSync(join(sourceRoot, "tools", "record"), 1, 1)
    expect(copy()).toEqual({ ok: true, volumes: 2 })
    const file = join(destination, "tools", "record")
    writeFileSync(file, "xxxxx")
    utimesSync(file, 1, 1)
    expect(verify).toThrow()
    expect(readFileSync(file, "utf8")).toBe("xxxxx")
  },
)

storageTest(
  "verification refuses metadata drift, extras, missing data and source reuse",
  () => {
    const { copy, verify, destination, save, input, args } = fixture()
    copy()
    const file = join(destination, "tools", "record")
    chmodSync(file, 0o600)
    expect(verify).toThrow()
    chmodSync(file, 0o700)
    writeFileSync(join(destination, "tools", "extra"), "private")
    expect(verify).toThrow()
    expect(readFileSync(join(destination, "tools", "extra"), "utf8")).toBe(
      "private",
    )
    rmSync(join(destination, "tools", "extra"))
    rmSync(file)
    expect(verify).toThrow()
    save({ ...input, sourceRoot: destination })
    expect(verify).toThrow()
    chmodSync(args[1], 0o644)
    expect(verify).toThrow()
  },
)

storageTest(
  "requires terminal acknowledgement and exact live reservation including storage roles",
  () => {
    const { store, copy, move, save, input, targetRoot } = fixture(true, false)
    expect(copy).toThrow()
    store.stopped("a", "first")
    for (const changed of [
      { owner: "other" },
      { revision: 2 },
      { destination: "c" },
      { home: "tools", usrLocal: "profile" },
      { personalMemory: null },
      { extra: true },
    ]) {
      save({ ...input, move: { ...move, ...changed } })
      expect(copy).toThrow()
    }
    save(input)
    store.cancelMove({ ...move, destinationUnused: true })
    expect(copy).toThrow()
    expect(readdirSync(targetRoot)).toEqual([])
  },
)

storageTest(
  "refuses incomplete trees, symlink roots, special files, external hard links and nested outputs",
  () => {
    const { copy, sourceRoot, targetRoot, input, save, args } = fixture()
    const tools = join(sourceRoot, "tools")
    renameSync(tools, join(sourceRoot, "../saved"))
    expect(copy).toThrow()
    symlinkSync("../saved", tools)
    expect(copy).toThrow()
    rmSync(tools)
    mkdirSync(tools, { mode: 0o700 })
    expect(copy).toThrow()
    const file = join(tools, "bad")
    linkSync(args[1], file)
    expect(copy).toThrow()
    rmSync(file)
    expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0)
    expect(copy).toThrow()
    rmSync(file)
    writeFileSync(file, "tool")
    const nested = join(tools, "nested")
    mkdirSync(nested, { mode: 0o700 })
    save({ ...input, targetRoot: nested })
    expect(copy).toThrow()
    expect(readdirSync(nested)).toEqual([])
    expect(readdirSync(targetRoot)).toEqual([])
  },
)

storageTest("CLI fails privately without overwriting a partial stage", () => {
  const { args, destination } = fixture()
  mkdirSync(destination)
  const name = join(destination, "secret")
  writeFileSync(name, "data")
  const cli = join(
    import.meta.dir,
    "../../../../scripts/copy-desktop-storage.ts",
  )
  const child = Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    cli,
    "copy",
    ...args,
  ])
  expect(child.exitCode).toBe(2)
  expect(child.stdout.toString()).toBe(
    '{"ok":false,"error":"storage unavailable"}\n',
  )
  expect(child.stderr.length).toBe(0)
  expect(readFileSync(name, "utf8")).toBe("data")
})

storageTest(
  "identical files must stay independent even when all timestamps match",
  () => {
    const { copy, verify, sourceRoot, destination } = fixture(false)
    const dir = join(sourceRoot, "tools")
    writeFileSync(join(dir, "other"), "tools", { mode: 0o700 })
    for (const path of [dir, join(dir, "record"), join(dir, "other")])
      utimesSync(path, 1, 1)
    copy()
    const stage = join(destination, "tools")
    rmSync(join(stage, "other"))
    linkSync(join(stage, "record"), join(stage, "other"))
    utimesSync(stage, 1, 1)
    expect(verify).toThrow()
  },
)

storageTest("preserves and verifies rsync-specific user attributes", () => {
  const { copy, verify, sourceRoot, destination } = fixture(false)
  function attribute(root: string, code: string) {
    const result = Bun.spawnSync([
      "python3",
      "-c",
      `import os, sys; path=sys.argv[1]; key="user.rsync.%stat"; ${code}`,
      join(root, "tools", "record"),
    ])
    expect(result.exitCode).toBe(0)
  }
  attribute(sourceRoot, "os.setxattr(path,key,b'original')")
  copy()
  attribute(destination, "assert os.getxattr(path,key)==b'original'")
  attribute(destination, "os.removexattr(path,key)")
  expect(verify).toThrow()
})

storageTest(
  "refuses operator inputs in desktop storage and ambiguous or public approvals",
  () => {
    const { copy, args, input, targetRoot, sourceRoot } = fixture()
    const [db, approval] = args
    chmodSync(approval, 0o644)
    expect(copy).toThrow()
    chmodSync(approval, 0o600)
    writeFileSync(approval, JSON.stringify(input).replace("{", '{"move":null,'))
    expect(copy).toThrow()
    writeFileSync(approval, JSON.stringify(input))
    const inside = join(sourceRoot, "profile", "approval")
    renameSync(approval, inside)
    expect(() => copyDesktopStorage(["copy", db, inside])).toThrow()
    expect(readdirSync(targetRoot)).toEqual([])
  },
)

test.skipIf(process.env.TEST_NODE_VIKING !== "1")(
  "personal OpenViking survives cold storage transfer",
  async () => {
    const { exerciseMemory, embedding } = await import(
      "./storage-viking.test-support"
    )
    const {
      db,
      store,
      move,
      sourceRoot,
      destination,
      copy,
      args,
      save,
      input,
    } = fixture()
    save({ ...input, embedding })
    const source = join(sourceRoot, "viking")
    rmSync(join(source, "record"))
    await exerciseMemory(db, source, join(destination, "viking"), () => {
      expect(copy()).toEqual({ ok: true, volumes: 3, embedding: "matched" })
      expect(copyDesktopStorage(["verify-memory", ...args])).toEqual({
        ok: true,
        volumes: 3,
        embedding: "matched",
      })
    })
    expect(store.pendingMoves()).toEqual([move])
  },
)

test.skipIf(process.env.TEST_NODE_PROFILE !== "1")(
  "full personal move restores Chrome, workspace, plugin settings, tools and scoped memory",
  async () => {
    const { exerciseProfile } = await import("./storage-profile.test-support")
    const { exerciseMemory, embedding } = await import(
      "./storage-viking.test-support"
    )
    const { db, store, sourceRoot, targetRoot, volumes, reserve } = prepare()
    store.observe("a", "first", "running", "running")
    const expected = exerciseProfile(sourceRoot, "seed")
    const target = join(targetRoot, "second")
    await exerciseMemory(
      db,
      join(sourceRoot, "viking"),
      join(target, "viking"),
      () => {
        // Both source containers have exited and been removed before the reservation.
        const { move, input, save, copy, args, destination } = reserve(true)
        expect(destination).toBe(target)
        save({ ...input, embedding })
        const verified = { ok: true, volumes: 3, embedding: "matched" }
        expect(copy()).toEqual(verified)
        expect(copyDesktopStorage(["verify-memory", ...args])).toEqual(verified)
        expect(
          store.commitMove(
            {
              ...move,
              sourceRemoved: true,
              detached: volumes,
              destinationVerified: true,
            },
            ["b"],
          ).created,
        ).toBe(true)
      },
    )
    expect(exerciseProfile(target, "read")).toEqual(expected)
    store.observe("b", "second", "running", "running")
    expect(store.active()).toMatchObject([
      { node: "b", generation: "second", observed: "running" },
    ])

    const config = join(target, "profile/.config")
    const plugin = join(config, "open-bot/plugin-transfer.json")
    chmodSync(plugin, 0o644)
    expect(() => exerciseProfile(target, "read")).toThrow("failed at plugin")
    chmodSync(plugin, 0o600)
    const tool = join(target, "tools/bin/ob-transfer")
    chmodSync(tool, 0o644)
    expect(() => exerciseProfile(target, "read")).toThrow("failed at tool")
    chmodSync(tool, 0o755)

    // A new browser session must not silently initialize an empty profile.
    for (const name of ["chromium", "chromium-threads"])
      rmSync(join(config, name), { recursive: true })
    expect(() => exerciseProfile(target, "read")).toThrow(
      "failed at empty-browser",
    )
  },
  240000,
)

const approved = { provider: "openai", model: "model-a", dimension: 768 }
function metadata() {
  return {
    CollectionName: "context",
    Description: `Context\n[openviking.embedding]\n${JSON.stringify(approved)}`,
    Fields: [{ FieldName: "vector", FieldType: "vector", Dim: 768 }],
  }
}

storageTest(
  "personal index approval checks both trees and never permits a silent downgrade",
  () => {
    const { input, args, copy, save, sourceRoot, destination } = fixture()
    const relative = "viking/vectordb/context"
    const source = join(sourceRoot, relative)
    mkdirSync(source, { recursive: true })
    writeFileSync(
      join(source, "collection_meta.json"),
      JSON.stringify(metadata()),
    )
    const verify = () => copyDesktopStorage(["verify-memory", ...args])
    save({ ...input, embedding: approved })
    expect(copy()).toEqual({ ok: true, volumes: 3, embedding: "matched" })
    expect(verify()).toEqual({ ok: true, volumes: 3, embedding: "matched" })
    save(input)
    expect(verify).toThrow()
    for (const mismatch of [
      { provider: "other" },
      { model: "model-b" },
      { dimension: 1024 },
      { provider: "" },
      { apiKey: "forbidden" },
    ]) {
      save({ ...input, embedding: { ...approved, ...mismatch } })
      expect(verify).toThrow()
    }
    save({ ...input, embedding: approved })
    const target = join(destination, relative, "collection_meta.json")
    rmSync(target)
    symlinkSync(join(source, "collection_meta.json"), target)
    expect(verify).toThrow()
  },
)

storageTest(
  "rejects ambiguous, missing, oversized or indirect embedding metadata before copying",
  () => {
    const { input, copy, save, sourceRoot, targetRoot } = fixture()
    save({ ...input, embedding: approved })
    expect(copy).toThrow()
    const dir = join(sourceRoot, "viking/vectordb/context")
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "collection_meta.json")
    const valid = metadata()
    const tag = valid.Description
    for (const change of [
      { CollectionName: "other" },
      { Dimension: 1024 },
      { Fields: [] },
      { Fields: [...valid.Fields, ...valid.Fields] },
      {
        Fields: [
          ...valid.Fields,
          { FieldName: "other", FieldType: "vector", Dim: 42 },
        ],
      },
      { Fields: [{ ...valid.Fields[0], FieldName: "other" }] },
      { Fields: [{ ...valid.Fields[0], Dim: 42 }] },
      { Description: "legacy" },
      { Description: tag + tag },
      { Description: tag.replace("{", '{"model":"other",') },
      { Description: tag.replace("{", '{"model_identity":"different",') },
      {
        Description: tag.replace(',"dimension":768', ""),
      },
      { padding: "x".repeat(65536) },
    ]) {
      writeFileSync(path, JSON.stringify({ ...valid, ...change }))
      expect(copy).toThrow()
    }
    writeFileSync(path, JSON.stringify(valid))
    renameSync(dir, join(sourceRoot, "viking/other"))
    symlinkSync("../other", dir)
    expect(copy).toThrow()
    expect(readdirSync(targetRoot)).toEqual([])
    const external = fixture(false)
    external.save({ ...external.input, embedding: approved })
    expect(external.copy).toThrow()
    expect(readdirSync(external.targetRoot)).toEqual([])
  },
)
