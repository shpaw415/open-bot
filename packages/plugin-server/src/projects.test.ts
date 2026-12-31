import { expect, test } from "bun:test"
import {
  createPluginHandler,
  OWNER_TOKEN_HEADER,
  PAGE_TOKEN_HEADER,
  type RouteHandler,
} from "./index"

test("only owner requests can use ctx.projects and only the page token goes to control", async () => {
  const page = "a".repeat(64)
  const owner = "b".repeat(64)
  const sent: Request[] = []
  const run: RouteHandler = async (ctx) => {
    try {
      const { project } = await ctx.projects.create({ name: "One" })
      await ctx.projects.edit(project.id, { name: "Two" })
      return Response.json(await ctx.projects.list())
    } catch (e) {
      return new Response(String(e), { status: 403 })
    }
  }
  const handler = await createPluginHandler(
    {
      routes: {
        "POST /api/test": { auth: "page", handler: run },
        "POST /public/test": { auth: "none", handler: run },
      },
    },
    {
      env: {
        OPEN_BOT_CONTROL_URL: "http://control.test",
        OPEN_BOT_PAGE_TOKEN: page,
        OPEN_BOT_PAGE_OWNER_TOKEN: owner,
      },
      fetchImpl: (async (url: URL, init: RequestInit) => {
        sent.push(new Request(url, init))
        if (sent.length > 3)
          return new Response("private response", { status: 409 })
        return Response.json(
          init.method === "GET"
            ? { projects: [] }
            : { project: { id: "p-1", name: "One" } },
        )
      }) as typeof fetch,
    },
  )
  const post = (path: string, headers: Record<string, string>) =>
    handler.fetch(
      new Request(`http://app.test${path}`, { method: "POST", headers }),
    )
  try {
    expect((await post("/public/test", {}))?.status).toBe(403)
    expect(
      (await post("/api/test", { [PAGE_TOKEN_HEADER]: page }))?.status,
    ).toBe(403)
    expect(sent).toHaveLength(0)
    expect(
      await (await post("/api/test", { [OWNER_TOKEN_HEADER]: owner }))?.json(),
    ).toEqual({ projects: [] })
    expect(sent.map((r) => [r.method, r.url])).toEqual([
      ["POST", "http://control.test/api/plugins/projects"],
      ["PATCH", "http://control.test/api/plugins/projects/p-1"],
      ["GET", "http://control.test/api/plugins/projects"],
    ])
    expect(await sent[0]?.json()).toEqual({ name: "One" })
    expect(await sent[1]?.json()).toEqual({ name: "Two" })
    for (const req of sent) {
      expect(req.headers.get(PAGE_TOKEN_HEADER)).toBe(page)
      expect(req.headers.has(OWNER_TOKEN_HEADER)).toBe(false)
      expect(req.redirect).toBe("error")
    }
    expect(
      await (await post("/api/test", { [OWNER_TOKEN_HEADER]: owner }))?.text(),
    ).toBe("Error: Project request failed (409)")
  } finally {
    await handler.close()
  }
})
