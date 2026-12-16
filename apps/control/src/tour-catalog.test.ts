import { expect, test } from "bun:test"
import { type InstalledPlugin, openDatabase, type User } from "@open-bot/db"
import manifest from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { parseTour, type Tour } from "../../../packages/plugin-kit/src/tours"
import { tourCatalog } from "./tour-catalog"
import { handleTours } from "./tours"

const personal = { admin: false, team: false, locked: false }
const plugin = (pluginId: string, enabled = true) =>
  ({ pluginId, enabled, manifest }) as unknown as InstalledPlugin

test("each advertised target drafts a valid personal guide, including namespaced plugins", () => {
  for (const access of [
    personal,
    { admin: true, team: true, locked: false },
    { admin: false, team: true, locked: true },
  ]) {
    const map = tourCatalog(access, [
      plugin("stock-dashboard"),
      plugin("other"),
      plugin("off", false),
    ])
    const validate = (raw: unknown) =>
      map.check(parseTour(raw, "personal", undefined, [], map.registered))
    for (const { id } of map.rows)
      expect(validate(map.draft([id])).steps.length).toBeGreaterThan(0)
    const stock = map.draft(["plugin.other.stock.add"])
    expect(stock.steps.map((s) => s.target)).toEqual([
      "stock.name",
      "stock.quantity",
      "stock.add",
    ])
    expect(stock.steps.every((s) => s.page === "/other:stock")).toBe(true)
    expect(stock.steps.at(-1)?.advance).toBe("next")
    expect(() => map.draft(["plugin.off.stock.name"])).toThrow()
    for (const patch of [
      { page: "/chat" },
      { target: "#password" },
      { page: "/other:stock?obpath=%2Fadmin" },
      { callback: "save" },
      { sample: "add" },
    ]) {
      expect(() =>
        validate({ ...stock, steps: [{ ...stock.steps[0], ...patch }] }),
      ).toThrow()
    }
  }
})

test("requires a playable prerequisite chain on both layouts and after navigation", () => {
  const map = tourCatalog(personal, [])
  const guide = map.draft(["skill.save"])
  expect(
    map
      .draft([
        "job.new",
        "job.form",
        "job.message",
        "job.cron",
        "job.create",
        "job.list",
      ])
      .steps.filter((s) => s.target === "job.new"),
  ).toHaveLength(1)
  const validate = (steps: Tour["steps"]) =>
    map.check(
      parseTour({ ...guide, steps }, "personal", undefined, [], map.registered),
    )
  expect(guide.steps.map((s) => s.target)).toEqual([
    "skill.new",
    "skill.name",
    "skill.description",
    "skill.instructions",
    "skill.save",
  ])
  expect(() =>
    validate([{ ...guide.steps[0], when: "mobile" }, ...guide.steps.slice(1)]),
  ).toThrow("skill.new")
  expect(() =>
    validate([
      ...guide.steps.slice(0, -1),
      { ...guide.steps.at(-1)!, advance: "click" },
    ]),
  ).toThrow()
  expect(() => validate(map.draft(["job.cron", "job.once"]).steps)).toThrow(
    "schedule type",
  )
  expect(() =>
    validate([
      {
        ...guide.steps[0],
        page: "/chat",
        target: "chat.tools",
        advance: "event",
      },
    ]),
  ).toThrow()
  expect(
    validate(
      map.draft(["skill.name", "chat.write", "skill.name"]).steps,
    ).steps.filter((s) => s.target === "skill.new"),
  ).toHaveLength(2)
})

test("authorization changes remove saved and pack lessons and block agent validation", async () => {
  const db = openDatabase(":memory:")
  const user: User = {
    id: "alice",
    role: "user",
    email: "a@example.org",
    createdAt: 1,
    disabled: false,
    passwordHash: "",
    mustChangePassword: false,
  }
  db.createUser(user)
  const url = new URL("http://localhost/api/tours")
  const call = (body?: object, agent = true) =>
    handleTours(
      new Request(
        url,
        body ? { method: "POST", body: JSON.stringify(body) } : {},
      ),
      url,
      db,
      user,
      agent,
    )
  const tour = tourCatalog(personal, []).draft(["chat.model"])
  expect((await call({ op: "create", tour })).ok).toBe(true)
  db.setSetting("pack_tours:alice", JSON.stringify([parseTour(tour, "org")]))
  db.setSetting(
    "team_config",
    JSON.stringify({ mode: "team", lockModelPicker: true }),
  )
  for (const agent of [true, false]) {
    expect(await (await call(undefined, agent)).text()).not.toContain(
      "chat.model",
    )
    expect((await call({ op: "validate", tour }, agent)).status).toBe(400)
  }
  db.setSetting(
    "team_config",
    JSON.stringify({ mode: "team", lockModelPicker: false }),
  )
  const catalog = await (await call()).json()
  expect(
    catalog.tours.filter((t: Tour) => t.id.endsWith(tour.id)),
  ).toHaveLength(2)
  expect(catalog.names).not.toContain("team.mode")
  expect(catalog.names).not.toContain("providers.search")
  expect((await (await call(undefined, false)).json()).pluginControls).toEqual(
    {},
  )
})

test("dashboard catalog exposes enabled plugin prerequisite metadata without disabled plugins", async () => {
  const db = openDatabase(":memory:")
  const user: User = {
    id: "alice",
    role: "user",
    email: "a@example.org",
    createdAt: 1,
    disabled: false,
    passwordHash: "",
    mustChangePassword: false,
  }
  db.createUser(user)
  const raw = JSON.stringify(manifest)
  db.createInstalledPlugin({
    id: "p1",
    userId: "alice",
    pluginId: "stock-dashboard",
    version: "1.0.0",
    source: "local",
    manifest: raw,
    readme: null,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  db.createInstalledPlugin({
    id: "p2",
    userId: "alice",
    pluginId: "disabled-stock",
    version: "1.0.0",
    source: "local",
    manifest: raw,
    readme: null,
    enabled: false,
    createdAt: 1,
    updatedAt: 1,
  })
  const url = new URL("http://localhost/api/tours")
  const catalog = await (
    await handleTours(new Request(url), url, db, user, false)
  ).json()
  expect(
    catalog.pluginControls["plugin.stock-dashboard.stock.add"],
  ).toMatchObject({
    action: "click",
    risk: "write",
    requires: [
      "plugin.stock-dashboard.stock.name",
      "plugin.stock-dashboard.stock.quantity",
    ],
  })
  expect(
    catalog.pluginControls["plugin.disabled-stock.stock.add"],
  ).toBeUndefined()
})
