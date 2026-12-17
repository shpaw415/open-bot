#!/usr/bin/env bun
/**
 * Real-Chromium offline verifier for @open-bot/nav-dom & UI Control invariants
 * that happy-dom cannot verify:
 * 1. Real elementFromPoint with [data-ob-ui-overlay="true"] + MUI-Lite CheckBox/Switch siblings
 * 2. Real .ob-scroll inner container scrolling inside overflow:hidden shell
 * 3. Real MUI-Lite Select (aria-haspopup="listbox" + portaled Menu)
 * 4. Real event.isTrusted rejection of synthetic click vs CDP trusted click on Top-Layer <dialog>.showModal()
 * 5. Real sandboxed opaque ("null") origin plugin iframe MessageChannel (ob-ui-frame-ready) read/click
 */
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NAV_DOM_FRAME_IIFE } from "../packages/nav-dom/src/frame-agent.generated"

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter((p): p is string => Boolean(p && existsSync(p)))

if (CHROME_CANDIDATES.length === 0) {
  console.error("verify-ui-control: no local Chrome/Chromium binary found.")
  process.exit(process.argv.includes("--allow-skip") ? 0 : 1)
}

const navDomBuild = await Bun.build({
  entrypoints: ["packages/nav-dom/src/index.ts"],
  target: "browser",
  format: "esm",
  minify: false,
})
if (!navDomBuild.success) {
  throw new Error(`nav-dom browser build failed: ${navDomBuild.logs.map((l) => l.message).join("; ")}`)
}
const navDomJs = await navDomBuild.outputs[0].text()

const frameHtml = `<!doctype html><html><body>
<script>window.__openBotBoot={grant:"grant123456789012345"};</script>
<script>${NAV_DOM_FRAME_IIFE}</script>
<button id="fbtn" onclick="this.textContent='Clicked!'">Frame Go</button>
</body></html>`

const hostHtml = `<!doctype html><html><head><style>
html,body{margin:0;height:100vh;overflow:hidden;font-family:sans-serif}
.ob-shell{display:flex;flex-direction:row;height:100vh;overflow:hidden}
#ob-main,#ob-main-2{flex:1;overflow:hidden;display:flex;flex-direction:column}
.ob-scroll{flex:1;overflow-y:auto;height:300px}
.spacer{height:1200px}
[data-ob-ui-overlay="true"]{position:fixed;inset:0;pointer-events:none;z-index:9999}
.MUI_Checkbox_root{position:relative;display:inline-flex;align-items:center}
.MUI_Checkbox_control{position:absolute;inset:0;pointer-events:auto}
dialog.top{inset:0;width:100vw;height:100vh;max-width:none;max-height:none;background:transparent;border:0}
</style></head><body>
<script>
window.__framePort = null;
window.addEventListener("message", (e) => {
  if (e.data && e.data.type === "ob-ui-frame-ready" && e.data.frame === "grant123456789012345" && e.origin === "null") {
    window.__framePort = e.ports[0];
  }
});
</script>
<div class="ob-shell">
  <main id="ob-main">
    <div class="ob-scroll" id="scroller">
      <div class="MUI_Checkbox_root">
        <input id="chk" type="checkbox" aria-label="Enable feature" />
        <span class="MUI_Checkbox_control" aria-hidden="true"></span>
      </div>
      <div class="MUI_Select_Root">
        <label>Cadence</label>
        <div class="MUI_Select_Input" id="selWrap">
          <input id="selIn" readonly aria-haspopup="listbox" aria-expanded="false" aria-controls="menu1" value="Daily" />
        </div>
      </div>
      <iframe id="plug" sandbox="allow-scripts" src="/frame.html" style="width:240px;height:80px;border:1px solid #444"></iframe>
      <div class="spacer"></div>
      <button id="bottomBtn">Bottom</button>
    </div>
  </main>
  <main id="ob-main-2">
    <button id="secBtn" onclick="this.textContent='Sec Clicked'">Secondary Action</button>
  </main>
</div>
<div id="portalDlg" role="dialog" aria-modal="true" style="display:none;position:fixed;left:200px;top:120px;width:240px;height:100px;background:#fff;z-index:20">
  <button id="portalBtn" onclick="this.textContent='Portal Applied'">Apply Portal</button>
</div>
<div data-ob-ui-overlay="true"></div>
<dialog id="dlg" class="top" data-ob-ui-protected="true">
  <button id="allowBtn" style="position:fixed;left:40px;top:40px;width:120px;height:40px">Allow once</button>
</dialog>
<script type="module">
import * as nav from "/nav-dom.js";
window.__nav = nav;
window.__trustedClicks = 0;
document.getElementById("allowBtn").addEventListener("click", (e) => {
  if (e.isTrusted) window.__trustedClicks += 1;
});
document.getElementById("selWrap").addEventListener("click", () => {
  const inp = document.getElementById("selIn");
  inp.setAttribute("aria-expanded", "true");
  const m = document.createElement("div");
  m.id = "menu1";
  m.className = "MUI_Menu_Root";
  m.setAttribute("role", "listbox");
  m.innerHTML = '<div role="option" e-value="weekly" style="padding:8px">Weekly</div>';
  m.querySelector('[role="option"]').addEventListener("click", () => {
    inp.value = "Weekly";
    inp.setAttribute("aria-expanded", "false");
    m.remove();
  });
  document.body.appendChild(m);
});
</script></body></html>`

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const p = new URL(req.url).pathname
    if (p === "/nav-dom.js") {
      return new Response(navDomJs, { headers: { "content-type": "text/javascript" } })
    }
    if (p === "/frame.html") {
      return new Response(frameHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
    }
    return new Response(hostHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
  },
})

