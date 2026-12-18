import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  FRAME_STORAGE_SHIM,
  forwardableCloseCode,
  PREVIEW_HTML_LIMIT,
  pageFrameCors,
  parsePageFramePath,
  previewFrameCors,
  rewritePageBody,
  rewritePageRedirectLocation,
  rewritePreviewBody,
  rewritePreviewCss,
  rewritePreviewHtml,
  sanitizeCorsRequestHeaders,
  sanitizePluginRest,
  stripDirectPageHeaders,
  stripFrameRequestHeaders,
  stripPreviewRequestHeaders,
} from "./plugin-frame-proxy"

describe("plugin-frame-proxy shared primitives", () => {
  test("stripFrameRequestHeaders strips client identity, language when omitted, and webhook secret", () => {
    const incoming = new Headers({
      host: "evil.example",
      cookie: "sid=secret",
      authorization: "Bearer secret",
      "x-open-bot-page-token": "forged",
      "x-open-bot-owner-token": "forged-owner",
      "x-open-bot-context": "forged-ctx",
      "x-open-bot-language": "fr",
      "x-open-bot-webhook-secret": "whsec",
      "x-open-bot-thread": "ses_spoof",
      "x-custom": "keep",
    })
    const pub = stripFrameRequestHeaders(incoming, "real-page")
    expect(pub.get("host")).toBeNull()
    expect(pub.get("cookie")).toBeNull()
    expect(pub.get("authorization")).toBeNull()
    expect(pub.get("x-open-bot-page-token")).toBe("real-page")
    expect(pub.get("x-open-bot-owner-token")).toBeNull()
    expect(pub.get("x-open-bot-context")).toBeNull()
    expect(pub.get("x-open-bot-language")).toBeNull()
    expect(pub.get("x-open-bot-webhook-secret")).toBeNull()
    expect(pub.get("x-open-bot-thread")).toBeNull()
    expect(pub.get("x-custom")).toBe("keep")

    const owner = stripFrameRequestHeaders(
      incoming,
      "real-page",
      "en",
      "real-owner",
      "ctx-1",
    )
    expect(owner.get("x-open-bot-owner-token")).toBe("real-owner")
    expect(owner.get("x-open-bot-language")).toBe("en")
    expect(owner.get("x-open-bot-context")).toBe("ctx-1")
  })

  test("rewritePageBody handles >32 MiB HTML without OOM or stale content-encoding/set-cookie", async () => {
    const big = `<html><body>${"x".repeat(PREVIEW_HTML_LIMIT + 50)}</body></html>`
    const upstream = new Response(big, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-encoding": "gzip",
        "x-frame-options": "DENY",
        "set-cookie": "evil=1; Path=/",
      },
    })
    const out = await rewritePageBody(
      upstream,
      "/api/pages/_frame/tok",
      true,
      "<script></script>",
    )
    expect(out.headers.get("x-frame-options")).toBeNull()
    expect(out.headers.get("content-encoding")).toBeNull()
    expect(out.headers.get("set-cookie")).toBeNull()
    const text = await out.text()
    expect(text.length).toBe(big.length)
  })

  test("rewritePageBody never injects a body into 204, 205, or 304 text/html responses", async () => {
    for (const status of [204, 205, 304]) {
      const upstream = new Response(null, {
        status,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "evil=1",
        },
      })
      const out = await rewritePageBody(
        upstream,
        "/api/pages/_frame/tok",
        true,
        "<script>/*bridge*/</script>",
      )
      expect(out.status).toBe(status)
      expect(out.headers.get("set-cookie")).toBeNull()
      expect(await out.text()).toBe("")
    }
  })

  test("rewritePageBody handles multi-chunk >32 MiB HTML, Content-Length fast path, stream cancel, and gzipped JSON without ZlibError", async () => {
    // 1. Multi-chunk >32 MiB stream + empty chunk in tail + upstream cancel propagation
    let tailPulled = false
    let upstreamCanceled = false
    const chunkSize = Math.ceil(PREVIEW_HTML_LIMIT / 4) + 100_000
    const chunk = new Uint8Array(chunkSize).fill(97) // "a"
    let sent = 0
    const multiChunk = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent < 4) {
          sent += 1
          controller.enqueue(chunk)
          return
        }
        if (sent === 4) {
          sent += 1
          controller.enqueue(new Uint8Array(0))
          return
        }
        if (sent === 5) {
          sent += 1
          tailPulled = true
          controller.enqueue(new TextEncoder().encode("TAIL"))
          return
        }
        controller.close()
      },
      cancel() {
        upstreamCanceled = true
      },
    })
    const streamed = await rewritePageBody(
      new Response(multiChunk, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
      "/api/pages/_frame/tok",
      true,
    )
    const full = await streamed.text()
    expect(tailPulled).toBe(true)
    expect(full.length).toBe(4 * chunkSize + 4)
    expect(full.endsWith("TAIL")).toBe(true)

    // Cancel propagation on >32 MiB stream
    let sentCancel = 0
    const cancelStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sentCancel += 1
        controller.enqueue(chunk)
      },
      cancel() {
        upstreamCanceled = true
      },
    })
    const cancelRes = await rewritePageBody(
      new Response(cancelStream, {
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
      "/api/pages/_frame/tok",
      true,
    )
    await cancelRes.body?.cancel()
    expect(upstreamCanceled).toBe(true)
    // 4 chunks cross PREVIEW_HTML_LIMIT (+1 default ReadableStream highWaterMark pre-pull).
    expect(sentCancel).toBeLessThanOrEqual(5)

    // 2. Content-Length > PREVIEW_HTML_LIMIT fast path skips buffering completely
    let fastPathRead = false
    const fastBody = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          fastPathRead = true
          controller.enqueue(new TextEncoder().encode("<html>fast</html>"))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const fastRes = await rewritePageBody(
      new Response(fastBody, {
        headers: {
          "content-type": "text/html",
          "content-length": String(PREVIEW_HTML_LIMIT + 1_000_000),
          "content-encoding": "gzip",
          "set-cookie": "evil=1",
        },
      }),
      "/api/pages/_frame/tok",
      true,
    )
    expect(fastPathRead).toBe(false)
    expect(fastRes.headers.get("content-encoding")).toBeNull()
    expect(fastRes.headers.get("set-cookie")).toBeNull()
    expect(await fastRes.text()).toBe("<html>fast</html>")

    // 3. Real HTTP gzipped JSON through fetch -> rewritePageBody -> pageFrameCors & stripDirectPageHeaders
    const payload = JSON.stringify({ pong: 42, note: "compressed".repeat(40) })
    const gzipped = Bun.gzipSync(Buffer.from(payload))
    const upstreamSrv = Bun.serve({
      port: 0,
      fetch() {
        return new Response(gzipped, {
          headers: {
            "content-type": "application/json",
            "content-encoding": "gzip",
            "content-length": String(gzipped.byteLength),
            "access-control-allow-origin": "*",
            "access-control-allow-private-network": "true",
            "set-cookie": "evil=1; Path=/",
          },
        })
      },
    })
    try {
      const fetched1 = await fetch(
        `http://127.0.0.1:${upstreamSrv.port}/api/ping`,
      )
      const framedJson = pageFrameCors(
        new Request("http://127.0.0.1/api/pages/_frame/tok/api/ping", {
          headers: { origin: "null" },
        }),
        await rewritePageBody(fetched1, "/api/pages/_frame/tok", true),
        "dev",
      )
      expect(framedJson.headers.get("content-encoding")).toBeNull()
      expect(framedJson.headers.get("set-cookie")).toBeNull()
      expect(await framedJson.json()).toEqual(JSON.parse(payload))

      const fetched2 = await fetch(
        `http://127.0.0.1:${upstreamSrv.port}/api/ping`,
      )
      const directJson = stripDirectPageHeaders(
        await rewritePageBody(fetched2, "/api/pages/demo"),
      )
      expect(directJson.headers.get("content-encoding")).toBeNull()
      expect(directJson.headers.get("access-control-allow-origin")).toBeNull()
      expect(
        directJson.headers.get("access-control-allow-private-network"),
      ).toBeNull()
      expect(directJson.headers.get("set-cookie")).toBeNull()
      expect(await directJson.json()).toEqual(JSON.parse(payload))
    } finally {
      upstreamSrv.stop(true)
    }

    // 4. Preview frame hardening: Origin: " * ", Set-Cookie, PNA, 205, >2 MB stream
    const previewRes = previewFrameCors(
      new Request("http://127.0.0.1/api/preview/frame/tok/api/ping", {
        headers: {
          origin: " * ",
          "access-control-request-headers": "content-type",
        },
      }),
      new Response("ok", {
        headers: {
          "access-control-allow-private-network": "true",
          "set-cookie": "evil=1",
          vary: "Origin",
        },
      }),
    )
    expect(previewRes.headers.get("access-control-allow-origin")).toBe("null")
    expect(previewRes.headers.get("access-control-allow-headers")).toBeNull()
    expect(
      previewRes.headers.get("access-control-allow-private-network"),
    ).toBeNull()
    expect(previewRes.headers.get("set-cookie")).toBeNull()
    expect(
      (previewRes.headers.get("vary") ?? "")
        .split(",")
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v === "origin"),
    ).toHaveLength(1)

    const preview205 = await rewritePreviewBody(
      new Response(null, {
        status: 205,
        headers: { "content-type": "text/html", "set-cookie": "evil=1" },
      }),
      "/api/preview/frame/tok/",
    )
    expect(preview205.status).toBe(205)
    expect(preview205.headers.get("set-cookie")).toBeNull()
    expect(await preview205.text()).toBe("")

    expect(PREVIEW_HTML_LIMIT).toBe(32 * 1024 * 1024)
    const bigPreview = `<html>${"p".repeat(PREVIEW_HTML_LIMIT + 50)}</html>`
    const previewBigRes = await rewritePreviewBody(
      new Response(bigPreview, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "evil=1",
        },
      }),
      "/api/preview/frame/tok/",
    )
    expect(previewBigRes.headers.get("set-cookie")).toBeNull()
    const previewBigText = await previewBigRes.text()
    expect(previewBigText.length).toBe(bigPreview.length)
    expect(previewBigText).not.toContain("<base ")
  })

  test("rewritePreviewBody injects FRAME_STORAGE_SHIM, rewrites local crossorigin chunks and 3xx redirects, and preserves external CDN tags", async () => {
    const html =
      '<!doctype html><html><head>' +
      '<link rel="stylesheet" crossorigin href="/chunk-1.css">' +
      '<script type="module" crossorigin src="/chunk-2.js"></script>' +
      '<script type="module" src="./local.js"></script>' +
      '<script type="module" crossorigin src="https://cdn.example/lib.js"></script>' +
      '<link rel="stylesheet" crossorigin="anonymous" href="//cdn.example/s.css">' +
      "</head><body></body></html>"
    const res = await rewritePreviewBody(
      new Response(html, { headers: { "content-type": "text/html" } }),
      "/api/preview/frame/tok/",
    )
    const out = await res.text()
    expect(out).toContain(FRAME_STORAGE_SHIM)
    expect(out).toContain('<base href="/api/preview/frame/tok/">')
    expect(out).toContain(
      '<link rel="stylesheet" crossorigin="use-credentials" href="/api/preview/frame/tok/chunk-1.css">',
    )
    expect(out).toContain(
      '<script data-cfasync="false" type="module" crossorigin="use-credentials" src="/api/preview/frame/tok/chunk-2.js">',
    )
    expect(out).toContain(
      '<script data-cfasync="false" type="module" src="./local.js" crossorigin="use-credentials">',
    )
    // External CDN assets must keep anonymous crossorigin (third-party ACAO: * rejects use-credentials).
    expect(out).toContain(
      '<script data-cfasync="false" type="module" crossorigin src="https://cdn.example/lib.js">',
    )
    expect(out).toContain(
      '<link rel="stylesheet" crossorigin="anonymous" href="//cdn.example/s.css">',
    )

    const redir = await rewritePreviewBody(
      new Response(null, { status: 302, headers: { location: "/dashboard" } }),
      "/api/preview/frame/tok/",
    )
    expect(redir.headers.get("location")).toBe(
      "/api/preview/frame/tok/dashboard",
    )

    const extRedir = await rewritePreviewBody(
      new Response(null, {
        status: 302,
        headers: { location: "https://external.example/ok" },
      }),
      "/api/preview/frame/tok/",
    )
    expect(extRedir.headers.get("location")).toBe("https://external.example/ok")
  })

  test("FRAME_STORAGE_SHIM defaults credentials on same-host requests and preserves third-party CORS requests", async () => {
    const vm = await import("node:vm")
    const inner = FRAME_STORAGE_SHIM.slice(
      FRAME_STORAGE_SHIM.indexOf(">") + 1,
      -"</script>".length,
    )
    const fetched: Array<{ input: unknown; init: Record<string, unknown> | undefined }> = []
    const esCalls: Array<{ url: string; cfg: Record<string, unknown> }> = []
    class FakeXHR {
      withCredentials = false
      open(_m: string, _u: string) {}
      send() {}
    }
    class FakeES {
      constructor(u: string, c: Record<string, unknown>) {
        esCalls.push({ url: u, cfg: c })
      }
    }
    const sandbox: Record<string, unknown> = {
      URL,
      Promise,
      Object,
      Array,
      String,
      Map,
      Uint8Array,
      DOMException,
      setTimeout,
      clearTimeout,
      document: { baseURI: "https://open-bot.test/api/preview/frame/tok/" },
      fetch: (input: unknown, init?: Record<string, unknown>) => {
        fetched.push({ input, init })
        return Promise.resolve({})
      },
      XMLHttpRequest: FakeXHR,
      EventSource: FakeES,
      navigator: {},
      origin: "null",
      location: { origin: "null" },
      isSecureContext: true,
    }
    sandbox.window = sandbox
    vm.createContext(sandbox)
    vm.runInContext(inner, sandbox)

    const winFetch = sandbox.fetch as (i: unknown, n?: Record<string, unknown>) => Promise<unknown>
    await winFetch("api/items")
    await winFetch("https://open-bot.test/api/preview/frame/tok/api/items")
    await winFetch("https://api.third-party.example/data")
    expect(fetched[0]?.init?.credentials).toBe("include")
    expect(fetched[1]?.init?.credentials).toBe("include")
    expect(fetched[2]?.init?.credentials).toBeUndefined()

    const Xhr = sandbox.XMLHttpRequest as typeof FakeXHR
    const localXhr = new Xhr()
    localXhr.open("GET", "api/items")
    localXhr.send()
    expect(localXhr.withCredentials).toBe(true)

    const extXhr = new Xhr()
    extXhr.open("GET", "https://api.third-party.example/data")
    extXhr.send()
    expect(extXhr.withCredentials).toBe(false)

    const Es = sandbox.EventSource as typeof FakeES
    new Es("api/live", {})
    new Es("https://api.third-party.example/stream", {})
    expect(esCalls[0]?.cfg.withCredentials).toBe(true)
    expect(esCalls[1]?.cfg.withCredentials).toBeUndefined()
  })

  test("stripPreviewRequestHeaders strips forged language and injects instance language", () => {
    const stripped = stripPreviewRequestHeaders(
      new Headers({ "x-open-bot-language": "forged", cookie: "a=1" }),
      null,
    )
    expect(stripped.get("x-open-bot-language")).toBeNull()
    expect(stripped.get("cookie")).toBeNull()

    const localized = stripPreviewRequestHeaders(
      new Headers({ "x-open-bot-language": "forged" }),
      { page: "p", owner: "o" },
      "fr",
    )
    expect(localized.get("x-open-bot-language")).toBe("fr")
    expect(localized.get("x-open-bot-page-token")).toBe("p")
    expect(localized.get("x-open-bot-owner-token")).toBe("o")
  })

  test("rewritePageBody injects shim, extraHead, base on root, omits base on documentRelative", async () => {
    const upstream = new Response(
      '<!doctype html><html><head><link rel="stylesheet" href="/a.css"></head><body><script src="/app.js"></script></body></html>',
      { headers: { "content-type": "text/html", "content-encoding": "gzip" } },
    )
    const rootRes = await rewritePageBody(
      upstream.clone(),
      "/api/pages/_frame/tok",
      true,
      "<script>/*bridge*/</script>",
      false,
    )
    expect(rootRes.headers.get("content-encoding")).toBeNull()
    const rootHtml = await rootRes.text()
    expect(rootHtml).toContain(FRAME_STORAGE_SHIM)
    expect(rootHtml).toContain("<script>/*bridge*/</script>")
    expect(rootHtml).toContain('<base href="/api/pages/_frame/tok/">')
    expect(rootHtml).toContain('href="/api/pages/_frame/tok/a.css"')

    const nestedRes = await rewritePageBody(
      upstream,
      "/api/pages/_frame/tok",
      true,
      "<script>/*bridge*/</script>",
      true,
    )
    const nestedHtml = await nestedRes.text()
    expect(nestedHtml).not.toContain("<base ")
    expect(nestedHtml).toContain('href="/api/pages/_frame/tok/a.css"')
  })

  test("pageFrameCors echoes opaque origin with allow-credentials and requested headers", () => {
    const req = new Request("http://127.0.0.1/api/pages/_frame/tok/api/items", {
      method: "OPTIONS",
      headers: {
        origin: "null",
        "access-control-request-headers": "content-type, x-open-bot-thread",
      },
    })
    const res = pageFrameCors(req, new Response(null, { status: 204 }), "dev")
    expect(res.headers.get("access-control-allow-origin")).toBe("null")
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-open-bot-thread",
    )
    expect(res.headers.get("x-open-bot-build")).toBe("dev")
  })

  test("pageFrameCors replaces upstream wildcard ACAO, rejects Origin: *, filters sensitive ACRH, deduplicates Vary, and strips Set-Cookie (#395)", () => {
    const req = new Request("http://127.0.0.1/api/pages/_frame/tok/api/ping", {
      headers: {
        origin: "*",
        "access-control-request-headers": "content-type",
      },
    })
    const upstream = Response.json(
      { pong: 1 },
      {
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods":
            "GET, POST, PUT, PATCH, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type",
          vary: "Access-Control-Request-Headers",
          "set-cookie": "ob_session=forged; Path=/",
        },
      },
    )
    const res = pageFrameCors(req, upstream, "dev")
    expect(res.headers.get("access-control-allow-origin")).toBe("null")
    expect(res.headers.get("access-control-allow-credentials")).toBe("true")
    expect(res.headers.get("access-control-allow-headers")).toBeNull()
    expect(res.headers.get("set-cookie")).toBeNull()
    const varyTokens = (res.headers.get("vary") ?? "")
      .split(",")
      .map((t) => t.trim().toLowerCase())
    expect(
      varyTokens.filter((t) => t === "access-control-request-headers"),
    ).toHaveLength(1)
    expect(varyTokens.filter((t) => t === "origin")).toHaveLength(1)

    expect(
      sanitizeCorsRequestHeaders(
        "content-type, authorization, cookie, x-open-bot-page-token, x-open-bot-owner-token, x-open-bot-webhook-secret, x-open-bot-thread",
      ),
    ).toBe("content-type, x-open-bot-thread")
    expect(sanitizeCorsRequestHeaders("bad header\r\n")).toBeNull()

    const stripped = stripDirectPageHeaders(upstream)
    expect(stripped.headers.get("access-control-allow-origin")).toBeNull()
    expect(stripped.headers.get("access-control-allow-methods")).toBeNull()
    expect(stripped.headers.get("access-control-allow-headers")).toBeNull()
    expect(stripped.headers.get("set-cookie")).toBeNull()

    const previewCorsRes = previewFrameCors(
      new Request("https://open-bot.test/api/preview/frame/tok/", {
        method: "OPTIONS",
        headers: {
          origin: "*",
          "access-control-request-headers":
            "content-type, authorization, cookie, x-open-bot-page-token, x-custom",
        },
      }),
      new Response(null, {
        status: 204,
        headers: {
          vary: "Origin, Accept-Encoding",
          "set-cookie": "preview=1",
        },
      }),
    )
    expect(previewCorsRes.headers.get("access-control-allow-origin")).toBe(
      "null",
    )
    expect(previewCorsRes.headers.get("access-control-allow-credentials")).toBe(
      "true",
    )
    expect(previewCorsRes.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-custom",
    )
    expect(previewCorsRes.headers.get("set-cookie")).toBeNull()
    expect(previewCorsRes.headers.get("vary")).toBe(
      "Origin, Accept-Encoding, Access-Control-Request-Headers",
    )
  })

  test("parsePageFramePath, sanitizePluginRest, rewritePageRedirectLocation, rewritePreviewCss, forwardableCloseCode", () => {
    const token = "A".repeat(43)
    expect(parsePageFramePath(`/api/pages/_frame/${token}/api/items`)).toEqual({
      token,
      rest: "/api/items",
    })
    expect(parsePageFramePath(`/api/pages/_frame/${token}/..%2fetc`)).toBeNull()
    expect(sanitizePluginRest("//evil")).toBeNull()
    expect(
      rewritePageRedirectLocation("/app", `/api/pages/_frame/${token}`),
    ).toBe(`/api/pages/_frame/${token}/app`)
    expect(rewritePreviewCss("body{background:url('/x.png')}", "/p")).toContain(
      "url('/p/x.png')",
    )
    expect(rewritePreviewHtml("<a href='/x'>x</a>", "/p")).toContain(
      "href='/p/x'",
    )
    expect(sanitizePluginRest("/%2e%2e/secret")).toBeNull()
    expect(sanitizePluginRest("/%09/evil.com")).toBeNull()
    expect(sanitizePluginRest("/foo%0aheader")).toBeNull()
    expect(sanitizePluginRest("/foo%7fbar")).toBeNull()
    expect(forwardableCloseCode(1000)).toBe(1000)
    expect(forwardableCloseCode(1005)).toBeUndefined()
    expect(forwardableCloseCode(1006)).toBeUndefined()
    expect(forwardableCloseCode(1008)).toBe(1008)
    expect(forwardableCloseCode(4001)).toBe(4001)
  })

  test("plugin-dev.ts bundles cleanly as a standalone single-file Bun artifact", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plugin-dev-bundle-"))
    try {
      const outFile = join(tmp, "plugin-dev.js")
      const res = Bun.spawnSync(
        [
          process.execPath,
          "build",
          "--target=bun",
          join(import.meta.dir, "../../../scripts/plugin-dev.ts"),
          "--outfile",
          outFile,
        ],
        { timeout: 30_000 },
      )
      expect(res.success, res.stderr.toString()).toBe(true)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
