import { afterAll, beforeEach, expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase, type User } from "@open-bot/db"
import type { SharedProjectVolumeMount } from "./docker"

const actualDocker = await import("./docker")
const mine = new Set<string>()
const runningUsers = new Set<string>()
const busyUsers = new Set<string>()
const ensuredVolumes: string[] = []
const destroyedVolumes: string[] = []
const writtenFiles: Array<{ userId: string; path: string; content: string }> =
  []
const currentMountsByUser = new Map<
  string,
  Array<{ volume: string; mountPath: string; readOnly: boolean }>
>()
const startedDesktops: Array<{
  userId: string
  mounts: SharedProjectVolumeMount[]
}> = []

function userIdForOpencodeContainer(containerName: string): string | null {
  for (const userId of mine) {
    if (containerName === `ob-oc-${userId.replaceAll("-", "")}`) return userId
  }
  return null
}

mock.module("./docker", () => ({
  ...actualDocker,
  isRunning: async (container: string) => {
    const uid = userIdForOpencodeContainer(container)
    if (uid) return runningUsers.has(uid)
    return actualDocker.isRunning(container)
  },
  ensureSharedProjectVolume: async (slug: string) => {
    ensuredVolumes.push(slug)
    return `ob-proj-${slug}`
  },
  destroySharedProjectVolume: async (slug: string) => {
    destroyedVolumes.push(slug)
  },
  desktopSharedProjectMounts: async (userId: string) =>
    mine.has(userId)
      ? (currentMountsByUser.get(userId) ?? [])
      : actualDocker.desktopSharedProjectMounts(userId),
  desktopBusy: async (userId: string, desktop: unknown) =>
    mine.has(userId)
      ? busyUsers.has(userId)
      : (
          actualDocker.desktopBusy as (
            u: string,
            d: unknown,
          ) => Promise<boolean>
        )(userId, desktop),
  stopDesktop: async (userId: string) => {
    if (!mine.has(userId)) return actualDocker.stopDesktop(userId)
    runningUsers.delete(userId)
  },
  startDesktop: async (
    userId: string,
    desktop: unknown,
    viking: unknown,
    image: unknown,
    system1: unknown,
    video: unknown,
    model3d: unknown,
    chatKeys: unknown,
    teamOpencodeAuth: unknown,
    sharedViking: unknown,
    sharedProjectMounts: SharedProjectVolumeMount[] = [],
  ) => {
    if (!mine.has(userId)) {
      return (actualDocker.startDesktop as (...a: unknown[]) => Promise<void>)(
        userId,
        desktop,
        viking,
        image,
        system1,
        video,
        model3d,
        chatKeys,
        teamOpencodeAuth,
        sharedViking,
        sharedProjectMounts,
      )
    }
    runningUsers.add(userId)
    currentMountsByUser.set(
      userId,
      sharedProjectMounts.map((m) => ({
        volume: m.volume,
        mountPath: m.mountPath,
        readOnly: m.readOnly,
      })),
    )
    startedDesktops.push({ userId, mounts: [...sharedProjectMounts] })
  },
  writeProjectFile: async (userId: string, path: string, bytes: Uint8Array) => {
    if (!mine.has(userId)) {
      return actualDocker.writeProjectFile(userId, path, bytes)
    }
    writtenFiles.push({
      userId,
      path,
      content: new TextDecoder().decode(bytes),
    })
  },
}))

const { createServer } = await import("./server")
const { hashPassword } = await import("./passwords")
const { saveTeamConfig } = await import("./team")
const { resolveReferenceLine } = await import("./references")
const {
  drainPendingSharedProjectMounts,
  resetSharedProjectSyncForTest,
  resolveUserSharedProjectMounts,
  sharedProjectApiId,
  sharedProjectPath,
} = await import("./shared-projects")

const dir = mkdtempSync(join(tmpdir(), "ob-shared-projects-"))
const db = openDatabase(join(dir, "bot.sqlite"))
const hubEvents: Array<{
  userId: string
  event: { type: string; properties?: unknown }
}> = []
const hub = {
  emit(userId: string, event: { type: string; properties?: unknown }) {
    hubEvents.push({ userId, event })
  },
} as never

function addUser(email: string, role: "admin" | "user"): User {
  const row: User = {
    id: crypto.randomUUID(),
    email,
    passwordHash: hashPassword("correct horse battery"),
    role,
    disabled: false,
    mustChangePassword: false,
    createdAt: Date.now(),
    marketplaceApiKey: null,
  }
  db.createUser(row)
  mine.add(row.id)
  db.ensureDesktop({
    userId: row.id,
    opencodePassword: "pw",
    vikingKey: `vk-${email}`,
    llmToken: `llm-${email}`,
    selectedProvider: null,
    selectedModel: null,
    thinkingEffort: null,
    lastActiveAt: Date.now(),
  })
  return row
}

