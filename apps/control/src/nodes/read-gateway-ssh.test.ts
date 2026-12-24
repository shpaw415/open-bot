import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sha256 } from "../passwords"
import { account, personalMemory } from "./event-test-support"
import { fleetFixture } from "./fixture.test-support"
import { installPage } from "./page-test-support"
import { binding } from "./protocol"
import { desktopReadGateway } from "./read-gateway"
import {
  desktopEntry,
  docker,
  type NodeFixture,
  startNode,
} from "./ssh-test-support"

for (const mode of ["api", "dashboard", "chat", "desktop", "apps"])
  test.skipIf(
    process.env.TEST_NODE_DOCKER !== "1" ||
      (mode === "desktop" &&
        (!process.env.TEST_NODE_SCREEN_IMAGE ||
          !process.env.TEST_NODE_AGENT_IMAGE)) ||
      (mode !== "api" && process.env.TEST_FLEET_BROWSER !== "1"),
  )(
    mode === "apps"
      ? "installed reports stay sandboxed on their assigned desktops"
      : mode === "desktop"
        ? "interactive Linux desktops render and accept input only for their assigned login"
        : mode === "chat"
          ? "one approved turn per login reaches only the assigned desktop"
          : mode === "dashboard"
            ? "the dashboard keeps two browser sessions on their approved desktops and clears a switched login"
            : "the read gateway CLI serves two approved logins, isolates withdrawal and stops on inventory replacement",
    async () => {
      const browser = mode !== "api"
      const apps = mode === "apps" || mode === "desktop"
      const dir = mkdtempSync(join(tmpdir(), "ob-gateway-"))
      const database = join(dir, "control.sqlite")
      const path = join(dir, "nodes.json")
      const access = join(dir, "access.json")
      const { db, store, placement, second, close } = fleetFixture(database)
      const hosts: NodeFixture[] = []
      try {
        const viewer = join(dir, "viewer")
        if (mode === "desktop") {
          const image = process.env.TEST_NODE_SCREEN_IMAGE ?? ""
          if (!/^sha256:[a-f0-9]{64}$/.test(image))
            throw Error("Use a pinned screen image ID")
          const source = docker(
            "create",
            "--pull=never",
            "--network=none",
            image,
          )
          try {
            docker("cp", `${source}:/usr/share/novnc`, viewer)
          } finally {
            docker("rm", source)
          }
        }
        const nodes = []
        const approvals = []
        for (const row of [placement, second]) {
          const { owner } = row
          const login = account(db, owner)
          personalMemory(db, owner, `fixture-root${owner}`, `fixture${owner}`)
          const socket = join(dir, owner)
          if (mode === "desktop") {
            mkdirSync(socket)
            chmodSync(socket, 0o1777)
            db.upsertThreadScreen({
              userId: owner,
              sessionId: "ses_demo",
              display: 2,
              rfbPort: 5902,
              lastActiveAt: Date.now(),
            })
          }
          const host = await startNode(
            row,
            browser ? `dashboard:${owner}` : owner,
            undefined,
            mode === "desktop" ? socket : undefined,
          )
          hosts.push(host)
          const entry = desktopEntry(row, host)
          const withApp =
            mode === "apps" || (mode === "desktop" && owner === "alice")
          if (withApp)
            Object.assign(entry.grants[0].services, {
              page: join(host.dir, "page"),
            })
          nodes.push(entry)
          approvals.push({
            digest: binding(row),
            revision: row.revision,
            tokenHash: login.sessionTokenHash,
            expiresAt: login.sessionExpiresAt,
            ...(withApp
              ? {
                  app: {
                    ...installPage(db, undefined, "report", owner),
                    sha256: sha256(
                      `<!doctype html><p>Report for ${owner}</p><script>document.body.textContent='unsafe'</script>`,
                    ),
                  },
                }
              : {}),
            ...(mode === "desktop"
              ? {
                  screen: {
                    id: crypto.randomUUID().replaceAll("-", ""),
                    thread: "ses_demo",
                    display: 2,
                  },
                }
              : {}),
            ...(mode === "chat"
              ? {
                  turn: {
                    id: crypto.randomUUID().replaceAll("-", ""),
                    thread: "ses_demo",
                    providerID: "fixture",
                    modelID: "chat",
                    textHash: sha256(JSON.stringify(`Bonjour ${owner} 🌍`)),
                  },
                }
              : {}),
          })
          store.started(row.node, row.generation)
          docker("start", host.memory, host.agent, host.screen)
        }
        if (mode === "apps") {
          // Bob only has read access. Withdraw his login while Alice waits
          // for the SSH probes. No reservation may be spent on a partial start.
          const bob = account(db, "bob", "temporary")
          let claimed = false
          const pending = desktopReadGateway(
            db,
            nodes,
            [
              {
                ...approvals[0],
                turn: {
                  id: "a".repeat(32),
                  thread: "ses_demo",
                  providerID: "fixture",
                  modelID: "chat",
                  textHash: "b".repeat(64),
                },
              },
              {
                digest: binding(second),
                revision: second.revision,
                tokenHash: bob.sessionTokenHash,
                expiresAt: bob.sessionExpiresAt,
              },
            ],
            () => true,
            { script: "", style: "" },
            {
              apps: true,
              claimTurns: () => {
                claimed = true
              },
            },
          )
          db.deleteSession("temporary")
          await expect(pending).rejects.toThrow()
          expect(claimed).toBe(false)
        }
        account(db, "alice", "other")
        const before = store.active()
        writeFileSync(path, JSON.stringify(nodes), { mode: 0o600 })
        writeFileSync(access, JSON.stringify(approvals), { mode: 0o600 })
        const cli = join(
          import.meta.dir,
          "../../../../scripts/serve-desktop-fleet.ts",
        )
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            cli,
            ...(browser ? [mode === "apps" ? "--dashboard" : `--${mode}`] : []),
            ...(mode === "desktop" ? [viewer] : []),
            ...(apps ? ["--apps"] : []),
            database,
            path,
            access,
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
            timeout: 70000,
          },
        )
        try {
          const reader = child.stdout.getReader()
          const output = new TextDecoder().decode((await reader.read()).value)
          expect(output).toMatch(/^\{"port":\d+\}\n$/)
          const origin = `http://127.0.0.1:${JSON.parse(output).port}`
          if (browser) {
            const check = Bun.spawn(
              [
                "node",
                join(
                  import.meta.dir,
                  "../../../../scripts/verify-fleet-browser.cjs",
                ),
                origin,
                mode,
              ],
              {
                stdout: "inherit",
                stderr: "inherit",
                timeout: 60000,
              },
            )
            expect(await check.exited).toBe(0)
            if (mode === "apps") {
              const cookie = "ob_session=alice"
              const html = await (
                await fetch(origin, {
                  headers: {
                    cookie,
                    "sec-fetch-mode": "navigate",
                    "sec-fetch-dest": "document",
                    "sec-fetch-site": "none",
                  },
                })
              ).text()
              const key =
                html.match(/name="ob-fleet" content="([^"]+)"/)?.[1] ?? ""
              const body = decodeURIComponent(
                html.match(/name="ob-app" content="([^"]+)"/)?.[1] ?? "",
              )
              const post = (path: string, extra: Record<string, string> = {}) =>
                fetch(origin + path, {
                  method: "POST",
                  headers: {
                    cookie,
                    origin,
                    "sec-fetch-site": "same-origin",
                    "content-type": "application/json",
                    "x-ob-fleet": key,
                    ...extra,
                  },
                  body,
                })
              expect((await post("/api/pages/frame")).status).toBe(403)
              expect(
                (await post("/fleet/app", { "x-ob-fleet": "wrong" })).status,
              ).toBe(403)
              expect(
                (await post("/fleet/app", { cookie: "ob_session=bob" })).status,
              ).toBe(403)
              const { frameUrl } = await (await post("/fleet/app")).json()
              expect(frameUrl).toMatch(/^\/api\/pages\/_frame\//)
              const load = (cookie: string) =>
                fetch(origin + frameUrl, {
                  headers: {
                    cookie,
                    "sec-fetch-site": "same-origin",
                    "sec-fetch-dest": "iframe",
                    "sec-fetch-mode": "navigate",
                  },
                })
              const refused = await load("ob_session=bob")
              expect(refused.status).toBe(401)
              expect(
                refused.headers.get("content-security-policy"),
              ).toStartWith("sandbox;")
              expect(await refused.text()).toContain("Select Refresh")
              db.setInstalledPluginEnabled("alice", "report", false)
              db.setInstalledPluginEnabled("alice", "report", true)
              expect((await post("/fleet/session")).status).toBe(403)
              expect((await load(cookie)).status).toBe(403)
            }
          } else {
            const headers = (owner: string) => ({
              origin,
              cookie: `ob_session=${owner}`,
              "content-type": "application/json",
            })
            const history = (owner: string) =>
              fetch(`${origin}/api/opencode/session`, {
                headers: headers(owner),
              })
            async function verify(owner: string) {
              expect(await (await history(owner)).json()).toEqual([
                { id: "ses_demo", title: owner },
              ])
              const response = await fetch(`${origin}/api/companion/context`, {
                method: "POST",
                headers: headers(owner),
                body: JSON.stringify({
                  name: "memory_recall",
                  args: { query: "salut 🌍" },
                }),
              })
              expect(await response.json()).toEqual({
                ok: true,
                memories: [
                  {
                    uri: "viking://user/agent/memories/greeting.md",
                    text: owner,
                  },
                ],
              })
            }
            await Promise.all([verify("alice"), verify("bob")])
            expect((await history("other")).status).toBe(403)
            db.deleteSession("alice")
            expect((await history("alice")).status).toBe(401)
            await verify("bob")
          }
          writeFileSync(path, "[]")
          expect(await child.exited).toBe(0)
          expect((await reader.read()).done).toBe(true)
          expect(await new Response(child.stderr).text()).toBe("")
          expect(store.active()).toEqual(before)
        } finally {
          if (child.exitCode === null) child.kill()
          await child.exited
        }
      } finally {
        close()
        rmSync(dir, { recursive: true, force: true })
        await Promise.all(hosts.map((host) => host.close()))
      }
    },
    85000,
  )
