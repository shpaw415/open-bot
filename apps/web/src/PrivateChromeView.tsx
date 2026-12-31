import {
  type KeyboardEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import type { WebsiteResult } from "./WebsiteLogin"
import {
  connectionFields,
  connectWebsiteViewer,
  fieldCrops,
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
  connection?: boolean
  entryCheck?: { current: string | undefined }
  revision?: string
  identifier?: WebsiteResult["identifier"]
  usernameLabel?: string
  recover?: () => Promise<boolean>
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
  | "restoring"
  | "check"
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
    "Email or username": ["Courriel ou identifiant", "Email or username"],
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
  const { en, manual, readOnly, run, site, stage, busy, connection } = props
  const t = (fr: string, english: string) => (en ? english : fr)
  const current = useRef(props)
  current.current = props
  const viewer = useRef<HTMLDivElement>(null)
  const focusField = () =>
    viewer.current
      ?.querySelector<HTMLButtonElement>(
        "[data-active-field], .ob-private-pixels",
      )
      ?.focus({ preventScroll: true })
  const focusNext = useRef(false)
  const client = useRef<Client | null>(null)
  const displayed = useRef("")
  const selected = useRef("")
  const changing = useRef(0)
  const pasteClient = useRef<Client | null>(null)
  const [pasting, setPasting] = useState(false)
  const submitting = useRef(false)
  const committed = useRef(false)
  const retried = useRef(false)
  // This gate survives a reconnect, a minimized modal and changes to
  // transient messages (e.g. a failed paste). Never retain the input.
  const localCheck = useRef<string | undefined>(undefined)
  const revision = props.revision ?? "current"
  const checkEntry = props.entryCheck ?? localCheck
  const [requiresCheck, setRequiresCheck] = useState(false)
  const interrupt = useRef<() => void>(undefined)
  const [reload, setReload] = useState(0)
  const [notice, setNotice] = useState<Notice | null>("opening")
  const [controls, setControls] = useState<Control[]>([])
  const [ready, setReady] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const touchField = useRef<HTMLButtonElement | null>(null)
  const [zoom, setZoom] = useState(false)
  const [waiting, setWaiting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const width = manual ? 960 : 480,
    height = manual ? 720 : 216

  useLayoutEffect(() => {
    if (
      ready &&
      focusNext.current &&
      viewer.current &&
      foreground(viewer.current)
    ) {
      focusNext.current = false
      focusField()
    }
  })

  useEffect(() => {
    if (notice !== "restoring" || busy) return
    const timer = setTimeout(() => {
      setNotice("opening")
      setReload((n) => n + 1)
    }, 250)
    return () => clearTimeout(timer)
  }, [notice, busy])

  useEffect(() => {
    const root = viewer.current
    if (!root) return
    const screens = Array.from(root.querySelectorAll("canvas"))
    let ended = false,
      started = false,
      resume = false
    let serial = 0,
      drawn = 0
    let timeout: ReturnType<typeof setTimeout>
    const close = () => {
      if (ended) return
      ended = true
      clearTimeout(timeout)
      if (connection && (client.current?.unsettled() || pasteClient.current))
        checkEntry.current = revision
      pasteClient.current = null
      client.current?.close()
      client.current = null
      displayed.current = ""
      selected.current = ""
      focusNext.current = false
      // Reset the backing store synchronously, even when the page is frozen.
      for (const screen of screens) screen.width = 0
    }
    const stop = (why: Notice, retryable = false) => {
      if (ended) return
      close()
      setControls([])
      setKeyboard(false)
      setSwitching(false)
      setReady(false)
      setWaiting(false)
      setPasting(false)
      setNotice(why)
      // Try one ordinary disconnect per revision. Returning to a paused
      // tab and choosing Reconnect are separate owner actions.
      if (
        connection &&
        current.current.recover &&
        !committed.current &&
        (why === "paused" || (retryable && !retried.current))
      ) {
        if (retryable) retried.current = true
        resume = true
        if (foreground(root)) check()
      }
    }
    interrupt.current = () => stop("interrupted")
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
        if (!foreground(root)) return stop("paused")
        if (image.naturalWidth !== width || image.naturalHeight !== height)
          return stop("interrupted")
        if (connection) {
          const crops = fieldCrops(frame, stage)
          if (!crops || crops.length !== screens.length)
            return stop("interrupted")
          for (const [i, { x, y, width, height }] of crops.entries()) {
            const screen = screens[i]
            screen.width = width
            screen.height = height
            const context = screen.getContext("2d")
            if (!context) return stop("interrupted")
            context.drawImage(image, x, y, width, height, 0, 0, width, height)
          }
          selected.current = frame.controls.find((c) => c.focused)?.id ?? ""
        } else {
          const screen = screens[0]
          if (screen.width !== width) screen.width = width
          const context = screen.getContext("2d")
          if (!context) return stop("interrupted")
          context.drawImage(image, 0, 0)
        }
        clearTimeout(timeout)
        drawn = order
        displayed.current = frame.generation
        setControls(frame.controls)
        setReady(true)
        client.current?.displayed(frame.generation, frame.sequence)
        if (changing.current && frame.sequence >= changing.current) {
          changing.current = 0
          setSwitching(false)
          if (connection) focusNext.current = true
        }
        if (!started) {
          started = true
          setRequiresCheck(checkEntry.current === revision)
          setNotice(checkEntry.current === revision ? "check" : null)
          if ((reload || current.current.interacted) && !manual)
            focusNext.current = true
        }
      }
      image.src = `data:image/jpeg;base64,${frame.image}`
    }
    const begin = async () => {
      if (ended || !foreground(root)) return stop("paused")
      submitting.current = false
      committed.current = false
      changing.current = 0
      setNotice("opening")
      try {
        if (connection && reload) {
          if (!(await current.current.recover?.())) return stop("interrupted")
          if (ended || !foreground(root)) return stop("paused")
        }
        // Do not broadcast attach receipts to the sibling card or store the
        // ticket in React state, history, a URL or a reconnect cache.
        const response = await current.current.attach()
        if (ended) return
        if (response.state !== "ticket" || !response.ticket) {
          stop(
            response.state === "busy" ? "occupied" : "interrupted",
            response.state === "offline",
          )
          if (
            response.state === "stale" ||
            response.state === "gone" ||
            response.state === "interrupted"
          )
            current.current.run("status")
          return
        }
        if (!foreground(root)) return stop("paused")
        timeout = setTimeout(() => stop("interrupted", true), 10000)
        client.current = connectWebsiteViewer(
          response.ticket,
          render,
          (reason, retryable) => {
            if (ended) return
            stop("interrupted", retryable)
            if (
              reason === "changed" &&
              !(connection ? committed.current : submitting.current)
            )
              current.current.run("status")
          },
        )
      } catch {
        stop("interrupted")
      }
    }
    const pause = () => stop("paused")
    const check = () => {
      if (!foreground(root)) return pause()
      if (resume) {
        resume = false
        setNotice("restoring")
      }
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
    window.addEventListener("pageshow", check)
    // Wait for a dialog to enter the top layer and for Strict Mode cleanup.
    const task = setTimeout(begin, 0)
    return () => {
      clearTimeout(task)
      observer.disconnect()
      document.removeEventListener("visibilitychange", check)
      window.removeEventListener("pagehide", pause)
      window.removeEventListener("pageshow", check)
      interrupt.current = undefined
      close()
    }
  }, [reload, width, height, manual, connection, stage, checkEntry, revision])

  const active = controls.find((c) => c.focused && c.role !== "button")
  const missedInput = () => {
    if (connection) {
      checkEntry.current = revision
      setRequiresCheck(true)
    }
    setNotice("changed")
  }
  const input = (event: ViewerEvent) => {
    const root = viewer.current
    if (
      !root ||
      !foreground(root) ||
      !ready ||
      readOnly ||
      busy ||
      submitting.current
    )
      return
    if (pasteClient.current) return missedInput()
    if (connection && active?.id !== selected.current) return missedInput()
    const sent = !changing.current && client.current?.input(event)
    if (!sent) return missedInput()
    if (
      event.type === "focus" ||
      event.type === "pointer" ||
      event.type === "scroll" ||
      (event.type === "key" &&
        ["Tab", "Shift+Tab", "Enter"].includes(event.key))
    ) {
      changing.current = sent
      if (connection) setSwitching(true)
    } else if (notice !== "changed" && checkEntry.current !== revision) {
      setNotice(null)
    }
  }
  const submit = async () => {
    const c = client.current
    if (
      !c ||
      pasteClient.current ||
      checkEntry.current === revision ||
      notice === "changed" ||
      (connection && (changing.current || selected.current !== active?.id)) ||
      !ready ||
      submitting.current ||
      busy ||
      !viewer.current ||
      !foreground(viewer.current)
    )
      return
    submitting.current = true
    setWaiting(true)
    try {
      const receipt = await c.commit()
      if (
        client.current === c &&
        viewer.current &&
        foreground(viewer.current)
      ) {
        committed.current = true
        run(manual ? "finish" : "commit", receipt)
      }
    } catch {
      if (client.current !== c) return
      interrupt.current?.()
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
    if (!c || pasteClient.current || submitting.current) return
    pasteClient.current = c
    setPasting(true)
    let value: string
    try {
      value = await navigator.clipboard.readText()
    } catch {
      if (c === client.current) setNotice("paste")
      return
    } finally {
      if (pasteClient.current === c) {
        pasteClient.current = null
        setPasting(false)
      }
    }
    if (c !== client.current) return
    if (generation !== displayed.current || changing.current)
      return missedInput()
    paste(value)
    focusField()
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
      if (connection) return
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
      if (
        !active ||
        (connection && event.currentTarget.dataset.activeField !== active.role)
      )
        return missedInput()
      if (key === "Enter" && !manual) {
        if (event.repeat) return
        if (stage === "credentials" && active.role === "username") {
          if (connection) return input({ type: "focus", id: controls[1].id })
          return input({ type: "key", key: "Tab" })
        }
        return void submit()
      }
      input({ type: "key", key })
    }
  }
  const notes: Record<Notice, string> = {
    opening: t("Ouverture de la connexion…", "Opening sign-in…"),
    restoring: t("Reconnexion…", "Reconnecting…"),
    check: t(
      "Vérifiez votre saisie. Votre dernière modification a peut-être été perdue.",
      "Check your entry. Your last change may be missing.",
    ),
    changed: connection
      ? t(
          "Une partie de votre saisie n’a pas été envoyée. Vérifiez le champ.",
          "Some input wasn’t sent. Check your entry.",
        )
      : t(
          "Vérifiez le champ actif avant de poursuivre. La dernière saisie n’a pas été envoyée.",
          "Check the active field before continuing. Your last input wasn’t sent.",
        ),
    paste: t(
      "Impossible de coller. Sélectionnez le champ, puis collez une seule ligne.",
      "Couldn’t paste. Select a field, then paste a single line.",
    ),
    paused: t(
      "La fenêtre de connexion a été masquée. Reconnectez-vous pour continuer.",
      "The sign-in window was hidden. Reconnect to continue.",
    ),
    occupied: connection
      ? t(
          "Cette connexion est déjà ouverte. Fermez l’autre fenêtre ou attendez un instant avant de vous reconnecter.",
          "Sign-in is already open. Close the other window or wait a moment, then reconnect.",
        )
      : t(
          "La fenêtre de connexion est déjà ouverte. Fermez-la sur l’autre écran pour continuer.",
          "The sign-in window is already open. Close it on the other screen to continue.",
        ),
    interrupted: t(
      "La connexion a été interrompue. Reconnectez-vous ou annulez.",
      "The sign-in window disconnected. Reconnect or cancel.",
    ),
  }
  const label = active
    ? fieldLabel(active, en, site)
    : t("Fenêtre de connexion", "Sign-in window")
  const usernameLabel =
    props.usernameLabel ??
    (props.identifier === "email" ? t("Courriel", "Email") : undefined)
  const commitLabel = manual
    ? t("Je suis connecté", "I’m signed in")
    : stage === "code"
      ? t("Vérifier le code", "Verify code")
      : stage === "username"
        ? t("Continuer", "Continue")
        : t("Se connecter", "Sign in")
  const disabled = busy || waiting
  const checking =
    connection && disabled
      ? t(
          `Vérification de la connexion à ${site}…`,
          `Checking your ${site} sign-in…`,
        )
      : undefined
  const pending = notice === "opening" || notice === "restoring"
  const key = (key: string) => input({ type: "key", key })
  const commit = (
    <button
      type="button"
      data-private-action={manual ? "finish" : "commit"}
      className={readOnly ? "" : "ob-private-primary"}
      disabled={
        disabled ||
        pasting ||
        switching ||
        requiresCheck ||
        notice === "changed"
      }
      onClick={(e) => {
        if (e.isTrusted) void submit()
      }}
    >
      {connection ? (
        <span aria-live="polite">{checking ?? commitLabel}</span>
      ) : (
        commitLabel
      )}
    </button>
  )
  return (
    <div ref={viewer} className="ob-private-viewer">
      {!ready && checking && <output>{checking}</output>}
      {notice && !busy && (
        <output className={pending ? "" : "ob-private-error"}>
          {notes[notice]}
        </output>
      )}
      {ready && requiresCheck && notice !== "changed" && notice !== "check" && (
        <output className="ob-private-error">{notes.check}</output>
      )}
      {ready && (requiresCheck || notice === "changed") && (
        <button
          type="button"
          disabled={disabled || switching || pasting}
          onClick={(event) => {
            if (!event.isTrusted || !foreground(event.currentTarget)) return
            setRequiresCheck(false)
            setNotice(null)
            checkEntry.current = undefined
            focusField()
          }}
        >
          {t("J’ai vérifié le champ", "I checked the field")}
        </button>
      )}
      {!ready && !pending && !checking && (
        <button
          type="button"
          disabled={busy}
          onClick={(e) => {
            if (e.isTrusted && foreground(e.currentTarget)) {
              if (!connection) run("status")
              setNotice("opening")
              retried.current = false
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
      {connection ? (
        <div
          className="ob-private-fields"
          data-zoom={zoom}
          data-ready={ready}
          hidden={!ready}
        >
          {connectionFields(stage).map((role, i) => {
            const field = controls[i]
            const name =
              field &&
              (role === "username" && usernameLabel
                ? usernameLabel
                : fieldLabel(field, en, site))
            return (
              <button
                type="button"
                key={role}
                className="ob-private-field"
                disabled={!ready || disabled || readOnly}
                data-private-control={field?.role}
                data-active-field={field?.focused ? role : undefined}
                aria-label={name}
                aria-pressed={field?.focused}
                onFocus={(e) => {
                  if (e.isTrusted && field && !field.focused)
                    input({ type: "focus", id: field.id })
                }}
                onPointerDown={(e) => {
                  touchField.current =
                    e.isTrusted && e.pointerType === "touch"
                      ? e.currentTarget
                      : null
                }}
                onClick={(e) => {
                  if (!e.isTrusted) return
                  // Wait for click. Opening on pointerup recenters the dialog
                  // and can land the same tap on a different control.
                  if (e.detail && touchField.current === e.currentTarget)
                    setKeyboard(true)
                  touchField.current = null
                  e.currentTarget.focus({ preventScroll: true })
                }}
                onKeyDown={keyDown}
                onPaste={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!e.isTrusted) return
                  if (!field?.focused) return missedInput()
                  paste(e.clipboardData.getData("text/plain"))
                }}
              >
                <span>{name}</span>
                <canvas
                  data-private-viewer="guided"
                  style={{ width: zoom ? "150%" : "100%" }}
                />
              </button>
            )
          })}
        </div>
      ) : (
        <div className="ob-private-screen" data-zoom={zoom} data-ready={ready}>
          <button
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
              const x = Math.floor(
                ((e.clientX - rect.left) * width) / rect.width,
              )
              const y = Math.floor(
                ((e.clientY - rect.top) * height) / rect.height,
              )
              const hit = controls.find(
                (c) =>
                  x >= c.x &&
                  y >= c.y &&
                  x < c.x + c.width &&
                  y < c.y + c.height,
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
              width={width}
              height={height}
              data-private-viewer={manual ? "manual" : "guided"}
            />
          </button>
        </div>
      )}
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
          {!connection && !readOnly && (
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
                    focusField()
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
                  disabled={!active || disabled || switching || pasting}
                  onClick={(e) => {
                    if (e.isTrusted) void pasteOnce()
                  }}
                >
                  {t("Coller", "Paste")}
                </button>
                <button
                  type="button"
                  aria-expanded={keyboard}
                  disabled={!active || disabled || switching}
                  onClick={(e) => {
                    if (e.isTrusted) setKeyboard(!keyboard)
                  }}
                >
                  {t("Clavier", "Keyboard")}
                </button>
              </>
            )}
            <button
              type="button"
              aria-pressed={connection ? zoom : undefined}
              onClick={() => setZoom(!zoom)}
            >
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
            <TouchKeyboard
              en={en}
              digitsFirst={connection && stage === "code"}
              press={key}
              disabled={disabled}
            />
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
          {commit}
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
  digitsFirst,
}: {
  en: boolean
  digitsFirst?: boolean
  press: (key: string) => void
  disabled: boolean
}) {
  const [caps, setCaps] = useState(false)
  const [layout, setLayout] = useState<keyof typeof layouts>(
    digitsFirst ? "numbers" : "letters",
  )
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
