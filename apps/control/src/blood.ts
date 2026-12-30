import { readFileSync } from "node:fs"
import { inflateSync } from "node:zlib"
import type { Db } from "@open-bot/db"

export type Draft = {
  sessionId: string
  html: string
  operation: "screenshot" | "text" | "links" | "markdown"
  width: number
  height: number
  expect?: string
}

const maxOutput = 8 * 1024 * 1024
const label = "org.open-bot.blood-owner"
let image = ""
let owner = ""
let closing = false
let reason = "disabled"
export function bloodAvailability() {
  return process.env.OPEN_BOT_BLOOD === "1" && !closing ? reason : "disabled"
}
class Failure extends Error {}
function fail(code: string): never {
  throw new Failure(code)
}

export function parseDraft(body: Record<string, unknown>): Draft {
  const {
    sessionId,
    html,
    operation,
    width = 1280,
    height = 800,
    expect,
  } = body
  if (
    Object.keys(body).some(
      (k) =>
        ![
          "sessionId",
          "html",
          "operation",
          "width",
          "height",
          "expect",
        ].includes(k),
    ) ||
    typeof sessionId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId) ||
    typeof html !== "string" ||
    !html.trim() ||
    html.includes("\0") ||
    Buffer.byteLength(html) > 120000 ||
    (operation !== "text" &&
      operation !== "links" &&
      operation !== "screenshot" &&
      operation !== "markdown") ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 100 ||
    height < 100 ||
    width > 2560 ||
    height > 2560 ||
    width * height > 2400000 ||
    (expect !== undefined &&
      (typeof expect !== "string" ||
        !expect.trim() ||
        expect.length > 200 ||
        operation === "screenshot"))
  )
    fail("invalid_request")
  // Advisory compatibility filter. Isolation is enforced by Docker, never by parsing HTML.
  if (
    /<(?:iframe|object|embed|base|form)\b|\btype\s*=\s*["']?password\b/i.test(
      html,
    )
  )
    fail("policy")
  if (
    /\b(?:src|poster|srcset)\s*=\s*(?!["']?data:)[^\s]|<link\b[^>]*href\s*=|@import\b|url\(\s*["']?(?!data:)[^"'\s]|\b(?:fetch|WebSocket|XMLHttpRequest)\s*\(/i.test(
      html,
    )
  )
    fail("external_assets")
  return { sessionId, html, operation, width, height, expect }
}

// Accept only the runner's 8-bit, noninterlaced RGB(A) PNG subset.
export function checkPng(buf: Buffer, width: number, height: number) {
  if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a")
    fail("bad_output")
  const chunks: Buffer[] = []
  let stride = 0
  for (let p = 8; p + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(p)
    const end = p + 8 + len
    if (
      end + 4 > buf.length ||
      Bun.hash.crc32(buf.subarray(p + 4, end)) !== buf.readUInt32BE(end)
    )
      fail("bad_output")
    const kind = buf.toString("latin1", p + 4, p + 8)
    if (p === 8) {
      if (
        kind !== "IHDR" ||
        len !== 13 ||
        buf.readUInt32BE(16) !== width ||
        buf.readUInt32BE(20) !== height ||
        buf[24] !== 8 ||
        (buf[25] !== 2 && buf[25] !== 6) ||
        buf[26] ||
        buf[27] ||
        buf[28]
      )
        fail("bad_output")
      stride = width * (buf[25] === 2 ? 3 : 4) + 1
    } else if (kind === "IDAT" && chunks.length < 2048)
      chunks.push(buf.subarray(p + 8, end))
    else if (kind === "IEND" && len === 0 && end + 4 === buf.length) {
      try {
        const pixels = inflateSync(Buffer.concat(chunks), {
          maxOutputLength: stride * height,
        })
        if (pixels.length !== stride * height) fail("bad_output")
        for (let i = 0; i < pixels.length; i += stride)
          if (pixels[i]! > 4) fail("bad_output")
        return
      } catch {
        fail("bad_output")
      }
    } else fail("bad_output")
    p = end + 4
  }
  fail("bad_output")
}

function validateOutput(d: Draft, out: Buffer) {
  try {
    const envelope = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(out),
    )
    if (!Array.isArray(envelope.notes)) fail("bad_output")
    if (envelope.notes.length) fail("page_error")
    if (d.operation === "screenshot") {
      if (typeof envelope.base64 !== "string") fail("bad_output")
      const pixels = Buffer.from(envelope.base64, "base64")
      checkPng(pixels, d.width, d.height)
      return pixels
    }
    if (d.operation === "links") {
      const rows = envelope.data
      if (
        !Array.isArray(rows) ||
        !rows.every(
          (r) => typeof r?.url === "string" && typeof r.text === "string",
        )
      )
        fail("bad_output")
      if (
        d.expect &&
        !rows.some((r) => r.text.includes(d.expect) || r.url.includes(d.expect))
      )
        fail("incomplete")
      return Buffer.from(JSON.stringify(rows))
    }
    const text = envelope.content
    if (
      typeof text !== "string" ||
      !text.trim() ||
      (d.expect && !text.includes(d.expect))
    )
      fail("incomplete")
    return Buffer.from(text)
  } catch (e) {
    if (e instanceof Failure) throw e
    fail("bad_output")
  }
}

