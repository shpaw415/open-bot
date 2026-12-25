import { type KeyboardEvent, useEffect, useRef, useState } from "react"
import type { WebsiteResult } from "./WebsiteLogin"
import {
  connectWebsiteViewer,
  type ViewerEvent,
  type ViewerFrame,
} from "./website-viewer"

export type ViewerProps = {
  en: boolean
  site: string
  manual: boolean
  readOnly: boolean
  interacted: boolean
  busy: boolean
  stage?: string
  attach: () => Promise<WebsiteResult>
  run: (action: string, data?: Record<string, unknown>) => void
}

// A request can be mounted both under the conversation and in Request Center.
// Never give the inactive copy a viewer ticket or focus.
export function foreground(node: HTMLElement) {
  if (
    !node.isConnected ||
    document.hidden ||
    node.closest("[inert],[aria-hidden=true],[hidden],dialog:not([open])")
  )
    return false
  const top =
    Array.from(document.querySelectorAll("dialog[open]")).at(-1) ??
    Array.from(document.querySelectorAll('[role="dialog"]')).at(-1)
  return (
    (!top || top.contains(node)) &&
    (!node.checkVisibility || node.checkVisibility())
  )
}

type Control = ViewerFrame["controls"][number]
type Client = ReturnType<typeof connectWebsiteViewer>
type Notice =
  | "changed"
  | "paste"
  | "interrupted"
  | "opening"
  | "paused"
  | "occupied"
const keys = new Set([
  "Backspace",
  "Delete",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
])
function fieldLabel(field: Control, en: boolean, site: string) {
  const labels: Record<string, [string, string]> = {
    Email: ["Courriel", "Email"],
    "Email or phone": ["Courriel ou téléphone", "Email or phone"],
    Phone: ["Téléphone", "Phone"],
    Username: ["Identifiant", "Username"],
    Password: ["Mot de passe", "Password"],
    "Verification code": ["Code de vérification", "Verification code"],
    Continue: ["Continuer", "Continue"],
    "Sign in": ["Se connecter", "Sign in"],
    "Verify code": ["Vérifier le code", "Verify code"],
  }
  const label = labels[field.label]?.[en ? 1 : 0]
  if (!label) return en ? "Sign-in control" : "Commande de connexion"
  return field.role === "password"
    ? en
      ? `${site} password`
      : `Mot de passe ${site}`
    : label
}

