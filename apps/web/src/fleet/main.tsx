import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { createRoot } from "react-dom/client"
import {
  type JoinedFile,
  MAX_JOIN_BYTES,
  promptParts,
  readJoinedFile,
} from "../join-file"
import { type Project, type ProjectRequest, TeamProjects } from "./team"
import "./fleet.css"

const team = !!document.querySelector('meta[name="ob-team"]')

const french = navigator.language.startsWith("fr")
const t = (en: string, fr: string) => (french ? fr : en)
document.documentElement.lang = french ? "fr" : "en"
const key =
  document.querySelector<HTMLMetaElement>('meta[name="ob-fleet"]')?.content ??
  ""
const interactiveApp = !!document.querySelector(
  'meta[name="ob-interactive-app"]',
)
const report = document.querySelector<HTMLMetaElement>(
  'meta[name="ob-app"]',
)?.content
const desktopThread = document.querySelector<HTMLMetaElement>(
  'meta[name="ob-screen"]',
)?.content
const host = document.getElementById("root") ?? document.body
const root = createRoot(host)
const lifetime = new AbortController()
let unconfirmed = false
let receipt: string | null = null

// Never let a tab silently follow a login change on the loopback host.
function retire() {
  if (lifetime.signal.aborted) return
  lifetime.abort()
  clearTimeout(timer)
  root.unmount()
  document.body.hidden = false
  host.textContent =
    team && unconfirmed
      ? t(
          "Access ended. Note creation unconfirmed. Check with the operator.",
          "Accès terminé. Création non confirmée. Vérifiez avec l’opérateur.",
        )
      : unconfirmed
        ? t(
            "Access ended. Submission unconfirmed. Check history and any uploads with the operator before any new send.",
            "Accès terminé. Envoi non confirmé. Vérifiez l’historique et les fichiers avec l’opérateur avant tout nouvel envoi.",
          )
        : t(
            "Access ended. Reopen the dashboard with an approved login.",
            "Accès terminé. Rouvrez le tableau de bord avec une session autorisée.",
          )
}

type Read =
  | { path: "projects" }
  | { path: "conversations" }
  | { path: "app"; binding: string }
  | { path: "messages"; id: string; before?: string }
  | { path: "memory"; query: string }
function turnBody(text: string, files: JoinedFile[]) {
  return JSON.stringify({
    parts: files.length ? promptParts(text, files) : [{ type: "text", text }],
  })
}
type Send = {
  path: "send" | "review"
  id: string
  body: string
  turnKey?: string
}
type TurnOptions = {
  turnKey?: string
  fileCount?: number
  liveReview?: boolean
  reviewFirst?: boolean
}
async function request(
  read:
    | Read
    | Send
    | ProjectRequest
    | { path: "notes"; id: string; query: string }
    | { path: "screen"; id: string }
    | { path: "session"; view?: string },
  signal: AbortSignal,
) {
  const headers = new Headers({ "x-ob-fleet": key })
  let body: string | undefined
  if (read.path === "session") {
    if (read.view) headers.set("x-ob-view", read.view)
    if (receipt) headers.set("x-ob-receipt", receipt)
  }
  if (read.path === "messages") {
    headers.set("x-ob-thread", read.id)
    if (read.before) headers.set("x-ob-before", encodeURIComponent(read.before))
  } else if (
    read.path === "create" ||
    read.path === "read" ||
    read.path === "project-file"
  ) {
    headers.set("content-type", "application/json")
    body = JSON.stringify({
      id: read.id,
      name: read.name,
      ...(read.path === "create" ? { text: read.text } : {}),
    })
  } else if (read.path === "notes") {
    headers.set("content-type", "application/json")
    body = JSON.stringify({ id: read.id, query: read.query })
  } else if (read.path === "app") {
    headers.set("content-type", "application/json")
    body = decodeURIComponent(read.binding)
  } else if (read.path === "screen") {
    headers.set("content-type", "application/json")
    body = JSON.stringify({ sessionId: read.id })
  } else if (read.path === "send" || read.path === "review") {
    if (read.path === "review" && receipt) headers.set("x-ob-receipt", receipt)
    if (read.turnKey) headers.set("x-ob-turn", read.turnKey)
    headers.set("x-ob-thread", read.id)
    headers.set("content-type", "application/json")
    body = read.body
  } else if (read.path === "memory") {
    headers.set("content-type", "application/json")
    body = JSON.stringify({
      name: "memory_recall",
      args: { query: read.query },
    })
  }
  const response = await fetch(`/fleet/${read.path}`, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.any([lifetime.signal, signal]),
  })
  if (response.status === 401 || response.status === 403) retire()
  if (!response.ok && read.path !== "send" && read.path !== "review")
    throw new Error()
  return response
}

