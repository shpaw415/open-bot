import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import type { InstalledEvidence, Receiver } from "../../../packages/plugin-kit/src/creator-capabilities"
import {
  collectPayloadFilepaths,
  descriptorMatchesFilter,
  formatSpecSummary,
  type IntentDescriptor,
  type IntentFormat,
  type IntentFormatSpec,
  type IntentKind,
  type NegotiatedCandidate,
  type ValidatedIntentRequest,
  intentReturnsPayload,
  isIntentKind,
  type NormalizedIntentSpec,
  negotiateIntentCandidate,
  payloadMatchesFormatSpec,
  snapshotIntentJson,
  validateIntentHandlerSpec,
  validateIntentListFilter,
  validateIntentPayload,
  validateIntentReceipt,
  validateIntentRequest,
} from "../../../packages/plugin-kit/src/intents"
import { FILE_NOT_FOUND_MESSAGE } from "../../../packages/plugin-kit/src/manifest"
import AccessibleDialog, { DialogActions, DialogContent, DialogTitle } from "./AccessibleDialog"
import { listenFrame, sendToFrame } from "./desktop/frame-transport"
import { type DesktopPeer, soleReview } from "./desktop/peer"
import { overlayDepth } from "./dialog-a11y"
import { verifyFilepathRefs } from "./plugin-apps"
import type { PluginTab } from "./plugin-tabs"

type ReviewOption = {
  key: string
  label: string
  description?: string
  format: IntentFormat | null
  returnsLabel?: string
  json: string
  approve: () => void
}

type Review = {
  intent: IntentKind
  from: string
  returning: boolean
  options: ReviewOption[]
  cancel: () => void
}

type Registration = { id: string; spec: NormalizedIntentSpec }

type Frame = {
  account: string
  pluginId: string
  installId: string
  frameRevision?: string
  tabId: string
  app: string
  title: string
  label: string
  desktop: boolean
  active: () => boolean
  handlers: Map<IntentKind, Registration>
  live: () => boolean
  post: (message: Record<string, unknown>) => void
  review: (review: Review | null) => void
}

type MatchedCandidate = NegotiatedCandidate & {
  receiver: Frame
  registration: Registration
  json: string
}

type Exchange = {
  requester: Frame
  intent: IntentKind
  signal: AbortSignal
  candidates: Frame[]
  receiver?: Frame
  token?: string
  allowedReturns: IntentFormatSpec[]
  finish: (code?: string, json?: string, message?: string) => void
}

const frames = new Set<Frame>()
// Local, read-only projection for the host. Never expose peer labels,
// callbacks, arbitrary descriptions or pending exchanges to a draft.
let registryRevision = 0
const observers = new Set<() => void>()
function registrationsChanged() {
  registryRevision++
  for (const notify of observers) notify()
}
function observeRegistrations(notify: () => void) {
  observers.add(notify)
  return () => {
    observers.delete(notify)
  }
}
export function useInstalledReceivers(
  account: string,
  installed: InstalledEvidence | null,
  desktop: boolean,
) {
  useSyncExternalStore(
    observeRegistrations,
    () => registryRevision,
    () => 0,
  )
  const receivers: Receiver[] = []
  if (!installed?.enabled || !installed.frame) return receivers
  for (const frame of frames) {
    if (
      frame.account !== account ||
      frame.desktop !== desktop ||
      frame.pluginId !== installed.plugin ||
      frame.installId !== installed.install ||
      frame.frameRevision !== installed.frame ||
      !frame.live()
    )
      continue
    for (const [intent, { spec }] of frame.handlers)
      receivers.push({ intent, accepts: spec.accepts, produces: spec.produces })
  }
  return receivers
}

// One consent flow per account, including the wait for the handler.
const pending = new Map<string, Exchange>()

function cancelFor(frame: Frame, intent?: IntentKind) {
  const call = pending.get(frame.account)
  if (!call || (intent && call.intent !== intent)) return
  if (!intent && call.requester === frame) call.finish("apps_cancelled")
  else if (call.receiver ? call.receiver === frame : call.candidates.includes(frame))
    call.finish("apps_cancelled")
}

