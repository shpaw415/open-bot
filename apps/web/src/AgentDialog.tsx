import Button from "@shpaw415/mui-lite/Button"
import { useEffect, useId, useRef, useState } from "react"
import {
  type AgentUI,
  dialogData,
  type Field,
  validSubmission,
} from "../../../packages/agent-ui"
import AccessibleDialog from "./AccessibleDialog"
import type { Question } from "./AgentQuestions"
import { api } from "./api"
import "./agent-dialog.css"

type Data = Record<string, unknown>
type Props = {
  item: Question
  ui: AgentUI
  en: boolean
  onClose: () => void
  answered: (id: string, receipt: string) => void
}

function initial(ui: AgentUI): Data {
  if (ui.engine !== "json") return {}
  return Object.fromEntries(
    ui.components.flatMap((c) => {
      if (!("id" in c)) return []
      const fallback =
        c.type === "switch" || c.type === "checkbox"
          ? false
          : c.type === "slider"
            ? (c.min ?? 0)
            : c.type === "color"
              ? "#000000"
              : ""
      return [[c.id, c.default ?? fallback]]
    }),
  )
}

function NativeField({
  field: f,
  value,
  change,
}: {
  field: Field
  value: unknown
  change: (v: unknown) => void
}) {
  const id = useId()
  const text = String(value ?? "")
  const title = f.label + (f.required ? " *" : "")
  if (f.type === "radio")
    return (
      <fieldset>
        <legend>{title}</legend>
        {f.options?.map((o) => (
          <label key={o}>
            <input
              type="radio"
              name={id}
              checked={text === o}
              required={f.required}
              onChange={() => change(o)}
            />{" "}
            {o}
          </label>
        ))}
      </fieldset>
    )
  if (f.type === "switch" || f.type === "checkbox")
    return (
      <label className="ob-dialog-check">
        <input
          type="checkbox"
          role={f.type === "switch" ? "switch" : undefined}
          checked={value === true}
          required={f.required}
          onChange={(e) => change(e.currentTarget.checked)}
        />
        {title}
      </label>
    )
  const common = { id, required: f.required, value: text }
  return (
    <div>
      <label htmlFor={id}>
        {title}
        {f.type === "slider" && <output> · {text}</output>}
      </label>
      {f.type === "textarea" ? (
        <textarea
          {...common}
          rows={3}
          maxLength={2000}
          onChange={(e) => change(e.currentTarget.value)}
        />
      ) : f.type === "select" ? (
        <select {...common} onChange={(e) => change(e.currentTarget.value)}>
          <option value="">—</option>
          {f.options?.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : (
        <input
          {...common}
          type={f.type === "slider" ? "range" : f.type}
          min={f.min}
          max={f.max}
          step={f.type === "number" || f.type === "slider" ? "any" : undefined}
          maxLength={2000}
          onChange={(e) =>
            change(
              (f.type === "number" || f.type === "slider") &&
                e.currentTarget.value !== ""
                ? e.currentTarget.valueAsNumber
                : e.currentTarget.value,
            )
          }
        />
      )}
    </div>
  )
}

// Grant only one private channel to the original document. No host RPC,
// session identifier, dashboard SDK or question endpoint is sent to it.
function frameDocument(html: string, draft: Data, en: boolean) {
  const json = JSON.stringify(draft).replaceAll("<", "\\u003c")
  return `<!doctype html><html lang="${en ? "en" : "fr"}"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; worker-src 'none'">
<meta name="referrer" content="no-referrer"><style>body{font:16px system-ui}</style>
<script>
(()=>{
  const {port1,port2}=new MessageChannel()
  const send=(op,data)=>port1.postMessage({op,data})
  // Keyboard events inside the sandbox do not bubble to the host overlay.
  addEventListener('keydown',event=>{
    if(event.isTrusted && event.key==='Escape' && !event.isComposing) send('cancel')
  },true)
  const draft=${json}
  window.openbot=Object.freeze({dialog:Object.freeze({
    getData:()=>structuredClone(draft),
    setDraft:value=>send('draft',value),
    submit:value=>send('submit',value),
    resize:px=>send('resize',px),
    cancel:()=>send('cancel')
  })})
  parent.postMessage('ob-agent-dialog-ready','*',[port2])
})()
</script>${html}`
}

function DialogFrame({
  html,
  draft,
  title,
  en,
  onMessage,
}: {
  html: string
  draft: Data
  title: string
  en: boolean
  onMessage: (op: string, data: unknown) => void
}) {
  const ref = useRef<HTMLIFrameElement>(null)
  const [failed, setFailed] = useState(false)
  const [height, setHeight] = useState(440)
  const handler = useRef(onMessage)
  handler.current = onMessage
  const [src] = useState(() => frameDocument(html, draft, en))
  useEffect(() => {
    const frame = ref.current
    if (!frame) return
    let port: MessagePort | undefined
    let loaded = false
    let closed = false
    const fail = () => {
      closed = true
      port?.close()
      setFailed(true)
    }
    const timeout = setTimeout(fail, 10000)
    function ready(event: MessageEvent) {
      if (
        closed ||
        port ||
        event.source !== frame?.contentWindow ||
        event.origin !== "null" ||
        event.data !== "ob-agent-dialog-ready" ||
        !event.ports[0]
      )
        return
      clearTimeout(timeout)
      port = event.ports[0]
      // Retire runaway widgets instead of repainting or writing storage indefinitely.
      let windowStart = Date.now()
      let count = 0
      port.onmessage = ({ data: msg }) => {
        if (closed || !msg) return
        if (Date.now() - windowStart >= 1000) {
          windowStart = Date.now()
          count = 0
        }
        if (++count > 240) return fail()
        if (msg.op === "resize" && Number.isFinite(msg.data))
          setHeight(Math.max(150, Math.min(1200, msg.data)))
        else handler.current(msg.op, msg.data)
      }
    }
    window.addEventListener("message", ready)
    frame.onload = () => {
      if (loaded) fail()
      else if (document.activeElement === document.body) frame.focus()
      loaded = true
    }
    frame.srcdoc = src
    return () => {
      closed = true
      clearTimeout(timeout)
      port?.close()
      window.removeEventListener("message", ready)
      frame.onload = null
    }
  }, [src])
  if (failed)
    return (
      <p role="alert">
        {en
          ? "The custom view stopped. Close and reopen to retry."
          : "Vue interrompue. Fermez et rouvrez pour réessayer."}
      </p>
    )
  return (
    <iframe
      title={title}
      ref={ref}
      tabIndex={0}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      allow="camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'"
      style={{ height }}
    />
  )
}

export function AgentDialog({ item, ui, en, onClose, answered }: Props) {
  const key = `ob-dialog:${item.id}`
  const [values, setValues] = useState<Data>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? "null")
      if (saved?.expiresAt === item.expiresAt && dialogData(saved.data))
        return saved.data
    } catch {}
    return initial(ui)
  })
  const [started, start] = useState(false)
  const [review, setReview] = useState<Data | null>(null)
  const reviewTitle = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (review) reviewTitle.current?.focus()
  }, [review])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const name = useId()
  const clear = () => {
    try {
      sessionStorage.removeItem(key)
    } catch {}
  }
  useEffect(() => {
    const timer = setTimeout(
      () => {
        try {
          sessionStorage.removeItem(key)
        } catch {}
        onClose()
      },
      Math.max(0, item.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [item.expiresAt, key, onClose])
  const t = (a: string, b: string) => (en ? a : b)
  const invalid = t(
    "Check the required fields and response size. Never include secrets.",
    "Vérifiez les champs obligatoires et la taille de la réponse. Aucun secret.",
  )
  function save(data: Data) {
    setValues(data)
    setError("")
    try {
      if (dialogData(data))
        sessionStorage.setItem(
          key,
          JSON.stringify({ expiresAt: item.expiresAt, data }),
        )
      else clear()
    } catch {}
  }
  async function finish(reject: boolean) {
    if (busy) return
    const data = ui.engine !== "json" ? review : values
    if (!reject && !validSubmission(ui, data)) {
      setError(invalid)
      return
    }
    setBusy(true)
    try {
      await api(`/api/questions/${item.id}/answer`, {
        method: "POST",
        body: JSON.stringify(
          reject ? { action: "reject" } : { action: "submit", data },
        ),
      })
      clear()
      answered(
        item.id,
        reject ? t("Closed", "Fermé") : t("Response sent", "Réponse envoyée"),
      )
      onClose()
    } catch {
      setError(
        t(
          "Could not save. Check for secrets or an expired request.",
          "Envoi impossible. Vérifiez les secrets ou l’expiration de la demande.",
        ),
      )
      setBusy(false)
    }
  }
  const width = { small: 420, medium: 620, large: 960, fullscreen: "100vw" }[
    ui.size
  ]
  const full = ui.size === "fullscreen"
  return (
    <AccessibleDialog
      open
      uiProtected
      aria-labelledby={name}
      suspendEscape={busy}
      onClose={busy ? undefined : onClose}
      slotProps={{
        paper: {
          style: {
            width,
            maxWidth: full ? "100vw" : "calc(100vw - 24px)",
            height: full ? "100dvh" : undefined,
            maxHeight: full ? "100dvh" : "calc(100dvh - 32px)",
            margin: 0,
            overflow: "hidden",
            background: "var(--ob-surface)",
            color: "var(--ob-text)",
          },
        },
      }}
    >
      <section className="ob-agent-dialog">
        <header>
          <small>
            {t("Agent view", "Vue de l’agent")} · {item.label}
          </small>
          <h2 id={name}>{item.spec.title}</h2>
          {item.spec.question && <p>{item.spec.question}</p>}
          <small>
            {t(
              "Never enter passwords, keys or payment details.",
              "Ne saisissez aucun mot de passe, clé ou renseignement bancaire.",
            )}
          </small>
        </header>
        <div className="ob-dialog-content">
          {ui.engine === "json" ? (
            ui.components.map((c, i) =>
              "id" in c ? (
                <NativeField
                  key={c.id}
                  field={c}
                  value={values[c.id]}
                  change={(v) => save({ ...values, [c.id]: v })}
                />
              ) : c.type === "heading" ? (
                <h3 key={`heading-${c.text}-${i}`}>{c.text}</h3>
              ) : (
                <p key={`paragraph-${c.text}-${i}`}>{c.text}</p>
              ),
            )
          ) : !started ? (
            <div>
              <p>
                {t(
                  "This runs interactive code written by the agent. Open it only if you trust the content.",
                  "Ce contenu exécute du code écrit par l’agent. Ouvrez-le uniquement si vous lui faites confiance.",
                )}
              </p>
              <Button
                variant="outlined"
                onClick={(e) => {
                  if (e.isTrusted) start(true)
                }}
              >
                {t("Open interactive view", "Ouvrir la vue interactive")}
              </Button>
            </div>
          ) : review ? (
            <div>
              <h3 ref={reviewTitle} tabIndex={-1}>
                {t(
                  "Review what will be sent",
                  "Vérifiez les données à envoyer",
                )}
              </h3>
              <pre>{JSON.stringify(review, null, 2)}</pre>
              <Button disabled={busy} onClick={() => setReview(null)}>
                {t("Back to view", "Retour à la vue")}
              </Button>
            </div>
          ) : (
            <DialogFrame
              html={ui.html}
              title={item.spec.title}
              draft={values}
              en={en}
              onMessage={(op, data) => {
                if (op === "cancel") return onClose()
                if (op !== "draft" && op !== "submit") return
                if (!dialogData(data)) {
                  setError(invalid)
                  return
                }
                if (op === "draft") save(data)
                else if (!ui.displayOnly) {
                  setReview(data)
                  setError("")
                }
              }}
            />
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        <footer>
          <Button
            disabled={busy}
            onClick={(e) => {
              if (e.isTrusted) void finish(true)
            }}
          >
            {ui.displayOnly ? t("Dismiss", "Fermer") : t("Decline", "Refuser")}
          </Button>
          <Button disabled={busy} onClick={onClose}>
            {t("Later", "Plus tard")}
          </Button>
          {!ui.displayOnly && (ui.engine === "json" || review) && (
            <Button
              variant="contained"
              disabled={busy}
              onClick={(e) => {
                if (e.isTrusted) void finish(false)
              }}
            >
              {(ui.engine === "json" && ui.submitLabel) ||
                t("Send response", "Envoyer la réponse")}
            </Button>
          )}
        </footer>
      </section>
    </AccessibleDialog>
  )
}
