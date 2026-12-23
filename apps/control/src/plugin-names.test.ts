import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import stock from "../../../examples/stock-dashboard/open-bot.plugin.json"
import { inspectPluginNames, reconcilePluginNames } from "./plugin-names"
import { handlePlugins } from "./plugins"
import { pluginMentionBindings } from "./references"

function install(db: Db, pluginId: string, createdAt: number, name = "notes") {
  db.createInstalledPlugin({
    id: `install-${pluginId}`,
    userId: "u",
    pluginId,
    version: "1.0.0",
    manifest: JSON.stringify({
      dashboard: { pages: { entry: "server" }, mentions: [{ section: name }] },
      textbox: {
        commands: [
          { command: `/${name}`, title: "Save", template: "Save {input}" },
        ],
      },
    }),
    enabled: true,
    readme: null,
    createdAt,
    updatedAt: createdAt,
  })
}

function installShell(db: Db, pluginId: string, createdAt: number, count = 1) {
  install(db, pluginId, createdAt)
  db.updateInstalledPlugin("u", pluginId, {
    version: "1.0.1",
    readme: null,
    manifest: JSON.stringify({
      dashboard: {
        ...stock.dashboard,
        fileHandlers: undefined,
        commands: Array.from({ length: count }, (_, i) => ({
          ...stock.dashboard.commands[0],
          id: `notes-${i}`,
        })),
      },
    }),
  })
  reconcilePluginNames(db, "u")
}

function client(db: Db, agent = true, userId = "u") {
  const events: string[] = []
  const hub = {
    emit: (user: string, event: { type: string }) => {
      events.push(`${user}:${event.type}`)
    },
  }
  async function send(path: string, body?: object) {
    const url = new URL(`/api/plugins/${path}`, "http://test")
    const req = new Request(
      url,
      body ? { method: "POST", body: JSON.stringify(body) } : {},
    )
    const res = await handlePlugins(
      req,
      url,
      db,
      { id: userId } as User,
      hub,
      undefined,
      agent,
    )
    if (!res) throw new Error("Missing plugin route")
    return { status: res.status, data: await res.json() }
  }
  return { events, send, edit: (body: object) => send("overrides", body) }
}

test("file preferences are independent, reversible and limited to available viewers", async () => {
  const db = openDatabase(":memory:")
  for (const id of ["one", "two"]) {
    install(db, id, 1)
    const dashboard = {
      ...stock.dashboard,
      fileHandlers: [
        { command: "inventory", mode: "open", extensions: [".csv", ".txt"] },
        { command: "inventory", mode: "send", extensions: [".pdf"] },
      ],
    }
    db.updateInstalledPlugin("u", id, {
      version: stock.version,
      readme: null,
      manifest: JSON.stringify({ ...stock, id, dashboard }),
    })
  }
  reconcilePluginNames(db, "u")
  const agent = client(db)
  const defaults = async () => (await agent.send("installed")).data.fileDefaults
  const alias = "one:inventory"
  const csv = { key: "file:.csv", expected: "default", alias, action: "set" }
  expect(
    inspectPluginNames(db, "u").conflicts.filter((x) => x.kind === "file"),
  ).toHaveLength(2)
  expect(
    (await agent.edit({ ...csv, action: "preview" })).data.after.name,
  ).toBe(alias)
  expect((await defaults())[0].name).toBe("default")
  expect((await agent.edit({ ...csv, key: "file:.pdf" })).status).toBe(409)
  const result = await agent.edit(csv)
  expect(result.data.verified).toBe(true)
  expect(
    (await client(db, false).edit({ ...csv, key: "file:.txt" })).data.verified,
  ).toBe(true)
  expect(await defaults()).toMatchObject([{ name: alias }, { name: alias }])
  expect(
    (
      await agent.edit({
        ...csv,
        key: "file:.txt",
        expected: alias,
        alias: "two:inventory",
      })
    ).status,
  ).toBe(403)
  expect(
    (await agent.edit({ action: "undo", undoId: result.data.undoId })).data
      .after.name,
  ).toBe("default")
  db.setInstalledPluginEnabled("u", "one", false)
  reconcilePluginNames(db, "u")
  expect(await defaults()).toMatchObject([
    { name: "default" },
    { name: "default" },
  ])
  expect((await agent.edit(csv)).status).toBe(409)
  db.deleteInstalledPlugin("u", "two")
  reconcilePluginNames(db, "u")
  expect(await defaults()).toEqual([])
})

