import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDesktopInspection } from "@open-bot/db"
import { verifyDesktopFleet } from "../../../../scripts/verify-desktop-fleet"
import { account, personalMemory } from "./event-test-support"
import { fixture } from "./fixture.test-support"
import { binding } from "./protocol"

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ob-fleet-"))
  const database = join(dir, "pilot.sqlite")
  const path = join(dir, "operator.json")
  const { db, store, placement, close } = fixture(database)
  const { owner, node, generation } = placement
  const grant = {
    owner,
    generation,
    digest: binding(placement),
    lifecycle: "/keys/lifecycle",
    services: {
      chat: "/keys/chat",
      memory: "/keys/memory",
      screen: "/keys/screen",
    },
  }
  const host = {
    node,
    address: "127.0.0.1",
    port: 2222,
    user: "node",
    knownHosts: "/keys/known",
    grants: [grant],
  }
  function save(value: unknown) {
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  }
  save([host])
  return {
    database,
    db,
    store,
    host,
    grant,
    path,
    args: [database, path],
    save,
    cleanup() {
      close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test("preflight refuses unreviewed fields, unbound assignments and unprotected input", async () => {
  const { database, path, host, grant, args, save, cleanup } = setup()
  try {
    for (const input of [
      [],
      {},
      [host, host],
      [{ ...host, password: "private" }],
      [{ ...host, grants: [{ ...grant, owner: "bob" }] }],
      [{ ...host, grants: [{ ...grant, digest: "0".repeat(64) }] }],
      [{ ...host, grants: [{ ...grant, disabled: true }] }],
      [{ ...host, grants: [{ ...grant, services: null }] }],
      [
        {
          ...host,
          grants: [
            { ...grant, services: { ...grant.services, alias: "/alias" } },
          ],
        },
      ],
    ]) {
      save(input)
      await expect(verifyDesktopFleet(args)).rejects.toThrow()
    }
    const reviewed = JSON.stringify([host])
    for (const duplicate of [
      reviewed.replace('"port":', '"port":22,"port":'),
      reviewed.replace('"chat":', '"ch\\u0061t":"/keys/unapproved","chat":'),
    ]) {
      writeFileSync(path, duplicate)
      await expect(verifyDesktopFleet(args)).rejects.toThrow()
    }
    writeFileSync(path, " ".repeat(65537))
    await expect(verifyDesktopFleet(args)).rejects.toThrow()
    save([host])
    const link = `${path}.link`
    symlinkSync(path, link)
    await expect(verifyDesktopFleet([database, link])).rejects.toThrow()
    chmodSync(path, 0o400)
    expect((await verifyDesktopFleet(args)).results).toEqual(["assignment"])
    chmodSync(path, 0o700)
    await expect(verifyDesktopFleet(args)).rejects.toThrow()
    chmodSync(path, 0o644)
    await expect(verifyDesktopFleet(args)).rejects.toThrow()
  } finally {
    cleanup()
  }
})

test("the eligibility check reads current account and team settings and never wakes a pending or sleeping desktop", async () => {
  const { db, store, database, args, cleanup } = setup()
  const reader = openDesktopInspection(database)
  try {
    const blocked = { ok: false, results: ["assignment" as const] }
    expect(reader.password("alice")).toBeNull()
    account(db, "alice")
    personalMemory(db)
    expect(reader.password("alice")).toBe("chat-only")
    expect(await verifyDesktopFleet(args)).toEqual(blocked)
    const row = store.started("node", "wake1")
    db.setDisabled("alice", true)
    expect(await verifyDesktopFleet(args)).toEqual(blocked)
    db.setDisabled("alice", false)
    db.setSetting("team_config", JSON.stringify({ mode: "team" }))
    expect(await verifyDesktopFleet(args)).toEqual(blocked)
    db.setSetting("team_config", JSON.stringify({ mode: "personal" }))
    expect(reader.password("alice")).toBe("chat-only")
    const sleep = store.desktopIntent(row, "sleeping")
    expect(await verifyDesktopFleet(args)).toEqual(blocked)
    expect(reader.activeByGeneration("wake1")).toEqual(sleep)
    db.forcePasswordReset("alice")
    expect(reader.password("alice")).toBeNull()
  } finally {
    reader.close()
    cleanup()
  }
})

test("the CLI rejects missing and unmigrated databases without creating files, migrating or logging inputs", () => {
  const { database, path, cleanup } = setup()
  try {
    const cli = join(
      import.meta.dir,
      "../../../../scripts/verify-desktop-fleet.ts",
    )
    const missing = `${database}.private`
    const raw = `${database}.empty`
    writeFileSync(raw, "")
    for (const args of [
      [],
      ["--separate-hosts", database, path],
      ["--separate-hosts", database],
      ["--unknown", database, path],
      [missing, path],
      [raw, path],
      [database, path, "extra-secret"],
    ]) {
      const child = Bun.spawnSync(
        [process.execPath, "--no-env-file", cli, ...args],
        { timeout: 5000 },
      )
      expect(child.exitCode).toBe(2)
      expect(child.stdout.toString()).toBe(
        '{"ok":false,"error":"preflight unavailable"}\n',
      )
      expect(child.stderr.toString()).toBe("")
    }
    expect(existsSync(missing)).toBe(false)
    expect(readFileSync(raw).length).toBe(0)
  } finally {
    cleanup()
  }
})
