import { expect, test, spyOn } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import example from "../../../examples/inference-provider/open-bot.plugin.json"
import {
  beginOAuth,
  cancelOAuth,
  finishOAuth,
  oauthCallback,
} from "./connector-oauth"
import { inferenceChat, inferenceSettings } from "./plugin-providers"

const profile = {
  baseUrl: "https://api.example.com/v1",
  clientId: "demo",
  scope: "chat",
  authorize: "https://id.example.org/auth",
  token: "https://id.example.org/token",
  redirect: "https://dashboard.example.org/api/providers/connector-callback",
}

test("PKCE is session-bound, single-use, revocable after profile removal and refreshable", async () => {
  const db = openDatabase(":memory:")
  const user: User = {
    id: "owner",
    email: "owner@example.org",
    passwordHash: "x",
    createdAt: 1,
    role: "user",
    disabled: false,
    mustChangePassword: false,
  }
  db.createUser(user)
  const old = process.env.OPEN_BOT_CONNECTOR_OAUTH
  process.env.OPEN_BOT_CONNECTOR_OAUTH = JSON.stringify({ issuer: profile })
  const provider = {
    ...example.providers[0],
    auth: { type: "api-key", vault: "demo", oauth: "issuer" },
  }
  db.createInstalledPlugin({
    id: "demo",
    pluginId: example.id,
    userId: user.id,
    version: "1.0.0",
    enabled: true,
    readme: null,
    applied: "{}",
    createdAt: 1,
    updatedAt: 1,
    manifest: JSON.stringify({ ...example, providers: [provider] }),
  })
  const calls: string[] = []
  const mock = spyOn(globalThis, "fetch").mockImplementation((async (
    url,
    opts,
  ) => {
    expect(String(url)).toBe(profile.token)
    expect(opts?.redirect).toBe("error")
    const form = new URLSearchParams(String(opts?.body))
    calls.push(form.get("grant_type")!)
    if (calls.length === 1) expect(form.get("code_verifier")).toHaveLength(43)
    else expect(form.get("refresh_token")).toBe("first-refresh")
    return Response.json({
      token_type: "Bearer",
      access_token: "access-" + calls.length,
      refresh_token: "first-refresh",
      expires_in: calls.length === 1 ? 1 : 3600,
    })
  }) as typeof fetch)
  try {
    const url = "https://dashboard.example.org/api/providers/plugins"
    const settings = (body?: object, session = "session") =>
      inferenceSettings(
        new Request(
          url,
          body
            ? {
                method: "POST",
                headers: { "x-open-bot-provider": "1" },
                body: JSON.stringify(body),
              }
            : {},
        ),
        db,
        user,
        undefined,
        undefined,
        async () => {},
        session,
      )
    const row = async () => (await (await settings()).json()).providers[0]
    const { id, baseUrl } = await row()
    expect(
      (await settings({ action: "authorize", id, baseUrl, key: "no" })).status,
    ).toBe(403)
    const pair = await (
      await settings({ action: "oauth-start", id, baseUrl })
    ).json()
    expect(new URL(pair.url).searchParams.get("code_challenge_method")).toBe(
      "S256",
    )
    const callback = new URL(profile.redirect + "?code=ok&state=" + pair.state)
    expect(oauthCallback(callback).ok).toBe(true)
    const finish = { action: "oauth-finish", state: pair.state, id, baseUrl }
    expect((await settings(finish, "another")).status).toBe(403)
    expect((await settings(finish)).ok).toBe(true)
    expect((await settings(finish)).status).toBe(403)
    expect(JSON.stringify(await row())).not.toContain("access-1")
    const res = await inferenceChat(
      db,
      user,
      id,
      { model: provider.models[0].id },
      new AbortController().signal,
      async (_base, key) => {
        expect(key).toBe("access-2")
        return Response.json({ choices: [{ message: { content: "ok" } }] })
          .body!
      },
    )
    expect(res.ok).toBe(true)
    expect(calls).toEqual(["authorization_code", "refresh_token"])
    delete process.env.OPEN_BOT_CONNECTOR_OAUTH
    const stale = await row()
    expect(stale.staleGrant).toBe(true)
    expect(stale.authorized).toBe(false)
    expect(
      (await settings({ action: "revoke", id: stale.id, baseUrl })).ok,
    ).toBe(true)
    expect(db.getUserKeys(user.id)).toEqual([])
  } finally {
    mock.mockRestore()
    db.close()
    if (old === undefined) delete process.env.OPEN_BOT_CONNECTOR_OAUTH
    else process.env.OPEN_BOT_CONNECTOR_OAUTH = old
  }
})

test("device pairing keeps the device secret private and respects the polling interval", async () => {
  const device = {
    ...profile,
    device: "https://id.example.org/device",
    authorize: undefined,
  }
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      device_code: "private-device",
      user_code: "XYZ",
      verification_uri: "https://id.example.org/verify",
      interval: 5,
      expires_in: 600,
    }),
  )
  try {
    const pair = await beginOAuth(device, "u", "device", "session")
    expect(JSON.stringify(pair)).not.toContain("private-device")
    expect(
      await finishOAuth(device, "u", "device", "session", pair.state),
    ).toBeNull()
    expect(mock).toHaveBeenCalledTimes(1)
    cancelOAuth("u", "device")
    await expect(
      finishOAuth(device, "u", "device", "session", pair.state),
    ).rejects.toThrow()
  } finally {
    mock.mockRestore()
  }
})
