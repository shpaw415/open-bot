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
})
