import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { opencodeImage } from "./env"
import { publicAddress } from "./secret-requests"
import { docker } from "./shell"

export type WebsiteView = {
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
      "900",
      "node",
      "-e",
      'const { isIPv4 } = require("node:net")\n' +
        publicAddress.toString() +
        "\n" +
        source,
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  )
  const lines = createInterface({ input: child.stdout })
  let stopped = false
  const close = () => {
    if (stopped) return
    stopped = true
    lines.close()
    child.stdin.end()
    void docker(["rm", "-f", name], undefined, 5000).catch(() => {})
  }
  child.on("error", close)
  child.stdin.on("error", close)
  child.on("exit", close)
  return {
    close,
    closed: () => stopped,
    run(cmd) {
      if (stopped) return Promise.reject(Error())
      return new Promise((resolve, reject) => {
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
            resolve(JSON.parse(line))
          } catch {
            reject(Error())
          }
        })
        child.stdin.write(JSON.stringify(cmd) + "\n")
      })
    },
  }
}
