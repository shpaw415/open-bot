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
          "Use up to 32 comma-separated entries per list. Each name must start with a letter and contain only letters, digits, _ or - (64 characters max). Field paths can have up to 6 names.",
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
          "Enter a whole number from 1 to 1,000,000 or leave the limit blank.",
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
              ? "Check the requested language in Voice settings."
              : provider?.speaker
                ? "Check the voice ID and playback settings."
                : provider
                  ? "Check the key and any required account ID."
                  : gitLease
                    ? "Check the git lease duration."
                    : automation
                      ? "Check the token and automation settings."
                      : "Check the token format."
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
  return (
    <section
      aria-label="Secure request"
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
          Approved once for {card.plugin?.keySite} until{" "}
          {new Date(card.expiresAt).toLocaleTimeString()}. Cancelling the save
          cannot undo actions on the website.{" "}
          <button
            type="button"
            disabled={busy}
            onClick={() => void answer("decline")}
          >
            Cancel key save
          </button>
          {error && <div role="alert">{error}</div>}
        </div>
      ) : card.status === "pending" ? (
        <>
          <div>
            <code>
              {card.speechLanguage
                ? "Language code"
                : card.provider?.speaker
                  ? "Playback through"
                  : card.provider?.modelKind
                    ? "Service/provider/model:"
                    : card.chat
                      ? "Provider/model:"
                      : card.plugin || card.provider
                        ? "Saving into:"
                        : card.git
                          ? card.git.mode === "push"
                            ? "Git push:"
                            : "Git read:"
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
                  ·{" "}
                  {untilRevoked ||
                  (card.vault?.mode !== "store" &&
                    binding.automation?.untilRevoked)
                    ? "No scheduled expiry"
                    : `Access ends ${new Date(binding.expiresAt).toLocaleString()}`}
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
            {card.speechLanguage
              ? "This applies across your account. Your chat language, providers, models and playback voice stay the same."
              : card.chat
                ? "The selected provider may receive conversation history and charge for future turns."
                : card.provider?.speaker
                  ? "Only your voice preference changes. The provider, model and credentials stay the same."
                  : card.provider?.modelKind
                    ? card.provider.modelKind === "stt"
                      ? "Future transcriptions may send audio to this provider and incur charges."
                      : "Future playback may send text to this provider and incur charges."
                    : card.provider
                      ? card.provider.scope === "voice"
                        ? "Saved in Voice for this service only. This does not add a desktop API key."
                        : "Desktop tools, including the agent, can read this key. Services and authorized plugins that use it will receive the change."
                      : card.plugin
                        ? card.plugin.target.kind === "vault"
                          ? "Private entry keeps the key out of chat and Chrome. Desktop tools and other plugins using this account-wide vault key may access it after saving."
                          : "Private entry keeps the key out of chat and Chrome. The plugin and desktop can access the saved setting."
                        : card.git
                          ? gitLeaseEnabled
                            ? `Time-bounded lease (${leaseDurationLabel(gitLeaseDuration)}) · Revocable in Keys · Raw token stays in vault`
                            : `One-time git ${card.git.mode} · Grant expires in 5 minutes · Raw token stays in vault`
                          : card.vault
                            ? card.vault.mode === "use"
                              ? `Use ${card.vault.slot.target} once`
                              : card.vault.mode === "revoke"
                                ? "Restarting automation requires a new authorization"
                                : automatic
                                  ? "Automatic access · No per-request approval"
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
                <legend>API access</legend>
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
                  Allow automatic requests without my approval
                </label>
                {automatic && (
                  <>
                    <strong>
                      Trusted APIs only. All desktop processes can call all
                      listed endpoints with any values for the allowed
                      parameters.
                    </strong>
                    <small>
                      Enter exact names separated by commas, up to 32 per list.
                    </small>
                    <label>
                      GET query or flat POST scalar parameters (blank: none)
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
                      Scalar JSON fields to return (blank: status only)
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
                      Maximum uses{" "}
                      <input
                        name="maxUses"
                        type="number"
                        min={1}
                        max={1000000}
                        defaultValue={1}
                        placeholder="Unlimited"
                      />
                    </label>
                    <small>
                      1 = one-time. The vault deletes the token before the first
                      request, even if it fails. Leave blank for unlimited uses.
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
                      Until revoked in Keys (ignore requested expiry; use limit
                      still applies)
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
                <legend>Git access duration</legend>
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
                  Keep git {card.git.mode} access active for {card.git.repo} for
                  a limited time
                </label>
                {gitLeaseEnabled && (
                  <>
                    <strong>
                      All desktop processes can run git {card.git.mode} on{" "}
                      {card.git.repo} until expiry or revocation in Keys. The
                      raw GitHub token never leaves the vault.
                    </strong>
                    <label>
                      Lease duration{" "}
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
                aria-label="Cloudflare account ID"
                placeholder="Cloudflare account ID"
                autoComplete="off"
                required
                pattern="[a-fA-F0-9]{32}"
                maxLength={32}
                title="32 hexadecimal characters"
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
                  aria-label={customSpeaker ? "Custom voice ID" : card.label}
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
                      ? "Custom voice ID"
                      : card.provider
                        ? "API key or token"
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
                  : card.speechLanguage
                    ? "Set speech language"
                    : card.chat
                      ? card.chat.scope === "default"
                        ? "Set chat default"
                        : "Switch this chat"
                      : card.provider?.speaker
                        ? "Set playback voice"
                        : card.provider?.modelKind
                          ? "Set speech model"
                          : card.provider
                            ? card.provider.scope === "voice"
                              ? "Save voice settings"
                              : "Save to API Keys"
                            : card.plugin
                              ? "Save to plugin"
                              : card.git
                                ? card.git.mode === "push"
                                  ? gitLeaseEnabled
                                    ? "Approve git push lease"
                                    : "Approve git push once"
                                  : gitLeaseEnabled
                                    ? "Approve git read lease"
                                    : "Approve git read once"
                                : card.vault && card.vault.mode !== "use"
                                  ? {
                                      store: automatic
                                        ? "Save and allow automatic requests"
                                        : "Save securely",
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
          {secure && card.plugin?.keySite && (
            <div
              style={{ marginTop: 12, borderTop: "1px solid", paddingTop: 8 }}
            >
              <div id={warningId}>
                <strong>Hands-free setup is less secure.</strong> The agent can
                get or create one dedicated API key on{" "}
                <bdi>{card.plugin.keySite}</bdi> in your shared Chrome desktop
                and save it to{" "}
                <bdi>
                  {card.plugin.target.pluginId} / {card.plugin.target.key}
                </bdi>
                . The agent and other apps on the desktop may see or use the
                key. Anyone with it could use your account’s API access or incur
                charges.
                {card.plugin.target.kind === "vault" &&
                  " Other plugins using this vault key can access it too."}{" "}
                You still handle sign-in and verification.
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
                        "Clear the private key field before choosing hands-free setup.",
                      )
                  }}
                >
                  Let the agent get one API key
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

// Keep the private result in this tab only. A status event may arrive before
// the owner's response, so keep this component mounted across status changes.
function SpeechTestForm({ card, refresh, dismiss }: CardProps) {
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
        setMessage("Waiting for microphone permission…")
        audio = await recordSample(signal, () =>
          setMessage("Recording for 3 seconds. Speak now…"),
        )
        signal.throwIfAborted()
        if (!audio.size || audio.size > 512 * 1024) {
          setMessage("No usable recording. Check your microphone.")
          return
        }
      }
      submitted.current = true
      setMessage(mic ? "Transcribing…" : "Generating voice sample…")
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
            ? "No speech detected."
            : "Test unavailable or failed. Check Voice settings.",
        )
      } else if (mic) {
        const { text } = await response.json()
        if (!signal.aborted) setMessage(`Transcript: ${text}`)
      } else {
        const blob = await response.blob()
        signal.throwIfAborted()
        setSample(URL.createObjectURL(blob))
        setMessage("Sample ready. Press play to listen.")
      }
    } catch {
      if (!signal.aborted)
        setMessage("Test interrupted. Check your permissions and connection.")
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
        Provider and model · <code>{card.url}</code>
      </div>
      {pending && (
        <>
          <small>
            Provider charges may apply. Only the test status goes to chat.{" "}
            Expires {new Date(card.expiresAt).toLocaleTimeString()}.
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
                  {mic ? "Record and test" : "Generate sample"}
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
                    if (!res.ok) setMessage("Request no longer pending.")
                  } catch {
                    setMessage("Unable to decline. Check your connection.")
                  } finally {
                    refresh()
                  }
                }}
              >
                {busy ? "Cancel test" : "Decline"}
              </button>
            </form>
          ) : (
            <span> Open the dashboard directly over HTTPS.</span>
          )}
        </>
      )}
      <output style={{ display: "block" }}>
        {message || card.speechResult || (!pending && card.status)}
      </output>
      {sample && (
        // biome-ignore lint/a11y/useMediaCaption: the fixed phrase is shown on this card
        <audio
          aria-label="Voice sample"
          controls
          src={sample}
          style={{ maxWidth: "100%" }}
          onError={() => setMessage("The browser could not play this sample.")}
        />
      )}
      {!pending && card.status !== "running" && (
        <button type="button" onClick={dismiss}>
          Dismiss
        </button>
      )}
    </div>
  )
}
