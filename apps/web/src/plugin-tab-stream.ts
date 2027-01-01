// Only the authenticated shell sees controller grants. The requesting
// document owns one port and gets media bytes, never a dashboard credential.
type Binding = {
  plugin: string
  install: string
  revision: string
  thread: string
  frame: string
}
export function validShareOptions(opts: Record<string, unknown> | undefined) {
  return (
    !!opts &&
    opts.source === "tab" &&
    Object.keys(opts).every((k) =>
      ["source", "audio", "tabId", "autoReconnect"].includes(k),
    ) &&
    (opts.tabId === undefined ||
      (typeof opts.tabId === "string" && /^[a-f0-9]{32}$/i.test(opts.tabId))) &&
    typeof opts.audio === "boolean" &&
    typeof opts.autoReconnect === "boolean"
  )
}

export function openTabStream(
  binding: Binding,
  opts: Record<string, unknown>,
  port: MessagePort,
  current: () => boolean,
  cleanup: () => void,
) {
  let key = ""
  let seq = 0
  let stopped = false
  let waiting = 0
  const abort = new AbortController()
  const post = (data: Record<string, unknown>, signal: AbortSignal) =>
    fetch("/api/tab-stream/view", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal,
      body: JSON.stringify({ ...data, ...binding }),
    })
  const release = () => {
    if (key)
      void post({ op: "stop", key }, AbortSignal.timeout(3000)).catch(() => {})
  }
  function stop() {
    if (stopped) return
    stopped = true
    abort.abort()
    clearInterval(watch)
    port.postMessage("unavailable")
    port.close()
    cleanup()
    release()
  }
  const watch = setInterval(() => {
    if (!current() || (waiting && Date.now() - waiting > 5000)) stop()
  }, 200)
  port.onmessage = ({ data }) => {
    if (data === "stop") stop()
    if (data === "ready") waiting = 0
  }
  port.onmessageerror = stop
  const delay = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms))
  async function run() {
    if (!current() || !validShareOptions(opts)) return stop()
    // Finish reading a late join so cancellation can revoke its viewer.
    const res = await post(
      { op: "join", source: opts.source, tabId: opts.tabId, audio: opts.audio },
      AbortSignal.timeout(5000),
    )
    if (!res.ok) return stop()
    const joined = await res.json()
    if (typeof joined?.key !== "string" || !joined.key) return stop()
    key = joined.key
    if (stopped) return release()
    let retries = 0
    while (!stopped && current()) {
      if (waiting) {
        await delay(25)
        continue
      }
      let bytes: ArrayBuffer | undefined
      try {
        const result = await post(
          { op: "pull", key, seq },
          AbortSignal.any([abort.signal, AbortSignal.timeout(1600)]),
        )
        if (result.status === 204) {
          retries = 0
          await delay(130)
          continue
        }
        if (result.status >= 500) throw new Error("transport")
        if (
          result.status !== 200 ||
          result.headers.get("content-type") !== "application/octet-stream"
        )
          return stop()
        bytes = await result.arrayBuffer()
      } catch {
        // Only replay an unacknowledged pull. Never repeat a join or
        // manufacture a fresh capture after a stop or expired grant.
        if (stopped || !opts.autoReconnect || ++retries > 2) return stop()
        await delay(200 * retries)
        continue
      }
      if (
        stopped ||
        !current() ||
        !bytes.byteLength ||
        bytes.byteLength > 1050000
      )
        return stop()
      retries = 0
      waiting = Date.now()
      port.postMessage(bytes, [bytes])
      seq++
    }
    stop()
  }
  void run().catch(stop)
  return stop
}
