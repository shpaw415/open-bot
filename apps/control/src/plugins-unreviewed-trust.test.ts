// Marketplace-backed unreviewed plugin installation, receipt preservation,
// auto-update exclusion, body-limit, and community trust proxy tests.
// Mirrors plugins-install-version.test.ts: needs OPEN_BOT_MARKETPLACE_URL at
// module load, so self-skips unless configured:
//   OPEN_BOT_MARKETPLACE_URL=http://market.test bun test \
//     apps/control/src/plugins-unreviewed-trust.test.ts
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { User } from "@open-bot/db"
import { type Db, emptyAppliedLog, openDatabase } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import { limitRequestBody, readBoundedBytes, readBoundedJson } from "./body-limit"
import * as dockerModule from "./docker"
import { marketplaceUrl } from "./env"
import { HttpError } from "./http-error"
import {
  ArtifactTransferError,
  type ArtifactTransferProgress,
  fetchPluginArtifact,
} from "./plugin-artifact"
import { pluginTrustRequests } from "./plugin-trust-requests"
import { expectedDashboardOrigin, handlePlugins } from "./plugins"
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

function fakeVikingSkills(): SkillsClient {
  const client = {
    list: async () => [],
    get: async () => ({ name: "", description: "", body: "" }),
    save: async () => {},
    remove: async () => {},
  }
  return client as unknown as SkillsClient
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "u1",
    email: "alice@localhost",
    passwordHash: "hash",
    role: "admin",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
    ...overrides,
  }
}

const manifest: PluginManifest = {
  id: "video-studio",
  name: "Video Studio",
  version: "1.0.0",
  description: "Large video editor plugin",
  author: "alice",
  repo: "alice/video-studio",
  category: "media",
  tags: ["video"],
}

function unreviewedDetail(version = "1.0.0") {
  return {
    plugin: {
      id: "video-studio",
      name: "Video Studio",
      version,
      description: "Large video editor plugin",
      author: "alice",
      repo: "alice/video-studio",
      category: "media",
      tags: ["video"],
      status: "approved",
      securityStatus: "unreviewed",
      downloads: 5,
      priceCents: null,
      createdAt: 1000,
      updatedAt: 1000,
    },
    manifest: { ...manifest, version },
    readme: null,
    security: {
      status: "unreviewed",
      analyzedAt: 1000,
      notes: [
        {
          title: "Payload code not security reviewed (too large)",
          detail: "Payload exceeded window.",
          path: null,
        },
      ],
    },
    trust: {
      version,
      trustworthy: 4,
      untrustworthy: 1,
      totalTrustworthy: 4,
      totalUntrustworthy: 1,
      recentReports: [
        {
          verdict: "untrustworthy",
          reason: "Unexpected telemetry call in bundled editor script.",
          author: "bob",
          version,
          updatedAt: 1000,
        },
      ],
    },
    versions: [
      {
        version,
        createdAt: 1000,
        notes: null,
        securityStatus: "unreviewed",
        artifactSha256: null,
      },
    ],
  }
}

describe("readBoundedJson streaming limit", () => {
  test("aborts chunked requests exceeding maxBytes with 413 body_too_large", async () => {
    const chunk = new TextEncoder().encode("x".repeat(4096))
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 20; i++) controller.enqueue(chunk)
        controller.close()
      },
    })
    const req = new Request("http://control.test/api/auth/login", {
      method: "POST",
      body: stream,
    })
    await expect(readBoundedJson(req, 16_384)).rejects.toMatchObject({
      status: 413,
      code: "body_too_large",
    })

    // limitRequestBody wraps chunked requests globally and marks tracker.exceeded
    const chunk2 = new TextEncoder().encode("y".repeat(4096))
    const stream2 = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(chunk2)
        controller.close()
      },
    })
    const { request: limitedReq, tracker } = limitRequestBody(
      new Request("http://control.test/hooks/u1/p1/in", {
        method: "POST",
        body: stream2,
      }),
      8192,
    )
    await expect(limitedReq.text()).rejects.toBeDefined()
    expect(tracker.exceeded).toBe(true)

    // limitRequestBody preserves AbortSignal cancellation from the original request
    const ac = new AbortController()
    const { request: sigReq } = limitRequestBody(
      new Request("http://control.test/api/plugins/validate", {
        method: "POST",
        body: JSON.stringify({ manifest: {} }),
        signal: ac.signal,
      }),
      8192,
    )
    expect(sigReq.signal.aborted).toBe(false)
    ac.abort()
    expect(sigReq.signal.aborted).toBe(true)

    // readBoundedBytes rejects chunked bodies over maxBytes with custom code
    const stream3 = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(chunk2)
        controller.close()
      },
    })
    await expect(
      readBoundedBytes(
        new Request("http://control.test/hooks/u1/p1/in", {
          method: "POST",
          body: stream3,
        }),
        8192,
        "webhook_body",
        "webhook body too large",
      ),
    ).rejects.toMatchObject({ status: 413, code: "webhook_body" })
  })
})

