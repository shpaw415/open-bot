import { expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { emptyAppliedLog } from "@open-bot/db"
import { buildReact, mount } from "../../../../packages/plugin-build/src"
import { serveDesktopFleet } from "../../../../scripts/serve-desktop-fleet"
import { sha256 } from "../passwords"
import { PLUGIN_UI_FILE_NAME } from "../plugin-artifact"
import { reactReceipt } from "../plugin-react"
import { account, personalMemory } from "./event-test-support"
import { fleetFixture } from "./fixture.test-support"
import { installPage, reactPageManifest } from "./page-test-support"
import { binding } from "./protocol"
import { desktopReadGateway } from "./read-gateway"
import {
  desktopEntry,
  docker,
  type NodeFixture,
  startNode,
} from "./ssh-test-support"

function attachments(owner: string) {
  const content = `test upload ${owner} 🌍\n`.repeat(6000)
  return [
    {
      filename: "notes.txt",
      mime: "text/plain",
      size: Buffer.byteLength(content),
      sha256: sha256(content),
    },
    ...(owner === "alice"
      ? [
          {
            filename: "after.txt",
            mime: "text/plain",
            size: 5,
            sha256: sha256("after"),
          },
        ]
      : []),
  ]
}

// Compile the trusted test source with the published builder. Only its
// completed document crosses the disposable agent's existing page route.
function reactReport(owner: string) {
  const content = `import { useState } from "react"
    import { createRoot } from "react-dom/client"
    function Report() {
      const [message, set] = useState("Ready")
      return <><p>Report for ${owner}</p><button onClick={() => set("${owner} clicked")}>Count</button><output>{message}</output></>
    }
    createRoot(document.getElementById("root")).render(<Report />)`
  const html = buildReact(
    [
      { source: "ui/index.html", content: mount, exec: false },
      { source: "ui/main.tsx", content, exec: false },
    ],
    "ui/index.html",
  )
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1]
  if (!script) throw Error("Missing compiled module")
  const receipt = reactReceipt(reactPageManifest, [
    {
      name: "server.ts",
      content: 'export default () => new Response(Bun.file("ui.html"))',
      exec: false,
    },
    { name: PLUGIN_UI_FILE_NAME, content: html, exec: false },
  ])
  const { runtimeDigest, server, revision } = receipt
  return {
    html,
    receipt,
    approval: {
      react: { runtimeDigest, server, revision },
      sha256: sha256(html),
      scriptSha256: sha256(script),
    },
  }
}

const cases = {
  react:
    "installed React apps run their approved bundles and retire on receipt changes",
  interactive:
    "interactive apps execute only their own pinned script and lose state on hide",
  review:
    "live operator review binds first drafts and follow-ups to exact text on a confirmed login",
  api: "the read gateway CLI serves two approved logins, isolates withdrawal and stops on inventory replacement",
  followups:
    "operator follow-ups stay on the original login and require a confirmed send",
  dashboard:
    "the dashboard keeps two browser sessions on their approved desktops and clears a switched login",
  chat: "one approved turn per login reaches only the assigned desktop",
  desktop:
    "interactive Linux desktops render and accept input only for their assigned login",
  apps: "installed reports stay sandboxed on their assigned desktops",
  // Keep service-fixture.py and verify-fleet-browser.cjs in sync. Bob gets
  // one receipt, loses the next acknowledgement and cannot resume on reload.
  // Alice's monitored display stays connected across both reviews.
  workspaceReview:
    "workspace live review isolates chat from an active monitored screen",
  workspace:
    "one workspace serves a held screen and an independent approved chat concurrently",
}