async function docker(args: string[], signal?: AbortSignal, html?: string) {
  signal?.throwIfAborted()
  const proc = Bun.spawn(["docker", ...args], {
    stdin: html === undefined ? "ignore" : Buffer.from(html),
    stdout: "pipe",
    stderr: "ignore",
  })
  const timeout = AbortSignal.any([
    AbortSignal.timeout(args[0] === "create" ? 10000 : html === undefined ? 5000 : 12000),
    ...(signal ? [signal] : []),
  ])
  const kill = () => proc.kill("SIGKILL")
  timeout.addEventListener("abort", kill, { once: true })
  try {
    const parts: Buffer[] = []
    let bytes = 0
    for await (const chunk of proc.stdout) {
      bytes += chunk.length
      if (bytes > maxOutput) {
        kill()
        fail("output_limit")
      }
      parts.push(Buffer.from(chunk))
    }
    const code = await proc.exited
    if (timeout.aborted) fail(signal?.aborted ? "cancelled" : "timeout")
    return { code, data: Buffer.concat(parts) }
  } finally {
    timeout.removeEventListener("abort", kill)
    await proc.exited
  }
}

// docker rm -f also exits zero with empty stdout for a missing name.
// A timed-out create can still be in flight. Only a matching receipt frees capacity.
export function confirmedRemoval(id: string, result: {code: number; data: Buffer} | null) {
  return result?.code === 0 && result.data.toString().trim() === id
}

async function remove(id: string) {
  for (let i = 0; i < 3; i++) {
    const result = await docker(["rm", "-f", id]).catch(() => null)
    if (confirmedRemoval(id, result)) return true
    if (i < 2) await Bun.sleep(i === 0 ? 250 : 1000)
  }
  return false
}

export async function startBlood(db: Pick<Db, "getSetting" | "setSetting">) {
  reason = "disabled"
  owner = db.getSetting("blood_runner_owner") || ""
  if (!owner && process.env.OPEN_BOT_BLOOD !== "1") return
  if (!owner) {
    owner = crypto.randomUUID()
    db.setSetting("blood_runner_owner", owner)
  }
  try {
    if (!/^[a-f0-9-]{36}$/.test(owner)) fail("owner")
    const old = await docker([
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      "label=" + label + "=" + owner,
    ])
    if (old.code) fail("inventory")
    for (const id of old.data.toString().trim().split(/\s+/).filter(Boolean)) {
      if (!/^[a-f0-9]{64}$/.test(id) || !(await remove(id))) fail("cleanup")
    }
    if (process.env.OPEN_BOT_BLOOD !== "1") return
    const pin = process.env.OPEN_BOT_BLOOD_IMAGE ?? ""
    if (!/^sha256:[a-f0-9]{64}$/.test(pin)) fail("missing_pin")
    const info = await docker([
      "image",
      "inspect",
      pin,
      "--format",
      '{{.Id}} {{.Architecture}} {{index .Config.Labels "org.open-bot.blood"}}',
    ])
    const arch = process.arch === "x64" ? "amd64" : "arm64"
    if (
      info.code ||
      info.data.toString().trim() !== pin + " " + arch + " offline-v1"
    )
      fail("image")
    const cpu = readFileSync("/proc/cpuinfo", "utf8")
    if (
      !(
        (process.arch === "x64" && /\bavx2\b/.test(cpu)) ||
        (process.arch === "arm64" && /\basimddp\b/.test(cpu))
      )
    )
      fail("cpu")
    image = pin
    reason = "ready"
  } catch (e) {
    reason = e instanceof Failure ? e.message : "unavailable"
  }
  console.info("Offline Blood Browser:", bloodAvailability())
}

