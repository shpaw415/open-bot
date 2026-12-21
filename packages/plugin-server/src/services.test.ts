import { expect, test } from "bun:test"
import {
  createPluginHandler,
  OWNER_TOKEN_HEADER,
  PAGE_TOKEN_HEADER,
} from "./index"

test("only owner requests get a working service client, bound to the page token", async () => {
  const page = "a".repeat(64),
    owner = "b".repeat(64)
  const sent: Request[] = []
  const handler = await createPluginHandler(
    {
      routes: {
        "GET /api/quote": {
          auth: "page",
          handler: async (ctx) => {
            try {
              return Response.json(
                await ctx.services.call("ACCOUNTING", "quote", { cents: 100 }),
              )
            } catch {
              return new Response(null, { status: 403 })
            }
          },
        },
      },
    },
    {
      env: {
        OPEN_BOT_PAGE_TOKEN: page,
        OPEN_BOT_PAGE_OWNER_TOKEN: owner,
        OPEN_BOT_CONTROL_URL: "http://control.test",
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent.push(new Request(input, init))
        return Response.json({ output: { total: 110 } })
      }) as typeof fetch,
    },
  )
  try {
    const quote = (headers: Record<string, string>) =>
      handler.fetch(new Request("http://plugin.test/api/quote", { headers }))
    expect((await quote({ [PAGE_TOKEN_HEADER]: page }))?.status).toBe(403)
    expect(sent).toHaveLength(0)
    expect(
      await (await quote({ [OWNER_TOKEN_HEADER]: owner }))?.json(),
    ).toEqual({ total: 110 })
    expect(sent).toHaveLength(1)
    const req = sent[0]!
    expect(req.url).toBe("http://control.test/api/plugins/services/call")
    expect(req.method).toBe("POST")
    expect(req.redirect).toBe("error")
    expect(req.headers.get(PAGE_TOKEN_HEADER)).toBe(page)
    expect(req.headers.has(OWNER_TOKEN_HEADER)).toBe(false)
    expect(await req.json()).toEqual({
      binding: "ACCOUNTING",
      method: "quote",
      input: { cents: 100 },
    })
  } finally {
    await handler.close()
  }
})
