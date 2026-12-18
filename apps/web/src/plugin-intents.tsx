import Button from "@shpaw415/mui-lite/Button"
import { type RefObject, useLayoutEffect, useRef, useState } from "react"
import {
  extractFilepathRefs,
  FILE_NOT_FOUND_MESSAGE,
} from "../../../packages/plugin-kit/src/manifest"
import AccessibleDialog, { DialogActions, DialogContent, DialogTitle } from "./AccessibleDialog"
import { verifyFilepathRefs } from "./plugin-apps"
import type { PluginTab } from "./plugin-tabs"

// Bound the expanded tree before stringify: structured clone permits cycles,
// shared subtrees, sparse arrays and non-JSON objects.
function snapshot(value: unknown): string | null {
  let budget = 65536
  function valid(node: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 32) return false
    if (typeof node === "string") {
      budget -= node.length
      return budget >= 0
    }
    if (node === null || typeof node === "boolean" || Number.isFinite(node)) return true
    if (typeof node !== "object") return false
    if (Array.isArray(node)) {
      if (node.length > budget || Object.keys(node).length !== node.length) return false
      for (const item of node) if (!valid(item, depth + 1)) return false
    } else {
      const proto = Object.getPrototypeOf(node)
      if (proto !== null && proto !== Object.prototype) return false
      for (const key of Object.keys(node)) {
        budget -= key.length
        if (!valid((node as Record<string, unknown>)[key], depth + 1)) return false
      }
    }
    return true
  }
  if (!valid(value, 0)) return null
  const json = JSON.stringify(value)
  return new TextEncoder().encode(json).length <= 65536 ? json : null
}

type Review = {
  intent: string
  from: string
  json: string
  returning: boolean
  actions: { label: string; approve: () => void }[]
  cancel: () => void
}
type Frame = {
  account: string
  label: string
  handlers: Set<string>
  live: () => boolean
  post: (message: Record<string, unknown>) => void
  review: (review: Review | null) => void
}
type Exchange = {
  requester: Frame
  intent: string
  candidates: Frame[]
  receiver?: Frame
  token?: string
  finish: (code?: string, json?: string, message?: string) => void
}

const frames = new Set<Frame>()
// One consent flow per account, including the wait for the handler.
const pending = new Map<string, Exchange>()

function cancelFor(frame: Frame, intent?: string) {
  const call = pending.get(frame.account)
  if (!call || (intent && call.intent !== intent)) return
  if (!intent && call.requester === frame) call.finish("apps_cancelled")
  else if (call.receiver ? call.receiver === frame : call.candidates.includes(frame))
    call.finish("apps_cancelled")
}

function request(requester: Frame, id: string, intent: string, input: unknown) {
  const { account } = requester
  const refuse = (code: string, message = code) =>
    requester.post({ id, ok: false, error: { code, message } })
  if (pending.has(account)) return refuse("apps_busy")
  const candidates = [...frames].filter(frame => frame !== requester && frame.account === account &&
    frame.live() && frame.handlers.has(intent))
  if (!requester.live() || !candidates.length) return refuse("apps_unavailable")
  const json = snapshot(input)
  if (json === null) return refuse("apps_invalid_json")
  const parsedInput = JSON.parse(json)
  const fileRefs = extractFilepathRefs(parsedInput)
  if (fileRefs.invalid) return refuse("file_not_found", FILE_NOT_FOUND_MESSAGE)
  const expires = Date.now() + 60_000
  const verifyAbort = new AbortController()
  const call: Exchange = {
    requester, intent, candidates,
    finish(code, result, message) {
      if (pending.get(account) !== call) return
      pending.delete(account)
      verifyAbort.abort()
      clearTimeout(timer)
      requester.review(null)
      if (code || result === undefined) return refuse(code ?? "apps_cancelled", message ?? code ?? "apps_cancelled")
      if (Date.now() >= expires) return refuse("apps_timeout")
      if (!requester.live() || !call.receiver?.live()) return refuse("apps_cancelled")
      requester.post({ id, ok: true, value: JSON.parse(result) })
    },
  }
  const timer = setTimeout(() => call.finish("apps_timeout"), 60_000)
  pending.set(account, call)

  const openConsent = (activeCandidates: Frame[]) => {
    call.candidates = activeCandidates
    requester.review({
      intent, from: requester.label, json, returning: false,
      cancel: () => call.finish("apps_cancelled"),
      actions: activeCandidates.map(receiver => ({
        label: receiver.label,
        approve() {
          if (pending.get(account) !== call || call.receiver) return
          if (Date.now() >= expires) return call.finish("apps_timeout")
          if (!requester.live() || !receiver.live() || !receiver.handlers.has(intent))
            return call.finish("apps_cancelled")
          call.receiver = receiver
          call.token = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("")
          requester.review(null)
          receiver.post({ type: "ob-intent", token: call.token, intent, input: JSON.parse(json) })
        },
      })),
    })
  }

  if (!fileRefs.refs.length) {
    openConsent(candidates)
    return
  }

  void verifyFilepathRefs(fileRefs.refs, verifyAbort.signal).then((res) => {
    if (pending.get(account) !== call || verifyAbort.signal.aborted) return
    if (!res.ok) return call.finish(res.code, undefined, res.message)
    if (Date.now() >= expires) return call.finish("apps_timeout")
    const liveCandidates = [...frames].filter(
      frame => frame !== requester && frame.account === account && frame.live() && frame.handlers.has(intent),
    )
    if (!requester.live() || !liveCandidates.length) return call.finish("apps_unavailable")
    openConsent(liveCandidates)
  })
}