// Only the visible latest conversation renews its view. Correlate each
// heartbeat with the mounted result, including reselection of the same ID.
type LiveView = { key: string; changed: (revision: string) => void }
let activeView: LiveView | undefined
let period = 0
let timer: number | undefined

function visibilityChanged() {
  if (lifetime.signal.aborted) return
  clearTimeout(timer)
  document.body.hidden = true
  period++
  if (!document.hidden) void checkLogin(period)
}

async function checkLogin(visible: number) {
  try {
    const view = activeView
    const response = await request(
      { path: "session", view: view?.key },
      AbortSignal.timeout(4000),
    )
    if (lifetime.signal.aborted || visible !== period) return
    if (response.status !== 204) return retire()
    document.body.hidden = false
    if (deferredScroll) scrollToLatest(deferredScroll)
    const next = response.headers.get("x-ob-turn")
    if (next)
      window.dispatchEvent(
        new CustomEvent<TurnOptions>("ob-followup", {
          detail: {
            turnKey: next,
            fileCount: Number(response.headers.get("x-ob-files")),
          },
        }),
      )
    const revision = response.headers.get("x-ob-change")
    if (revision && view && view === activeView) view.changed(revision)
    timer = window.setTimeout(() => checkLogin(visible), 2000)
  } catch {
    if (visible === period) retire()
  }
}

// Each mounted result owns one immutable request. A new selection or page
// unmounts it and cancels any pending read before showing the next result.
function Result<T>({
  read,
  children,
}: {
  read: Read
  children: (data: T) => React.ReactNode
}) {
  const [input, retry] = useState(read)
  const [data, setData] = useState<T | null>()
  const [live, setLive] = useState<
    "online" | "offline" | "paused" | "resuming"
  >()
  useEffect(() => {
    const controller = new AbortController()
    const latest = input.path === "messages" && !input.before
    let view: LiveView | undefined
    let reading = false
    let applied = ""
    function changed(revision: string) {
      if (revision === "offline") {
        setLive("offline")
        return
      }
      if (revision !== applied && !reading) void load(revision)
    }
    async function load(revision: string) {
      reading = true
      try {
        const response = await request(
          input,
          AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]),
        )
        const value = await response.json()
        if (controller.signal.aborted) return
        if (latest) {
          const key = response.headers.get("x-ob-view")
          const same = !!key && view?.key === key
          applied = same && revision !== "expired" ? revision : ""
          view = key ? { key, changed } : undefined
          activeView = view
          setLive(!key ? "paused" : applied ? "online" : undefined)
        }
        setData(value as T)
      } catch {
        if (controller.signal.aborted) return
        if (latest) {
          // A deleted thread or persistent error must not drive a read on
          // every heartbeat. Preserve the snapshot until an explicit retry.
          if (view && activeView === view) activeView = undefined
          view = undefined
          setLive("paused")
        }
        setData((previous) => previous ?? null)
      } finally {
        reading = false
      }
    }
    void load("")
    return () => {
      controller.abort()
      if (view && activeView === view) activeView = undefined
    }
  }, [input])
  if (data === undefined) return <output>{t("Loading…", "Chargement…")}</output>
  if (data === null)
    return (
      <p role="alert">
        {t("Read failed.", "Lecture impossible.")}{" "}
        <button
          type="button"
          onClick={() => {
            setData(undefined)
            retry({ ...input })
          }}
        >
          {t("Retry", "Réessayer")}
        </button>
      </p>
    )
  return (
    <>
      {live !== undefined && (
        <div className="updates">
          <small>
            {live === "online"
              ? t("Live updates", "Mises à jour en direct")
              : live === "paused"
                ? t("Live updates paused", "Mises à jour suspendues")
                : t("Connecting…", "Connexion…")}
          </small>
          {live === "paused" && (
            <button
              type="button"
              onClick={() => {
                setLive("resuming")
                retry({ ...input })
              }}
            >
              {t("Resume updates", "Reprendre les mises à jour")}
            </button>
          )}
        </div>
      )}
      {children(data)}
    </>
  )
}

