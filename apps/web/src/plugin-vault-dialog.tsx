import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useEffect, useRef, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { type DesktopPeer, sameDocument } from "./desktop/peer"
import { overlayDepth } from "./dialog-a11y"
import type { PluginTab } from "./plugin-tabs"
import { usePluginVaultCreateSlugs } from "./plugin-ui"

const DIALOG_TTL_MS = 60_000
const RATE_WINDOW_MS = 60_000
const RATE_MAX_REQUESTS = 6
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const BINDING_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,63}$/
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/

type ParsedVaultSpec = {
  slug: string
  mode: "append-binding" | "set"
  title: string
  reason?: string
  destination: string
  permissions: string[]
  secretLabel: string
  secretField: string
  accountId?: string
  baseUrl?: string
  binding?: {
    id: string
    label?: string
    fields: Record<string, string | number | boolean>
  }
}

type PendingVaultRequest = {
  id: string
  handle?: string
  peer: Window
  origin: string
  spec: ParsedVaultSpec
  expiresAt: number
}

function cleanText(raw: unknown, maxLen: number): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > maxLen || /[\x00-\x1f\x7f]/.test(trimmed))
    return null
  return trimmed
}

function parseSpec(
  raw: unknown,
  allowedSlugs: readonly string[],
): { ok: true; spec: ParsedVaultSpec } | { ok: false; code: string; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, code: "invalid_request", message: "Expected vault request object" }
  const obj = raw as Record<string, unknown>
  const slug = cleanText(obj.slug, 64)
  if (!slug || !SLUG_RE.test(slug))
    return { ok: false, code: "invalid_request", message: "Invalid vault slug" }
  if (!allowedSlugs.includes(slug))
    return {
      ok: false,
      code: "undeclared_vault_slug",
      message: `Vault slug "${slug}" is not declared in permissions.vaultCreate`,
    }
  const mode =
    obj.mode === undefined
      ? obj.binding !== undefined
        ? "append-binding"
        : "set"
      : obj.mode
  if (mode !== "append-binding" && mode !== "set")
    return { ok: false, code: "invalid_request", message: 'mode must be "append-binding" or "set"' }
  const destination = cleanText(obj.destination, 512)
  if (!destination)
    return { ok: false, code: "invalid_request", message: "destination is required" }
  if (
    !Array.isArray(obj.permissions) ||
    obj.permissions.length === 0 ||
    obj.permissions.length > 16
  )
    return { ok: false, code: "invalid_request", message: "permissions must contain 1..16 items" }
  const permissions: string[] = []
  for (const item of obj.permissions) {
    const clean = cleanText(item, 120)
    if (!clean)
      return { ok: false, code: "invalid_request", message: "permissions items must be non-empty strings" }
    permissions.push(clean)
  }
  const title = cleanText(obj.title, 80) ?? "Save secret to plugin vault"
  const reason = obj.reason === undefined ? undefined : (cleanText(obj.reason, 240) ?? undefined)
  const secretLabel = cleanText(obj.secretLabel, 64) ?? "Secret"
  const secretField =
    obj.secretField === undefined ? "secret" : cleanText(obj.secretField, 32)
  if (!secretField || !FIELD_KEY_RE.test(secretField))
    return { ok: false, code: "invalid_request", message: "Invalid secretField" }

  if (mode === "set") {
    const accountId =
      obj.accountId === undefined || obj.accountId === ""
        ? undefined
        : cleanText(obj.accountId, 256)
    const baseUrl =
      obj.baseUrl === undefined || obj.baseUrl === ""
        ? undefined
        : cleanText(obj.baseUrl, 512)
    return {
      ok: true,
      spec: {
        slug,
        mode,
        title,
        reason,
        destination,
        permissions,
        secretLabel,
        secretField,
        accountId: accountId ?? undefined,
        baseUrl: baseUrl ?? undefined,
      },
    }
  }

  if (!obj.binding || typeof obj.binding !== "object" || Array.isArray(obj.binding))
    return { ok: false, code: "invalid_request", message: "binding object is required" }
  const b = obj.binding as Record<string, unknown>
  const id = cleanText(b.id, 64)
  if (!id || !BINDING_ID_RE.test(id))
    return { ok: false, code: "invalid_request", message: "Invalid binding.id" }
  const label =
    b.label === undefined || b.label === "" ? undefined : (cleanText(b.label, 120) ?? undefined)
  const fields: Record<string, string | number | boolean> = {}
  if (b.fields !== undefined) {
    if (!b.fields || typeof b.fields !== "object" || Array.isArray(b.fields))
      return { ok: false, code: "invalid_request", message: "binding.fields must be an object" }
    const entries = Object.entries(b.fields as Record<string, unknown>)
    if (entries.length > 24)
      return { ok: false, code: "invalid_request", message: "binding.fields supports at most 24 entries" }
    for (const [k, v] of entries) {
      if (!FIELD_KEY_RE.test(k) || k === secretField)
        return { ok: false, code: "invalid_request", message: `Invalid binding field "${k}"` }
      if (typeof v === "string") {
        if (v.length > 512)
          return { ok: false, code: "invalid_request", message: `binding.fields.${k} is too long` }
        fields[k] = v
      } else if (typeof v === "number" && Number.isFinite(v)) {
        fields[k] = v
      } else if (typeof v === "boolean") {
        fields[k] = v
      } else {
        return {
          ok: false,
          code: "invalid_request",
          message: `binding.fields.${k} must be string, number, or boolean`,
        }
      }
    }
  }
  return {
    ok: true,
    spec: {
      slug,
      mode,
      title,
      reason,
      destination,
      permissions,
      secretLabel,
      secretField,
      binding: { id, label, fields },
    },
  }
}