function listIntentsFor(requester: Frame, id: string, rawFilter: unknown) {
  const refuse = (code: string, message = code) =>
    requester.post({ id, ok: false, error: { code, message } })
  if (!requester.active()) return refuse("apps_unavailable")
  const parsed = validateIntentListFilter(rawFilter)
  if (!parsed.ok) return refuse(parsed.code, parsed.message)
  const filter = parsed.value
  const items: IntentDescriptor[] = []
  for (const frame of frames) {
    if (frame === requester || frame.account !== requester.account || frame.desktop !== requester.desktop || !frame.live()) continue
    for (const [intent, { spec }] of frame.handlers) {
      const desc: IntentDescriptor = {
        intent,
        app: frame.app,
        pluginId: frame.pluginId,
        tabId: frame.tabId,
        title: frame.title,
        ...(spec.description ? { description: spec.description } : {}),
        accepts: spec.accepts.map((s) =>
          s.mimeTypes ? { format: s.format, mimeTypes: [...s.mimeTypes] } : { format: s.format },
        ),
        produces: spec.produces.map((s) =>
          s.mimeTypes ? { format: s.format, mimeTypes: [...s.mimeTypes] } : { format: s.format },
        ),
      }
      if (descriptorMatchesFilter(desc, filter)) items.push(desc)
    }
  }
  items.sort((a, b) => a.intent.localeCompare(b.intent) || a.app.localeCompare(b.app))
  requester.post({ id, ok: true, value: items })
}

function matchCandidates(
  requester: Frame,
  req: ValidatedIntentRequest,
): { allForIntent: Frame[]; matched: MatchedCandidate[] } {
  const allForIntent = [...frames].filter(
    (frame) =>
      frame !== requester &&
      frame.account === requester.account &&
      frame.desktop === requester.desktop &&
      frame.live() &&
      frame.handlers.has(req.intent) &&
      (!req.target || frame.app === req.target),
  )
  const matched: MatchedCandidate[] = []
  for (const receiver of allForIntent) {
    const registration = receiver.handlers.get(req.intent)
    if (!registration) continue
    const negotiated = negotiateIntentCandidate(registration.spec, req)
    if (!negotiated) continue
    const json = snapshotIntentJson(negotiated.input)
    if (json === null) continue
    matched.push({ receiver, registration, ...negotiated, json })
  }
  return { allForIntent, matched }
}

function unsupportedFormatMessage(intent: IntentKind, peers: Frame[]): string {
  const parts: string[] = []
  for (const peer of peers) {
    const spec = peer.handlers.get(intent)?.spec
    if (!spec) continue
    const summary =
      intent === "data.pick"
        ? `produces: ${formatSpecSummary(spec.produces)}`
        : spec.produces.length > 0
          ? `accepts: ${formatSpecSummary(spec.accepts)}; produces: ${formatSpecSummary(spec.produces)}`
          : `accepts: ${formatSpecSummary(spec.accepts)}`
    parts.push(`${peer.app} (${summary})`)
  }
  return parts.length
    ? `No live handler for "${intent}" matches the offered/return formats. Available: ${parts.join(" | ")}`
    : `No live handler for "${intent}" matches the offered/return formats`
}

function collectMatchedFilepaths(matched: readonly MatchedCandidate[]): { refs: string[]; invalid: boolean } {
  const seen = new Set<string>()
  const refs: string[] = []
  for (const item of matched) {
    if (!("format" in item.input)) continue
    const found = collectPayloadFilepaths(item.input)
    if (found.invalid) return { refs: [], invalid: true }
    for (const ref of found.refs) {
      if (!seen.has(ref)) {
        seen.add(ref)
        refs.push(ref)
      }
    }
  }
  return { refs, invalid: false }
}