type Thread = { id: string; title?: string }
type Message = {
  info: { id: string; role: string }
  parts: {
    type: string
    text?: string
    synthetic?: boolean
    ignored?: boolean
  }[]
}
type Page = { messages: Message[]; nextBefore: string | null }
const title = (thread: Thread) =>
  thread.title?.trim() || t("Untitled", "Sans titre")

const encoded = document.querySelector<HTMLMetaElement>(
  'meta[name="ob-turn"]',
)?.content
const turn:
  | (TurnOptions & {
      thread: string
      providerID: string
      modelID: string
    })
  | null = encoded ? JSON.parse(decodeURIComponent(encoded)) : null

// Keep one submission state across navigation and history refreshes.
// Never pass a write to Result, which can retry on remount.
function useTurn() {
  const [state, setState] = useState<
    "draft" | "ready" | "invalid" | "pending" | "submitted" | "unknown"
  >(turn?.reviewFirst ? "draft" : "ready")
  const [{ turnKey, fileCount = 0 }, setOptions] = useState<TurnOptions>(
    turn ?? {},
  )
  const [submissions, setSubmissions] = useState(0)
  const [approvedText, setApprovedText] = useState("")
  const [review, setReview] = useState<
    "idle" | "waiting" | "declined" | "lost"
  >("idle")
  const reviewing = useRef(false)
  async function propose(text: string) {
    if (
      !turn?.liveReview ||
      !turnKey ||
      (state !== "draft" && !(state === "submitted" && receipt)) ||
      reviewing.current
    )
      return
    reviewing.current = true
    setReview("waiting")
    try {
      const response = await request(
        {
          path: "review",
          turnKey,
          id: turn.thread,
          body: JSON.stringify({ text }),
        },
        AbortSignal.timeout(35000),
      )
      const next = response.headers.get("x-ob-turn")
      if (response.status === 400 || response.status === 409) {
        setReview("declined")
        return
      }
      if (response.status !== 204 || !next || next === turnKey)
        throw new Error()
      receipt = null
      setApprovedText(text)
      setOptions({ turnKey: next })
      locked.current = false
      setState("ready")
      setReview("idle")
    } catch {
      setReview("lost")
    } finally {
      reviewing.current = false
    }
  }
  const locked = useRef(false)
  // Only a confirmed submission may advance in this tab. A new key
  // remounts an empty composer and never sends the previous draft.
  useEffect(() => {
    if (state !== "submitted" || !turnKey || turn?.liveReview) return
    const next = (event: Event) => {
      const options = (event as CustomEvent<TurnOptions>).detail
      if (!options.turnKey || options.turnKey === turnKey) return
      receipt = null
      setOptions(options)
      locked.current = false
      setState("ready")
    }
    window.addEventListener("ob-followup", next)
    return () => window.removeEventListener("ob-followup", next)
  }, [state, turnKey])
  async function send(text: string, files: JoinedFile[]) {
    if (
      !turn ||
      state === "draft" ||
      locked.current ||
      files.length !== fileCount ||
      (!files.length && !text.trim())
    )
      return
    unconfirmed = true
    locked.current = true
    setState("pending")
    try {
      const response = await request(
        { path: "send", id: turn.thread, body: turnBody(text, files), turnKey },
        AbortSignal.timeout(35000),
      )
      if (response.status === 400 || response.status === 413) {
        unconfirmed = false
        locked.current = false
        setState("invalid")
      } else {
        unconfirmed = response.status !== 204
        if (!unconfirmed) {
          receipt =
            turn.liveReview && !response.headers.has("x-ob-can-review")
              ? null
              : response.headers.get("x-ob-receipt")
          setSubmissions((count) => count + 1)
        }
        setState(response.status === 204 ? "submitted" : "unknown")
      }
    } catch {
      setState("unknown")
    }
  }
  return {
    state,
    send,
    turnKey,
    fileCount,
    submissions,
    approvedText,
    propose,
    review,
  }
}