const admin = addUser("admin@acme.test", "admin")
const editor = addUser("editor@acme.test", "user")
const viewer = addUser("viewer@acme.test", "user")
const outsider = addUser("outsider@acme.test", "user")

const server = createServer(db, {} as never, "127.0.0.1", hub, { port: 0 })
const base = `http://127.0.0.1:${server.port}`

async function login(email: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" }),
  })
  expect(res.status).toBe(200)
  return (res.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
}

const adminCookie = await login(admin.email)
const editorCookie = await login(editor.email)
const viewerCookie = await login(viewer.email)
const outsiderCookie = await login(outsider.email)

async function settleBackground() {
  await Bun.sleep(50)
}

beforeEach(() => {
  resetSharedProjectSyncForTest()
  runningUsers.clear()
  busyUsers.clear()
  ensuredVolumes.length = 0
  destroyedVolumes.length = 0
  writtenFiles.length = 0
  startedDesktops.length = 0
  currentMountsByUser.clear()
  hubEvents.length = 0
  for (const proj of db.listVikingProjects(true)) {
    db.deleteVikingProject(proj.id)
  }
  saveTeamConfig(db, {
    mode: "team",
    sharedViking: { enabled: false, deployment: "managed" },
  })
})

afterAll(() => {
  resetSharedProjectSyncForTest()
  server.stop(true)
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

test("creating a company project creates its volume, syncs idle authorized desktops, and respects busy turns", async () => {
  runningUsers.add(admin.id)
  runningUsers.add(editor.id)
  runningUsers.add(viewer.id)
  runningUsers.add(outsider.id)
  busyUsers.add(viewer.id)

  const created = await fetch(`${base}/api/admin/team/viking/projects`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      slug: "apollo",
      name: "Apollo",
      visibility: "restricted",
    }),
  })
  expect(created.status).toBe(201)
  const { project } = (await created.json()) as {
    project: { id: string; slug: string; desktopPath: string }
  }
  expect(project.desktopPath).toBe("/home/agent/workspace/shared/apollo")
  expect(ensuredVolumes).toContain("apollo")
  await settleBackground()

  // Admin has automatic access (rw); outsider does not get the mount.
  expect(currentMountsByUser.get(admin.id)).toEqual([
    {
      volume: "ob-proj-apollo",
      mountPath: "/home/agent/workspace/shared/apollo",
      readOnly: false,
    },
  ])
  expect(currentMountsByUser.get(outsider.id)).toBeUndefined()

  // Add editor (idle -> immediately mounted rw) and viewer (busy -> deferred).
  const addEditor = await fetch(
    `${base}/api/admin/team/viking/projects/${project.id}/members`,
    {
      method: "PUT",
      headers: { cookie: adminCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: editor.id, role: "editor" }),
    },
  )
  expect(addEditor.status).toBe(200)
  const addViewer = await fetch(
    `${base}/api/admin/team/viking/projects/${project.id}/members`,
    {
      method: "PUT",
      headers: { cookie: adminCookie, "content-type": "application/json" },
      body: JSON.stringify({ userId: viewer.id, role: "viewer" }),
    },
  )
  expect(addViewer.status).toBe(200)
  await settleBackground()

  expect(currentMountsByUser.get(editor.id)).toEqual([
    {
      volume: "ob-proj-apollo",
      mountPath: "/home/agent/workspace/shared/apollo",
      readOnly: false,
    },
  ])
  // Viewer was busy -> desktop was NOT interrupted yet; GET /api/projects shows mountPending.
  expect(currentMountsByUser.get(viewer.id)).toBeUndefined()
  const viewerList = (await (
    await fetch(`${base}/api/projects`, { headers: { cookie: viewerCookie } })
  ).json()) as {
    projects: Array<{
      id: string
      shared?: boolean
      readOnly?: boolean
      mountPending?: boolean
    }>
  }
  expect(viewerList.projects).toHaveLength(1)
  expect(viewerList.projects[0]?.id).toBe(sharedProjectApiId(project.id))
  expect(viewerList.projects[0]?.readOnly).toBe(true)
  expect(viewerList.projects[0]?.mountPending).toBe(true)

  // Once viewer goes idle, the drain mounts Apollo read-only automatically.
  busyUsers.delete(viewer.id)
  await drainPendingSharedProjectMounts(db, hub)
  expect(currentMountsByUser.get(viewer.id)).toEqual([
    {
      volume: "ob-proj-apollo",
      mountPath: "/home/agent/workspace/shared/apollo",
      readOnly: true,
    },
  ])

  // Outsider sees no shared projects and cannot access files.
  const outsiderList = (await (
    await fetch(`${base}/api/projects`, { headers: { cookie: outsiderCookie } })
  ).json()) as { projects: unknown[] }
  expect(outsiderList.projects).toHaveLength(0)

  // Viewer cannot write; editor can write and notifies peers with access.
  const apiId = sharedProjectApiId(project.id)
  const filePath = `${sharedProjectPath("apollo")}/README.md`
  const viewerPut = await fetch(
    `${base}/api/projects/${apiId}/file?path=${encodeURIComponent(filePath)}`,
    {
      method: "PUT",
      headers: { cookie: viewerCookie },
      body: "blocked",
    },
  )
  expect(viewerPut.status).toBe(403)

  hubEvents.length = 0
  const editorPut = await fetch(
    `${base}/api/projects/${apiId}/file?path=${encodeURIComponent(filePath)}`,
    {
      method: "PUT",
      headers: { cookie: editorCookie },
      body: "hello team",
    },
  )
  expect(editorPut.status).toBe(200)
  expect(writtenFiles).toEqual([
    { userId: editor.id, path: filePath, content: "hello team" },
  ])
  const notifiedUsers = hubEvents
    .filter((e) => e.event.type === "project.files")
    .map((e) => e.userId)
    .sort()
  expect(notifiedUsers).toEqual([admin.id, viewer.id].sort())

  // @projects/apollo reference resolves for authorized users with the synced desktop path.
  const refLine = await resolveReferenceLine(
    db,
    viewer,
    "check @projects/apollo",
  )
  expect(refLine).toContain("/home/agent/workspace/shared/apollo")
  expect(refLine).toContain("read-only")
  expect(refLine).not.toContain("openviking_select_project")

  // When shared OpenViking is enabled, @projects/<slug> also names the shared
  // project memory URI and how the agent selects it for the thread.
  saveTeamConfig(db, { mode: "team", sharedViking: { enabled: true } })
  const sharedRefLine = await resolveReferenceLine(
    db,
    viewer,
    "check @projects/apollo",
  )
  expect(sharedRefLine).toContain("viking://resources/projects/apollo/")
  expect(sharedRefLine).toContain("openviking_select_project")
  saveTeamConfig(db, { mode: "team", sharedViking: { enabled: false } })

  // Deleting the project unmounts idle desktops and destroys its volume.
  const delRes = await fetch(
    `${base}/api/admin/team/viking/projects/${project.id}`,
    {
      method: "DELETE",
      headers: { cookie: adminCookie },
    },
  )
  expect(delRes.status).toBe(200)
  await settleBackground()
  expect(currentMountsByUser.get(admin.id)).toEqual([])
  expect(currentMountsByUser.get(editor.id)).toEqual([])
  expect(currentMountsByUser.get(viewer.id)).toEqual([])
  expect(destroyedVolumes).toContain("apollo")
})

