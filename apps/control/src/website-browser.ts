import { spawn } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { opencodeImage } from "./env"
import { publicAddress } from "./secret-requests"
import { docker } from "./shell"

export type WebsiteView = {
  // Bounded evidence from the built-in guide, consumed only by control.
  loginChange?: "form" | "location" | "unmapped"
  correctionStage?: "username" | "credentials" | "password" | "code"
  error?: string
  reason?:
    | "identifier"
    | "different_account"
    | "password"
    | "credentials"
    | "invalid_code"
    | "expired_code"
    | "locked"
    | "limited"
    | "recovery"
    | "denied"
    | "unknown"
    | "changed"
    | "correction_changed"
    | "challenge"
    | "steam_guard"
    | "ai_password"
    | "ai_challenge"
    | "account_picker"
    | "destination"
    | "timeout"
    | "unavailable"
    | "closed"
    | "isolation"
  manualSafe?: boolean
  generation?: string
  editorValues?: { username?: string; password?: string; code?: string }
  identity?: string
  ambiguous?: boolean
  entries?: { handle: string; label: "sign_in" | "facebook" }[]
  identifier?:
    | "email"
    | "phone"
    | "email_or_phone"
    | "email_or_username"
    | "username"
  recipient?: string
  external?: boolean
  restored?: boolean
  phase?:
    | "checking"
    | "username"
    | "credentials"
    | "password"
    | "code"
    | "device"
    | "aiEntry"
    | "aiEmail"
    | "aiCode"
    | "aiInbox"
    | "accountPicker"
    | "persistence"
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
  if (process.env.OPEN_BOT_PRIVATE_LOGIN === "0") return launch(name)
  // Defer until the trusted discovery command supplies its exact origin.
  // The sidecar has its own disposable volume, no host bind or published port.
  const proxy = name + "-egress"
  let closed = false
  let starting: Promise<WebsiteBrowser> | undefined
  let active: WebsiteBrowser | undefined
  const stop = () =>
    docker(["rm", "-f", "-v", proxy], undefined, 5000).catch(() => {})
  async function start(origin: unknown) {
    if (
      typeof origin !== "string" ||
      !/^https:\/\/[a-z0-9.-]+$/.test(origin) ||
      new URL(origin).origin !== origin
    )
      throw Error()
    const script = readFileSync(
      join(import.meta.dir, "website-egress.cjs"),
      "utf8",
    )
    try {
      await docker(
        [
          "run",
          "--rm",
          "-d",
          "--name",
          proxy,
          "--log-driver",
          "none",
          "--read-only",
          "--cap-drop",
          "ALL",
          "--security-opt",
          "no-new-privileges",
          "--memory",
          "128m",
          "--pids-limit",
          "48",
          "-v",
          "/run/ob-egress",
          "-e",
          "OB_WEBSITE_HOST=" + new URL(origin).hostname,
          "--entrypoint",
          "timeout",
          opencodeImage,
          "-k",
          "2",
          "965",
          "node",
          "-e",
          'const {isIPv4}=require("node:net")\n' +
            publicAddress.toString() +
            "\n" +
            script,
        ],
        undefined,
        10000,
      )
      if (closed) throw Error()
      active = launch(name, proxy, () => void stop())
      return active
    } catch {
      closed = true
      void stop()
      throw Error("Private browser unavailable")
    }
  }
  return {
    run(cmd) {
      if (closed) return Promise.reject(Error())
      starting ??= start(cmd.origin)
      return starting.then((browser) => {
        if (closed) throw Error()
        return browser.run(cmd)
      })
    },
    closed: () => closed || !!active?.closed?.(),
    close() {
      closed = true
      active?.close()
    },
  }
}

function launch(
  name: string,
  proxy?: string,
  cleanup?: () => void,
): WebsiteBrowser {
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
      ...(proxy
        ? [
            "--network",
            "none",
            "--volumes-from",
            proxy + ":ro",
            "-e",
            "OB_WEBSITE_PROXY=/run/ob-egress/proxy.sock",
          ]
        : []),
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
    void docker(["rm", "-f", "-v", name], undefined, 5000)
      .catch(() => {})
      .finally(cleanup)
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
  const privateLogin = process.env.OPEN_BOT_PRIVATE_LOGIN !== "0"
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
            child.stdin.write(
              JSON.stringify({
                ...cmd,
                ...(privateLogin ? { privateLogin: true } : {}),
                requestId: id,
              }) + "\n",
            )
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
