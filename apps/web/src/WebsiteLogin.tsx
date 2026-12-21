import { useCallback, useEffect, useRef, useState } from "react"
import type { Question } from "./AgentQuestions"
import { LockIcon } from "./icons"
import "./secure-sign-in.css"

type Result = {
  state: string
  error?: string
  revision?: string
  image?: string
  saved?: boolean
  canSave?: boolean
  submitted?: boolean
  sites?: { origin: string; revision: string }[]
  sessions?: { origin: string; id: string; expires: number }[]
}
const messages: Record<string, string> = {
  forbidden: "Ouvrez le tableau de bord dans une fenêtre sécurisée.",
  interrupted:
    "Connexion interrompue. Annulez cette demande et recommencez dans le fil.",
  offline: "Réponse perdue. Vérifiez l’état avant de poursuivre.",
  otherDevice: "Continuez sur l’appareil où vous avez ouvert Chrome.",
  stale: "La demande a changé. Vérifiez son état.",
  invalid: "Vérifiez les champs et le chemin du site.",
  unknown:
    "Page indisponible ou changement de site. Actualisez pour vérifier, sans renvoyer le mot de passe.",
  refused:
    "Formulaire non reconnu. Choisissez la page de connexion sur l’image ou utilisez la prise en main manuelle.",
  blocked:
    "La page demande encore une connexion. Vérifiez le compte et le chemin.",
  busy: "Une session est déjà ouverte. Fermez-la dans les clés du coffre ou attendez son expiration.",
  limited: "Trop de tentatives. Attendez 15 minutes.",
}
async function request(
  id: string,
  body: Record<string, unknown>,
): Promise<Result> {
  if (!window.isSecureContext || window.top !== window)
    return { state: "forbidden" }
  try {
    const response = await fetch(
      id ? `/api/questions/${id}/website` : "/api/questions/websites",
      {
        method: "POST",
        credentials: "same-origin",
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
        headers: {
          "content-type": "application/json",
          "x-open-bot-sign-in": "1",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(26000),
      },
    )
    const result = await response.json()
    if (result?.state) return result
  } catch {}
  return { state: "offline" }
}

export function WebsiteLogin({
  item,
  answered,
}: {
  item: Question
  answered: (id: string, receipt?: string) => void
}) {
  const [result, setResult] = useState<Result>({ state: "loading" })
  const [busy, setBusy] = useState(false)
  const [replace, setReplace] = useState(false)
  const [save, setSave] = useState(false)
  const [now, setNow] = useState(Date.now)
  const username = useRef<HTMLInputElement>(null)
  const password = useRef<HTMLInputElement>(null)
  const code = useRef<HTMLInputElement>(null)
  const sequence = useRef(0)
  const done = useRef(answered)
  done.current = answered
  const send = useCallback(
    async (
      action: string,
      revision?: string,
      data?: Record<string, unknown>,
    ) => {
      const seq = ++sequence.current
      setBusy(true)
      const next = await request(item.id, { action, revision, ...data })
      if (seq !== sequence.current) return
      setBusy(false)
      if (["shared", "cancelled", "gone"].includes(next.state)) {
        done.current(
          item.id,
          next.state === "shared"
            ? "Session Chrome autorisée. Pour l’arrêter, ouvrez les clés du coffre."
            : "Demande terminée.",
        )
        return
      }
      setResult(next)
    },
    [item.id],
  )
  useEffect(() => {
    void send("status")
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(timer)
      sequence.current++
    }
  }, [send])
  const { state, revision, saved, submitted, image } = result
  const useSaved = saved && !replace
  const left = Math.max(0, Math.ceil((item.expiresAt - now) / 1000))
  const run = (action: string, data?: Record<string, unknown>) =>
    void send(action, revision, data)
  function login(action: string) {
    if (useSaved) return run(action, { saved: true })
    if (!username.current?.reportValidity()) return
    if (action === "username")
      return run(action, { username: username.current.value.trim() })
    if (!password.current?.reportValidity()) return
    const value = password.current.value
    password.current.value = ""
    run(action, { username: username.current.value.trim(), password: value })
  }
  return (
    <article
      className="ob-question ob-private ob-web-login"
      data-ob-ui-protected="true"
    >
      <div className="ob-private-top">
        <span>
          <LockIcon width={17} height={17} />
          Chrome privé
        </span>
        <time>
          {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
        </time>
      </div>
      <h3 dir="ltr">{item.spec.signIn?.origin}</h3>
      <div className="ob-private-scope">
        Vérifiez l’adresse avant de continuer. Cette fenêtre vous est réservée.
        Après votre accord, l’agent pourra lire et modifier le compte depuis ce
        navigateur jusqu’à expiration, pour « {item.label} ».
      </div>
      {!left ? (
        <p role="alert">Cette demande a expiré.</p>
      ) : (
        <>
          {messages[result.error ?? state] && (
            <p className="ob-private-error" role="alert">
              {messages[result.error ?? state]}
            </p>
          )}
          {busy && <output>Connexion en cours…</output>}
          <fieldset disabled={busy}>
            {state === "ready" && (
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  run("open", {
                    path: new FormData(e.currentTarget).get("path"),
                  })
                }}
              >
                <label>
                  Chemin de connexion sur le site
                  <input
                    name="path"
                    required
                    defaultValue="/"
                    placeholder="/login"
                    autoComplete="off"
                  />
                </label>
                <button type="submit">Ouvrir Chrome privé</button>
              </form>
            )}
            {image && (
              <button
                className="ob-web-image"
                type="button"
                disabled={state === "review"}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  if (e.detail)
                    run("click", {
                      x: Math.floor(
                        ((e.clientX - rect.left) * 960) / rect.width,
                      ),
                      y: Math.floor(
                        ((e.clientY - rect.top) * 720) / rect.height,
                      ),
                    })
                }}
              >
                <img
                  alt="Page du site dans Chrome privé"
                  src={`data:image/jpeg;base64,${image}`}
                />
              </button>
            )}
            {state === "private" && (
              <>
                <small>
                  Cliquez sur l’image pour naviguer. Pour une confirmation par
                  application ou courriel, approuvez puis actualisez.
                </small>
                <div>
                  <button type="button" onClick={() => run("read")}>
                    Actualiser
                  </button>
                  <button
                    type="button"
                    onClick={() => run("scroll", { dy: -480 })}
                  >
                    ↑ Haut
                  </button>
                  <button
                    type="button"
                    onClick={() => run("scroll", { dy: 480 })}
                  >
                    ↓ Bas
                  </button>
                </div>
                {!submitted ? (
                  <form
                    autoComplete="off"
                    onSubmit={(e) => {
                      e.preventDefault()
                      login("login")
                    }}
                  >
                    {useSaved ? (
                      <strong>
                        Un identifiant est enregistré pour cette adresse.
                      </strong>
                    ) : (
                      <>
                        <label>
                          Adresse courriel ou identifiant
                          <input
                            required
                            ref={username}
                            autoComplete="off"
                            maxLength={254}
                            spellCheck={false}
                          />
                        </label>
                        <label>
                          Mot de passe
                          <input
                            type="password"
                            required
                            ref={password}
                            autoComplete="off"
                            maxLength={1024}
                          />
                        </label>
                      </>
                    )}
                    <button type="submit">
                      {useSaved
                        ? "Autoriser le coffre à se connecter une fois"
                        : "Se connecter une fois"}
                    </button>
                    <button type="button" onClick={() => login("username")}>
                      Envoyer uniquement l’identifiant
                    </button>
                    {saved && (
                      <button
                        type="button"
                        onClick={() => setReplace(!replace)}
                      >
                        {replace
                          ? "Utiliser le coffre"
                          : "Utiliser d’autres identifiants"}
                      </button>
                    )}
                  </form>
                ) : (
                  <>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (code.current) {
                          run("code", { code: code.current.value.trim() })
                          code.current.value = ""
                        }
                      }}
                    >
                      <label>
                        Code de vérification, si demandé
                        <input
                          type="password"
                          ref={code}
                          autoComplete="one-time-code"
                          minLength={4}
                          maxLength={16}
                          required
                        />
                      </label>
                      <button type="submit">Vérifier le code</button>
                    </form>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault()
                        run("review", {
                          path: new FormData(e.currentTarget).get("path"),
                        })
                      }}
                    >
                      <label>
                        Page à ouvrir une fois connecté
                        <input name="path" defaultValue="/" required />
                      </label>
                      <small>
                        La vérification ferme le formulaire et ouvre cette page
                        dans un nouvel onglet privé.
                      </small>
                      <button type="submit">Vérifier le compte connecté</button>
                    </form>
                    <button
                      type="button"
                      onClick={() => {
                        setReplace(true)
                        setSave(false)
                        run("correct")
                      }}
                    >
                      Corriger les identifiants
                    </button>
                  </>
                )}
              </>
            )}
            {state === "review" && (
              <>
                <strong>
                  Vérifiez que le bon compte est connecté sur l’image avant de
                  partager.
                </strong>
                {result.canSave && (
                  <label>
                    <input
                      type="checkbox"
                      checked={save}
                      onChange={(e) => setSave(e.target.checked)}
                    />
                    {saved
                      ? "Remplacer les identifiants dans le coffre"
                      : "Enregistrer les identifiants dans le coffre"}{" "}
                    pour ce site
                  </label>
                )}
                <button type="submit" onClick={() => run("share", { save })}>
                  Confirmer le compte et autoriser l’agent
                </button>
                <button type="button" onClick={() => run("read")}>
                  Revenir à la fenêtre privée
                </button>
              </>
            )}
            {!["private", "ready", "review", "loading"].includes(state) && (
              <button type="button" onClick={() => run("status")}>
                Vérifier l’état
              </button>
            )}
          </fieldset>
        </>
      )}
      <footer>
        <button type="button" onClick={() => run("cancel")}>
          Annuler la demande
        </button>
      </footer>
    </article>
  )
}