function request(requester: Frame, id: string, data: Record<string, unknown>) {
  const { account } = requester
  const refuse = (code: string, message = code) =>
    requester.post({ id, ok: false, error: { code, message } })
  if (pending.has(account)) return refuse("apps_busy")
  if (!requester.active()) return refuse("apps_unavailable")

  if ("input" in data || "intent" in data) return refuse("apps_invalid")
  const parsed = validateIntentRequest(data.request)
  if (!parsed.ok) return refuse(parsed.code, parsed.message)
  const { intent } = parsed.value
  const { allForIntent, matched } = matchCandidates(requester, parsed.value)
  if (!allForIntent.length) return refuse("apps_unavailable")
  if (!matched.length) {
    return refuse("apps_unsupported_format", unsupportedFormatMessage(intent, allForIntent))
  }

  const fileRefs = collectMatchedFilepaths(matched)
  if (fileRefs.invalid) return refuse("file_not_found", FILE_NOT_FOUND_MESSAGE)

  const expires = Date.now() + 60_000
  const verifyAbort = new AbortController()
  const call: Exchange = {
    requester,
    intent,
    signal: verifyAbort.signal,
    candidates: matched.map((m) => m.receiver),
    allowedReturns: [],
    finish(code, result, message) {
      if (pending.get(account) !== call) return
      pending.delete(account)
      verifyAbort.abort()
      clearTimeout(timer)
      requester.review(null)
      if (code || result === undefined) {
        return refuse(code ?? "apps_cancelled", message ?? code ?? "apps_cancelled")
      }
      if (Date.now() >= expires) return refuse("apps_timeout")
      if (!requester.active() || !call.receiver?.live()) return refuse("apps_cancelled")
      requester.post({ id, ok: true, value: JSON.parse(result) })
    },
  }
  const timer = setTimeout(() => call.finish("apps_timeout"), 60_000)
  pending.set(account, call)

  // Snapshot the negotiation once. Never add a newly matched payload after
  // checking a different set of paths. Re-registration invalidates the call.
  const openConsent = () => {
    if (requester.desktop && overlayDepth()) return call.finish("apps_busy")
    requester.review({
      intent,
      from: requester.label,
      returning: false,
      cancel: () => call.finish("apps_cancelled"),
      options: matched.map((entry, idx) => ({
        key: `${entry.receiver.app}:${idx}`,
        label: entry.receiver.label,
        description: entry.registration.spec.description,
        format: entry.format,
        returnsLabel: entry.returns.length ? formatSpecSummary(entry.returns) : undefined,
        json: entry.json,
        approve() {
          if (pending.get(account) !== call || call.receiver) return
          if (Date.now() >= expires) return call.finish("apps_timeout")
          if (
            !requester.active() ||
            !entry.receiver.live() ||
            entry.receiver.handlers.get(intent) !== entry.registration
          ) {
            return call.finish("apps_cancelled")
          }
          call.receiver = entry.receiver
          call.allowedReturns = entry.returns
          call.token = Array.from(
            crypto.getRandomValues(new Uint8Array(16)),
            (byte) => byte.toString(16).padStart(2, "0"),
          ).join("")
          requester.review(null)
          entry.receiver.post({
            type: "ob-intent",
            token: call.token,
            intent,
            registration: entry.registration.id,
            from: requester.app,
            fromPluginId: requester.pluginId,
            input: JSON.parse(entry.json),
            ...(entry.returns.length ? { returns: entry.returns } : {}),
          })
        },
      })),
    })
  }

  if (!fileRefs.refs.length) {
    openConsent()
    return
  }

  void verifyFilepathRefs(fileRefs.refs, verifyAbort.signal).then((res) => {
    if (pending.get(account) !== call || verifyAbort.signal.aborted) return
    if (!res.ok) return call.finish(res.code, undefined, res.message)
    if (Date.now() >= expires) return call.finish("apps_timeout")
    if (!requester.active()) return call.finish("apps_unavailable")
    openConsent()
  })
}