describe.skipIf(!run)("marketplace unreviewed installs and trust proxy", () => {
  let db: Db
  let originalFetch: typeof fetch
  const hub = { emit: () => {} }

  beforeEach(() => {
    db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-unrev-")), "bot.sqlite"),
    )
    db.createUser(makeUser())
    db.setSetting("marketplace_api_key", "obm_instance_key")
    fakeSkills = fakeVikingSkills()
    originalFetch = globalThis.fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    pluginTrustRequests.clearForTest()
    db.close()
  })

  test("trust proxy forwards human votes with CSRF check and propagates real marketplace errors (not invalid json)", async () => {
    db.setMarketplaceKey("u1", "obm_personal_alice")
    const calls: { url: string; method: string; auth: string; body: string }[] =
      []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization") ?? "",
        body: typeof init?.body === "string" ? init.body : "",
      })
      return Response.json({
        trust: {
          version: "1.0.0",
          trustworthy: 1,
          untrustworthy: 0,
          totalTrustworthy: 1,
          totalUntrustworthy: 0,
          viewerVerdict: init?.method === "DELETE" ? null : "trustworthy",
          viewerReason: null,
          recentReports: [],
        },
      })
    }) as unknown as typeof fetch

    const u = db.userById("u1")!
    const postUrl = new URL(
      "http://control.test/api/plugins/market/video-studio/trust",
    )

    // Same-origin human POST succeeds
    const postRes = await handlePlugins(
      new Request(postUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://control.test",
        },
        body: JSON.stringify({ version: "1.0.0", verdict: "trustworthy" }),
      }),
      postUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(postRes?.status).toBe(200)
    expect(calls[0]?.auth).toBe("Bearer obm_personal_alice")
    expect(JSON.parse(calls[0]?.body ?? "{}")).toMatchObject({
      version: "1.0.0",
      verdict: "trustworthy",
    })

    // Same-origin DELETE succeeds
    const delUrl = new URL(
      "http://control.test/api/plugins/market/video-studio/trust?version=1.0.0",
    )
    const delRes = await handlePlugins(
      new Request(delUrl, {
        method: "DELETE",
        headers: { origin: "http://control.test" },
      }),
      delUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(delRes?.status).toBe(200)
    expect(calls[1]?.method).toBe("DELETE")
    expect(calls[1]?.url).toContain(
      "/api/plugins/video-studio/trust?version=1.0.0",
    )

    // Marketplace 403 self_vote_forbidden MUST propagate with status 403 & real code, NOT 400 invalid json
    globalThis.fetch = (async () =>
      Response.json(
        {
          error: "Plugin authors cannot rate their own plugin.",
          code: "self_vote_forbidden",
        },
        { status: 403 },
      )) as unknown as typeof fetch

    let caughtErr: unknown = null
    try {
      await handlePlugins(
        new Request(postUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "http://control.test",
          },
          body: JSON.stringify({ version: "1.0.0", verdict: "trustworthy" }),
        }),
        postUrl,
        db,
        u,
        hub,
        undefined,
        false,
      )
    } catch (err) {
      caughtErr = err
    }
    expect(caughtErr).toBeInstanceOf(HttpError)
    expect((caughtErr as HttpError).status).toBe(403)
    expect((caughtErr as HttpError).code).toBe("self_vote_forbidden")
  })

  test("unreviewed plugin blocks desktop agent (403 human_only), enforces CSRF & reviewDigest, and preserves warning on async receipt", async () => {
    db.setSetting("plugin_install_policy", "auto")
    globalThis.fetch = (async () =>
      Response.json(unreviewedDetail())) as unknown as typeof fetch

    const u = db.userById("u1")!
    const installUrl = new URL("http://control.test/api/plugins/install")

    // 1. Desktop agent (agent=true) is UNCONDITIONALLY rejected with 403 human_only
    //    even with confirm: true, allowUnreviewed: true, and policy: auto!
    const agentBlocked = await handlePlugins(
      new Request(installUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pluginId: "video-studio",
          version: "1.0.0",
          confirm: true,
          allowUnreviewed: true,
        }),
      }),
      installUrl,
      db,
      u,
      hub,
      undefined,
      true,
    )
    expect(agentBlocked?.status).toBe(403)
    expect(await agentBlocked?.json()).toMatchObject({
      code: "human_only",
      securityStatus: "unreviewed",
      trust: { trustworthy: 4, untrustworthy: 1 },
    })

    // 2. Cross-origin cookie POST is rejected with 403 csrf_rejected
    const csrfBlocked = await handlePlugins(
      new Request(installUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "ob_session=abc",
          origin: "https://evil.example",
        },
        body: JSON.stringify({
          pluginId: "video-studio",
          version: "1.0.0",
          confirm: true,
          allowUnreviewed: true,
        }),
      }),
      installUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(csrfBlocked?.status).toBe(403)
    expect(await csrfBlocked?.json()).toMatchObject({ code: "csrf_rejected" })

    // 3. Human session without allowUnreviewed -> 409 unreviewed_plugin
    const detailUrl = new URL(
      "http://control.test/api/plugins/market/video-studio?version=1.0.0",
    )
    const revRes = await handlePlugins(
      new Request(detailUrl),
      detailUrl,
      db,
      u,
      hub,
    )
    const { reviewDigest } = (await revRes?.json()) as { reviewDigest: string }

    const humanNeedsOptIn = await handlePlugins(
      new Request(installUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "ob_session=abc",
          origin: "http://control.test",
        },
        body: JSON.stringify({
          pluginId: "video-studio",
          version: "1.0.0",
          reviewDigest,
          confirm: true,
        }),
      }),
      installUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(humanNeedsOptIn?.status).toBe(409)
    expect(await humanNeedsOptIn?.json()).toMatchObject({
      code: "unreviewed_plugin",
      error: expect.stringContaining("review of this release is incomplete"),
      needsUnreviewedConfirm: true,
      securityStatus: "unreviewed",
    })

    // 4. Human session omitting reviewDigest (even without operationId!) -> 409 changedReview
    const noDigest = await handlePlugins(
      new Request(installUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "ob_session=abc",
          origin: "http://control.test",
        },
        body: JSON.stringify({
          pluginId: "video-studio",
          version: "1.0.0",
          confirm: true,
          allowUnreviewed: true,
        }),
      }),
      installUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(noDigest?.status).toBe(409)

    // 5. Async operationId human install with reviewDigest + confirm + allowUnreviewed
    //    succeeds and preserves securityStatus + warning on the completed receipt!
    const opId = "op-unreviewed-1234567890"
    const startRes = await handlePlugins(
      new Request(installUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "ob_session=abc",
          origin: "http://control.test",
        },
        body: JSON.stringify({
          operationId: opId,
          pluginId: "video-studio",
          version: "1.0.0",
          reviewDigest,
          confirm: true,
          allowUnreviewed: true,
        }),
      }),
      installUrl,
      db,
      u,
      hub,
      undefined,
      false,
    )
    expect(startRes?.status).toBe(202)
    // Poll receipt until completed
    let receiptBody: Record<string, unknown> = {}
    const statusUrl = new URL(
      `http://control.test/api/plugins/install-status/${opId}`,
    )
    for (let i = 0; i < 40; i++) {
      const poll = await handlePlugins(
        new Request(statusUrl),
        statusUrl,
        db,
        u,
        hub,
      )
      receiptBody = (await poll?.json()) as Record<string, unknown>
      const op = receiptBody.operation as { state?: string } | undefined
      if (op?.state === "completed" || op?.state === "failed") break
      await Bun.sleep(25)
    }
    expect(
      (receiptBody.operation as { state?: string } | undefined)?.state,
    ).toBe("completed")
    expect(receiptBody.securityStatus).toBe("unreviewed")
    expect(String(receiptBody.warning ?? "")).toContain(
      "without full automated payload security review",
    )
    const pluginReceipt = receiptBody.plugin as { warnings?: string[] }
    expect(
      (pluginReceipt.warnings ?? []).some((w) =>
        w.includes("without full automated payload security review"),
      ),
    ).toBe(true)
  })

  test("refreshPluginUpdates requires explicit consent for a passing release adding dashboard actions", async () => {
    db.setSetting("plugin_auto_update", "stable")
    db.createInstalledPlugin({
      id: "inst-video-studio",
      userId: "u1",
      pluginId: "video-studio",
      version: "1.0.0",
      source: "marketplace",
      enabled: true,
      manifest: JSON.stringify(manifest),
      readme: null,
      applied: JSON.stringify(emptyAppliedLog()),
      createdAt: 1000,
      updatedAt: 1000,
    })
    const detail = unreviewedDetail("2.0.0")
    detail.security.status = detail.plugin.securityStatus = detail.versions[0]!.securityStatus = "pass"
    detail.manifest.compatibility = {minApiVersion:"1.7.0"}
    detail.manifest.permissions = {dashboardActions:["chat.dictate"]}
    detail.manifest.files = [{name:"server.ts",source:"server.ts",exec:false}]
    detail.manifest.dashboard = {pages:{entry:"server.ts"},tabs:[{id:"talk",title:"Talk",kind:"app"}]}
    const calls:string[]=[]
    globalThis.fetch = (async (url: string | URL | Request) => {
      calls.push(String(url))
      return Response.json(detail)
    }) as unknown as typeof fetch
    const u = db.userById("u1")!
    const listUrl = new URL("http://control.test/api/plugins/installed")
    const res = await handlePlugins(new Request(listUrl), listUrl, db, u, hub)
    expect(res?.status).toBe(200)
    // Wait briefly for the background refreshPluginUpdates task to finish
    await Bun.sleep(150)
    expect(calls).toHaveLength(1)
    const row = db.installedPlugin("u1", "video-studio")
    expect(row?.version).toBe("1.0.0")
    expect(row?.latestVersion).toBe("2.0.0")
  })

  test("refreshPluginUpdates NEVER auto-updates onto an unreviewed newer version", async () => {
    db.setSetting("plugin_auto_update", "stable")
    db.createInstalledPlugin({
      id: "inst-video-studio",
      userId: "u1",
      pluginId: "video-studio",
      version: "1.0.0",
      source: "marketplace",
      enabled: true,
      manifest: JSON.stringify(manifest),
      readme: null,
      applied: JSON.stringify(emptyAppliedLog()),
      createdAt: 1000,
      updatedAt: 1000,
    })
    // Marketplace advertises a newer stable v2.0.0 whose security status is "unreviewed"
    globalThis.fetch = (async () =>
      Response.json(unreviewedDetail("2.0.0"))) as unknown as typeof fetch

    const u = db.userById("u1")!
    const listUrl = new URL("http://control.test/api/plugins/installed")
    const res = await handlePlugins(new Request(listUrl), listUrl, db, u, hub)
    expect(res?.status).toBe(200)
    // Wait briefly for the background refreshPluginUpdates task to finish
    await Bun.sleep(150)
    // Installed version MUST stay at 1.0.0 (never silently upgraded onto unreviewed 2.0.0)
    const row = db.installedPlugin("u1", "video-studio")
    expect(row?.version).toBe("1.0.0")
    expect(row?.latestVersion).toBe("2.0.0")
  })

  test("market review digest changes when securityStatus flips between pass and unreviewed", async () => {
    const u = db.userById("u1")!
    const detailUrl = new URL(
      "http://control.test/api/plugins/market/video-studio?version=1.0.0",
    )

    globalThis.fetch = (async () =>
      Response.json(unreviewedDetail("1.0.0"))) as unknown as typeof fetch
    const unrevRes = await handlePlugins(
      new Request(detailUrl),
      detailUrl,
      db,
      u,
      hub,
    )
    const unrevJson = (await unrevRes?.json()) as {
      reviewDigest: string
      securityStatus: string
    }
    expect(unrevJson.securityStatus).toBe("unreviewed")

    const passDetail = unreviewedDetail("1.0.0")
    passDetail.plugin.securityStatus = "pass"
    passDetail.security.status = "pass"
    passDetail.versions[0]!.securityStatus = "pass"
    globalThis.fetch = (async () =>
      Response.json(passDetail)) as unknown as typeof fetch
    const passRes = await handlePlugins(
      new Request(detailUrl),
      detailUrl,
      db,
      u,
      hub,
    )
    const passJson = (await passRes?.json()) as {
      reviewDigest: string
      securityStatus: string
    }
    expect(passJson.securityStatus).toBe("pass")
    expect(passJson.reviewDigest).not.toBe(unrevJson.reviewDigest)
  })

  test("agent can inspect an installed unreviewed plugin and ask the user for trustworthiness, while only a human cookie session can submit", async () => {
    const manifestWithFile: PluginManifest = {
      ...manifest,
      files: [{ name: "editor.ts", source: "src/editor.ts", exec: false }],
      setup: { commands: ["apt-get install -y ffmpeg"] },
    }
    db.createInstalledPlugin({
      id: "inst-video-studio",
      userId: "u1",
      pluginId: "video-studio",
      version: "1.0.0",
      source: "marketplace",
      enabled: true,
      manifest: JSON.stringify(manifestWithFile),
      readme: null,
      applied: JSON.stringify({ ...emptyAppliedLog(), configGuide: true }),
      createdAt: 1000,
      updatedAt: 1000,
    })

    const emitted: { type: string; properties?: unknown }[] = []
    const trackingHub = {
      emit: (_userId: string, event: { type: string; properties?: unknown }) => {
        emitted.push(event)
      },
    }
    const marketplaceCalls: { url: string; method: string; body: string }[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input)
      marketplaceCalls.push({
        url: urlStr,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
      })
      if (urlStr.includes("/trust") && init?.method === "POST") {
        return Response.json({
          trust: {
            version: "1.0.0",
            trustworthy: 4,
            untrustworthy: 2,
            totalTrustworthy: 4,
            totalUntrustworthy: 2,
            viewerVerdict: "untrustworthy",
            viewerReason: "Calls undocumented telemetry endpoint.",
            recentReports: [],
          },
        })
      }
      return Response.json(unreviewedDetail("1.0.0"))
    }) as unknown as typeof fetch

    const u = db.userById("u1")!

    // 1. Agent inspects the installed unreviewed plugin
    const inspectUrl = new URL(
      "http://control.test/api/plugins/installed/video-studio/inspect",
    )
    const inspectRes = await handlePlugins(
      new Request(inspectUrl),
      inspectUrl,
      db,
      u,
      trackingHub,
      undefined,
      true,
    )
    expect(inspectRes?.status).toBe(200)
    const inspectJson = (await inspectRes?.json()) as {
      marketplaceSecurityStatus: string
      files: { installedPath: string }[]
      setupCommands: string[]
      configGuidePath: string | null
    }
    expect(inspectJson.marketplaceSecurityStatus).toBe("unreviewed")
    expect(inspectJson.files[0]?.installedPath).toBe(
      "/usr/local/bin/ob-plugin-video-studio-editor.ts",
    )
    expect(inspectJson.setupCommands).toEqual(["apt-get install -y ffmpeg"])
    expect(inspectJson.configGuidePath).toBe(
      "/home/agent/.config/open-bot/plugin-video-studio.CONFIG.md",
    )

    // 2. Agent creates a pending trust rating request after analyzing the plugin
    const reqUrl = new URL("http://control.test/api/plugins/trust-requests")
    const createRes = await handlePlugins(
      new Request(reqUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pluginId: "video-studio",
          recommendedVerdict: "trustworthy",
          analysis:
            "Inspected editor.ts and setup commands; runs ffmpeg locally with no unexpected network calls.",
        }),
      }),
      reqUrl,
      db,
      u,
      trackingHub,
      undefined,
      true,
    )
    expect(createRes?.status).toBe(201)
    const { request: created } = (await createRes?.json()) as {
      request: { id: string; status: string; version: string; securityStatus: string }
    }
    expect(created.status).toBe("pending")
    expect(created.version).toBe("1.0.0")
    expect(created.securityStatus).toBe("unreviewed")
    expect(emitted.some((e) => e.type === "plugin.trustRequest")).toBe(true)

    // 3. Agent CANNOT submit its own trust request (403 human_only)
    const submitUrl = new URL(
      `http://control.test/api/plugins/trust-requests/${created.id}/submit`,
    )
    const agentSubmit = await handlePlugins(
      new Request(submitUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ verdict: "trustworthy" }),
      }),
      submitUrl,
      db,
      u,
      trackingHub,
      undefined,
      true,
    )
    expect(agentSubmit?.status).toBe(403)
    expect(await agentSubmit?.json()).toMatchObject({ code: "human_only" })

    // 4. Cross-origin human submit blocked by CSRF (403 csrf_rejected)
    const badCsrf = await handlePlugins(
      new Request(submitUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ verdict: "trustworthy" }),
      }),
      submitUrl,
      db,
      u,
      trackingHub,
      undefined,
      false,
    )
    expect(badCsrf?.status).toBe(403)
    expect(await badCsrf?.json()).toMatchObject({ code: "csrf_rejected" })

    // 5. Same-origin human without personal marketplace key gets 400 marketplace_key_required
    //    and request stays pending so they can link their key and retry!
    const noKey = await handlePlugins(
      new Request(submitUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://control.test",
        },
        body: JSON.stringify({ verdict: "trustworthy" }),
      }),
      submitUrl,
      db,
      u,
      trackingHub,
      undefined,
      false,
    )
    expect(noKey?.status).toBe(400)
    expect(await noKey?.json()).toMatchObject({
      code: "marketplace_key_required",
    })
    expect(pluginTrustRequests.listPending("u1")).toHaveLength(1)

    // 6. Human links personal key and confirms (even flipping verdict to untrustworthy!)
    db.setMarketplaceKey("u1", "obm_personal_alice")
    const submitted = await handlePlugins(
      new Request(submitUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://control.test",
        },
        body: JSON.stringify({
          verdict: "untrustworthy",
          reason: "Calls undocumented telemetry endpoint.",
        }),
      }),
      submitUrl,
      db,
      u,
      trackingHub,
      undefined,
      false,
    )
    expect(submitted?.status).toBe(200)
    const subBody = (await submitted?.json()) as {
      ok: boolean
      request: { status: string; submittedVerdict: string }
    }
    expect(subBody.ok).toBe(true)
    expect(subBody.request.status).toBe("submitted")
    expect(subBody.request.submittedVerdict).toBe("untrustworthy")
    expect(pluginTrustRequests.listPending("u1")).toHaveLength(0)
    expect(emitted.some((e) => e.type === "plugin.trustRequestResolved")).toBe(
      true,
    )
    const trustPost = marketplaceCalls.find(
      (c) => c.method === "POST" && c.url.includes("/api/plugins/video-studio/trust"),
    )
    expect(JSON.parse(trustPost?.body ?? "{}")).toMatchObject({
      version: "1.0.0",
      verdict: "untrustworthy",
      reason: "Calls undocumented telemetry endpoint.",
    })
  })

  test("fetchPluginArtifact streams from GitHub Release with Range resume, redirect allowlist, and SHA-256 integrity verification", async () => {
    const db = openDatabase(":memory:")
    db.setSetting("marketplace_api_key", "obm_instance_token")
    const nonce = crypto.randomUUID()
    const fullBytes = new TextEncoder().encode(
      `${nonce}${"A".repeat(4096 - nonce.length)}${"B".repeat(4096)}`,
    )
    const expectedSha = new Bun.CryptoHasher("sha256")
      .update(fullBytes)
      .digest("hex")
    const progressEvents: ArtifactTransferProgress[] = []
    const ghRequests: { url: string; auth: string | null; range: string | null }[] = []

    let dropAfterFirstHalf = true
    let serveCorrupted = false
    let redirectToEvil = false

    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)

      if (url.startsWith(`${marketplaceUrl}/api/plugins/video-studio/artifact`)) {
        return new Response(
          JSON.stringify({
            source: "github_release",
            url: "https://github.com/maker/video-studio/releases/download/v2.0.0/video-studio-2.0.0.tar.gz",
            sha256: expectedSha,
            repo: "maker/video-studio",
            tag: "v2.0.0",
            asset: "video-studio-2.0.0.tar.gz",
            configGuideSha256: "d".repeat(64),
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/vnd.open-bot.artifact+json",
              "x-artifact-source": "github_release",
              "x-artifact-sha256": expectedSha,
            },
          },
        )
      }

      if (url.startsWith("https://github.com/maker/video-studio/releases/download/")) {
        ghRequests.push({
          url,
          auth: headers.get("authorization"),
          range: headers.get("range"),
        })
        return new Response(null, {
          status: 302,
          headers: {
            location: redirectToEvil
              ? "https://evil.attacker.test/payload.tar.gz"
              : "https://objects.githubusercontent.com/github-production-release-asset/video-studio.tar.gz?sig=ok",
          },
        })
      }

      if (url.startsWith("https://objects.githubusercontent.com/")) {
        ghRequests.push({
          url,
          auth: headers.get("authorization"),
          range: headers.get("range"),
        })
        const range = headers.get("range")
        if (dropAfterFirstHalf && !range) {
          dropAfterFirstHalf = false
          let sent = false
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!sent) {
                sent = true
                controller.enqueue(fullBytes.subarray(0, 4096))
              } else {
                controller.error(new Error("socket reset"))
              }
            },
          })
          return new Response(stream, {
            status: 200,
            headers: {
              "content-length": String(fullBytes.byteLength),
              "accept-ranges": "bytes",
              etag: '"gh-etag-1"',
            },
          })
        }
        if (range === "bytes=4096-") {
          const tail = serveCorrupted
            ? new TextEncoder().encode("X".repeat(4096))
            : fullBytes.subarray(4096)
          return new Response(tail, {
            status: 206,
            headers: {
              "content-range": `bytes 4096-${fullBytes.byteLength - 1}/${fullBytes.byteLength}`,
              "content-length": String(tail.byteLength),
              "accept-ranges": "bytes",
              etag: '"gh-etag-1"',
            },
          })
        }
        return new Response(fullBytes, {
          status: 200,
          headers: {
            "content-length": String(fullBytes.byteLength),
            "accept-ranges": "bytes",
            etag: '"gh-etag-1"',
          },
        })
      }

      return new Response("unexpected", { status: 404 })
    }) as typeof fetch

    try {
      // 1. Untrusted redirect host is rejected fail-closed
      redirectToEvil = true
      await expect(
        fetchPluginArtifact(
          db,
          "video-studio",
          "2.0.0",
          undefined,
          expectedSha,
          undefined,
          { expectedRepo: "maker/video-studio", restartDownload: true },
        ),
      ).rejects.toMatchObject({ code: "artifact_untrusted_host" })
      redirectToEvil = false

      // 2. First attempt drops mid-stream -> preserves .part and throws ArtifactTransferError
      let interruptedErr: unknown = null
      try {
        await fetchPluginArtifact(
          db,
          "video-studio",
          "2.0.0",
          undefined,
          expectedSha,
          undefined,
          {
            expectedRepo: "maker/video-studio",
            restartDownload: true,
            onProgress: (t) => progressEvents.push(t),
          },
        )
      } catch (e) {
        interruptedErr = e
      }
      expect(interruptedErr).toBeInstanceOf(ArtifactTransferError)
      const transferErr = interruptedErr as ArtifactTransferError
      expect(transferErr.code).toBe("download_interrupted")
      expect(transferErr.transfer.source).toBe("github_release")
      expect(transferErr.transfer.downloadedBytes).toBe(4096)
      expect(transferErr.transfer.totalBytes).toBe(8192)
      expect(transferErr.transfer.resumable).toBe(true)

      // Never leak Marketplace Authorization header to GitHub!
      expect(ghRequests.every((r) => r.auth === null)).toBe(true)

      // 3. Corrupted resumed tail triggers SHA-256 integrity failure and discards .part
      serveCorrupted = true
      let corruptErr: unknown = null
      try {
        await fetchPluginArtifact(
          db,
          "video-studio",
          "2.0.0",
          undefined,
          expectedSha,
          undefined,
          {
            expectedRepo: "maker/video-studio",
            onProgress: (t) => progressEvents.push(t),
          },
        )
      } catch (e) {
        corruptErr = e
      }
      expect(corruptErr).toBeInstanceOf(ArtifactTransferError)
      expect((corruptErr as ArtifactTransferError).code).toBe(
        "artifact_integrity_failed",
      )
      expect((corruptErr as ArtifactTransferError).transfer.resumable).toBe(
        false,
      )
      serveCorrupted = false

      // 4. Drop again -> then clean Range resume -> SHA-256 verified!
      dropAfterFirstHalf = true
      await expect(
        fetchPluginArtifact(
          db,
          "video-studio",
          "2.0.0",
          undefined,
          expectedSha,
          undefined,
          { expectedRepo: "maker/video-studio" },
        ),
      ).rejects.toMatchObject({ code: "download_interrupted" })

      const resumed = await fetchPluginArtifact(
        db,
        "video-studio",
        "2.0.0",
        undefined,
        expectedSha,
        undefined,
        {
          expectedRepo: "maker/video-studio",
          onProgress: (t) => progressEvents.push(t),
        },
      )
      expect(resumed.sha256).toBe(expectedSha)
      expect(resumed.source).toBe("github_release")
      expect(resumed.configGuideSha256).toBe("d".repeat(64))
      expect(resumed.resumedFromBytes).toBe(4096)
      expect(resumed.totalBytes).toBe(8192)
      expect(
        ghRequests.some(
          (r) =>
            r.url.startsWith("https://objects.githubusercontent.com/") &&
            r.range === "bytes=4096-",
        ),
      ).toBe(true)
      expect(
        progressEvents.some((p) => p.phase === "verifying_integrity"),
      ).toBe(true)
      expect(
        progressEvents.some(
          (p) => p.phase === "verified" && p.verifiedSha256 === expectedSha,
        ),
      ).toBe(true)

      // 5. Subsequent cache hit MUST preserve source === "github_release" & configGuideSha256
      const prevGhCount = ghRequests.length
      const cachedHit = await fetchPluginArtifact(
        db,
        "video-studio",
        "2.0.0",
        undefined,
        expectedSha,
        undefined,
        { expectedRepo: "maker/video-studio" },
      )
      expect(cachedHit.sha256).toBe(expectedSha)
      expect(cachedHit.source).toBe("github_release")
      expect(cachedHit.configGuideSha256).toBe("d".repeat(64))
      expect(ghRequests.length).toBe(prevGhCount)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("fetchPluginArtifact handles 416 already-complete EOF, 416 stale-part restart, 200 fallback, and stall timeout", async () => {
    const db = openDatabase(":memory:")
    db.setSetting("marketplace_api_key", "obm_instance_token")
    const nonce = crypto.randomUUID()
    const fullBytes = new TextEncoder().encode(
      `${nonce}${"Z".repeat(2048 - nonce.length)}`,
    )
    const expectedSha = new Bun.CryptoHasher("sha256")
      .update(fullBytes)
      .digest("hex")
    let mode: "stall" | "416_stale" | "200_fallback" = "stall"
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const range = headers.get("range")
      if (mode === "stall") {
        let sent = false
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (!sent) {
              sent = true
              controller.enqueue(fullBytes.subarray(0, 1024))
              return
            }
            return new Promise(() => {})
          },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            "content-length": String(fullBytes.byteLength),
            "accept-ranges": "bytes",
            "x-artifact-sha256": expectedSha,
            etag: `"${expectedSha}"`,
          },
        })
      }
      if (mode === "416_stale" && range) {
        mode = "200_fallback"
        // Deliberately omit x-artifact-sha256 on 416 to verify fallback recovery
        // against older marketplace deployments too!
        return new Response(null, {
          status: 416,
          headers: {
            "content-range": `bytes */${fullBytes.byteLength}`,
          },
        })
      }
      // Full 200 response (Range ignored or post-416 restart)
      return new Response(fullBytes, {
        status: 200,
        headers: {
          "content-length": String(fullBytes.byteLength),
          "accept-ranges": "bytes",
          "x-artifact-sha256": expectedSha,
          etag: `"${expectedSha}"`,
        },
      })
    }) as typeof fetch

    try {
      // 1. Stall timeout interrupts cleanly while preserving 1024-byte .part
      await expect(
        fetchPluginArtifact(
          db,
          "stall-test",
          "1.0.0",
          undefined,
          expectedSha,
          undefined,
          { restartDownload: true, stallTimeoutMs: 50 },
        ),
      ).rejects.toMatchObject({
        code: "download_interrupted",
        transfer: { downloadedBytes: 1024, resumable: true },
      })

      // 2. 416 stale range triggers clean restart from byte 0 and verifies SHA-256
      mode = "416_stale"
      const recovered = await fetchPluginArtifact(
        db,
        "stall-test",
        "1.0.0",
        undefined,
        expectedSha,
      )
      expect(recovered.sha256).toBe(expectedSha)
      expect(recovered.totalBytes).toBe(2048)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  test("expectedDashboardOrigin honors public_origin HTTPS behind reverse proxy without trustProxy, and manifest-only agent installs survive 404 artifact", async () => {
    const db = openDatabase(":memory:")
    db.setSetting("marketplace_api_key", "obm_instance_token")
    db.setSetting("public_origin", "https://bot.example.com")
    db.setSetting("plugin_install_policy", "auto")
    const req = new Request("http://bot.example.com/api/plugins/install", {
      method: "POST",
      headers: {
        host: "bot.example.com",
        "x-forwarded-proto": "https",
        origin: "https://bot.example.com",
      },
    })
    expect(
      expectedDashboardOrigin(req, new URL(req.url), db),
    ).toBe("https://bot.example.com")
    // Unmatched host must NOT trust x-forwarded-proto when trustProxy is false
    const spoofed = new Request("http://evil.example.com/api/plugins/install", {
      method: "POST",
      headers: {
        host: "evil.example.com",
        "x-forwarded-proto": "https",
      },
    })
    expect(
      expectedDashboardOrigin(spoofed, new URL(spoofed.url), db),
    ).toBe("http://evil.example.com")

    // Manifest-only marketplace plugin (no files[], no UI, 404 /artifact) installs via agent
    const u = makeUser({ id: "u1" })
    db.createUser(u)
    const manifestOnly: PluginManifest = {
      id: "skill-only",
      name: "Skill Only",
      version: "1.0.0",
      description: "Pure skill plugin",
      author: "maker",
      repo: "maker/skill-only",
      category: "utilities",
      tags: [],
      skills: [{ name: "greet", description: "Greet user", body: "# Greet" }],
    }
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/plugins/skill-only/artifact")) {
        return Response.json(
          { error: "no reviewed artifact stored for this version" },
          { status: 404 },
        )
      }
      if (url.includes("/api/plugins/skill-only/download")) {
        return Response.json({ ok: true })
      }
      if (url.includes("/api/plugins/skill-only")) {
        return Response.json({
          plugin: {
            id: "skill-only",
            name: "Skill Only",
            version: "1.0.0",
            description: "Pure skill plugin",
            author: "maker",
            repo: "maker/skill-only",
            category: "utilities",
            tags: [],
            status: "approved",
            securityStatus: "pass",
            downloads: 1,
            createdAt: 1000,
            updatedAt: 1000,
          },
          manifest: manifestOnly,
          readme: null,
          security: { status: "pass", findings: [], notes: [], analyzedAt: 1000 },
          versions: [
            {
              version: "1.0.0",
              createdAt: 1000,
              notes: null,
              securityStatus: "pass",
              artifactSha256: null,
            },
          ],
        })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    try {
      const installUrl = new URL("http://control.test/api/plugins/install")
      const res = await handlePlugins(
        new Request(installUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pluginId: "skill-only", confirm: true }),
        }),
        installUrl,
        db,
        u,
        hub,
        undefined,
        true,
      )
      expect(res?.status).toBe(200)
      const body = (await res?.json()) as { plugin?: { pluginId: string } }
      expect(body.plugin?.pluginId).toBe("skill-only")

      // Malformed JSON on /api/plugins/install returns 400 (not 500)
      await expect(
        handlePlugins(
          new Request(installUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{not-json",
          }),
          installUrl,
          db,
          u,
          hub,
          undefined,
          true,
        ),
      ).rejects.toMatchObject({ status: 400, code: "invalid_json" })
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