export function PrivateChromeView(props: ViewerProps) {
  const { en, manual, readOnly, run, site, stage, busy } = props
  const t = (fr: string, english: string) => (en ? english : fr)
  const current = useRef(props)
  current.current = props
  const surface = useRef<HTMLButtonElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const client = useRef<Client | null>(null)
  const displayed = useRef("")
  const changing = useRef(0)
  const submitting = useRef(false)
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<Notice | null>("opening")
  const [controls, setControls] = useState<Control[]>([])
  const [ready, setReady] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const width = manual ? 960 : 480,
    height = manual ? 720 : 216

  useEffect(() => {
    const button = surface.current
    const screen = canvas.current
    if (!button || !screen) return
    let ended = false,
      started = false
    let serial = 0,
      drawn = 0
    let timeout: ReturnType<typeof setTimeout>
    const close = () => {
      if (ended) return
      ended = true
      clearTimeout(timeout)
      client.current?.close()
      client.current = null
      displayed.current = ""
      // Reset the backing store synchronously, even when the page is frozen.
      screen.width = width
    }
    const stop = (why: Notice) => {
      if (ended) return
      close()
      setControls([])
      setKeyboard(false)
      setReady(false)
      setWaiting(false)
      setNotice(why)
    }
    const render = (frame: ViewerFrame) => {
      if (ended) return
      if (
        frame.width !== width ||
        frame.height !== height ||
        frame.controls.length > 8
      )
        return stop("interrupted")
      const order = ++serial
      const image = new Image()
      image.onerror = () => stop("interrupted")
      image.onload = () => {
        if (ended || order <= drawn) return
        if (!foreground(button)) return stop("paused")
        const context = screen.getContext("2d")
        if (
          !context ||
          image.naturalWidth !== width ||
          image.naturalHeight !== height
        )
          return stop("interrupted")
        context.drawImage(image, 0, 0)
        clearTimeout(timeout)
        drawn = order
        displayed.current = frame.generation
        setControls(frame.controls)
        setReady(true)
        client.current?.displayed(frame.generation, frame.sequence)
        if (frame.sequence >= changing.current) changing.current = 0
        if (!started) {
          started = true
          setNotice(null)
          if ((reload || current.current.interacted) && !manual)
            requestAnimationFrame(() => {
              if (!ended && foreground(button))
                button.focus({ preventScroll: true })
            })
        }
      }
      image.src = `data:image/jpeg;base64,${frame.image}`
    }
    const begin = async () => {
      if (ended || !foreground(button)) return stop("paused")
      submitting.current = false
      changing.current = 0
      setNotice("opening")
      try {
        // Do not broadcast attach receipts to the sibling card or store the
        // ticket in React state, history, a URL or a reconnect cache.
        const response = await current.current.attach()
        if (ended || !foreground(button)) return stop("paused")
        if (response.state !== "ticket" || !response.ticket) {
          stop(response.state === "busy" ? "occupied" : "interrupted")
          if (
            response.state === "stale" ||
            response.state === "gone" ||
            response.state === "interrupted"
          )
            current.current.run("status")
          return
        }
        timeout = setTimeout(() => stop("interrupted"), 10000)
        client.current = connectWebsiteViewer(
          response.ticket,
          render,
          (reason) => {
            if (ended) return
            stop("interrupted")
            if (reason === "changed" && !submitting.current)
              current.current.run("status")
          },
        )
      } catch {
        stop("interrupted")
      }
    }
    const pause = () => stop("paused")
    const check = () => {
      if (!ended && !foreground(button)) pause()
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-hidden", "inert", "hidden", "open"],
    })
    document.addEventListener("visibilitychange", check)
    window.addEventListener("pagehide", pause)
    // Wait for a dialog to enter the top layer and for Strict Mode cleanup.
    const task = setTimeout(begin, 0)
    return () => {
      clearTimeout(task)
      observer.disconnect()
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("pagehide", pause)
      close()
    }
  }, [reload, width, height, manual])

  const active = controls.find((c) => c.focused && c.role !== "button")
  const input = (event: ViewerEvent) => {
    const button = surface.current
    if (
      !button ||
      !foreground(button) ||
      !ready ||
      readOnly ||
      busy ||
      submitting.current
    )
      return
    const sent = !changing.current && client.current?.input(event)
    if (!sent) return setNotice("changed")
    if (
      event.type === "focus" ||
      event.type === "pointer" ||
      event.type === "scroll" ||
      (event.type === "key" &&
        ["Tab", "Shift+Tab", "Enter"].includes(event.key))
    )
      changing.current = sent
    if (notice !== "changed") setNotice(null)
  }
  const submit = async () => {
    const c = client.current
    if (
      !c ||
      notice === "changed" ||
      !ready ||
      submitting.current ||
      busy ||
      !surface.current ||
      !foreground(surface.current)
    )
      return
    submitting.current = true
    setWaiting(true)
    try {
      const receipt = await c.commit()
      if (
        client.current === c &&
        surface.current &&
        foreground(surface.current)
      )
        run(manual ? "finish" : "commit", receipt)
    } catch {
      if (client.current !== c) return
      c.close()
      client.current = null
      if (canvas.current) canvas.current.width = width
      setReady(false)
      setWaiting(false)
      setNotice("interrupted")
      run("status")
    }
  }
  const paste = (text: string) => {
    if (
      !active ||
      !text ||
      text.length > 1024 ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(text)
    )
      return setNotice("paste")
    input({ type: "paste", text })
  }
  const pasteOnce = async () => {
    const generation = displayed.current,
      c = client.current
    try {
      const value = await navigator.clipboard.readText()
      if (c !== client.current || generation !== displayed.current)
        return setNotice("changed")
      paste(value)
      surface.current?.focus({ preventScroll: true })
    } catch {
      setNotice("paste")
    }
  }

  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const { key } = event
    // AltGr produces ordinary printable characters on layouts such as
    // French AZERTY. Never forward a shortcut or a modifier by itself.
    const printableAltGr =
      event.getModifierState("AltGraph") && /^[^\p{C}]$/u.test(key)
    if (
      !event.isTrusted ||
      event.metaKey ||
      ((event.ctrlKey || event.altKey) && !printableAltGr) ||
      readOnly
    )
      return
    if (key === "Tab") {
      const fields = controls.filter((c) => c.role !== "button")
      const index = fields.findIndex((c) => c.focused)
      if (index < 0 || !fields[index + (event.shiftKey ? -1 : 1)]) return
      event.preventDefault()
      input({ type: "key", key: event.shiftKey ? "Shift+Tab" : "Tab" })
      return
    }
    if (key === "Enter" || keys.has(key) || /^[^\p{C}]$/u.test(key)) {
      event.preventDefault()
      event.stopPropagation()
      if (!active) return setNotice("changed")
      if (key === "Enter" && !manual) {
        if (event.repeat) return
        if (stage === "credentials" && active.role === "username")
          return input({ type: "key", key: "Tab" })
        return void submit()
      }
      input({ type: "key", key })
    }
  }
  const notes: Record<Notice, string> = {
    opening: t(
      "Ouverture de la fenêtre privée…",
      "Opening the private window…",
    ),
    changed: t(
      "Vérifiez le champ actif avant de poursuivre. La dernière saisie n’a pas été envoyée.",
      "Check the active field before continuing. Your last input wasn’t sent.",
    ),
    paste: t(
      "Impossible de coller. Sélectionnez le champ, puis collez une seule ligne.",
      "Couldn’t paste. Select a field, then paste a single line.",
    ),
    paused: t(
      "La fenêtre privée a été masquée. Rouvrez-la pour continuer.",
      "The private window was hidden. Reopen it to continue.",
    ),
    occupied: t(
      "La fenêtre privée est déjà ouverte. Fermez-la sur l’autre écran pour continuer.",
      "The private window is already open. Close it on the other screen to continue.",
    ),
    interrupted: t(
      "La fenêtre privée est déconnectée. Reconnectez-vous ou annulez.",
      "The private window is disconnected. Reconnect or cancel.",
    ),
  }
  const label = active
    ? fieldLabel(active, en, site)
    : t("Fenêtre privée", "Private window")
  const commitLabel = manual
    ? t("Je suis connecté", "I’m signed in")
    : stage === "code"
      ? t("Vérifier le code", "Verify code")
      : stage === "username"
        ? t("Continuer", "Continue")
        : t("Se connecter", "Sign in")
  const disabled = busy || waiting
  const key = (key: string) => input({ type: "key", key })
  return (
    <div className="ob-private-viewer">
      {notice && !busy && (
        <output className={notice === "opening" ? "" : "ob-private-error"}>
          {notes[notice]}
        </output>
      )}
      {ready && notice === "changed" && (
        <button
          type="button"
          onClick={(event) => {
            if (!event.isTrusted) return
            setNotice(null)
            surface.current?.focus({ preventScroll: true })
          }}
        >
          {t("J’ai vérifié le champ", "I checked the field")}
        </button>
      )}
      {!ready && notice !== "opening" && (
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            if (e.isTrusted) {
              run("status")
              setReload((n) => n + 1)
            }
          }}
        >
          {t("Reconnecter", "Reconnect")}
        </button>
      )}
      {ready && readOnly && (
        <p>
          {t(
            "Vérifiez la page. Aucun identifiant n’a été renvoyé.",
            "Check this page. No details were sent again.",
          )}
        </p>
      )}
      <div className="ob-private-screen" data-zoom={zoom} data-ready={ready}>
        <button
          ref={surface}
          type="button"
          className="ob-private-pixels"
          disabled={!ready || disabled || readOnly}
          aria-label={label}
          onPointerUp={(event) => {
            if (event.isTrusted && event.pointerType === "touch")
              setKeyboard(true)
          }}
          onClick={(e) => {
            if (!e.isTrusted || !e.detail) return
            e.currentTarget.focus({ preventScroll: true })
            const rect = e.currentTarget.getBoundingClientRect()
            const x = Math.floor(((e.clientX - rect.left) * width) / rect.width)
            const y = Math.floor(
              ((e.clientY - rect.top) * height) / rect.height,
            )
            const hit = controls.find(
              (c) =>
                x >= c.x && y >= c.y && x < c.x + c.width && y < c.y + c.height,
            )
            if (hit && (!hit.focused || hit.role === "button"))
              input({ type: "pointer", x, y })
          }}
          onKeyDown={keyDown}
          onPaste={(e) => {
            e.preventDefault()
            e.stopPropagation()
            if (e.isTrusted) paste(e.clipboardData.getData("text/plain"))
          }}
          style={{ width: zoom ? width : "100%" }}
        >
          <canvas
            ref={canvas}
            width={width}
            height={height}
            data-private-viewer={manual ? "manual" : "guided"}
          />
        </button>
      </div>
      {ready && (
        <>
          {!readOnly && manual && !controls.length && (
            <small>
              {t(
                "Aucun champ de connexion vérifié. Si le bon compte est affiché, choisissez « Je suis connecté ». Sinon, annulez.",
                "No verified sign-in fields. If you can see your account, choose “I’m signed in”. Otherwise cancel.",
              )}
            </small>
          )}
          {!readOnly && (
            <div className="ob-private-semantics">
              <span aria-live="polite">{label}</span>
              {controls.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  disabled={disabled}
                  data-private-control={c.role}
                  aria-pressed={!!c.focused}
                  onPointerUp={(event) => {
                    if (
                      event.isTrusted &&
                      event.pointerType === "touch" &&
                      c.role !== "button"
                    )
                      setKeyboard(true)
                  }}
                  onClick={(e) => {
                    if (!e.isTrusted) return
                    if (!c.focused || c.role === "button")
                      input({ type: "focus", id: c.id })
                    surface.current?.focus({ preventScroll: true })
                  }}
                >
                  {fieldLabel(c, en, site)}
                </button>
              ))}
            </div>
          )}
          <div className="ob-login-tools">
            {!readOnly && (
              <>
                <button
                  type="button"
                  disabled={!active || disabled}
                  onClick={(e) => {
                    if (e.isTrusted) void pasteOnce()
                  }}
                >
                  {t("Coller", "Paste")}
                </button>
                <button
                  type="button"
                  aria-expanded={keyboard}
                  disabled={!active || disabled}
                  onClick={(e) => {
                    if (e.isTrusted) setKeyboard(!keyboard)
                  }}
                >
                  {t("Clavier", "Keyboard")}
                </button>
              </>
            )}
            <button type="button" onClick={() => setZoom(!zoom)}>
              {zoom ? t("Ajuster", "Fit") : t("Agrandir", "Zoom")}
            </button>
            {manual && !readOnly && (
              <>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={(e) => {
                    if (e.isTrusted) input({ type: "scroll", dy: -460 })
                  }}
                >
                  ↑ {t("Haut", "Up")}
                </button>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={(e) => {
                    if (e.isTrusted) input({ type: "scroll", dy: 460 })
                  }}
                >
                  ↓ {t("Bas", "Down")}
                </button>
              </>
            )}
          </div>
          {!readOnly && keyboard && active && (
            <TouchKeyboard en={en} press={key} disabled={disabled} />
          )}
          {readOnly && (
            <button
              type="button"
              className="ob-private-primary"
              data-private-action="continue"
              disabled={disabled}
              onClick={(e) => {
                if (e.isTrusted) run("continue")
              }}
            >
              {t("Continuer ici", "Continue here")}
            </button>
          )}
          <button
            type="button"
            data-private-action={manual ? "finish" : "commit"}
            className={readOnly ? "" : "ob-private-primary"}
            disabled={disabled || notice === "changed"}
            onClick={(e) => {
              if (e.isTrusted) void submit()
            }}
          >
            {commitLabel}
          </button>
        </>
      )}
    </div>
  )
}

