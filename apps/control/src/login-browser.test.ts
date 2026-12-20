import { expect, test } from "bun:test"
import { names, opencodeImage } from "./env"
import { startLoginBrowser } from "./login-browser"
import { docker } from "./shell"

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "a sign-in browser reaches the CLI loopback and streams a private display",
  async () => {
    const user = crypto.randomUUID()
    const n = names(user)
    await docker(["network", "create", n.network])
    try {
      await docker([
        "run",
        "-d",
        "--rm",
        "--network",
        n.network,
        "--name",
        n.opencode,
        "--entrypoint",
        "python3",
        opencodeImage,
        "-u",
        "-m",
        "http.server",
        "1455",
        "--bind",
        "127.0.0.1",
      ])
      const view = await startLoginBrowser(
        user,
        "http://localhost:1455/callback?code=fixture",
      )
      try {
        const greeting = (target: string) =>
          new Promise<string>((resolve, reject) => {
            const socket = new WebSocket(target)
            socket.binaryType = "arraybuffer"
            socket.onmessage = (event) => {
              resolve(new TextDecoder().decode(event.data))
              socket.close()
            }
            socket.onerror = () => reject(new Error("viewer failed"))
            socket.onclose = () => reject(new Error("viewer closed"))
          })
        await expect(
          greeting(view.target.replace(/token=.*/, "token=wrong")),
        ).rejects.toThrow()
        expect(await greeting(view.target)).toStartWith("RFB ")
        const cliFiles = await docker(["exec", n.opencode, "ls", "/tmp"])
        expect(cliFiles).not.toContain("login.auth")
        for (let i = 0; i < 40; i++) {
          const result = await Bun.$`docker logs ${n.opencode}`.quiet()
          if (result.stderr.toString().includes("GET /callback?code=fixture"))
            return
          await Bun.sleep(250)
        }
        throw new Error("no callback")
      } finally {
        await view.close()
        const peers = await docker([
          "network",
          "inspect",
          "-f",
          "{{len .Containers}}",
          n.network,
        ])
        expect(peers.trim()).toBe("1")
      }
    } finally {
      await docker(["rm", "-f", n.opencode]).catch(() => {})
      await docker(["network", "rm", n.network])
    }
  },
  60000,
)