for (const [mode, description] of Object.entries(cases)) {
  const interactive = mode === "interactive" || mode === "react"
  const workspace = mode === "workspace" || mode === "workspaceReview"
  const liveReview = mode === "review" || mode === "workspaceReview"
  const viewerMode = mode === "desktop" || workspace
  test.skipIf(
    process.env.TEST_NODE_DOCKER !== "1" ||
      ((viewerMode || interactive) &&
        (!process.env.TEST_NODE_SCREEN_IMAGE ||
          !process.env.TEST_NODE_AGENT_IMAGE)) ||
      (mode !== "api" && process.env.TEST_FLEET_BROWSER !== "1"),
  )(
    description,
    async () => {
      const browser = mode !== "api"
      const apps = mode === "apps" || interactive || viewerMode
      const dir = mkdtempSync(join(tmpdir(), "ob-gateway-"))
      const database = join(dir, "control.sqlite")
      const path = join(dir, "nodes.json")
      const access = join(dir, "access.json")
      const { db, store, placement, second, close } = fleetFixture(database)
      const hosts: NodeFixture[] = []
      try {
        const viewer = join(dir, "viewer")
        if (viewerMode) {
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
          // Cover node setup and the 85-second exercise on a busy Docker host.
          const login = account(db, owner, owner, 120_000)
          personalMemory(db, owner, `fixture-root${owner}`, `fixture${owner}`)
          const socket = join(dir, owner)
          const withScreen =
            mode === "desktop" || (workspace && owner === "alice")
          const withTurn =
            mode === "chat" ||
            mode === "review" ||
            mode === "followups" ||
            (workspace && owner === "bob")
          if (withScreen) {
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
            mode === "followups" || liveReview || interactive
              ? `${mode}:${owner}`
              : browser
                ? `dashboard:${owner}`
                : owner,
            undefined,
            withScreen ? socket : undefined,
          )
          hosts.push(host)
          const entry = desktopEntry(row, host)
          if (withScreen)
            Object.assign(entry.grants[0].services, {
              hold: join(host.dir, "hold"),
            })
          if (mode === "followups")
            Object.assign(entry.grants[0].services, {
              uploads: join(host.dir, "uploads"),
            })
          const withApp =
            mode === "apps" || interactive || (viewerMode && owner === "alice")
          const bundle = mode === "react" ? reactReport(owner) : undefined
          const script = `document.querySelector("button").onclick=()=>document.querySelector("output").textContent="${owner} clicked"`
          const report = `<!doctype html><p>Report for ${owner}</p><script>document.body.textContent='unsafe'</script>`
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
                    ...installPage(
                      db,
                      bundle ? reactPageManifest : undefined,
                      "report",
                      owner,
                    ),
                    ...(bundle?.approval ??
                      (interactive
                        ? {
                            sha256: sha256(
                              `${report}<button>Count</button><output>Ready</output><script>${script}</script>`,
                            ),
                            scriptSha256: sha256(script),
                          }
                        : { sha256: sha256(report) })),
                  },
                }
              : {}),
            ...(withScreen
              ? {
                  screen: {
                    id: crypto.randomUUID().replaceAll("-", ""),
                    thread: "ses_demo",
                    display: 2,
                  },
                }
              : {}),
            ...(withTurn && liveReview ? { liveReview: true } : {}),
            ...(withTurn
              ? {
                  turn: {
                    id: crypto.randomUUID().replaceAll("-", ""),
                    thread: "ses_demo",
                    providerID: "fixture",
                    modelID: "chat",
                    ...(liveReview && (workspace || owner === "alice")
                      ? { reviewFirst: true }
                      : {
                          textHash: sha256(
                            JSON.stringify(`Bonjour ${owner} 🌍`),
                          ),
                        }),
                    ...(mode === "followups" && owner === "bob"
                      ? { attachments: attachments(owner) }
                      : {}),
                  },
                }
              : {}),
          })
          store.started(row.node, row.generation)
          docker("start", host.memory, host.agent, host.screen)
          if (bundle) {
            db.setInstalledPluginApplied(owner, "report", {
              ...emptyAppliedLog(),
              reactUi: bundle.receipt,
            })
            const write = Bun.spawnSync(
              [
                "/usr/bin/docker",
                "--host=unix:///var/run/docker.sock",
                "exec",
                "-i",
                host.agent,
                "/usr/bin/python3",
                "-IS",
                "-c",
                "import sys; open('/home/agent/workspace/report.html','xb').write(sys.stdin.buffer.read())",
              ],
              { stdin: Buffer.from(bundle.html), timeout: 15000 },
            )
            expect(write.exitCode).toBe(0)
          }
        }
        const marker = "/home/agent/.open-bot/vnc/ses_demo.hold"
        const aliceExec = (...args: string[]) =>
          docker("exec", hosts[0].agent, ...args)
        if (mode === "desktop") {
          // A symlink to an empty file is not an exclusive hold. No login
          // should be spent when one of the two initial probes fails.
          aliceExec("mv", marker, `${marker}.real`)
          aliceExec("ln", "-s", `${marker}.real`, marker)
          let claimed = false
          await expect(
            desktopReadGateway(
              db,
              nodes,
              approvals,
              () => true,
              { script: "", style: "" },
              {
                apps: true,
                monitorHolds: true,
                viewer: {
                  files: new Map([["vnc.html", new Uint8Array()]]),
                  claim: () => {
                    claimed = true
                  },
                },
              },
            ),
          ).rejects.toThrow()
          expect(claimed).toBeFalse()
          aliceExec("mv", "-f", `${marker}.real`, marker)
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
        const ready = Promise.withResolvers<string>()
        let transcript = ""
        let decisions = 0
        const terminal = liveReview
          ? new Bun.Terminal({
              data(tty, bytes) {
                transcript += new TextDecoder()
                  .decode(bytes)
                  .replaceAll("\r", "")
                const port = transcript.match(/^\{"port":\d+\}\n/)
                if (port) ready.resolve(port[0])
                const commands = [
                  ...transcript.matchAll(/type (approve [a-f0-9]{12})\n/g),
                ]
                const decision = commands[decisions]
                if (decision) {
                  decisions++
                  tty.write(
                    !workspace && decisions === 2
                      ? "decline\n"
                      : `${decision[1]}\n`,
                  )
                }
              },
              exit() {
                ready.resolve("")
              },
            })
          : undefined
        let command = "--dashboard"
        if (workspace) command = "--workspace"
        else if (viewerMode) command = "--desktop"
        else if (mode === "chat" || liveReview || mode === "followups")
          command = "--chat"
        // Exercise the startup gate in the mixed browser session. The second
        // identity is synthetic because these SSH endpoints share one daemon.
        const separateHosts = mode === "workspaceReview"
        if (separateHosts) {
          hosts[1].authorize("key", true)
          // Close the review terminal during inspection. Omit app grants so
          // no earlier app readiness check can mask a late cancellation.
          const stop = new AbortController()
          const trial = join(dir, "review.json")
          writeFileSync(
            trial,
            JSON.stringify(approvals.map(({ app: _app, ...login }) => login)),
            { mode: 0o600 },
          )
          const opening = serveDesktopFleet(
            [database, path, trial],
            { script: "", style: "" },
            {
              separateHosts,
              workspace,
              viewer,
              monitorHolds: true,
              review: async () => false,
              reviewSignal: stop.signal,
            },
          )
          stop.abort()
          await expect(opening).rejects.toThrow()
          expect(
            readdirSync(dir).filter((name) => name.startsWith(".fleet-")),
          ).toBeEmpty()
        }
        const child = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            cli,
            ...(separateHosts ? ["--separate-hosts"] : []),
            ...(browser ? [command] : []),
            ...(viewerMode ? [viewer, "--monitor-holds"] : []),
            ...(liveReview ? ["--review"] : []),
            ...(mode === "followups" ? ["--followups"] : []),
            ...(apps ? [interactive ? "--interactive-apps" : "--apps"] : []),
            database,
            path,
            access,
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
            terminal,
            timeout: 70000,
          },
        )
        try {
          const reader = child.stdout?.getReader()
          const output = terminal
            ? await ready.promise
            : new TextDecoder().decode((await reader.read()).value)
          expect(output).toMatch(/^\{"port":\d+\}\n$/)
          const origin = `http://127.0.0.1:${JSON.parse(output).port}`
          if (browser) {
            const page = (owner: string) =>
              fetch(origin, {
                headers: {
                  cookie: `ob_session=${owner}`,
                  "sec-fetch-site": "none",
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                },
              })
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
                stdout: "pipe",
                stderr: "inherit",
                timeout: 60000,
              },
            )
            try {
              if (mode === "followups") {
                // The operator acts only after the browser has read both replies.
                const progress = check.stdout.getReader()
                const result = await progress.read()
                expect(new TextDecoder().decode(result.value).trim()).toBe(
                  "review",
                )
                const ids = approvals.map(
                  ({ digest, tokenHash, revision, turn }, index) => {
                    if (!turn) throw Error("Missing initial turn")
                    const id = crypto.randomUUID().replaceAll("-", "")
                    const owner = index ? "bob" : "alice"
                    const textHash = sha256(JSON.stringify(""))
                    writeFileSync(
                      join(dir, `.fleet-next-${turn.id}`),
                      JSON.stringify({
                        digest,
                        tokenHash,
                        revision,
                        previousId: turn.id,
                        turn: {
                          ...turn,
                          id,
                          textHash,
                          attachments: attachments(owner),
                        },
                      }),
                      { mode: 0o600 },
                    )
                    return id
                  },
                )
                child.kill("SIGUSR2")
                expect(await check.exited).toBe(0)
                expect(
                  ids.map((id) => existsSync(join(dir, `.fleet-turn-${id}`))),
                ).toEqual([true, false])
                // Every follow-up file stays part of its owner's live authority.
                const first = approvals[0].turn
                if (!first) throw Error("Missing initial turn")
                rmSync(join(dir, `.fleet-next-${first.id}`))
                expect((await page("alice")).status).toBe(403)
                expect((await page("bob")).status).toBe(200)
              } else {
                if (mode === "desktop") {
                  const result = await check.stdout.getReader().read()
                  expect(new TextDecoder().decode(result.value).trim()).toBe(
                    "release",
                  )
                  aliceExec("rm", marker)
                }
                expect(await check.exited).toBe(0)
                if (workspace) {
                  // With the viewer closed, replace the hold atomically with
                  // another empty file. The old login must stay retired.
                  expect((await page("alice")).status).toBe(200)
                  aliceExec("touch", `${marker}.new`)
                  aliceExec("mv", "-f", `${marker}.new`, marker)
                  await expect
                    .poll(async () => (await page("alice")).status, {
                      timeout: 5000,
                    })
                    .toBe(403)
                  aliceExec("touch", marker)
                  expect((await page("alice")).status).toBe(403)
                  const html = await (await page("bob")).text()
                  const key =
                    html.match(/name="ob-fleet" content="([^"]+)"/)?.[1] ?? ""
                  const sessions = await fetch(
                    `${origin}/fleet/conversations`,
                    {
                      method: "POST",
                      headers: {
                        cookie: "ob_session=bob",
                        origin,
                        "sec-fetch-site": "same-origin",
                        "x-ob-fleet": key,
                      },
                    },
                  )
                  expect(await sessions.json()).toEqual([
                    { id: "ses_demo", title: "bob" },
                  ])
                }
              }
            } finally {
              if (check.exitCode === null) check.kill()
              await check.exited
            }
            if (mode === "apps" || interactive) {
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
              expect(body).not.toContain("scriptSha256")
              expect(body).not.toContain("runtimeDigest")
              expect((await post("/fleet/send")).status).toBe(403)
              expect((await post("/fleet/screen")).status).toBe(403)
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
              if (mode === "react") {
                const receipt = db.installedPlugin("alice", "report")?.applied
                  .reactUi
                if (!receipt) throw Error("missing React receipt")
                db.setInstalledPluginApplied("alice", "report", {
                  ...emptyAppliedLog(),
                  reactUi: { ...receipt, server: sha256("replacement") },
                })
              } else {
                db.setInstalledPluginEnabled("alice", "report", false)
                db.setInstalledPluginEnabled("alice", "report", true)
              }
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
          if (terminal) {
            const receipts = readdirSync(dir).filter((name) =>
              name.startsWith(".fleet-turn-"),
            )
            expect(receipts).toHaveLength(workspace ? 3 : 4)
            for (const name of receipts) {
              expect(name).toMatch(/^\.fleet-turn-[a-f0-9]{32}$/)
              expect(statSync(join(dir, name)).size).toBe(0)
            }
            for (const { turn } of approvals)
              if (turn) expect(receipts).toContain(`.fleet-turn-${turn.id}`)
            expect(decisions).toBe(workspace ? 2 : 3)
            const author = workspace ? "bob" : "alice"
            expect(transcript).toContain(`Bonjour ${author}`)
            expect(transcript).toContain(`"owner":"${author}"`)
            expect(transcript).not.toContain(
              workspace ? '"owner":"alice"' : '"owner":"bob"',
            )
            expect(transcript).toContain("Merci")
            for (const approval of approvals)
              expect(transcript).not.toContain(approval.tokenHash)
          } else {
            expect((await reader.read()).done).toBe(true)
            expect(await new Response(child.stderr).text()).toBe("")
          }
          expect(store.active()).toEqual(before)
        } finally {
          terminal?.close()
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
}
