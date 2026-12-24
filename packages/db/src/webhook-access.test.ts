import { expect, test } from "bun:test"
import { openDatabase } from "./index"

test("live webhook access follows the approved install, secret, owner and desktop", () => {
  const db = openDatabase(":memory:")
  try {
    db.createUser({
      id: "a",
      email: "a@localhost",
      passwordHash: "hash",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    const install = () =>
      db.createInstalledPlugin({
        id: "inst",
        userId: "a",
        pluginId: "reader",
        version: "1.0.0",
        readme: null,
        enabled: true,
        manifest: JSON.stringify({
          dashboard: { pages: { public: true, entry: "server.ts" } },
        }),
        createdAt: 1,
        updatedAt: 1,
      })
    install()
    const active = (token: string | null, revision: string) =>
      db.publicWebhookActive("a", "reader", "inst", revision, token)
    const revision = () =>
      db.installedPlugin("a", "reader")?.frameRevision ?? ""
    const first = revision()
    expect(active(null, first)).toBe(false)
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "pass",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(active(null, first)).toBe(true)
    expect(db.publicWebhookActive("a", "other", "inst", first, null)).toBe(
      false,
    )
    expect(db.publicWebhookActive("a", "reader", "other", first, null)).toBe(
      false,
    )
    expect(db.publicWebhookActive("b", "reader", "inst", first, null)).toBe(
      false,
    )
    db.setInstalledPluginWebhookToken("a", "reader", "one")
    expect(active(null, first)).toBe(false)
    expect(active("one", first)).toBe(true)
    db.setInstalledPluginWebhookToken("a", "reader", "two")
    expect(active("one", first)).toBe(false)
    expect(active("two", first)).toBe(true)
    db.setDisabled("a", true)
    expect(active("two", first)).toBe(false)
    db.setDisabled("a", false)
    db.setInstalledPluginEnabled("a", "reader", false)
    expect(active("two", revision())).toBe(false)
    db.setInstalledPluginEnabled("a", "reader", true)
    expect(active("two", first)).toBe(false)
    const enabled = revision()
    expect(active("two", enabled)).toBe(true)
    install()
    expect(active("two", enabled)).toBe(false)
    expect(active("two", revision())).toBe(true)
  } finally {
    db.close()
  }
})