function receive(frame: Frame, data: Record<string, unknown>) {
  const { type, intent, id } = data
  if (type === "apps-result") {
    const call = pending.get(frame.account)
    if (!call || call.receiver !== frame || !call.token || data.token !== call.token) return
    call.token = undefined
    if (data.ok !== true) return call.finish("apps_failed")
    const json = snapshot(data.value)
    if (json === null) return call.finish("apps_invalid_json")
    call.requester.review({
      intent: call.intent, from: frame.label, json, returning: true,
      cancel: () => call.finish("apps_cancelled"),
      actions: [{ label: call.requester.label, approve: () => call.finish(undefined, json) }],
    })
    return
  }
  const valid = typeof intent === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(intent)
  if (type === "apps-request" && typeof id === "string" && id && id.length <= 256) {
    if (valid) request(frame, id, intent, data.input)
    else frame.post({ id, ok: false, error: { code: "apps_invalid", message: "Invalid intent" } })
  } else if (valid && type === "apps-register" && frame.handlers.size < 64) {
    frame.handlers.add(intent)
  } else if (valid && type === "apps-unregister") {
    frame.handlers.delete(intent)
    cancelFor(frame, intent)
  }
}

export function usePluginIntents(
  { pluginId, installId, title, tabId }: Pick<PluginTab, "pluginId" | "installId" | "title" | "tabId">,
  account: string,
  ref: RefObject<HTMLIFrameElement | null>,
  src: string,
  split: boolean,
) {
  const [review, setReview] = useState<Review | null>(null)
  const enabled = useRef(split)
  const current = useRef<Frame | null>(null)
  useLayoutEffect(() => {
    enabled.current = split
    if (!split && current.current) cancelFor(current.current)
  }, [split])
  useLayoutEffect(() => {
    const element = ref.current
    if (!src || !element || !account || !pluginId || !installId) return
    // Bind to the window observed at registration/request, never a later ref.
    let peer: Window | null = null
    const attached = () => !!peer && element === ref.current && element.contentWindow === peer
    const frame: Frame = {
      account, label: `${title} (${pluginId}:${tabId})`, handlers: new Set(), review: setReview,
      live: () => enabled.current && attached(),
      post(message) {
        if (attached()) peer?.postMessage({ source: "open-bot-shell", ...message }, "*")
      },
    }
    current.current = frame
    frames.add(frame)
    function reset() {
      peer = null
      frame.handlers.clear()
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
      if (!event.source || event.source !== ref.current?.contentWindow || data?.source !== "open-bot-frame") return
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
    window.addEventListener("message", message)
    return () => {
      window.removeEventListener("message", message)
      element.removeEventListener("load", load)
      current.current = null
      frames.delete(frame)
      reset()
    }
  }, [account, pluginId, installId, tabId, title, ref, src])

  if (!review) return null
  const heading = review.returning ? "Partager la réponse ?" : "Envoyer ces données ?"
  return (
    <AccessibleDialog open uiProtected aria-label={heading} onClose={review.cancel}>
      <DialogTitle>{heading}</DialogTitle>
      <DialogContent>
        De <bdi>{review.from}</bdi> · <code>{review.intent}</code>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "45vh", overflow: "auto" }}>
          {JSON.stringify(JSON.parse(review.json), null, 2)}
        </pre>
      </DialogContent>
      <DialogActions>
        <Button onClick={review.cancel}>Annuler</Button>
        {review.actions.map(action => (
          <Button
            key={action.label}
            variant="contained"
            onClick={(e) => {
              if (!e.isTrusted) return
              action.approve()
            }}
          >
            {review.returning ? "Répondre à" : "Envoyer à"} <bdi>{action.label}</bdi>
          </Button>
        ))}
      </DialogActions>
    </AccessibleDialog>
  )
}
