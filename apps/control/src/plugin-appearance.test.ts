import { expect, test } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import example from "../../../examples/appearance/open-bot.plugin.json"
import { saveManagedPlugin } from "./pack-plugin-state"
import {
  changePluginName,
  composerNames,
  reconcilePluginNames,
} from "./plugin-names"
import { handlePlugins } from "./plugins"

function setup() {
  const db = openDatabase(":memory:")
  for (const userId of ["one", "two"])
    db.createInstalledPlugin({
      id: userId,
      userId,
      pluginId: example.id,
      version: example.version,
      manifest: JSON.stringify(example),
      enabled: true,
      readme: null,
      createdAt: 1,
      updatedAt: 1,
    })
  const events: string[] = []
  const hub = {
    emit: (id: string) => {
      events.push(id)
    },
  }
  async function request(
    body?: object,
    user = "one",
    agent = false,
    origin = "https://dashboard.test",
  ) {
    const url = new URL(
      body ? "/api/plugins/appearance" : "/api/plugins/installed?preview=1",
      "https://dashboard.test",
    )
    const req = new Request(
      url,
      body
        ? {
            method: "POST",
            headers: {
              origin,
              cookie: "s=session",
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
          }
        : {},
    )
    const res = await handlePlugins(
      req,
      url,
      db,
      { id: user } as User,
      hub,
      undefined,
      agent,
    )
    if (!res) throw Error("missing route")
    return { status: res.status, body: await res.json() }
  }
  async function read(user = "one") {
    return (await request(undefined, user)).body.appearance
  }
  return { db, events, read, request }
}
test("a human can apply a reviewed pack, change individual slots, reset and undo atomically", async () => {
  const { db, events, request, read } = setup()
  try {
    const initial = await read()
    expect(initial.selection).toEqual({})
    const body = {
      action: "apply",
      pack: "night-garden:garden",
      expected: initial.version,
    }
    expect((await request(body, "one", true)).status).toBe(403)
    expect(
      (await request(body, "one", false, "https://foreign.test")).status,
    ).toBe(403)
    expect((await request({ ...body, pack: "missing:pack" })).status).toBe(409)
    expect(events).toEqual([])
    const res = await request(body)
    expect(res.status).toBe(200)
    const current = await read()
    expect(res.body).toEqual(current)
    expect(current.selection.chat).toBe("night-garden:cat")
    expect(current.audioEnabled).toBe(false)
    expect(current.selection.theme).toBe("night-garden:fern")
    expect((await read("two")).selection).toEqual({})
    expect((await request(body)).status).toBe(409)
    const set = {
      action: "set",
      selection: { ...current.selection, chat: "night-garden:paper" },
      audioEnabled: true,
      expected: current.version,
    }
    expect(
      (
        await request({
          ...set,
          selection: { theme: "night-garden:fern", tokens: "other:fake" },
        })
      ).status,
    ).toBe(409)
    expect(
      (await request({ ...set, selection: { chat: ["night-garden:cat"] } }))
        .status,
    ).toBe(400)
    expect((await request(set)).status).toBe(200)
    const updated = await read()
    expect(updated.audioEnabled).toBe(true)
    expect(updated.selection.chat).toBe("night-garden:paper")
    expect(
      (
        await request({
          action: "undo",
          undoId: current.undoId,
          expected: updated.version,
        })
      ).status,
    ).toBe(409)
    const reset = await request({ action: "reset", expected: updated.version })
    expect(reset.body.selection).toEqual({})
    expect(reset.body.audioEnabled).toBe(false)
    const undo = await request({
      action: "undo",
      undoId: reset.body.undoId,
      expected: reset.body.version,
    })
    expect(undo.body.selection).toEqual(updated.selection)
    expect(undo.body.audioEnabled).toBe(true)
    expect(undo.body.undoId).toBeUndefined()
    expect(events).toEqual(["one", "one", "one", "one"])
  } finally {
    db.close()
  }
})
test("pack undo restores palette ownership and refuses later edits, disabled or replaced revisions", async () => {
  const { db, read, request } = setup()
  try {
    const apply = async () =>
      request({
        action: "apply",
        pack: "night-garden:garden",
        expected: (await read()).version,
      })
    let state = (await apply()).body
    expect(
      (
        await request({
          action: "undo",
          undoId: state.undoId,
          expected: state.version,
        })
      ).status,
    ).toBe(200)
    expect(composerNames(db, "one")[0]?.source).toBe("automatic")
    state = (await apply()).body
    changePluginName(
      db,
      "one",
      false,
      { action: "reset", key: "theme", expected: state.selection.theme },
      () => {},
    )
    expect((await read()).undoId).toBeUndefined()
    expect(
      (
        await request({
          action: "undo",
          undoId: state.undoId,
          expected: state.version,
        })
      ).status,
    ).toBe(409)
    state = (await apply()).body
    db.updateInstalledPlugin("one", example.id, {
      version: example.version,
      readme: null,
      manifest: JSON.stringify(example),
    })
    expect((await read()).selection.chat).toBeUndefined()
    expect((await read()).undoId).toBeUndefined()
    expect(
      (
        await request({
          action: "apply",
          pack: "night-garden:garden",
          expected: state.version,
        })
      ).status,
    ).toBe(409)
    await apply()
    db.setInstalledPluginEnabled("one", example.id, false)
    reconcilePluginNames(db, "one")
    expect((await read()).selection).toEqual({})
    db.setInstalledPluginEnabled("one", example.id, true)
    expect((await read()).selection).toEqual({})
  } finally {
    db.close()
  }
})

for (const cleanup of ["resetDesktopState", "deleteUser"] as const) {
  test(`${cleanup} clears appearance and undo history for only that account`, async () => {
    const { db, read, request } = setup()
    try {
      for (const user of ["one", "two"]) {
        const response = await request(
          {
            action: "set",
            selection: { sounds: "night-garden:chime" },
            audioEnabled: true,
            expected: (await read(user)).version,
          },
          user,
        )
        expect(response.status).toBe(200)
        expect(response.body.undoId).toBeTruthy()
      }
      const other = await read("two")
      expect(db.getSetting("plugin_appearance:one")).toBeTruthy()
      db[cleanup]("one")
      expect(db.getSetting("plugin_appearance:one")).toBeNull()
      expect(await read("two")).toEqual(other)
    } finally {
      db.close()
    }
  })
}

test("a released pack cannot block other styles or return through appearance undo", async () => {
  const { db, read, request } = setup()
  try {
    db.createInstalledPlugin({
      id: "other-install",
      userId: "one",
      pluginId: "other",
      version: example.version,
      enabled: true,
      readme: null,
      manifest: JSON.stringify({ ...example, id: "other" }),
      createdAt: 1,
      updatedAt: 1,
    })
    const edit = async (body: object) => {
      const result = await request({
        ...body,
        expected: (await read()).version,
      })
      expect(result.status).toBe(200)
      return result.body
    }
    const legacy = () =>
      composerNames(db, "one").find((item) => item.kind === "theme")?.name
    const release = async () => {
      await edit({ action: "apply", pack: "night-garden:garden" })
      saveManagedPlugin(db, "one", example.id, {})
      expect(legacy()).toBe("night-garden:fern")
      expect((await read()).selection).toEqual({})
    }
    await release()
    const selection = { chat: "other:paper" }
    expect(
      (await edit({ action: "set", selection, audioEnabled: false })).selection,
    ).toEqual(selection)
    expect(legacy()).toBe("night-garden:fern")
    const reset = await edit({ action: "reset" })
    expect(legacy()).toBe("default")
    expect(
      (await edit({ action: "undo", undoId: reset.undoId })).selection,
    ).toEqual(selection)
    expect(legacy()).toBe("default")
    saveManagedPlugin(db, "one", example.id, null)
    await release()
    const other = await edit({ action: "apply", pack: "other:garden" })
    expect(legacy()).toBe("other:fern")
    expect(
      (await edit({ action: "undo", undoId: other.undoId })).selection,
    ).toEqual({})
    expect(legacy()).toBe("default")
  } finally {
    db.close()
  }
})