const Turn = createContext<ReturnType<typeof useTurn> | null>(null)

// One picker per reviewed position keeps the order independent of native
// sorting and lets users choose files from different directories.
function ApprovedFiles({
  count,
  ready,
}: {
  count: number
  ready: (files: JoinedFile[]) => void
}) {
  const [error, setError] = useState(false)
  const selection = useRef(0)
  const slots = useRef<(File | undefined)[]>([])
  async function select(index: number, file?: File) {
    const version = ++selection.current
    slots.current[index] = file
    ready([])
    setError(false)
    const items = slots.current.filter((item): item is File => !!item)
    if (
      items.some((item) => !item.size) ||
      items.reduce((sum, item) => sum + item.size, 0) > MAX_JOIN_BYTES
    ) {
      setError(true)
      return
    }
    if (items.length !== count) return
    try {
      const batch = await Promise.all(items.map(readJoinedFile))
      if (version === selection.current) ready(batch)
    } catch {
      if (version === selection.current) setError(true)
    }
  }
  return (
    <div>
      <p>
        {t(
          "Up to 4 MiB total. Remove leading and trailing spaces from the message.",
          "Maximum de 4 Mio au total. Retirez les espaces autour du message.",
        )}
      </p>
      {Array.from({ length: count }, (_, index) => {
        const position = index + 1
        return (
          <label key={position}>
            {t(
              `Approved file ${position} of ${count}`,
              `Fichier approuvé ${position} sur ${count}`,
            )}
            <input
              type="file"
              onChange={(event) =>
                void select(index, event.currentTarget.files?.[0])
              }
            />
          </label>
        )
      })}
      {error && (
        <p role="alert">
          {t(
            "Check file sizes and readability.",
            "Vérifiez la taille et la lisibilité des fichiers.",
          )}
        </p>
      )}
    </div>
  )
}

function LiveDraft({ action }: { action: ReturnType<typeof useTurn> }) {
  const [text, setText] = useState("")
  const id = useId()
  const waiting = action.review === "waiting"
  const oversized = new TextEncoder().encode(text).length > 1024
  if (action.review === "lost")
    return (
      <p role="alert">
        {t(
          "Review status unknown. Check with the operator before continuing.",
          "État de la vérification inconnu. Consultez l’opérateur avant de continuer.",
        )}
      </p>
    )
  return (
    <>
      <p>
        <label htmlFor={id}>
          {t(
            "Draft for the operator · 1 KiB maximum",
            "Brouillon pour l’opérateur · 1 Kio maximum",
          )}
        </label>
      </p>
      <p>
        {t(
          "The operator will see this text. You choose when to send it after approval.",
          "L’opérateur verra ce texte. Vous choisissez quand l’envoyer après approbation.",
        )}
      </p>
      {oversized && (
        <p role="alert">
          {t("Shorten the draft.", "Raccourcissez le brouillon.")}
        </p>
      )}
      {action.review === "declined" && (
        <p role="alert">
          {t(
            "Draft not approved. Check the text and operator availability.",
            "Brouillon non approuvé. Vérifiez le texte et la disponibilité de l’opérateur.",
          )}
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (!oversized && text.trim()) void action.propose(text)
        }}
      >
        <textarea
          id={id}
          rows={2}
          value={text}
          disabled={waiting}
          onChange={(event) => setText(event.target.value)}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" disabled={waiting || oversized || !text.trim()}>
          {waiting
            ? t("Waiting…", "En attente…")
            : t("Request review", "Demander une vérification")}
        </button>
      </form>
    </>
  )
}

