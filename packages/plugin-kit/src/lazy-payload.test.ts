// Docs-truth harness for the plugin-creator `payloads.md` card: the lazy
// second-payload recipe is only documentation, so its mechanical claims are
// pinned here against the real bundler and the real install layouts
// (#292/#294). The card's fenced blocks are the example — every `#### <path>`
// heading followed by a fence is extracted verbatim into a temp checkout, so
// the prose can never drift from what actually builds and serves.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { validatePluginManifest } from "./manifest"

const repoRoot = join(import.meta.dir, "../../..")
const card = readFileSync(
  join(repoRoot, "images/opencode/seed/skills/plugin-creator/payloads.md"),
  "utf8",
)
const PLUGIN_ID = "lazy-demo"
const VENDOR_ROUTE = "/vendor-renderer.js"

// `#### <path>` followed by one fenced block → path → code.
function exampleFiles(markdown: string): Record<string, string> {
  const out: Record<string, string> = {}
  const pattern = /^#### (\S+)\n\n```[^\n]*\n([\s\S]*?)\n```/gm
  for (const match of markdown.matchAll(pattern)) {
    out[match[1] ?? ""] = match[2] ?? ""
  }
  return out
}

const files = exampleFiles(card)

// A throwaway port the way the testing card teaches it: never the live
// 4740-4759 range, never an assumed number.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      const port = typeof address === "object" && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

type Running = {
  proc: ReturnType<typeof Bun.spawn>
  port: number
  token: string
}

async function startServer(
  entry: string,
  env: Record<string, string>,
): Promise<Running> {
  const port = await freePort()
  const token = "a".repeat(64)
  const proc = Bun.spawn([process.execPath, "run", entry], {
    env: {
      ...process.env,
      OPEN_BOT_PAGE_PORT: String(port),
      OPEN_BOT_PAGE_TOKEN: token,
      OPEN_BOT_PLUGIN_ID: PLUGIN_ID,
      ...env,
    },
    stdout: "ignore",
    stderr: "pipe",
  })
  let up = false
  for (let attempt = 0; attempt < 100 && !up; attempt++) {
    up = await fetch(`http://127.0.0.1:${port}/healthz`)
      .then((res) => res.ok)
      .catch(() => false)
    if (!up) await Bun.sleep(100)
  }
  if (!up) {
    const log = await new Response(proc.stderr).text()
    proc.kill()
    throw new Error(`page server did not come up:\n${log}`)
  }
  return { proc, port, token }
}

async function stopServer(running: Running) {
  running.proc.kill()
  await running.proc.exited
}

function get(running: Running, path: string, auth = true) {
  return fetch(`http://127.0.0.1:${running.port}${path}`, {
    headers: auth ? { "x-open-bot-page-token": running.token } : {},
  })
}

let checkout = ""
let bundle = ""

beforeAll(() => {
  checkout = mkdtempSync(join(tmpdir(), "ob-lazy-payload-"))
  for (const [path, code] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true })
    writeFileSync(join(checkout, path), `${code}\n`)
  }
  // The scaffold's untouched frontend files the recipe does not change.
  writeFileSync(
    join(checkout, "server/index.html"),
    `<!doctype html>
<html>
  <head><meta charset="utf-8" /><link rel="stylesheet" href="./styles.css" /></head>
  <body><p id="status">loading</p><script type="module" src="./app.ts"></script></body>
</html>
`,
  )
  writeFileSync(join(checkout, "server/styles.css"), "body { margin: 0 }\n")

  // The exact command the control plane runs at install (buildPluginUi in
  // apps/control/src/plugin-artifact.ts: process.execPath, --compile,
  // --target=browser, the ui source, one --outdir).
  const out = join(checkout, ".build")
  const build = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      "--target=browser",
      join(checkout, "server/index.html"),
      "--outdir",
      out,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  if (build.exitCode !== 0) {
    throw new Error(
      `bun build failed:\n${build.stderr.toString()}${build.stdout.toString()}`,
    )
  }
  const produced = readdirSync(out).filter((name) => name.endsWith(".html"))
  if (produced.length !== 1) {
    throw new Error(`the build produced ${produced.length} HTML files`)
  }
  bundle = readFileSync(join(out, produced[0] ?? ""), "utf8")
})

afterAll(() => {
  rmSync(checkout, { recursive: true, force: true })
})