function expectedFrameOrigin(src: string, isolated: boolean): string {
  if (!isolated) return "null"
  try {
    return new URL(src, window.location.href).origin
  } catch {
    return "null"
  }
}

/**
 * Host-rendered write-only vault consent dialog for plugin dashboards (#376).
 * Only the signed-in dashboard owner can complete the secret; sibling bindings
 * are preserved atomically on the server and ONLY a non-secret receipt crosses
 * back over postMessage.
 */
export function usePluginVaultDialog(
  tab: PluginTab,
  identity: string,
  frameRef: RefObject<HTMLIFrameElement | null>,
  src: string,
  isolated: boolean,
  passive = false,
  desktop?: DesktopPeer,
) {
  const { tr } = useDashboardText()
  const owner = useRef(desktop)
  owner.current = desktop
  const allowedSlugs = usePluginVaultCreateSlugs(
    identity,
    tab.pluginId,
    tab.installId,
  )
  const allowedRef = useRef<readonly string[]>(allowedSlugs)
  allowedRef.current = allowedSlugs

  const [pending, setPending] = useState<PendingVaultRequest | null>(null)
  const pendingRef = useRef<PendingVaultRequest | null>(null)
  pendingRef.current = pending

  const [secretValue, setSecretValue] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const rateRef = useRef<number[]>([])

  function reply(
    peer: Window,
    targetOrigin: string,
    id: string,
    payload: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } },
  ) {
    try {
      sendToFrame(peer,
        { source: "open-bot-shell", id, ...payload },
        targetOrigin === "null" ? "*" : targetOrigin,
      )
    } catch {
      // Frame may have navigated or closed.
    }
  }

  function dismiss(code: string, message: string) {
    const active = pendingRef.current
    if (!active) return
    pendingRef.current = null
    setPending(null)
    setSecretValue("")
    setErrorText(null)
    setSubmitting(false)
    reply(active.peer, active.origin, active.id, {
      ok: false,
      error: { code, message },
    })
  }

  useEffect(() => {
    const el = frameRef.current
    if (!el || !src || passive || !identity || !tab.pluginId || !tab.installId)
      return
    const expectedOrigin = expectedFrameOrigin(src, isolated)

    function onLoad() {
      dismiss("cancelled", "Plugin frame reloaded")
    }

    function onMessage(event: MessageEvent) {
      const data = event.data
      if (
        !event.source ||
        event.source !== frameRef.current?.contentWindow ||
        data?.source !== "open-bot-frame"
      )
        return
      if (event.origin !== expectedOrigin) return
      if (data.type === "ob-ready") {
        dismiss("cancelled", "Plugin frame reset")
        return
      }
      if (data.type !== "vault-request") return
      const id = typeof data.id === "string" ? data.id : ""
      if (!id) return
      const peer = event.source as Window

      const reject = (code: string, message: string) =>
        reply(peer, expectedOrigin, id, { ok: false, error: { code, message } })

      if (!window.isSecureContext || window.top !== window.self) {
        reject("owner_only", tr("Top-level secure dashboard session required"))
        return
      }
      if (document.hidden || frameRef.current?.closest("[hidden]")) {
        reject("unavailable", tr("Plugin frame must be visible to request vault consent"))
        return
      }
      if (pendingRef.current || overlayDepth() > 0) {
        reject("busy", tr("Another dialog is already open"))
        return
      }
      const now = Date.now()
      const hits = rateRef.current.filter((t) => t > now - RATE_WINDOW_MS)
      if (hits.length >= RATE_MAX_REQUESTS) {
        reject("rate_limited", tr("Too many vault consent prompts; wait a moment"))
        return
      }
      const parsed = parseSpec(data.spec, allowedRef.current)
      if (!parsed.ok) {
        reject(parsed.code, parsed.message)
        return
      }
      rateRef.current = [...hits, now]
      setSecretValue("")
      setErrorText(null)
      setSubmitting(false)
      const handle = owner.current?.handle()
      if (owner.current && (!owner.current.active() || !handle))
        return reject("unavailable", tr("Window is no longer active"))
      const next: PendingVaultRequest = {
        id,
        handle,
        peer,
        origin: expectedOrigin,
        spec: parsed.spec,
        expiresAt: now + DIALOG_TTL_MS,
      }
      pendingRef.current = next
      setPending(next)
    }

    el.addEventListener("load", onLoad)
    const stopListening = listenFrame(frameRef, onMessage)
    return () => {
      el.removeEventListener("load", onLoad)
      stopListening()
      dismiss("cancelled", "Plugin frame closed")
    }
  }, [frameRef, src, isolated, passive, identity, tab.pluginId, tab.installId])

  useEffect(() => {
    if (!pending) return
    const ms = Math.max(0, pending.expiresAt - Date.now())
    const timer = window.setTimeout(() => {
      dismiss("expired", "Vault consent dialog expired")
    }, ms)
    return () => window.clearTimeout(timer)
  }, [pending])

  if (!pending) return null

  const { spec } = pending
  const isAppend = spec.mode === "append-binding" && spec.binding
  const fieldEntries = isAppend ? Object.entries(spec.binding!.fields) : []

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    const active = pendingRef.current
    if (!active || submitting) return
    if ((active.handle && !desktop) || (desktop &&
        (!desktop.active() || !sameDocument(desktop, active.handle) ||
          !event.nativeEvent.isTrusted || Date.now() >= active.expiresAt))) {
      dismiss("cancelled", "Cannot authorize this window")
      return
    }
    const trimmed = secretValue.trim()
    if (!trimmed) {
      setErrorText(tr("Enter a secret value before saving."))
      return
    }
    setSubmitting(true)
    setErrorText(null)
    try {
      const res = await fetch(
        `/api/plugins/installed/${encodeURIComponent(tab.pluginId)}/vault/commit`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
            ...(active.handle ? { "x-open-bot-desktop-handle": active.handle } : {}),
          },
          body: JSON.stringify({
            slug: active.spec.slug,
            mode: active.spec.mode,
            secret: trimmed,
            destination: active.spec.destination,
            permissions: active.spec.permissions,
            secretField: active.spec.secretField,
            ...(active.spec.accountId ? { accountId: active.spec.accountId } : {}),
            ...(active.spec.baseUrl ? { baseUrl: active.spec.baseUrl } : {}),
            ...(active.spec.binding ? { binding: active.spec.binding } : {}),
          }),
        },
      )
      if (pendingRef.current !== active) return
      // Immediately clear secret bytes from component memory after dispatch.
      setSecretValue("")
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (pendingRef.current !== active) return
      if (!res.ok) {
        const msg =
          typeof body.error === "string" ? body.error : tr("Save failed (HTTP {0})", res.status)
        setErrorText(msg)
        setSubmitting(false)
        return
      }
      pendingRef.current = null
      setPending(null)
      setSubmitting(false)
      setErrorText(null)
      // Return ONLY the non-secret receipt from the control plane.
      reply(active.peer, active.origin, active.id, { ok: true, value: body })
    } catch {
      if (pendingRef.current !== active) return
      setSecretValue("")
      setErrorText(tr("Network error while saving to vault."))
      setSubmitting(false)
    }
  }

  return (
    <AccessibleDialog
      open
      uiProtected
      aria-label={spec.title}
      onClose={() => dismiss("cancelled", "Owner declined vault save")}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!e.isTrusted) return
          void handleSubmit(e)
        }}
      >
        <DialogTitle>{spec.title}</DialogTitle>
        <DialogContent>
          <p style={{ marginTop: 0 }}>
            {tr("Plugin: ")}<strong><bdi>{tab.pluginName}</bdi></strong> (<code>{tab.pluginId}</code>)
          </p>
          <p>
            {tr("Vault slot: ")}<code>vault:{spec.slug}</code>
            {isAppend ? (
              <>
                {" · "}{tr("Append binding ")}<code>{spec.binding!.id}</code>
                {spec.binding!.label ? <> (<bdi>{spec.binding!.label}</bdi>)</> : null}
              </>
            ) : (
              tr(" · Save secret")
            )}
          </p>
          <p>
            Destination: <code><bdi>{spec.destination}</bdi></code>
          </p>
          <div>
            <strong>{tr("Permissions")}</strong>
            <ul style={{ margin: "4px 0 8px", paddingLeft: "1.25rem" }}>
              {spec.permissions.map((perm) => (
                <li key={perm}><bdi>{perm}</bdi></li>
              ))}
            </ul>
          </div>
          {fieldEntries.length > 0 ? (
            <div>
              <strong>{tr("Template fields (non-secret)")}</strong>
              <ul style={{ margin: "4px 0 8px", paddingLeft: "1.25rem" }}>
                {fieldEntries.map(([k, v]) => (
                  <li key={k}>
                    <code>{k}</code>: <code>{String(v)}</code>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {spec.reason ? (
            <p style={{ opacity: 0.85 }}><bdi>{spec.reason}</bdi></p>
          ) : null}
          {isAppend ? (
            <p style={{ fontSize: "0.85em", opacity: 0.8 }}>
              {tr("Existing sibling entries in ")}<code>vault:{spec.slug}</code>{tr(" are preserved untouched. The plugin receives only a non-secret receipt.")}
            </p>
          ) : (
            <p style={{ fontSize: "0.85em", opacity: 0.8 }}>
              {tr("Write-only: the plugin receives only a non-secret confirmation receipt.")}
            </p>
          )}
          <label style={{ display: "block", marginTop: "10px" }}>
            <span style={{ display: "block", marginBottom: "4px", fontWeight: 500 }}>
              {spec.secretLabel}
            </span>
            <input
              type="password"
              name="ob-vault-secret"
              autoComplete="new-password"
              spellCheck={false}
              required
              disabled={submitting}
              value={secretValue}
              onChange={(e) => setSecretValue(e.target.value)}
              style={{
                width: "100%",
                padding: "8px 10px",
                boxSizing: "border-box",
              }}
            />
          </label>
          {errorText ? (
            <p role="alert" style={{ color: "var(--ob-danger, #c62828)", marginBottom: 0 }}>
              {errorText}
            </p>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button
            type="button"
            disabled={submitting}
            onClick={() => dismiss("cancelled", "Owner declined vault save")}
          >
            {tr("Cancel")}
          </Button>
          <Button type="submit" variant="contained" disabled={submitting}>
            {submitting ? tr("Saving…") : isAppend ? tr("Append binding") : tr("Save secret")}
          </Button>
        </DialogActions>
      </form>
    </AccessibleDialog>
  )
}