function Composer({ reload }: { reload: () => void }) {
  const draft = useId()
  const action = useContext(Turn)
  const [text, setText] = useState(action?.approvedText ?? "")
  const [files, setFiles] = useState<JoinedFile[]>([])
  if (!turn || !action) return null
  if (action.state === "draft")
    return (
      <div className="composer">
        <p>
          {turn.providerID} / {turn.modelID}
        </p>
        <LiveDraft action={action} />
      </div>
    )
  if (action.state === "pending")
    return <output>{t("Sending…", "Envoi…")}</output>
  if (action.state === "submitted" && turn.liveReview && receipt)
    return (
      <div className="composer">
        <output>
          {t(
            "Submitted. The operator can review your next message.",
            "Message envoyé. L’opérateur peut examiner le message suivant.",
          )}
        </output>
        <LiveDraft action={action} />
        <button type="button" onClick={reload}>
          {t("Refresh messages", "Actualiser les messages")}
        </button>
      </div>
    )
  if (action.state === "submitted" || action.state === "unknown")
    return (
      <div className="composer">
        {action.state === "submitted" ? (
          <output>
            {action.turnKey && !turn.liveReview
              ? t(
                  "Submitted. If another message is approved, the composer will reopen.",
                  "Message envoyé. Si un autre message est approuvé, la zone de saisie réapparaîtra.",
                )
              : t(
                  "Submitted. Refresh to check for a reply.",
                  "Message envoyé. Actualisez pour voir la réponse.",
                )}
          </output>
        ) : (
          <p role="alert">
            {t(
              "Submission unconfirmed. Check history and any uploads with the operator before any new send.",
              "Envoi non confirmé. Vérifiez l’historique et les fichiers avec l’opérateur avant tout nouvel envoi.",
            )}
          </p>
        )}
        <button type="button" onClick={reload}>
          {t("Refresh messages", "Actualiser les messages")}
        </button>
      </div>
    )
  // Count only the envelope here. Control bounds and verifies the base64 payloads separately.
  const envelope = files.map((file) => ({
    ...file,
    url: `data:${file.mime};base64,`,
  }))
  const oversized =
    new TextEncoder().encode(turnBody(text, envelope)).length > 32768
  const disabled =
    oversized ||
    (action.fileCount
      ? files.length !== action.fileCount || text !== text.trim()
      : !text.trim())
  const label = t("Exact approved message", "Message exact approuvé")
  return (
    <div className="composer">
      <label htmlFor={draft}>
        {label} · {turn.providerID}/{turn.modelID}
      </label>
      {action.fileCount > 0 && (
        <ApprovedFiles count={action.fileCount} ready={setFiles} />
      )}
      {oversized ? (
        <p role="alert">
          {t(
            "Message exceeds the 32 KiB request limit.",
            "La demande dépasse la limite de 32 Kio.",
          )}
        </p>
      ) : (
        action.state === "invalid" && (
          <p role="alert">
            {action.fileCount
              ? t(
                  "Check the approved message and select the exact files again.",
                  "Vérifiez le message approuvé et sélectionnez à nouveau les fichiers exacts.",
                )
              : t(
                  "Check the approved text and size.",
                  "Vérifiez le texte approuvé et sa taille.",
                )}
          </p>
        )
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (disabled) return
          void action.send(text, files)
          setFiles([])
        }}
      >
        <textarea
          id={draft}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={32768}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" disabled={disabled}>
          {t("Send once", "Envoyer une fois")}
        </button>
      </form>
    </div>
  )
}

// A refreshed list has no layout until the current login is verified.
// React calls the ref with null on unmount, including access withdrawal.
let deferredScroll: HTMLDivElement | null = null
function scrollToLatest(log: HTMLDivElement | null) {
  deferredScroll = document.body.hidden ? log : null
  if (log && !document.body.hidden) log.scrollTop = log.scrollHeight
}

function MessageLog({
  messages,
  follow,
  children,
}: {
  messages: Message[]
  follow: boolean
  children: React.ReactNode
}) {
  const element = useRef<HTMLDivElement>(null)
  const pinned = useRef(follow)
  // Recheck each layout while pinned. A fresh composer can shrink the
  // transcript even when the message list is unchanged.
  useLayoutEffect(() => {
    if (messages.length && pinned.current) scrollToLatest(element.current)
    return () => scrollToLatest(null)
  })
  return (
    <div
      className="log"
      ref={element}
      onScroll={(e) => {
        const log = e.currentTarget
        pinned.current =
          log.scrollHeight - log.clientHeight - log.scrollTop < 32
      }}
    >
      {children}
    </div>
  )
}

