import type { Db } from "@open-bot/db"
import { binding, unavailable } from "./protocol"
import { routeCommand, type Service } from "./route-protocol"
import { type Peer, sshOptions } from "./ssh"

export type Route = {
  owner: string
  generation: string
  service: Service
  // Recheck the original session and service-specific grant, including
  // during quiet SSE or screen connections. No desktop tokens in argv.
  authorized: () => boolean
  signal: AbortSignal
}

type Resolve = (node: string, digest: string, service: Service) => Peer

function sshStream(options: string[], line: string) {
  return Bun.spawn(["/usr/bin/ssh", ...options, line], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 900000,
    killSignal: "SIGKILL",
  })
}

// Internal transport for trusted control adapters. Never give a browser or
// a desktop a raw stream. The caller still owns application authentication.
export function desktopRoutes(
  store: Pick<Db["placement"], "activeByGeneration">,
  resolve: Resolve,
  connect = sshStream,
) {
  const active = new Set<() => void>()
  let retired = false
  async function open({
    owner,
    generation,
    service,
    authorized,
    signal,
  }: Route) {
    function current() {
      const row = store.activeByGeneration(generation)
      if (
        retired ||
        signal.aborted ||
        authorized() !== true ||
        !row ||
        row.owner !== owner ||
        row.desired !== "running" ||
        row.observed !== "running"
      )
        throw unavailable()
      return row
    }
    const row = current()
    const { digest, nonce, line } = routeCommand(row, service)
    const options = sshOptions(resolve(row.node, digest, service))
    if (active.size >= 32) throw unavailable()
    const child = connect(options, line)
    const reader = child.stdout.getReader()
    let closed = false
    const deadline = setTimeout(close, 15000)
    const poll = setInterval(() => {
      try {
        check()
      } catch {
        close()
      }
    }, 250)
    function release() {
      clearInterval(poll)
      clearTimeout(deadline)
      active.delete(close)
      signal.removeEventListener("abort", close)
    }
    let exited = false
    // Hold the slot until SSH actually exits. A normal exit may precede
    // consumption of its final bytes. Keep these readable with fresh checks.
    void child.exited.then((status) => {
      exited = true
      release()
      if (status !== 0) close()
    })
    function close() {
      if (closed) return
      closed = true
      if (!exited) child.kill("SIGKILL")
      void reader.cancel().catch(() => {})
    }
    function check() {
      try {
        const latest = current()
        if (
          closed ||
          latest.revision !== row.revision ||
          binding(latest) !== digest
        )
          throw unavailable()
      } catch {
        close()
        throw unavailable()
      }
    }
    active.add(close)
    signal.addEventListener("abort", close, { once: true })
    let buffered: Uint8Array | undefined
    let reading = false
    let writing = false
    async function read(): Promise<Uint8Array | null> {
      check()
      if (reading) throw unavailable()
      reading = true
      try {
        if (buffered) {
          const bytes = buffered
          buffered = undefined
          return bytes
        }
        const { value, done } = await reader.read()
        check()
        if (!done) return value
        const status = await child.exited
        check()
        close()
        if (status !== 0) throw unavailable()
        return null
      } catch {
        close()
        throw unavailable()
      } finally {
        reading = false
      }
    }
    async function write(bytes: Uint8Array) {
      check()
      if (
        exited ||
        child.exitCode !== null ||
        child.signalCode !== null ||
        writing ||
        bytes.byteLength > 65536
      )
        throw unavailable()
      writing = true
      try {
        const sent = await child.stdin.write(bytes)
        if (sent !== bytes.byteLength) throw unavailable()
        await child.stdin.flush()
        check()
      } catch {
        close()
        throw unavailable()
      } finally {
        writing = false
      }
    }
    try {
      // No application bytes in either direction until the approved process
      // has successfully connected and echoed this connection's nonce.
      const expected = Buffer.from(`${nonce}\n`)
      let offset = 0
      while (offset < expected.length) {
        const bytes = await read()
        if (!bytes) throw unavailable()
        const length = Math.min(bytes.length, expected.length - offset)
        if (
          !expected
            .subarray(offset, offset + length)
            .equals(bytes.subarray(0, length))
        )
          throw unavailable()
        offset += length
        if (bytes.length > length) buffered = bytes.subarray(length)
      }
      clearTimeout(deadline)
      check()
      return { read, write, close }
    } catch {
      close()
      throw unavailable()
    }
  }
  return {
    open,
    get activeCount() {
      return active.size
    },
    shutdown() {
      retired = true
      for (const close of active) close()
    },
  }
}