test("workspace pin and layout are reversible and follow enabled commands", async () => {
  const db = openDatabase(":memory:")
  install(db, stock.id, 1)
  db.updateInstalledPlugin("u", stock.id, {
    version: stock.version,
    readme: null,
    manifest: JSON.stringify(stock),
  })
  reconcilePluginNames(db, "u")
  const agent = client(db)
  const state = async () => (await agent.send("installed")).data
  expect((await state()).dock.choices).toContain("stock-dashboard:notes")
  const pin = {
    key: "dock",
    expected: "default",
    alias: "stock-dashboard:notes",
  }
  expect(
    (await agent.edit({ ...pin, action: "preview" })).data.after.name,
  ).toBe(pin.alias)
  expect((await state()).dock.name).toBe("default")
  expect(
    (
      await agent.edit({
        ...pin,
        action: "set",
        alias: "stock-dashboard:unknown",
      })
    ).status,
  ).toBe(409)
  expect((await agent.edit({ ...pin, action: "set" })).data.verified).toBe(true)
  const change = {
    key: "layout",
    expected: "right-40",
    alias: "left-30",
    action: "set",
  }
  const edit = await agent.edit(change)
  expect((await state()).layout.name).toBe("left-30")
  expect(
    (await agent.edit({ action: "undo", undoId: edit.data.undoId })).data.after
      .name,
  ).toBe("right-40")
  await client(db, false).edit(change)
  expect(
    (await agent.edit({ ...change, expected: "left-30", alias: "left-50" }))
      .status,
  ).toBe(403)
  const notice = {
    pluginId: stock.id,
    title: "Stock",
    tag: "sync",
    progress: 42,
    command: "inventory",
  }
  expect((await agent.send("notice", notice)).status).toBe(200)
  for (const patch of [
    { progress: 101 },
    { progress: 1.5 },
    { tag: "bad tag" },
    { command: "notes" },
    { command: "absent" },
  ]) {
    expect((await agent.send("notice", { ...notice, ...patch })).status).toBe(
      400,
    )
  }
  expect(agent.events.filter((e) => e === "u:plugin.notice")).toHaveLength(1)
  db.setInstalledPluginEnabled("u", stock.id, false)
  reconcilePluginNames(db, "u")
  expect((await state()).dock).toBeUndefined()
  expect((await state()).layout).toBeUndefined()
})

test("duplicate keyboard shortcuts stay distinct through edits, exhaustion and release", async () => {
  const db = openDatabase(":memory:")
  installShell(db, "first", 1)
  installShell(db, "second", 2)
  const agent = client(db)
  const keyboard = () =>
    inspectPluginNames(db, "u").names.filter((item) => item.kind === "keyboard")
  const [a, b] = keyboard()
  expect(a.name).toBe("Alt+Shift+N")
  expect(b.name).toBe("Alt+Shift+O")
  const request = { action: "set", key: b.key, expected: b.name }
  expect((await agent.edit({ ...request, alias: a.name })).status).toBe(409)
  expect(
    (await agent.edit({ ...request, alias: "Alt+Shift+X" })).data.verified,
  ).toBe(true)
  installShell(db, "third", 3, 16)
  installShell(db, "fourth", 4, 16)
  installShell(db, "fifth", 5, 3)
  expect(keyboard()[1].name).toBe("Alt+Shift+X")
  expect(
    new Set(
      keyboard()
        .map((k) => k.name)
        .filter(Boolean),
    ).size,
  ).toBe(36)
  expect(keyboard().at(-1)?.name).toBe("")
  db.setInstalledPluginEnabled("u", "first", false)
  reconcilePluginNames(db, "u")
  expect(keyboard().at(-1)?.name).toBe("Alt+Shift+N")
})

