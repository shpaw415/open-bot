import { randomBytes } from "node:crypto"
import { join } from "node:path"
import {
  type Catalog,
  initialState,
  resolveStudio,
  update,
  views,
} from "../apps/web/src/theme-studio/model"
import type { PluginManifest } from "../packages/plugin-kit/src/manifest"

// Only compile the repository's own preview. The desktop ships the same
// assets prebuilt next to plugin-dev.js, outside the reviewed directory.
async function assets() {
  const dir = join(import.meta.dir, "theme-studio")
  if (import.meta.path.endsWith(".js")) {
    return {
      js: await Bun.file(join(dir, "index.js")).text(),
      css: await Bun.file(join(dir, "index.css")).text(),
      logo: Bun.file(join(dir, "logo-mark.png")),
    }
  }
  const web = join(import.meta.dir, "../apps/web")
  const build = await Bun.build({
    entrypoints: [join(web, "src/theme-studio/index.tsx")],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const js = build.outputs.find((f) => f.path.endsWith(".js"))
  const css = build.outputs.find((f) => f.path.endsWith(".css"))
  if (!build.success || !js || !css)
    throw new AggregateError(build.logs, "Cannot build theme studio")
  return {
    js: await js.text(),
    css: await css.text(),
    logo: Bun.file(join(web, "public/logo-mark.png")),
  }
}

export async function runThemeStudio(
  manifest: PluginManifest,
  revision: string,
  port: number,
  csrf: (req: Request, host: string) => boolean,
) {
  const dashboard = manifest.dashboard
  if (manifest.worker || (!dashboard?.themes?.length && !dashboard?.appearance))
    throw Error(
      "Theme studio requires dashboard.themes or dashboard.appearance on a desktop plugin",
    )
  const catalog: Catalog = {
    name: manifest.name,
    pluginId: manifest.id,
    revision,
    themes: dashboard.themes ?? [],
    appearance: dashboard.appearance ?? {},
  }
  let state = initialState(catalog)
  const files = await assets()
  const prefix = `/${randomBytes(24).toString("hex")}/`
  const headers = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  }
  const subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const event = () =>
    new TextEncoder().encode(`data: ${JSON.stringify(state)}\n\n`)
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    maxRequestBodySize: 8192,
    async fetch(req, listener) {
      const host = `127.0.0.1:${listener.port}`
      const path = new URL(req.url).pathname
      const origin = req.headers.get("origin")
      if (
        req.headers.get("host") !== host ||
        (origin && origin !== `http://${host}`)
      )
        return new Response(null, { status: 403 })
      if (path === "/logo-mark.png")
        return new Response(files.logo, { headers })
      if (!path.startsWith(prefix)) return new Response(null, { status: 404 })
      const route = path.slice(prefix.length)
      if (route === "control" && req.method === "POST") {
        if (!csrf(req, host)) return new Response(null, { status: 403 })
        try {
          const patch = await req.json()
          state = update(catalog, state, patch)
        } catch (error) {
          return Response.json(
            {
              error: error instanceof Error ? error.message : "Invalid change",
            },
            { status: 400, headers },
          )
        }
        const payload = event()
        for (const sink of subscribers) sink.enqueue(payload)
        return Response.json(state, { headers })
      }
      if (req.method !== "GET") return new Response(null, { status: 405 })
      switch (route) {
        case "":
          return new Response(
            `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"><title>Theme studio · Open-bot</title><link rel="stylesheet" href="index.css"><body><div id="root">Loading theme studio…</div><script type="module" src="index.js"></script></body></html>`,
            {
              headers: {
                ...headers,
                "content-type": "text/html; charset=utf-8",
              },
            },
          )
        case "index.css":
        case "index.js":
          return new Response(route === "index.js" ? files.js : files.css, {
            headers: {
              ...headers,
              "content-type":
                route === "index.js" ? "application/javascript" : "text/css",
            },
          })
        case "catalog":
          return Response.json(catalog, { headers })
        case "state":
          return Response.json(state, { headers })
        case "diagnostics": {
          const { light, dark, ok } = resolveStudio(catalog, state)
          return Response.json(
            { ok, revision, state, light, dark },
            { headers },
          )
        }
        case "events": {
          listener.timeout(req, 0)
          let controller: ReadableStreamDefaultController<Uint8Array>
          const stream = new ReadableStream<Uint8Array>({
            start(sink) {
              controller = sink
              subscribers.add(sink)
              sink.enqueue(event())
            },
            cancel() {
              subscribers.delete(controller)
            },
          })
          return new Response(stream, {
            headers: { ...headers, "content-type": "text/event-stream" },
          })
        }
        default:
          return new Response(null, { status: 404 })
      }
    },
  })
  const url = `http://127.0.0.1:${server.port}${prefix}`
  return {
    ok: true,
    mode: "theme",
    pluginId: manifest.id,
    revision,
    frozen: true,
    url,
    stageUrl: `${url}?stage=1`,
    controlUrl: `${url}control`,
    stateUrl: `${url}state`,
    diagnosticsUrl: `${url}diagnostics`,
    views,
  }
}