const cdpPort = 19222 + Math.floor(Math.random() * 500)
const userDataDir = mkdtempSync(join(tmpdir(), "ob-verify-ui-"))
const chrome = Bun.spawn(
  [
    CHROME_CANDIDATES[0],
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${userDataDir}`,
    `http://127.0.0.1:${server.port}/`,
  ],
  { stdout: "ignore", stderr: "ignore" },
)

async function waitForTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as {
        type: string
        url: string
        webSocketDebuggerUrl: string
      }[]
      const page = list.find(
        (t) => t.type === "page" && t.url.startsWith(`http://127.0.0.1:${server.port}`),
      )
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    } catch {}
    await Bun.sleep(150)
  }
  throw new Error("Chrome CDP did not become ready")
}

try {
  const wsUrl = await waitForTarget()
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res()
    ws.onerror = () => rej(new Error("cdp ws error"))
  })
  let seq = 0
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++seq
      const handler = (ev: MessageEvent) => {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown>; error?: { message: string } }
        if (msg.id !== id) return
        ws.removeEventListener("message", handler)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result ?? {})
      }
      ws.addEventListener("message", handler)
      ws.send(JSON.stringify({ id, method, params }))
    })
  const evalPage = async (expression: string) => {
    const r = await call("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) {
      throw new Error(`Page eval exception: ${JSON.stringify(r.exceptionDetails)}`)
    }
    return (r.result as { value?: unknown })?.value
  }

  await call("Page.enable")
  await call("Page.navigate", { url: `http://127.0.0.1:${server.port}/` })
  // Wait for module script and sandboxed iframe handshake to settle
  for (let i = 0; i < 60; i++) {
    const ready = await evalPage("Boolean(window.__nav && window.__framePort)")
    if (ready === true) break
    await Bun.sleep(100)
  }
  const checks = (await evalPage(`(async () => {
    const main = document.getElementById("ob-main");
    const v1 = window.__nav.probeDocument(document, { scopeRoot: main, scopeKey: "primary" });
    const chk = v1.elements.find(e => e.label === "Enable feature");
    const sel = v1.elements.find(e => e.role === "combobox");
    const chkRes = await window.__nav.runDomAction(document, { kind: "click", targetId: chk.id }, { scopeRoot: main, scopeKey: "primary" });
    const selRes = await window.__nav.runDomAction(document, { kind: "select", targetId: sel.id, option: "Weekly" }, { scopeRoot: main, scopeKey: "primary" });
    const scrRes = await window.__nav.runDomAction(document, { kind: "scroll", direction: "down", pages: 1 }, { scopeRoot: main, scopeKey: "primary" });
    const scrollTop = document.getElementById("scroller").scrollTop;

    // Test opaque-origin sandboxed iframe MessageChannel
    const frameRead = await new Promise((resolve) => {
      const port = window.__framePort;
      if (!port) return resolve({ ok: false });
      port.onmessage = (e) => resolve(e.data.receipt);
      port.postMessage({ token: "t1", op: "read", params: {} });
    });
    const fBtn = frameRead.elements?.find(e => e.label === "Frame Go");
    const frameClick = await new Promise((resolve) => {
      const port = window.__framePort;
      port.onmessage = (e) => resolve(e.data.receipt);
      port.postMessage({ token: "t2", op: "act", params: { kind: "click", targetId: fBtn.id } });
    });

    const main2 = document.getElementById("ob-main-2");
    const v2 = window.__nav.probeDocument(document, { scopeRoot: main2, scopeKey: "secondary", pane: "secondary" });
    const secBtn = v2.elements.find(e => e.label === "Secondary Action");
    const wrongPaneClick = await window.__nav.runDomAction(document, { kind: "click", targetId: secBtn.id }, { scopeRoot: main, scopeKey: "primary", pane: "primary" });
    const rightPaneClick = await window.__nav.runDomAction(document, { kind: "click", targetId: secBtn.id }, { scopeRoot: main2, scopeKey: "secondary", pane: "secondary" });

    // Test portaled non-protected dialog probe + click with pane: "auto"
    const pDlg = document.getElementById("portalDlg");
    pDlg.style.display = "block";
    const vp = window.__nav.probeDocument(document, { scopeRoot: main, scopeKey: "primary", pane: "auto" });
    const pBtn = vp.elements.find(e => e.label === "Apply Portal");
    const portalRes = await window.__nav.runDomAction(document, { kind: "click", targetId: pBtn.id }, { scopeRoot: main, scopeKey: "primary", pane: "auto" });
    pDlg.style.display = "none";

    // Open Top-Layer dialog & test synthetic click refusal
    document.getElementById("dlg").showModal();
    const allowEl = document.getElementById("allowBtn");
    allowEl.click();
    const allowBox = allowEl.getBoundingClientRect();
    return {
      canScrollDownBefore: v1.canScrollDown,
      chkVer: chkRes.verification,
      selVer: selRes.verification,
      selVal: document.getElementById("selIn").value,
      scrVer: scrRes.verification,
      scrollTop,
      frameLabel: fBtn?.label,
      frameClickVer: frameClick.action?.verification,
      wrongPaneReason: wrongPaneClick.reason,
      rightPaneVer: rightPaneClick.verification,
      portalSurface: vp.surface,
      portalVer: portalRes.verification,
      protectedModal: window.__nav.hasOpenProtectedModal(document),
      syntheticTrusted: window.__trustedClicks,
      allowCenter: [allowBox.left + allowBox.width / 2, allowBox.top + allowBox.height / 2],
    };
  })()`)) as Record<string, unknown>

  const [ax, ay] = (checks.allowCenter as [number, number]) ?? [100, 60]
  await Bun.sleep(80)
  // Send a real trusted mouse click via CDP Input.dispatchMouseEvent on Allow once
  await call("Input.dispatchMouseEvent", { type: "mouseMoved", x: ax, y: ay })
  await call("Input.dispatchMouseEvent", { type: "mousePressed", x: ax, y: ay, button: "left", buttons: 1, clickCount: 1 })
  await call("Input.dispatchMouseEvent", { type: "mouseReleased", x: ax, y: ay, button: "left", buttons: 0, clickCount: 1 })
  await Bun.sleep(80)
  const trustedAfter = await evalPage("window.__trustedClicks")

  const assertions: [string, boolean][] = [
    ["canScrollDownBefore", checks.canScrollDownBefore === true],
    ["CheckBox click ignores overlay & decorative span", checks.chkVer === "observed_change"],
    ["MUI-Lite Select picks Weekly", checks.selVer === "postcondition_met" && checks.selVal === "Weekly"],
    [".ob-scroll scrolled", checks.scrVer === "postcondition_met" && Number(checks.scrollTop) > 100],
    ["Opaque iframe MessageChannel read+click", checks.frameLabel === "Frame Go" && checks.frameClickVer === "observed_change"],
    ["Split-pane #ob-main/#ob-main-2 isolation", checks.wrongPaneReason === "missing_target" && checks.rightPaneVer === "observed_change"],
    ["Portaled non-protected dialog probe+click", checks.portalSurface === "modal" && checks.portalVer === "observed_change"],
    ["Protected Top-Layer dialog detected", checks.protectedModal === true],
    ["Synthetic click ignored & trusted CDP click accepted", checks.syntheticTrusted === 0 && trustedAfter === 1],
  ]

  let failed = false
  for (const [name, ok] of assertions) {
    console.log(`${ok ? "PASS" : "FAIL"}: ${name}`)
    if (!ok) failed = true
  }
  ws.close()
  if (failed) {
    console.error("Details:", JSON.stringify({ checks, trustedAfter }))
    process.exit(1)
  }
  console.log("verify-ui-control: ALL REAL-CHROMIUM CHECKS PASSED")
} finally {
  chrome.kill()
  server.stop(true)
  Bun.spawnSync(["rm", "-rf", userDataDir])
}