function Conversation({ thread }: { thread: Thread }) {
  const action = useContext(Turn)
  const [revision, refresh] = useState(0)
  const [pages, setPages] = useState<string[]>([])
  const before = pages.at(-1)
  return (
    <section>
      <h2>{title(thread)}</h2>
      {before && (
        <nav>
          <button type="button" onClick={() => setPages(pages.slice(0, -1))}>
            {t("Newer →", "Suivants →")}
          </button>
          {pages.length > 1 && (
            <button type="button" onClick={() => setPages([])}>
              {t("Latest", "Les plus récents")}
            </button>
          )}
        </nav>
      )}
      <Result<Page>
        key={`${pages.length}-${revision}-${turn?.thread === thread.id ? action?.submissions : 0}`}
        read={{ path: "messages", id: thread.id, before }}
      >
        {({ messages, nextBefore }) => (
          <>
            <nav>
              {nextBefore && (
                <button
                  type="button"
                  onClick={() => setPages([...pages, nextBefore])}
                >
                  {t("← Older", "← Précédents")}
                </button>
              )}
            </nav>
            <MessageLog
              messages={messages}
              follow={
                !before &&
                turn?.thread === thread.id &&
                (revision > 0 || action?.state === "submitted")
              }
            >
              {!messages.length && (
                <p>{t("No messages yet.", "Aucun message.")}</p>
              )}
              {messages.map(({ info, parts }) => (
                <article key={info.id}>
                  <strong>
                    {info.role === "user" ? t("You", "Vous") : "Open Bot"}
                  </strong>
                  <p>
                    {parts
                      .filter(
                        (part) =>
                          part.type === "text" &&
                          !part.synthetic &&
                          !part.ignored,
                      )
                      .map((part) => part.text)
                      .join("\n") ||
                      t("No displayable text", "Aucun texte à afficher")}
                  </p>
                </article>
              ))}
            </MessageLog>
          </>
        )}
      </Result>
      {!before && turn?.thread === thread.id && (
        <Composer key={action?.turnKey} reload={() => refresh(revision + 1)} />
      )}
    </section>
  )
}

function History({ threads }: { threads: Thread[] }) {
  const [selected, select] = useState<Thread>()
  const [filter, setFilter] = useState("")
  const label = t("Filter conversations", "Filtrer les conversations")
  const visible = threads.filter((row) =>
    title(row).toLowerCase().includes(filter.trim().toLowerCase()),
  )
  return (
    <main>
      <aside>
        <input
          type="search"
          spellCheck={false}
          autoComplete="off"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label={label}
          placeholder={label}
        />
        <div className="threads">
          {!visible.length && (
            <p>{t("No conversations", "Aucune conversation")}</p>
          )}
          {visible.map((row) => (
            <button
              type="button"
              key={row.id}
              aria-pressed={selected?.id === row.id}
              onClick={() => select(row)}
            >
              {title(row)}
            </button>
          ))}
        </div>
      </aside>
      {selected ? (
        <Conversation key={selected.id} thread={selected} />
      ) : (
        <section>
          <h2>{t("Choose a conversation", "Choisissez une conversation")}</h2>
        </section>
      )}
    </main>
  )
}

function Memory() {
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState("")
  const label = t("Search your memories", "Rechercher dans vos souvenirs")
  return (
    <section>
      <h2>{t("Personal memory", "Mémoire personnelle")}</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setSearch(query.trim())
        }}
      >
        <input
          type="search"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setSearch("")
          }}
          aria-label={label}
          placeholder={label}
          maxLength={400}
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" disabled={!query.trim()}>
          {t("Search", "Rechercher")}
        </button>
      </form>
      {search && (
        <Result<{ memories: { uri: string; text: string }[] }>
          key={search}
          read={{ path: "memory", query: search }}
        >
          {({ memories }) => (
            <div className="log">
              {!memories.length && <p>{t("No matches.", "Aucun résultat.")}</p>}
              {memories.map((hit) => (
                <article key={hit.uri}>
                  <strong>{hit.uri.split("/").at(-1)}</strong>
                  <p>{hit.text}</p>
                </article>
              ))}
            </div>
          )}
        </Result>
      )}
    </section>
  )
}