test("theme selection is scoped, reversible, and falls back when its plugin is paused", async () => {
  const db = openDatabase(":memory:")
  installShell(db, "first", 1)
  installShell(db, "second", 2)
  const agent = client(db)
  const theme = async () => (await agent.send("installed")).data.theme
  expect((await theme()).name).toBe("default")
  const change = {
    action: "set",
    key: "theme",
    expected: "default",
    alias: "second:forest",
  }
  expect(
    (await agent.edit({ ...change, alias: "missing:forest" })).status,
  ).toBe(409)
  const commit = await agent.edit(change)
  expect((await theme()).name).toBe("second:forest")
  expect(
    (await agent.edit({ action: "undo", undoId: commit.data.undoId })).data
      .after.name,
  ).toBe("default")
  await client(db, false).edit(change)
  expect(
    (
      await agent.edit({
        ...change,
        expected: change.alias,
        alias: "first:forest",
      })
    ).status,
  ).toBe(403)
  db.setInstalledPluginEnabled("u", "second", false)
  reconcilePluginNames(db, "u")
  expect((await theme()).name).toBe("default")
  expect((await theme()).choices).toEqual(["default", "first:forest"])
})

test("agent preview and commit converge with the picker, survive reopen, then undo once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-names-"))
  try {
    const path = join(dir, "state.sqlite")
    const db = openDatabase(path)
    install(db, "original", 1)
    install(db, "quick-notes", 2)
    reconcilePluginNames(db, "u")
    const agent = client(db)
    const { conflicts } = (await agent.send("conflicts")).data
    expect(conflicts).toMatchObject([
      { kind: "mention", name: "quick-notes", owner: "original" },
      { kind: "command", name: "quick-notes", owner: "original" },
    ])
    const change = {
      key: conflicts[0].key,
      expected: "quick-notes",
      alias: "memo",
    }
    const preview = await agent.edit({ action: "preview", ...change })
    expect(preview.data.after.name).toBe("memo")
    expect(inspectPluginNames(db, "u").history).toEqual([])
    expect(agent.events).toEqual([])
    const edit = await agent.edit({ action: "set", ...change })
    expect(edit.data.verified).toBe(true)
    expect((await agent.edit({ action: "set", ...change })).status).toBe(409)
    expect(agent.events).toEqual(["u:plugins.changed"])
    const installed = (await agent.send("installed")).data.plugins[1]
    expect(installed.shortcuts[0].name).toBe("memo")
    expect(installed.manifest.dashboard.mentions[0].section).toBe("notes")
    const reopened = openDatabase(path)
    expect(pluginMentionBindings(reopened, "u")[1]?.section).toBe("memo")
    const undo = { action: "undo", undoId: edit.data.undoId }
    expect((await client(reopened, true, "other").edit(undo)).status).toBe(409)
    expect((await client(reopened, false).edit(undo)).data.after.name).toBe(
      "quick-notes",
    )
    expect((await agent.edit(undo)).status).toBe(409)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a shortcut cannot replace built-ins, other bindings or a user's preference", async () => {
  const db = openDatabase(":memory:")
  install(db, "original", 1)
  install(db, "quick-notes", 2)
  const { key, name: expected } = inspectPluginNames(db, "u").conflicts[0]
  const agent = client(db)
  for (const alias of [
    "plugins",
    "skill",
    "constructor",
    "not valid",
    "@memo",
  ]) {
    expect(
      (await agent.edit({ action: "set", key, expected, alias })).status,
    ).toBe(400)
  }
  expect(
    (await agent.edit({ action: "set", key, expected, alias: "notes" })).status,
  ).toBe(409)
  await client(db, false).edit({ action: "set", key, expected, alias: "mine" })
  expect(
    (await agent.edit({ action: "reset", key, expected: "mine" })).status,
  ).toBe(403)
  db.setInstalledPluginEnabled("u", "quick-notes", false)
  install(db, "third", 3, "mine")
  reconcilePluginNames(db, "u")
  db.setInstalledPluginEnabled("u", "quick-notes", true)
  expect(pluginMentionBindings(db, "u").map((b) => b.section)).toEqual([
    "notes",
    "mine",
    "mine-third",
  ])
  expect(agent.events).toEqual([])
})

