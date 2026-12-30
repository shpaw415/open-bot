import { afterAll, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase, type User } from "@open-bot/db"
import { pluginSecretsFor } from "./plugin-secret-store"
import { type PluginSecretTarget, SecretRequests } from "./secret-requests"

let db: Db
const dir = mkdtempSync(join(tmpdir(), "ob-plugin-secret-"))
const hub = { emit: () => {} }
let file = 0
const user: User = {
  id: "a",
  email: "a@localhost",
  passwordHash: "hash",
  role: "user",
  createdAt: 1,
  mustChangePassword: false,
  disabled: false,
}
const manifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "weather",
  author: "someone",
  repo: "someone/weather-pro",
  category: "utilities",
  tags: [],
  permissions: {
    vaultCreate: ["weather-key", "xai"],
    vaultRead: ["user-own-key"],
  },
  configs: [
    { key: "apiKey", label: "API key", type: "secret" },
    { key: "city", label: "City", type: "string" },
  ],
}
const token = "synthetic_plugin_value"

function install(enabled = true) {
  db.createInstalledPlugin({
    id: `row-${++rows}`,
    userId: user.id,
    pluginId: "weather-pro",
    version: "1.0.0",
    manifest: JSON.stringify(manifest),
    readme: null,
    enabled,
    applied: "{}",
    createdAt: 1,
    updatedAt: 1,
  })
}
let rows = 0

