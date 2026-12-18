// A publish the marketplace refuses must come back naming the manifest
// issues: the marketplace answers `{error: "invalid manifest", issues}` on a
// manifest its validator refuses, and the control plane used to relay only
// the one-line error — the author read "invalid manifest" with nothing to
// fix. Needs the marketplace URL, which is read from env at module load
// (mock.module("./env") is process-global in bun and poisons the rest of the
// suite), so this file self-skips unless configured:
//   OPEN_BOT_MARKETPLACE_URL=http://market.test bun test \
//     apps/control/src/plugins-publish-relay.test.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { User } from "@open-bot/db"
import { type Db, openDatabase } from "@open-bot/db"
import { marketplaceUrl } from "./env"
import { handlePlugins } from "./plugins"

const run = marketplaceUrl !== ""

const manifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather lookups.",
  author: "open-bot",
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "utilities",
  tags: [],
}

function user(): User {
  return {
    id: "a",
    email: "a@localhost",
    passwordHash: "hash",
    role: "user",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
  }
}

describe.skipIf(!run)("publish relay", () => {
  const originalFetch = globalThis.fetch
  let db: Db
  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"))
    db.createUser(user())
    db.setSetting("marketplace_api_key", "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_")
  })
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("version review reads the exact release under automatic policy; a mismatched version cannot be confirmed", async () => {
    db.setSetting("plugin_install_policy", "auto")
    let selected = "beta-1"
    let artifactSha256 = "a".repeat(64)
    let command = "true"
    const calls: string[] = []
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`)
      return Response.json({
        plugin: manifest,
        manifest: {
          ...manifest,
          version: selected,
          setup: { commands: [command] },
        },
        versions: [{ version: "beta-1", artifactSha256 }],
        readme: "details",
      })
    }) as typeof fetch
    const url = new URL(
      "http://control.test/api/plugins/market/weather-pro?version=beta-1",
    )
    const get = () =>
      handlePlugins(new Request(url), url, db, user(), { emit: () => {} })
    const response = await get()
    const review = (await response?.json()) as { reviewDigest: string }
    expect(review).toMatchObject({
      version: "beta-1",
      permissions: expect.any(Array),
      setupCommands: ["true"],
      readme: "details",
      plugin: manifest,
    })
    expect(calls).toEqual([
      `GET ${marketplaceUrl}/api/plugins/weather-pro?version=beta-1`,
    ])
    const confirm = async () => {
      const install = new URL("http://control.test/api/plugins/install")
      const result = await handlePlugins(
        new Request(install, {
          method: "POST",
          body: JSON.stringify({
            pluginId: manifest.id,
            version: selected,
            confirm: true,
            reviewDigest: review.reviewDigest,
          }),
        }),
        install,
        db,
        user(),
        { emit: () => {} },
      )
      expect(result?.status).toBe(409)
      expect(await result?.json()).toMatchObject({
        code: "plugin_review_changed",
      })
    }
    artifactSha256 = "b".repeat(64)
    await confirm()
    artifactSha256 = "a".repeat(64)
    command = "false"
    await confirm()
    selected = "1.0.0"
    await expect(get()).rejects.toMatchObject({
      code: "plugin_version_mismatch",
    })
    const install = new URL("http://control.test/api/plugins/install")
    await expect(
      handlePlugins(
        new Request(install, {
          method: "POST",
          body: JSON.stringify({
            pluginId: manifest.id,
            version: "beta-1",
            confirm: true,
          }),
        }),
        install,
        db,
        user(),
        { emit: () => {} },
      ),
    ).rejects.toMatchObject({ code: "plugin_version_mismatch" })
    expect(db.installedPlugin(user().id, manifest.id)).toBeFalsy()
  })

  const publish = () =>
    handlePlugins(
      new Request("http://control.test/api/plugins/publish", {
        method: "POST",
        body: JSON.stringify({ manifest }),
        headers: { "content-type": "application/json" },
      }),
      new URL("http://control.test/api/plugins/publish"),
      db,
      user(),
      { emit: () => {} },
    )

  // The router turns an HttpError into the response; here the error itself
  // is what the router would read.
  async function refusal() {
    try {
      await publish()
    } catch (error) {
      return error as { status: number; code: string; message: string }
    }
    throw new Error("publish answered instead of refusing")
  }

  test("a manifest the marketplace refuses comes back with its issues", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: "invalid manifest",
          issues: [
            {
              path: "cron[0].everySecond",
              message:
                'unknown field "everySecond" — the manifest has no field with this name here; did you mean "everySeconds"?',
            },
          ],
        }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      )) as unknown as typeof fetch

    const error = await refusal()
    expect(error).toMatchObject({ status: 400, code: "marketplace_error" })
    expect(error.message).toContain("invalid manifest")
    expect(error.message).toContain(
      'cron[0].everySecond: unknown field "everySecond"',
    )
  })

  test("an answer without issues is relayed as before", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "not the owner" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch

    const error = await refusal()
    expect(error).toMatchObject({ status: 403, code: "marketplace_error" })
    expect(error.message).toBe("not the owner")
  })

  test("GET /api/plugins/marketplace/author uses only the user's personal key and fails open", async () => {
    const req = () =>
      handlePlugins(
        new Request("http://control.test/api/plugins/marketplace/author"),
        new URL("http://control.test/api/plugins/marketplace/author"),
        db,
        user(),
        { emit: () => {} },
        undefined,
        true,
      )

    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      return Response.json({ user: { name: "should-not-use-instance-key" } })
    }) as unknown as typeof fetch

    // Instance key is set in beforeEach, personal user key is unset -> no network call.
    const unset = await req()
    expect(unset?.status).toBe(200)
    expect(await unset?.json()).toEqual({ author: null })
    expect(calls).toBe(0)

    const userKey = `obm_${"u".repeat(32)}`
    db.setMarketplaceKey(user().id, userKey)
    let authHeader = ""
    let requestedUrl = ""
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = String(input)
      authHeader = String(
        (init?.headers as Record<string, string> | undefined)?.authorization ??
          "",
      )
      return Response.json({
        user: { userId: "m1", name: "  alice-market \n" },
      })
    }) as unknown as typeof fetch

    const ok = await req()
    expect(ok?.status).toBe(200)
    expect(await ok?.json()).toEqual({ author: "alice-market" })
    expect(requestedUrl).toBe(`${marketplaceUrl}/api/auth/me`)
    expect(authHeader).toBe(`Bearer ${userKey}`)

    // Placeholder name and upstream failure both fail open to null.
    globalThis.fetch = (async () =>
      Response.json({
        user: { userId: "m1", name: "open-bot agent" },
      })) as unknown as typeof fetch
    expect(await (await req())?.json()).toEqual({ author: null })

    globalThis.fetch = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    expect(await (await req())?.json()).toEqual({ author: null })
  })
})