test("undo cannot displace a later install and becomes available again after removal", async () => {
  const db = openDatabase(":memory:")
  install(db, "original", 1)
  const agent = client(db)
  const { key, name: expected } = inspectPluginNames(db, "u").names[0]
  const change = await agent.edit({
    action: "set",
    key,
    expected,
    alias: "other",
  })
  const undo = { action: "undo", undoId: change.data.undoId }
  install(db, "newcomer", 2)
  reconcilePluginNames(db, "u")
  const blocked = await agent.edit(undo)
  expect(blocked.status).toBe(409)
  expect(inspectPluginNames(db, "u").names[0].undoId).toBeUndefined()
  const preview = await agent.edit({
    action: "preview",
    key,
    expected: "other",
    alias: blocked.data.suggestion,
  })
  expect(preview.data.after.name).toBe("notes-original")
  expect(pluginMentionBindings(db, "u").map((b) => b.section)).toEqual([
    "other",
    "notes",
  ])
  db.deleteInstalledPlugin("u", "newcomer")
  reconcilePluginNames(db, "u")
  expect((await agent.edit(undo)).data.after.name).toBe("notes")
})

test("reserve natural names first, keep overrides through reorder and prune on removal", async () => {
  const db = openDatabase(":memory:")
  install(db, "original", 1)
  install(db, "quick-notes", 2)
  install(db, "third", 3, "quick-notes")
  reconcilePluginNames(db, "u")
  const { key, name: expected } = inspectPluginNames(db, "u").conflicts[1]
  expect(expected).toBe("quick-notes-2")
  const agent = client(db)
  expect(
    (await agent.edit({ action: "set", key, expected, alias: "save" })).status,
  ).toBe(200)
  db.updateInstalledPlugin("u", "quick-notes", {
    version: "2.0.0",
    readme: null,
    manifest: JSON.stringify({
      textbox: { commands: [{ command: "new" }, { command: "notes" }] },
    }),
  })
  reconcilePluginNames(db, "u")
  expect(
    inspectPluginNames(db, "u").names.find((n) => n.key === key),
  ).toMatchObject({ name: "save", index: 1 })
  expect(
    (await agent.edit({ action: "reset", key, expected: "save" })).data.after
      .name,
  ).toBe("quick-notes-2")
  db.deleteInstalledPlugin("u", "quick-notes")
  reconcilePluginNames(db, "u")
  expect(inspectPluginNames(db, "u").history).toEqual([])
})

test("native-only commands reserve keyboard and dock names alongside ordinary shortcuts", () => {
  const db = openDatabase(":memory:")
  installShell(db,"first",1)
  install(db,"second",2)
  db.updateInstalledPlugin("u","second",{
    version:"1.0.1",readme:null,
    manifest:JSON.stringify({
      compatibility:{minApiVersion:"1.7.0"},
      permissions:{dashboardActions:["open.chat"]},
      dashboard:{
        pages:stock.dashboard.pages,tabs:stock.dashboard.tabs,
        nativeCommands:[{id:"jump",action:"open.chat",shortcut:"Alt+Shift+N"}],
        contributions:[{slot:"workspace.dock",command:"jump"}],
      },
    }),
  })
  reconcilePluginNames(db,"u")
  const rows = inspectPluginNames(db,"u").names
  expect(rows.find(r=>r.kind==="keyboard" && r.pluginId==="second")).toMatchObject({index:0,name:"Alt+Shift+J"})
  expect(rows.find(r=>r.kind==="dock")?.choices).toContain("second:jump")
  db.setInstalledPluginEnabled("u","second",false)
  reconcilePluginNames(db,"u")
  expect(inspectPluginNames(db,"u").names.find(r=>r.kind==="dock")?.choices ?? []).not.toContain("second:jump")
})
