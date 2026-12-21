import { expect, test } from "bun:test"
import { act } from "react"
import {
  type Site,
  type SiteAction,
  sitesPath,
} from "../../../packages/hosting"
import { SitesPanel } from "./SitesPanel"
import { setupReactDom } from "./test-support/react-dom"

const dom = setupReactDom()
function fixture(): Site {
  const current = {
    id: "first",
    createdAt: Date.now() - 86400000,
    expiresAt: 1,
    promoted: true,
    digest: "b".repeat(64),
    spaFallback: false,
    files: [{ path: "index.html", size: 128, digest: "a".repeat(64) }],
    preview: "https://first.preview.example",
  }
  return {
    id: "site-id",
    name: "Field notes",
    generation: 7,
    active: current.id,
    public: false,
    hasToken: false,
    builds: [
      {
        ...current,
        id: "next",
        promoted: false,
        digest: "a".repeat(64),
        expiresAt: Date.now() + 86400000,
        files: [
          ...current.files,
          { path: "assets/map.js", size: 64, digest: "f".repeat(64) },
        ],
        preview: "https://next.preview.example",
      },
      current,
    ],
    domain: "notes.example.test",
    certificate: "ready",
    url: "https://notes.example.test",
    traffic: { requests: 21, bytes: 145, denied: 2 },
    failures: [{ at: 1, message: "Invalid archive" }],
  }
}

async function mount(fr = false, disabled = false) {
  const { createRoot } = await dom
  const el = document.createElement("div")
  document.body.append(el)
  const root = createRoot(el)
  const original = {
    fetch: globalThis.fetch,
    confirm: window.confirm,
    submit: HTMLFormElement.prototype.submit,
  }
  const site = fixture()
  const actions: SiteAction[] = []
  const uploads: BodyInit[] = []
  const forms: string[][] = []
  const questions: string[] = []
  const settings = {
    allow: false,
    wrongOrigin: false,
    stale: false,
    receipt: "next",
  }
  window.confirm = (question) => {
    questions.push(String(question))
    return settings.allow
  }
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    forms.push([
      this.action,
      this.method,
      this.target,
      this.rel,
      this.querySelector("input")?.name ?? "",
      this.querySelector("input")?.value ?? "",
    ])
  }
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (
      String(url) === `${sitesPath}/site-id/upload` &&
      init?.body &&
      new Headers(init.headers).get("content-type") === "application/x-tar"
    ) {
      uploads.push(init.body)
      return Response.json({ ok: true, build: settings.receipt })
    }
    if (String(url) !== sitesPath || disabled)
      return Response.json({}, { status: 404 })
    if (!init?.body) return Response.json({ sites: [site] })
    const action = JSON.parse(String(init.body)) as SiteAction
    actions.push(action)
    if (settings.stale)
      return Response.json({ error: "stale" }, { status: 409 })
    if (action.op === "activate") {
      site.generation++
      site.active = action.build
      site.public = action.public
      site.builds[0].promoted = true
    }
    if (action.op === "rotate" || action.op === "revoke")
      site.hasToken = action.op === "rotate"
    if (action.op === "open") {
      const origin = settings.wrongOrigin
        ? "https://wrong.example"
        : action.preview
          ? site.builds[0].preview
          : site.url
      return Response.json({
        ok: true,
        code: "one-use",
        url: `${origin}/_ob/open`,
      })
    }
    return Response.json({
      ok: true,
      token: action.op === "rotate" ? "secret-token" : undefined,
    })
  }) as typeof fetch
  async function change(fn: () => void) {
    await act(async () => {
      fn()
      await Bun.sleep(5)
    })
  }
  await change(() => root.render(<SitesPanel fr={fr} />))
  function button(label: string) {
    const b = Array.from(el.querySelectorAll("button")).find(
      (node) => node.textContent === label,
    )
    if (!b) throw Error(`Missing button ${label}`)
    return b
  }
  const click = (label: string) => change(() => button(label).click())
  const select = (index: number, value: string) =>
    change(() => {
      const input = el.querySelectorAll("select")[index]
      input.value = value
      input.dispatchEvent(new Event("change", { bubbles: true }))
    })
  return {
    actions,
    uploads,
    forms,
    questions,
    settings,
    site,
    el,
    click,
    button,
    change,
    select,
    async close() {
      await act(async () => root.unmount())
      el.remove()
      globalThis.fetch = original.fetch
      window.confirm = original.confirm
      HTMLFormElement.prototype.submit = original.submit
    },
  }
}

test("disabled hosting does not create a dashboard entry", async () => {
  const h = await mount(false, true)
  try {
    expect(h.el.childElementCount).toBe(0)
  } finally {
    await h.close()
  }
})

