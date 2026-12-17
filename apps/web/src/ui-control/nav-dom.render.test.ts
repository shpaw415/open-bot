import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { GlobalRegistrator } from "@happy-dom/global-registrator"
import {
  bumpRouteEpoch,
  dashboardActionExitCode,
  findObnavElement,
  hasOpenProtectedModal,
  isSensitiveField,
  probeDocument,
  runDomAction,
} from "@open-bot/nav-dom"

let registeredHere = false

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) {
    GlobalRegistrator.register({ url: "https://bot.example/automations" })
    registeredHere = true
  }
})

afterAll(() => {
  if (registeredHere) GlobalRegistrator.unregister()
})

beforeEach(() => {
  document.body.innerHTML = ""
  bumpRouteEpoch(window)
})

describe("@open-bot/nav-dom DOM probe & actions", () => {
  test("detects sensitive fields including password, JSON env/headers, and baseUrl", () => {
    document.body.innerHTML = `
      <input id="p" type="password" value="my-pass" />
      <label for="e">Environment (JSON)</label><textarea id="e">{"API_KEY":"secret"}</textarea>
      <input id="b" name="baseUrl" value="https://api.example" />
      <input id="ok" aria-label="Job name" value="Weekly digest" />
    `
    expect(isSensitiveField(document.getElementById("p")!)).toBe(true)
    expect(isSensitiveField(document.getElementById("e")!)).toBe(true)
    expect(isSensitiveField(document.getElementById("b")!)).toBe(true)
    expect(isSensitiveField(document.getElementById("ok")!)).toBe(false)
  })

  test("excludes data-ob-ui-protected subtrees and detects open protected modals", () => {
    document.body.innerHTML = `
      <main id="ob-main">
        <button id="safe">New job</button>
        <div data-ob-ui-protected="true">
          <button id="approve">Allow once</button>
        </div>
      </main>
      <div role="dialog" aria-modal="true" data-ob-ui-protected="true">
        <button>Confirm secret</button>
      </div>
    `
    expect(hasOpenProtectedModal(document)).toBe(true)
    const view = probeDocument(document, { scopeRoot: document.getElementById("ob-main")! })
    expect(view.elements.map((e) => e.label)).toEqual(["New job"])
    expect(view.text).not.toContain("Allow once")
  })

  test("isolates split-pane targets and invalidates stale IDs on route epoch bump", () => {
    document.body.innerHTML = `
      <main id="ob-main"><button>Save</button></main>
      <main id="ob-main-2"><button>Save</button></main>
    `
    const v1 = probeDocument(document, { scopeRoot: document.getElementById("ob-main")!, scopeKey: "primary" })
    const v2 = probeDocument(document, { scopeRoot: document.getElementById("ob-main-2")!, scopeKey: "secondary" })
    expect(v1.elements[0].id).not.toBe(v2.elements[0].id)
    expect(findObnavElement(document, v1.elements[0].id, document.getElementById("ob-main-2")!, "secondary")).toBeNull()
    expect(findObnavElement(document, v2.elements[0].id, document.getElementById("ob-main-2")!, "secondary")).not.toBeNull()

    bumpRouteEpoch(window)
    expect(findObnavElement(document, v2.elements[0].id, document.getElementById("ob-main-2")!, "secondary")).toBeNull()
  })

  test("handles React click-unmount, typing, and MUI-Lite Select listbox", async () => {
    document.body.innerHTML = `
      <main id="ob-main">
        <div data-ob-tour="chat.write"><textarea aria-label="Prompt"></textarea></div>
        <button id="rm">Delete draft</button>
        <div class="MUI_Select_Root">
          <label>Frequency</label>
          <div class="MUI_Select_Input">
            <input readonly aria-haspopup="listbox" aria-expanded="false" aria-controls="freq-menu" value="Daily" />
          </div>
        </div>
      </main>
    `
    const rm = document.getElementById("rm")!
    rm.addEventListener("click", () => rm.remove())

    const selectInput = document.querySelector<HTMLInputElement>('input[aria-haspopup="listbox"]')!
    selectInput.parentElement!.addEventListener("click", () => {
      selectInput.setAttribute("aria-expanded", "true")
      const menu = document.createElement("div")
      menu.id = "freq-menu"
      menu.className = "MUI_Menu_Root"
      menu.setAttribute("role", "listbox")
      menu.innerHTML = `<div role="option" e-value="weekly">Weekly</div>`
      menu.querySelector('[role="option"]')!.addEventListener("click", () => {
        selectInput.value = "Weekly"
        selectInput.setAttribute("aria-expanded", "false")
        menu.remove()
      })
      document.body.appendChild(menu)
    })

    const main = document.getElementById("ob-main")!
    const view = probeDocument(document, { scopeRoot: main, scopeKey: "primary" })
    const promptEl = view.elements.find((e) => e.label === "Prompt")!
    const rmEl = view.elements.find((e) => e.label === "Delete draft")!
    const selEl = view.elements.find((e) => e.role === "combobox")!

    expect(promptEl.tourId).toBe("chat.write")
    expect(selEl.label).toBe("Frequency")

    const typeRes = await runDomAction(
      document,
      { kind: "type", targetId: promptEl.id, text: "Hello world" },
      { scopeRoot: main, scopeKey: "primary" },
    )
    expect(typeRes.verification).toBe("postcondition_met")
    expect(document.querySelector("textarea")!.value).toBe("Hello world")

    const selRes = await runDomAction(
      document,
      { kind: "select", targetId: selEl.id, option: "Weekly" },
      { scopeRoot: main, scopeKey: "primary" },
    )
    expect(selRes.verification).toBe("postcondition_met")
    expect(selectInput.value).toBe("Weekly")

    const clickRes = await runDomAction(
      document,
      { kind: "click", targetId: rmEl.id },
      { scopeRoot: main, scopeKey: "primary" },
    )
    expect(clickRes.verification).toBe("observed_change")
    expect(dashboardActionExitCode(clickRes)).toBe(0)

    // Typing into a readonly MUI-Lite Select must be refused with unsupported_control
    const badTypeOnSelect = await runDomAction(
      document,
      { kind: "type", targetId: selEl.id, text: "corrupt" },
      { scopeRoot: main, scopeKey: "primary" },
    )
    expect(badTypeOnSelect.dispatch).toBe("not_sent")
    expect(badTypeOnSelect.reason).toBe("unsupported_control")
  })

  test("collectSafeText excludes textarea/secret values, rejects unprobed data-obnav, and resolves portaled overlays", async () => {
    document.body.innerHTML = `
      <main id="ob-main">
        <p>Visible heading</p>
        <textarea name="env">{"DB_PASS":"super-secret-value"}</textarea>
        <span data-ob-secret="true">hidden-secret</span>
        <button data-obnav="n999">Spoofed</button>
      </main>
    `
    const main = document.getElementById("ob-main")!
    const view = probeDocument(document, { scopeRoot: main, scopeKey: "primary" })
    expect(view.text).toContain("Visible heading")
    expect(view.text).not.toContain("super-secret-value")
    expect(view.text).not.toContain("hidden-secret")

    // Unprobed pre-existing data-obnav="n999" must NEVER be returned by findObnavElement
    expect(findObnavElement(document, "n999", main, "primary")).toBeNull()

    // Portaled non-protected dialog: read + click both resolve topOverlay when pane="auto"
    const dlg = document.createElement("div")
    dlg.setAttribute("role", "dialog")
    dlg.setAttribute("aria-modal", "true")
    dlg.innerHTML = `<button id="portal-ok">Apply filter</button>`
    let portalClicks = 0
    dlg.querySelector("#portal-ok")!.addEventListener("click", () => {
      portalClicks += 1
      dlg.querySelector("#portal-ok")!.textContent = "Applied"
    })
    document.body.appendChild(dlg)

    const overlayView = probeDocument(document, {
      scopeRoot: main,
      scopeKey: "primary",
      pane: "auto",
    })
    expect(overlayView.surface).toBe("modal")
    const portalBtn = overlayView.elements.find((e) => e.label === "Apply filter")!
    expect(portalBtn).toBeDefined()

    const portalClick = await runDomAction(
      document,
      { kind: "click", targetId: portalBtn.id },
      { scopeRoot: main, scopeKey: "primary", pane: "auto" },
    )
    expect(portalClick.verification).toBe("observed_change")
    expect(portalClicks).toBe(1)

    // With allowTopOverlay=false (plugins), portaled shell overlays are NOT scraped!
    const pluginView = probeDocument(document, {
      scopeRoot: main,
      scopeKey: "primary",
      pane: "auto",
      allowTopOverlay: false,
    })
    expect(pluginView.surface).toBe("pane")
    expect(pluginView.elements.some((e) => e.label === "Applied")).toBe(false)
  })
})
