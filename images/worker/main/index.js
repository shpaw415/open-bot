// The loopback listener never accepts a path, limits or permissions from a guest.
const slots = JSON.parse(Deno.env.get("OB_SLOTS"))
const token = Deno.env.get("OB_CHANNEL")
const forbidden = () => new Response(null, { status: 403 })

const pending = new Map()

Deno.serve(async (original) => {
  if (!token || original.headers.get("authorization") !== token)
    return forbidden()
  const path = new URL(original.url).pathname
  if (path === "/ready") return new Response("ready")
  if (path === "/accept" && original.method === "POST") {
    const key = original.headers.get("x-ob-invocation")
    const accept = pending.get(key)
    if (!accept) return forbidden()
    pending.delete(key)
    accept()
    return new Response(null, { status: 204 })
  }
  const match = /^\/(\d)$/.exec(path)
  if (!match || original.method !== "POST") return forbidden()
  const slot = Number(match[1])
  if (!slots[slot] || pending.size >= slots.length) return forbidden()
  const worker = await EdgeRuntime.userWorkers.create({
    servicePath: `/tmp/service-${slot}`,
    poolKey: slots[slot],
    envVars: [],
    noNpm: true,
    allowRemoteModules: false,
    // v1.83.0 JsPermissionsOptions uses snake_case, unlike the parent options.
    permissions: {
      deny_env: [],
      deny_net: [],
      deny_ffi: [],
      deny_read: [],
      deny_run: [],
      deny_sys: [],
      deny_write: [],
    },
    memoryLimitMb: 64,
    cpuTimeSoftLimitMs: 500,
    cpuTimeHardLimitMs: 1000,
    workerTimeoutMs: 5000,
  })
  const request = new Request("http://worker.internal/invoke", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: await original.text(),
  })
  EdgeRuntime.applySupabaseTag(original, request)
  // The v1.83.0 one-shot guest shares the outer request's cancellation
  // token. Closing its body before the supervisor receives the outer headers
  // can turn a completed call into a 503. Wait for explicit receipt first.
  const key = crypto.randomUUID()
  const accepted = Promise.withResolvers()
  pending.set(key, accepted.resolve)
  const cancel = () => accepted.reject(new Error("Invocation cancelled"))
  original.signal.addEventListener("abort", cancel, { once: true })
  const { readable, writable } = new TransformStream()
  async function forward() {
    try {
      original.signal.throwIfAborted()
      await accepted.promise
    } finally {
      pending.delete(key)
      original.signal.removeEventListener("abort", cancel)
    }
    const response = await worker.fetch(request, { signal: original.signal })
    if (response.status !== 200) {
      await response.body?.cancel()
      await new Response("null").body.pipeTo(writable)
      return
    }
    // Forward only the proposal bytes, never guest headers or status.
    await response.body.pipeTo(writable)
  }
  // A broken stream retires the supervisor through its existing fetch
  // failure path. Never dispatch again to recover a missing response.
  void forward()
    .catch(() => writable.abort())
    .catch(() => {})
  return new Response(readable, { headers: { "x-ob-invocation": key } })
})
