import { afterEach, expect, test } from "bun:test"
import { openDatabase, type ChromeProfile } from "@open-bot/db"
import { pauseRestoredProfiles, viewerAllowed } from "./chrome-binding"
import { chromeProfileRequest } from "./chrome-profile-api"
import {
  changeProfile,
  profileList,
  profileLabel,
  recoverChromeProfiles,
  settleGoogleProfile,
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
  const live = new Map<string, { display: string; epoch: string }>()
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
        live.set(args[0], { display: args[1], epoch: args[4] ?? "legacy" })
      if (args[0] === "switch")
        live.set(args[1], { display: args[2], epoch: args[5] })
      if (args[0] === "status") return live.get(args[1])?.epoch ?? "absent"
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
  expect(viewerAllowed(db, owner, "a", null, null)).toBe(false)
  expect(viewerAllowed(db, owner, "a", b.epoch, null)).toBe(true)
  await expect(use("b", work)).rejects.toMatchObject({ code: "profile_busy" })
  await use("b", personal)
  await change("a", { action: "release" })
  expect(live.has("a")).toBe(false)
  await expect(
    ensureThreadScreen(db, owner, "a", runtime),
  ).rejects.toMatchObject({ code: "needs_review" })
  await use("b", work)
  expect(calls.some((a) => a[1] === "switch" && a[4] === work.id)).toBe(true)
  expect(viewerAllowed(db, owner, "a", b.epoch, null)).toBe(false)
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

test("interrupted sign-in, restart and restore never grant a pending profile", async () => {
  const { db, owner, work, personal, runtime, use } = fixture()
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
  expect(viewerAllowed(db, owner, "a", b.epoch, null)).toBe(false)
  expect(viewerAllowed(db, owner, "a", b.epoch, id)).toBe(true)
  await expect(
    ensureThreadScreen(db, owner, "a", runtime),
  ).rejects.toMatchObject({ code: "login_in_progress" })
  expect(
    await settleGoogleProfile(
      db,
      owner,
      "a",
      id,
      b.epoch,
      false,
      undefined,
      runtime,
    ),
  ).toBe(true)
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
  "Docker control + Xvfb + x11vnc release, switch, management cancellation and quarantine",
  async () => {
    const { db, owner, hub } = fixture()
    const { names, root } = await import("./env")
    const { profileLoginOwner } = await import("./desktop-login")
    const { screenRuntime } = await import("./screens")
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
      const login = db.chrome.binding(owner, id)!
      expect(setup).toMatchObject({
        selected: login.selected,
        login: { id: login.operationId },
      })
      expect(
        (
          await ensureThreadScreen(
            db,
            owner,
            id,
            screenRuntime,
            hub,
            login.operationId!,
          )
        ).path,
      ).toContain(login.epoch)
      const cancel = await profileLoginOwner(
        db,
        login.operationId!,
        owner,
        "cookie",
        { action: "cancel" },
      )
      expect(await cancel.json()).toMatchObject({ state: "cancelled" })
      expect(db.chrome.profile(owner, login.selected)?.state).toBe("review")
      await expect(
        ensureThreadScreen(db, owner, id, screenRuntime),
      ).rejects.toMatchObject({ code: "needs_review" })
      const candidate = db.chrome.profile(owner, login.selected)!
      // Simulate an earlier human review. Network access is disabled throughout.
      db.chrome.update({ ...candidate, state: "ready" })
      await action({
        action: "switch",
        id: candidate.id,
        revision: candidate.revision + 1,
      })
      await action({ action: "switch", id: "default" })
      await action({ action: "release" })
      expect(db.threadScreen(owner, id)).toBeNull()
      await action({
        action: "delete",
        id: candidate.id,
        label: candidate.label,
        revision: candidate.revision + 1,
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

test("cancelling a crashed Default login releases the matching epoch without quarantining Default", async () => {
  const { db, owner, live, runtime, change, calls } = fixture()
  await change("a", { action: "switch", id: "default" })
  const b = db.chrome.binding(owner, "a")!
  const id = crypto.randomUUID()
  db.chrome.bind({ ...b, phase: "login", operationId: id })
  db.chrome.begin({
    id,
    userId: owner,
    sessionId: "a",
    source: "default",
    target: "default",
    purpose: "question",
    fingerprint: "x",
    state: "login",
    generation: 1,
    expiresAt: Date.now() + 5000,
  })
  live.set("a", { display: "2", epoch: "crashed" })
  expect(
    await settleGoogleProfile(
      db,
      owner,
      "a",
      id,
      b.epoch,
      false,
      undefined,
      runtime,
    ),
  ).toBe(true)
  expect(calls.some((row) => row[2] === "--expect" && row[3] === b.epoch)).toBe(
    true,
  )
  expect(db.chrome.binding(owner, "a")).toMatchObject({
    phase: "idle",
    selected: "default",
  })
})
