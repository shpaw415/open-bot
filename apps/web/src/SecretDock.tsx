import { useDashboardText } from "./dashboard-language"
import { useEffect, useId, useRef, useState } from "react"
import type { useEventStream } from "./hooks"
import { recordSample } from "./record-sample"

export type VaultAutomation = {
  parameters: string[]
  fields: string[]
  maxUses?: number
  untilRevoked?: boolean
}

function scopeList(raw: string, depth: number) {
  if (!raw.trim()) return []
  const names = raw.split(",").map((name) => name.trim())
  if (names.length > 32) return null
  for (const name of names) {
    const parts = name.split(".")
    if (
      parts.length > depth ||
      parts.some((part) => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(part))
    )
      return null
  }
  return names
}

function leaseDurationLabel(seconds: number) {
  if (seconds === 900) return "15 minutes"
  if (seconds === 3600) return "1 hour"
  if (seconds === 14400) return "4 hours"
  return `${Math.round(seconds / 60)} minutes`
}

type Card = {
  speechLanguage?: string
  speechTest?: "stt" | "tts"
  speechResult?: string
  chat?: {
    scope: "thread" | "default"
    providerID: string
    modelID: string
  }
  provider?: {
    target: string
    scope: "voice" | "keys"
    account: boolean
    configured: boolean
    modelKind?: "stt" | "tts"
    speaker?: string
  }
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
        automation?: VaultAutomation
      }
    }
  }
  plugin?: {
    keySite?: string
    target: {
      pluginId: string
      pluginName: string
      kind: "vault" | "config"
      key: string
    }
  }
  git?: {
    repo: string
    mode: "read" | "push"
    leaseDurations: number[]
  }
  gitGrant?: {
    id: string
    kind: "oneshot" | "lease"
    expiresAt: number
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
  if (!card || card.sessionId !== sessionId || dismissed === card.id)
    return null
  return (
    <SecretCard
      card={card}
      refresh={() => refresh((x) => x + 1)}
      dismiss={() => setDismissed(card.id)}
    />
  )
}

type CardProps = {
  card: Card
  refresh: () => void
  dismiss: () => void
}

export function SecretCard(props: CardProps) {
  return <RequestForm key={props.card.id} {...props} />
}

