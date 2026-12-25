import {
  type RefObject,
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useOverlayA11y } from "../dialog-a11y"
import { CloseIcon, LockIcon } from "../icons"
import { validText } from "./engine"
import type { Engine, KeyAction } from "./types"

const invalidLine = /[\p{Cc}\p{Cs}\u2028\u2029]/u

// A single-line input would otherwise silently join multiple lines before
// onChange. Handle the original paste/drop payload and selection together.
export function insertedDraft(input: HTMLInputElement, text: string) {
  const { value, selectionStart, selectionEnd } = input
  if (
    selectionStart === null ||
    selectionEnd === null ||
    !text ||
    text.length > 512
  )
    return null
  const next = value.slice(0, selectionStart) + text + value.slice(selectionEnd)
  if (
    invalidLine.test(next) ||
    [...next].length > 256 ||
    !validText(next.normalize("NFC"))
  )
    return null
  return { next, caret: selectionStart + text.length }
}

type KeyboardProps = {
  fr: boolean
  onInterrupted?: () => void
  input: RefObject<HTMLInputElement | null>
  engine: RefObject<Engine | null>
}

export function RemoteKeyboard({
  fr,
  input,
  engine,
  onInterrupted,
}: KeyboardProps) {
  const t = (en: string, french: string) => (fr ? french : en)
  const [masked, setMasked] = useState(false)
  const [draft, setDraft] = useState("")
  const [composing, setComposing] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [keys, setKeys] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const description = useId()
  const keyPanel = useRef<HTMLDivElement>(null)
  const close = useCallback(() => {
    setConfirm(false)
    setKeys(false)
  }, [])
  useOverlayA11y(keys, close, keyPanel, false, { backName: "screen-keys" })

  const rejected = t(
    "Use a single line of up to 256 supported characters.",
    "Utilisez une ligne de 256 caractères pris en charge au maximum.",
  )
  useLayoutEffect(() => {
    const field = input.current
    if (!field) return
    function before(event: InputEvent) {
      // Some keyboards send these without the corresponding clipboard event.
      // Only our explicit insertion handler has inspected the original data.
      if (
        /^insert(FromPaste|FromDrop|LineBreak|Paragraph)/.test(
          event.inputType,
        ) ||
        (event.data && invalidLine.test(event.data))
      ) {
        event.preventDefault()
        setError(rejected)
      }
    }
    field.addEventListener("beforeinput", before)
    return () => field.removeEventListener("beforeinput", before)
  }, [input, rejected])
  function edit(value: string) {
    setMessage("")
    if (
      value.length > 512 ||
      invalidLine.test(value) ||
      [...value].length > 256
    ) {
      setError(rejected)
      return
    }
    setDraft(value)
    setError("")
  }
  function insert(field: HTMLInputElement, transfer: DataTransfer | null) {
    const result =
      transfer &&
      !composing &&
      insertedDraft(field, transfer.getData("text/plain"))
    if (!result) {
      setError(rejected)
      return
    }
    edit(result.next)
    field.value = result.next
    field.setSelectionRange(result.caret, result.caret)
  }
  const combined = draft.normalize("NFC")
  function send() {
    if (composing || !draft || input.current?.value !== draft) return
    if (!validText(draft)) return setError(rejected)
    const outcome = engine.current?.type(draft)
    if (outcome === "invalid") return setError(rejected)
    setDraft("")
    if (outcome !== "sent") {
      onInterrupted?.()
      setError(
        t(
          "Interrupted. Check for partial text before retrying.",
          "Envoi interrompu. Vérifiez le texte avant de réessayer.",
        ),
      )
      return
    }
    setError("")
    setMessage(
      t(
        "Keys sent. Check the desktop field.",
        "Touches envoyées. Vérifiez le champ du bureau.",
      ),
    )
  }
  function key(action: KeyAction) {
    if (action === "Enter" && (draft || composing)) return
    if (!engine.current?.key(action)) {
      onInterrupted?.()
      setError(
        t(
          "Key interrupted. Check the desktop.",
          "Envoi interrompu. Vérifiez le bureau.",
        ),
      )
    }
    close()
  }
  const labels: [KeyAction, string][] = [
    ["Backspace", t("Backspace", "Retour arrière")],
    ["Tab", "Tab"],
    ["Escape", t("Escape", "Échap")],
    ["Enter", t("Enter", "Entrée")],
    ["ArrowLeft", t("Left", "Gauche")],
    ["ArrowRight", t("Right", "Droite")],
    ["ArrowUp", t("Up", "Haut")],
    ["ArrowDown", t("Down", "Bas")],
    ["Ctrl+A", "Ctrl+A"],
    ["Ctrl+C", "Ctrl+C"],
    ["Ctrl+V", "Ctrl+V"],
  ]
  const special = t("Remote keys", "Touches du bureau")
  return (
    <div className="ob-mvnc-keyboard" data-ob-ui-protected="true">
      <div className="ob-mvnc-row">
        <input
          ref={input}
          value={draft}
          aria-label={t("Text to type", "Texte à saisir")}
          aria-describedby={description}
          type={masked ? "password" : "text"}
          autoComplete="off"
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          onChange={(event) => edit(event.currentTarget.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => {
            edit(event.currentTarget.value)
            setComposing(false)
          }}
          onPaste={(event) => {
            event.preventDefault()
            insert(event.currentTarget, event.clipboardData)
          }}
          onDrop={(event) => {
            event.preventDefault()
            insert(event.currentTarget, event.dataTransfer)
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              event.preventDefault()
          }}
        />
        <button
          type="button"
          aria-label={t("Mask text", "Masquer le texte")}
          aria-pressed={masked}
          onClick={() => setMasked(!masked)}
        >
          <LockIcon width={19} />
        </button>
        <button
          type="button"
          className="ob-mvnc-primary"
          onClick={send}
          disabled={!draft || composing}
        >
          {t("Type", "Saisir")}
        </button>
        <button
          type="button"
          aria-expanded={keys}
          onClick={() => setKeys(true)}
        >
          {t("Keys", "Touches")}
        </button>
      </div>
      <small id={description} aria-live="polite">
        {message ||
          t(
            "Type into the selected desktop field",
            "Saisir dans le champ sélectionné du bureau",
          )}
      </small>
      {error && <small role="alert">{error}</small>}
      {!composing && combined !== draft && validText(combined) && (
        <button
          type="button"
          aria-label={t(
            "Use composed accents",
            "Utiliser les accents composés",
          )}
          onClick={() => edit(combined)}
        >
          {t("Use composed accents", "Utiliser les accents composés")}
          {!masked && <bdi>{combined}</bdi>}
        </button>
      )}
      {keys && <div className="ob-mvnc-shade" aria-hidden="true" />}
      {keys && (
        <div
          ref={keyPanel}
          className="ob-mvnc-sheet"
          role="dialog"
          aria-label={special}
          aria-modal="true"
        >
          <div className="ob-mvnc-row">
            <strong>{special}</strong>
            <button
              type="button"
              aria-label={t("Close", "Fermer")}
              onClick={close}
            >
              <CloseIcon />
            </button>
          </div>
          {confirm ? (
            <div className="ob-mvnc-row">
              <button type="button" onClick={() => setConfirm(false)}>
                {t("Cancel", "Annuler")}
              </button>
              <button type="button" onClick={() => key("Ctrl+Alt+Delete")}>
                {t("Send Ctrl+Alt+Delete", "Envoyer Ctrl+Alt+Suppr")}
              </button>
            </div>
          ) : (
            <>
              <div className="ob-mvnc-actions">
                {labels.map(([action, label]) => (
                  <button
                    type="button"
                    key={action}
                    disabled={action === "Enter" && !!(draft || composing)}
                    onClick={() => key(action)}
                  >
                    {label}
                  </button>
                ))}
                <button type="button" onClick={() => setConfirm(true)}>
                  {t("Ctrl+Alt+Delete", "Ctrl+Alt+Suppr")}
                </button>
              </div>
              <small>
                {t(
                  "Ctrl+V uses the desktop clipboard.",
                  "Ctrl+V utilise le presse-papiers du bureau.",
                )}
              </small>
            </>
          )}
        </div>
      )}
    </div>
  )
}