type Viewer = Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
  disconnect(): void
  scaleViewport: boolean
}
async function loadViewer(): Promise<
  new (
    element: HTMLElement,
    url: string,
  ) => Viewer
> {
  // Resolved at runtime only by the controller with a reviewed viewer.
  const modulePath = new URL("/desktop/view/core/rfb.js", location.origin).href
  return (await import(modulePath)).default
}

function Desktop({ thread }: { thread: string }) {
  const target = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<
    "ready" | "connecting" | "connected" | "ended"
  >("ready")
  const stop = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    const hide = () => {
      if (document.hidden) stop.current()
    }
    document.addEventListener("visibilitychange", hide)
    return () => {
      document.removeEventListener("visibilitychange", hide)
      stop.current()
    }
  }, [])
  async function connect() {
    const element = target.current
    if (!element || document.hidden || lifetime.signal.aborted) return
    const controller = new AbortController()
    const { signal } = controller
    let viewer: Viewer | undefined
    function connected() {
      if (signal.aborted) return
      clearTimeout(timeout)
      setState("connected")
    }
    const finish = () => {
      if (signal.aborted) return
      controller.abort()
      clearTimeout(timeout)
      stop.current = () => {}
      // The pinned noVNC event implementation ignores AbortSignal options.
      viewer?.removeEventListener("connect", connected)
      viewer?.removeEventListener("disconnect", finish)
      viewer?.removeEventListener("credentialsrequired", finish)
      element.replaceChildren()
      setState("ended")
      viewer?.disconnect()
    }
    const timeout = setTimeout(finish, 20000)
    stop.current = finish
    setState("connecting")
    try {
      const response = await request({ path: "screen", id: thread }, signal)
      const { path } = await response.json()
      const RFB = await loadViewer()
      if (signal.aborted || lifetime.signal.aborted || document.hidden)
        return finish()
      viewer = new RFB(element, `ws://${location.host}/${path}`)
      viewer.scaleViewport = true
      viewer.addEventListener("connect", connected)
      viewer.addEventListener("disconnect", finish)
      viewer.addEventListener("credentialsrequired", finish)
    } catch {
      finish()
    }
  }
  const active = state === "connected" || state === "connecting"
  return (
    <section className="desktop">
      <div className="controls">
        <strong>{t("Linux desktop", "Bureau Linux")}</strong>
        <output>
          {state === "connected"
            ? t("Connected", "Connecté")
            : state === "connecting"
              ? t("Connecting…", "Connexion…")
              : state === "ended"
                ? t("Disconnected", "Déconnecté")
                : null}
        </output>
        {active ? (
          <button type="button" onClick={() => stop.current()}>
            {t("Disconnect", "Déconnecter")}
          </button>
        ) : (
          <button type="button" onClick={connect}>
            {t("Connect", "Connecter")}
          </button>
        )}
      </div>
      <p>
        {t(
          "Keyboard and pointer control the approved screen. Never enter passwords or sign in here.",
          "Le clavier et le pointeur contrôlent l’écran autorisé. Ne saisissez aucun mot de passe et ne vous authentifiez pas ici.",
        )}
      </p>
      <div className="viewer" ref={target} />
    </section>
  )
}

