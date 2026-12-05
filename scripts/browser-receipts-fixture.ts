// Runs only in the disposable, offline desktop created by the host verifier.
import { readFileSync } from "node:fs"
import {
  type CdpSocket,
  evaluate,
  fetchBrowserEpoch,
  listPageTargets,
  openSocket,
  type PageTarget,
  writeActiveTabId,
} from "/opt/open-bot/nav/cdp.ts"

const session = "receipt-fixture"
const port = 9224
const origin = "http://127.0.0.1:4899"
const mode = process.argv[2]
type FixtureReceipt = {
  url?: string
  title?: string
  text?: string
  pageHeight?: number
  elements?: unknown[]
  value?: { path?: string }
  navigation?: {
    outcome?: string
    dispatch?: string
    code?: string
    dialog?: { hasBrowserHandler?: boolean }
  }
}

if (mode === "--serve") {
  const counts = new Map<string, number>()
  let effects = 0
  Bun.serve({
    hostname: "127.0.0.1",
    port: 4899,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/__state")
        return Response.json({ counts: Object.fromEntries(counts), effects })
      counts.set(path, (counts.get(path) ?? 0) + 1)
      if (path === "/effect") {
        effects++
        return Response.json({ effects })
      }
      if (path === "/redirect")
        return Response.redirect(
          `${origin}/ready?opaque=SYNTHETIC-URL-SECRET#SYNTHETIC-FRAGMENT`,
          302,
        )
      if (path === "/delayed") {
        let cancelled = false
        return new Response(
          new ReadableStream({
            async start(c) {
              c.enqueue(
                new TextEncoder().encode(
                  "<!doctype html><head><title>Delayed document</title></head>",
                ),
              )
              await Bun.sleep(800)
              if (cancelled) return
              c.enqueue(
                new TextEncoder().encode(
                  "<body><h1>Readable destination</h1></body>",
                ),
              )
              c.close()
            },
            cancel() {
              cancelled = true
            },
          }),
          { headers: { "content-type": "text/html" } },
        )
      }
      if (path === "/draft")
        return new Response(
          `<!doctype html><title>Draft fixture</title><button id="arm">Arm draft</button><textarea id="draft"></textarea><script>arm.onclick=()=>{draft.value="synthetic draft";onbeforeunload=e=>{e.preventDefault();e.returnValue=""}}</script>`,
          { headers: { "content-type": "text/html" } },
        )
      if (path === "/busy")
        return new Response(
          "<!doctype html><title>Busy fixture</title><script>while(true){}</script>",
          { headers: { "content-type": "text/html" } },
        )
      return new Response(
        "<!doctype html><title>Ready fixture</title><h1>Ready document</h1><textarea id=field></textarea>",
        { headers: { "content-type": "text/html" } },
      )
    },
  })
} else if (mode === "--baseline" || mode === "--verify") {
  const assertions: string[] = []
  function check(condition: unknown, label: string): asserts condition {
    if (!condition) throw new Error(label)
    assertions.push(label)
  }
  async function state() {
    return (await (await fetch(`${origin}/__state`)).json()) as {
      counts: Record<string, number>
      effects: number
    }
  }
  async function cli(tool: "chrome" | "page", ...args: string[]) {
    const started = performance.now()
    const proc = Bun.spawn(
      [`/usr/local/bin/ob-${tool}`, "--session", session, ...args],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    let body: FixtureReceipt = {}
    try {
      body = JSON.parse(stdout)
    } catch {}
    return {
      code,
      body,
      stderr,
      stdout,
      ms: Math.round(performance.now() - started),
    }
  }
  async function target(): Promise<PageTarget> {
    const result = (await (
      await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        method: "PUT",
      })
    ).json()) as PageTarget
    writeActiveTabId(session, result.id)
    return result
  }
  async function wait(
    check: () => boolean | Promise<boolean>,
    label: string,
    ms = 5000,
  ) {
    const end = Date.now() + ms
    do {
      if (await check()) return
      await Bun.sleep(50)
    } while (Date.now() < end)
    throw new Error(label)
  }
  async function nativeEscape() {
    const proc = Bun.spawn(["xdotool", "key", "Escape"], {
      env: { ...process.env, DISPLAY: ":2" },
      stdout: "ignore",
      stderr: "pipe",
    })
    if (await proc.exited) throw new Error("fixture native Escape failed")
    await Bun.sleep(150)
  }
  async function timings() {
    const chrome: number[] = [],
      page: number[] = []
    for (let i = 0; i < 5; i++) {
      const url = await cli("chrome", "url"),
        read = await cli("page", "read")
      check(url.code === 0 && read.code === 0, "healthy inspection succeeds")
      chrome.push(url.ms)
      page.push(read.ms)
    }
    const median = (samples: number[]) =>
      samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]
    return { chromeUrlMs: median(chrome), pageReadMs: median(page) }
  }

  const first = await target()
  const warm = await cli("chrome", "navigate", `${origin}/ready`)
  check(warm.code === 0, `initial fixture navigation: ${warm.stderr}`)
  if (mode === "--baseline") {
    console.log(JSON.stringify({ baseline: await timings() }))
  } else {
    const beforeDelayed = (await state()).counts["/delayed"] ?? 0
    const delayed = await cli("chrome", "navigate", `${origin}/delayed`)
    check(
      delayed.code === 0 && delayed.body.navigation?.outcome === "ready",
      `delayed document becomes ready: ${delayed.stderr}`,
    )
    check(
      delayed.body.text?.includes("Readable destination"),
      "receipt is from the destination, not the old document",
    )
    check(
      (await state()).counts["/delayed"] === beforeDelayed + 1,
      "one navigation dispatch for delayed document",
    )

    const beforeNew = (await state()).counts["/ready"] ?? 0
    const made = await cli("chrome", "tab", "new", `${origin}/ready`)
    check(
      made.code === 0 && made.body.navigation?.outcome === "ready",
      `new tab has observed arrival: ${made.stderr}`,
    )
    check(
      (await state()).counts["/ready"] === beforeNew + 1,
      "new tab navigates once",
    )
    const active = (await listPageTargets(port)).find(
      (row) => row.id !== first.id && row.url === `${origin}/ready`,
    )
    if (!active) throw new Error("new fixture target not found")

    const redirected = await cli("chrome", "navigate", `${origin}/redirect`)
    check(
      redirected.code === 0 && redirected.body.url === `${origin}/ready`,
      "redirect reports observed sanitized destination",
    )
    check(
      !redirected.stdout.includes("SYNTHETIC-URL-SECRET") &&
        !redirected.stdout.includes("SYNTHETIC-FRAGMENT"),
      "redirect receipt redacts URL credentials",
    )
    const inspected = await cli(
      "chrome",
      "eval",
      "new Promise(r=>setTimeout(()=>r({title:document.title,path:location.pathname}),50))",
    )
    check(
      inspected.code === 0 && inspected.body.value?.path === "/ready",
      "immediate post-navigation eval uses current context",
    )
    const same = await cli(
      "chrome",
      "navigate",
      `${origin}/ready?opaque=SYNTHETIC-URL-SECRET#new-fragment`,
    )
    check(
      same.code === 0 && same.body.navigation?.outcome === "ready",
      "same-document navigation settles",
    )
    const failed = await cli(
      "chrome",
      "navigate",
      "http://127.0.0.1:1/unreachable",
    )
    check(
      failed.code !== 0 && failed.body.navigation?.outcome === "failed",
      "a real failed load is not fabricated as successful arrival",
    )
    await cli("chrome", "navigate", `${origin}/ready`)

    const socket = await openSocket(active.webSocketDebuggerUrl)
    try {
      await evaluate(
        socket,
        "document.documentElement.remove();setTimeout(()=>location.reload(),1200)",
      )
      const loading = await cli("page", "read")
      check(
        loading.code === 0 && loading.body.navigation?.outcome === "loading",
        `rootless read is explicitly loading: ${loading.stderr}`,
      )
      check(
        loading.body.elements?.length === 0 && loading.body.pageHeight === 0,
        "rootless read is null-safe",
      )
    } finally {
      socket.close()
    }
    await Bun.sleep(1300)

    const effectsBefore = (await state()).effects
    const changed = await cli(
      "chrome",
      "eval",
      `fetch('/effect',{method:'POST'}).then(()=>{location.href='/ready';return new Promise(r=>setTimeout(r,400))})`,
    )
    check(
      changed.code !== 0 && changed.body.navigation?.outcome === "unknown",
      "authored eval context loss is an explicit unknown outcome",
    )
    check(
      (await state()).effects === effectsBefore + 1,
      "authored eval effect is not replayed",
    )

    const draftTarget = await target()
    const draft = await cli("chrome", "navigate", `${origin}/draft`)
    check(draft.code === 0, `draft fixture loaded: ${draft.stderr}`)
    const dir = `/home/agent/.open-bot/devtools/${session}`
    await wait(() => {
      try {
        return (
          JSON.parse(readFileSync(`${dir}/viewport-applied.json`, "utf8"))
            .targetId === draftTarget.id
        )
      } catch {
        return false
      }
    }, "persistent recorder attached to the draft")
    const events: { type: string; hasBrowserHandler: boolean }[] = []
    const controller: CdpSocket = await openSocket(
      draftTarget.webSocketDebuggerUrl,
      (message: unknown) => {
        const raw = message as {
          method?: string
          params?: { type?: string; hasBrowserHandler?: boolean }
        }
        if (raw.method === "Page.javascriptDialogOpening")
          events.push({
            type: String(raw.params?.type ?? ""),
            hasBrowserHandler: raw.params?.hasBrowserHandler === true,
          })
      },
    )
    try {
      await controller.call("Page.enable")
      await controller.call("Page.bringToFront")
      const point = (await evaluate(
        controller,
        "(()=>{const r=document.getElementById('arm').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()",
      )) as { x: number; y: number }
      await controller.call("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...point,
        button: "left",
        clickCount: 1,
      })
      await controller.call("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...point,
        button: "left",
        clickCount: 1,
      })
      check(
        await evaluate(
          controller,
          "navigator.userActivation.hasBeenActive && draft.value==='synthetic draft'",
        ),
        "draft guard armed with a trusted interaction",
      )
      const draftHits = (await state()).counts["/draft"]
      const reload = await cli("chrome", "reload")
      check(
        reload.code !== 0 &&
          reload.body.navigation?.outcome === "blocked_dialog",
        `reload surfaces a native dialog: ${reload.stderr}`,
      )
      check(
        reload.body.navigation.dialog?.hasBrowserHandler === true,
        "native browser handler remains available",
      )
      const effects = (await state()).effects
      const blocked = await cli(
        "chrome",
        "eval",
        "fetch('/effect',{method:'POST'})",
      )
      check(
        blocked.code !== 0 &&
          blocked.body.navigation?.outcome === "blocked_dialog",
        `later eval sees the persistent dialog: ${blocked.stderr}`,
      )
      check(
        blocked.body.navigation.dispatch === "not_sent",
        "blocked eval is not dispatched",
      )
      await nativeEscape()
      await wait(async () => {
        const read = await cli("page", "read")
        return read.code === 0
      }, "page reads resume after explicit native cancellation")
      check(
        await evaluate(controller, "draft.value==='synthetic draft'"),
        "native cancellation preserves the exact draft",
      )
      check(
        (await state()).counts["/draft"] === draftHits && events.length === 1,
        "reload was not repeated after cancellation",
      )
      check(
        (await state()).effects === effects,
        "blocked eval never executes after dialog resolution",
      )

      const prompt = await cli(
        "chrome",
        "eval",
        "prompt('SYNTHETIC-DIALOG-SECRET','SYNTHETIC-PROMPT-SECRET')",
      )
      check(
        prompt.body.navigation?.outcome === "blocked_dialog",
        "authored prompt is reported without automatic handling",
      )
      const journal = readFileSync(
        `${dir}/dialog-${draftTarget.id}.json`,
        "utf8",
      )
      const log = readFileSync(`${dir}/events.jsonl`, "utf8")
      check(
        !`${journal}${log}${prompt.stdout}${prompt.stderr}`.includes(
          "SYNTHETIC-DIALOG-SECRET",
        ) &&
          !`${journal}${log}${prompt.stdout}${prompt.stderr}`.includes(
            "SYNTHETIC-PROMPT-SECRET",
          ),
        "dialog text and prompt defaults are absent from retained/printed data",
      )
      await nativeEscape()
      await wait(
        async () => (await cli("page", "read")).code === 0,
        "prompt close reaches the recorder",
      )
      // Fixture cleanup only: production never removes beforeunload guards.
      await evaluate(controller, "onbeforeunload=null")
    } finally {
      controller.close()
    }

    const busyTarget = await target()
    const busy = await cli("chrome", "navigate", `${origin}/busy`)
    check(
      busy.code !== 0 && busy.body.navigation?.outcome !== "ready",
      "a blocked renderer is not fabricated as successful navigation",
    )
    check(
      (await listPageTargets(port)).some((row) => row.id === busyTarget.id),
      "an unverified live target is not closed",
    )
    await fetch(`http://127.0.0.1:${port}/json/close/${busyTarget.id}`) // Owned fixture cleanup.
    const crashTarget = await target()
    const crashController = await openSocket(crashTarget.webSocketDebuggerUrl)
    const crashHits = (await state()).counts["/delayed"]
    try {
      const pending = cli("chrome", "navigate", `${origin}/delayed`)
      await wait(
        async () => (await state()).counts["/delayed"] > crashHits,
        "navigation started before the renderer crash",
      )
      const crash = crashController.call("Page.crash").catch(() => null)
      const receipt = await pending
      check(
        receipt.code !== 0 &&
          receipt.body.navigation?.outcome === "failed" &&
          receipt.body.navigation?.code === "target_crashed",
        `positive renderer crash is distinguished: ${receipt.stderr}`,
      )
      check(
        (await state()).counts["/delayed"] === crashHits + 1,
        "a crashed navigation is not replayed",
      )
      await crash
    } finally {
      crashController.close()
    }
    await fetch(`http://127.0.0.1:${port}/json/close/${crashTarget.id}`)
    await target()
    const recovered = await cli("chrome", "navigate", `${origin}/ready`)
    check(
      recovered.code === 0,
      "explicit new target recovers a healthy renderer",
    )
    const metrics = await timings()
    const version = (await (
      await fetch(`http://127.0.0.1:${port}/json/version`)
    ).json()) as { Browser?: string }
    console.log(
      JSON.stringify({
        passed: assertions.length,
        assertions,
        candidate: metrics,
        browserVersion: version.Browser,
        browserEpoch: await fetchBrowserEpoch(port),
      }),
    )
  }
} else throw new Error("expected --serve, --baseline, or --verify")
