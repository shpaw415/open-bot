// Paid installs and marketplace key verification (2026-12-14): a paid
// install must refuse with the missing PERSONAL key named — the instance key
// never licenses anything, and "buy it on the marketplace" alone sent a user
// who had already bought the plugin in circles. Key saves verify the key is
// live against the marketplace so a typo'd or wrong-slot paste is named at
// save time instead of failing the next paid install. Needs a marketplace
// URL, which is read from env at module load; mock.module("./env") is
// process-global in bun and poisons the rest of the suite, so this file
// self-skips unless configured:
//   OPEN_BOT_MARKETPLACE_URL=http://market.test bun test \
//     apps/control/src/plugins-paid-install.test.ts
import { beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { User } from "@open-bot/db"
import { type Db, openDatabase } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import * as dockerModule from "./docker"
import { marketplaceUrl } from "./env"
import { handlePlugins } from "./plugins"
import * as vikingSkillsModule from "./viking-skills"

const run = marketplaceUrl !== ""

const realCreateVikingSkills = vikingSkillsModule.createVikingSkills
type SkillsClient = ReturnType<typeof realCreateVikingSkills>
let fakeSkills: SkillsClient | null = null

if (run) {
  mock.module("./docker", () => ({
    ...dockerModule,
    endpoint: async () => "http://viking.test:1933",
    syncPluginAuth: async () => true,
  }))
  mock.module("./viking-skills", () => ({
    ...vikingSkillsModule,
    createVikingSkills: (
      ...args: Parameters<typeof realCreateVikingSkills>
    ): SkillsClient => fakeSkills ?? realCreateVikingSkills(...args),
  }))
}

function fakeVikingSkills() {
  const client = {
    list: async () => [],
    get: async (name: string) => ({ name, description: "", body: "" }),
    save: async (_input: { name: string; description: string }) => {},
    remove: async (_name: string) => {},
  }
  return client as unknown as SkillsClient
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

function route(path: string, method = "GET", body?: unknown) {
  return {
    req: new Request(`http://control.test${path}`, {
      method,
      ...(body !== undefined
        ? {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json" },
          }
        : {}),
    }),
    url: new URL(`http://control.test${path}`),
  }
}

const hub = { emit: () => {} }

const manifest = {
  id: "payment-test",
  name: "Payment Test",
  version: "1.0.0",
  description: "Paid flow fixture.",
  author: "open-bot",
  repo: "shpaw415/open-bot-plugin-payment-test",
  category: "utilities",
  tags: [],
} as unknown as PluginManifest

function paidDetail() {
  return {
    plugin: {
      id: "payment-test",
      name: "Payment Test",
      version: "1.0.0",
      description: "Paid flow fixture.",
      author: "open-bot",
      repo: "shpaw415/open-bot-plugin-payment-test",
      category: "utilities",
      tags: [],
      status: "approved",
      securityStatus: "pass",
      downloads: 3,
      priceCents: 99,
    },
    manifest,
    readme: null,
    versions: [
      { version: "1.0.0", stability: "stable", createdAt: 1, notes: null, securityStatus: "pass" },
    ],
  }
}

// Serves the marketplace detail, the catalogue for key verification, and a
// license endpoint that answers per the requested key.
function marketFetch(options: {
  licensedFor?: (key: string) => boolean
  licenseStatus?: number
}) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith("/api/plugins?limit=1"))
      return new Response(
        JSON.stringify({ plugins: [{ id: "payment-test" }] }),
        { status: 200 },
      )
    if (url.endsWith("/license")) {
      const auth = String(
        (init?.headers as Record<string, string>)?.authorization ?? "",
      )
      const key = auth.replace(/^Bearer\s+/i, "")
      if (options.licenseStatus)
        return new Response("{}", { status: options.licenseStatus })
      const licensed = options.licensedFor?.(key) ?? false
      return new Response(
        JSON.stringify({ paid: true, licensed, priceCents: 99 }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify(paidDetail()), { status: 200 })
  }) as unknown as typeof fetch
}

