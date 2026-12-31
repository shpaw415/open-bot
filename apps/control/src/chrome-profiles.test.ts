import { afterEach, expect, test } from "bun:test"
import { openDatabase, type ChromeProfile } from "@open-bot/db"
import { pauseRestoredProfiles, viewerAllowed } from "./chrome-binding"
import { chromeProfileRequest } from "./chrome-profile-api"
import {
  changeProfile,
  profileList,
  profileLabel,
  recoverChromeProfiles,
} from "./chrome-profiles"
import { ensureThreadScreen, type ScreenRuntime } from "./screens"
import type { EventHub } from "./events"

const old = process.env.OPEN_BOT_CHROME_PROFILES
const close: Array<() => void> = []
afterEach(() => {
  while (close.length) close.pop()!()
  if (old === undefined) delete process.env.OPEN_BOT_CHROME_PROFILES
  else process.env.OPEN_BOT_CHROME_PROFILES = old
})

function fixture() {
  const db = openDatabase(":memory:")
  close.push(() => db.close())
  const owner = crypto.randomUUID()
  const hub = { emit() {} } as unknown as EventHub
  process.env.OPEN_BOT_CHROME_PROFILES = owner
  db.createUser({
    id: owner,
    email: "owner@invalid",
    passwordHash: "x",
    mustChangePassword: false,
    role: "user",
    disabled: false,
    createdAt: 1,
  })
  db.createSession({
    id: "s",
    userId: owner,
    tokenHash: "cookie",
    expiresAt: Date.now() + 1000000,
  })
  const add = (label: string) => {
    const p: ChromeProfile = {
      id: crypto.randomUUID(),
      userId: owner,
      nonce: crypto.randomUUID(),
      label,
      normalized: label.toLowerCase(),
      revision: 1,
      state: "ready",
      checkedAt: 123,
    }
    db.chrome.add(p)
    return p
  }
  const work = add("Work"),
    personal = add("Personal")
  const live = new Map<string, { display: string; epoch: string; pending?: boolean }>()
  const calls: string[][] = []
  const runtime: ScreenRuntime = {
    busy: async () => [],
    held: async () => false,
    persist: async () => {},
    ready: async () => {},
    stop: async () => {},
    run: async (_, role, script, args) => {
      calls.push([script, ...args])
      if (role === "computer") return args[1] === "--verify" ? "stopped" : "ok"
      if (script.endsWith("screen-list.sh"))
        return Array.from(live, ([s, b]) => s + " " + b.display + " 1").join(
          "\n",
        )
      if (script.endsWith("screen-down.sh")) live.delete(args[0])
      if (script.endsWith("screen-up.sh"))
        live.set(args[0], {
          display: args[1],
          epoch: args[4] ?? "legacy",
          pending: !!args[5],
        })
      if (args[0] === "switch")
        live.set(args[1], { display: args[2], epoch: args[5], pending: true })
      const ticket = live.get(args[1])
      if (args[0] === "status") {
        if (!ticket) return "absent"
        if (args[2] === "--phase" && ticket.pending) return "pending:" + ticket.epoch
        return ticket.epoch
      }
      if (args[0] === "publish") {
        if (!ticket || ticket.epoch !== args[2]) throw new Error("stale_binding")
        ticket.pending = false
      }
      if (args[0] === "empty") return "empty"
      return "ok"
    },
  }
  const change = (thread: string, body: Record<string, unknown>) =>
    changeProfile(
      db,
      hub,
      owner,
      thread,
      "cookie",
      {
        operationId: crypto.randomUUID(),
        generation: db.chrome.binding(owner, thread)?.generation ?? 0,
        ...body,
      },
      runtime,
    )
  const use = (thread: string, p: ChromeProfile) =>
    change(thread, { action: "switch", id: p.id, revision: p.revision })
  return { db, owner, hub, live, work, personal, runtime, calls, change, use }
}

