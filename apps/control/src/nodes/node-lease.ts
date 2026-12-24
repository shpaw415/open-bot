import {
  closeSync,
  fsyncSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs"
import { join } from "node:path"
import { lockSidecar } from "../workers/lease"
import { unavailable } from "./protocol"

export type Phase =
  | "start"
  | "starting"
  | "running"
  | "completion"
  | "turn"
  | "confirmed"
  | "failed"
export type Renew = (
  phase: Phase,
  receive?: (payload: string) => void,
  report?: string,
) => Promise<boolean>

// The forced command owns this one-use lease. Even an incomplete launch
// consumes the grant. The receipt follows successful cleanup only.
export async function runNodeLease(
  directory: string,
  kind: "team" | "sandbox" | "worker",
  digest: string,
  expiresAt: number,
  currentFile: () => boolean,
  run: (renew: Renew) => Promise<void>,
  verify?: () => void,
) {
  const lease = lockSidecar(join(directory, `${kind}.lock`))
  try {
    const remaining = expiresAt - Date.now()
    if (
      remaining <= 0 ||
      remaining > 120000 ||
      !process.getuid ||
      lease.stat.uid !== BigInt(process.getuid()) ||
      (lease.stat.mode & 0o7777n) !== 0o600n ||
      lease.stat.size !== 64n ||
      readFileSync(lease.fd, "utf8") !== digest
    )
      throw unavailable()
    const deadline = performance.now() + remaining
    verify?.()
    if (writeSync(lease.fd, "X") !== 1) throw unavailable()
    fsyncSync(lease.fd)
    const fd = openSync(directory, "r")
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }

    const reader = Bun.stdin.stream().getReader()
    let interrupted = false
    const interrupt = () => {
      interrupted = true
    }
    for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const)
      process.on(signal, interrupt)
    function current() {
      return (
        !interrupted &&
        Date.now() < expiresAt &&
        performance.now() < deadline &&
        currentFile()
      )
    }
    let stopNonce: string | undefined
    let confirmed = false
    async function ask(
      phase: Phase,
      receive?: (payload: string) => void,
      report?: string,
    ) {
      if (!current()) throw unavailable()
      const nonce = crypto.randomUUID()
      const limit = Math.min(3000, deadline - performance.now())
      const until = performance.now() + limit
      if (
        report !== undefined &&
        (!(
          (kind === "worker" && phase === "confirmed") ||
          (kind === "team" && phase === "running" && receive)
        ) ||
          report.length > 10924 ||
          !/^[A-Za-z0-9+/]+=*$/.test(report))
      )
        throw unavailable()
      const text = `${phase} ${nonce}${report ? ` ${report}` : ""}\n`
      if (writeSync(1, text) !== text.length) throw unavailable()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const reply = await Promise.race([
          leaseLine(reader, receive && kind !== "team" ? 11000 : 160),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(unavailable()), limit)
          }),
        ])
        if (reply === `stop ${nonce}`) {
          stopNonce = nonce
          confirmed =
            (kind === "sandbox" || kind === "worker") && phase === "confirmed"
          return false
        }
        if (
          !(receive
            ? reply.startsWith(`allow ${nonce} `)
            : reply === `allow ${nonce}`) ||
          !current() ||
          performance.now() >= until
        )
          throw unavailable()
        receive?.(reply.slice(7 + nonce.length))
        return true
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      await run(ask)
      if (!stopNonce) throw unavailable()
      // A revoked grant can still prove cleanup. Only an independently
      // current node approval permits delivery of a confirmed answer.
      let status = "stopped"
      if (confirmed) {
        try {
          if (current()) status = "confirmed-stopped"
        } catch {}
      }
      const receipt = `${status} ${stopNonce}\n`
      if (writeSync(1, receipt) !== receipt.length) throw unavailable()
    } finally {
      for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"] as const)
        process.off(signal, interrupt)
    }
  } finally {
    lease.release()
  }
}

// One outstanding challenge at a time. Reject trailing or oversized frames.
export async function leaseLine(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  max = 160,
) {
  let line = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (done || value.length + line.length > max) throw unavailable()
    line += Buffer.from(value).toString("latin1")
    if (line.includes("\n")) {
      if (line.indexOf("\n") !== line.length - 1) throw unavailable()
      return line.slice(0, -1)
    }
  }
}

export async function leaseStopped(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  nonce: string,
  allowConfirmation = false,
) {
  const line = await leaseLine(reader)
  const confirmed = allowConfirmation && line === `confirmed-stopped ${nonce}`
  if (
    (!confirmed && line !== `stopped ${nonce}`) ||
    !(await reader.read()).done
  )
    throw unavailable()
  return confirmed
}