describe("plugin-creator payloads.md card", () => {
  test("the card documents the review windows and the bundle cap", () => {
    for (const expected of [
      "1,000,000 chars",
      "2,000,000 chars",
      "8,388,608 bytes",
    ]) {
      expect(card).toContain(expected)
    }
    // The recipe's five rules are named, so a reader cannot skip one.
    expect(card).toContain("Never import it with a literal specifier")
    expect(card).toContain("from `fetch()` after `authorized()`")
    expect(card).toContain("both install modes")
    expect(card).toContain("Text payloads only")
  })

  test("the example is complete and its manifest validates", () => {
    expect(Object.keys(files).sort()).toEqual([
      "open-bot.plugin.json",
      "server/app.ts",
      "server/server.ts",
      "server/vendor-renderer.js",
    ])
    const manifest = JSON.parse(files["open-bot.plugin.json"] ?? "{}")
    expect(validatePluginManifest(manifest)).toMatchObject({ ok: true })
    const declared = (manifest.files as { name: string; source: string }[]).map(
      (file) => file.name,
    )
    expect(declared).toContain("vendor-renderer.js")
    expect(manifest.dashboard.pages).toEqual({
      entry: "server.ts",
      ui: "server/index.html",
    })
    // The vendor file is its own payload, and the page reaches it at runtime.
    expect(files["server/app.ts"]).toContain(
      'new URL("vendor-renderer.js", document.baseURI).href',
    )
    // No executable line imports the vendor by literal specifier (the comment
    // that warns against it does mention it).
    const code = (files["server/app.ts"] ?? "")
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("//"))
      .join("\n")
    expect(code).not.toMatch(/import\(\s*["']\.\/vendor-renderer\.js["']/)
  })

  test("the installer's build leaves the vendor payload out of the bundle", () => {
    // A literal import("./vendor-renderer.js") would have inlined the vendor
    // code here; the computed import keeps it a sibling payload.
    expect(bundle).not.toContain("rendered:")
    expect(bundle).toContain("vendor-renderer.js")
  })

  test("the page server serves the sibling payload from the frozen install layout", async () => {
    // syncPluginTools flattens files[] next to the tools and the control
    // plane hands the built bundle over as OPEN_BOT_PAGE_UI.
    const bin = join(
      mkdtempSync(join(tmpdir(), "ob-lazy-bin-")),
      "usr-local-bin",
    )
    mkdirSync(bin, { recursive: true })
    const installed = (name: string) =>
      join(bin, `ob-plugin-${PLUGIN_ID}-${name}`)
    copyFileSync(join(checkout, "server/server.ts"), installed("server.ts"))
    copyFileSync(
      join(checkout, "server/vendor-renderer.js"),
      installed("vendor-renderer.js"),
    )
    writeFileSync(installed("ui.html"), bundle)
    const running = await startServer(installed("server.ts"), {
      OPEN_BOT_PAGE_UI: installed("ui.html"),
    })
    try {
      const page = await get(running, "/")
      expect(page.status).toBe(200)
      expect(page.headers.get("content-type")).toContain("text/html")
      expect(await page.text()).not.toContain("rendered:")

      // The payload route sits behind the page token.
      const denied = await get(running, VENDOR_ROUTE, false)
      expect(denied.status).toBe(401)

      const vendor = await get(running, VENDOR_ROUTE)
      expect(vendor.status).toBe(200)
      expect(vendor.headers.get("content-type")).toContain("text/javascript")
      expect(await vendor.text()).toBe(
        `${files["server/vendor-renderer.js"]}\n`,
      )
    } finally {
      await stopServer(running)
      rmSync(dirname(bin), { recursive: true, force: true })
    }
  }, 20_000)

  test("the page server serves the sibling payload from a local checkout layout", async () => {
    // Local installs, ob-preview and bun test run the checkout copy.
    const running = await startServer(join(checkout, "server/server.ts"), {})
    try {
      const page = await get(running, "/")
      expect(page.status).toBe(200)
      expect(await page.text()).toContain("<script")
      const vendor = await get(running, VENDOR_ROUTE)
      expect(vendor.status).toBe(200)
      expect(vendor.headers.get("content-type")).toContain("text/javascript")
      expect(await vendor.text()).toBe(
        `${files["server/vendor-renderer.js"]}\n`,
      )
    } finally {
      await stopServer(running)
    }
  }, 20_000)
})
