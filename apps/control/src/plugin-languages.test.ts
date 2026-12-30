import { expect, test } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import example from "../../../examples/dashboard-language/open-bot.plugin.json"
import { instanceLanguage } from "./language"
import { saveManagedPlugin } from "./pack-plugin-state"
import { handlePlugins } from "./plugins"

function setup() {
  const db = openDatabase(":memory:")
  const events: string[] = []
  const hub = {
    emit(id: string, event: { type: string }) {
      events.push(id + ":" + event.type)
    },
  }
  const url = new URL("https://dashboard.test/api/plugins/language")
  async function request(
    body?: object,
    account = "one",
    agent = false,
    origin = url.origin,
  ) {
    const req = new Request(url, {
      method: body ? "PUT" : "GET",
      headers: {
        origin,
        cookie: "session=yes",
        "content-type": "application/json",
      },
      ...(body && { body: JSON.stringify(body) }),
    })
    const res = await handlePlugins(
      req,
      url,
      db,
      { id: account } as User,
      hub,
      undefined,
      agent,
    )
    if (!res) throw Error("No response")
    return {
      status: res.status,
      body: await res.json(),
      cache: res.headers.get("cache-control"),
    }
  }
  function install(userId: string, pluginId = example.id) {
    db.createInstalledPlugin({
      id: userId + pluginId,
      userId,
      pluginId,
      version: example.version,
      enabled: true,
      manifest: JSON.stringify({ ...example, id: pluginId }),
      readme: null,
      createdAt: 1,
      updatedAt: 1,
    })
  }
  install("one")
  install("two")
  return { db, request, events, install }
}

test("translations are optional and account-, provider- and revision-specific", async () => {
  const { db, request, events, install } = setup()
  try {
    install("one", "another")
    const initial = await request()
    expect(initial.cache).toBe("private, no-store")
    expect(initial.body.language).toBeNull()
    expect(initial.body.options).toHaveLength(2)
    const selection = initial.body.options.find(
      (o: { pluginId: string }) => o.pluginId === example.id,
    ).id
    expect((await request({ selection }, "two")).status).toBe(409)
    expect((await request({ selection, messages: {} })).status).toBe(400)
    expect((await request({ selection }, "one", true)).status).toBe(403)
    expect((await request(undefined, "one", true)).status).toBe(403)
    expect(
      (await request({ selection }, "one", false, "https://other.test")).status,
    ).toBe(403)
    expect(
      (await request({ selection })).body.language.messages["nav.home"],
    ).toBe("Inicio")
    expect(events).toEqual(["one:dashboard-language.changed"])
    expect((await request()).body.selection).toBe(selection)
    expect((await request(undefined, "two")).body.selection).toBe("")
    expect(instanceLanguage(db)).toBe("fr")
    expect((await request({ selection: "" })).body.language).toBeNull()
    await request({ selection })
    saveManagedPlugin(db, "one", example.id, {})
    expect((await request()).body.language).toBeNull()
    expect((await request({ selection })).status).toBe(409)
    saveManagedPlugin(db, "one", example.id, null)
    db.setInstalledPluginEnabled("one", example.id, false)
    expect((await request()).body.language).toBeNull()
    db.setInstalledPluginEnabled("one", example.id, true)
    expect((await request({ selection })).status).toBe(409)
    const next = (await request()).body.options.find(
      (o: { pluginId: string }) => o.pluginId === example.id,
    ).id
    await request({ selection: next })
    db.updateInstalledPlugin("one", example.id, {
      version: example.version,
      readme: null,
      manifest: JSON.stringify(example),
    })
    expect((await request()).body.language).toBeNull()
    db.deleteInstalledPlugin("one", example.id)
    expect((await request()).body.options).toHaveLength(1)
    db.resetDesktopState("one")
    expect(db.getSetting("plugin_language:one")).toBeNull()
  } finally {
    db.close()
  }
})