test("cold, hot and simultaneous selections, generation checks, writer release and heal", async () => {
  const { db, owner, live, work, personal, runtime, change, use, calls } =
    fixture()
  await use("a", work)
  const b = db.chrome.binding(owner, "a")!
  expect(b.phase).toBe("live")
  expect(viewerAllowed(db, owner, "a", null)).toBe(false)
  expect(viewerAllowed(db, owner, "a", b.epoch)).toBe(true)
  await expect(use("b", work)).rejects.toMatchObject({ code: "profile_busy" })
  await use("b", personal)
  await change("a", { action: "release" })
  expect(live.has("a")).toBe(false)
  await expect(
    ensureThreadScreen(db, owner, "a", runtime),
  ).rejects.toMatchObject({ code: "needs_review" })
  await use("b", work)
  expect(calls.some((a) => a[1] === "switch" && a[4] === work.id)).toBe(true)
  expect(viewerAllowed(db, owner, "a", b.epoch)).toBe(false)
  await expect(
    change("b", { action: "switch", id: "default", generation: 0 }),
  ).rejects.toMatchObject({ code: "stale_binding" })
  live.clear()
  const prior = db.chrome.binding(owner, "b")!
  const screen = await ensureThreadScreen(db, owner, "b", runtime)
  expect(screen.path).toContain("&epoch=")
  expect(db.chrome.binding(owner, "b")!.epoch).not.toBe(prior.epoch)
  expect(
    calls.filter((row) => row[0].endsWith("screen-up.sh")).at(-1)?.[3],
  ).toBe(work.id)
  await change("b", { action: "switch", id: "default" })
  expect(db.chrome.binding(owner, "b")?.selected).toBe("default")
})

test("two contenders, operation replay, deletion and stale revisions", async () => {
  const { db, owner, work, change, use } = fixture()
  const contenders = await Promise.allSettled([use("a", work), use("b", work)])
  expect(contenders.filter((c) => c.status === "fulfilled")).toHaveLength(1)
  const op = {
    action: "rename",
    id: work.id,
    label: "Studio",
    revision: 1,
    operationId: crypto.randomUUID(),
  }
  await change("a", op)
  await change("a", op)
  expect(db.chrome.profile(owner, work.id)?.revision).toBe(2)
  await expect(change("a", { ...op, label: "another" })).rejects.toThrow()
  await expect(
    change("a", {
      action: "delete",
      id: work.id,
      revision: 2,
      label: "Studio",
    }),
  ).rejects.toThrow()
  await change("a", { action: "release" })
  await expect(
    change("a", { action: "delete", id: work.id, revision: 2, label: "Work" }),
  ).rejects.toThrow()
  await change("a", {
    action: "delete",
    id: work.id,
    revision: 2,
    label: "Studio",
  })
  expect(db.chrome.profile(owner, work.id)).toBeUndefined()
})

test("cold creation publishes a regular VNC profile after authorization and epoch verification", async () => {
  const { db, owner, change, calls, runtime } = fixture()
  const execute = runtime.run
  runtime.run = async (...args) => {
    const b = db.chrome.binding(owner, "a")
    if (args[2].endsWith("screen-up.sh")) {
      expect(b?.phase).toBe("switching")
      expect(viewerAllowed(db, owner, "a", b!.epoch)).toBe(false)
    }
    if (args[3][0] === "publish") {
      expect(b).toMatchObject({ phase: "live", operationId: null })
      expect(db.chrome.unfinished()).toHaveLength(0)
      expect(db.chrome.profile(owner, b!.selected)?.state).toBe("ready")
    }
    return execute(...args)
  }
  const result = await change("a", { action: "create", label: "Travel" })
  const binding = db.chrome.binding(owner, "a")!
  expect(binding.phase).toBe("live")
  expect(binding.operationId).toBeNull()
  expect(db.chrome.profile(owner, binding.selected)).toMatchObject({ state: "ready", checkedAt: null })
  expect(calls.some(c => c[1] === "publish" && c[3] === binding.epoch)).toBe(true)
  expect(result).not.toHaveProperty("login")
  expect(result.path).toBe(`desktop/view/websockify?token=a&epoch=${binding.epoch}`)
  expect(db.questionInbox(owner, false).questions).toHaveLength(0)
  await expect(change("a", { action: "question", id: "default" })).rejects.toThrow()
})

test("owner review reopens a local profile on VNC without asserting a verified identity", async () => {
  const { db, owner, change, work } = fixture()
  db.chrome.update({ ...work, state: "review" })
  const candidate = db.chrome.profile(owner, work.id)!
  const input = { id: candidate.id, revision: candidate.revision }
  await expect(change("a", { ...input, action: "switch" })).rejects.toMatchObject({
    code: "needs_review",
  })
  await expect(change("a", { ...input, action: "check", revision: work.revision })).rejects.toThrow()
  const opened = await change("a", { ...input, action: "check" })
  expect(opened.selected).toBe(work.id)
  expect(opened.path).toContain("desktop/view/websockify?token=a&epoch=")
  expect(db.chrome.profile(owner, work.id)).toMatchObject({ state: "ready", checkedAt: null })
  expect(db.questionInbox(owner, false).questions).toHaveLength(0)
})