function RequestForm({ card, refresh, dismiss }: CardProps) {
  const { tr } = useDashboardText()
  const warningId = useId()
  const field = useRef<HTMLInputElement>(null)
  const account = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [automatic, setAutomatic] = useState(false)
  const [untilRevoked, setUntilRevoked] = useState(false)
  const [gitLeaseEnabled, setGitLeaseEnabled] = useState(false)
  const [gitLeaseDuration, setGitLeaseDuration] = useState(() =>
    card.git?.leaseDurations.includes(3600)
      ? 3600
      : (card.git?.leaseDurations[0] ?? 900),
  )
  const binding = card.vault?.slot.binding
  const canAutomate = !!binding && card.vault?.mode === "store" && !card.plugin
  const customSpeaker = card.provider?.speaker === "--custom"
  async function answer(
    action: "submit" | "decline" | "browser",
    form?: HTMLFormElement,
  ) {
    if (busy) return
    let automation: VaultAutomation | undefined
    if (action === "submit" && canAutomate && automatic && form) {
      const data = new FormData(form)
      const parameters = scopeList(String(data.get("parameters")), 1)
      const fields = scopeList(String(data.get("fields")), 6)
      if (!parameters || !fields) {
        setError(
          tr("Use up to 32 comma-separated entries per list. Each name must start with a letter and contain only letters, digits, _ or - (64 characters max). Field paths can have up to 6 names."),
        )
        return
      }
      const limit = String(data.get("maxUses"))
      const maxUses = Number(limit)
      if (
        limit &&
        (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000000)
      ) {
        setError(
          tr("Enter a whole number from 1 to 1,000,000 or leave the limit blank."),
        )
        return
      }
      automation = {
        parameters,
        fields,
        ...(limit && { maxUses }),
        ...(untilRevoked && { untilRevoked }),
      }
    }
    const gitLease =
      action === "submit" && card.git && gitLeaseEnabled
        ? { durationSeconds: gitLeaseDuration }
        : undefined
    const entered = action === "submit" ? field.current?.value : undefined
    const provider = action === "submit" ? card.provider : undefined
    const chat = action === "submit" ? card.chat : undefined
    const accountId = provider?.account
      ? account.current?.value.trim()
      : undefined
    if (field.current) field.current.value = ""
    if (account.current) account.current.value = ""
    setBusy(true)
    setError("")
    try {
      const res = await fetch(`${endpoint}/${card.id}/${action}`, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: card.sessionId,
          origin: action === "browser" ? card.plugin?.keySite : undefined,
          token: customSpeaker ? undefined : entered,
          customVoice: customSpeaker ? entered?.trim() : undefined,
          speechLanguage: action === "submit" ? card.speechLanguage : undefined,
          speaker: provider?.speaker,
          providerTarget: chat ? card.url : provider?.target,
          chatScope: chat?.scope,
          modelKind: provider?.modelKind,
          accountId,
          automation,
          ...(gitLease ? { gitLease } : {}),
        }),
      })
      if (!res.ok)
        setError(
          res.status === 400
            ? card.speechLanguage
              ? tr("Check the requested language in Voice settings.")
              : provider?.speaker
                ? tr("Check the voice ID and playback settings.")
                : provider
                  ? tr("Check the key and any required account ID.")
                  : gitLease
                    ? tr("Check the git lease duration.")
                    : automation
                      ? tr("Check the token and automation settings.")
                      : tr("Check the token format.")
            : tr("Request unavailable. Check your session and connection."),
        )
    } catch {
      setError(tr("Result unknown. Check the operation before trying again."))
    } finally {
      setBusy(false)
      refresh()
    }
  }
  const secure = window.isSecureContext && window.top === window.self
  return (
    <section
      aria-label={tr("Secure request")}
      data-ob-ui-protected="true"
      data-ob-secret="true"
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
      {card.speechTest ? (
        <SpeechTestForm card={card} refresh={refresh} dismiss={dismiss} />
      ) : card.status === "browser-approved" ? (
        <div>
          {tr("Approved once for ")}{card.plugin?.keySite}{tr(" until")}{" "}
          {new Date(card.expiresAt).toLocaleTimeString(tr.locale)}{tr(". Cancelling the save cannot undo actions on the website.")}{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => void answer("decline")}
          >
            {tr("Cancel key save")}
          </button>
          <div>{tr("If the site asks you to sign in again, cancel the key save and ask for a new private entry card. Never send a password in chat.")}</div>
          {error && <div role="alert">{error}</div>}
        </div>
      ) : card.status === "pending" ? (
        <>
          <div>
            <code>
              {card.speechLanguage
                ? tr("Language code")
                : card.provider?.speaker
                  ? tr("Playback through")
                  : card.provider?.modelKind
                    ? tr("Service/provider/model:")
                    : card.chat
                      ? tr("Provider/model:")
                      : card.plugin || card.provider
                        ? tr("Saving into:")
                        : card.git
                          ? card.git.mode === "push"
                            ? tr("Git push:")
                            : tr("Git read:")
                          : card.vault && card.vault.mode !== "use"
                            ? "Destination:"
                            : card.method}{" "}
              {card.plugin
                ? `${card.plugin.target.pluginId} · ${card.plugin.target.kind === "vault" ? tr("vault key") : "setting"} ${card.plugin.target.key}`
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
                    ? tr("Key header: {0}", binding.authHeader)
                    : tr("Authorization: Bearer")}{" "}
                  ·{" "}
                  {untilRevoked ||
                  (card.vault?.mode !== "store" &&
                    binding.automation?.untilRevoked)
                    ? tr("No scheduled expiry")
                    : tr("Access ends {0}", new Date(binding.expiresAt).toLocaleString(tr.locale))}
                </div>
                {card.jsonBody && (
                  <pre
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {card.jsonBody}
                  </pre>
                )}
                {tr("Use only a token issued for this application.")}
              </div>
            )}
          </div>
          <small>
            {card.speechLanguage
              ? tr("This applies across your account. Your chat language, providers, models and playback voice stay the same.")
              : card.chat
                ? tr("The selected provider may receive conversation history and charge for future turns.")
                : card.provider?.speaker
                  ? tr("Only your voice preference changes. The provider, model and credentials stay the same.")
                  : card.provider?.modelKind
                    ? card.provider.modelKind === "stt"
                      ? tr("Future transcriptions may send audio to this provider and incur charges.")
                      : tr("Future playback may send text to this provider and incur charges.")
                    : card.provider
                      ? card.provider.scope === "voice"
                        ? tr("Saved in Voice for this service only. This does not add a desktop API key.")
                        : tr("Desktop tools, including the agent, can read this key. Services and authorized plugins that use it will receive the change.")
                      : card.plugin
                        ? card.plugin.target.kind === "vault"
                          ? tr("Private entry keeps the key out of chat and Chrome. Desktop tools and other plugins using this account-wide vault key may access it after saving.")
                          : tr("Private entry keeps the key out of chat and Chrome. The plugin and desktop can access the saved setting.")
                        : card.git
                          ? gitLeaseEnabled
                            ? tr("Time-bounded lease ({0}) · Revocable in Keys · Raw token stays in vault", leaseDurationLabel(gitLeaseDuration))
                            : tr("One-time git {0} · Grant expires in 5 minutes · Raw token stays in vault", card.git.mode)
                          : card.vault
                            ? card.vault.mode === "use"
                              ? tr("Use {0} once", card.vault.slot.target)
                              : card.vault.mode === "revoke"
                                ? tr("Restarting automation requires a new authorization")
                                : automatic
                                  ? tr("Automatic access · No per-request approval")
                                  : tr("Persistent change · Each use requires approval")
                            : tr("One use")}{" "}
            {tr("· Request expires ")}{new Date(card.expiresAt).toLocaleTimeString(tr.locale)}{tr(". Only the result goes to chat.")}
          </small>
          <form
            autoComplete="off"
            style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}
            onSubmit={(e) => {
              e.preventDefault()
              if (!e.isTrusted) return
              if (secure) void answer("submit", e.currentTarget)
            }}
          >
            {secure && canAutomate && (
              <fieldset
                disabled={busy}
                style={{
                  flexBasis: "100%",
                  minWidth: 0,
                  display: "grid",
                  gap: 8,
                  borderRadius: 8,
                }}
              >
                <legend>{tr("API access")}</legend>
                <label>
                  <input
                    type="checkbox"
                    name="automatic"
                    checked={automatic}
                    onChange={(e) => {
                      setAutomatic(e.currentTarget.checked)
                      setUntilRevoked(false)
                      setError("")
                    }}
                  />{" "}
                  {tr("Allow automatic requests without my approval")}
                </label>
                {automatic && (
                  <>
                    <strong>
                      {tr("Trusted APIs only. All desktop processes can call all listed endpoints with any values for the allowed parameters.")}
                    </strong>
                    <small>
                      {tr("Enter exact names separated by commas, up to 32 per list.")}
                    </small>
                    <label>
                      {tr("GET query or flat POST scalar parameters (blank: none)")}
                      <input
                        name="parameters"
                        autoComplete="off"
                        placeholder="city, units"
                        spellCheck={false}
                        style={{
                          display: "block",
                          width: "100%",
                          boxSizing: "border-box",
                        }}
                      />
                    </label>
                    <label>
                      {tr("Scalar JSON fields to return (blank: status only)")}
                      <input
                        name="fields"
                        autoComplete="off"
                        placeholder="current.temp_c"
                        spellCheck={false}
                        style={{
                          display: "block",
                          width: "100%",
                          boxSizing: "border-box",
                        }}
                      />
                    </label>
                    <label>
                      {tr("Maximum uses")}{" "}
                      <input
                        name="maxUses"
                        type="number"
                        min={1}
                        max={1000000}
                        defaultValue={1}
                        placeholder={tr("Unlimited")}
                      />
                    </label>
                    <small>
                      {tr("1 = one-time. The vault deletes the token before the first request, even if it fails. Leave blank for unlimited uses.")}
                    </small>
                    <label>
                      <input
                        type="checkbox"
                        name="untilRevoked"
                        checked={untilRevoked}
                        onChange={(e) =>
                          setUntilRevoked(e.currentTarget.checked)
                        }
                      />{" "}
                      {tr("Until revoked in Keys (ignore requested expiry; use limit still applies)")}
                    </label>
                  </>
                )}
              </fieldset>
            )}
            {secure && card.git && (
              <fieldset
                disabled={busy}
                style={{
                  flexBasis: "100%",
                  minWidth: 0,
                  display: "grid",
                  gap: 8,
                  borderRadius: 8,
                }}
              >
                <legend>{tr("Git access duration")}</legend>
                <label>
                  <input
                    type="checkbox"
                    name="gitLease"
                    checked={gitLeaseEnabled}
                    onChange={(e) => {
                      setGitLeaseEnabled(e.currentTarget.checked)
                      setError("")
                    }}
                  />{" "}
                  {tr("Keep git ")}{card.git.mode}{tr(" access active for ")}{card.git.repo}{tr(" for a limited time")}
                </label>
                {gitLeaseEnabled && (
                  <>
                    <strong>
                      {tr("All desktop processes can run git ")}{card.git.mode}{tr(" on")}{" "}
                      {card.git.repo}{tr(" until expiry or revocation in Keys. The raw GitHub token never leaves the vault.")}
                    </strong>
                    <label>
                      {tr("Lease duration")}{" "}
                      <select
                        name="gitLeaseDuration"
                        value={gitLeaseDuration}
                        onChange={(e) =>
                          setGitLeaseDuration(Number(e.currentTarget.value))
                        }
                      >
                        {card.git.leaseDurations.map((sec) => (
                          <option key={sec} value={sec}>
                            {leaseDurationLabel(sec)}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
              </fieldset>
            )}
            {secure && card.provider?.account && (
              <input
                ref={account}
                aria-label={tr("Cloudflare account ID")}
                placeholder={tr("Cloudflare account ID")}
                autoComplete="off"
                required
                pattern="[a-fA-F0-9]{32}"
                maxLength={32}
                title={tr("32 hexadecimal characters")}
                spellCheck={false}
                disabled={busy}
                style={{
                  flex: "1 1 200px",
                  minWidth: 0,
                  fontSize: 16,
                  padding: 8,
                }}
                onPaste={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              />
            )}
            {secure ? (
              card.chat ||
              card.speechLanguage ||
              (card.provider?.speaker && !customSpeaker) ||
              (card.provider?.modelKind && card.provider.configured) ||
              (card.vault && card.vault.mode !== "store") ? null : (
                <input
                  aria-label={customSpeaker ? tr("Custom voice ID") : card.label}
                  ref={field}
                  style={{
                    flex: "1 1 200px",
                    minWidth: 0,
                    fontSize: 16,
                    padding: 8,
                  }}
                  type="password"
                  autoComplete="new-password"
                  placeholder={
                    customSpeaker
                      ? tr("Custom voice ID")
                      : card.provider
                        ? tr("API key or token")
                        : card.label
                  }
                  required
                  minLength={
                    !customSpeaker && card.provider?.scope === "voice"
                      ? 20
                      : undefined
                  }
                  maxLength={customSpeaker ? 256 : 4096}
                  pattern={customSpeaker ? "[a-zA-Z0-9_.\\-]+" : undefined}
                  spellCheck={false}
                  disabled={busy}
                  onPaste={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                />
              )
            ) : (
              <span>{tr("Open the dashboard directly over HTTPS.")}</span>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() => void answer("decline")}
            >
              {tr("Decline")}
            </button>
            {secure && (
              <button type="submit" disabled={busy}>
                {busy
                  ? tr("Sending…")
                  : card.speechLanguage
                    ? tr("Set speech language")
                    : card.chat
                      ? card.chat.scope === "default"
                        ? tr("Set chat default")
                        : tr("Switch this chat")
                      : card.provider?.speaker
                        ? tr("Set playback voice")
                        : card.provider?.modelKind
                          ? tr("Set speech model")
                          : card.provider
                            ? card.provider.scope === "voice"
                              ? tr("Save voice settings")
                              : tr("Save to API Keys")
                            : card.plugin
                              ? tr("Save to plugin")
                              : card.git
                                ? card.git.mode === "push"
                                  ? gitLeaseEnabled
                                    ? tr("Approve git push lease")
                                    : tr("Approve git push once")
                                  : gitLeaseEnabled
                                    ? tr("Approve git read lease")
                                    : tr("Approve git read once")
                                : card.vault && card.vault.mode !== "use"
                                  ? {
                                      store: automatic
                                        ? tr("Save and allow automatic requests")
                                        : tr("Save securely"),
                                      link: tr("Enable API access"),
                                      revoke: tr("Disable API access"),
                                    }[card.vault.mode]
                                  : card.method === "POST"
                                    ? binding
                                      ? tr("Approve POST")
                                      : tr("Approve redeploy")
                                    : binding
                                      ? tr("Approve GET")
                                      : tr("Verify once")}
              </button>
            )}
          </form>
          {secure && card.plugin?.keySite && (
            <div
              style={{ marginTop: 12, borderTop: "1px solid", paddingTop: 8 }}
            >
              <div id={warningId}>
                <strong>{tr("Hands-free setup is less secure.")}</strong>{tr(" The agent can get or create one dedicated API key on")}{" "}
                <bdi>{card.plugin.keySite}</bdi>{tr(" in your shared Chrome desktop and save it to")}{" "}
                <bdi>
                  {card.plugin.target.pluginId} / {card.plugin.target.key}
                </bdi>
                {tr(". The agent and other apps on the desktop may see or use the key. Anyone with it could use your account’s API access or incur charges.")}
                {card.plugin.target.kind === "vault" &&
                  tr(" Other plugins using this vault key can access it too.")}{" "}
                {tr("Only choose this if you are already signed in. A new verification step stops hands-free setup.")}
              </div>
              <div style={{ marginTop: 8 }}>
                <button
                  aria-describedby={warningId}
                  type="button"
                  disabled={busy}
                  onClick={(event) => {
                    if (event.isTrusted && !field.current?.value)
                      void answer("browser")
                    else if (event.isTrusted)
                      setError(
                        tr("Clear the private key field before choosing hands-free setup."),
                      )
                  }}
                >
                  {tr("Let the agent get one API key")}
                </button>
              </div>
            </div>
          )}
          {error && <div role="alert">{error}</div>}
        </>
      ) : (
        <output>
          {" "}
          · {card.status}{" "}
          {card.plugin?.keySite && ["cancelled", "declined", "expired"].includes(card.status) && (
            <span>{tr("This request has ended. Check the site for any key already issued. To continue, ask for a new private entry card.")} </span>
          )}
          {card.status !== "running" && (
            <button type="button" onClick={dismiss}>
              {tr("Dismiss")}
            </button>
          )}
        </output>
      )}
    </section>
  )
}

// Keep the private result in this tab only. A status event may arrive before
// the owner's response, so keep this component mounted across status changes.
function SpeechTestForm({ card, refresh, dismiss }: CardProps) {
  const { tr } = useDashboardText()
  const current = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [sample, setSample] = useState("")
  const secure = window.isSecureContext && window.top === window.self
  const submitted = useRef(false)
  const mic = card.speechTest === "stt"
  const pending = card.status === "pending"
  useEffect(() => () => current.current?.abort(), [])
  useEffect(
    () => () => {
      if (sample) URL.revokeObjectURL(sample)
    },
    [sample],
  )
  useEffect(() => {
    function stopRecording() {
      if (!submitted.current && current.current) {
        current.current.abort()
        setMessage("")
      }
    }
    if (!pending) {
      stopRecording()
      return
    }
    const timer = setTimeout(
      stopRecording,
      Math.max(0, card.expiresAt - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [pending, card.expiresAt])

  async function test() {
    if (current.current || !pending || !secure || Date.now() >= card.expiresAt)
      return
    const controller = new AbortController()
    const { signal } = controller
    current.current = controller
    submitted.current = false
    setBusy(true)
    try {
      let audio: Blob | undefined
      if (mic) {
        setMessage(tr("Waiting for microphone permission…"))
        audio = await recordSample(signal, () =>
          setMessage(tr("Recording for 3 seconds. Speak now…")),
        )
        signal.throwIfAborted()
        if (!audio.size || audio.size > 512 * 1024) {
          setMessage(tr("No usable recording. Check your microphone."))
          return
        }
      }
      submitted.current = true
      setMessage(mic ? tr("Transcribing…") : tr("Generating voice sample…"))
      const response = await fetch(`${endpoint}/${card.id}/test`, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal,
        headers: {
          "X-Open-Bot-Session": card.sessionId,
          "X-Open-Bot-Speech-Test": card.speechTest!,
          ...(audio && { "Content-Type": audio.type || "audio/webm" }),
        },
        body: audio,
      })
      if (!response.ok) {
        setMessage(
          response.status === 422
            ? tr("No speech detected.")
            : tr("Test unavailable or failed. Check Voice settings."),
        )
      } else if (mic) {
        const { text } = await response.json()
        if (!signal.aborted) setMessage(tr("Transcript: {0}", text))
      } else {
        const blob = await response.blob()
        signal.throwIfAborted()
        setSample(URL.createObjectURL(blob))
        setMessage(tr("Sample ready. Press play to listen."))
      }
    } catch {
      if (!signal.aborted)
        setMessage(tr("Test interrupted. Check your permissions and connection."))
    } finally {
      if (current.current === controller) {
        current.current = null
        setBusy(false)
        refresh()
      }
    }
  }

  return (
    <div>
      <div>
        {tr("Provider and model · ")}<code>{card.url}</code>
      </div>
      {pending && (
        <>
          <small>
            {tr("Provider charges may apply. Only the test status goes to chat.")}{" "}
            {tr("Expires ")}{new Date(card.expiresAt).toLocaleTimeString(tr.locale)}.
          </small>
          {secure ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (e.isTrusted) void test()
              }}
            >
              {!busy && (
                <button type="submit">
                  {mic ? tr("Record and test") : tr("Generate sample")}
                </button>
              )}
              <button
                type="button"
                onClick={async (e) => {
                  if (!e.isTrusted) return
                  current.current?.abort()
                  setMessage("")
                  try {
                    const res = await fetch(`${endpoint}/${card.id}/decline`, {
                      method: "POST",
                      redirect: "error",
                      cache: "no-store",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ sessionId: card.sessionId }),
                    })
                    if (!res.ok) setMessage(tr("Request no longer pending."))
                  } catch {
                    setMessage(tr("Unable to decline. Check your connection."))
                  } finally {
                    refresh()
                  }
                }}
              >
                {busy ? tr("Cancel test") : tr("Decline")}
              </button>
            </form>
          ) : (
            <span>{tr(" Open the dashboard directly over HTTPS.")}</span>
          )}
        </>
      )}
      <output style={{ display: "block" }}>
        {message || card.speechResult || (!pending && card.status)}
      </output>
      {sample && (
        // biome-ignore lint/a11y/useMediaCaption: the fixed phrase is shown on this card
        <audio
          aria-label={tr("Voice sample")}
          controls
          src={sample}
          style={{ maxWidth: "100%" }}
          onError={() => setMessage(tr("The browser could not play this sample."))}
        />
      )}
      {!pending && card.status !== "running" && (
        <button type="button" onClick={dismiss}>
          {tr("Dismiss")}
        </button>
      )}
    </div>
  )
}
