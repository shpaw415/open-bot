import { expect, test } from "bun:test"
import { teach, teachPlugin, teachPrompt } from "./teach"

const draft = {
  name: "weekly-review",
  description: "Summarize the week",
  body: "Check {{folder}} and report exceptions.",
}

test("lesson export uses only validated skill fields and filters private values", () => {
  const plugin = teachPlugin({
    ...draft,
    body: "Open ~/sensitive/file and send to a@example.org. https://a:pw@site.test/path?private=value",
    tools: ["bad"],
    cron: [{}],
  })
  expect(JSON.stringify(plugin)).not.toMatch(
    /sensitive|example.org|pw@|private|tools|cron/,
  )
  expect(plugin.skills[0]?.body).toContain("{{path}}")
  expect(
    teachPlugin({ ...draft, trigger: "thread.created" }).hooks?.[0]?.event,
  ).toBe("thread.created")
  expect(() =>
    teachPrompt({ source: "ok", frames: ["https://site.test"] }),
  ).toThrow()
  expect(() =>
    teachPrompt({
      source: "ok",
      frames: Array(9).fill("data:image/jpeg;base64,/9j/"),
    }),
  ).toThrow()
})

test("drafts use a tool-denied child, reject CLI execution and clean up malformed responses", async () => {
  const requests: string[] = []
  const bodies: unknown[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      requests.push(`${req.method} ${path}`)
      if (req.method === "POST") bodies.push(await req.json())
      if (path.endsWith("message"))
        return Response.json({
          parts: [
            { type: "reasoning", text: "private" },
            {
              type: "text",
              text: bodies.length === 2 ? JSON.stringify(draft) : "not JSON",
            },
          ],
        })
      return Response.json({
        id: req.method === "GET" ? "ses_example" : "ses_child",
      })
    },
  })
  const run = (providerID: string) =>
    teach(
      { sessionId: "ses_example", action: "draft", source: "password=hunter2" },
      "user",
      { providerID, modelID: "m" },
      new AbortController().signal,
      async () => ({ base: server.url.origin, headers: {} }),
    )
  try {
    await expect(run("claude-code")).rejects.toThrow("native")
    expect(requests).toHaveLength(0)
    expect(await run("native")).toEqual(draft)
    expect(bodies[0]).toMatchObject({
      parentID: "ses_example",
      permission: [{ permission: "*", pattern: "*", action: "deny" }],
    })
    expect(JSON.stringify(bodies)).not.toContain("hunter2")
    await expect(run("native")).rejects.toThrow("invalid skill")
    expect(requests.filter((s) => s.startsWith("DELETE"))).toEqual(
      Array(2).fill("DELETE /session/ses_child"),
    )
  } finally {
    await server.stop(true)
  }
})