for (const applied of [false, true]) {
  test(`profile publication interrupted ${applied ? "after" : "before"} enabling commands`, async () => {
    const { db, owner, work, change, live, runtime, calls } = fixture()
    db.chrome.update({ ...work, state: "review" })
    const execute = runtime.run
    runtime.run = async (...args) => {
      if (args[3][0] !== "publish") return execute(...args)
      if (applied) await execute(...args)
      throw new Error("connection lost")
    }
    const request = change("a", {
      action: "check",
      id: work.id,
      revision: db.chrome.profile(owner, work.id)!.revision,
    })
    if (applied) expect((await request).selected).toBe(work.id)
    else await expect(request).rejects.toMatchObject({ code: "browser_unverified" })
    runtime.run = execute
    recoverChromeProfiles(db)
    const binding = db.chrome.binding(owner, "a")!
    expect(binding).toMatchObject({ phase: "live", selected: work.id, operationId: null })
    expect(db.chrome.profile(owner, work.id)?.state).toBe("ready")
    expect(live.get("a")).toMatchObject({ epoch: binding.epoch, pending: !applied })
    if (!applied) {
      live.get("a")!.epoch = crypto.randomUUID()
      await expect(ensureThreadScreen(db, owner, "a", runtime)).rejects.toThrow()
      expect(calls.some(c => c[1] === "publish")).toBe(false)
      live.get("a")!.epoch = binding.epoch
    }
    const screen = await ensureThreadScreen(db, owner, "a", runtime)
    expect(screen.path).toContain(binding.epoch)
    expect(live.get("a")?.pending).toBe(false)
    expect(calls.filter(c => c[1] === "publish").map(c => c[3])).toEqual([binding.epoch])
  })
}

test("revocation during a cold profile launch cannot publish the command ticket", async () => {
  const { db, owner, change, calls, runtime } = fixture()
  const execute = runtime.run
  runtime.run = async (...args) => {
    const result = await execute(...args)
    if (args[2].endsWith("screen-up.sh")) db.deleteSession("s")
    return result
  }
  await expect(change("a", { action: "create", label: "Travel" })).rejects.toThrow()
  expect(calls.some(c => c[1] === "publish")).toBe(false)
  expect(db.chrome.binding(owner, "a")?.phase).toBe("blocked")
  expect(db.chrome.list(owner).find(p => p.label === "Travel")?.state).toBe("review")
})

test("interrupted legacy connections, restart and restore never grant a pending profile", async () => {
  const { db, owner, work, personal, runtime, use, change } = fixture()
  await use("a", work)
  const b = db.chrome.binding(owner, "a")!
  const id = crypto.randomUUID()
  db.chrome.bind({ ...b, phase: "login", operationId: id })
  db.chrome.bind({ ...b, phase: "idle", sessionId: "other" })
  db.chrome.begin({
    id,
    userId: owner,
    sessionId: "a",
    source: "default",
    target: b.selected,
    purpose: "check",
    fingerprint: "x",
    state: "login",
    generation: 1,
    expiresAt: Date.now() + 5000,
  })
  expect(viewerAllowed(db, owner, "a", b.epoch)).toBe(false)
  await expect(
    ensureThreadScreen(db, owner, "a", runtime),
  ).rejects.toMatchObject({ code: "needs_review" })
  recoverChromeProfiles(db)
  expect(db.chrome.binding(owner, "a")?.phase).toBe("blocked")
  await change("a", { action: "release" })
  expect(db.chrome.profile(owner, work.id)?.state).toBe("review")
  await expect(
    ensureThreadScreen(db, owner, "other", runtime),
  ).rejects.toMatchObject({ code: "needs_review" })
  await use("a", personal)
  const op = crypto.randomUUID()
  db.chrome.bind({
    ...db.chrome.binding(owner, "a")!,
    phase: "switching",
    operationId: op,
  })
  db.chrome.begin({
    id: op,
    userId: owner,
    sessionId: "a",
    source: work.id,
    target: personal.id,
    purpose: "check",
    fingerprint: "x",
    state: "reserved",
    generation: 2,
    expiresAt: Date.now() + 5000,
  })
  recoverChromeProfiles(db)
  expect(db.chrome.binding(owner, "a")?.phase).toBe("blocked")
  expect(db.chrome.profile(owner, personal.id)?.state).toBe("review")
  pauseRestoredProfiles(db, owner)
  expect(db.chrome.bindings(owner).every((r) => r.phase === "paused")).toBe(
    true,
  )
  expect(
    JSON.stringify(await profileList(db, owner, "a", runtime)),
  ).not.toContain(work.nonce)
})

