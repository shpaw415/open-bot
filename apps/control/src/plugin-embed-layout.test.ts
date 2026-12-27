import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type Db, type User } from "@open-bot/db"
import {
  defaultEmbedLayout,
  embedLayoutSettingKey,
  resetEmbedLayoutRateLimitsForTest,
  validateEmbedLayout,
} from "./plugin-embed-layout"
import { handlePlugins } from "./plugins"

let dir = ""
let db: Db
let user: User

const events: { userId: string; event: unknown }[] = []
const hub = {
  emit(userId: string, event: unknown) {
    events.push({ userId, event })
  },
} as never

function makeRequest(
  method: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const url = new URL("http://localhost:3000/api/plugins/embed-layout")
  const req = new Request(url, {
    method,
    headers: {
      cookie: "ob_session=valid",
      origin: "http://localhost:3000",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  return { req, url }
}

beforeEach(() => {
  resetEmbedLayoutRateLimitsForTest()
  events.length = 0
  dir = mkdtempSync(join(tmpdir(), "ob-embed-layout-"))
  db = openDatabase(join(dir, "control.db"))
  user = {
    id: "user-owner",
    email: "owner@example.com",
    passwordHash: "hash",
    role: "admin",
    createdAt: Date.now(),
    mustChangePassword: false,
    disabled: false,
  }
  db.createUser(user)
})

afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("validateEmbedLayout", () => {
  test("accepts valid layouts across home, chat global, chat thread, and dock", () => {
    const res = validateEmbedLayout({
      v: 1,
      dockEdge: "right",
      dockSize: "tall",
      entries: [
        { id: "e1", slot: "home", tabKey: "stock-pro:board", size: "half", height: "medium" },
        { id: "e2", slot: "chat", tabKey: "stock-pro:board", height: "compact" },
        {
          id: "e3",
          slot: "chat",
          tabKey: "notes-pro:notes",
          threadId: "ses_123",
          path: "/view?filter=open",
        },
        { id: "e4", slot: "dock", tabKey: "notes-pro:notes", collapsed: false },
      ],
    })
    expect(res.ok).toBe(true)
  })

  test("rejects unknown fields, reserved ob* query params, bad keys, duplicates, and over-quota slots", () => {
    expect(validateEmbedLayout({ v: 2, entries: [] }).ok).toBe(false)
    expect(validateEmbedLayout({ v: 1, extra: true, entries: [] }).ok).toBe(false)
    expect(
      validateEmbedLayout({
        v: 1,
        entries: [{ id: "e1", slot: "home", tabKey: "bad key!" }],
      }).ok,
    ).toBe(false)
    // Reserved ob* parameter smuggling
    expect(
      validateEmbedLayout({
        v: 1,
        entries: [
          {
            id: "e1",
            slot: "home",
            tabKey: "stock-pro:board",
            path: "/view?obthread=ses_secret",
          },
        ],
      }).ok,
    ).toBe(false)
    // threadId only allowed on chat slot
    expect(
      validateEmbedLayout({
        v: 1,
        entries: [
          {
            id: "e1",
            slot: "home",
            tabKey: "stock-pro:board",
            threadId: "ses_1",
          },
        ],
      }).ok,
    ).toBe(false)
    // Duplicate placement
    expect(
      validateEmbedLayout({
        v: 1,
        entries: [
          { id: "e1", slot: "home", tabKey: "stock-pro:board" },
          { id: "e2", slot: "home", tabKey: "stock-pro:board" },
        ],
      }).ok,
    ).toBe(false)
    // Home quota max 6
    expect(
      validateEmbedLayout({
        v: 1,
        entries: Array.from({ length: 7 }, (_, i) => ({
          id: `h${i}`,
          slot: "home",
          tabKey: `plug-${i}:main`,
        })),
      }).ok,
    ).toBe(false)
    // Chat global quota max 4
    expect(
      validateEmbedLayout({
        v: 1,
        entries: Array.from({ length: 5 }, (_, i) => ({
          id: `c${i}`,
          slot: "chat",
          tabKey: `plug-${i}:main`,
        })),
      }).ok,
    ).toBe(false)
    // Chat per-thread quota max 4
    expect(
      validateEmbedLayout({
        v: 1,
        entries: Array.from({ length: 5 }, (_, i) => ({
          id: `ct${i}`,
          slot: "chat",
          tabKey: `plug-${i}:main`,
          threadId: "ses_a",
        })),
      }).ok,
    ).toBe(false)
  })
})

describe("/api/plugins/embed-layout endpoint", () => {
  test("enforces cookie-only auth, CSRF, revision conflict (409), minimal SSE, rate limit, and DB cleanup", async () => {
    // 405 on unsupported method
    const del = makeRequest("DELETE")
    expect((await handlePlugins(del.req, del.url, db, user, hub))?.status).toBe(405)

    // Agent token rejected on GET and PUT
    const agentGet = makeRequest("GET")
    expect((await handlePlugins(agentGet.req, agentGet.url, db, user, hub, undefined, true))?.status).toBe(403)
    const authHeader = makeRequest("GET", undefined, { authorization: "Bearer tok" })
    expect((await handlePlugins(authHeader.req, authHeader.url, db, user, hub))?.status).toBe(403)
    const disabledUser = { ...user, disabled: true }
    expect((await handlePlugins(agentGet.req, agentGet.url, db, disabledUser, hub))?.status).toBe(403)

    // Initial GET returns empty layout + revision 0 + private no-store cache header
    const initial = makeRequest("GET")
    const initialRes = await handlePlugins(initial.req, initial.url, db, user, hub)
    expect(initialRes?.status).toBe(200)
    expect(initialRes?.headers.get("cache-control")).toBe("private, no-store")
    expect(await initialRes?.json()).toEqual({
      layout: defaultEmbedLayout(),
      revision: 0,
    })

    // Cross-origin PUT rejected by CSRF
    const badCsrf = makeRequest(
      "PUT",
      { layout: defaultEmbedLayout(), revision: 0 },
      { origin: "https://evil.example" },
    )
    expect((await handlePlugins(badCsrf.req, badCsrf.url, db, user, hub))?.status).toBe(403)

    // Valid PUT increments revision and emits minimal { revision } SSE without layout JSON
    const layout1 = {
      v: 1,
      dockEdge: "right",
      dockSize: "medium",
      entries: [{ id: "e1", slot: "home", tabKey: "stock-pro:board", size: "full" }],
    }
    const put1 = makeRequest("PUT", { layout: layout1, revision: 0 })
    const put1Res = await handlePlugins(put1.req, put1.url, db, user, hub)
    expect(put1Res?.status).toBe(200)
    expect(await put1Res?.json()).toMatchObject({ revision: 1, layout: layout1 })
    expect(events).toEqual([
      {
        userId: user.id,
        event: { type: "plugin-embed-layout.changed", properties: { revision: 1 } },
      },
    ])

    // Stale revision returns 409 conflict with current layout & revision
    const stalePut = makeRequest("PUT", { layout: defaultEmbedLayout(), revision: 0 })
    const staleRes = await handlePlugins(stalePut.req, stalePut.url, db, user, hub)
    expect(staleRes?.status).toBe(409)
    expect(await staleRes?.json()).toMatchObject({
      code: "conflict",
      revision: 1,
      layout: layout1,
    })

    // Verify resetDesktopState cleans up plugin_embed_layout:${user.id}
    expect(db.getSetting(embedLayoutSettingKey(user.id))).not.toBeNull()
    db.resetDesktopState(user.id)
    expect(db.getSetting(embedLayoutSettingKey(user.id))).toBeNull()

    // Save again and verify deleteUser cleans it up too
    const put2 = makeRequest("PUT", { layout: layout1, revision: 0 })
    expect((await handlePlugins(put2.req, put2.url, db, user, hub))?.status).toBe(200)
    expect(db.getSetting(embedLayoutSettingKey(user.id))).not.toBeNull()
    db.deleteUser(user.id)
    expect(db.getSetting(embedLayoutSettingKey(user.id))).toBeNull()
  })

  test("enforces per-user write rate limit (429)", async () => {
    const layout = defaultEmbedLayout()
    for (let i = 0; i < 60; i++) {
      const req = makeRequest("PUT", { layout, revision: i })
      const res = await handlePlugins(req.req, req.url, db, user, hub)
      expect(res?.status).toBe(200)
    }
    const over = makeRequest("PUT", { layout, revision: 60 })
    const overRes = await handlePlugins(over.req, over.url, db, user, hub)
    expect(overRes?.status).toBe(429)
  })
})
