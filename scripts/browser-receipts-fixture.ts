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
  heading?: string
  state?: string
  action?: string
  code?: string
  refused?: boolean
  nextAction?: string
  browserClosed?: boolean
  scope?: string
  window?: { since?: string | null; shown?: number; total?: number }
  origin?: string
  console?: { ts?: number; text?: string; url?: string }[]
  pageHeight?: number
  elements?: unknown[]
  value?: { path?: string }
  dialog?: { type?: string; hasBrowserHandler?: boolean } | null
  navigation?: {
    outcome?: string
    dispatch?: string
    code?: string
    documentChanged?: boolean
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
      if (path === "/alert")
        return new Response(
          "<!doctype html><title>Alert fixture</title><script>alert('SYNTHETIC-DIALOG-SECRET')</script>",
          { headers: { "content-type": "text/html" } },
        )
      // One console line and one error per marker, for the console-scope
      // checks: each navigation must leave its own identifiable entries.
      const log = /^\/log\/([A-Za-z]+)$/.exec(path)
      if (log)
        return new Response(
          `<!doctype html><title>Log fixture</title><script>console.log("fixture console ${log[1]}");console.error("fixture error ${log[1]}")</script>`,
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
  // Native fallback for a dialog the recorder does not track.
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
    const dir = `/home/agent/.open-bot/devtools/${session}`

    // #302: a refused scheme is a typed receipt that opens nothing; a data:
    // URL opens as a blank tab that is then navigated.
    const tabsBefore = (await listPageTargets(port)).length
    const refusedTab = await cli("chrome", "tab", "new", "javascript:alert(1)")
    check(
      refusedTab.code === 1 &&
        refusedTab.body.navigation?.dispatch === "not_sent" &&
        refusedTab.body.navigation?.code === "unsupported_url_scheme",
      `a refused tab-new scheme is a typed receipt: ${refusedTab.stderr}`,
    )
    check(
      (await listPageTargets(port)).length === tabsBefore,
      "a refused tab-new scheme opened no tab",
    )
    const dataTab = await cli(
      "chrome",
      "tab",
      "new",
      "data:text/html,<title>Data fixture</title><h1>Data document</h1>",
    )
    check(
      dataTab.code === 0 &&
        dataTab.body.navigation?.outcome === "ready" &&
        dataTab.body.title === "Data fixture" &&
        dataTab.body.heading === "Data document" &&
        dataTab.body.url?.startsWith("data:text/html") === true,
      `a data: URL opens as a tab: ${dataTab.stderr}`,
    )
    const dataTarget = (await listPageTargets(port)).find((row) =>
      row.url.startsWith("data:text/html"),
    )
    if (!dataTarget) throw new Error("data fixture target not found")

    // #293: console defaults to the active tab's current document. The
    // recorder must be attached to the data tab before the markers load.
    await wait(() => {
      try {
        return (
          JSON.parse(readFileSync(`${dir}/viewport-applied.json`, "utf8"))
            .targetId === dataTarget.id
        )
      } catch {
        return false
      }
    }, "persistent recorder attached to the data tab")
    await cli("chrome", "navigate", `${origin}/log/StaleMarker`)
    await wait(
      async () =>
        JSON.stringify((await cli("chrome", "console", "--all")).body).includes(
          "StaleMarker",
        ),
      "stale document console entries recorded",
    )
    await cli("chrome", "navigate", `${origin}/log/FreshMarker`)
    await wait(
      async () =>
        JSON.stringify((await cli("chrome", "console")).body).includes(
          "FreshMarker",
        ),
      "fresh document console entries recorded",
    )
    const scoped = await cli("chrome", "console")
    const scopedText = JSON.stringify(scoped.body)
    check(
      scoped.code === 0 &&
        scoped.body.scope === "document" &&
        typeof scoped.body.window?.since === "string",
      `console defaults to the current document: ${scoped.stderr}`,
    )
    check(
      scopedText.includes("FreshMarker") && !scopedText.includes("StaleMarker"),
      "console document scope excludes the earlier navigation's entries",
    )
    check(
      typeof scoped.body.window?.total === "number" &&
        scoped.body.window.total === scoped.body.window.shown &&
        (scoped.body.console?.length ?? 0) > 0 &&
        scoped.body.console?.every(
          (row) =>
            typeof row.ts === "number" &&
            row.ts >= Date.parse(scoped.body.window?.since ?? ""),
        ) === true,
      "console rows carry their timestamp inside the stated window",
    )
    const whole = await cli("chrome", "console", "--all")
    check(
      whole.body.scope === "all" &&
        whole.body.window?.since === null &&
        JSON.stringify(whole.body).includes("StaleMarker") &&
        JSON.stringify(whole.body).includes("FreshMarker"),
      "console --all keeps the whole journal",
    )
    const oneOrigin = await cli(
      "chrome",
      "console",
      "--all",
      "--origin",
      origin,
    )
    const oneOriginText = JSON.stringify(oneOrigin.body)
    check(
      oneOrigin.body.scope === "all" &&
        oneOrigin.body.origin === origin &&
        (oneOrigin.body.console?.length ?? 0) >= 4 &&
        oneOriginText.includes("StaleMarker") &&
        oneOriginText.includes("FreshMarker") &&
        oneOrigin.body.console?.every((row) => row.url?.startsWith(origin)) ===
          true,
      "console --origin keeps one origin's entries",
    )
    const recent = await cli("chrome", "console", "--since", "+1h")
    check(
      recent.body.scope === "since" &&
        typeof recent.body.window?.since === "string" &&
        JSON.stringify(recent.body).includes("StaleMarker"),
      "console --since states its window over the whole journal",
    )
    const errorsOnly = await cli("chrome", "console", "--level", "error")
    check(
      errorsOnly.body.scope === "document" &&
        errorsOnly.body.console?.some(
          (row) => row.text === "fixture error FreshMarker",
        ) === true &&
        !JSON.stringify(errorsOnly.body).includes("StaleMarker"),
      "console --level still filters inside the document scope",
    )
    await cli("chrome", "tab", "close")
    const back = await cli("chrome", "tab", "switch", active.id)
    check(
      back.code === 0 && back.body.url === `${origin}/ready`,
      `closing a non-last tab still works: ${back.stderr}`,
    )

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
      // #282: the CLI hands the answer to the recorder (the session that
      // owns the enabled Page observation) and confirms through its record.
      const stay = await cli("chrome", "dialog", "stay")
      check(
        stay.code === 0 &&
          stay.body.state === "closed" &&
          stay.body.action === "stay" &&
          stay.body.dialog?.type === "beforeunload" &&
          stay.body.dialog?.hasBrowserHandler === true,
        `dialog stay answers the native beforeunload: ${stay.stderr}`,
      )
      check(
        stay.body.navigation?.outcome === "ready" &&
          stay.body.navigation?.dispatch === "acknowledged" &&
          stay.body.navigation?.documentChanged === false,
        "dialog stay confirms the close and keeps the document in place",
      )
      await wait(async () => {
        const read = await cli("page", "read")
        return read.code === 0
      }, "page reads resume after the explicit stay")
      check(
        await evaluate(controller, "draft.value==='synthetic draft'"),
        "explicit stay preserves the exact draft",
      )
      check(
        (await state()).counts["/draft"] === draftHits && events.length === 1,
        "reload was not repeated after the stay",
      )
      check(
        (await state()).effects === effects,
        "blocked eval never executes after dialog resolution",
      )

      const draftHitsBeforeLeave = (await state()).counts["/draft"]
      const again = await cli("chrome", "reload")
      check(
        again.code !== 0 && again.body.navigation?.outcome === "blocked_dialog",
        `a second reload is blocked again: ${again.stderr}`,
      )
      const leave = await cli("chrome", "dialog", "leave")
      check(
        leave.code === 0 &&
          leave.body.state === "closed" &&
          leave.body.navigation?.outcome === "ready" &&
          leave.body.navigation?.documentChanged === true,
        `dialog leave releases the blocked reload: ${leave.stderr}`,
      )
      check(
        (await state()).counts["/draft"] === draftHitsBeforeLeave + 1 &&
          events.length === 2,
        "the released reload ran exactly once",
      )
      check(
        await evaluate(controller, "draft.value==='' && !onbeforeunload"),
        "dialog leave loaded the fresh document",
      )

      const prompt = await cli(
        "chrome",
        "eval",
        "window.__answer=prompt('SYNTHETIC-DIALOG-SECRET','SYNTHETIC-PROMPT-SECRET')",
      )
      check(
        prompt.body.navigation?.outcome === "blocked_dialog",
        "authored prompt is reported without automatic handling",
      )
      const missingText = await cli("chrome", "dialog", "leave")
      check(
        missingText.code === 1 &&
          missingText.body.code === "prompt_text_required" &&
          missingText.body.navigation?.dispatch === "not_sent",
        "accepting a prompt without --text is a refusal that sends nothing",
      )
      check(
        (await cli("page", "read")).body.navigation?.outcome ===
          "blocked_dialog",
        "the refused answer left the prompt open",
      )
      const answered = await cli(
        "chrome",
        "dialog",
        "leave",
        "--text",
        "SYNTHETIC-ANSWER-SECRET",
      )
      check(
        answered.code === 0 &&
          answered.body.state === "closed" &&
          answered.body.dialog?.type === "prompt",
        `dialog leave --text answers a prompt: ${answered.stderr}`,
      )
      check(
        await evaluate(
          controller,
          "window.__answer==='SYNTHETIC-ANSWER-SECRET'",
        ),
        "the typed answer reached the page",
      )

      const shown = await cli(
        "chrome",
        "eval",
        "alert('SYNTHETIC-DIALOG-SECRET')",
      )
      check(
        shown.body.navigation?.outcome === "blocked_dialog",
        "authored alert is reported without automatic handling",
      )
      const alertStay = await cli("chrome", "dialog", "stay")
      check(
        alertStay.code === 1 &&
          alertStay.body.code === "alert_only_leave" &&
          alertStay.body.navigation?.dispatch === "not_sent",
        "an alert has only leave",
      )
      const alertLeft = await cli("chrome", "dialog", "leave")
      check(
        alertLeft.code === 0 &&
          alertLeft.body.state === "closed" &&
          alertLeft.body.dialog?.type === "alert",
        `dialog leave closes an alert: ${alertLeft.stderr}`,
      )
      for (const idle of [
        await cli("chrome", "dialog", "stay"),
        await cli("chrome", "dialog", "leave", "--text", "x"),
      ])
        check(
          idle.code === 1 &&
            idle.body.code === "no_dialog" &&
            idle.body.navigation?.dispatch === "not_sent",
          "dialog without an open dialog is an idempotent refusal",
        )
      check((await cli("page", "read")).code === 0, "the refusals sent nothing")
      const journal = readFileSync(
        `${dir}/dialog-${draftTarget.id}.json`,
        "utf8",
      )
      const log = readFileSync(`${dir}/events.jsonl`, "utf8")
      const printed = [
        prompt,
        missingText,
        answered,
        shown,
        alertStay,
        alertLeft,
      ]
        .map((row) => `${row.stdout}${row.stderr}`)
        .join("")
      for (const secret of [
        "SYNTHETIC-DIALOG-SECRET",
        "SYNTHETIC-PROMPT-SECRET",
        "SYNTHETIC-ANSWER-SECRET",
      ])
        check(
          !`${journal}${log}${printed}`.includes(secret),
          "dialog text, prompt defaults and the typed answer are absent from retained/printed data",
        )
      // Fixture cleanup only: production never removes beforeunload guards.
      await evaluate(controller, "onbeforeunload=null")
    } finally {
      controller.close()
    }

    // A dialog that opens before the recorder attaches to its tab is not
    // tracked: `dialog` refuses and sends nothing; the native Escape is the
    // documented fallback for that case.
    const alertTarget = await target()
    const untracked = await cli("chrome", "navigate", `${origin}/alert`)
    check(
      untracked.code !== 0 &&
        untracked.body.navigation?.outcome === "blocked_dialog",
      `an alert on load is reported as a blocked navigation: ${untracked.stderr}`,
    )
    await Bun.sleep(2500)
    const cold = await cli("chrome", "dialog", "leave")
    check(
      cold.code === 1 &&
        cold.body.code === "no_dialog" &&
        cold.body.state === "unknown" &&
        cold.body.navigation?.dispatch === "not_sent",
      `a dialog that opened before the recorder attached is no_dialog: ${cold.stderr}`,
    )
    check(
      (await cli("page", "read")).code !== 0,
      "the untracked dialog is still open after the refusal",
    )
    await nativeEscape()
    await wait(
      async () => (await cli("page", "read")).code === 0,
      "native Escape still closes an untracked dialog",
    )
    await fetch(`http://127.0.0.1:${port}/json/close/${alertTarget.id}`)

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
    const epoch = await fetchBrowserEpoch(port)

    // #302: closing the last tab takes the browser with it, so it is a
    // refusal until --last says so. Every other fixture tab goes through the
    // browser's own endpoint (owned fixture cleanup) so exactly one remains.
    const remaining = await listPageTargets(port)
    const last = remaining[0]
    if (!last) throw new Error("no fixture target left")
    for (const row of remaining.slice(1))
      await fetch(`http://127.0.0.1:${port}/json/close/${row.id}`)
    writeActiveTabId(session, last.id)
    const guarded = await cli("chrome", "tab", "close")
    check(
      guarded.code === 1 &&
        guarded.body.refused === true &&
        guarded.body.code === "last_tab" &&
        guarded.body.nextAction === "tab close --last" &&
        guarded.body.browserClosed === undefined,
      `a bare close of the last tab is refused: ${guarded.stderr}`,
    )
    check(
      guarded.body.url === `${origin}/ready` &&
        (await listPageTargets(port)).length === 1,
      "the refused close left the last tab open",
    )
    const indexed = await cli("chrome", "tab", "close", "1")
    check(
      indexed.code === 1 && indexed.body.code === "last_tab",
      "the indexed form of the last-tab close is refused too",
    )
    const finalClose = await cli("chrome", "tab", "close", "--last")
    check(
      finalClose.code === 0 && finalClose.body.browserClosed === true,
      `tab close --last closes the last tab: ${finalClose.stderr}`,
    )
    console.log(
      JSON.stringify({
        passed: assertions.length,
        assertions,
        candidate: metrics,
        browserVersion: version.Browser,
        browserEpoch: epoch,
      }),
    )
  }
} else throw new Error("expected --serve, --baseline, or --verify")