const layouts = {
  letters: ["qwertyuiop", "asdfghjkl", "zxcvbnm@."],
  numbers: ["1234567890", "-/:;()$&@", ".,?!'#+=%"],
  extra: ["[]{}<>^_*~", '\\|€£¥•\u0060"', "éèêçàùâîôü"],
}
function TouchKeyboard({
  en,
  press,
  disabled,
}: {
  en: boolean
  press: (key: string) => void
  disabled: boolean
}) {
  const [caps, setCaps] = useState(false)
  const [layout, setLayout] = useState<keyof typeof layouts>("letters")
  const send = (key: string) => {
    press(key)
    setCaps(false)
  }
  return (
    <fieldset
      className="ob-private-keys"
      aria-label={en ? "On-screen keyboard" : "Clavier à l’écran"}
      disabled={disabled}
    >
      {layouts[layout].map((row) => (
        <div key={row}>
          {[...(caps ? row.toUpperCase() : row)].map((char) => (
            <button
              key={char}
              type="button"
              onClick={(e) => {
                if (e.isTrusted) send(char)
              }}
            >
              {char}
            </button>
          ))}
        </div>
      ))}
      <div>
        <button
          type="button"
          aria-pressed={caps}
          aria-label={en ? "Shift" : "Majuscule"}
          onClick={() => setCaps(!caps)}
        >
          ⇧
        </button>
        <button
          type="button"
          onClick={() =>
            setLayout(layout === "letters" ? "numbers" : "letters")
          }
        >
          {layout === "letters" ? "123" : "ABC"}
        </button>
        <button
          type="button"
          onClick={() => setLayout(layout === "extra" ? "letters" : "extra")}
        >
          {layout === "extra" ? "ABC" : "#+é"}
        </button>
        <button
          type="button"
          onClick={(e) => {
            if (e.isTrusted) send(" ")
          }}
        >
          {en ? "Space" : "Espace"}
        </button>
        <button
          type="button"
          aria-label={en ? "Backspace" : "Effacer"}
          onClick={(e) => {
            if (e.isTrusted) send("Backspace")
          }}
        >
          ⌫
        </button>
      </div>
    </fieldset>
  )
}
