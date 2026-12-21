import type { ChatRenderInput } from "../../../packages/plugin-kit/src/sdk"

export type RendererBundle = { html: string; scripts: string[] }

// Only the renderer payload goes into srcdoc. Message text travels on the
// original document's private port, never in markup or via a WindowProxy.
export function rendererDocument(bundle: RendererBundle, proof: string) {
  const scripts = bundle.scripts
    .map(
      (source) =>
        '<script>document.head.appendChild(Object.assign(document.createElement("script"),{textContent:' +
        JSON.stringify(source).replaceAll("<", "\\u003c") +
        "}))</script>",
    )
    .join("")
  return `<!doctype html><meta charset="utf-8"><base href="about:blank">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'">
<meta name="referrer" content="no-referrer">
<style>body{margin:0;display:flow-root;font:14px system-ui;color-scheme:light dark;overflow-wrap:anywhere}</style>
<script>
(() => {
  const { port1: port, port2 } = new MessageChannel()
  parent.postMessage({ type: "ob-chat-renderer", proof: "${proof}" }, "*", [port2])
  let render
  window.openbotRenderer = { onRender(fn) { render = fn } }
  const fail = () => port.postMessage({ type: "error" })
  addEventListener("error", fail)
  addEventListener("unhandledrejection", fail)
  addEventListener("DOMContentLoaded", () => {
    if (typeof render !== "function") return fail()
    new ResizeObserver(() => port.postMessage({type:"height", value:document.body.offsetHeight})).observe(document.body)
    port.onmessage = async ({data}) => {
      try {
        await render(data)
        port.postMessage({type:"done"})
      } catch {
        if (data.streaming) port.postMessage({type:"partial"})
        else fail()
      }
    }
    port.postMessage({type:"ready"})
  })
})()
</script>${scripts}${bundle.html}`
}

export function connectRenderer(
  frame: HTMLIFrameElement,
  bundle: RendererBundle,
  update: (height?: number) => void,
  fail: () => void,
) {
  const proof = crypto.getRandomValues(new Uint32Array(4)).join("-")
  let port: MessagePort | undefined
  let ready = false
  let busy = false
  let pending: ChatRenderInput | undefined
  let stopped = false
  let timer = setTimeout(stop, 12000)
  let loads = 0
  const loaded = () => {
    if (++loads > 1) stop()
  }
  function dispose() {
    stopped = true
    clearTimeout(timer)
    window.removeEventListener("message", receive)
    frame.removeEventListener("load", loaded)
    port?.close()
  }
  function stop() {
    if (stopped) return
    dispose()
    fail()
  }
  // Coalesce stream ticks while an asynchronous draw is still running.
  function flush() {
    if (stopped || !port || !ready || busy || !pending) return
    busy = true
    clearTimeout(timer)
    timer = setTimeout(stop, 12000)
    port.postMessage(pending)
    pending = undefined
  }
  function receive(e: MessageEvent) {
    if (
      stopped ||
      port ||
      !frame.contentWindow ||
      e.source !== frame.contentWindow ||
      e.origin !== "null" ||
      e.data?.type !== "ob-chat-renderer" ||
      e.data.proof !== proof ||
      e.ports.length !== 1
    )
      return
    window.removeEventListener("message", receive)
    port = e.ports[0]
    port.onmessage = ({ data }) => {
      if (stopped) return
      if (data?.type === "error") return stop()
      if (data?.type === "height" && Number.isFinite(data.value)) {
        update(Math.max(48, Math.min(4096, Math.ceil(data.value))))
      } else if (data?.type === "ready" && !ready) {
        ready = true
        flush()
      } else if (busy && (data?.type === "done" || data?.type === "partial")) {
        busy = false
        clearTimeout(timer)
        if (data.type === "done") update()
        flush()
      }
    }
  }
  window.addEventListener("message", receive)
  frame.addEventListener("load", loaded)
  try {
    frame.srcdoc = rendererDocument(bundle, proof)
  } catch {
    stop()
  }
  return {
    send(input: ChatRenderInput) {
      pending = input
      flush()
    },
    dispose,
  }
}