function AppReport({ binding }: { binding: string }) {
  const { pluginId, staticFrame } = JSON.parse(decodeURIComponent(binding))
  const title = `${pluginId} / ${staticFrame.tabId}`
  const [running, setRunning] = useState(!interactiveApp)
  useLayoutEffect(() => {
    if (!interactiveApp) return
    const hide = () => {
      if (document.hidden) setRunning(false)
    }
    document.addEventListener("visibilitychange", hide)
    return () => document.removeEventListener("visibilitychange", hide)
  }, [])
  if (!running)
    return (
      <section>
        <h2>{title}</h2>
        <p>
          {t(
            "This app runs a reviewed script. Keep secrets out. Hiding this tab or refreshing clears the app’s state.",
            "Cette application exécute un script vérifié. Ne saisissez aucun secret. Masquer cet onglet ou actualiser efface les données de la vue.",
          )}
        </p>
        <button
          type="button"
          onClick={() => {
            if (!document.hidden && !lifetime.signal.aborted) setRunning(true)
          }}
        >
          {t("Run app", "Lancer l’application")}
        </button>
      </section>
    )
  return (
    <section className="report">
      <h2>{title}</h2>
      <Result<{ staticFrame: number; frameUrl: string }>
        read={{ path: "app", binding }}
      >
        {(frame) =>
          frame.staticFrame === 1 &&
          /^\/api\/pages\/_frame\/[a-zA-Z0-9_-]{43}\/$/.test(frame.frameUrl) ? (
            <iframe
              title={title}
              src={frame.frameUrl}
              sandbox={interactiveApp ? "allow-scripts" : ""}
              referrerPolicy="no-referrer"
              allow="camera 'none'; microphone 'none'; display-capture 'none'; midi 'none'; geolocation 'none'"
            />
          ) : (
            <p role="alert">
              {t("App unavailable.", "Application indisponible.")}
            </p>
          )
        }
      </Result>
    </section>
  )
}

function Dashboard() {
  const action = useTurn()
  const [revision, refresh] = useState(0)
  const [tab, select] = useState("history")
  return (
    <Turn.Provider value={action}>
      <header>
        <h1>
          Open Bot{" "}
          <small>
            {desktopThread
              ? t("Interactive desktop", "Bureau interactif")
              : turn
                ? t("Approved chat", "Discussion approuvée")
                : interactiveApp
                  ? t("Interactive app", "Application interactive")
                  : t("Read only", "Lecture seule")}
          </small>
        </h1>
        <nav>
          <button
            type="button"
            aria-pressed={tab === "history"}
            onClick={() => select("history")}
          >
            Conversations
          </button>
          <button
            type="button"
            aria-pressed={tab === "memory"}
            onClick={() => select("memory")}
          >
            OpenViking
          </button>
          {report && (
            <button
              type="button"
              aria-pressed={tab === "app"}
              onClick={() => select("app")}
            >
              {t("App", "Application")}
            </button>
          )}
          {desktopThread && (
            <button
              type="button"
              aria-pressed={tab === "desktop"}
              onClick={() => select("desktop")}
            >
              {t("Desktop", "Bureau")}
            </button>
          )}
        </nav>
        <button type="button" onClick={() => refresh(revision + 1)}>
          {t("Refresh", "Actualiser")}
        </button>
      </header>
      {tab === "app" && report ? (
        <AppReport key={revision} binding={report} />
      ) : tab === "desktop" && desktopThread ? (
        <Desktop key={revision} thread={desktopThread} />
      ) : tab === "memory" ? (
        <Memory key={revision} />
      ) : (
        <Result<Thread[]> key={revision} read={{ path: "conversations" }}>
          {(threads) => <History threads={threads} />}
        </Result>
      )}
    </Turn.Provider>
  )
}

window.addEventListener("pagehide", retire)
async function discoverNotes(id: string, query: string) {
  const response = await request(
    { path: "notes", id, query },
    AbortSignal.timeout(22000),
  )
  return (await response.json()).names as string[]
}
async function submitProjectRequest(note: ProjectRequest) {
  // Only one request runs at a time. A later receipt cannot resolve an earlier lost write.
  const earlier = unconfirmed
  if (note.path === "create") unconfirmed = true
  const response = await request(note, AbortSignal.timeout(22000))
  if (note.path === "create") {
    if (response.status !== 204) throw new Error()
    unconfirmed = earlier
    return ""
  }
  return (await response.json()).text as string
}
root.render(
  team ? (
    <Result<Project[]> read={{ path: "projects" }}>
      {(projects) => (
        <TeamProjects
          projects={projects}
          t={t}
          submit={submitProjectRequest}
          discover={discoverNotes}
        />
      )}
    </Result>
  ) : (
    <Dashboard />
  ),
)
document.addEventListener("visibilitychange", visibilityChanged)
visibilityChanged()