export function WebsiteAccounts() {
  const [result, setResult] = useState<Result>()
  const load = useCallback(async (data?: Record<string, unknown>) => {
    if (data) {
      const answer = await request("", data)
      if (!["deleted", "stopped"].includes(answer.state)) {
        setResult(answer)
        return
      }
    }
    setResult(await request("", { action: "list" }))
  }, [])
  useEffect(() => {
    void load()
  }, [load])
  return (
    <section className="ob-web-accounts" data-ob-ui-protected="true">
      <strong>Comptes de sites web</strong>
      <p>
        Chaque connexion par le coffre demande votre accord. Supprimer les
        identifiants ferme aussi les sessions privées du site.
      </p>
      {result && messages[result.state] && (
        <p role="alert">{messages[result.state]}</p>
      )}
      {result?.sessions?.map((s) => (
        <div key={s.id}>
          {s.origin} · jusqu’à {new Date(s.expires).toLocaleTimeString()}{" "}
          <button
            type="button"
            onClick={() => void load({ action: "stop", id: s.id })}
          >
            Fermer la session
          </button>
        </div>
      ))}
      {result?.sites?.map((s) => (
        <div key={s.origin}>
          {s.origin}{" "}
          <button
            type="button"
            onClick={() => {
              if (window.confirm(`Supprimer les identifiants de ${s.origin} ?`))
                void load({ action: "delete", ...s })
            }}
          >
            Supprimer
          </button>
        </div>
      ))}
      <button type="button" onClick={() => void load()}>
        Actualiser
      </button>
    </section>
  )
}