test("disabled listing never wakes, cross-origin writes and foreign thread IDs fail closed", async () => {
  const { db, owner, hub } = fixture()
  const url = new URL(
    "https://dash.test/api/desktop/chrome-profiles?sessionId=a",
  )
  let reads = 0
  const handle = (req: Request) =>
    chromeProfileRequest(
      req,
      url,
      db,
      hub,
      owner,
      "cookie",
      url.origin,
      async () => {
        reads++
        return "b"
      },
      async () => ({}),
    )
  const get = new Request(url, { headers: { "sec-fetch-site": "same-origin" } })
  await expect(handle(get)).rejects.toThrow()
  expect(reads).toBe(1)
  for (const headers of [
    { origin: "https://evil.test" },
    { authorization: "Bearer fake" },
  ] as Record<string, string>[]) {
    const r = await handle(
      new Request(url, {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
          origin: url.origin,
          "x-open-bot-chrome-profiles": "1",
          "content-length": "2",
          "content-type": "application/json",
          ...headers,
        },
      }),
    )
    expect(r.status).toBe(403)
  }
  delete process.env.OPEN_BOT_CHROME_PROFILES
  expect(await (await handle(get)).json()).toEqual({ enabled: false })
  expect(reads).toBe(1)
  for (const invalid of [
    "",
    "a\u202ex",
    "default",
    "Par défaut",
    "x".repeat(41),
  ])
    expect(() => profileLabel(invalid)).toThrow()
})

test("an interrupted transition can release the proved old writer, but cannot silently adopt it", async () => {
  const { db, owner, work, personal, use, change, calls, runtime } = fixture()
  await use("a", work)
  const b = db.chrome.binding(owner, "a")!
  db.chrome.bind({
    ...b,
    epoch: crypto.randomUUID(),
    phase: "blocked",
    selected: personal.id,
  })
  await expect(use("a", work)).rejects.toMatchObject({ code: "stale_binding" })
  expect(await profileList(db, owner, "a", runtime)).toMatchObject({
    blocked: true,
    selected: "paused",
  })
  await change("a", { action: "release" })
  expect(calls.some((c) => c[2] === "--release" && c[3] === b.epoch)).toBe(true)
  await use("a", work)
  expect(db.chrome.binding(owner, "a")?.phase).toBe("live")
})

