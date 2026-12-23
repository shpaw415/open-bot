import { afterEach, expect, test } from "bun:test"
import { openDatabase } from "@open-bot/db"
import {
  SHARED_VIKING_ROOT_KEY_SETTING,
  type SharedVikingUpstream,
  vikingEmployeeUserId,
} from "../viking-target"
import { account, personalMemory } from "./event-test-support"
import type { Assignment } from "./protocol"
import { teamNotes } from "./team-memory"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function fixture(deployment: "external" | "managed" = "external") {
  const db = openDatabase(":memory:")
  cleanup.push(() => db.close())
  const { sessionTokenHash } = account(db, "alice")
  personalMemory(db)
  const state = {
    live: true,
    calls: [] as Request[],
    bootstrap: () => {},
    respond: () => Response.json({ status: "ok", result: "approved" }),
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      state.calls.push(
        new Request(req.url, { headers: new Headers(req.headers) }),
      )
      if (new URL(req.url).pathname.startsWith("/api/v1/admin/")) {
        state.bootstrap()
        return Response.json({ status: "ok" })
      }
      return state.respond()
    },
  })
  cleanup.push(() => server.stop(true))
  const service: SharedVikingUpstream = {
    deployment,
    baseUrl: server.url.origin,
    rootKey: "fixture-secret",
    authMode: "trusted",
  }
  db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, service.rootKey)
  db.setSetting(
    "team_config",
    JSON.stringify({
      mode: "team",
      sharedViking: {
        enabled: true,
        deployment,
        ...(deployment === "external"
          ? {
              externalUrl: service.baseUrl,
              externalRootKey: service.rootKey,
              externalAuthMode: "trusted",
            }
          : {}),
      },
    }),
  )
  db.createVikingProject({
    id: "design",
    slug: "alpha",
    name: "Design",
    accountId: "proj_alpha",
    description: "",
    visibility: "restricted",
    createdBy: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  })
  db.setVikingProjectMember({
    projectId: "design",
    userId: "alice",
    role: "editor",
    addedAt: 1,
    addedBy: null,
  })
  const row: Assignment = {
    generation: "launch",
    owner: "alice",
    workload: "alice",
    region: "east",
    node: "a",
    pinnedNode: "a",
    kind: "desktop",
    revision: 0,
    observed: "pending",
    desired: "running",
    memoryMiB: 4608,
    cpuMillis: 2500,
    diskMiB: 500,
    volumes: ["home", "tools"],
    teamStorage: {
      memoryMode: deployment,
      personalMemory: null,
      home: "home",
      usrLocal: "tools",
      projects: [
        { projectId: "design", volume: "ob-proj-alpha", readOnly: false },
      ],
    },
  }
  const controller = new AbortController()
  const open = (hash = sessionTokenHash, upstream = () => service) =>
    teamNotes(
      db,
      row,
      { sessionTokenHash: hash, upstream, ready: () => {} },
      () => state.live,
      controller.signal,
    )
  const notes = open()
  const read = () => notes.read("design", "brief")
  return { db, state, notes, read, service, controller, open }
}

test("project notes use only the approved account and the current dashboard session", async () => {
  const { db, state, notes, read, open } = fixture()
  expect(() => open(account(db, "bob").sessionTokenHash)).toThrow("unavailable")
  db.createSession({
    id: "expired",
    userId: "alice",
    tokenHash: "old",
    expiresAt: Date.now() - 1,
  })
  expect(() => open("old")).toThrow("unavailable")
  expect(() =>
    open(undefined, () => {
      throw Error("fixture-secret")
    }),
  ).toThrow(/^Desktop supervisor unavailable$/)
  for (const name of [
    "",
    "../private",
    "skills/index",
    "x.md",
    "%2f",
    "a".repeat(64),
  ])
    await expect(notes.read("design", name)).rejects.toThrow("unavailable")
  await expect(notes.read("other", "brief")).rejects.toThrow("unavailable")
  await expect(
    notes.create("design", "brief", "💬".repeat(2050)),
  ).rejects.toThrow("unavailable")
  await expect(notes.create("design", "brief", "\ud800")).rejects.toThrow(
    "unavailable",
  )
  expect(state.calls).toHaveLength(0)
  expect(await read()).toBe("approved")
  const request = state.calls.at(-1)
  if (!request) throw Error("Missing request")
  expect(new URL(request.url).searchParams.get("uri")).toBe(
    "viking://resources/ob-team-note-brief.md",
  )
  expect(request.headers.get("x-openviking-account")).toBe("proj_alpha")
  expect(request.headers.get("x-openviking-user")).toBe(
    vikingEmployeeUserId("alice"),
  )
  const before = state.calls.length
  db.deleteSession("alice")
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.calls).toHaveLength(before)
})

test("identity setup and late results are fenced on withdrawal", async () => {
  const { state, read } = fixture()
  state.bootstrap = () => {
    state.live = false
  }
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.calls).toHaveLength(1)
  state.live = true
  state.bootstrap = () => {}
  state.respond = () => {
    state.live = false
    return Response.json({ status: "ok", result: "private" })
  }
  await expect(read()).rejects.toThrow("unavailable")
  expect(state.live).toBe(false)
})

test("membership, deployment, endpoint, credentials and lifetime remain pinned", async () => {
  for (const revoke of [
    ({ db }: ReturnType<typeof fixture>) =>
      db.removeVikingProjectMember("design", "alice"),
    ({ db }: ReturnType<typeof fixture>) =>
      db.setSetting("team_config", '{"mode":"personal"}'),
    ({ db }: ReturnType<typeof fixture>) =>
      db.setSetting(SHARED_VIKING_ROOT_KEY_SETTING, "new"),
    ({ service }: ReturnType<typeof fixture>) => {
      service.baseUrl = "http://127.0.0.1:1"
    },
    ({ controller }: ReturnType<typeof fixture>) => controller.abort(),
  ]) {
    const f = fixture("managed")
    expect(await f.read()).toBe("approved")
    const before = f.state.calls.length
    revoke(f)
    await expect(f.read()).rejects.toThrow("unavailable")
    expect(f.state.calls).toHaveLength(before)
  }
})

test("bound replies, refuse redirects and require an exact creation receipt", async () => {
  const { state, service, notes, read } = fixture()
  await read()
  for (const respond of [
    () => Response.redirect(`${service.baseUrl}/unexpected`),
    () => Response.json({ status: "ok", result: "x".repeat(8193) }),
    () =>
      Response.json({ status: "ok", result: "x", padding: "x".repeat(65536) }),
    () => Response.json({ status: "ok", result: service.rootKey }),
    () => Response.json({ status: "error", result: "denied" }),
    () => Response.json({ status: "ok", result: [] }),
    () => Response.json({ status: "ok", result: "\ud800" }),
    () =>
      new Response(
        Buffer.concat([
          Buffer.from('{"status":"ok","result":"'),
          Buffer.from([0xff]),
          Buffer.from('"}'),
        ]),
      ),
  ]) {
    const before = state.calls.length
    state.respond = respond
    await expect(read()).rejects.toThrow("unavailable")
    expect(state.calls).toHaveLength(before + 1)
  }
  state.respond = () =>
    Response.json({
      status: "ok",
      result: { uri: "viking://resources/other.md" },
    })
  await expect(notes.create("design", "brief", "note")).rejects.toThrow(
    "unavailable",
  )
})
