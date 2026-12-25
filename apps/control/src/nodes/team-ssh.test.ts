import { expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import { serveTeamDashboard } from "../../../../scripts/serve-desktop-fleet"
import { sha256 } from "../passwords"
import { reserveTeamDesktops } from "../team-desktop-placement"
import { projectAccountId } from "../viking-projects"
import type { SharedVikingUpstream } from "../viking-target"
import { account, personalMemory } from "./event-test-support"
import { leaseLine } from "./node-lease"
import { sshOptions } from "./ssh"
import { docker, leaseKeys, startListener } from "./ssh-test-support"
import { readTeamFile } from "./team-file-reader"
import { displayVolume, type TeamGrant, teamDigest } from "./team-grant"
import type { TeamNotes } from "./team-memory"
import { runTeamDesktop } from "./team-session"

test.skipIf(process.env.TEST_NODE_DOCKER !== "1")(
  "Team SSH verifies local mounts, shares only the reviewed project and retires revoked access",
  () => exerciseTeam(),
  120000,
)

test.skipIf(
  process.env.TEST_NODE_VIKING !== "1" || process.env.TEST_NODE_DOCKER !== "1",
)(
  process.env.TEST_FLEET_BROWSER === "1" && process.env.TEST_NODE_AGENT_IMAGE
    ? "supervised Team project files and OpenViking notes stay scoped through SSH, Chrome and revocation"
    : "supervised Team accounts share project notes through real OpenViking until revocation",
  async () => {
    const { withSharedViking } = await import("./storage-viking.test-support")
    await withSharedViking((baseUrl, rootKey) =>
      exerciseTeam({
        baseUrl,
        rootKey,
        deployment: "external",
        authMode: "trusted",
      }),
    )
  },
  180000,
)

async function exerciseTeam(upstream?: SharedVikingUpstream) {
  const db = openDatabase(":memory:")
  const tag = crypto.randomUUID()
  const slug = `test-${tag}`
  const cleanup: (() => void | Promise<void>)[] = []
  const containers: string[] = []
  const volumes: string[] = []
  const sessions: Promise<unknown>[] = []
  const cancel = new AbortController()
  try {
    const image = docker(
      "image",
      "inspect",
      "--format",
      "{{.Id}}",
      "python:3-alpine",
    )
    function volume(name?: string) {
      const args = name ? [name] : []
      const v = docker("volume", "create", "--label", `test=${tag}`, ...args)
      if (
        docker("volume", "inspect", "-f", '{{index .Labels "test"}}', v) !== tag
      )
        throw Error("unexpected fixture volume")
      volumes.push(v)
      return v
    }
    const shared = volume(`ob-proj-${slug}`)
    const privateSlug = `work-${tag}`
    const extra =
      upstream && process.env.TEST_FLEET_BROWSER === "1"
        ? volume(`ob-proj-${privateSlug}`)
        : null
    const agentImage = extra && process.env.TEST_NODE_AGENT_IMAGE
    if (agentImage && !/^sha256:[a-f0-9]{64}$/.test(agentImage))
      throw Error("Use a pinned agent image ID")
    const inventory = [{ projectId: "design", volume: shared, node: "east" }]
    if (extra)
      inventory.push({ projectId: "internal", volume: extra, node: "east" })
    db.setSetting(
      "team_config",
      JSON.stringify({
        mode: "team",
        sharedViking: upstream && {
          enabled: true,
          deployment: "external",
          externalUrl: upstream.baseUrl,
          externalRootKey: upstream.rootKey,
          externalAuthMode: "trusted",
        },
      }),
    )
    db.placement.register({
      id: "east",
      region: "east",
      cpuMillis: 12000,
      memoryMiB: 24576,
      diskMiB: 2000,
      kinds: ["desktop"],
      volumeSlots: 10,
    })
    const owners = ["writer", "viewer", "lost", ...(agentImage ? ["late"] : [])]
    db.placement.quota("desktop", owners.length, 1)
    db.createVikingProject({
      id: "design",
      slug,
      name: "Project",
      description: "",
      accountId: projectAccountId(slug),
      visibility: "restricted",
      createdBy: null,
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
    })
    if (extra)
      db.createVikingProject({
        id: "internal",
        slug: privateSlug,
        name: "Internal",
        description: "",
        accountId: projectAccountId(privateSlug),
        visibility: "restricted",
        createdBy: null,
        createdAt: 1,
        updatedAt: 1,
        archivedAt: null,
      })
    const plans = owners.map((owner) => {
      account(db, owner, owner, 120000)
      personalMemory(db, owner)
      db.setVikingProjectMember({
        projectId: "design",
        userId: owner,
        role: owner === "writer" ? "editor" : "viewer",
        addedAt: 1,
        addedBy: null,
      })
      if (extra && owner === "writer")
        db.setVikingProjectMember({
          projectId: "internal",
          userId: owner,
          role: "editor",
          addedAt: 1,
          addedBy: null,
        })
      return {
        owner,
        generation: crypto.randomUUID(),
        region: "east",
        diskMiB: 500,
        storage: {
          home: volume(),
          usrLocal: volume(),
          personalMemory: upstream ? null : volume(),
          memoryMode: upstream ? ("external" as const) : ("personal" as const),
          projects: [
            {
              projectId: "design",
              volume: shared,
              readOnly: owner !== "writer",
            },
            ...(extra && owner === "writer"
              ? [{ projectId: "internal", volume: extra, readOnly: false }]
              : []),
          ],
        },
      }
    })
    const rows = reserveTeamDesktops(db, plans, inventory, ["east"])
    function create(...mounts: string[]) {
      const id = docker(
        "create",
        "--pull=never",
        "--network=none",
        "--read-only",
        "--cap-drop=ALL",
        "--stop-signal=SIGKILL",
        ...mounts.flatMap((m) => ["--mount", `type=volume,volume-nocopy,${m}`]),
        "--entrypoint=/bin/sleep",
        agentImage && mounts.some((m) => m.endsWith("dst=/home/agent"))
          ? agentImage
          : image,
        "180",
      )
      containers.push(id)
      return id
    }
    const path = `/home/agent/workspace/shared/${slug}`
    const sharedText = "Roadmap <b>shared</b> 🌍"
    const notes = new Map<string, TeamNotes>()
    async function provision(index: number) {
      const { placement: assignment } = rows[index]
      const { storage } = plans[index]
      const display = volume(displayVolume(assignment.generation))
      const x11 = `src=${display},dst=/tmp/.X11-unix`
      const grant: TeamGrant = {
        assignment,
        ...(agentImage && assignment.owner !== "lost"
          ? {
              projectFiles: [
                ...["README.md", "linked.txt", "changed.txt", "hard.txt"].map(
                  (name) => ({
                    projectId: "design",
                    name,
                    sha256: sha256(sharedText),
                  }),
                ),
                {
                  projectId: "design",
                  name: "full.txt",
                  sha256: sha256("a".repeat(8192)),
                },
                ...(index === 0
                  ? [
                      {
                        projectId: "internal",
                        name: "README.md",
                        sha256: sha256("Internal document"),
                      },
                    ]
                  : []),
              ],
            }
          : {}),
        expiresAt: Date.now() + 110000,
        agent: create(
          `src=${storage.home},dst=/home/agent`,
          `src=${storage.usrLocal},dst=/usr/local`,
          x11,
          `src=${shared},dst=${path}${index ? ",readonly" : ""}`,
          ...(extra && index === 0
            ? [`src=${extra},dst=/home/agent/workspace/shared/${privateSlug}`]
            : []),
        ),
        memory: storage.personalMemory
          ? create(`src=${storage.personalMemory},dst=/data`)
          : null,
        screen: create(x11),
      }
      const dir = mkdtempSync(join(homedir(), ".ob-team-"))
      cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
      const digest = teamDigest(grant)
      leaseKeys(
        dir,
        "team",
        grant,
        digest,
        assignment.owner === "late"
          ? join(import.meta.dir, "team-delayed.test-support.ts")
          : undefined,
      )
      const { peer, disconnect } = await startListener(dir)
      cleanup.push(disconnect)
      const approval = {
        digest,
        peer,
        inventory: () => inventory,
        memory: upstream && {
          discoverNotes: true,
          sessionTokenHash: sha256(assignment.owner),
          upstream: () => upstream,
          ready: async (access: TeamNotes) => {
            notes.set(assignment.owner, access)
            if (assignment.owner === "lost") {
              await Bun.sleep(20)
              throw Error("Registration failed")
            }
          },
        },
      }
      const start = () => runTeamDesktop(db, grant, approval, cancel.signal)
      return { grant, start, peer, digest, dir }
    }
    async function launch(index: number) {
      const { grant, start } = await provision(index)
      const { assignment } = grant
      const session = start()
      sessions.push(session)
      const deadline = Date.now() + 25000
      while (
        db.placement.activeByGeneration(assignment.generation)?.observed !==
        "running"
      ) {
        if (Date.now() > deadline) throw Error("Team fixture never started")
        await Promise.race([
          session.then(() => {
            throw Error("Early stop")
          }),
          Bun.sleep(100),
        ])
      }
      return { session, grant, start }
    }
    const writer = await launch(0)
    const viewer = await launch(1)
    const exec = (grant: TeamGrant, ...args: string[]) =>
      docker("exec", grant.agent, "/bin/sh", "-ec", ...args)
    exec(
      writer.grant,
      `echo shared > ${path}/note; echo private > /home/agent/private`,
    )
    expect(
      exec(viewer.grant, `test ! -e /home/agent/private && cat ${path}/note`),
    ).toBe("shared")
    expect(() => exec(viewer.grant, `echo changed > ${path}/note`)).toThrow()
    if (agentImage)
      exec(
        writer.grant,
        `printf '%s' '${sharedText}' > ${path}/README.md
       ln -s README.md ${path}/linked.txt
       echo 'unreviewed' > ${path}/changed.txt
       cp ${path}/README.md ${path}/hard.txt
       ln ${path}/hard.txt ${path}/alias.txt
       printf '%s' '${"a".repeat(8192)}' > ${path}/full.txt
       printf '%s' 'Internal document' > /home/agent/workspace/shared/${privateSlug}/README.md`,
      )
    if (agentImage) {
      // Identical, reviewed bytes on the home filesystem must still fail.
      const shadow = structuredClone(writer.grant)
      const project = shadow.assignment.teamStorage?.projects.find(
        (p) => p.projectId === "design",
      )
      if (!project) throw Error("No project")
      project.volume = "ob-proj-shadow"
      const shadowPath = "/home/agent/workspace/shared/shadow"
      exec(
        writer.grant,
        `mkdir ${shadowPath} && cp ${path}/README.md ${shadowPath}/README.md`,
      )
      expect(readTeamFile(shadow, "0")).toBe("AA==")
    }
    const edit = notes.get("writer")
    const view = notes.get("viewer")
    const marker = crypto.randomUUID()
    if (upstream) {
      if (!edit || !view) throw Error("No shared memory access")
      await edit.create("design", "brief", marker)
      expect(await view.read("design", "brief")).toContain(marker)
      await expect(view.create("design", "second", "denied")).rejects.toThrow(
        "unavailable",
      )
      await expect(view.read("private", "brief")).rejects.toThrow("unavailable")
    }
    const revoke = () => db.removeVikingProjectMember("design", "viewer")
    if (edit && view && process.env.TEST_FLEET_BROWSER === "1") {
      const dashboard = await serveTeamDashboard([edit, view], cancel.signal)
      try {
        const browser = Bun.spawn(
          [
            "node",
            join(import.meta.dir, "../../../../scripts/verify-team-fleet.cjs"),
            `http://127.0.0.1:${dashboard.port}`,
            ...(agentImage ? ["--files"] : []),
          ],
          { stdout: "pipe", stderr: "inherit", timeout: 55000 },
        )
        try {
          const ready = await browser.stdout.getReader().read()
          expect(new TextDecoder().decode(ready.value)).toBe("revoke\n")
          revoke()
          expect(await browser.exited).toBe(0)
        } finally {
          if (browser.exitCode === null) browser.kill()
          await browser.exited
        }
      } finally {
        await dashboard.close()
      }
    } else revoke()
    if (view)
      await expect(view.read("design", "brief")).rejects.toThrow("unavailable")
    await expect(viewer.session).resolves.toEqual({ wasRunning: true })
    expect(() => exec(viewer.grant, `cat ${path}/note`)).toThrow()
    expect(
      db.placement.activeByGeneration(viewer.grant.assignment.generation)
        ?.observed,
    ).toBe("stopped")
    await expect(viewer.start()).rejects.toThrow("unavailable")
    expect(exec(writer.grant, `cat ${path}/note`)).toBe("shared")
    if (edit) {
      const failed = await provision(2)
      await expect(failed.start()).resolves.toEqual({ wasRunning: true })
      expect(
        db.placement.activeByGeneration(failed.grant.assignment.generation)
          ?.observed,
      ).toBe("stopped")
      const stale = notes.get("lost")
      if (!stale) throw Error("Registration did not run")
      await expect(stale.read("design", "brief")).rejects.toThrow("unavailable")
      expect(await edit.read("design", "brief")).toContain(marker)
    }
    if (agentImage) {
      // A late running challenge must get a stop reply. The real forced
      // command emits its receipt only after both members have exited.
      const late = await launch(3)
      await expect(late.session).resolves.toEqual({ wasRunning: true })
      expect(
        db.placement.activeByGeneration(late.grant.assignment.generation)
          ?.observed,
      ).toBe("stopped")
      expect(
        docker(
          "inspect",
          "--format",
          "{{.State.Status}}",
          late.grant.agent,
          late.grant.screen,
        ),
      ).toBe("exited\nexited")
    }
    cancel.abort()
    await writer.session
    for (const id of containers)
      expect(docker("inspect", "--format", "{{.State.Status}}", id)).toBe(
        "exited",
      )
    if (edit) {
      await expect(edit.read("design", "brief")).rejects.toThrow("unavailable")
      return
    }
    // Lose the SSH client after all members start, before the first renewal.
    const lost = await provision(2)
    async function refused(digest: string) {
      const attempt = Bun.spawn(
        [
          "/usr/bin/ssh",
          "-n",
          ...sshOptions(lost.peer),
          `ob-team-v1 ${digest}`,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 15000 },
      )
      expect(await new Response(attempt.stdout).text()).toBe("")
      expect(await attempt.exited).toBe(1)
    }
    await refused(teamDigest(writer.grant))
    chmodSync(join(lost.dir, "team.lock"), 0o660)
    await refused(lost.digest)
    chmodSync(join(lost.dir, "team.lock"), 0o600)
    expect(readFileSync(join(lost.dir, "team.lock"), "utf8")).toBe(lost.digest)
    const child = Bun.spawn(
      ["/usr/bin/ssh", ...sshOptions(lost.peer), `ob-team-v1 ${lost.digest}`],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore", timeout: 15000 },
    )
    try {
      const reader = child.stdout.getReader()
      for (let i = 0; i < 3; i++) {
        const challenge = await leaseLine(reader)
        expect(challenge).toStartWith("start ")
        await child.stdin.write(`allow ${challenge.slice(6)}\n`)
        await child.stdin.flush()
      }
      expect(await leaseLine(reader)).toStartWith("running ")
    } finally {
      child.kill("SIGKILL")
      await child.exited
    }
    const deadline = Date.now() + 10000
    while (
      docker(
        "inspect",
        "--format",
        "{{.State.Status}}",
        ...containers.slice(-3),
      ) !== "exited\nexited\nexited"
    ) {
      if (Date.now() > deadline) throw Error("Disconnected group still running")
      await Bun.sleep(100)
    }
    expect(readFileSync(join(lost.dir, "team.lock"), "utf8")).toBe(
      `${lost.digest}X`,
    )
    await refused(lost.digest)
    expect(db.placement.active()).toHaveLength(3)
  } finally {
    cancel.abort()
    await Promise.allSettled(sessions)
    for (const close of cleanup.reverse()) await close()
    if (containers.length) docker("rm", "-f", ...containers)
    if (volumes.length) docker("volume", "rm", ...volumes)
    db.close()
  }
}
