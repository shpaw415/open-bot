import { chmodSync, mkdirSync, writeFileSync } from "node:fs"

// Only this process writes frames. Edge logs (including guest console output)
// are disconnected from the control channel. EOF terminates the container.
const token = crypto.randomUUID()
const base = "http://127.0.0.1:9000/"
const headers = { authorization: token, "content-type": "application/json" }
const fail = () => process.exit(1)
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
const guest = await Bun.file("/opt/guest.js").text()
let incarnation
let active = 0

async function start({ id, members }) {
  if (!id || !members.length || members.length > 4) fail()
  incarnation = id
  for (const [i, member] of members.entries()) {
    const dir = `/tmp/service-${i}`
    mkdirSync(dir)
    writeFileSync(`${dir}/index.js`, guest, { mode: 0o444 })
    writeFileSync(`${dir}/handler.js`, member.source, { mode: 0o444 })
    chmodSync(dir, 0o555)
  }
  const slots = JSON.stringify(members.map((m) => m.key))
  const child = Bun.spawn(
    [
      "/usr/local/bin/edge-runtime",
      "start",
      "--main-service",
      "/opt/main",
      "--ip",
      "127.0.0.1",
      "--port",
      "9000",
      "--policy",
      "oneshot",
      "--max-parallelism",
      "1",
      "--graceful-exit-timeout",
      "0",
    ],
    {
      env: {
        HOME: "/tmp",
        DENO_DIR: "/tmp/deno",
        OB_CHANNEL: token,
        OB_SLOTS: slots,
      },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  )
  child.exited.then(fail)
  for (let i = 0; i < 200; ++i) {
    const response = await fetch(`${base}ready`, { headers }).catch(() => null)
    if (response?.ok && (await response.text()) === "ready") {
      send({ id, incarnation, ready: true })
      return
    }
    await Bun.sleep(20)
  }
  fail()
}

async function invoke({ id, slot, body }) {
  if (++active > 4 || !Number.isInteger(slot)) fail()
  try {
    // Both requests and the complete proposal share one deadline.
    const signal = AbortSignal.timeout(5500)
    const response = await fetch(base + slot, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal,
    })
    if (!response.ok || !response.body) fail()
    const key = response.headers.get("x-ob-invocation")
    if (!key) fail()
    const ack = await fetch(base + "accept", {
      method: "POST",
      headers: { ...headers, "x-ob-invocation": key },
      redirect: "error",
      signal,
    })
    if (ack.status !== 204) fail()
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > 128 * 1024) fail()
      chunks.push(chunk)
    }
    const action = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    )
    send({ id, incarnation, action })
  } finally {
    --active
  }
}

let pending = ""
const decoder = new TextDecoder("utf-8", { fatal: true })
for await (const chunk of Bun.stdin.stream()) {
  pending += decoder.decode(chunk, { stream: true })
  for (;;) {
    const end = pending.indexOf("\n")
    if (end === -1) break
    const frame = JSON.parse(pending.slice(0, end))
    pending = pending.slice(end + 1)
    if (!incarnation) await start(frame)
    else invoke(frame).catch(fail)
  }
  if (pending.length > (incarnation ? 131072 : 8388608)) fail()
}
fail()
