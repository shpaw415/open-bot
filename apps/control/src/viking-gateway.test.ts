import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type Db, openDatabase } from "@open-bot/db"
import {
  cleanupDepartedEmployeeViking,
  handleAdminViking,
} from "./admin-viking"
import { EventHub } from "./events"
import { handleSkills, type SkillScopeTarget } from "./skills-routes"
import { saveTeamConfig } from "./team"
import { handleThreadDirs } from "./thread-dirs"
import {
  clearGatewayUploadTokens,
  handleVikingRestGateway,
} from "./viking-gateway"
import { handleVikingMcp } from "./viking-mcp"
import {
  sharedVikingSystemLine,
  threadProjectSystemLine,
} from "./viking-projects"
import { createVikingSkills } from "./viking-skills"
import {
  resetVikingAccountCache,
  type SharedVikingUpstream,
} from "./viking-target"
import { vikingAccountUserKey } from "./viking-user"
import { handleVikingUserRoutes } from "./viking-user-routes"

function freshDb(): { db: Db; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ob-shared-viking-"))
  const db = openDatabase(join(dir, "db.sqlite"))
  return {
    db,
    cleanup: () => {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function seedUsers(db: Db) {
  const mk = (
    id: string,
    email: string,
    role: "admin" | "user",
    token: string,
  ) => {
    db.createUser({
      id,
      email,
      passwordHash: "h",
      role,
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.ensureDesktop({
      userId: id,
      llmToken: token,
      opencodePassword: "p",
      vikingKey: `vk-${id}`,
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const created = db.userById(id)
    if (!created) throw new Error(`missing seeded user ${id}`)
    return created
  }
  const admin = mk("u-admin", "admin@acme.test", "admin", "tok-admin")
  const alice = mk("u-alice", "alice@acme.test", "user", "tok-alice")
  const bob = mk("u-bob", "bob@acme.test", "user", "tok-bob")
  return { admin, alice, bob }
}

function enableShared(db: Db, companyWritePolicy: "admin" | "all" = "admin") {
  saveTeamConfig(db, {
    mode: "team",
    sharedViking: {
      enabled: true,
      deployment: "managed",
      companyWritePolicy,
      autoRecallProjects: true,
    },
  })
}

const fakeUpstream: SharedVikingUpstream = {
  deployment: "managed",
  baseUrl: "http://shared-viking:1933",
  authMode: "trusted",
  rootKey: "root-secret",
}

describe("Shared OpenViking Gateway (REST + MCP + Admin)", () => {
  test("enforces auth, disabled users, and shared mode toggle", async () => {
    const { db, cleanup } = freshDb()
    try {
      const { alice } = seedUsers(db)
      const url = new URL(
        "http://open-bot:8787/viking/api/v1/fs/ls?uri=viking://",
      )
      const offRes = await handleVikingRestGateway(
        new Request(url, { headers: { authorization: "Bearer tok-alice" } }),
        url,
        "/api/v1/fs/ls",
        db,
      ).catch((e) => e)
      expect(offRes.status).toBe(503)

      enableShared(db)
      const noTok = await handleVikingRestGateway(
        new Request(url),
        url,
        "/api/v1/fs/ls",
        db,
        { resolveUpstream: async () => fakeUpstream },
      ).catch((e) => e)
      expect(noTok.status).toBe(401)

      const badTok = await handleVikingRestGateway(
        new Request(url, { headers: { authorization: "Bearer sandbox-tok" } }),
        url,
        "/api/v1/fs/ls",
        db,
        { resolveUpstream: async () => fakeUpstream },
      ).catch((e) => e)
      expect(badTok.status).toBe(401)

      db.setDisabled(alice.id, true)
      const disRes = await handleVikingRestGateway(
        new Request(url, { headers: { authorization: "Bearer tok-alice" } }),
        url,
        "/api/v1/fs/ls",
        db,
        { resolveUpstream: async () => fakeUpstream },
      ).catch((e) => e)
      expect(disRes.status).toBe(403)
    } finally {
      cleanup()
    }
  })

  test("isolates projects in ls, search fan-out, writes, and blocks admin routes", async () => {
    const { db, cleanup } = freshDb()
    try {
      const { admin, alice, bob } = seedUsers(db)
      enableShared(db)

      const now = Date.now()
      const alpha = db.createVikingProject({
        id: "p-alpha",
        slug: "alpha",
        name: "Alpha",
        description: "Core API",
        visibility: "restricted",
        accountId: "proj_alpha",
        createdBy: admin.id,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      const payroll = db.createVikingProject({
        id: "p-payroll",
        slug: "payroll",
        name: "Payroll",
        description: "HR Confidential",
        visibility: "restricted",
        accountId: "proj_payroll",
        createdBy: admin.id,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      const handbook = db.createVikingProject({
        id: "p-public",
        slug: "eng-public",
        name: "Eng Public",
        description: "All engineering",
        visibility: "company",
        accountId: "proj_eng-public",
        createdBy: admin.id,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      db.setVikingProjectMember({
        projectId: alpha.id,
        userId: alice.id,
        role: "editor",
        addedBy: admin.id,
        addedAt: now,
      })
      db.setVikingProjectMember({
        projectId: payroll.id,
        userId: bob.id,
        role: "admin",
        addedBy: admin.id,
        addedAt: now,
      })
      void handbook

      const upstreamCalls: {
        account: string | null
        user: string | null
        role: string | null
        method: string
        path: string
        body: unknown
      }[] = []
      const stubFetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const u = new URL(String(input))
        const h = new Headers(init?.headers)
        const parsedBody =
          typeof init?.body === "string"
            ? (() => {
                try {
                  return JSON.parse(init.body)
                } catch {
                  return init.body
                }
              })()
            : null
        upstreamCalls.push({
          account: h.get("x-openviking-account"),
          user: h.get("x-openviking-user"),
          role: h.get("x-openviking-role"),
          method: init?.method ?? "GET",
          path: `${u.pathname}${u.search}`,
          body: parsedBody,
        })
        if (u.pathname === "/api/v1/search/find") {
          const acct = h.get("x-openviking-account")
          if (acct === "company") {
            return Response.json({
              status: "ok",
              result: {
                memories: [
                  {
                    uri: "viking://user/u_ualice/memories/a.md",
                    score: 0.72,
                    abstract: "Alice note",
                  },
                ],
                resources: [
                  {
                    uri: "viking://resources/company/guide.md",
                    score: 0.65,
                    abstract: "Company guide",
                  },
                ],
                skills: [],
              },
            })
          }
          if (acct === "proj_alpha") {
            return Response.json({
              status: "ok",
              result: {
                memories: [],
                resources: [
                  {
                    uri: "viking://resources/spec.md",
                    score: 0.91,
                    abstract: "Alpha API spec",
                  },
                ],
                skills: [],
              },
            })
          }
          if (acct === "proj_eng-public") {
            return Response.json({
              status: "ok",
              result: {
                memories: [],
                resources: [
                  {
                    uri: "viking://resources/rfc.md",
                    score: 0.8,
                    abstract: "RFC 1",
                  },
                ],
                skills: [],
              },
            })
          }
        }
        return Response.json({ status: "ok", result: {} })
      }) as typeof fetch

      const opts = {
        fetchImpl: stubFetch,
        resolveUpstream: async () => fakeUpstream,
      }

      const lsProjectsUrl = new URL(
        "http://open-bot:8787/viking/api/v1/fs/ls?uri=viking%3A%2F%2Fresources%2Fprojects",
      )
      const lsRes = await handleVikingRestGateway(
        new Request(lsProjectsUrl, {
          headers: { authorization: "Bearer tok-alice" },
        }),
        lsProjectsUrl,
        "/api/v1/fs/ls",
        db,
        opts,
      )
      expect(lsRes.status).toBe(200)
      const lsBody = (await lsRes.json()) as { result: { name: string }[] }
      expect(lsBody.result.map((r) => r.name)).toEqual(["alpha", "eng-public"])

      const findUrl = new URL("http://open-bot:8787/viking/api/v1/search/find")
      const findRes = await handleVikingRestGateway(
        new Request(findUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({ query: "API", limit: 5 }),
        }),
        findUrl,
        "/api/v1/search/find",
        db,
        opts,
      )
      expect(findRes.status).toBe(200)
      const findBody = (await findRes.json()) as {
        result: { resources: { uri: string; score: number }[] }
      }
      expect(findBody.result.resources.map((r) => r.uri)).toEqual([
        "viking://resources/projects/alpha/spec.md",
        "viking://resources/projects/eng-public/rfc.md",
        "viking://resources/company/guide.md",
      ])
      expect(upstreamCalls.some((c) => c.account === "proj_payroll")).toBe(
        false,
      )

      const writePublicUrl = new URL(
        "http://open-bot:8787/viking/api/v1/content/write",
      )
      const writePublic = await handleVikingRestGateway(
        new Request(writePublicUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            uri: "viking://resources/projects/eng-public/x.md",
            content: "nope",
          }),
        }),
        writePublicUrl,
        "/api/v1/content/write",
        db,
        opts,
      )
      expect(writePublic.status).toBe(403)

      const delSkillUrl = new URL(
        "http://open-bot:8787/viking/api/v1/skills/company-skill",
      )
      upstreamCalls.length = 0
      const delRes = await handleVikingRestGateway(
        new Request(delSkillUrl, {
          method: "DELETE",
          headers: { authorization: "Bearer tok-alice" },
        }),
        delSkillUrl,
        "/api/v1/skills/company-skill",
        db,
        {
          resolveUpstream: async () => fakeUpstream,
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const u = new URL(String(input))
            upstreamCalls.push({
              account: new Headers(init?.headers).get("x-openviking-account"),
              user: new Headers(init?.headers).get("x-openviking-user"),
              role: new Headers(init?.headers).get("x-openviking-role"),
              method: init?.method ?? "GET",
              path: `${u.pathname}${u.search}`,
              body: null,
            })
            if (u.pathname === "/api/v1/fs/stat") {
              return Response.json({ status: "error" }, { status: 404 })
            }
            return Response.json({ status: "ok", result: {} })
          }) as typeof fetch,
        },
      )
      expect(delRes.status).toBe(404)
      expect(upstreamCalls.some((c) => c.method === "DELETE")).toBe(false)

      const watchUrl = new URL("http://open-bot:8787/viking/api/v1/watches")
      const watchRes = await handleVikingRestGateway(
        new Request(watchUrl, {
          headers: { authorization: "Bearer tok-alice" },
        }),
        watchUrl,
        "/api/v1/watches",
        db,
        {
          resolveUpstream: async () => fakeUpstream,
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const u = new URL(String(input))
            const h = new Headers(init?.headers)
            if (u.pathname === "/api/v1/watches") {
              if (h.get("x-openviking-account") === "company") {
                expect(h.get("x-openviking-role")).toBe("user")
                return Response.json({
                  status: "ok",
                  result: [
                    { to_uri: "viking://user/u_ubob/resources/private" },
                    { to_uri: "viking://user/u_ualice/resources/mine" },
                    { to_uri: "viking://resources/company/docs" },
                  ],
                })
              }
              return Response.json({ status: "ok", result: [] })
            }
            return Response.json({ status: "ok", result: {} })
          }) as typeof fetch,
        },
      )
      const watchBody = (await watchRes.json()) as {
        result: { to_uri: string }[]
      }
      expect(watchBody.result.map((w) => w.to_uri)).toEqual([
        "viking://user/u_ualice/resources/mine",
        "viking://resources/company/docs",
      ])

      const adminBlockUrl = new URL(
        "http://open-bot:8787/viking/api/v1/admin/accounts",
      )
      const adminBlock = await handleVikingRestGateway(
        new Request(adminBlockUrl, {
          headers: { authorization: "Bearer tok-admin" },
        }),
        adminBlockUrl,
        "/api/v1/admin/accounts",
        db,
        opts,
      )
      expect(adminBlock.status).toBe(403)
    } finally {
      cleanup()
    }
  })

  test("MCP endpoint supports initialize, list_projects, remember(project), signed upload, and revocation", async () => {
    clearGatewayUploadTokens()
    const { db, cleanup } = freshDb()
    try {
      const { admin, alice } = seedUsers(db)
      enableShared(db)
      const now = Date.now()
      const alpha = db.createVikingProject({
        id: "p-alpha",
        slug: "alpha",
        name: "Alpha",
        description: "Core",
        visibility: "restricted",
        accountId: "proj_alpha",
        createdBy: admin.id,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
      })
      db.setVikingProjectMember({
        projectId: alpha.id,
        userId: alice.id,
        role: "editor",
        addedBy: admin.id,
        addedAt: now,
      })

      const written: {
        account: string | null
        uri: string
        content: string
      }[] = []
      const stubFetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const u = new URL(String(input))
        const h = new Headers(init?.headers)
        if (u.pathname === "/api/v1/content/write") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            uri: string
            content: string
          }
          written.push({
            account: h.get("x-openviking-account"),
            uri: body.uri,
            content: body.content,
          })
          return Response.json({ status: "ok", result: { uri: body.uri } })
        }
        return Response.json({ status: "ok", result: {} })
      }) as typeof fetch

      const mcpUrl = new URL("http://open-bot:8787/viking/mcp")
      const opts = {
        fetchImpl: stubFetch,
        resolveUpstream: async () => fakeUpstream,
      }

      const initRes = await handleVikingMcp(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {},
          }),
        }),
        mcpUrl,
        db,
        opts,
      )
      expect(initRes.status).toBe(200)
      expect(initRes.headers.get("mcp-session-id")).toBeTruthy()

      const listRes = await handleVikingMcp(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "list_projects", arguments: {} },
          }),
        }),
        mcpUrl,
        db,
        opts,
      )
      const listJson = (await listRes.json()) as {
        result: { content: { text: string }[] }
      }
      expect(listJson.result.content[0]?.text).toContain("alpha (Alpha)")

      const remRes = await handleVikingMcp(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "remember",
              arguments: {
                project: "alpha",
                messages: [{ role: "user", content: "Use PostgreSQL 17" }],
              },
            },
          }),
        }),
        mcpUrl,
        db,
        opts,
      )
      const remJson = (await remRes.json()) as {
        result: { content: { text: string }[]; isError?: boolean }
      }
      expect(remJson.result.isError).toBeUndefined()
      expect(written[0]?.account).toBe("proj_alpha")
      expect(written[0]?.uri).toMatch(/^viking:\/\/resources\/memories\//)
      expect(written[0]?.content).toContain("alice@acme.test")
      expect(written[0]?.content).toContain("Use PostgreSQL 17")

      const addRes = await handleVikingMcp(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: {
              name: "add_resource",
              arguments: {
                path: "/tmp/spec.pdf",
                to: "viking://resources/projects/alpha/spec.pdf",
              },
            },
          }),
        }),
        mcpUrl,
        db,
        opts,
      )
      const addJson = (await addRes.json()) as {
        result: { content: { text: string }[] }
      }
      const uploadMatch =
        /http:\/\/open-bot:8787\/viking\/api\/v1\/resources\/temp_upload\?token=[^\s]+/.exec(
          addJson.result.content[0]?.text ?? "",
        )
      const uploadHref = uploadMatch?.[0] ?? ""
      expect(uploadHref).toBeTruthy()
      // The instruction itself teaches the directory, Connector and size rules.
      const instruction = addJson.result.content[0]?.text ?? ""
      expect(instruction).toContain("tar czf")
      expect(instruction).toContain("add_type")
      expect(instruction).toContain("Connector")
      expect(instruction).toContain("140 MiB")

      const toolsRes = await handleVikingMcp(
        new Request(mcpUrl, {
          method: "POST",
          headers: {
            authorization: "Bearer tok-alice",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/list",
            params: {},
          }),
        }),
        mcpUrl,
        db,
        opts,
      )
      const toolsJson = (await toolsRes.json()) as {
        result: { tools: { name: string; description: string }[] }
      }
      const addTool = toolsJson.result.tools.find(
        (t) => t.name === "add_resource",
      )
      expect(addTool?.description).toContain("upload URL")
      expect(addTool?.description).toContain("tar czf")
      expect(addTool?.description).toContain("only for Connector sources")
      expect(addTool?.description).toContain("140 MiB")

      db.removeVikingProjectMember(alpha.id, alice.id)
      const uploadUrl = new URL(uploadHref)
      const revokedUpload = await handleVikingRestGateway(
        new Request(uploadUrl, { method: "POST", body: "pdf-bytes" }),
        uploadUrl,
        "/api/v1/resources/temp_upload",
        db,
        opts,
      )
      expect(revokedUpload.status).toBe(404)
    } finally {
      clearGatewayUploadTokens()
      cleanup()
    }
  })

  test("admin project CRUD, thread project binding, system line, and offboarding cleanup", async () => {
    resetVikingAccountCache()
    const { db, cleanup } = freshDb()
    try {
      const { admin, alice } = seedUsers(db)
      enableShared(db)

      const createUrl = new URL(
        "http://open-bot:8787/api/admin/team/viking/projects",
      )
      const created = await handleAdminViking(
        new Request(createUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            slug: "billing",
            name: "Billing Platform",
            description: "Stripe & invoices",
            visibility: "restricted",
          }),
        }),
        createUrl,
        db,
        admin,
      )
      expect(created?.status).toBe(201)
      const createdBody = (await created?.json()) as {
        project: { id: string; slug: string }
      }

      const memberUrl = new URL(
        `http://open-bot:8787/api/admin/team/viking/projects/${createdBody.project.id}/members`,
      )
      const added = await handleAdminViking(
        new Request(memberUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: alice.id, role: "editor" }),
        }),
        memberUrl,
        db,
        admin,
      )
      expect(added?.status).toBe(200)

      const bindUrl = new URL(
        "http://open-bot:8787/api/threads/ses-1/viking-project",
      )
      const bound = await handleVikingUserRoutes(
        new Request(bindUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ project: "billing" }),
        }),
        bindUrl,
        db,
        alice,
      )
      expect(bound?.status).toBe(200)

      // Bulk endpoint lists accessible explicit thread bindings for workspace/plugins.
      const bulkUrl = new URL("http://open-bot:8787/api/viking/thread-projects")
      const bulkRes = await handleVikingUserRoutes(
        new Request(bulkUrl),
        bulkUrl,
        db,
        alice,
      )
      expect(bulkRes?.status).toBe(200)
      expect(await bulkRes?.json()).toEqual({
        shared: true,
        threads: [
          {
            sessionId: "ses-1",
            project: {
              id: createdBody.project.id,
              slug: "billing",
              name: "Billing Platform",
              archived: false,
              kind: "team",
              path: "/home/agent/workspace/shared/billing",
            },
          },
        ],
      })
      const line = sharedVikingSystemLine(db, alice, "ses-1")
      expect(line).toContain("Billing Platform")
      expect(line).toContain("viking://resources/projects/billing/")
      expect(line).toContain("openviking_select_project")

      const unboundLine = sharedVikingSystemLine(db, alice, "ses-unbound")
      expect(unboundLine).toContain('billing ("Billing Platform", editor)')
      expect(unboundLine).toContain(
        'openviking_select_project(project="<slug>", session_id="ses-unbound")',
      )
      expect(unboundLine).toContain(
        "ob-viking use <slug> --session ses-unbound",
      )

      // A folder's project is the default scope of every thread filed in it,
      // and changing the folder moves its threads with it.
      const handbook = db.createVikingProject({
        id: "p-handbook",
        slug: "handbook",
        name: "Handbook",
        description: "",
        visibility: "company",
        accountId: "proj_handbook",
        createdBy: admin.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archivedAt: null,
      })
      const hub = new EventHub(async () => null)
      const jsonReq = (url: URL, method: string, body: unknown) =>
        new Request(url, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      const folderUrl = new URL("http://open-bot:8787/api/thread-dirs")
      const folderRes = await handleThreadDirs(
        jsonReq(folderUrl, "POST", {
          name: "Billing team",
          projectId: "billing",
        }),
        folderUrl,
        db,
        alice,
        hub,
      )
      expect(folderRes?.status).toBe(201)
      const folder = (await folderRes?.json()) as {
        id: string
        project: { slug: string } | null
      }
      expect(folder.project?.slug).toBe("billing")
      const unknown = await handleThreadDirs(
        jsonReq(folderUrl, "POST", { name: "Other", projectId: "nope" }),
        folderUrl,
        db,
        alice,
        hub,
      )
      expect(unknown?.status).toBe(404)

      const assignUrl = new URL("http://open-bot:8787/api/thread-dirs/assign")
      await handleThreadDirs(
        jsonReq(assignUrl, "PUT", {
          sessionId: "ses-folder",
          dirId: folder.id,
        }),
        assignUrl,
        db,
        alice,
        hub,
      )
      const folderThreadUrl = new URL(
        "http://open-bot:8787/api/threads/ses-folder/viking-project",
      )
      const read = async () =>
        (await (
          await handleVikingUserRoutes(
            new Request(folderThreadUrl),
            folderThreadUrl,
            db,
            alice,
          )
        )?.json()) as {
          inherited: boolean
          folder: { name: string } | null
          project: { slug: string } | null
        }
      expect(await read()).toMatchObject({
        inherited: true,
        folder: { name: "Billing team" },
        project: { slug: "billing" },
      })
      const folderLine = sharedVikingSystemLine(db, alice, "ses-folder")
      expect(folderLine).toContain("Billing Platform")
      expect(folderLine).toContain("inherited from its folder")
      expect(folderLine).toContain("handbook (viewer)")
      expect(folderLine).toContain(
        'openviking_select_project(project="<slug>", session_id="ses-folder")',
      )
      // Folder-inherited threads cannot be cleared via "none" — never tell the
      // agent to pass "none" while no explicit thread binding exists.
      expect(folderLine).not.toContain('project="none"')
      expect(folderLine).not.toContain('"none" to clear')

      // MCP select_project binds/clears a thread and notifies subscribers;
      // recall(session_id) & folder-inherited recall both bias toward it.
      const mcpEvents: { userId: string; type: string }[] = []
      const spyHub = {
        emit: (userId: string, ev: { type: string }) =>
          mcpEvents.push({ userId, type: ev.type }),
      } as unknown as EventHub
      const mcpUrl = new URL("http://open-bot:8787/viking/mcp")
      const recallAccounts: string[] = []
      const mcpOpts = {
        resolveUpstream: async () => fakeUpstream,
        hub: spyHub,
        fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const u = new URL(String(input))
          const h = new Headers(init?.headers)
          if (u.pathname === "/api/v1/search/recall") {
            return Response.json({
              status: "ok",
              result: { rendered: "<personal/>" },
            })
          }
          if (u.pathname === "/api/v1/search/find") {
            const acc = h.get("x-openviking-account") ?? ""
            recallAccounts.push(acc)
            return Response.json({
              status: "ok",
              result: {
                memories: [],
                resources: [
                  {
                    uri: "viking://resources/architecture.md",
                    score: 0.9,
                    abstract: `Notes from ${acc}`,
                  },
                ],
                skills: [],
              },
            })
          }
          return Response.json({ status: "ok", result: {} })
        }) as typeof fetch,
      }
      const mcpCall = (name: string, args: Record<string, unknown>) =>
        handleVikingMcp(
          new Request(mcpUrl, {
            method: "POST",
            headers: {
              authorization: "Bearer tok-alice",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 10,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          }),
          mcpUrl,
          db,
          mcpOpts,
        ).then(
          (r) =>
            r.json() as Promise<{
              result: { content: { text: string }[]; isError?: boolean }
            }>,
        )

      // Folder-inherited thread biases recall(session_id) toward its folder project.
      const inheritedRecall = await mcpCall("recall", {
        query: "invoice architecture",
        session_id: "ses-folder",
      })
      expect(inheritedRecall.result.isError).toBeUndefined()
      expect(recallAccounts).toEqual(["proj_billing"])
      expect(inheritedRecall.result.content[0]?.text).toContain(
        "project:billing",
      )

      // Agent selects another accessible project via MCP select_project.
      const selected = await mcpCall("select_project", {
        session_id: "ses-folder",
        project: "handbook",
      })
      expect(selected.result.isError).toBeUndefined()
      expect(selected.result.content[0]?.text).toContain("Handbook")
      expect(mcpEvents).toContainEqual({
        userId: alice.id,
        type: "threads.changed",
      })
      expect((await read()).inherited).toBe(false)
      expect((await read()).project?.slug).toBe("handbook")

      // Explicit recall(project) overrides bias on the fly.
      recallAccounts.length = 0
      const targetedRecall = await mcpCall("recall", {
        query: "billing design",
        project: "billing",
      })
      expect(targetedRecall.result.isError).toBeUndefined()
      expect(recallAccounts).toEqual(["proj_billing"])

      // Unknown / denied project is refused cleanly.
      const deniedSelect = await mcpCall("select_project", {
        session_id: "ses-folder",
        project: "does-not-exist",
      })
      expect(deniedSelect.result.isError).toBe(true)

      // Non-string project arguments return an error and never silently clear.
      const malformedSelect = await mcpCall("select_project", {
        session_id: "ses-folder",
        project: { slug: "billing" },
      })
      expect(malformedSelect.result.isError).toBe(true)
      expect((await read()).project?.slug).toBe("handbook")

      // Explicit recall(project) still runs even when autoRecallProjects is off.
      saveTeamConfig(db, { sharedViking: { autoRecallProjects: false } })
      recallAccounts.length = 0
      const manualRecall = await mcpCall("recall", {
        query: "billing design",
        project: "billing",
      })
      expect(manualRecall.result.isError).toBeUndefined()
      expect(recallAccounts).toEqual(["proj_billing"])
      saveTeamConfig(db, { sharedViking: { autoRecallProjects: true } })

      // Read-only project system line warns not to write.
      const readOnlyLine = sharedVikingSystemLine(db, alice, "ses-folder")
      expect(readOnlyLine).toContain("read-only for your role")
      expect(readOnlyLine).not.toContain('pass project="handbook"')

      // Unbound session_id in recall is NOT hijacked by another thread's or
      // folder's project: it fans out across all accessible active projects.
      recallAccounts.length = 0
      const unboundRecall = await mcpCall("recall", {
        query: "general architecture",
        session_id: "ses-completely-unbound",
      })
      expect(unboundRecall.result.isError).toBeUndefined()
      expect(recallAccounts.sort()).toEqual(["proj_billing", "proj_handbook"])

      // Clearing via MCP returns to the folder's project and reports it.
      const cleared = await mcpCall("select_project", {
        session_id: "ses-folder",
        project: "none",
      })
      expect(cleared.result.isError).toBeUndefined()
      expect(cleared.result.content[0]?.text).toContain(
        "inherited from its folder",
      )
      expect((await read()).inherited).toBe(true)

      // PUT with whitespace clears and reports the inherited folder fallback.
      db.setThreadVikingProject(alice.id, "ses-folder", handbook.id)
      const wsClear = await handleVikingUserRoutes(
        jsonReq(folderThreadUrl, "PUT", { project: "   " }),
        folderThreadUrl,
        db,
        alice,
      )
      expect(wsClear?.status).toBe(200)
      expect(await wsClear?.json()).toMatchObject({
        ok: true,
        inherited: true,
        project: { slug: "billing" },
      })

      // Revoked explicit binding falls back cleanly to the folder's project.
      const secret = db.createVikingProject({
        id: "p-secret-fallback",
        slug: "secret-fallback",
        name: "Secret",
        description: "",
        visibility: "restricted",
        accountId: "proj_secret-fallback",
        createdBy: admin.id,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        archivedAt: null,
      })
      db.setThreadVikingProject(alice.id, "ses-folder", secret.id)
      expect(await read()).toMatchObject({
        inherited: true,
        project: { slug: "billing" },
      })
      db.clearThreadVikingProject(alice.id, "ses-folder")

      // The thread's own binding wins; clearing it returns to the folder.
      db.setThreadVikingProject(alice.id, "ses-folder", handbook.id)
      expect(sharedVikingSystemLine(db, alice, "ses-folder")).toContain(
        "Handbook",
      )
      expect((await read()).inherited).toBe(false)
      await handleVikingUserRoutes(
        jsonReq(folderThreadUrl, "PUT", { project: null }),
        folderThreadUrl,
        db,
        alice,
      )
      expect((await read()).inherited).toBe(true)

      // Re-pointing the folder re-scopes its threads; unfiling drops it.
      const renameUrl = new URL(
        `http://open-bot:8787/api/thread-dirs/${folder.id}`,
      )
      const renamed = await handleThreadDirs(
        jsonReq(renameUrl, "PUT", { projectId: "handbook" }),
        renameUrl,
        db,
        alice,
        hub,
      )
      expect(
        ((await renamed?.json()) as { project: { slug: string } | null })
          .project?.slug,
      ).toBe("handbook")
      expect(sharedVikingSystemLine(db, alice, "ses-folder")).toContain(
        "Handbook",
      )
      await handleThreadDirs(
        jsonReq(assignUrl, "PUT", { sessionId: "ses-folder", dirId: null }),
        assignUrl,
        db,
        alice,
        hub,
      )
      expect(sharedVikingSystemLine(db, alice, "ses-folder")).not.toContain(
        "This thread's active company project",
      )

      // Local projects can be linked to folders and threads in both team and
      // personal mode, and overriding a team folder with a local project keeps
      // shared OpenViking personal.
      db.createProject({
        id: "proj-local-1",
        userId: alice.id,
        name: "Local Demo",
        path: "/home/agent/workspace/local-demo",
        createdAt: Date.now(),
      })
      await handleThreadDirs(
        jsonReq(assignUrl, "PUT", { sessionId: "ses-folder", dirId: folder.id }),
        assignUrl,
        db,
        alice,
        hub,
      )
      const localBind = await handleVikingUserRoutes(
        jsonReq(folderThreadUrl, "PUT", { project: "local:proj-local-1" }),
        folderThreadUrl,
        db,
        alice,
      )
      expect(localBind?.status).toBe(200)
      expect(await localBind?.json()).toMatchObject({
        ok: true,
        project: {
          id: "proj-local-1",
          slug: "local:proj-local-1",
          name: "Local Demo",
          kind: "local",
          path: "/home/agent/workspace/local-demo",
        },
      })
      expect(threadProjectSystemLine(db, alice, "ses-folder")).toContain(
        "/home/agent/workspace/local-demo",
      )
      // Overriding a team folder with a local project does not claim the team
      // project is active in shared OpenViking.
      expect(sharedVikingSystemLine(db, alice, "ses-folder")).not.toContain(
        "This thread's active company project",
      )
      // Clear local override -> returns to folder's team project.
      await handleVikingUserRoutes(
        jsonReq(folderThreadUrl, "PUT", { project: null }),
        folderThreadUrl,
        db,
        alice,
      )
      expect((await read()).project?.slug).toBe("handbook")
      // Re-point folder to local project -> inherited by thread, even after
      // switching to personal mode.
      const localFolderPut = await handleThreadDirs(
        jsonReq(renameUrl, "PUT", { projectId: "local:proj-local-1" }),
        renameUrl,
        db,
        alice,
        hub,
      )
      expect(localFolderPut?.status).toBe(200)
      expect(await localFolderPut?.json()).toMatchObject({
        project: {
          id: "proj-local-1",
          slug: "local:proj-local-1",
          name: "Local Demo",
          kind: "local",
          path: "/home/agent/workspace/local-demo",
        },
      })
      expect(threadProjectSystemLine(db, alice, "ses-folder")).toContain(
        "inherited from its folder",
      )
      await handleThreadDirs(
        jsonReq(assignUrl, "PUT", { sessionId: "ses-folder", dirId: null }),
        assignUrl,
        db,
        alice,
        hub,
      )

      const deletedCalls: { account: string | null; path: string }[] = []
      const origUrl = fakeUpstream.baseUrl
      saveTeamConfig(db, {
        sharedViking: {
          deployment: "external",
          externalUrl: origUrl,
          externalAuthMode: "trusted",
          externalRootKey: "ext-root",
        },
      })
      // Trusted mode now provisions the company account and the employee's
      // user first (2 admin calls), then issues the recursive delete.
      await cleanupDepartedEmployeeViking(db, alice.id, (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const u = new URL(String(input))
        const h = new Headers(init?.headers)
        deletedCalls.push({
          account: h.get("x-openviking-account"),
          path: `${u.pathname}${u.search}`,
        })
        return Response.json({ status: "ok", result: {} })
      }) as typeof fetch)
      const deletes = deletedCalls.filter((c) =>
        c.path.startsWith("/api/v1/fs?"),
      )
      expect(deletes).toHaveLength(1)
      expect(deletes[0]?.account).toBe("company")
      expect(deletes[0]?.path).toContain("viking%3A%2F%2Fuser%2Fu_ualice")
      expect(
        deletedCalls.some(
          (c) =>
            c.account === "proj_billing" && c.path.startsWith("/api/v1/fs?"),
        ),
      ).toBe(false)
    } finally {
      cleanup()
    }
  })

  test("supports api_key upstream auth mode with deterministic account/user registration", async () => {
    resetVikingAccountCache()
    const { db, cleanup } = freshDb()
    try {
      const { admin, alice } = seedUsers(db)
      saveTeamConfig(db, {
        mode: "team",
        sharedViking: {
          enabled: true,
          deployment: "external",
          externalUrl: "http://ext-viking:1933",
          externalAuthMode: "api_key",
          externalRootKey: "ext-root-key",
        },
      })
      const alpha = db.createVikingProject({
        id: "p-alpha",
        slug: "alpha",
        name: "Alpha",
        description: "",
        visibility: "restricted",
        accountId: "proj_alpha",
        createdBy: admin.id,
        createdAt: 1,
        updatedAt: 1,
        archivedAt: null,
      })
      db.setVikingProjectMember({
        projectId: alpha.id,
        userId: alice.id,
        role: "viewer",
        addedBy: admin.id,
        addedAt: 1,
      })

      const calls: { method: string; path: string; key: string | null }[] = []
      const stubFetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        const u = new URL(String(input))
        const h = new Headers(init?.headers)
        calls.push({
          method: init?.method ?? "GET",
          path: u.pathname,
          key: h.get("x-api-key"),
        })
        if (u.pathname === "/api/v1/admin/accounts") {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            account_id: string
            admin_user_id: string
            seed: string
          }
          return Response.json({
            status: "ok",
            result: {
              user_key: vikingAccountUserKey(
                body.account_id,
                body.admin_user_id,
                "ext-root-key",
                body.seed,
              ),
            },
          })
        }
        if (u.pathname.endsWith("/users")) {
          const acct = decodeURIComponent(u.pathname.split("/")[5] ?? "")
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            user_id: string
            seed: string
          }
          return Response.json({
            status: "ok",
            result: {
              user_key: vikingAccountUserKey(
                acct,
                body.user_id,
                "ext-root-key",
                body.seed,
              ),
            },
          })
        }
        return Response.json({ status: "ok", result: "project-doc-body" })
      }) as typeof fetch

      const readUrl = new URL(
        "http://open-bot:8787/viking/api/v1/content/read?uri=viking%3A%2F%2Fresources%2Fprojects%2Falpha%2FREADME.md",
      )
      const res = await handleVikingRestGateway(
        new Request(readUrl, {
          headers: { authorization: "Bearer tok-alice" },
        }),
        readUrl,
        "/api/v1/content/read",
        db,
        { fetchImpl: stubFetch },
      )
      expect(res.status).toBe(200)
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        "POST /api/v1/admin/accounts",
        "POST /api/v1/admin/accounts/proj_alpha/users",
        "GET /api/v1/content/read",
      ])
      expect(calls[2]?.key).not.toBe("ext-root-key")
      expect(calls[2]?.key?.split(".")).toHaveLength(3)
    } finally {
      cleanup()
    }
  })

  test("scoped skills routes enforce company and project ACLs", async () => {
    const { db, cleanup } = freshDb()
    try {
      const { admin, alice, bob } = seedUsers(db)
      enableShared(db, "admin")
      const alpha = db.createVikingProject({
        id: "p-alpha",
        slug: "alpha",
        name: "Alpha",
        description: "",
        visibility: "restricted",
        accountId: "proj_alpha",
        createdBy: admin.id,
        createdAt: 1,
        updatedAt: 1,
        archivedAt: null,
      })
      db.setVikingProjectMember({
        projectId: alpha.id,
        userId: alice.id,
        role: "editor",
        addedBy: admin.id,
        addedAt: 1,
      })
      db.setVikingProjectMember({
        projectId: alpha.id,
        userId: bob.id,
        role: "viewer",
        addedBy: admin.id,
        addedAt: 1,
      })
      const hub = new EventHub(
        async () => null,
        () => {},
      )
      const store = new Map<
        string,
        { name: string; description: string; body: string }
      >()
      const makeScopedClient = async (options?: {
        scope?: SkillScopeTarget
      }) => {
        const prefix =
          options?.scope?.kind === "company"
            ? "company"
            : options?.scope?.kind === "project"
              ? `proj:${options.scope.slug}`
              : "personal"
        const fakeFetch = (async (
          input: RequestInfo | URL,
          init?: RequestInit,
        ) => {
          const u = new URL(String(input))
          const method = init?.method ?? "GET"
          if (u.pathname === "/api/v1/skills/validate") {
            return Response.json({ status: "ok", result: { valid: true } })
          }
          if (u.pathname === "/api/v1/skills" && method === "GET") {
            const items = [...store.entries()]
              .filter(([k]) => k.startsWith(`${prefix}:`))
              .map(([, v]) => ({
                name: v.name,
                description: v.description,
                uri:
                  prefix === "personal"
                    ? `viking://user/u/skills/${v.name}`
                    : `viking://agent/skills/${v.name}`,
              }))
            return Response.json({ status: "ok", result: { skills: items } })
          }
          if (u.pathname === "/api/v1/skills" && method === "POST") {
            const parsed = JSON.parse(String(init?.body ?? "{}")) as {
              data: { name: string; description: string; content: string }
            }
            store.set(`${prefix}:${parsed.data.name}`, {
              name: parsed.data.name,
              description: parsed.data.description,
              body: parsed.data.content,
            })
            return Response.json({ status: "ok", result: {} })
          }
          const skillMatch = /^\/api\/v1\/skills\/([^/]+)$/.exec(u.pathname)
          if (skillMatch && method === "GET") {
            const name = decodeURIComponent(skillMatch[1] ?? "")
            const hit = store.get(`${prefix}:${name}`)
            if (!hit) return Response.json({ status: "error" }, { status: 404 })
            return Response.json({
              status: "ok",
              result: {
                name: hit.name,
                description: hit.description,
                content: `---\nname: ${hit.name}\ndescription: ${hit.description}\n---\n\n${hit.body}\n`,
                files: [{ path: "SKILL.md" }],
              },
            })
          }
          if (skillMatch && method === "DELETE") {
            const name = decodeURIComponent(skillMatch[1] ?? "")
            store.delete(`${prefix}:${name}`)
            return Response.json({ status: "ok", result: {} })
          }
          return Response.json({ status: "ok", result: {} })
        }) as typeof fetch
        return createVikingSkills("http://fake:1933", "k", fakeFetch, {
          targetUri:
            prefix === "personal"
              ? "viking://user/skills"
              : "viking://agent/skills",
        })
      }

      const putUrl = new URL("http://open-bot:8787/api/skills")
      const aliceCompany = await handleSkills(
        new Request(putUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "co-rule",
            description: "Company rule",
            body: "# Rule",
            scope: "company",
          }),
        }),
        putUrl,
        db,
        alice,
        hub,
        makeScopedClient,
      )
      expect(aliceCompany.status).toBe(403)

      const bobProject = await handleSkills(
        new Request(putUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "api-style",
            description: "API style",
            body: "# Style",
            scope: "project",
            project: "alpha",
          }),
        }),
        putUrl,
        db,
        bob,
        hub,
        makeScopedClient,
      )
      expect(bobProject.status).toBe(403)

      const aliceProject = await handleSkills(
        new Request(putUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "api-style",
            description: "API style",
            body: "# Style",
            scope: "project",
            project: "alpha",
          }),
        }),
        putUrl,
        db,
        alice,
        hub,
        makeScopedClient,
      )
      expect(aliceProject.status).toBe(200)

      const aliceDelProject = await handleSkills(
        new Request(putUrl, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "api-style",
            scope: "project",
            project: "alpha",
          }),
        }),
        putUrl,
        db,
        alice,
        hub,
        makeScopedClient,
      )
      expect(aliceDelProject.status).toBe(403)

      const aliceRenameProject = await handleSkills(
        new Request(putUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "api-style-2",
            previousName: "api-style",
            description: "API style",
            body: "# Style",
            scope: "project",
            project: "alpha",
          }),
        }),
        putUrl,
        db,
        alice,
        hub,
        makeScopedClient,
      )
      expect(aliceRenameProject.status).toBe(403)

      const listUrl = new URL(
        "http://open-bot:8787/api/skills?scope=project&project=alpha",
      )
      const aliceList = await handleSkills(
        new Request(listUrl),
        listUrl,
        db,
        alice,
        hub,
        makeScopedClient,
      )
      const aliceListBody = (await aliceList.json()) as {
        skills: { name: string; writable: boolean; deletable: boolean }[]
      }
      expect(aliceListBody.skills[0]).toMatchObject({
        name: "api-style",
        writable: true,
        deletable: false,
      })

      const adminDelProject = await handleSkills(
        new Request(putUrl, {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "api-style",
            scope: "project",
            project: "alpha",
          }),
        }),
        putUrl,
        db,
        admin,
        hub,
        makeScopedClient,
      )
      expect(adminDelProject.status).toBe(200)
    } finally {
      cleanup()
    }
  })
})
