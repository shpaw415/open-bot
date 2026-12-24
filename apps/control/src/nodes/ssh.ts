import { isIP } from "node:net"
import { parseCommand, unavailable } from "./protocol"

export type Peer = {
  address: string
  port: number
  user: string
  identity: string
  knownHosts: string
}

// Fresh SSH connection per operation. No agent, ambient host configuration,
// multiplexing, port forwarding, password prompts or trust on first use.
export function sshOptions(peer: Peer) {
  const { address, port, user, identity, knownHosts } = peer
  if (
    !isIP(address) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^[a-z_][a-z0-9_-]{0,31}$/.test(user) ||
    ![identity, knownHosts].every((path) => /^\/[a-zA-Z0-9._/-]+$/.test(path))
  )
    throw unavailable()
  return [
    "-F",
    "/dev/null",
    "-T",
    "-oBatchMode=yes",
    "-oIdentitiesOnly=yes",
    "-oIdentityAgent=none",
    "-oClearAllForwardings=yes",
    "-oStrictHostKeyChecking=yes",
    "-oGlobalKnownHostsFile=/dev/null",
    "-oUpdateHostKeys=no",
    "-oConnectTimeout=5",
    "-oPreferredAuthentications=publickey",
    `-oUserKnownHostsFile=${knownHosts}`,
    // -i silently discards a missing key, allowing implicit id_* files.
    `-oIdentityFile=${identity}`,
    "-oCertificateFile=none",
    "-p",
    String(port),
    "-l",
    user,
    address,
  ]
}

export function sshExchange(peer: Peer, signal?: AbortSignal) {
  const options = sshOptions(peer)
  return async (request: string) => {
    const limit = parseCommand(request).hostNonce ? 448 : 256
    const child = Bun.spawn(["/usr/bin/ssh", "-n", ...options, request], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      signal,
      timeout: 90000,
      killSignal: "SIGKILL",
    })
    let reply = ""
    try {
      for await (const chunk of child.stdout) {
        if (reply.length + chunk.length > limit) throw unavailable()
        reply += Buffer.from(chunk).toString("utf8")
      }
      if ((await child.exited) !== 0) throw unavailable()
      return reply
    } catch {
      child.kill("SIGKILL")
      await child.exited
      throw unavailable()
    }
  }
}