test("POST /api/projects with shared=true creates a synced company project for admins in Team mode only", async () => {
  runningUsers.add(admin.id)
  runningUsers.add(editor.id)

  const forbidden = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { cookie: editorCookie, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Team Wiki",
      shared: true,
      visibility: "company",
    }),
  })
  expect(forbidden.status).toBe(403)

  const ok = await fetch(`${base}/api/projects`, {
    method: "POST",
    headers: { cookie: adminCookie, "content-type": "application/json" },
    body: JSON.stringify({
      name: "Team Wiki",
      shared: true,
      visibility: "company",
    }),
  })
  expect(ok.status).toBe(200)
  const body = (await ok.json()) as {
    project: { id: string; path: string; shared: boolean; slug: string }
  }
  expect(body.project.shared).toBe(true)
  expect(body.project.path).toBe("/home/agent/workspace/shared/team-wiki")
  await settleBackground()

  // Company visibility -> admin gets rw, editor gets ro by default until granted editor role.
  expect(resolveUserSharedProjectMounts(db, admin.id)[0]?.readOnly).toBe(false)
  expect(resolveUserSharedProjectMounts(db, editor.id)[0]?.readOnly).toBe(true)
  expect(currentMountsByUser.get(editor.id)).toEqual([
    {
      volume: "ob-proj-team-wiki",
      mountPath: "/home/agent/workspace/shared/team-wiki",
      readOnly: true,
    },
  ])

  // Users cannot PATCH or DELETE shared projects via /api/projects/:id.
  const delBlocked = await fetch(`${base}/api/projects/${body.project.id}`, {
    method: "DELETE",
    headers: { cookie: editorCookie },
  })
  expect(delBlocked.status).toBe(403)
})
