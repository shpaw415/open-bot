// The loopback listener never accepts a path, limits or permissions from a guest.
const slots = JSON.parse(Deno.env.get("OB_SLOTS"))
const token = Deno.env.get("OB_CHANNEL")
const forbidden = () => new Response(null, { status: 403 })

Deno.serve(async (original) => {
  if (!token || original.headers.get("authorization") !== token)
    return forbidden()
  const path = new URL(original.url).pathname
  if (path === "/ready") return new Response("ready")
  const match = /^\/(\d)$/.exec(path)
  if (!match || original.method !== "POST") return forbidden()
  const slot = Number(match[1])
  if (!slots[slot]) return forbidden()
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
  const response = await worker.fetch(request, { signal: original.signal })
  if (response.status !== 200) {
    await response.body?.cancel()
    return new Response("null")
  }
  return new Response(response.body)
})