type Job = { abort: AbortController; done: Promise<void> }
const active = new Map<string, Job>()
const stats = {
  accepted: 0,
  succeeded: 0,
  elapsedMs: 0,
  outputBytes: 0,
  refusals: {} as Record<string, number>,
}
export function bloodMetrics() {
  return { ...stats, active: active.size }
}
export function cancelBlood(account: string) {
  active.get(account)?.abort.abort()
}
export async function stopBlood() {
  closing = true
  for (const job of active.values()) job.abort.abort()
  await Promise.all([...active.values()].map((j) => j.done))
  if (active.size) fail("cleanup")
}

export function runnerArgs(name: string, d: Draft, slice?: string) {
  return [
    "create",
    "--pull=never",
    ...(slice && /^obtest[a-f0-9]{32}\.slice$/.test(slice)
      ? ["--cgroup-parent", slice]
      : []),
    "--name",
    name,
    "--label",
    label + "=" + owner,
    "--network",
    "none",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=16m",
    "--user",
    "65534:65534",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "256m",
    "--memory-swap",
    "256m",
    "--cpus",
    "1",
    "--pids-limit",
    "32",
    "--log-driver",
    "none",
    "-i",
    image,
    d.operation,
    d.width + "x" + d.height,
  ]
}

export async function bloodJob(
  account: string,
  body: Record<string, unknown>,
  signal: AbortSignal,
  authorized: () => Promise<boolean>,
  slice?: string,
) {
  const start = Date.now()
  const receipt = (status: string) => {
    const durationMs = Date.now() - start
    stats.elapsedMs += durationMs
    if (status === "ok") stats.succeeded++
    else stats.refusals[status] = (stats.refusals[status] ?? 0) + 1
    return { version: 1, engine: "blood", status, durationMs }
  }
  try {
    if (bloodAvailability() !== "ready") fail("unavailable")
    const draft = parseDraft(body)
    // Zero waiting slots. The caller can reschedule without retaining documents in a queue.
    if (active.has(account) || active.size >= 4) fail("quota")
    const abort = new AbortController()
    const cancelled = AbortSignal.any([signal, abort.signal])
    const { promise, resolve } = Promise.withResolvers<void>()
    active.set(account, { abort, done: promise })
    stats.accepted++
    const name = "ob-blood-" + crypto.randomUUID()
    let created = false
    let uncertain = false
    let output: Buffer
    let clean = true
    try {
      try {
        if (!(await authorized())) fail("denied")
        if (cancelled.aborted) fail("cancelled")
        uncertain = true
        const result = await docker(runnerArgs(name, draft, slice))
        if (result.code) fail("unavailable")
        created = true
        if (cancelled.aborted) fail("cancelled")
        if (!(await authorized())) fail("denied")
        if (cancelled.aborted) fail("cancelled")
        const run = await docker(["start", "-ai", name], cancelled, draft.html)
        if (run.code) fail(run.code === 5 ? "timeout" : "render_failed")
        output = validateOutput(draft, run.data)
      } finally {
        clean = !uncertain || (await remove(name))
        if (!clean) {
          reason = "cleanup"
          fail(created ? "cleanup" : "unavailable")
        }
      }
      if (cancelled.aborted) fail("cancelled")
      if (bloodAvailability() !== "ready" || !(await authorized()))
        fail("denied")
      if (cancelled.aborted || closing) fail("cancelled")
      stats.outputBytes += output.length
      return {
        ...receipt("ok"),
        operation: draft.operation,
        width: draft.width,
        height: draft.height,
        coverage: "offline-draft",
        data: output.toString("base64"),
      }
    } finally {
      if (clean) active.delete(account)
      resolve()
    }
  } catch (e) {
    return receipt(
      signal.aborted
        ? "cancelled"
        : e instanceof Failure
          ? e.message
          : "unavailable",
    )
  }
}
