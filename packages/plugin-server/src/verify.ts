import {
  definePluginServer,
  isPluginServerDefinition,
  type PluginServerDefinition,
  type PluginServerSpec,
  SERVER_FRAMEWORK_VERSION,
} from "./server"
import {
  type CompatCheckResult,
  createPluginTestHarness,
  type HarnessOptions,
} from "./testing"

export type PluginVerificationReport = {
  ok: boolean
  frameworkVersion: string
  checks: CompatCheckResult[]
  durationMs: number
}

function samplePath(segments: readonly string[]): string {
  if (segments.length === 0) return "/"
  return `/${segments.map((s) => (s.startsWith(":") ? "sample" : s)).join("/")}`
}

/**
 * Built-in zero-port framework contract verifier. Runs automatically against
 * any definePluginServer() definition without requiring custom author tests,
 * plus executes spec.selfTest(t) when declared.
 */
export async function verifyPluginServer(
  specOrDef: PluginServerSpec | PluginServerDefinition,
  opts: HarnessOptions & { runSelfTest?: boolean } = {},
): Promise<PluginVerificationReport> {
  const startedAt = Date.now()
  const definition = isPluginServerDefinition(specOrDef)
    ? specOrDef
    : definePluginServer(specOrDef)
  const harness = await createPluginTestHarness(definition, opts)

  try {
    // 1. /healthz readiness
    await harness.check("framework.healthz", async () => {
      const res = await harness.fetch("/healthz")
      harness.assertEqual(res.status, 200, "/healthz should return 200")
      harness.assertEqual(
        res.headers.get("access-control-allow-origin"),
        "*",
        "/healthz must carry ACAO: *",
      )
    })

    // 2. OPTIONS CORS preflight & blocked header filtering
    await harness.check("framework.cors", async () => {
      const res = await harness.fetch("/healthz", {
        method: "OPTIONS",
        headers: {
          "access-control-request-headers":
            "content-type, authorization, x-open-bot-owner-token, x-custom-ok",
        },
      })
      harness.assertEqual(res.status, 204, "OPTIONS preflight must return 204")
      harness.assertEqual(res.headers.get("access-control-allow-origin"), "*")
      harness.assertEqual(
        res.headers.get("access-control-allow-credentials"),
        null,
        "must never set ACAC",
      )
      const allowHeaders = (
        res.headers.get("access-control-allow-headers") ?? ""
      ).toLowerCase()
      harness.assert(
        !allowHeaders.includes("authorization") &&
          !allowHeaders.includes("x-open-bot-owner-token"),
        `blocked headers leaked into ACAH: ${allowHeaders}`,
      )
      harness.assert(
        allowHeaders.includes("content-type"),
        "content-type should remain allowed",
      )
    })

    // 3. Frozen UI GET & HEAD routes
    for (const uiPath of definition.uiRoutes) {
      await harness.check(`framework.ui:${uiPath}`, async () => {
        const getRes = await harness.fetch(uiPath, { method: "GET" })
        harness.assertEqual(
          getRes.status,
          200,
          `GET ${uiPath} should return 200`,
        )
        harness.assert(
          (getRes.headers.get("content-type") ?? "").includes("text/html"),
          `GET ${uiPath} must return text/html`,
        )
        harness.assertEqual(
          getRes.headers.get("access-control-allow-origin"),
          "*",
          `GET ${uiPath} must include wildcard CORS`,
        )
        const headRes = await harness.fetch(uiPath, { method: "HEAD" })
        harness.assertEqual(
          headRes.status,
          200,
          `HEAD ${uiPath} should return 200`,
        )
        harness.assertEqual(
          headRes.headers.get("access-control-allow-origin"),
          "*",
          `HEAD ${uiPath} must include wildcard CORS`,
        )
      })
    }

    // 4. Auth-before-routing on unknown path
    await harness.check("framework.auth.unknown", async () => {
      const anon = await harness.fetch("/__ob_compat_probe_missing__")
      harness.assertEqual(
        anon.status,
        401,
        "unauthenticated unknown path -> 401",
      )
      if (definition.spec.fallback?.auth !== "page") {
        const pageOnly = await harness.fetch("/__ob_compat_probe_missing__", {
          auth: "page",
        })
        harness.assertEqual(
          pageOnly.status,
          403,
          "page-token-only unknown path -> 403",
        )
      }
    })

    // 5. Declared owner routes reject unauthenticated (401) & page-only (403)
    const ownerRoutes = definition.compiledRoutes.filter(
      (r) => r.auth === "owner",
    )
    for (const route of ownerRoutes.slice(0, 8)) {
      const path = samplePath(route.segments)
      const method = route.method === "ALL" ? "GET" : route.method
      await harness.check(
        `framework.auth:${method} ${route.pattern}`,
        async () => {
          const anon = await harness.fetch(path, { method })
          harness.assertEqual(anon.status, 401, `${method} ${path} anon -> 401`)
          const pub = await harness.fetch(path, { method, auth: "page" })
          harness.assertEqual(
            pub.status,
            403,
            `${method} ${path} page-only -> 403`,
          )
        },
      )
    }

    // 6. Lifecycle hooks endpoint rejects page-token-only (401)
    if (definition.hooksEndpoint) {
      const ep = definition.hooksEndpoint
      await harness.check(`framework.hooks:${ep}`, async () => {
        const res = await harness.fetch(ep, {
          method: "POST",
          auth: "page",
          body: {
            event: "user.online",
            at: Date.now(),
            pluginId: harness.pluginId,
          },
        })
        harness.assertEqual(
          res.status,
          401,
          "hooks endpoint must reject missing owner token",
        )
      })
    }

    // 7. Message middleware rejects missing x-open-bot-middleware (403)
    if (definition.spec.messages) {
      await harness.check("framework.messages", async () => {
        const res = await harness.fetch("/openbot/messages", {
          method: "POST",
          auth: "page",
          body: { event: "message.beforeSend", threadId: "t1", text: "hi" },
        })
        harness.assertEqual(
          res.status,
          403,
          "/openbot/messages must reject missing middleware header",
        )
      })
    }

    // 8. Mentions routes return { items: [...] } under owner auth
    for (const mentionPath of definition.mentionRoutes.keys()) {
      await harness.check(`framework.mentions:${mentionPath}`, async () => {
        const pub = await harness.fetch(mentionPath, { auth: "page" })
        harness.assertEqual(
          pub.status,
          403,
          `mentions ${mentionPath} page-only -> 403`,
        )
        const res = await harness.fetch(mentionPath, { auth: "owner" })
        harness.assertEqual(
          res.status,
          200,
          `mentions ${mentionPath} owner -> 200`,
        )
        const json = (await res.json()) as { items?: unknown }
        harness.assert(
          Array.isArray(json.items),
          `mentions ${mentionPath} must return { items: [] }`,
        )
      })
    }

    // 9. Action badges return 204 or valid non-negative integer { count } <= 1024 bytes
    for (const actionId of Object.keys(definition.spec.actionBadges ?? {})) {
      await harness.check(`framework.actionBadge:${actionId}`, async () => {
        const res = await harness.fetch(
          `/api/action-badge?action=${encodeURIComponent(actionId)}`,
          {
            auth: "owner",
            thread: {
              id: "compat-thread",
              title: "Compat",
              persona: null,
              folder: null,
              project: null,
            },
          },
        )
        harness.assert(
          res.status === 204 || res.status === 200,
          `actionBadge ${actionId} expected 200 or 204, got ${res.status}`,
        )
        if (res.status === 200) {
          const text = await res.text()
          harness.assert(
            Buffer.byteLength(text) <= 1024,
            `actionBadge ${actionId} response exceeds 1024 bytes`,
          )
          const parsed = JSON.parse(text) as { count?: unknown }
          harness.assert(
            typeof parsed.count === "number" &&
              Number.isSafeInteger(parsed.count) &&
              parsed.count >= 0,
            `actionBadge ${actionId} count must be a non-negative safe integer`,
          )
        }
      })
    }

    // 10. Author-written selfTest(t)
    if (opts.runSelfTest !== false && definition.spec.selfTest) {
      const before = harness.checks.length
      try {
        await definition.spec.selfTest(harness)
        if (harness.checks.length === before) {
          await harness.check("plugin.selfTest", () => {})
        }
      } catch (error) {
        await harness.check("plugin.selfTest", () => {
          throw error
        })
      }
    }
  } finally {
    await harness.close()
  }

  const checks = [...harness.checks]
  return {
    ok: checks.every((c) => c.ok),
    frameworkVersion: SERVER_FRAMEWORK_VERSION,
    checks,
    durationMs: Date.now() - startedAt,
  }
}
