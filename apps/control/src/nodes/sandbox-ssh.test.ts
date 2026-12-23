import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { leaseLine } from "./node-lease"
import { sandboxDigest } from "./sandbox-grant"
import { reserveNodeSandbox, runNodeSandbox } from "./sandbox-session"
import { sandboxFixture } from "./sandbox-test-support"
import { sshOptions } from "./ssh"
import { docker, leaseKeys, startListener } from "./ssh-test-support"

import { createScratch } from "./supervise-sandbox"

const image = process.env.TEST_NODE_SANDBOX_IMAGE
const integration = test.skipIf(process.env.TEST_NODE_DOCKER !== "1" || !image)
for (const scenario of [
  "idle",
  "revoke",
  "disconnect",
  "lost receipt",
] as const)
  integration(
    `sandbox SSH removes the isolated scratch volume on ${scenario}`,
    async () => {
      const { db, login, plan } = sandboxFixture(image)
      const input =
        scenario === "idle"
          ? { ...plan.input, text: "é".repeat(4096) }
          : undefined
      const idleMs = scenario === "idle" ? plan.idleMs : 60000
      const grant = reserveNodeSandbox(
        db,
        login,
        { ...plan, input, idleMs, profile: input ? "locked" : "code" },
        ["east"],
      )
      const digest = sandboxDigest(grant)
      const generation = grant.assignment.generation
      const find = () =>
        docker(
          "ps",
          "-aq",
          "--no-trunc",
          "--filter",
          `label=open-bot-sandbox-lease=${generation}`,
        )
      const volumeOf = (id: string) =>
        docker(
          "inspect",
          "-f",
          '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Name}}{{end}}{{end}}',
          id,
        )
      const dir = mkdtempSync(join(homedir(), ".ob-sandbox-"))
      const cancel = new AbortController()
      let session: ReturnType<typeof runNodeSandbox> | undefined
      let close: (() => Promise<void>) | undefined
      try {
        leaseKeys(dir, "sandbox", grant, digest)
        const { peer, disconnect } = await startListener(dir)
        close = disconnect
        const options = [
          "/usr/bin/ssh",
          ...sshOptions(peer),
          `ob-sandbox-v1 ${digest}`,
        ]
        let volume: string
        if (scenario === "disconnect") {
          const client = Bun.spawn(options, {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "ignore",
            timeout: 20000,
          })
          try {
            const reader = client.stdout.getReader()
            for (const phase of ["start", "starting"]) {
              const [question, nonce] = (await leaseLine(reader)).split(" ")
              expect(question).toBe(phase)
              await client.stdin.write(`allow ${nonce}\n`)
              await client.stdin.flush()
            }
            expect(await leaseLine(reader)).toStartWith("starting ")
            volume = volumeOf(find())
          } finally {
            client.kill("SIGKILL")
            await client.exited
          }
          for (let i = 0; i < 100 && find(); i++) await Bun.sleep(100)
        } else {
          let ready = true
          const approval = {
            ...login,
            peer,
            digest,
            current: (node: string) => ready && node === "east",
            input,
          }
          const launch = () =>
            runNodeSandbox(db, grant, approval, cancel.signal)
          await expect(
            runNodeSandbox(
              db,
              grant,
              { ...approval, input: { ...plan.input, text: "drift" } },
              cancel.signal,
            ),
          ).rejects.toThrow()
          session = launch()
          await expect(launch()).rejects.toThrow()
          const active = () => db.placement.activeByGeneration(generation)
          for (let i = 0; i < 400 && active()?.observed !== "running"; i++)
            await Promise.race([
              session.then(() => {
                throw Error("stopped before ready")
              }),
              Bun.sleep(100),
            ])
          expect(active()?.observed).toBe("running")
          const start = performance.now()
          const id = find()
          volume = volumeOf(id)
          expect(
            docker(
              "inspect",
              "-f",
              "{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}}",
              id,
            ),
          ).toBe("none true sandbox")
          if (input)
            expect(docker("exec", id, "cat", "/workspace/input.txt")).toBe(
              input.text.trim(),
            )
          if (scenario === "lost receipt") {
            // The node notices approval file drift and exits after removing
            // resources, without issuing a receipt to the controller.
            chmodSync(join(dir, "sandbox.json"), 0o400)
            await expect(session).rejects.toThrow()
            expect(active()?.desired).toBe("stopped")
            await expect(launch()).rejects.toThrow()
            expect(() =>
              reserveNodeSandbox(db, login, plan, ["east"]),
            ).toThrow()
          } else {
            if (scenario === "revoke") ready = false
            expect(await session).toEqual({ wasRunning: true })
            const elapsed = performance.now() - start
            if (scenario === "idle")
              expect(elapsed).toBeGreaterThanOrEqual(idleMs - 200)
            expect(elapsed).toBeLessThan(15000)
            expect(active()).toBeFalsy()
          }
        }
        expect(volume).toMatch(/^[a-f0-9]{64}$/)
        expect(find()).toBe("")
        expect(docker("volume", "ls", "-q", "--filter", `name=${volume}`)).toBe(
          "",
        )
        expect(
          await Bun.spawn(options, {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            timeout: 5000,
          }).exited,
        ).not.toBe(0)
      } finally {
        cancel.abort()
        await session?.catch(() => {})
        await close?.()
        const remaining = find()
        if (remaining) docker("rm", "-f", "-v", remaining)
        rmSync(dir, { recursive: true, force: true })
        db.close()
      }
    },
    120000,
  )

integration(
  "a lost Docker create reply removes only this attempt and still fails the lease",
  async () => {
    let id = ""
    let volume = ""
    try {
      await expect(
        createScratch((label) => {
          if (!image) throw Error("missing image")
          id = docker(
            "create",
            "--pull=never",
            "--network=none",
            "--label",
            label,
            "--volume",
            "/workspace",
            image,
          )
          volume = docker(
            "inspect",
            "-f",
            '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Name}}{{end}}{{end}}',
            id,
          )
          throw Error("lost reply")
        }),
      ).rejects.toThrow()
      expect(id).toMatch(/^[a-f0-9]{64}$/)
      expect(volume).toMatch(/^[a-f0-9]{64}$/)
      expect(docker("ps", "-aq", "--filter", `id=${id}`)).toBe("")
      expect(docker("volume", "ls", "-q", "--filter", `name=${volume}`)).toBe(
        "",
      )
    } finally {
      if (id && docker("ps", "-aq", "--filter", `id=${id}`))
        docker("rm", "-f", "-v", id)
    }
  },
  120000,
)
