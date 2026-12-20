// Browser side of the stock dashboard. Bundled by Bun (transpiled from TS)
// both for the live import and the standalone build. Relative fetch paths
// only — the dashboard proxies this page under /api/pages/<pluginId>/, so a
// leading "/" would escape to the dashboard root. No localStorage: the
// sandboxed frame throws on storage access.
//
// One bundle, two pages. "" is the stock list (startStock); "/notes" is the
// page a chat action button opens beside the conversation (startNotes): it is
// told which conversation is open and keeps a note per conversation in the
// plugin's synced database, both through window.openbot — which the dashboard
// injects into an installed plugin's frame (feature-check: the ob-preview
// embed and a plugin without a database have none).

import { inventoryFile, inventoryRows } from "./csv"

type StockItem = { id: number; name: string; qty: number }

// Language comes from the dashboard (Config page → Langue): the control
// plane appends ?lang= to the app frame URL and injects x-open-bot-language
// on proxied requests — no language selector of our own. The URL wins;
// the browser language is the fallback.
const STRINGS = {
  en: {
    title: "Stock",
    pick: "Preview CSV",
    share: "Share inventory",
    preview: "Choose a row to fill the Add form.",
    badFile: "Use a CSV with a name,qty header and up to 500 rows (1 MiB).",
    unavailable: "File action unavailable.",
    itemName: "Item name",
    qty: "Qty",
    add: "Add",
    remove: "remove",
    item: "Item",
    threadNone: "No conversation open",
    offline: "The dashboard is out of reach — showing what was last loaded.",
    failed: "The note could not be saved",
    ask: "Improve with AI",
    task: "Rewrite this inventory note concisely. Put the revised text in data.note:",
    sent: "Check the reply in chat. Choose Stock notes on the card to bring it back here.",
    cancelled: "Cancelled. Your note is still here.",
    check: "Open the conversation to check whether your request was sent.",
    tooLong: "Shorten the note before asking the assistant.",
    invalid: "This card has no note text.",
  },
  fr: {
    title: "Stock",
    pick: "Aperçu CSV",
    share: "Partager le stock",
    preview: "Choisissez une ligne pour remplir le formulaire d’ajout.",
    badFile:
      "Choisissez un CSV avec l’en-tête name,qty et 500 lignes maximum (1 Mio).",
    unavailable: "Action indisponible.",
    itemName: "Nom de l’article",
    qty: "Quantité",
    add: "Ajouter",
    remove: "retirer",
    item: "Article",
    threadNone: "Aucune conversation ouverte",
    offline: "Le tableau de bord est injoignable — dernier état chargé.",
    failed: "La note n’a pas pu être enregistrée",
    ask: "Améliorer avec l’IA",
    task: "Reformule cette note de stock en quelques mots. Place le texte révisé dans data.note :",
    sent: "Consultez la réponse dans la conversation. Choisissez Stock notes sur la carte pour la reprendre ici.",
    cancelled: "Demande annulée. Votre note est toujours ici.",
    check: "Ouvrez la conversation pour vérifier si la demande a été envoyée.",
    tooLong: "Raccourcissez la note avant de consulter l’assistant.",
    invalid: "Cette carte ne contient pas de note.",
  },
} as const

type Lang = keyof typeof STRINGS

function pageLang(): Lang {
  const fromUrl = new URLSearchParams(location.search).get("lang")
  if (fromUrl === "fr" || fromUrl === "en") return fromUrl
  return navigator.language.toLowerCase().startsWith("fr") ? "fr" : "en"
}

const t = STRINGS[pageLang()]