beforeEach(() => {
  db = openDatabase(join(dir, `bot-${++file}.sqlite`))
  db.createUser(user)
  install()
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test("vault slug targets resolve, write and fingerprint", async () => {
  const secrets = pluginSecretsFor(db, user, hub)
  const empty = secrets.target(user.id, "weather-pro", "vault", "weather-key")
  expect(empty).toMatchObject({
    pluginId: "weather-pro",
    pluginName: "Weather Pro",
    kind: "vault",
    key: "weather-key",
    revision: "empty:0",
  })
  // Token format is the request flow's gate (SecretRequests), not the
  // adapter's — the route refuses a bad token before apply is ever reached.
  const ok = await secrets.apply(user.id, empty as PluginSecretTarget, token, {
    account: "acct_1",
    baseUrl: "https://weather.example.org",
  })
  expect(ok.result).toBe("accepted")
  const key = db.getUserKey(user.id, "weather-key")
  expect(key?.apiKey).toBe(token)
  expect(key?.accountId).toBe("acct_1")
  expect(key?.baseUrl).toBe("https://weather.example.org")
  // A stale approval (revision filed before the write) never clobbers it.
  const stale = await secrets.apply(
    user.id,
    empty as PluginSecretTarget,
    "older",
    {},
  )
  expect(stale.result).toBe("refused")
  expect(stale.note).toContain("changed since the request")
  // A fresh request against the new state works and keeps the metadata.
  const fresh = secrets.target(user.id, "weather-pro", "vault", "weather-key")
  await secrets.apply(user.id, fresh as PluginSecretTarget, "rotated", {})
  expect(db.getUserKey(user.id, "weather-key")?.apiKey).toBe("rotated")
  expect(db.getUserKey(user.id, "weather-key")?.accountId).toBe("acct_1")
  // Other owners and unknown plugins are invisible.
  expect(
    secrets.target("other", "weather-pro", "vault", "weather-key"),
  ).toBeNull()
  expect(secrets.target(user.id, "missing", "vault", "weather-key")).toBeNull()
})

test("undeclared, read-only and shared slugs never resolve", () => {
  const secrets = pluginSecretsFor(db, user, hub)
  expect(
    secrets.target(user.id, "weather-pro", "vault", "undeclared"),
  ).toBeNull()
  // vaultRead slugs are the user's own keys, filled on the dashboard only.
  expect(
    secrets.target(user.id, "weather-pro", "vault", "user-own-key"),
  ).toBeNull()
  // Shared provider slugs stay on the Keys tab even when a manifest declares
  // the slug under vaultCreate.
  expect(secrets.target(user.id, "weather-pro", "vault", "xai")).toBeNull()
})

test("secret-typed settings resolve, non-secret ones do not", async () => {
  const secrets = pluginSecretsFor(db, user, hub)
  const target = secrets.target(user.id, "weather-pro", "config", "apiKey")
  expect(target).toMatchObject({
    kind: "config",
    key: "apiKey",
    revision: "empty:0",
  })
  expect(secrets.target(user.id, "weather-pro", "config", "city")).toBeNull()
  const ok = await secrets.apply(
    user.id,
    target as PluginSecretTarget,
    token,
    {},
  )
  expect(ok.result).toBe("accepted")
  expect(
    db
      .pluginSettings(user.id, "weather-pro")
      .find((setting) => setting.key === "apiKey")?.value,
  ).toBe(token)
  // Metadata is a vault-only concept.
  const again = secrets.target(user.id, "weather-pro", "config", "apiKey")
  expect(
    (
      await secrets.apply(user.id, again as PluginSecretTarget, token, {
        account: "a",
      })
    ).result,
  ).toBe("accepted")
})

test("a disabled or removed plugin refuses at submit", async () => {
  const secrets = pluginSecretsFor(db, user, hub)
  const target = secrets.target(user.id, "weather-pro", "vault", "weather-key")
  db.setInstalledPluginEnabled(user.id, "weather-pro", false)
  expect(
    secrets.target(user.id, "weather-pro", "vault", "weather-key"),
  ).toBeNull()
  const disabled = await secrets.apply(
    user.id,
    target as PluginSecretTarget,
    token,
    {},
  )
  expect(disabled.result).toBe("refused")
  expect(disabled.note).toContain("no longer available")
  db.setInstalledPluginEnabled(user.id, "weather-pro", true)
  const fresh = secrets.target(
    user.id,
    "weather-pro",
    "vault",
    "weather-key",
  ) as PluginSecretTarget
  db.deleteInstalledPlugin(user.id, "weather-pro")
  expect((await secrets.apply(user.id, fresh, token, {})).result).toBe(
    "refused",
  )
})

test("reinstalling the same plugin invalidates an empty key request", async () => {
  const secrets = pluginSecretsFor(db, user, hub)
  const before = secrets.target(user.id, "weather-pro", "config", "apiKey")!
  db.deleteInstalledPlugin(user.id, "weather-pro")
  install()
  expect((await secrets.apply(user.id, before, token, {})).result).toBe(
    "refused",
  )
  expect(db.pluginSettings(user.id, "weather-pro")).toEqual([])
})

test("browser setup accepts install-time blank rows and saves only once to each destination", async () => {
  const bucket = new SecretRequests()
  const plugins = pluginSecretsFor(db, user, hub)
  const origin = "https://dashboard.test"
  const sessionId = "ses_a"
  const keySite = "https://console.weather.test"
  const post = async (path: string, body: object, dashboard = false) => {
    const url = new URL("/api/secrets/requests" + path, origin)
    const payload = JSON.stringify({ sessionId, ...body })
    return bucket.handle(
      new Request(url, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "content-length": String(payload.length),
        },
        body: payload,
      }),
      url,
      {
        plugins,
        userId: user.id,
        origin: dashboard ? origin : null,
        valid: async () => true,
        changed() {},
        wake() {},
      },
    )
  }
  const empty = {
    apiKey: "",
    accountId: "",
    baseUrl: "",
    gatewayId: "",
    gatewayToken: "",
    gatewaySlug: "",
  }
  db.setUserKey(user.id, "weather-key", {
    ...empty,
    baseUrl: "https://other.test",
  })
  expect(
    plugins.target(user.id, "weather-pro", "vault", "weather-key")
      ?.browserEligible,
  ).toBe(false)
  db.setUserKey(user.id, "weather-key", empty)
  db.setPluginSetting(user.id, "weather-pro", "apiKey", "")
  try {
    for (const source of ["weather-key", "config/apiKey"]) {
      const body = {
        operation: "plugin.store",
        target: "plugin/weather-pro",
        source,
        keySite,
      }
      const res = await post("", body)
      expect(res.status).toBe(201)
      const { id } = await res.json()
      expect((await post(`/${id}/browser`, { origin: keySite }, true)).ok).toBe(
        true,
      )
      const saved = await post(`/${id}/plugin-key`, {
        origin: keySite,
        key: token,
      })
      expect(await saved.json()).toEqual({ status: "accepted" })
      expect((await post("", body)).status).toBe(400)
    }
    expect(db.getUserKey(user.id, "weather-key")?.apiKey).toBe(token)
    expect(db.pluginSettings(user.id, "weather-pro")[0]?.value).toBe(token)
  } finally {
    bucket.clear()
  }
})
