import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { handleAdmin } from "./admin"
import {
  diskLimit,
  diskPolicy,
  withDesktopDisk,
  withDiskLock,
  verifyRunningDisks,
  requireUnmanagedStorage,
} from "./disk-policy"
import {
  diskLayout,
  verifyDiskVolumes,
  inspectDisk,
  requireOrdinaryVolumes,
  blockArgs,
  restartPolicy,
  GIB,
} from "./disk-storage"
import * as shell from "./shell"
import * as runtime from "./docker"
import type { EventHub } from "./events"
import {
  diskPressureDecision,
  type DesktopSample,
  startStatsSampler,
  hardwareStats,
} from "./stats"

const cleanup: (() => void)[] = []
afterEach(() => {
  mock.restore()
  while (cleanup.length) cleanup.pop()?.()
})

function fixture(file = ":memory:") {
  const db = openDatabase(file)
  cleanup.push(() => db.close())
  for (const id of ["admin", "one", "two"]) {
    db.createUser({
      id,
      email: id + "@example.invalid",
      role: id === "admin" ? "admin" : "user",
      createdAt: 1,
      disabled: false,
      mustChangePassword: false,
      passwordHash: "test",
    })
    db.ensureDesktop({
      userId: id,
      llmToken: "test",
      opencodePassword: "test",
      vikingKey: "test",
      lastActiveAt: 1,
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
    })
  }
  const actor = db.userById("admin")!
  let retired = false
  const put = async (body: object, route = "settings") => {
    const url = new URL("http://local/api/admin/" + route)
    const req = new Request(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    return handleAdmin(
      req,
      url,
      db,
      actor,
      undefined,
      undefined,
      undefined,
      () => !retired,
    )
  }
  const user = (diskGb: number | null, weeklyTokens = 12) =>
    put({ userId: "one", diskGb, weeklyTokens }, "team/quota")
  return {
    db,
    put,
    user,
    retire: () => {
      retired = true
    },
  }
}
function volumes(id: string) {
  const { root, volumes } = diskLayout(id)
  return Object.entries(volumes).map(([role, Name]) => ({
    Name,
    Driver: "local",
    Labels: { "open-bot-disk": id },
    Options: { type: "none", o: "bind", device: root + "/" + role },
  }))
}
function engine() {
  let state = "",
    limit = 1,
    missing = "",
    revoke = () => {}
  const run = spyOn(shell, "docker").mockImplementation(async (args) => {
    if (args[0] === "ps")
      return state && args.includes("name=^/ob-oc-one$") ? "ob-oc-one" : ""
    if (args[0] === "inspect") return state
    if (args[0] === "volume") {
      const owner = args[2]!.slice("ob-home-".length)
      return JSON.stringify(owner === missing ? [] : volumes(owner))
    }
    if (args[0] !== "run" || args.at(-1) !== String(limit))
      throw Error("mismatch")
    revoke()
    return JSON.stringify({
      device: "7:4",
      capacity: limit * GIB - 1000,
      used: 500,
      full: false,
    })
  })
  return {
    run,
    state: (v: string) => (state = v),
    size: (v: number) => (limit = v),
    missing: (v: string) => (missing = v),
    onProbe: (f: () => void) => (revoke = f),
  }
}

test("monitor is compatible, warn and zero inherit, validation never mutates media or limits", async () => {
  const { db, put, user } = fixture()
  const run = spyOn(shell, "docker").mockRejectedValue(
    Error("unexpected probe"),
  )
  expect(diskPolicy(db)).toBe("monitor")
  expect(
    (await put({ desktopDiskMaxGb: 8, desktopDiskPolicy: "warn" })).status,
  ).toBe(200)
  for (const override of [3, 0, null]) {
    expect((await user(override)).status).toBe(200)
    expect(diskLimit(db, "one")).toEqual({
      policy: "warn",
      gb: override || 8,
      hard: 0,
    })
  }
  for (const policy of [true, "deny", null, 1]) {
    expect(
      (
        await put({
          desktopDiskPolicy: policy,
          desktopDiskMaxGb: 0,
          mediaVaultCapMb: 0,
        })
      ).status,
    ).toBe(400)
  }
  expect((await put({ desktopDiskMaxGb: 0.5 })).status).toBe(400)
  expect(diskLimit(db, "one").gb).toBe(8)
  expect(run).not.toHaveBeenCalled()
})

test("incomplete host rollout, stale containers, missing storage and logout leave saved settings intact", async () => {
  const { db, put, retire } = fixture()
  const docker = engine()
  const save = () => put({ desktopDiskPolicy: "block", desktopDiskMaxGb: 1 })
  docker.missing("two")
  await expect(save()).rejects.toMatchObject({ code: "disk_unverified" })
  docker.missing("")
  for (const state of ["running no true 1", "exited unless-stopped false"]) {
    docker.state(state)
    await expect(save()).rejects.toMatchObject({ status: 409 })
  }
  docker.state("")
  docker.onProbe(retire)
  await expect(save()).rejects.toMatchObject({ status: 403 })
  expect(diskLimit(db, "one")).toEqual({ policy: "monitor", hard: 0, gb: 0 })
})

test("per-user hard disk preflight on change, launch and adoption, recovery only after stopping", async () => {
  const { db, put, user } = fixture()
  const docker = engine()
  await user(1)
  expect((await put({ desktopDiskPolicy: "block" })).status).toBe(200)
  expect(diskLimit(db, "one").hard).toBe(1)
  expect(diskLimit(db, "two").hard).toBe(0)
  await expect(user(2, 42)).rejects.toMatchObject({ code: "disk_unverified" })
  expect(db.getUserQuota("one")?.weeklyTokens).toBe(12)
  docker.size(2)
  await user(2)
  expect(await withDesktopDisk(db, "one", async (gb) => gb)).toBe(2)
  docker.state("running no true 2 false 0\n[]")
  await expect(verifyRunningDisks(db)).rejects.toMatchObject({
    code: "disk_stale",
  })
  const live = [
    ["home", "/home/agent"],
    ["local", "/usr/local"],
    ["x11", "/tmp/.X11-unix"],
  ].map(([role, Destination]) => ({
    Type: "volume",
    Name: "ob-" + role + "-one",
    Destination,
    RW: true,
  }))
  docker.state("running no true 2 false 0\n" + JSON.stringify(live))
  await verifyRunningDisks(db)
  docker.state("running unless-stopped false")
  await expect(verifyRunningDisks(db)).rejects.toMatchObject({
    code: "disk_stale",
  })
  await expect(user(null)).rejects.toMatchObject({ code: "disk_running" })
  docker.state("")
  docker.missing("one")
  await expect(requireUnmanagedStorage(db, ["one"])).rejects.toMatchObject({
    code: "disk_managed",
  })
  docker.state("exited no true 2")
  await verifyRunningDisks(db)
  let ran = false
  await expect(
    withDesktopDisk(db, "one", async () => {
      ran = true
    }),
  ).rejects.toMatchObject({ code: "disk_unverified" })
  expect(ran).toBe(false)
  expect((await put({ desktopDiskPolicy: "monitor" })).status).toBe(200)
  expect(diskLimit(db, "one").hard).toBe(0)
})

test("volume validation rejects foreign, unbounded or missing directories and destructive operations", async () => {
  for (const fault of ["owner", "path", "driver", "options", "missing"]) {
    const rows = volumes("one")
    const row = rows[1]!
    if (fault === "owner") row.Labels["open-bot-disk"] = "two"
    if (fault === "path")
      row.Options.device = "/var/lib/open-bot/disks/two/local"
    if (fault === "driver") row.Driver = "other"
    if (fault === "options") row.Options.o = "bind,rw"
    if (fault === "missing") rows.pop()
    expect(() => verifyDiskVolumes("one", JSON.stringify(rows))).toThrow()
  }
  const run = spyOn(shell, "docker")
    .mockResolvedValueOnce("ob-home-one\n")
    .mockResolvedValueOnce(JSON.stringify([volumes("one")[0]]))
  await expect(requireOrdinaryVolumes(["one"])).rejects.toMatchObject({
    code: "disk_managed",
  })
  run
    .mockResolvedValueOnce(JSON.stringify(volumes("one")))
    .mockResolvedValueOnce(
      JSON.stringify({
        capacity: 2 * GIB,
        used: 5,
        device: "7:3",
        full: false,
      }),
    )
  await expect(inspectDisk("one", 1)).rejects.toMatchObject({
    code: "disk_unverified",
  })
  for (const role of ["opencode", "computer", "viking"] as const) {
    const flags = blockArgs(role, 2)
    expect(flags).toContain("--read-only")
    expect(flags).not.toContain("SYS_ADMIN")
    expect(restartPolicy(flags)).toBe("no")
    expect(restartPolicy(blockArgs(role, 0))).toBe("unless-stopped")
  }
})

test("exclusive policy changes cannot pass concurrent controller and recycle launch locks", async () => {
  if (process.platform !== "linux") return
  const dir = mkdtempSync(join(tmpdir(), "disk-policy-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "db.sqlite")
  const { db } = fixture(file)
  const other = openDatabase(file)
  cleanup.push(() => other.close())
  const change = () => withDiskLock(other, true, async () => true)
  await withDiskLock(db, false, async () => {
    await withDiskLock(other, false, async () => {
      await expect(change()).rejects.toMatchObject({ code: "disk_busy" })
    })
  })
  expect(await change()).toBe(true)
})

test("alerts escalate once, rearm only below 75% and use the verified disk capacity in Block", () => {
  const decide = (
    used: number,
    policy: "monitor" | "warn" | "block" = "warn",
    full = false,
  ) =>
    diskPressureDecision(
      "a",
      {
        diskUsed: GIB * used,
        diskTotal: GIB / 2,
        diskFull: full,
      } as DesktopSample,
      { policy, gb: 1, hard: policy === "block" ? 1 : 0 },
    )
  expect(decide(1, "monitor")).toBeNull()
  expect(decide(0.84)).toBeNull()
  expect(decide(0.85)).toEqual({ full: false, percent: 85 })
  expect(decide(0.95)).toBeNull()
  expect(decide(1)).toEqual({ full: true, percent: 100 })
  expect(decide(0.75)).toBeNull()
  expect(decide(1.1)).toBeNull()
  expect(decide(0.74)).toBeNull()
  expect(decide(1.1)?.full).toBe(true)
  expect(decide(0.43, "block")?.percent).toBe(86)
  expect(decide(0.44, "block", true)?.full).toBe(true)
})

test("only fresh readings alert the owner and enabled admins, with Team projects excluded", async () => {
  const { db, put } = fixture()
  await put({ desktopDiskMaxGb: 1, desktopDiskPolicy: "warn" })
  const sent: unknown[] = []
  const hub = {
    emit: (id: string, event: unknown) => sent.push([id, event]),
  } as unknown as EventHub
  let tick!: () => Promise<void>
  spyOn(globalThis, "setInterval").mockImplementation(((fn: typeof tick) => {
    tick = fn
    return 0
  }) as unknown as typeof setInterval)
  spyOn(shell, "docker").mockResolvedValue("ob-oc-one running")
  spyOn(runtime, "desktopPhase").mockResolvedValue("running")
  spyOn(runtime, "desktopExec").mockResolvedValue({
    code: 0,
    stdout: "/dev/vda 2100000000 1024 1000000 50% /",
    stderr: "",
  })
  let failed = false
  const project = "/home/agent/workspace/shared/demo"
  const mounts = [
    { Type: "volume", Name: "ob-proj-demo", Destination: project, RW: true },
  ]
  const run = spyOn(shell, "sh").mockImplementation(async (args) => {
    const output: Record<string, string> = {
      stats: JSON.stringify({ CPUPerc: "4%", MemUsage: "1GiB / 4GiB" }),
      inspect: "4294967296 1000000000\n" + JSON.stringify(mounts),
      ps: "0B",
      exec:
        (failed ? GIB : Math.ceil(0.85 * GIB)) +
        "\t/home/agent\n1024\t/usr/local",
    }
    return {
      code: args[1] === "exec" && failed ? 1 : 0,
      stdout: output[args[1]!]!,
      stderr: "",
    }
  })
  startStatsSampler(db, hub)
  await tick()
  mounts.length = 0
  await tick()
  expect(sent).toEqual([
    [
      "one",
      {
        type: "hardware.notice",
        properties: expect.objectContaining({ percent: 85 }),
      },
    ],
    [
      "admin",
      {
        type: "hardware.notice",
        properties: expect.objectContaining({
          percent: 85,
          admin: true,
          ownerId: "one",
          owner: "one@example.invalid",
        }),
      },
    ],
  ])
  const du = run.mock.calls.filter(([args]) => args.includes("du"))
  expect(du[0]![0].filter((arg) => arg.startsWith("--exclude="))).toEqual([
    "--exclude=" + project,
  ])
  expect(du[1]![0].some((arg) => arg.startsWith("--exclude="))).toBe(false)
  failed = true
  await tick()
  expect(sent.length).toBe(2)
  expect((await hardwareStats("one", db)).cached).toBe(true)
})

test("a failed disk preflight cannot skip one-time restore safeguards on retry", () => {
  if (process.platform !== "linux") return
  const dir = mkdtempSync(join(tmpdir(), "disk-restore-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "open-bot.sqlite")
  const { db } = fixture(file + ".restore")
  db.setSetting("desktop_disk_policy", "block")
  db.setSetting("desktop_disk_max_gb", "1")
  db.setSetting("desktop-login-holds-v1", "[1]")
  db.close()
  writeFileSync(
    join(dir, "docker"),
    '#!/bin/sh\necho "disk verification fixture" >&2\nexit 1\n',
    { mode: 0o755 },
  )
  for (let i = 0; i < 2; i++) {
    const boot = Bun.spawnSync(
      [process.execPath, "--no-env-file", "index.ts"],
      {
        cwd: import.meta.dir,
        timeout: 5000,
        env: {
          PATH: dir,
          DATA_DIR: dir,
          BIND_HOST: "127.0.0.1",
          PORT: "0",
          OPEN_BOT_AI_CONFIG: join(
            import.meta.dir,
            "../../../config/ai.example.ts",
          ),
          AI_CHAT_MODEL: "test",
          AI_EMBED_MODEL: "test",
          AI_BASE_URL: "http://127.0.0.1:1",
          AI_API_KEY: "fixture",
        },
      },
    )
    expect(boot.exitCode).not.toBe(0)
    expect(boot.stderr.toString()).toContain("disk verification fixture")
    const restored = openDatabase(file)
    try {
      expect(restored.getSetting("desktop-login-holds-v1")).toBe("[]")
    } finally {
      restored.close()
    }
  }
})

test("Block keeps the pinned Docker default profile except the browser namespace rules", async () => {
  const options = blockArgs("opencode", 1)
  const profile = options
    .find((a) => a.startsWith("seccomp="))!
    .slice("seccomp=".length)
  expect(options).not.toContain("apparmor=unconfined")
  for (const role of ["viking", "computer"] as const)
    expect(blockArgs(role, 1).some((a) => a.startsWith("seccomp="))).toBe(false)
  const policy = await Bun.file(profile).json()
  const rules = policy.syscalls.splice(-2)
  const hash = new Bun.CryptoHasher("sha256")
    .update(JSON.stringify(policy))
    .digest("hex")
  expect(hash).toBe(
    "840fa11a410d9815df611cd20d3ab39b5c24025f358fac11e8a19687ed4e9803",
  )
  for (const rule of rules) delete rule.comment
  const includes = { arches: ["amd64", "arm64"] }
  expect(rules).toEqual([
    {
      names: ["clone"],
      action: "SCMP_ACT_ALLOW",
      includes,
      args: [
        {
          index: 0,
          value: 0x0e020000,
          valueTwo: 0,
          op: "SCMP_CMP_MASKED_EQ",
        },
      ],
    },
    {
      names: ["unshare"],
      action: "SCMP_ACT_ALLOW",
      includes,
      args: [
        {
          index: 0,
          value: 0x10000000,
          op: "SCMP_CMP_EQ",
        },
      ],
    },
  ])
})
