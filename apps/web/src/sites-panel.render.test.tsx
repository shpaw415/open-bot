import { expect, test } from "bun:test"
import { act } from "react"
import {
  type SharedSite,
  type Site,
  type SiteAction,
  type SiteDomain,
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
  const shared: SharedSite[] = []
  const actions: SiteAction[] = []
  const uploads: BodyInit[] = []
  const forms: string[][] = []
  const questions: string[] = []
  const settings = {
    allow: false,
    wrongOrigin: false,
    stale: false,
    receipt: "next",
    visitor: false,
    rateLimited: false,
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
    if (!init?.body)
      return Response.json({ sites: settings.visitor ? [] : [site], shared })
    const action = JSON.parse(String(init.body)) as SiteAction
    actions.push(action)
    if (settings.rateLimited)
      return Response.json({ error: "Limited" }, { status: 429 })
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
          : action.host
            ? `https://${action.host}`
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
  const fill = (selector: string, value: string) =>
    change(() => {
      const input = el.querySelector(selector) as HTMLInputElement
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  return {
    fill,
    shared,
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
    await h.fill("input[type=text]", "  Notes  ")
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

const domain: SiteDomain = {
  host: "journal.example.org",
  status: "pending",
  proof: "a".repeat(64),
  target: "site.hosted.test",
  checkedAt: null,
  expiresAt: null,
}

test("owners confirm DNS reservation, check, detach and see status, proof and limited audit details", async () => {
  const h = await mount()
  try {
    h.site.domains = []
    h.site.audit = [{ at: 1000, event: "domain-claim", detail: domain.host }]
    await h.click("Sites")
    await h.click("Refresh sites")
    expect(h.button("Add domain").disabled).toBeTrue()
    await h.fill('input[placeholder="www.example.org"]', ` ${domain.host} `)
    await h.click("Add domain")
    expect(h.actions).toEqual([])
    expect(h.questions[0]).toContain(domain.host)
    expect(h.questions[0]).toContain(h.site.url)
    h.settings.allow = true
    h.site.domains.push({ ...domain })
    h.site.generation++
    await h.click("Add domain")
    expect(h.actions[0]).toEqual({
      op: "claim",
      id: h.site.id,
      host: domain.host,
      generation: 7,
      confirmed: true,
    })
    for (const text of [
      "Pending verification",
      "Domain added",
      `_open-bot.${domain.host}`,
      domain.proof,
      domain.target,
    ])
      expect(h.el.textContent).toContain(text)
    expect(h.el.textContent).not.toContain("Open private domain")
    Object.assign(h.site.domains[0], {
      status: "active",
      checkedAt: 20,
      expiresAt: Date.now() + 60000,
    })
    await h.click("Verify domain")
    expect(h.actions[1]).toEqual({
      op: "verify",
      id: h.site.id,
      host: domain.host,
      generation: 8,
      confirmed: true,
    })
    expect(h.el.textContent).toContain("Certificate expiry")
    await h.click("Open private domain")
    expect(h.forms[0][0]).toBe(`https://${domain.host}/_ob/open`)
    expect(h.actions[2]).toEqual({
      op: "open",
      id: h.site.id,
      host: domain.host,
      build: "first",
      preview: false,
    })
    h.site.public = true
    await h.click("Refresh sites")
    expect(
      h.el
        .querySelector(`a[href="https://${domain.host}"]`)
        ?.getAttribute("rel"),
    ).toBe("noopener noreferrer")
    h.site.domains[0].status = "renewal-failed"
    await h.click("Refresh sites")
    expect(h.el.textContent).toContain("Certificate renewal failed")
    expect(h.el.querySelector(`a[href="https://${domain.host}"]`)).toBeNull()
    h.site.domains[0].status = "suspended"
    await h.click("Refresh sites")
    expect(h.el.textContent).toContain("Suspended")
    h.settings.rateLimited = true
    await h.click("Verify domain")
    expect(h.el.textContent).toContain("Domain checks are limited")
    expect(h.el.textContent).toContain(domain.proof)
    h.settings.rateLimited = false
    await h.click("Detach domain")
    expect(h.actions[4]).toEqual({
      op: "detach",
      id: h.site.id,
      host: domain.host,
      generation: 8,
      confirmed: true,
    })
  } finally {
    await h.close()
  }
})

test("the private audience names invited accounts during promotion and removal is bound to the account ID", async () => {
  const h = await mount(true)
  try {
    h.site.viewers = []
    h.site.domains = [{ ...domain, status: "active" }]
    const viewer = { id: "second", email: "reader@example.org" }
    await h.click("Sites")
    await h.click("Actualiser les sites")
    expect(h.el.textContent).toContain("Domaine")
    expect(h.el.querySelector('a[href="/api/hosting/visit"]')).not.toBeNull()
    await h.fill("input[type=email]", viewer.email)
    await h.click("Autoriser l’accès")
    expect(h.actions).toEqual([])
    expect(h.questions[0]).toContain(viewer.email)
    h.settings.allow = true
    h.site.viewers.push(viewer)
    h.site.generation++
    await h.click("Autoriser l’accès")
    expect(h.actions[0]).toEqual({
      op: "invite",
      id: h.site.id,
      generation: 7,
      email: viewer.email,
      confirmed: true,
    })
    expect(h.el.textContent).toContain("Propriétaire et comptes autorisés")
    h.settings.allow = false
    await h.click("Mettre en ligne")
    expect(h.questions.at(-1)).toContain(viewer.email)
    expect(h.questions.at(-1)).toContain(domain.host)
    h.settings.allow = true
    await h.click("Retirer l’accès")
    expect(h.actions[1]).toEqual({
      op: "uninvite",
      id: h.site.id,
      generation: 8,
      userId: viewer.id,
      confirmed: true,
    })
  } finally {
    await h.close()
  }
})

test("visitors open the listed host only and receive no private management or draft controls", async () => {
  const h = await mount()
  try {
    h.settings.visitor = true
    const shared = {
      id: "other",
      name: "Shared notes",
      build: "live",
      url: `https://${domain.host}`,
    }
    h.shared.push(shared)
    await h.click("Sites")
    await h.click("Refresh sites")
    expect(h.el.textContent).toContain("Shared with me")
    expect(h.el.textContent).toContain(shared.url)
    expect(h.el.textContent).not.toContain("Private preview")
    expect(h.el.textContent).not.toContain("Upload token")
    await h.click("Open shared site")
    expect(h.actions[0]).toEqual({
      op: "open",
      id: shared.id,
      host: domain.host,
      build: shared.build,
      preview: false,
    })
    expect(h.forms).toEqual([
      [
        `${shared.url}/_ob/open`,
        "post",
        "_blank",
        "noopener",
        "code",
        "one-use",
      ],
    ])
    h.settings.wrongOrigin = true
    await h.click("Open shared site")
    expect(h.forms).toHaveLength(1)
    expect(document.body.innerHTML).not.toContain("one-use")
    expect(h.el.textContent).toContain("Refresh the site list")
  } finally {
    await h.close()
  }
})

test("site review discloses Worker bindings, audience approval and static preview limits", async () => {
  const h = await mount()
  try {
    const build = h.site.builds[0]
    build.worker = {
      entry: "./src/worker.ts",
      sourceDigest: "d".repeat(64),
      database: true,
      live: true,
      routes: [
        {
          method: "GET",
          path: "/api/notes",
          handler: "listNotes",
          access: "public",
        },
      ],
    }
    build.approvedAudience = "public"
    await h.click("Sites")
    await h.click("Refresh sites")
    for (const label of [
      "./src/worker.ts",
      "d".repeat(64),
      "GET /api/notes",
      "listNotes",
      "/live",
      "SQLite",
      "static files only",
      "Approved for public access.",
      "Operator approval required",
    ])
      expect(h.el.textContent).toContain(label)
    expect(h.button("Promote").disabled).toBeTrue()
    await h.select(1, "public")
    expect(h.button("Promote").disabled).toBeFalse()
    h.settings.allow = true
    await h.click("Promote")
    await h.click("Open as a member")
    expect(h.actions.at(-1)).toMatchObject({
      op: "open",
      build: "next",
      preview: false,
    })
  } finally {
    await h.close()
  }
})

test("hosting metrics report actual storage, cache validation and isolated runtime usage in both languages", async () => {
  for (const fr of [false, true]) {
    const h = await mount(fr)
    try {
      h.site.operations = {
        storageBytes: 704,
        staticResponses: 19,
        staticMeanMs: 0.217,
        revalidated: 8,
        activeSockets: 3,
        worker: {
          workerCalls: 12,
          coldStarts: 2,
          queueMs: 1.221,
          workerDenied: 4,
        },
      }
      await h.click("Sites")
      await h.click(fr ? "Actualiser les sites" : "Refresh sites")
      for (const text of fr
        ? [
            "704 octets",
            "Réponses statiques · 19",
            "Revalidations du cache (304) · 8",
            "WebSockets ouverts · 3",
            "Démarrages à froid · 2",
            "Attente cumulée · 1.22 ms",
            "Refus liés au quota Worker · 4",
          ]
        : [
            "704 bytes",
            "Static responses · 19",
            "Cache revalidations (304) · 8",
            "Open WebSockets · 3",
            "Cold starts · 2",
            "Total queue time · 1.22 ms",
            "Worker quota refusals · 4",
          ])
        expect(h.el.textContent).toContain(text)
      expect(h.el.textContent).toContain("0.22 ms")
    } finally {
      await h.close()
    }
  }
})