// What the dashboard injects (see the plugin skill's "Chat actions, thread
// context and the synced database"): the action's context and the plugin's
// synced database.
type OpenBot = {
  resources?: {
    pickFile(): Promise<ReturnType<typeof inventoryFile>>
    share(file: ReturnType<typeof inventoryFile>): Promise<boolean>
    drag(event: DragEvent, file: ReturnType<typeof inventoryFile>): void
  }
  window?: {
    state: { visible: boolean } | null
    onChange(listener: (state: { visible: boolean }) => void): () => void
    save(value: unknown): Promise<boolean>
    restore(): Promise<unknown>
    status(command: string, label: string): Promise<boolean>
  }
  onInput?(
    listener: (input: {
      threadId: string
      kind: string
      text?: string
      resource?: ReturnType<typeof inventoryFile>
      data?: { note?: unknown }
    }) => void,
  ): () => void
  agent?: {
    request(
      text: string,
      options: { resultType: string },
    ): Promise<{ status: string }>
  }
  context: { thread: { id: string; title: string } | null }
  onContext(listener: (context: OpenBot["context"]) => void): () => void
  db?: {
    status: string
    all(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
    run(
      sql: string,
      params?: unknown[],
    ): Promise<{ changes: number; lastInsertRowid: number }>
    onChange(listener: () => void): () => void
  }
}
const openbot = (window as unknown as { openbot?: OpenBot }).openbot

function escapeText(value: string) {
  return value.replace(/[&<>"']/g, "")
}

// ---- The notes page (served on "/notes") ----------------------------------

type Note = { id: string; body: string }

function startNotes() {
  document.title = "Notes"
  ;(document.getElementById("notes") as HTMLElement).hidden = false
  const threadName = document.getElementById("thread-name") as HTMLElement
  const status = document.getElementById("notes-status") as HTMLElement
  const list = document.getElementById("note-list") as HTMLElement
  const form = document.getElementById("note-add") as HTMLFormElement
  const db = openbot?.db
  if (!openbot || !db) {
    status.textContent =
      "Notes need the installed plugin (its synced database)."
    ;(form.querySelector("button") as HTMLButtonElement).disabled = true
    return
  }
  const thread = () => openbot.context.thread?.id ?? ""
  const draft = document.getElementById("note-input") as HTMLTextAreaElement
  const ask = document.getElementById("ask-note") as HTMLButtonElement
  const feedback = document.getElementById("ask-status") as HTMLElement
  const drafts = new Map<string, string>()
  let owner = thread()
  let submitted = ""
  ask.textContent = t.ask
  ask.hidden = !openbot.agent
  function updateAsk() {
    ask.disabled = !thread() || !draft.value.trim()
  }
  let revision = 0
  function rememberDraft() {
    revision++
    updateAsk()
    if (owner && thread() === owner) {
      void openbot?.window?.save(draft.value || null).catch(() => {})
    }
  }
  function restoreDraft() {
    const version = ++revision
    if (!owner || drafts.has(owner)) return
    void openbot?.window
      ?.restore()
      .then((value) => {
        if (version !== revision || typeof value !== "string" || draft.value)
          return
        draft.value = value
        updateAsk()
      })
      .catch(() => {})
  }
  draft.addEventListener("input", rememberDraft)
  restoreDraft()
  updateAsk()
  openbot.onInput?.((input) => {
    if (input.threadId !== thread()) return
    const note = input.kind === "card" ? input.data?.note : input.text
    if (typeof note !== "string" || !note.trim()) {
      feedback.textContent = t.invalid
      return
    }
    const replace = input.kind === "card" && draft.value === submitted
    draft.value = !draft.value || replace ? note : `${draft.value}\n${note}`
    submitted = ""
    feedback.textContent = ""
    rememberDraft()
    draft.focus()
  })
  ask.addEventListener("click", async () => {
    const id = thread()
    if (!id || !openbot.agent || !draft.value.trim()) return
    const text = `${t.task}\n${draft.value}`
    if (text.length > 8000) {
      feedback.textContent = t.tooLong
      return
    }
    const original = draft.value
    ask.disabled = true
    try {
      await openbot.agent.request(text, { resultType: "stock-note" })
      if (thread() !== id) return
      submitted = original
      feedback.textContent = t.sent
    } catch (error) {
      if (thread() === id)
        feedback.textContent =
          (error as { code?: string }).code === "cancelled"
            ? t.cancelled
            : t.check
    } finally {
      updateAsk()
    }
  })
  const render = async () => {
    const id = thread()
    if (id !== owner) {
      drafts.set(owner, draft.value)
      owner = id
      draft.value = drafts.get(id) ?? ""
      restoreDraft()
      submitted = ""
      feedback.textContent = ""
      list.replaceChildren()
      updateAsk()
    }
    threadName.textContent = openbot.context.thread
      ? openbot.context.thread.title
      : t.threadNone
    if (!id) {
      list.replaceChildren()
      return
    }
    status.textContent = db.status === "offline" ? t.offline : ""
    // A read is a SELECT answered from the browser's copy of the database.
    const notes = (await db.all(
      "SELECT id, body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC, id",
      [id],
    )) as Note[]
    if (id !== thread()) return
    list.replaceChildren(
      ...notes.map((note) => {
        const item = document.createElement("li")
        const text = document.createElement("span")
        text.textContent = note.body
        const remove = document.createElement("button")
        remove.textContent = t.remove
        remove.addEventListener("click", () =>
          // A write goes to the server and resolves once the copy holds it;
          // onChange then re-renders (another tab may have written too).
          db
            .run("DELETE FROM notes WHERE id = ?", [note.id])
            .catch(() => {
              status.textContent = t.failed
            }),
        )
        item.append(text, remove)
        return item
      }),
    )
  }
  form.addEventListener("submit", async (event) => {
    event.preventDefault()
    const body = String(new FormData(form).get("body") ?? "").trim()
    if (!body || !thread()) return
    const id = thread()
    try {
      await db.run(
        "INSERT INTO notes (id, thread_id, body, updated_at) VALUES (?, ?, ?, ?)",
        [crypto.randomUUID(), thread(), body, Date.now()],
      )
      if (thread() === id && draft.value.trim() === body) {
        form.reset()
        rememberDraft()
      }
    } catch {
      status.textContent = t.failed
    }
  })
  db.onChange(() => void render())
  // The pane follows the conversation open in the chat.
  openbot.onContext(() => void render())
  void render()
}

// ---- The stock page (served on "/") ---------------------------------------

function stockFiles() {
  const resources = openbot?.resources
  if (!resources) return
  const pick = document.getElementById("pick") as HTMLButtonElement
  const share = document.getElementById("share") as HTMLButtonElement
  const status = document.getElementById("file-status") as HTMLElement
  const preview = document.getElementById("preview") as HTMLElement
  const name = document.getElementById("name-input") as HTMLInputElement
  const qty = document.getElementById("qty-input") as HTMLInputElement
  ;(document.getElementById("csv") as HTMLElement).hidden = false
  pick.textContent = t.pick
  share.textContent = t.share
  function show(file: ReturnType<typeof inventoryFile>) {
    preview.replaceChildren()
    try {
      const rows = inventoryRows(file)
      status.textContent = `${file.name} (${rows.length}) ${rows.length ? t.preview : ""}`
      for (const item of rows) {
        const button = document.createElement("button")
        button.type = "button"
        button.textContent = `${item.name} · ${item.qty}`
        button.onclick = () => {
          name.value = item.name
          qty.value = String(item.qty)
          name.focus()
        }
        preview.append(button)
      }
    } catch {
      status.textContent = t.badFile
    }
  }
  openbot?.onInput?.(({ kind, resource }) => {
    if (kind === "resource" && resource) show(resource)
  })
  function failed(error: { code?: string }) {
    if (error.code !== "cancelled") status.textContent = t.unavailable
  }
  pick.onclick = () => void resources.pickFile().then(show).catch(failed)
  let current: StockItem[] = []
  share.onclick = () =>
    void resources.share(inventoryFile(current)).catch(failed)
  share.ondragstart = (event) => resources.drag(event, inventoryFile(current))
  return (items: StockItem[]) => {
    current = items
    share.disabled = !items.length
  }
}

function startStock() {
  ;(document.getElementById("stock") as HTMLElement).hidden = false
  document.title = t.title
  ;(document.getElementById("title") as HTMLElement).textContent = t.title
  ;(document.getElementById("name-input") as HTMLInputElement).placeholder =
    t.itemName
  ;(document.getElementById("qty-input") as HTMLInputElement).placeholder =
    t.qty
  ;(document.getElementById("add-button") as HTMLButtonElement).textContent =
    t.add
  ;(document.getElementById("th-item") as HTMLElement).textContent = t.item
  ;(document.getElementById("th-qty") as HTMLElement).textContent = t.qty

  const rows = document.getElementById("rows") as HTMLElement
  const updateFiles = stockFiles()

  const filter = document.createElement("input")
  filter.type = "search"
  filter.maxLength = 100
  filter.placeholder = pageLang() === "fr" ? "Filtrer le stock" : "Filter inventory"
  filter.setAttribute("aria-label", filter.placeholder)
  rows.closest("table")?.before(filter)
  let inventory: StockItem[] = []
  let edited = false
  filter.addEventListener("input", () => {
    edited = true
    display()
    void openbot?.window?.save({ filter: filter.value }).catch(() => {})
  })
  void openbot?.window?.restore().then(value => {
    if (!edited && value && typeof value === "object" && "filter" in value &&
        typeof value.filter === "string" && value.filter.length <= filter.maxLength) {
      filter.value = value.filter
      display()
    }
  }).catch(() => {})

  function render(items: StockItem[]) {
    inventory = items
    updateFiles?.(items)
    const total = items.reduce((sum, item) => sum + item.qty, 0)
    const units = pageLang() === "fr" ? "unités en stock" : "units in stock"
    void openbot?.window
      ?.status("inventory", `${total} ${units}`)
      .catch(() => {})
    display()
  }
  function display() {
    const term = filter.value.trim().toLocaleLowerCase()
    rows.innerHTML = inventory
      .filter(item => item.name.toLocaleLowerCase().includes(term))
      .map(
        (item) =>
          `<tr><td>${escapeText(item.name)}</td><td>${item.qty}</td>` +
          `<td><button data-id="${item.id}">${t.remove}</button></td></tr>`,
      )
      .join("")
  }

  async function refresh() {
    const res = await fetch("api/items")
    const data = (await res.json()) as { items: StockItem[] }
    render(data.items)
  }

  const add = document.getElementById("add") as HTMLFormElement
  const tours=(openbot as {tours?:{
    simulate:(id:string,fn:(ctx:{sample?:string})=>()=>void)=>void
    register:(id:string,fn:(ctx:{signal:AbortSignal})=>Promise<void>)=>void
  }}|undefined)?.tours
  tours?.simulate('example',({sample})=>{
    const name=document.getElementById('name-input') as HTMLInputElement
    const qty=document.getElementById('qty-input') as HTMLInputElement
    const draft=[name.value,qty.value]
    name.value=sample??'Café'
    qty.value='12'
    return ()=>{[name.value,qty.value]=draft}
  })
  tours?.simulate('saved',()=>{
    const example=document.createElement('tbody')
    const row=example.insertRow()
    row.insertCell().textContent='Café'
    row.insertCell().textContent='12'
    row.insertCell().textContent=pageLang()==='fr'?'Démo':'Demo'
    rows.before(example)
    return ()=>example.remove()
  })
  let onSaved:(()=>void)|undefined
  tours?.register('saved',({signal})=>new Promise<void>(resolve=>{
    onSaved=resolve
    signal.addEventListener('abort',()=>{onSaved=undefined},{once:true})
  }))
  add.addEventListener("submit", async (event) => {
    event.preventDefault()
    const data = new FormData(add)
    const notify=onSaved
    const response=await fetch("api/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: data.get("name"),
        qty: Number(data.get("qty")),
      }),
    })
    if(!response.ok)return
    add.reset()
    notify?.()
  })

  rows.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null
    const id = target?.dataset?.id
    if (id) await fetch(`api/items/${id}`, { method: "DELETE" })
  })

  let live: WebSocket | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = 1000
  let wantLive = false

  function closeLive() {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    if (live) {
      const sock = live
      live = null
      sock.close()
    }
  }

  function connectLive() {
    if (!wantLive || live) return
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
    const wsUrl = new URL("api/live", document.baseURI)
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:"
    const sock = new WebSocket(wsUrl)
    live = sock
    sock.onopen = () => {
      retryDelay = 1000
    }
    sock.onmessage = (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as { items?: StockItem[] }
        if (Array.isArray(payload.items)) render(payload.items)
      } catch {
        // Ignore malformed frames.
      }
    }
    sock.onclose = () => {
      if (live === sock) live = null
      if (!wantLive) return
      const wait = Math.round(retryDelay * (0.8 + Math.random() * 0.4))
      retryDelay = Math.min(retryDelay * 2, 15_000)
      if (retryTimer) clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = null
        connectLive()
      }, wait)
    }
  }

  function sync(visible: boolean) {
    wantLive = visible
    if (!visible) {
      closeLive()
    } else if (!live) {
      connectLive()
      void refresh()
    }
  }
  openbot?.window?.onChange(({ visible }) => sync(visible))
  window.addEventListener("pagehide", () => {
    wantLive = false
    closeLive()
  })
  sync(openbot?.window?.state?.visible ?? true)
}

// The page server serves this bundle on "/" and on "/notes": the path
// (relative to the frame, under the dashboard's proxy prefix) decides.
if (/\/notes\/?$/.test(location.pathname)) startNotes()
else startStock()
