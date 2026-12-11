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

type StockItem = { id: number; name: string; qty: number }

// Language comes from the dashboard (Config page → Langue): the control
// plane appends ?lang= to the app frame URL and injects x-open-bot-language
// on proxied requests — no language selector of our own. The URL wins;
// the browser language is the fallback.
const STRINGS = {
  en: {
    title: "Stock",
    itemName: "Item name",
    qty: "Qty",
    add: "Add",
    remove: "remove",
    item: "Item",
    threadNone: "No conversation open",
    offline: "The dashboard is out of reach — showing what was last loaded.",
    failed: "The note could not be saved",
  },
  fr: {
    title: "Stock",
    itemName: "Nom de l’article",
    qty: "Quantité",
    add: "Ajouter",
    remove: "retirer",
    item: "Article",
    threadNone: "Aucune conversation ouverte",
    offline: "Le tableau de bord est injoignable — dernier état chargé.",
    failed: "La note n’a pas pu être enregistrée",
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
  context: { thread: { id: string; title: string } | null }
  onContext(listener: (context: OpenBot["context"]) => void): () => void
  db?: {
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
  const render = async () => {
    const id = thread()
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
    try {
      await db.run(
        "INSERT INTO notes (id, thread_id, body, updated_at) VALUES (?, ?, ?, ?)",
        [crypto.randomUUID(), thread(), body, Date.now()],
      )
      form.reset()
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

  function render(items: StockItem[]) {
    rows.innerHTML = items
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
  add.addEventListener("submit", async (event) => {
    event.preventDefault()
    const data = new FormData(add)
    await fetch("api/items", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: data.get("name"),
        qty: Number(data.get("qty")),
      }),
    })
    add.reset()
  })

  rows.addEventListener("click", async (event) => {
    const target = event.target as HTMLElement | null
    const id = target?.dataset?.id
    if (id) await fetch(`api/items/${id}`, { method: "DELETE" })
  })

  const live = new EventSource("api/live")
  live.onmessage = (event) => {
    render((JSON.parse(event.data) as { items: StockItem[] }).items)
  }

  void refresh()
}

// The page server serves this bundle on "/" and on "/notes": the path
// (relative to the frame, under the dashboard's proxy prefix) decides.
if (/\/notes\/?$/.test(location.pathname)) startNotes()
else startStock()