test("creating a site trims the display name and leaves it unpublished", async () => {
  const h = await mount()
  try {
    await h.click("Sites")
    expect(h.button("Create site").disabled).toBeTrue()
    const input = h.el.querySelector("input[type=text]") as HTMLInputElement
    await h.change(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(input, "  Notes  ")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await h.click("Create site")
    expect(h.actions).toEqual([{ op: "create", name: "Notes" }])
    expect(input.value).toBe("")
  } finally {
    await h.close()
  }
})

test("review inventory, explicitly confirm the destination and audience, then roll back with fresh generation", async () => {
  const h = await mount()
  try {
    expect(h.el.querySelector('[data-ob-ui-protected="true"]')).not.toBeNull()
    await h.click("Sites")
    for (const label of [
      "index.html",
      "assets/map.js",
      "f".repeat(64),
      "TLS ready",
      "320 bytes",
      "Invalid archive",
      "21 requests",
      "2 denied",
    ])
      expect(h.el.textContent).toContain(label)
    await h.select(1, "public")
    await h.click("Promote")
    expect(h.actions).toEqual([])
    expect(h.questions[0]).toContain(h.site.url)
    expect(h.questions[0]).toContain(h.site.builds[0].digest)
    expect(h.questions[0]).toContain("Public")
    h.settings.allow = true
    await h.click("Promote")
    expect(h.actions[0]).toEqual({
      op: "activate",
      id: h.site.id,
      generation: 7,
      build: "next",
      public: true,
      confirmed: true,
    })
    expect(h.el.querySelector("a")?.href).toBe(`${h.site.url}/`)
    await h.select(0, "first")
    expect(h.el.textContent).toContain("Preview expired")
    await h.select(1, "private")
    await h.click("Roll back")
    expect(h.actions[1]).toEqual({
      op: "activate",
      id: h.site.id,
      confirmed: true,
      generation: 8,
      build: "first",
      public: false,
    })
    await h.click("Delete site and all revisions")
    expect(h.actions[2]).toEqual({
      op: "remove",
      id: h.site.id,
      generation: 9,
      confirmed: true,
    })
  } finally {
    await h.close()
  }
})

test("the private handoff posts its code once only to the selected preview or live origin", async () => {
  const h = await mount()
  try {
    await h.click("Sites")
    await h.click("Private preview")
    await h.select(0, "first")
    await h.click("Open private site")
    expect(h.forms).toEqual(
      [h.site.builds[0].preview, h.site.url].map((origin) => [
        `${origin}/_ob/open`,
        "post",
        "_blank",
        "noopener",
        "code",
        "one-use",
      ]),
    )
    expect(document.body.innerHTML).not.toContain("one-use")
    h.settings.wrongOrigin = true
    await h.click("Open private site")
    expect(h.forms).toHaveLength(2)
    expect(h.el.textContent).toContain("Refresh the site list")
  } finally {
    await h.close()
  }
})

test("an upload uses the bounded binary route and cannot publish, stale actions require refresh", async () => {
  const h = await mount()
  try {
    await h.click("Sites")
    const input = h.el.querySelector("input[type=file]") as HTMLInputElement
    const file = (size: number) =>
      h.change(() => {
        Object.defineProperty(input, "files", {
          configurable: true,
          value: [new File([new Uint8Array(size)], "site.tar")],
        })
        input.dispatchEvent(new Event("change", { bubbles: true }))
      })
    await file(10 * 1024 ** 2 + 1)
    expect(h.button("Upload for review").disabled).toBeTrue()
    h.settings.receipt = "first"
    await file(1024)
    await h.click("Upload for review")
    expect(h.el.querySelector("select")?.value).toBe("first")
    expect(h.el.textContent).not.toContain("Promote")
    await h.select(0, "next")
    expect(h.uploads).toHaveLength(1)
    expect((h.uploads[0] as File).size).toBe(1024)
    expect(h.actions).toEqual([])
    h.settings.allow = true
    h.settings.stale = true
    await h.click("Promote")
    expect(h.el.textContent).not.toContain("Promote")
    await h.click("Refresh sites")
    expect(h.el.textContent).toContain("Promote")
    expect(h.actions).toHaveLength(1)
  } finally {
    await h.close()
  }
})

test("the French panel protects one-time token display, dismissal and revocation", async () => {
  const h = await mount(true)
  try {
    await h.click("Sites")
    expect(h.el.textContent).toContain("Aperçu privé")
    h.settings.allow = true
    await h.click("Créer un jeton de dépôt")
    const secret = h.el.querySelector(
      "[data-ob-secret] input",
    ) as HTMLInputElement
    expect(secret.value).toBe("secret-token")
    expect(secret.readOnly).toBeTrue()
    await h.click("Masquer")
    expect(h.el.querySelector("[data-ob-secret]")).toBeNull()
    await h.click("Révoquer le jeton de dépôt")
    expect(h.actions.map((a) => a.op)).toEqual(["rotate", "revoke"])
  } finally {
    await h.close()
  }
})