function receive(frame: Frame, data: Record<string, unknown>) {
  const { type, intent, id } = data
  if (type === "apps-result") {
    const call = pending.get(frame.account)
    if (!call || call.receiver !== frame || !call.token || data.token !== call.token) return
    call.token = undefined
    if (data.ok !== true) return call.finish("apps_failed")

    let json: string | null
    let format: IntentFormat | null = null
    let returnFiles: ReturnType<typeof collectPayloadFilepaths> = { refs: [], invalid: false }
    if (intentReturnsPayload(call.intent)) {
      const checked = validateIntentPayload(data.value)
      // Only stable error categories may cross back before return consent.
      if (!checked.ok) return call.finish(checked.code, undefined,
        checked.code === "file_not_found" ? FILE_NOT_FOUND_MESSAGE : "Invalid intent response")
      const payload = checked.value
      if (!call.allowedReturns.some((spec) => payloadMatchesFormatSpec(payload, spec))) {
        return call.finish(
          "apps_unsupported_format",
          undefined,
          "Response does not match the negotiated formats",
        )
      }
      format = payload.format
      json = snapshotIntentJson(payload)
      returnFiles = collectPayloadFilepaths(payload)
    } else {
      const checked = validateIntentReceipt(data.value)
      if (!checked.ok) return call.finish(checked.code, undefined, "Invalid intent receipt")
      json = snapshotIntentJson(checked.value)
    }
    if (json === null) return call.finish("apps_invalid_payload")

    const openReturnConsent = () => {
      if (pending.get(frame.account) !== call) return
      if (!frame.live() || !call.requester.active()) return call.finish("apps_cancelled")
      if (frame.desktop && overlayDepth()) return call.finish("apps_busy")
      call.requester.review({
        intent: call.intent,
        from: frame.label,
        returning: true,
        cancel: () => call.finish("apps_cancelled"),
        options: [
          {
            key: call.requester.app,
            label: call.requester.label,
            format,
            json,
            approve: () => call.finish(undefined, json),
          },
        ],
      })
    }

    if (returnFiles.invalid) {
      return call.finish("file_not_found", undefined, FILE_NOT_FOUND_MESSAGE)
    }
    if (!returnFiles.refs.length) {
      openReturnConsent()
      return
    }
    void verifyFilepathRefs(returnFiles.refs, call.signal).then((res) => {
      if (pending.get(frame.account) !== call) return
      if (!res.ok) return call.finish(res.code, undefined, res.message)
      openReturnConsent()
    })
    return
  }

  if (type === "apps-list-intents" && typeof id === "string" && id && id.length <= 256) {
    listIntentsFor(frame, id, data.filter)
    return
  }

  if (type === "apps-request" && typeof id === "string" && id && id.length <= 256) {
    request(frame, id, data)
    return
  }

  if (!isIntentKind(intent)) return
  const previous = frame.handlers.get(intent)
  if (type === "apps-register") {
    const id = data.registration
    if (typeof id !== "string" || !id || id.length > 128) return
    const validated = validateIntentHandlerSpec(intent, data.spec)
    if (!validated.ok) return
    if (previous) cancelFor(frame, intent)
    frame.handlers.set(intent, { id, spec: validated.value })
    registrationsChanged()
  } else if (type === "apps-unregister" && previous && previous.id === data.registration) {
    frame.handlers.delete(intent)
    registrationsChanged()
    cancelFor(frame, intent)
  }
}

