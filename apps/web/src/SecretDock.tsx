import { useEffect, useRef, useState } from "react"
import type { useEventStream } from "./hooks"

type Card = {
  jsonBody?: string
  vault?: {
    mode: "store" | "link" | "revoke" | "use"
    slot: {
      target: string
      binding?: {
        method: string
        destination: string
        expiresAt: number
        authHeader?: string
        endpoints?: string[]
      }
    }
  }
  plugin?: {
    target: {
      pluginId: string
      pluginName: string
      kind: "vault" | "config"
      key: string
    }
  }
  id: string
  sessionId: string
  label: string
  action: string
  url: string
  method: string
  status: string
  expiresAt: number
}
const endpoint = "/api/secrets/requests"

export function SecretDock({
  sessionId,
  subscribe,
  reconnects,
}: {
  sessionId: string
  subscribe: ReturnType<typeof useEventStream>["subscribe"]
  reconnects: number
}) {
  const [card, setCard] = useState<Card>()
  const [dismissed, setDismissed] = useState("")
  const [revision, refresh] = useState(0)
  useEffect(() => {
    void reconnects
    void revision
    let seq = 0
    async function load() {
      const stamp = ++seq
      try {
        const res = await fetch(
          `${endpoint}?sessionId=${encodeURIComponent(sessionId)}`,
          { cache: "no-store", redirect: "error" },
        )
        if (!res.ok) return
        const data = (await res.json()) as { requests: Card[] }
        if (stamp === seq)
          setCard(data.requests.filter((c) => c.sessionId === sessionId).at(-1))
      } catch {
        /* reconnect or visibility change retries the read only */
      }
    }
    void load()
    const visible = () => {
      if (!document.hidden) void load()
    }
    const off = subscribe((event) => {
      if (event.type === "secret.changed") void load()
    })
    document.addEventListener("visibilitychange", visible)
    const timer = setInterval(visible, 30000)
    return () => {
      seq++
      off()
      clearInterval(timer)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [sessionId, subscribe, reconnects, revision])
  if (!card || dismissed === card.id) return null
  return (
    <SecretCard
      key={card.id}
      card={card}
      refresh={() => refresh((x) => x + 1)}
      dismiss={() => setDismissed(card.id)}
    />
  )
}

export function SecretCard({
  card,
  refresh,
  dismiss,
}: {
  card: Card
  refresh: () => void
  dismiss: () => void
}) {
  const field = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function answer(action: "submit" | "decline") {
    if (busy) return
    const token = action === "submit" ? field.current?.value : undefined
    if (field.current) field.current.value = ""
    setBusy(true)
    setError("")
    try {
      const res = await fetch(`${endpoint}/${card.id}/${action}`, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: card.sessionId, token }),
      })
      if (!res.ok)
        setError(
          res.status === 400
            ? "Check the token format."
            : "Request unavailable. Check your session and connection.",
        )
    } catch {
      setError("Result unknown. Check the operation before trying again.")
    } finally {
      setBusy(false)
      refresh()
    }
  }
  const secure = window.isSecureContext && window.top === window.self
  const binding = card.vault?.slot.binding
  return (
    <section
      aria-label="Secure request"
      style={{
        width: "min(var(--ob-chat-column,860px), 96%)",
        margin: "8px auto",
        padding: 12,
        boxSizing: "border-box",
        background: "var(--ob-message)",
        borderRadius: 14,
        overflowWrap: "anywhere",
        maxHeight: "40dvh",
        overflow: "auto",
        flexShrink: 0,
        fontSize: 14,
      }}
    >
      <strong>🔒 {card.label}</strong> · {card.action}
      {card.status === "pending" ? (
        <>
          <div>
            <code>
              {card.plugin
                ? "Saving into:"
                : card.vault && card.vault.mode !== "use"
                  ? "Destination:"
                  : card.method}{" "}
              {card.plugin
                ? `${card.plugin.target.pluginId} · ${card.plugin.target.kind === "vault" ? "vault key" : "setting"} ${card.plugin.target.key}`
                : card.url}
            </code>
            {binding && (
              <div>
                {card.vault?.mode !== "use" && (
                  <code>
                    {(
                      binding.endpoints ?? [
                        `${binding.method} ${binding.destination}`,
                      ]
                    ).map((pair) => (
                      <span key={pair} style={{ display: "block" }}>
                        {pair}
                      </span>
                    ))}
                  </code>
                )}
                <div>
                  {binding.authHeader
                    ? `Key header: ${binding.authHeader}`
                    : "Authorization: Bearer"}{" "}
                  · Access ends {new Date(binding.expiresAt).toLocaleString()}
                </div>
                {card.jsonBody && (
                  <pre
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {card.jsonBody}
                  </pre>
                )}
                Use only a token issued for this application.
              </div>
            )}
          </div>
          <small>
            {card.plugin
              ? "Persistent change · Saved into the plugin's own configuration; the agent never sees the value"
              : card.vault
                ? card.vault.mode === "use"
                  ? `Use ${card.vault.slot.target} once`
                  : "Persistent change · Each use requires approval"
                : "One use"}{" "}
            · Request expires {new Date(card.expiresAt).toLocaleTimeString()}.
            Only the result goes to chat.
          </small>
          <form
            autoComplete="off"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}
            onSubmit={(e) => {
              e.preventDefault()
              if (secure) void answer("submit")
            }}
          >
            {secure ? (
              card.vault && card.vault.mode !== "store" ? null : (
                <input
                  aria-label={card.label}
                  ref={field}
                  style={{
                    flex: "1 1 200px",
                    minWidth: 0,
                    fontSize: 16,
                    padding: 8,
                  }}
                  type="password"
                  placeholder={card.label}
                  required
                  maxLength={4096}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                  onPaste={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              )
            ) : (
              <span>Open the dashboard directly over HTTPS.</span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void answer("decline")}
            >
              Decline
            </button>
            {secure && (
              <button type="submit" disabled={busy}>
                {busy
                  ? "Sending…"
                  : card.plugin
                    ? "Save to plugin"
                    : card.vault && card.vault.mode !== "use"
                      ? {
                          store: "Save securely",
                          link: "Enable API access",
                          revoke: "Disable API access",
                        }[card.vault.mode]
                      : card.method === "POST"
                        ? binding
                          ? "Approve POST"
                          : "Approve redeploy"
                        : binding
                          ? "Approve GET"
                          : "Verify once"}
              </button>
            )}
          </form>
          {error && <div role="alert">{error}</div>}
        </>
      ) : (
        <output>
          {" "}
          · {card.status}{" "}
          {card.status !== "running" && (
            <button type="button" onClick={dismiss}>
              Dismiss
            </button>
          )}
        </output>
      )}
    </section>
  )
}
