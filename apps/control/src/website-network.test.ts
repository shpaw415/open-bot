import { expect, spyOn, test } from "bun:test"
import { docker } from "./shell"
import { startWebsiteBrowser, type WebsiteBrowser } from "./website-browser"

test.skipIf(process.env.TEST_LOGIN_DOCKER !== "1")(
  "private Chrome has no network and shares only the disposable exit socket volume",
  async () => {
    // Pin the launcher's random name for this call only. Never enumerate or
    // operate on another request's containers, even on a shared Docker host.
    const id = crypto.randomUUID()
    const name = `ob-login-${id}`
    const proxy = `${name}-egress`
    const host = `${id}.invalid`
    const previous = process.env.OPEN_BOT_PRIVATE_LOGIN
    process.env.OPEN_BOT_PRIVATE_LOGIN = "1"
    let browser: WebsiteBrowser | undefined
    let volume: string | undefined
    const containers = () =>
      docker(["ps", "-aq", "--filter", `name=^/${name}(-egress)?$`])
    try {
      const uuid = spyOn(crypto, "randomUUID").mockReturnValueOnce(id)
      try {
        browser = startWebsiteBrowser()
      } finally {
        uuid.mockRestore()
      }
      const result = await browser.run({
        action: "discover",
        origin: `https://${host}`,
        path: "/",
      })
      expect(result.unavailable).toBe(true)
      expect(result.image).toBeUndefined()
      expect(browser.closed?.()).toBe(false)

      const [chrome, exit] = JSON.parse(
        await docker(["inspect", "--type", "container", name, proxy]),
      )
      expect((await containers()).trim().split("\n")).toHaveLength(2)
      expect(chrome.HostConfig.NetworkMode).toBe("none")
      expect(chrome.Config.User).toBe("agent")
      expect(chrome.HostConfig.Tmpfs["/tmp"]).toContain("nosuid")
      expect(chrome.Config.Env).toContain(
        "OB_WEBSITE_PROXY=/run/ob-egress/proxy.sock",
      )
      expect(exit.Config.Env).toContain(`OB_WEBSITE_HOST=${host}`)
      for (const container of [chrome, exit]) {
        expect(container.State.Running).toBe(true)
        expect(container.HostConfig.ReadonlyRootfs).toBe(true)
        expect(container.HostConfig.LogConfig.Type).toBe("none")
        expect(container.HostConfig.PublishAllPorts).toBe(false)
        expect(Object.keys(container.HostConfig.PortBindings ?? {})).toEqual([])
        expect(container.Mounts).toHaveLength(1)
        expect(container.Mounts[0]).toMatchObject({
          Type: "volume",
          Destination: "/run/ob-egress",
        })
      }
      volume = exit.Mounts[0].Name
      expect(volume).toBeTruthy()
      expect(exit.Mounts[0].RW).toBe(true)
      expect(chrome.Mounts[0].RW).toBe(false)
      expect(chrome.Mounts[0].Name).toBe(exit.Mounts[0].Name)
      await docker(["exec", name, "test", "-S", "/run/ob-egress/proxy.sock"])
    } finally {
      if (previous === undefined) delete process.env.OPEN_BOT_PRIVATE_LOGIN
      else process.env.OPEN_BOT_PRIVATE_LOGIN = previous
      browser?.close()
    }
    const deadline = Date.now() + 12000
    while (Date.now() < deadline && (await containers()).trim())
      await Bun.sleep(150)
    expect((await containers()).trim()).toBe("")
    expect(
      (
        await docker(["volume", "ls", "-q", "--filter", `name=^${volume}$`])
      ).trim(),
    ).toBe("")
  },
  50000,
)