export function usePluginIntents(
  { pluginId, installId, frameRevision, title, tabId }: Pick<PluginTab, "pluginId" | "installId" | "frameRevision" | "title" | "tabId">,
  account: string,
  ref: RefObject<HTMLIFrameElement | null>,
  src: string,
  split: boolean,
  desktop?: DesktopPeer,
) {
  const { tr } = useDashboardText()
  const owner = useRef(desktop)
  owner.current = desktop
  const [review, setReview] = useState<Review | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const shown = desktop?.visible ?? split
  const focused = desktop?.focused ?? true
  const enabled = useRef(shown)
  const current = useRef<Frame | null>(null)

  useLayoutEffect(() => {
    if (review) setSelectedIndex(0)
  }, [review])

  useLayoutEffect(() => {
    enabled.current = shown
    const frame = current.current
    if (frame && (!enabled.current || (!focused &&
      pending.get(account)?.requester === frame))) cancelFor(frame)
    if (frame?.handlers.size) registrationsChanged()
  }, [shown, focused, account])

  useLayoutEffect(() => {
    const element = ref.current
    if (!src || !element || !account || !pluginId || !installId) return
    // Bind to the window observed at registration/request, never a later ref.
    let peer: Window | null = null
    const attached = () => !!peer && element === ref.current && element.contentWindow === peer
    const appId = `${pluginId}:${tabId}`
    const frame: Frame = {
      account,
      pluginId,
      installId,
      frameRevision,
      tabId,
      app: appId,
      title,
      get label() {
        const ordinal = owner.current?.label
        return `${title} (${appId})${ordinal ? ` ${ordinal}` : ""}`
      },
      desktop: !!owner.current,
      active: () => frame.live() && (!owner.current || owner.current.active()),
      handlers: new Map(),
      review: setReview,
      live: () => enabled.current && attached() && (!owner.current || owner.current.shown()),
      post(message) {
        if (attached() && peer) sendToFrame(peer, { source: "open-bot-shell", ...message })
      },
    }
    current.current = frame
    frames.add(frame)
    function reset() {
      peer = null
      const hadRegistrations = frame.handlers.size > 0
      frame.handlers.clear()
      if (hadRegistrations) registrationsChanged()
      cancelFor(frame)
    }
    // The injected bridge can register before its first load event. A new
    // bridge announces itself before registering, even on same-window reload.
    let loaded = false
    function load() {
      if (loaded) reset()
      loaded = true
    }
    function message(event: MessageEvent) {
      const data = event.data
      if (
        !event.source ||
        event.source !== ref.current?.contentWindow ||
        data?.source !== "open-bot-frame"
      ) {
        return
      }
      if (data.type === "ob-ready") {
        reset()
        loaded = false
        return
      }
      if (typeof data.type !== "string" || !data.type.startsWith("apps-")) return
      if (peer !== event.source) reset()
      peer = event.source
      receive(frame, data)
    }
    element.addEventListener("load", load)
    const off = listenFrame(ref, message)
    return () => {
      off()
      element.removeEventListener("load", load)
      current.current = null
      frames.delete(frame)
      reset()
    }
  }, [account, pluginId, installId, frameRevision, tabId, title, ref, src])

  if (!review || !review.options.length) return null
  const heading = review.returning ? tr("Partager la réponse ?") : tr("Envoyer ces données ?")
  const first = review.options[0]!
  const uniformReview = review.options.every(
    (opt) => opt.json === first.json && opt.format === first.format &&
      opt.description === first.description && opt.returnsLabel === first.returnsLabel,
  )
  const activeOption =
    review.options[Math.min(selectedIndex, review.options.length - 1)] ?? review.options[0]!

  return (
    <AccessibleDialog open uiProtected aria-label={heading} onClose={review.cancel}>
      <DialogTitle>{heading}</DialogTitle>
      <DialogContent>
        <div>
          {tr("De ")}<bdi>{review.from}</bdi> · <code>{review.intent}</code>
          {activeOption.format ? (
            <>
              {" · "}
              <code>{activeOption.format}</code>
            </>
          ) : null}
          {!review.returning && activeOption.returnsLabel ? (
            <>
              {" → "}
              <code>{activeOption.returnsLabel}</code>
            </>
          ) : null}
        </div>
        {!uniformReview && review.options.length > 1 ? (
          <div role="tablist" aria-label={tr("Destinataire")} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8, marginBottom: 8 }}>
            {review.options.map((option, index) => (
              <Button
                key={option.key}
                role="tab"
                aria-selected={index === selectedIndex}
                variant={index === selectedIndex ? "contained" : "outlined"}
                size="small"
                onClick={() => setSelectedIndex(index)}
              >
                <bdi>{option.label}</bdi>
                {option.format ? ` (${option.format})` : ""}
              </Button>
            ))}
          </div>
        ) : null}
        {activeOption.description ? (
          <div style={{ fontSize: "0.85em", opacity: 0.8, marginTop: 4 }}>
            <bdi>{activeOption.description}</bdi>
          </div>
        ) : null}
        <pre
          style={{
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
            maxHeight: "45vh",
            overflow: "auto",
          }}
        >
          {JSON.stringify(JSON.parse(activeOption.json), null, 2)}
        </pre>
      </DialogContent>
      <DialogActions>
        <Button onClick={review.cancel}>{tr("Annuler")}</Button>
        {uniformReview ? (
          review.options.map((option) => (
            <Button
              key={option.key}
              variant="contained"
              onClick={(e) => {
                if (!e.isTrusted || (desktop && !soleReview(e.currentTarget))) return
                option.approve()
              }}
            >
              {review.returning ? tr("Répondre à") : tr("Envoyer à")} <bdi>{option.label}</bdi>
            </Button>
          ))
        ) : (
          <Button
            variant="contained"
            onClick={(e) => {
              if (!e.isTrusted || (desktop && !soleReview(e.currentTarget))) return
              activeOption.approve()
            }}
          >
            {tr("Envoyer à ")}<bdi>{activeOption.label}</bdi>
            {activeOption.format ? ` (${activeOption.format})` : ""}
          </Button>
        )}
      </DialogActions>
    </AccessibleDialog>
  )
}
