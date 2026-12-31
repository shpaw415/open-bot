import { useEffect, useRef, useState } from "react"
import type {
  Manager,
  Ticket,
} from "../../../control/src/password-manager/protocol"
import type { Text } from "./PasswordManager"
import { api, prepareLink, type Unlocked, type Entry } from "./vault"

type Props = {
  ticket: Ticket
  vault: Unlocked
  choose: (item: Entry) => void
  t: Text
}

export function LiveSource({ ticket, vault, choose, t }: Props) {
  const active = useRef<AbortController | null>(null)
  const [status, note] = useState("")
  const [pairing, show] = useState<{ code: string; manager: Manager }>()
  function cancel() {
    active.current?.abort()
    active.current = null
    show(undefined)
  }
  useEffect(
    () => () => {
      active.current?.abort()
    },
    [],
  )
  async function begin(manager: Manager) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    note("")
    try {
      const link = await prepareLink(vault, ticket, manager, location.origin)
      if (controller.signal.aborted) return
      show({ code: link.code, manager })
      const { box } = await api<{ box: string }>(
        "pair",
        link.payload,
        controller.signal,
      )
      const item = await link.open(box)
      if (!controller.signal.aborted && ticket.expiresAt > Date.now())
        choose(item)
    } catch {
      if (!controller.signal.aborted)
        note(
          t(
            "Link expired or unavailable. Check the exact website, unlock your client and start a new link.",
            "Lien expiré ou indisponible. Vérifiez le site, déverrouillez votre application et créez un autre lien.",
          ),
        )
    } finally {
      if (active.current === controller) cancel()
    }
  }
  async function download() {
    try {
      const res = await fetch("/api/passwords/helper", {
        cache: "no-store",
        mode: "same-origin",
        redirect: "error",
        headers: { "x-open-bot-passwords": "1" },
      })
      if (
        !res.ok ||
        res.headers.get("content-type") !== "application/octet-stream"
      )
        throw new Error()
      const href = URL.createObjectURL(await res.blob())
      const a = document.createElement("a")
      a.href = href
      a.download = "ob-password-source.mjs"
      a.click()
      setTimeout(() => URL.revokeObjectURL(href), 30000)
    } catch {
      note(t("Download unavailable.", "Téléchargement indisponible."))
    }
  }
  return (
    <div className="ob-pw-section">
      <strong>
        {t("Use a live password manager", "Utiliser un gestionnaire en direct")}
      </strong>
      <p>
        {t(
          "On your own device, use Node.js 22+ and unlock the official bw or op CLI. The helper reads one item for review without saving it. Never run it on the agent desktop.",
          "Sur votre appareil, utilisez Node.js 22+ et déverrouillez la CLI officielle bw ou op. L’utilitaire lit un seul compte sans le conserver. Ne l’exécutez jamais sur le bureau de l’agent.",
        )}
      </p>
      <button type="button" onClick={(e) => e.isTrusted && void download()}>
        {t("Download local helper", "Télécharger l’utilitaire local")}
      </button>
      {status && <output>{status}</output>}
      {!pairing ? (
        <div className="ob-pw-actions">
          <button
            type="button"
            onClick={(e) => e.isTrusted && void begin("bitwarden")}
          >
            Bitwarden
          </button>
          <button
            type="button"
            onClick={(e) => e.isTrusted && void begin("1password")}
          >
            1Password
          </button>
        </div>
      ) : (
        <>
          <p>
            {t(
              "Run in the download folder. Paste the private code at the prompt within 85 seconds, then enter the exact item ID. Keep the code out of chat.",
              "Exécutez cette commande dans le dossier de téléchargement. Collez le code privé à l’invite dans les 85 secondes, puis saisissez l’ID exact du compte. Gardez ce code hors de la conversation.",
            )}
          </p>
          <code>
            node ob-password-source.mjs {location.origin} {pairing.manager}
          </code>
          <label>
            {t("Private pairing code", "Code de jumelage privé")}
            <input
              readOnly
              type="password"
              autoComplete="off"
              value={pairing.code}
              onFocus={(e) => e.currentTarget.select()}
            />
          </label>
          <button
            type="button"
            onClick={async (e) => {
              if (!e.isTrusted) return
              try {
                await navigator.clipboard.writeText(pairing.code)
                note(
                  t(
                    "Copied. Clear your clipboard after use.",
                    "Copié. Effacez le presse-papiers après utilisation.",
                  ),
                )
              } catch {
                note(
                  t(
                    "Clipboard unavailable. Allow copying in your browser.",
                    "Presse-papiers indisponible. Autorisez la copie dans le navigateur.",
                  ),
                )
              }
            }}
          >
            {t("Copy private code", "Copier le code privé")}
          </button>
          <button type="button" onClick={cancel}>
            {t("Cancel link", "Annuler le lien")}
          </button>
        </>
      )}
    </div>
  )
}
