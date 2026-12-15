// Only the disposable offline desktop owned by verify-browser-receipts.ts.
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import type { ActionObservation } from "/opt/open-bot/nav/action-observation.ts"
import {
  actionScript,
  connectCdp,
  evaluate,
  listPageTargets,
  openSocket,
  writeActiveTabId,
} from "/opt/open-bot/nav/cdp.ts"
import { runNav } from "/opt/open-bot/nav/loop.ts"

const session = "receipt-fixture"
const origin = "http://127.0.0.1:4899"
const mode = process.argv[2]
if (mode === "--serve") {
  let navigationEffects = 0
  Bun.serve({
    hostname: "127.0.0.1",
    port: 4899,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/effect") {
        navigationEffects++
        return new Response("ok")
      }
      if (path === "/state") return Response.json({ navigationEffects })
      if (path === "/tile.svg")
        return new Response(
          '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="green"/></svg>',
          { headers: { "content-type": "image/svg+xml" } },
        )
      if (path === "/frame")
        return new Response(
          '<!doctype html><button id="frameButton" aria-label="Frame change" aria-pressed="false" onclick="window.count=(window.count||0)+1;this.setAttribute(\'aria-pressed\',\'true\')">Frame</button>',
          { headers: { "content-type": "text/html" } },
        )
      return new Response(
        `<!doctype html><meta name="viewport" content="width=device-width"><title>Action fixture</title>
<style>button,input,textarea{margin:4px;min-width:90px;min-height:26px}section{display:inline-block;vertical-align:top;max-width:600px}iframe{width:260px;height:100px}</style>
<main id="scope">
<button type="button" id="service" aria-label="Service" aria-pressed="false">Service</button>
<input id="duration" aria-label="Duration" value="10"><input id="price" aria-label="Price" value="20">
<button type="button" id="theme" aria-label="Theme">Theme</button>
<button type="button" id="zoom" aria-label="Zoom">Zoom</button><img id="tile" src="/tile.svg?z=12&amp;opaque=SYNTHETIC-IMAGE-SECRET">
<button type="button" id="content" aria-label="Content">Content</button><span id="word">AAAA</span>
<button type="button" id="noop" aria-label="No effect">No effect</button><time id="clock">0</time>
<button type="button" id="replace" aria-label="Replace">Replace</button>
<button type="button" id="nav" aria-label="Navigate">Navigate</button>
<button type="button" id="disabled" aria-label="Disabled" disabled>Disabled</button>
<textarea id="field" aria-label="Ordinary field">draft</textarea>
<textarea id="revert" aria-label="Reverting field">draft</textarea>
<input id="formatted" aria-label="Formatted field" value="initial">
<input id="password" aria-label="Password" type="password" value="SYNTHETIC-PASSWORD-SECRET">
<input id="otp" aria-label="Verification code" value="SYNTHETIC-OTP-SECRET">
<div id="shadow"></div><iframe src="/frame"></iframe>
</main>
<script>
window.counts={};const bump=id=>counts[id]=(counts[id]||0)+1;
service.onclick=()=>{bump('service');service.setAttribute('aria-pressed','true');duration.value='60';price.value='99'};
theme.onclick=()=>{bump('theme');document.documentElement.className='dark'};
zoom.onclick=()=>{bump('zoom');setTimeout(()=>tile.src='/tile.svg?z=13&opaque=SYNTHETIC-IMAGE-SECRET',150)};
content.onclick=()=>{bump('content');word.textContent='BBBB'};
noop.onclick=()=>bump('noop');setInterval(()=>clock.textContent=String(Date.now()),25);
replace.onclick=()=>{bump('replace');replace.replaceWith(replace.cloneNode(true))};
nav.onclick=()=>{navigator.sendBeacon('/effect');location.href='/landed'};
disabled.onclick=()=>bump('disabled');field.oninput=()=>bump('field');
revert.oninput=()=>{bump('revert');setTimeout(()=>revert.value='draft',100)};
formatted.oninput=()=>{bump('formatted');formatted.value=formatted.value.toUpperCase()};
const sr=shadow.attachShadow({mode:'open'});sr.innerHTML='<button aria-label="Shadow change" aria-pressed="false">Shadow</button>';sr.firstChild.onclick=()=>sr.firstChild.setAttribute('aria-pressed','true');
</script>`,
        { headers: { "content-type": "text/html" } },
      )
    },
  })
} else {
  const checks: string[] = []
  function check(value: unknown, name: string): asserts value {
    if (!value) throw Error(name)
    checks.push(name)
  }
  async function cli(tool: "page" | "chrome", ...args: string[]) {
    const proc = Bun.spawn(
      [`/usr/local/bin/ob-${tool}`, "--session", session, ...args],
      { stdout: "pipe", stderr: "pipe" },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    let body: {
      action?: ActionObservation
      elements?: { id: string; label: string }[]
      [key: string]: unknown
    } = {}
    try {
      body = JSON.parse(stdout)
    } catch {}
    return { body, stdout, stderr, code }
  }
  if (mode === "--baseline") {
    const samples: number[] = []
    for (let i = 0; i < 5; i++) {
      const start = performance.now()
      await cli("chrome", "url")
      samples.push(Math.round(performance.now() - start))
    }
    console.log(
      JSON.stringify({ baselineUrlMs: samples.sort((a, b) => a - b)[2] }),
    )
  } else {
    const navigate = await cli("chrome", "navigate", `${origin}/fixture`)
    check(navigate.code === 0, "fixture readable")
    const target = (await listPageTargets(9224)).find((t) =>
      t.url.startsWith(origin),
    )
    check(target, "fixture target identified")
    const socket = await openSocket(target.webSocketDebuggerUrl)
    async function read(expression: string) {
      return evaluate(socket, expression)
    }
    async function id(label: string) {
      for (let i = 0; i < 20; i++) {
        const view = await cli("page", "read")
        const item = view.body.elements?.find((item) => item.label === label)
        if (item) return item.id
        await Bun.sleep(100)
      }
      throw Error(`fixture target missing: ${label}`)
    }
    async function count(name: string) {
      return Number(await read(`counts[${JSON.stringify(name)}]||0`))
    }
    try {
      const field = await id("Ordinary field")
      for (const text of ["", "", "  ", "é🙂", "--literal"]) {
        const before = await count("field")
        const result = await cli("page", "type", field, text)
        check(
          result.code === 0 &&
            result.body.action?.verification === "postcondition_met",
          `ordinary replacement accepted (${JSON.stringify(text)})`,
        )
        check(
          await read(`field.value===${JSON.stringify(text)}`),
          "exact requested field value persists",
        )
        check(
          (await count("field")) === before + 1,
          "one input event per explicit replacement",
        )
      }
      const beforeMissing = await count("field")
      check(
        (await cli("page", "type", field)).code === 1,
        "missing text is usage failure",
      )
      check(
        (await count("field")) === beforeMissing,
        "missing argument sends no input",
      )
      for (const [label, name, expected] of [
        ["Service", "service", "target_aria"],
        ["Theme", "theme", "root_theme"],
        ["Zoom", "zoom", "image_source"],
        ["Content", "content", "content"],
      ]) {
        const result = await cli("page", "click", await id(label))
        check(
          result.code === 0 &&
            result.body.action?.changes.includes(expected as never),
          `${name} change observed`,
        )
        check((await count(name)) === 1, `${name} handler exactly once`)
        check(
          !JSON.stringify(result.body.action).includes("SECRET"),
          "action metadata excludes synthetic secrets",
        )
      }
      check(
        await read("duration.value==='60'&&price.value==='99'"),
        "other control values really changed",
      )
      check(
        await read("new URL(tile.src).searchParams.get('z')==='13'"),
        "tile source really advanced one zoom",
      )
      const noopId = await id("No effect")
      const noop = await cli("page", "click", noopId)
      check(
        noop.code === 2 && noop.body.action?.verification === "inconclusive",
        "no-op with unrelated clock is inconclusive",
      )
      check((await count("noop")) === 1, "CLI no-op not replayed")
      check(
        noop.body.action?.nextAction === "inspect" &&
          !noop.stderr.includes("ob-vnc"),
        "inconclusive advice is inspection only",
      )
      const driver = await connectCdp(9224, target.id, session)
      try {
        const outcome = await driver.act({ kind: "click", targetId: noopId })
        check(
          outcome?.verification === "inconclusive",
          "actual CDP driver keeps uncertainty",
        )
        check((await count("noop")) === 2, "driver no-op not replayed")
      } finally {
        driver.close()
      }
      const expired = (await read(
        actionScript({ kind: "click", targetId: noopId }, Date.now() - 1),
      )) as ActionObservation
      check(
        expired.dispatch === "not_sent" && (await count("noop")) === 2,
        "expired queued script cannot dispatch later",
      )
      // Drop the real browser's reply only after it has executed the handler.
      let upstream: WebSocket | null = null
      const queued: string[] = []
      const actionCalls = new Set<number>()
      const proxy = Bun.serve({
        port: 0,
        fetch(req, server) {
          const path = new URL(req.url).pathname
          if (path === "/json/list")
            return Response.json([
              {
                ...target,
                type: "page",
                webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/socket`,
              },
            ])
          if (path === "/json/version")
            return fetch("http://127.0.0.1:9224/json/version")
          if (server.upgrade(req)) return
          return new Response("missing", { status: 404 })
        },
        websocket: {
          open(ws) {
            const remote = new WebSocket(target.webSocketDebuggerUrl)
            upstream = remote
            remote.onopen = () => {
              for (const message of queued) remote.send(message)
            }
            remote.onmessage = (event) => {
              const raw = String(event.data)
              const reply = JSON.parse(raw)
              if (actionCalls.has(reply.id)) {
                ws.close()
                remote.close()
                return
              }
              ws.send(raw)
            }
          },
          message(_ws, message) {
            const raw = String(message)
            const call = JSON.parse(raw)
            if (
              call.method === "Runtime.evaluate" &&
              call.params?.expression?.includes("rendererAction")
            )
              actionCalls.add(call.id)
            if (upstream?.readyState === WebSocket.OPEN) upstream.send(raw)
            else queued.push(raw)
          },
          close() {
            upstream?.close()
          },
        },
      })
      const lossy = await connectCdp(Number(proxy.port), target.id)
      try {
        const receipt = await lossy.act({ kind: "click", targetId: noopId })
        check(
          receipt?.dispatch === "unknown",
          "real lost acknowledgement stays unknown",
        )
        check(
          (await count("noop")) === 3,
          "lost browser reply does not repeat handler",
        )
      } finally {
        lossy.close()
        proxy.stop(true)
      }
      // Login-wall detection remains a separate, preserved System1 gate.
      await read("password.hidden=true;otp.hidden=true")
      const looping = await connectCdp(9224, target.id, session)
      try {
        let decisions = 0
        const result = await runNav({
          goal: "press No effect",
          driver: looping,
          ask: async ({ space }) => {
            decisions++
            const target = Object.entries(space.heads.CLICK ?? {}).find(
              ([, candidate]) => candidate.label === "No effect",
            )?.[0]
            return {
              operation: "CLICK",
              confidence: 1,
              target: target ?? null,
              textValue: null,
              quote: null,
              needsUser: 0,
            }
          },
        })
        check(
          result.action?.verification === "inconclusive" &&
            !result.fallback &&
            decisions === 1,
          `real CDP-backed System1 stops without native replay (${decisions}, ${result.detail}, ${result.action?.verification})`,
        )
        check((await count("noop")) === 4, "System1 handler executed once")
        await read("document.documentElement.className=''")
        const start = performance.now()
        const before = await count("theme")
        for (const goal of ['type "93" into "Duration"', 'click "Theme"']) {
          const outcome = await runNav({
            goal,
            driver: looping,
            ask: async () => {
              decisions++
              throw new Error("unexpected model call")
            },
          })
          check(
            outcome.status === "done" && decisions === 1,
            `zero model calls: ${goal} (${outcome.detail})`,
          )
        }
        check(
          (await read("duration.value")) === "93" &&
            (await count("theme")) === before + 1,
          "exact field and one theme click",
        )
        console.log(
          JSON.stringify({
            twoExactGoalsMs: Math.round(performance.now() - start),
          }),
        )
        const original = await read("location.href")
        await read(`window.edits=0; duration.oninput=()=>window.edits++`)
        const samples: number[] = []
        for (let i = 0; i < 30; i++) {
          const value = [
            "https://example.test/a?x=1&b=2#here",
            "none",
            "Québec 東京 🙂",
            "O'Brien",
            "--literal",
            "x".repeat(256),
          ][i % 6]
          const verb = i % 2 ? "saisir" : "type"
          const goal = `${verb} "${value}" ${i % 2 ? "dans" : "into"} "Duration"`
          const then = performance.now()
          const outcome = await runNav({
            goal,
            driver: looping,
            ask: async () => {
              decisions++
              throw Error("unexpected model call")
            },
          })
          samples.push(performance.now() - then)
          if (
            outcome.status !== "done" ||
            decisions !== 1 ||
            (await read("location.href")) !== original ||
            (await read("duration.value")) !== value ||
            (await read("window.edits")) !== i + 1
          )
            throw Error(
              `wrong field, navigation or duplicate input at ${i}: ${outcome.detail}`,
            )
        }
        samples.sort((a, b) => a - b)
        check(
          samples.length === 30,
          "30 successive English/French edits: exact content, no navigation or duplicate input",
        )
        console.log(
          JSON.stringify({
            editMedianMs: Math.round((samples[14] + samples[15]) / 2),
            editP95Ms: Math.round(samples[28]),
          }),
        )
      } finally {
        looping.close()
        await read("password.hidden=false;otp.hidden=false")
      }
      const coveredId = await id("No effect")
      await read(
        "(()=>{const r=noop.getBoundingClientRect();const c=document.createElement('div');c.id='cover';Object.assign(c.style,{position:'fixed',zIndex:'999',left:r.x+'px',top:r.y+'px',width:r.width+'px',height:r.height+'px'});document.body.append(c)})()",
      )
      const covered = await cli("page", "click", coveredId)
      check(
        covered.code === 1 && covered.body.action?.reason === "covered",
        "real DOM cover refuses before dispatch",
      )
      check(
        (await count("noop")) === 4,
        "covered target handler never executes",
      )
      await read("cover.remove()")
      for (const [label, name, reason] of [
        ["Reverting field", "revert", "value_reverted"],
        ["Formatted field", "formatted", "value_mismatch"],
      ]) {
        const result = await cli("page", "type", await id(label), "")
        // An empty formatted value is exact, so use a non-empty formatting case below.
        if (name === "revert") {
          check(
            result.code === 2 && result.body.action?.reason === reason,
            "controlled reversion is inconclusive",
          )
          check((await count(name)) === 1, "reverted clear not retried")
        }
      }
      const formatted = await cli(
        "page",
        "type",
        await id("Formatted field"),
        "lowercase",
      )
      check(
        formatted.code === 2 &&
          formatted.body.action?.reason === "value_mismatch",
        "formatting is not an exact-match claim",
      )
      const missing = await cli("page", "click", "missing")
      check(
        missing.code === 1 && missing.body.action?.dispatch === "not_sent",
        "missing target is not dispatched",
      )
      const disabled = await cli("page", "click", await id("Disabled"))
      check(
        disabled.code === 1 && disabled.body.action?.reason === "disabled",
        "disabled target is not dispatched",
      )
      check((await count("disabled")) === 0, "disabled handler never executes")
      const sensitive = await cli(
        "page",
        "type",
        await id("Password"),
        "ordinary-not-secret",
      )
      check(
        sensitive.code === 1 &&
          sensitive.body.action?.reason === "sensitive_field",
        "ordinary type refuses credential field",
      )
      check(
        !sensitive.stdout.includes("SYNTHETIC-PASSWORD-SECRET") &&
          !sensitive.stdout.includes("SYNTHETIC-OTP-SECRET"),
        "credential values remain masked",
      )
      const shadow = await cli("page", "click", await id("Shadow change"))
      check(
        shadow.code === 0 &&
          shadow.body.action?.changes.includes("target_aria"),
        "shadow-root action verified",
      )
      const frame = await cli("page", "click", await id("Frame change"))
      check(
        frame.code === 0 && frame.body.action?.changes.includes("target_aria"),
        "same-origin frame action verified",
      )
      const replace = await cli("page", "click", await id("Replace"))
      check(
        replace.code === 2 && replace.body.action?.coverage === "partial",
        "replacement after dispatch stays uncertain",
      )
      check((await count("replace")) === 1, "replaced target not clicked twice")
      const hold = `/home/agent/.open-bot/vnc/${session}.hold`
      const heldDriver = await connectCdp(9224, target.id, session)
      writeFileSync(hold, "fixture")
      try {
        check(
          (await cli("page", "click", noopId)).code === 1,
          "held screen blocks CLI input",
        )
        check(
          (await heldDriver.act({ kind: "click", targetId: noopId }))
            ?.reason === "held",
          "driver rechecks a newly held screen",
        )
        check(
          (await count("noop")) === 4,
          "held-screen paths dispatch no handler",
        )
      } finally {
        unlinkSync(hold)
        heldDriver.close()
      }
      const rebound = await connectCdp(9224, target.id, session)
      writeActiveTabId(session, "different-fixture-target")
      try {
        check(
          (await rebound.act({ kind: "click", targetId: noopId }))?.reason ===
            "binding_changed",
          "driver refuses changed active binding",
        )
      } finally {
        writeActiveTabId(session, target.id)
        rebound.close()
      }
      await read(
        "(()=>{const box=document.createElement('section');box.id='oversize';box.style.cssText='max-height:50px;overflow:hidden';box.innerHTML='<button aria-label=Bounded>Bounded</button>'+('<span>x</span>'.repeat(1000));box.querySelector('button').onclick=()=>counts.bounded=(counts.bounded||0)+1;document.body.prepend(box)})()",
      )
      const bounded = await cli("page", "click", await id("Bounded"))
      check(
        bounded.code === 2 && bounded.body.action?.coverage === "partial",
        "scan budget exhaustion is explicit",
      )
      check(
        (await count("bounded")) === 1,
        "partially observed action not replayed",
      )
      await read("oversize.remove()")
      await read(
        "(()=>{const b=document.createElement('button');b.setAttribute('aria-label','Break probe');b.type='button';b.onclick=()=>{counts.breakProbe=(counts.breakProbe||0)+1;b.setAttribute('aria-pressed','true');Object.defineProperty(window,'__obnav',{configurable:true,get(){throw Error('fixture probe unavailable')}})};document.body.prepend(b)})()",
      )
      const brokenRead = await cli("page", "click", await id("Break probe"))
      check(
        brokenRead.body.action?.dispatch === "acknowledged" &&
          brokenRead.body.action?.verification === "observed_change",
        "failed CLI post-read retains positive action evidence",
      )
      check(
        (await count("breakProbe")) === 1,
        "post-read failure does not repeat CLI mutation",
      )
      await read("delete window.__obnav")
      const modalNoopId = await id("No effect")
      const modalDriver = await connectCdp(9224, target.id, session)
      const modal = await cli(
        "chrome",
        "eval",
        "prompt('SYNTHETIC-ACTION-DIALOG')",
      )
      check(
        (modal.body.navigation as { outcome?: string })?.outcome ===
          "blocked_dialog",
        "native modal fixture opened",
      )
      let escapeCode = 0
      try {
        const blocked = await cli("page", "click", modalNoopId)
        check(
          blocked.body.action?.dispatch === "not_sent" &&
            blocked.body.action?.nextAction === "resolve_dialog",
          "CLI action blocked by persisted native modal",
        )
        check(
          (await modalDriver.act({ kind: "click", targetId: modalNoopId }))
            ?.dispatch === "not_sent",
          "driver action blocked by persisted native modal",
        )
      } finally {
        const escapeProcess = Bun.spawn(["xdotool", "key", "Escape"], {
          env: { ...process.env, DISPLAY: ":2" },
          stdout: "ignore",
          stderr: "pipe",
        })
        escapeCode = await escapeProcess.exited
        modalDriver.close()
      }
      check(
        escapeCode === 0,
        "fixture explicitly cancels native modal with Escape",
      )
      await Bun.sleep(200)
      check(
        (await count("noop")) === 4,
        "blocked actions never execute after explicit modal cancellation",
      )
      const nav = await cli("page", "click", await id("Navigate"))
      check(
        nav.code === 2 && nav.body.action?.dispatch === "unknown",
        "context turnover is not fabricated success",
      )
      check(
        (await (await fetch(`${origin}/state`)).json()).navigationEffects === 1,
        "navigation-causing click executes once",
      )
      const journals = readFileSync(
        `/home/agent/.open-bot/devtools/${session}/events.jsonl`,
        "utf8",
      )
      check(
        !journals.includes("SYNTHETIC-IMAGE-SECRET"),
        "image URL token absent from recorder journal",
      )
      console.log(
        JSON.stringify({
          passed: checks.length,
          assertions: checks,
          browserVersion: (
            await (await fetch("http://127.0.0.1:9224/json/version")).json()
          ).Browser,
        }),
      )
    } finally {
      socket.close()
    }
  }
}
