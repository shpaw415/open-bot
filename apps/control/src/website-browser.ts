import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { opencodeImage } from "./env"
import { publicAddress } from "./secret-requests"
import { docker } from "./shell"

export type WebsiteView = {
  ambiguous?: boolean
  entries?: { handle: string; label: "sign_in" | "facebook" }[]
  identifier?: "email" | "phone" | "email_or_phone" | "username"
  recipient?: string
  external?: boolean
  restored?: boolean
  phase?:
    | "username"
    | "credentials"
    | "password"
    | "code"
    | "device"
    | "account"
    | "rejected"
    | "unsupported"
    | "unknown"
  clean?: boolean
  canBack?: boolean
  confirmed?: boolean
  filled?: boolean
  refused?: boolean
  unavailable?: boolean
  blocked?: boolean
  siteError?: string
  repeatedCodeError?: string
  image?: string
  text?: string
  controls?: unknown[]
}

export type WebsiteBrowser = {
  run(cmd: Record<string, unknown>): Promise<WebsiteView>
  closed?(): boolean
  close(): void
}

export function startWebsiteBrowser(): WebsiteBrowser {
  const name = "ob-login-" + crypto.randomUUID()
  const source = readFileSync(
    join(import.meta.dir, "website-chrome.cjs"),
    "utf8",
  )
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--log-driver",
      "none",
      "--name",
      name,
      "--user",
      "agent",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--security-opt",
      "seccomp=unconfined",
      "--pids-limit",
      "256",
      "--memory",
      "1g",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=384m",
      "-e",
      "HOME=/tmp",
      "--entrypoint",
      "timeout",
      opencodeImage,
      "-k",
      "2",
      "960",
      "node",
      "-e",
      'const { isIPv4 } = require("node:net")\n' +
        publicAddress.toString() +
        "\n" +
        source,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  return websitePipe(child, () => {
    void docker(["rm", "-f", name], undefined, 5000).catch(() => {})
  })
}

export function websitePipe(
  child: import("node:child_process").ChildProcessByStdio<
    import("node:stream").Writable,
    import("node:stream").Readable,
    null
  >,
  destroy: () => void,
): WebsiteBrowser {
  const lines = createInterface({ input: child.stdout })
  let stopped = false
  const close = () => {
    if (stopped) return
    stopped = true
    lines.close()
    child.stdin.end()
    destroy()
  }
  child.on("error", close)
  child.stdin.on("error", close)
  child.on("exit", close)
  let queue = Promise.resolve()
  let seq = 0
  return {
    close,
    closed: () => stopped,
    run(cmd) {
      const id = ++seq
      const operation = queue.then(
        () =>
          new Promise<WebsiteView>((resolve, reject) => {
            if (stopped) return reject(Error())
            const timer = setTimeout(close, 20000)
            function failed() {
              clearTimeout(timer)
              reject(Error())
            }
            lines.once("close", failed)
            lines.once("line", (line) => {
              clearTimeout(timer)
              lines.off("close", failed)
              try {
                const { requestId, ...view } = JSON.parse(line)
                if (requestId !== id) throw Error()
                resolve(view)
              } catch {
                close()
                reject(Error())
              }
            })
            child.stdin.write(JSON.stringify({ ...cmd, requestId: id }) + "\n")
          }),
      )
      queue = operation.then(
        () => {},
        () => {},
      )
      return operation
    },
  }
}
