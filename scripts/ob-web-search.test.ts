import { expect, test } from "bun:test"
import { join } from "node:path"

async function run(args: string[], url: string, token = "desktop-token") {
  const proc = Bun.spawn(
    ["sh", join(import.meta.dir, "ob-web-search.sh"), ...args],
    {
      env: {
        ...process.env,
        OPEN_BOT_CONTROL_URL: url,
        OPEN_BOT_LLM_TOKEN: token,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

test("help works without auth and bad queries fail locally", async () => {
  expect((await run(["--help"], "", "")).out).toContain("--json")
  for (const args of [
    [],
    [" "],
    ["a".repeat(1025)],
    ["--limit", "11", "q"],
    ["--provider", "other", "q"],
  ])
    expect((await run(args, "", "")).code).toBe(2)
})

test("desktop CLI sends authenticated JSON, prints sources or JSON, and reports failures", async () => {
  const calls: object[] = []
  const data = {
    provider: "brave",
    results: [
      { title: "Title", url: "https://example.com/", snippet: "Summary" },
    ],
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      calls.push({
        path: new URL(req.url).pathname,
        auth: req.headers.get("authorization"),
        body: await req.json(),
      })
      if (calls.length === 3) return Response.json({ results: [] })
      if (calls.length === 4)
        return Response.json({ error: "Search disabled" }, { status: 409 })
      if (calls.length === 5)
        return Response.json({ results: [] }, { status: 503 })
      if (calls.length >= 6)
        return Response.json(
          { error: "backend unavailable", results: [] },
          { status: calls.length === 6 ? 503 : 200 },
        )
      return Response.json(data)
    },
  })
  try {
    const url = server.url.href
    const human = await run(['quoted "words"', "café"], url)
    expect(human).toEqual({
      out: "1. Title\nhttps://example.com/\nSummary\n\n",
      err: "",
      code: 0,
    })
    const json = await run(["--limit", "3", "--json", "--", "-word"], url)
    expect(JSON.parse(json.out)).toEqual(data)
    expect(calls[0]).toEqual({
      path: "/api/web-search",
      auth: "Bearer desktop-token",
      body: { query: 'quoted "words" café', limit: 5 },
    })
    expect(calls[1]).toMatchObject({ body: { query: "-word", limit: 3 } })
    expect((await run(["none"], url)).out).toBe("No results.\n")
    expect(await run(["fail"], url)).toEqual({
      out: "",
      err: "ob-web-search: Search disabled\n",
      code: 1,
    })
    expect((await run(["--json", "failure"], url)).code).toBe(1)
    for (const args of [["failure"], ["--json", "failure"]])
      expect(await run(args, url)).toEqual({
        out: "",
        err: "ob-web-search: backend unavailable\n",
        code: 1,
      })
  } finally {
    server.stop(true)
  }
})
