// Run in its own Bun process. No production DB, secrets, desktop or network sites.
import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  bloodAvailability,
  bloodJob,
  cancelBlood,
  checkPng,
  startBlood,
  stopBlood,
} from "./blood"
import * as docker from "./docker"
import { sha256 } from "./passwords"
import { browserModes } from "./screens"
import { createServer } from "./server"

test.skipIf(process.env.TEST_BLOOD_DOCKER !== "1")(
  "CLI to control to isolated Blood, revocation, contention and cleanup",
  async () => {
    const db = openDatabase(":memory:")
    const user = "test-user"
    db.createUser({
      id: user,
      email: "test@example.org",
      passwordHash: "unused",
      createdAt: 1,
      role: "user",
      disabled: false,
      mustChangePassword: false,
      marketplaceApiKey: null,
    })
    db.ensureDesktop({
      userId: user,
      llmToken: "test-token",
      opencodePassword: "unused",
      vikingKey: "unused",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: Date.now(),
    } as never)
    db.createSession({
      id: "test-dashboard",
      userId: user,
      tokenHash: sha256("test-cookie"),
      expiresAt: Date.now() + 60000,
    })
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        return new URL(req.url).pathname === "/session/ses_root"
          ? Response.json({ id: "ses_root" })
          : new Response("", { status: 404 })
      },
    })
    let held = false
    let listing = ""
    let compatible = true
    const spies = [
      spyOn(docker, "endpoint").mockResolvedValue(upstream.url.origin),
      spyOn(docker, "desktopPhase").mockResolvedValue("running"),
      spyOn(docker, "opencodeExec").mockImplementation(async (_, args) => {
        if (args[0] === "/opt/open-bot/screen-list.sh")
          return { code: 0, stdout: listing, stderr: "" }
        if (args[0] === "/opt/open-bot/browser-v1")
          return { code: compatible ? 0 : 1, stdout: "v1", stderr: "" }
        if (args[3] !== "hold") throw Error("unexpected command")
        return { code: 0, stdout: held ? "held" : "free", stderr: "" }
      }),
    ]
    const server = createServer(db, {} as never, "127.0.0.1", {} as never, {
      port: 0,
    })
    const base = "http://127.0.0.1:" + server.port
    const body = {
      sessionId: "ses_root",
      operation: "text",
      html: "<h1>Example</h1>",
    }
    const original = {
      blood: process.env.OPEN_BOT_BLOOD,
      lazy: process.env.OPEN_BOT_LAZY_SCREENS,
      pin: process.env.OPEN_BOT_BLOOD_IMAGE,
    }
    try {
      process.env.OPEN_BOT_BLOOD = "1"
      if (!original.pin) throw Error("Test requires OPEN_BOT_BLOOD_IMAGE")
      process.env.OPEN_BOT_BLOOD_IMAGE = "latest"
      await startBlood(db)
      expect(bloodAvailability()).toBe("missing_pin")
      process.env.OPEN_BOT_BLOOD_IMAGE = original.pin
      const orphan = Bun.spawnSync([
        "docker",
        "create",
        "--pull=never",
        "--network",
        "none",
        "--label",
        "org.open-bot.blood-owner=" + db.getSetting("blood_runner_owner"),
        original.pin,
        "text",
        "800x600",
      ])
      expect(orphan.exitCode).toBe(0)
      await startBlood(db)
      expect(bloodAvailability()).toBe("ready")
      expect(
        Bun.spawnSync([
          "docker",
          "container",
          "inspect",
          orphan.stdout.toString().trim(),
        ]).exitCode,
      ).not.toBe(0)
      for (const lazy of ["0", "1"])
        for (const blood of ["0", "1"]) {
          process.env.OPEN_BOT_LAZY_SCREENS = lazy
          process.env.OPEN_BOT_BLOOD = blood
          expect(await browserModes(user)).toEqual({
            screens: lazy === "1" ? "lazy" : "eager",
            blood: blood === "1" ? "ready" : "disabled",
          })
        }
      compatible = false
      expect((await browserModes(user)).screens).toBe("incompatible")
      compatible = true
      const dashboard = (path: string) =>
        fetch(base + path, {
          method: "POST",
          headers: {
            cookie: "ob_session=test-cookie",
            origin: base,
            "content-type": "application/json",
          },
          body: JSON.stringify({ sessionId: "ses_root", observe: true }),
        })
      expect((await dashboard("/api/blood")).status).toBe(401)
      const observe = async () =>
        (await dashboard("/api/desktop/screen")).json()
      expect(await observe()).toMatchObject({ path: "" })
      listing = "ses_root 2 0 held"
      expect(await observe()).toMatchObject({
        held: true,
        path: "desktop/view/websockify?token=ses_root",
      })
      listing += "\nses_other 2 0"
      expect(await observe()).toMatchObject({ path: "" })
      expect(db.threadScreens(user)).toHaveLength(0)
      const post = (sessionId: string, token = "test-token") =>
        fetch(base + "/api/blood", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...body, sessionId }),
        })
      expect((await post("ses_root", "invalid")).status).toBe(401)
      expect(await (await post("ses_foreign")).json()).toMatchObject({
        status: "denied",
      })
      held = true
      expect(await (await post("ses_root")).json()).toMatchObject({
        status: "denied",
      })
      held = false
      const html =
        '<a href="https://example.org">Hello</a><script>document.querySelector("a").textContent="Ready"</script>'
      for (const operation of ["screenshot", "text", "markdown", "links"]) {
        const cli = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dir, "../../../images/opencode/ob-blood.ts"),
            "--session",
            "ses_root",
            operation,
            "--viewport",
            "390x844",
          ],
          {
            env: {
              OPEN_BOT_LLM_TOKEN: "test-token",
              OPEN_BOT_CONTROL_URL: base,
            },
            stdin: Buffer.from(html),
            stdout: "pipe",
            stderr: "pipe",
          },
        )
        const [out, err, code] = await Promise.all([
          new Response(cli.stdout).arrayBuffer(),
          new Response(cli.stderr).text(),
          cli.exited,
        ])
        expect(code, err).toBe(0)
        expect(JSON.parse(err)).toMatchObject({
          engine: "blood",
          status: "ok",
          coverage: "offline-draft",
        })
        const bytes = Buffer.from(out)
        if (operation === "screenshot") {
          checkPng(bytes, 390, 844)
          expect(() => checkPng(bytes, 391, 844)).toThrow()
          bytes[50] ^= 1
          expect(() => checkPng(bytes, 390, 844)).toThrow()
        } else expect(bytes.toString()).toContain("Ready")
      }
      const signal = new AbortController().signal
      const gate = Promise.withResolvers<boolean>()
      const blocked = Array.from({ length: 4 }, (_, i) =>
        bloodJob("account" + i, body, signal, () => gate.promise),
      )
      expect(
        (await bloodJob("fifth", body, signal, async () => true)).status,
      ).toBe("quota")
      gate.resolve(false)
      expect(
        (await Promise.all(blocked)).every((r) => r.status === "denied"),
      ).toBe(true)
      const broken = await bloodJob(
        user,
        {
          ...body,
          html: '<p>partial</p><script>throw new Error("private details")</script>',
        },
        signal,
        async () => true,
      )
      expect(broken.status).toBe("page_error")
      expect(JSON.stringify(broken)).not.toContain("private details")
      let calls = 0
      const revoked = await bloodJob(
        user,
        body,
        signal,
        async () => ++calls <= 2,
      )
      expect(revoked.status).toBe("denied")
      expect(revoked).not.toHaveProperty("data")
      const stalled = bloodJob(
        user,
        { ...body, html: "<script>while(true){}</script>" },
        signal,
        async () => true,
      )
      expect(
        (await bloodJob(user, body, signal, async () => true)).status,
      ).toBe("quota")
      await Bun.sleep(280)
      cancelBlood(user)
      expect((await stalled).status).toBe("cancelled")
      expect(
        (
          await bloodJob(
            user,
            { ...body, expect: "missing" },
            signal,
            async () => true,
          )
        ).status,
      ).toBe("incomplete")
      const containers = Bun.spawnSync([
        "docker",
        "ps",
        "-aq",
        "--filter",
        "label=org.open-bot.blood-owner=" + db.getSetting("blood_runner_owner"),
      ])
      expect(containers.exitCode).toBe(0)
      expect(containers.stdout.length).toBe(0)
    } finally {
      await stopBlood()
      await server.stop(true)
      await upstream.stop(true)
      for (const spy of spies) spy.mockRestore()
      for (const [k, v] of [
        ["OPEN_BOT_BLOOD", original.blood],
        ["OPEN_BOT_BLOOD_IMAGE", original.pin],
        ["OPEN_BOT_LAZY_SCREENS", original.lazy],
      ] as const) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      db.close()
    }
  },
  60000,
)