describe.skipIf(!run)("paid installs and marketplace key saves", () => {
  let db: Db
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    db = openDatabase(join(mkdtempSync(join(tmpdir(), "ob-paid-")), "bot.sqlite"))
    db.createUser(user())
    db.setSetting("marketplace_api_key", "obm_InstanceToken0000000000000000a")
    fakeSkills = fakeVikingSkills()
  })

  test("a paid install without a personal marketplace key names the missing key", async () => {
    globalThis.fetch = marketFetch({})
    try {
      const res = await handlePlugins(
        route("/api/plugins/install", "POST", {
          pluginId: "payment-test",
          version: "1.0.0",
          confirm: true,
        }).req,
        route("/api/plugins/install").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(402)
      const body = (await res?.json()) as {
        error?: string
        hasMarketplaceKey?: boolean
      }
      expect(body.hasMarketplaceKey).toBe(false)
      expect(body.error).toContain("your account has none")
      expect(body.error).not.toContain("requires a one-time purchase")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("a paid install with an unlicensed personal key offers the buy flow", async () => {
    db.setMarketplaceKey("a", "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_")
    globalThis.fetch = marketFetch({})
    try {
      const res = await handlePlugins(
        route("/api/plugins/install", "POST", {
          pluginId: "payment-test",
          version: "1.0.0",
          confirm: true,
        }).req,
        route("/api/plugins/install").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(402)
      const body = (await res?.json()) as {
        error?: string
        hasMarketplaceKey?: boolean
      }
      expect(body.hasMarketplaceKey).toBe(true)
      expect(body.error).toContain("buy it on the marketplace page")
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("a licensed personal key passes the paid gate to the artifact fetch", async () => {
    db.setMarketplaceKey("a", "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_")
    const key = "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_"
    globalThis.fetch = marketFetch({ licensedFor: (candidate) => candidate === key })
    try {
      const res = await handlePlugins(
        route("/api/plugins/install", "POST", {
          pluginId: "payment-test",
          version: "1.0.0",
          confirm: true,
        }).req,
        route("/api/plugins/install").url,
        db,
        user(),
        hub,
      )
      // The manifest carries no files[]/ui, so the install proceeds past the
      // license gate and fails later on artifact/desktop steps, not 402.
      expect(res?.status).not.toBe(402)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("a key the marketplace rejects is refused at save time", async () => {
    globalThis.fetch = marketFetch({ licenseStatus: 401 })
    try {
      const res = await handlePlugins(
        route("/api/plugins/marketplace/user-key", "PUT", {
          key: "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_",
        }).req,
        route("/api/plugins/marketplace/user-key").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(400)
      const body = (await res?.json()) as { error?: string }
      expect(body.error).toContain("rejected this key")
      expect(db.userById("a")?.marketplaceApiKey ?? null).toBeNull()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test("a live key saves verified; an unreachable marketplace saves unverified", async () => {
    globalThis.fetch = marketFetch({})
    try {
      const res = await handlePlugins(
        route("/api/plugins/marketplace/user-key", "PUT", {
          key: "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_",
        }).req,
        route("/api/plugins/marketplace/user-key").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(200)
      const body = (await res?.json()) as { verified?: boolean; warning?: string }
      expect(body.verified).toBe(true)
      expect(db.userById("a")?.marketplaceApiKey?.slice(-4)).toBe("y0C_")
    } finally {
      globalThis.fetch = originalFetch
    }
    globalThis.fetch = (async () => {
      throw new Error("marketplace down")
    }) as unknown as typeof fetch
    try {
      const res = await handlePlugins(
        route("/api/plugins/marketplace/user-key", "PUT", {
          key: "obm_Mx4Bp9Qw7Tk2Zr8Nv5Lj3Hd6Fg1Sy0C_",
        }).req,
        route("/api/plugins/marketplace/user-key").url,
        db,
        user(),
        hub,
      )
      expect(res?.status).toBe(200)
      const body = (await res?.json()) as { verified?: boolean; warning?: string }
      expect(body.verified).toBe(false)
      expect(body.warning).toContain("could not be reached")
      expect(db.userById("a")?.marketplaceApiKey?.slice(-4)).toBe("y0C_")
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})
