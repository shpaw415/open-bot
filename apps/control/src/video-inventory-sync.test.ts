import { expect, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { resolveDesktopProviders } from "./key-vault"
import { readInventory } from "./model-inventory-service"
import * as shell from "./shell"
import { saveTeamConfig } from "./team"
import { syncVideoInventory, videoInventory } from "./video-inventory-sync"

test("gen-video models receives only fresh personal video IDs, including on wake", async () => {
  const db = openDatabase(":memory:")
  const home = mkdtempSync(join(tmpdir(), "ob-inventory-"))
  const desktop = join(import.meta.dir, "../../../images/opencode")
  const env = { ...process.env, HOME: home }
  const provider = "openai",
    model = "sora-2",
    accountId = "",
    apiKey = "user-video-secret"
  const video = { provider, model, apiKey, accountId }
  const run = (args: string[], input = "") => {
    const proc = Bun.spawnSync(args, { env, stdin: Buffer.from(input) })
    expect(proc.exitCode).toBe(0)
    return proc.stdout.toString()
  }
  const list = () =>
    run([process.execPath, join(desktop, "gen-video.ts"), "models"])
  const fetchMock = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      data: [
        { id: "sora-future", name: "Never expose provider metadata" },
        { id: "sora-image-flux" },
        { id: "sora-disabled", active: false },
      ],
    }),
  )
  const exec = spyOn(shell, "sh").mockImplementation(async (args, stdin) => {
    expect(args.slice(0, 3)).toEqual(["docker", "exec", "-i"])
    expect(stdin).not.toContain(apiKey)
    if (typeof stdin !== "string") throw Error("Expected JSON input")
    run(args.slice(-3), stdin)
    return { code: 0, stderr: "", stdout: "" }
  })
  try {
    db.createUser({
      id: "u",
      email: "u@localhost",
      passwordHash: "test",
      role: "admin",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.ensureDesktop({
      userId: "u",
      llmToken: "token",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    db.setVideoProvider("u", video)
    const result = await readInventory(
      db,
      "u",
      "personal",
      "video",
      provider,
      false,
      () => true,
    )
    expect(result.status).toBe("live")
    const snapshot = videoInventory(db, "u", video)
    expect(snapshot?.ids).toEqual(["sora-future"])
    expect(resolveDesktopProviders(db, "u").video).toMatchObject({
      inventory: snapshot,
    })
    expect(JSON.stringify(snapshot)).not.toContain(apiKey)
    expect(JSON.stringify(snapshot)).not.toContain("metadata")
    const apply = (token: string, inventory?: unknown) =>
      run(
        ["sh", join(desktop, "apply-video-auth.sh")],
        JSON.stringify({ provider, model, accountId, token, inventory }),
      )
    apply(apiKey, snapshot)
    expect(list()).toContain("sora-future")
    apply(apiKey)
    expect(list()).not.toContain("sora-future")
    expect(await syncVideoInventory(db, "u")).toBe(true)
    expect(list()).toContain("sora-future")
    writeFileSync(
      join(home, ".config/open-bot/video-inventory.json"),
      JSON.stringify({ ...snapshot, updatedAt: 1 }),
    )
    expect(list()).not.toContain("sora-future")
    apply("rotated", snapshot)
    expect(list()).not.toContain("sora-future")
    saveTeamConfig(db, { mode: "team" })
    expect(videoInventory(db, "u", video)).toBeUndefined()
    expect(await syncVideoInventory(db, "u")).toBe(false)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  } finally {
    exec.mockRestore()
    fetchMock.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