test.skipIf(
  !process.env.TEST_CHROME_PROFILE_IMAGE ||
    !process.env.TEST_CHROME_COMPUTER_IMAGE,
)(
  "Docker control + Xvfb + x11vnc create, switch, release and delete",
  async () => {
    const { db, owner, hub } = fixture()
    const { names, root } = await import("./env")
    const { screenRuntime, setScreenHold, screenReservedOnUpgrade } = await import("./screens")
    const { opencodeExec } = await import("./docker")
    const { opencode, computer, x11 } = names(owner)
    const docker = async (...args: string[]) => {
      const p = Bun.spawn(["docker", ...args], {
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, out, err] = await Promise.all([
        p.exited,
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ])
      if (code) throw Error(err)
      return out.trim()
    }
    const containers: string[] = []
    try {
      for (const [name, image, subdir] of [
        [opencode, process.env.TEST_CHROME_PROFILE_IMAGE!, "opencode"],
        [computer, process.env.TEST_CHROME_COMPUTER_IMAGE!, "computer"],
      ]) {
        const cid = await docker(
          "run",
          "-d",
          "--rm",
          "--pull=never",
          "--name",
          name,
          "--network",
          "none",
          "--init",
          ...(name === opencode
            ? [
                "--cap-add",
                "SYS_ADMIN",
                "--security-opt",
                "apparmor=unconfined",
                "--shm-size",
                "1g",
              ]
            : []),
          "-v",
          x11 + ":/tmp/.X11-unix",
          "-v",
          root + "/images/" + subdir + ":/fixture:ro",
          "--entrypoint",
          "sleep",
          image,
          "180",
        )
        containers.push(cid)
        await docker(
          "exec",
          cid,
          "sh",
          "-ec",
          name === opencode
            ? "cd /opt/open-bot; cp /fixture/close-screen-browser.ts /fixture/screen-*.sh /fixture/chrome-profile.* /fixture/sync-chromium.sh .; chmod +x *.sh; mkdir -p /home/agent/.open-bot /home/agent/.config/open-bot-chrome /home/agent/.config/chromium; chown -R agent:agent /home/agent"
            : "cp /fixture/vnc-*.sh /opt/open-bot/; chmod +x /opt/open-bot/vnc-*.sh",
        )
      }
      const id = "ses_docker"
      const action = (data: Record<string, unknown>) =>
        changeProfile(db, hub, owner, id, "cookie", {
          generation: db.chrome.binding(owner, id)?.generation ?? 0,
          operationId: crypto.randomUUID(),
          ...data,
        })
      await ensureThreadScreen(db, owner, id, screenRuntime)
      const setup = await action({ action: "create", label: "Temporary" })
      const current = db.chrome.binding(owner, id)!
      expect(setup).toMatchObject({ selected: current.selected })
      expect(setup).not.toHaveProperty("login")
      const screen = await ensureThreadScreen(db, owner, id, screenRuntime)
      expect(screen.path).toContain(current.epoch)
      const candidate = db.chrome.profile(owner, current.selected)!
      expect(candidate.state).toBe("ready")
      // The long-lived app must let the owner take and return control
      // without closing the window or keeping the command lock alive.
      const app = (...args: string[]) =>
        opencodeExec(owner, ["ob-app", "--session", id, ...args])
      const launched = await app("launch", "xmessage", "VNC fixture")
      expect(launched.code).toBe(0)
      const pid = String(JSON.parse(launched.stdout).pid)
      expect(pid).toMatch(/^[1-9][0-9]*$/)
      const record = (verb: string, ...args: string[]) =>
        opencodeExec(owner, ["ob-record", "--session", id, verb, ...args])
      const starts = await Promise.all(["first.mp4", "second.mp4"].map(file =>
        record("start", "--fps", "2", "--duration", "45", "--output", file),
      ))
      expect(starts.filter(r => r.code === 0)).toHaveLength(1)
      expect(starts.find(r => r.code !== 0)?.stderr).toContain("already recording")
      const feeders = async () => (await opencodeExec(owner, [
        "pgrep", "-fc", "^python3 /opt/open-bot/xrecord[.]py ",
      ])).stdout.trim()
      expect(await feeders()).toBe("1")
      await setScreenHold(owner, id, screen, db)
      expect(await feeders()).toBe("0")
      expect(JSON.parse((await record("status")).stdout).recording).toBe(false)
      expect((await record("start")).code).not.toBe(0)
      expect((await opencodeExec(owner, ["ob-chrome", "--session", id, "url"])).code).not.toBe(0)
      await setScreenHold(owner, id, null, db)
      expect((await opencodeExec(owner, ["kill", "-0", pid])).code).toBe(0)
      expect((await app("close", pid)).code).toBe(0)
      const marker = "/home/agent/.open-bot/vnc/" + id + ".login"
      db.setSetting("desktop-login-holds-v1", JSON.stringify([[crypto.randomUUID(), owner, id]]))
      await opencodeExec(owner, ["touch", marker])
      expect(await screenReservedOnUpgrade(db, owner, id)).toBe(true)
      await expect(setScreenHold(owner, id, null, db)).rejects.toThrow()
      await opencodeExec(owner, ["rm", marker])
      expect(await screenReservedOnUpgrade(db, owner, id)).toBe(false)
      await action({ action: "switch", id: "default" })
      await action({ action: "release" })
      expect(db.threadScreen(owner, id)).toBeNull()
      await action({
        action: "delete",
        id: candidate.id,
        label: candidate.label,
        revision: candidate.revision,
      })
      expect(db.chrome.profile(owner, candidate.id)).toBeUndefined()
    } finally {
      for (const cid of containers)
        await docker("rm", "-f", cid).catch(() => {})
      await docker("volume", "rm", x11).catch(() => {})
    }
  },
  120000,
)

test("the empty-tab shortcut checks again under the screen lock", async () => {
  const { db, owner, work, personal, use, change, runtime } = fixture()
  await use("a", work)
  const original = runtime.run
  runtime.run = async (o, r, s, args) =>
    args[0] === "empty" ? "unknown" : original(o, r, s, args)
  await expect(
    change("a", {
      action: "switch",
      skipConfirmation: true,
      id: personal.id,
      revision: 1,
    }),
  ).rejects.toMatchObject({ code: "stale_binding" })
  expect(db.chrome.binding(owner, "a")?.selected).toBe(work.id)
})
