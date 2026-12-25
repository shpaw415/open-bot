import { expect, test } from "bun:test"
import {
  createPluginHandler,
  OWNER_TOKEN_HEADER,
  PAGE_TOKEN_HEADER,
} from "./index"

test("ctx.accounts.list only works on owner requests and sends page token without owner token", async () => {
  const page = "a".repeat(64)
  const owner = "b".repeat(64)
  const sent: Request[] = []
  const handler = await createPluginHandler(
    {
      routes: {
        "GET /api/accounts": {
          auth: "page",
          handler: async (ctx) => {
            try {
              const items = await ctx.accounts.list({ provider: "codex" })
              return Response.json(items)
            } catch {
              return new Response(null, { status: 403 })
            }
          },
        },
        "GET /public/accounts": {
          auth: "none",
          handler: async (ctx) => {
            try {
              const items = await ctx.accounts.list()
              return Response.json(items)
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
        return Response.json({
          accounts: [
            {
              accountId: "acc-1",
              provider: "codex",
              label: "Work",
              active: true,
              weeklyRemainingPct: 80,
              shortWindowRemainingPct: 90,
              resetAt: 2000,
              weeklyResetAt: 2000,
              shortWindowResetAt: 1500,
              status: "ok",
            },
          ],
        })
      }) as typeof fetch,
    },
  )
  try {
    // Public (auth: none) request cannot access ctx.accounts.list()
    expect(
      (await handler.fetch(new Request("http://plugin.test/public/accounts")))
        ?.status,
    ).toBe(403)
    // Non-owner page-token request cannot access ctx.accounts.list()
    expect(
      (
        await handler.fetch(
          new Request("http://plugin.test/api/accounts", {
            headers: { [PAGE_TOKEN_HEADER]: page },
          }),
        )
      )?.status,
    ).toBe(403)
    expect(sent).toHaveLength(0)

    // Owner request succeeds and forwards page token (never owner token)
    const okRes = await handler.fetch(
      new Request("http://plugin.test/api/accounts", {
        headers: { [OWNER_TOKEN_HEADER]: owner },
      }),
    )
    expect(okRes?.status).toBe(200)
    const body = (await okRes?.json()) as { accounts: Array<{ label: string }> }
    expect(body.accounts).toHaveLength(1)
    expect(body.accounts[0]?.label).toBe("Work")
    expect(sent).toHaveLength(1)
    const req = sent[0]!
    expect(req.url).toBe(
      "http://control.test/api/plugins/provider-accounts?provider=codex",
    )
    expect(req.method).toBe("GET")
    expect(req.redirect).toBe("error")
    expect(req.headers.get(PAGE_TOKEN_HEADER)).toBe(page)
    expect(req.headers.has(OWNER_TOKEN_HEADER)).toBe(false)
  } finally {
    await handler.close()
  }
})
