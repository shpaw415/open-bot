import { describe, expect, test } from "bun:test"
import { HttpError } from "./http-error"
import {
  assertSkillInput,
  createVikingSkills,
  skillFileContent,
  unwrapVikingResult,
  vikingSkillList,
} from "./viking-skills"

const skill = {
  name: "search-web",
  description: "Search the web for current information",
  body: "# search-web\n\nSearch the web.",
}

function mockFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const result = handler(url, init)
    if (result instanceof Response) return result
    return Response.json(result)
  }) as typeof fetch
  return { calls, fetchImpl }
}

describe("viking skills", () => {
  test("lists only private user skills", async () => {
    const { calls, fetchImpl } = mockFetch(() => ({
      status: "ok",
      result: {
        skills: [
          {
            name: "search-web",
            description: "Search the web",
            uri: "viking://user/agent/skills/search-web",
          },
          {
            name: "shared",
            description: "Shared",
            uri: "viking://agent/skills/shared",
          },
          { name: "bare", description: "No uri" },
        ],
      },
    }))
    const skills = createVikingSkills(
      "http://10.0.0.2:1933",
      "user-key",
      fetchImpl,
    )
    await expect(skills.list()).resolves.toEqual([
      { name: "search-web", description: "Search the web" },
    ])
    expect(calls[0]?.url).toBe("http://10.0.0.2:1933/api/v1/skills")
    expect(new Headers(calls[0]?.init?.headers).get("x-api-key")).toBe(
      "user-key",
    )
  })

  test("reads the markdown body without frontmatter", async () => {
    const { fetchImpl } = mockFetch(() => ({
      status: "ok",
      result: {
        name: "search-web",
        description: "Search the web",
        content:
          "---\nname: search-web\ndescription: Search the web\n---\n\n# search-web\n",
      },
    }))
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.get("search-web")).resolves.toEqual({
      name: "search-web",
      description: "Search the web",
      body: "# search-web",
    })
  })

  test("rejects invalid skills before creating them", async () => {
    const { calls, fetchImpl } = mockFetch((url) => {
      if (url.endsWith("/validate")) {
        return {
          status: "ok",
          result: {
            valid: false,
            errors: [{ message: "description is required" }],
          },
        }
      }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.save({ ...skill, description: "ok" })).rejects.toThrow(
      "description is required",
    )
    expect(calls.map((call) => call.url)).toEqual([
      "http://viking:1933/api/v1/skills/validate",
    ])
  })

  test("creates a skill without blocking on indexing", async () => {
    let posted = false
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) posted = true
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return posted
          ? {
              status: "ok",
              result: {
                name: "search-web",
                description: skill.description,
                content: skill.body,
              },
            }
          : Response.json(
              { status: "error", error: { message: "not found" } },
              { status: 404 },
            )
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933/", "k", fetchImpl)
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: true })
    // Probes the name (absent), then posts. Nothing is deleted first: a
    // retry after a lost response overwrites in place instead of needing
    // the name cleared.
    expect(
      calls.map((call) => `${call.init?.method ?? "GET"} ${call.url}`),
    ).toEqual([
      "POST http://viking:1933/api/v1/skills/validate",
      "GET http://viking:1933/api/v1/skills/search-web?include_content=false&include_files=true",
      "POST http://viking:1933/api/v1/skills",
      "GET http://viking:1933/api/v1/skills/search-web?include_content=true&include_files=false",
    ])
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      data: {
        name: "search-web",
        description: skill.description,
        content: skill.body,
      },
      wait: false,
    })
  })
  test("replaces in place with one POST and no delete, so the old body never disappears (#222)", async () => {
    const updated = { ...skill, body: `${skill.body}\n\nUpdated.` }
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("include_files=true"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            files: [
              { name: ".abstract.md", path: ".abstract.md", kind: "summary" },
              { name: ".overview.md", path: ".overview.md", kind: "summary" },
              { name: "SKILL.md", path: "SKILL.md", kind: "definition" },
            ],
          },
        }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            description: skill.description,
            content: updated.body,
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.save(updated, "search-web")).resolves.toEqual({
      confirmed: true,
    })
    // OpenViking overwrites an existing skill in place, so the replace is
    // probe + POST + read-back. The delete-first sequence this replaced is
    // what made the skill's SKILL.md answer NOT_FOUND between the writes.
    expect(
      calls.map((call) => `${call.init?.method ?? "GET"} ${call.url}`),
    ).toEqual([
      "POST http://viking:1933/api/v1/skills/validate",
      "GET http://viking:1933/api/v1/skills/search-web?include_content=false&include_files=true",
      "POST http://viking:1933/api/v1/skills",
      "GET http://viking:1933/api/v1/skills/search-web?include_content=true&include_files=false",
    ])
  })

  test("a multi-file skill keeps the delete-and-restore replace", async () => {
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("include_files=true"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            files: [{ path: "SKILL.md" }, { path: "references/guide.md" }],
          },
        }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: { name: "search-web", content: skill.body },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await skills.save(skill, "search-web")
    // An in-place write would leave references/guide.md behind, so this
    // one still snapshots, deletes, posts and confirms.
    expect(calls.map((call) => call.init?.method ?? "GET")).toEqual([
      "POST",
      "GET",
      "GET",
      "DELETE",
      "POST",
      "GET",
    ])
  })

  test("an unreadable file listing never deletes: the replace is posted in place", async () => {
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("include_files=true"))
        return Response.json(
          { status: "error", error: { message: "boom" } },
          { status: 500 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: { name: "search-web", content: skill.body },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.save(skill, "search-web")).resolves.toEqual({
      confirmed: true,
    })
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
  })
  test("renames by adding the new skill and deleting the old one", async () => {
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            description: skill.description,
            content: skill.body,
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await skills.save(skill, "old-skill")
    expect(
      calls.map((call) => `${call.init?.method ?? "GET"} ${call.url}`),
    ).toEqual([
      "POST http://viking:1933/api/v1/skills/validate",
      "POST http://viking:1933/api/v1/skills",
      "DELETE http://viking:1933/api/v1/skills/old-skill",
      "GET http://viking:1933/api/v1/skills/search-web?include_content=true&include_files=false",
    ])
  })

  test("does not delete the old skill if the new one fails", async () => {
    const { calls, fetchImpl } = mockFetch((url) => {
      if (url.endsWith("/skills")) {
        return Response.json(
          { status: "error", error: { message: "name already exists" } },
          { status: 409 },
        )
      }
      return { status: "ok", result: { valid: true } }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.save(skill, "old-skill")).rejects.toThrow(
      "name already exists",
    )
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
  })

  test("deletes a skill", async () => {
    const { calls, fetchImpl } = mockFetch(() => ({
      status: "ok",
      result: { name: "search-web" },
    }))
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await skills.remove("search-web")
    expect(calls[0]?.init?.method).toBe("DELETE")
    expect(calls[0]?.url).toBe("http://viking:1933/api/v1/skills/search-web")
  })

  test("treats a 404 delete as gone and creates the skill anyway", async () => {
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: { name: "search-web", content: skill.body },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await skills.save(skill)
    expect(
      calls.some(
        (call) => call.init?.method === "POST" && call.url.endsWith("/skills"),
      ),
    ).toBe(true)
  })

  test("a replace waits out the indexing 409 with the previous revision still in place", async () => {
    let posts = 0
    const updated = { ...skill, body: `${skill.body}\n\nUpdated.` }
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        posts += 1
        if (posts < 3)
          return Response.json(
            { status: "error", error: { message: "conflict" } },
            { status: 409 },
          )
        return { status: "ok", result: {} }
      }
      if (method === "GET" && url.includes("include_files=true"))
        return { status: "ok", result: { name: "search-web", files: [] } }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            content: posts < 3 ? "# previous body" : updated.body,
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      deleteWaitMs: 5_000,
      deletePollDelayMs: 1,
      confirmAttempts: 1,
    })
    await expect(skills.save(updated, "search-web")).resolves.toEqual({
      confirmed: true,
    })
    expect(posts).toBe(3)
    // Nothing is deleted at any point: the conflicts are polled while the
    // previous revision stays readable.
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
  })
  test("save fails with a retryable error when the replace 409 never clears", async () => {
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (method === "POST" && url.endsWith("/skills"))
        return Response.json(
          { status: "error", error: { message: "conflict" } },
          { status: 409 },
        )
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      deleteWaitMs: 20,
      deletePollDelayMs: 1,
    })
    await expect(skills.save(skill)).rejects.toThrow("still being indexed")
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
  })
  test("confirm accepts the overview body when content is absent", async () => {
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            overview: skill.body,
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      confirmAttempts: 2,
      confirmPollDelayMs: 1,
    })
    await skills.save(skill)
  })

  test("confirm compares normalized: a newline-terminated body still matches", async () => {
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            // Frontmatter + the body with its trailing newline; skillBody()
            // hands back the trimmed body.
            content: `---\nname: search-web\ndescription: ${skill.description}\n---\n${skill.body}\n`,
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      confirmAttempts: 2,
      confirmPollDelayMs: 1,
    })
    await skills.save({ ...skill, body: `${skill.body}\n` })
  })

  test("save resolves unconfirmed when the read-back genuinely lags", async () => {
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: { name: "search-web", content: "# something else" },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      confirmAttempts: 2,
      confirmPollDelayMs: 1,
    })
    // The POST landed — the write is durable. A lagging read-back is a
    // receipt (confirmed:false), never a failure: the 502 here is what
    // triggered the field's blind save retries.
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: false })
  })

  test("replace rides out a rate-limited POST before confirming", async () => {
    let posts = 0
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        posts += 1
        if (posts < 3)
          return Response.json(
            { status: "error", error: { message: "rate limited" } },
            { status: 429 },
          )
        return { status: "ok", result: {} }
      }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: { name: "search-web", content: skill.body },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: true })
    expect(posts).toBe(3)
  })

  test("a failed replace leaves the previous content in place: nothing is deleted, so nothing is restored", async () => {
    const postBodies: string[] = []
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        postBodies.push(String(init?.body))
        return Response.json(
          { status: "error", error: { message: "rate limited" } },
          { status: 429 },
        )
      }
      if (method === "GET" && url.includes("include_files=true"))
        return {
          status: "ok",
          result: { name: "search-web", files: [{ path: "SKILL.md" }] },
        }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            description: "old",
            content: "# previous body",
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill, "search-web")).rejects.toThrow(
      "rate limited",
    )
    // Only the replace attempts. The previous body is still the one
    // upstream, so there is no rollback write and no loss to report.
    expect(postBodies.length).toBe(3)
    expect(calls.some((call) => call.init?.method === "DELETE")).toBe(false)
  })

  test("a failed replace of a multi-file skill restores the previous content instead of losing it", async () => {
    const postBodies: string[] = []
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        postBodies.push(String(init?.body))
        // The rate limit is transient: the replace attempts fail, the
        // rollback (carrying the previous body) lands.
        if (String(init?.body).includes("# previous body"))
          return { status: "ok", result: {} }
        return Response.json(
          { status: "error", error: { message: "rate limited" } },
          { status: 429 },
        )
      }
      if (method === "DELETE") return { status: "ok", result: {} }
      if (method === "GET" && url.includes("include_files=true"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            files: [{ path: "SKILL.md" }, { path: "references/guide.md" }],
          },
        }
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            description: "old",
            content: "# previous body",
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill, "search-web")).rejects.toThrow(
      "previous content is still in place",
    )
    // 3 replace attempts + 1 successful rollback; the last POST carries the
    // snapshotted previous body.
    expect(postBodies.length).toBe(4)
    expect(JSON.parse(postBodies[3]).data.content).toBe("# previous body")
  })
  test("a failed multi-file replace whose rollback also fails names the loss", async () => {
    // Only the delete-and-restore branch can lose anything: the delete lands
    // (the skill is really gone afterwards) and every
    // POST fails — the one world where "re-save now" is the truth.
    let deleted = false
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills"))
        return Response.json(
          { status: "error", error: { message: "server error" } },
          { status: 500 },
        )
      if (method === "GET" && url.includes("include_files=true"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            files: [{ path: "SKILL.md" }, { path: "references/guide.md" }],
          },
        }
      if (method === "DELETE") {
        deleted = true
        return { status: "ok", result: {} }
      }
      if (method === "GET" && url.includes("/api/v1/skills/search-web")) {
        if (deleted)
          return Response.json(
            { status: "error", error: { message: "not found" } },
            { status: 404 },
          )
        return {
          status: "ok",
          result: { name: "search-web", content: "# previous body" },
        }
      }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill)).rejects.toThrow(
      "restoring the previous content failed too",
    )
  })

  test("a failed first-time save does not attempt a rollback", async () => {
    let posts = 0
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        posts += 1
        return Response.json(
          { status: "error", error: { message: "boom" } },
          { status: 500 },
        )
      }
      return Response.json(
        { status: "error", error: { message: "not found" } },
        { status: 404 },
      )
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    // No snapshot exists (the skill was absent), so the raw error surfaces
    // after the bounded POST retries — no phantom rollback POSTs.
    await expect(skills.save(skill)).rejects.toThrow("boom")
    expect(posts).toBe(3)
  })

  test("a POST that times out after landing is reconciled, not retried or rolled back", async () => {
    let posts = 0
    let landed = false
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        posts += 1
        landed = true
        const timeout = new Error("The operation timed out.")
        timeout.name = "TimeoutError"
        throw timeout
      }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web"))
        return {
          status: "ok",
          result: {
            name: "search-web",
            content: landed ? skill.body : "# previous body",
          },
        }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: true })
    // Exactly one POST: no duplicate write, no rollback over the new body.
    expect(posts).toBe(1)
  })

  test("a timed-out POST that landed behind frontmatter/CRLF is still reconciled (#115)", async () => {
    let posts = 0
    let landed = false
    let reconcileGets = 0
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "POST" && url.endsWith("/skills")) {
        posts += 1
        landed = true
        const timeout = new Error("The operation timed out.")
        timeout.name = "TimeoutError"
        throw timeout
      }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web")) {
        if (!landed)
          return {
            status: "ok",
            result: { name: "search-web", content: "# previous body" },
          }
        // First reconcile read still 404s (indexing), then the stored file
        // shows up wrapped in regenerated frontmatter with CRLF endings —
        // byte-different from the input, semantically the same body.
        reconcileGets += 1
        if (reconcileGets === 1)
          return Response.json(
            { status: "error", error: { message: "not found" } },
            { status: 404 },
          )
        return {
          status: "ok",
          result: {
            name: "search-web",
            content: `---\r\nname: search-web\r\n---\r\n${skill.body.replaceAll("\n", "\r\n")}\r\n`,
          },
        }
      }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      postRetryDelayMs: 1,
      confirmPollDelayMs: 1,
    })
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: true })
    // No rollback POST over the landed body, no "re-save now" error.
    expect(posts).toBe(1)
  })

  test("an OpenViking timeout is a distinct 504, not 'not reachable'", async () => {
    const { fetchImpl } = mockFetch(() => {
      const timeout = new Error("The operation timed out.")
      timeout.name = "TimeoutError"
      throw timeout
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    const error = await skills.get("search-web").catch((caught) => caught)
    expect(error).toBeInstanceOf(HttpError)
    expect((error as HttpError).status).toBe(504)
    expect((error as HttpError).code).toBe("viking_timeout")
    expect((error as HttpError).message).toContain("read back")
  })

  test("confirm read-back is time-bounded even with many attempts configured", async () => {
    let gets = 0
    const { fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (url.endsWith("/validate"))
        return { status: "ok", result: { valid: true } }
      if (method === "DELETE")
        return Response.json(
          { status: "error", error: { message: "not found" } },
          { status: 404 },
        )
      if (method === "GET" && url.includes("/api/v1/skills/search-web")) {
        gets += 1
        return {
          status: "ok",
          result: { name: "search-web", content: "# something else" },
        }
      }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      confirmAttempts: 500,
      confirmPollDelayMs: 5,
      confirmBudgetMs: 30,
    })
    await expect(skills.save(skill)).resolves.toEqual({ confirmed: false })
    expect(gets).toBeLessThan(100)
  })

  test("remove retries the indexing 409 instead of leaving the skill behind", async () => {
    let deletes = 0
    const { calls, fetchImpl } = mockFetch((url, init) => {
      const method = init?.method ?? "GET"
      if (method === "DELETE") {
        deletes += 1
        if (deletes < 3)
          return Response.json(
            { status: "error", error: { message: "conflict" } },
            { status: 409 },
          )
        return { status: "ok", result: {} }
      }
      return { status: "ok", result: {} }
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl, {
      deleteWaitMs: 5_000,
      deletePollDelayMs: 1,
    })
    await skills.remove("search-web")
    expect(deletes).toBe(3)
  })

  test("rejects reserved and empty skills locally", () => {
    expect(() => assertSkillInput({ ...skill, name: "desktop" })).toThrow(
      HttpError,
    )
    expect(() => assertSkillInput({ ...skill, name: "shortcut" })).toThrow(
      "shortcut is a built-in skill",
    )
    expect(() => assertSkillInput({ ...skill, name: "refine" })).toThrow(
      "refine is a built-in skill",
    )
    expect(() =>
      assertSkillInput({ ...skill, name: "shortcut-open-mail" }),
    ).not.toThrow()
    expect(() => assertSkillInput({ ...skill, description: "" })).toThrow(
      "description is required",
    )
    expect(() => assertSkillInput({ ...skill, body: "  " })).toThrow(
      "skill body is required",
    )
  })

  test("rejects bodies linking companion files a single-file skill cannot ship (#127)", async () => {
    const { danglingSkillRefs } = await import("./viking-skills")
    expect(
      danglingSkillRefs("Format: [review-format.md](review-format.md)"),
    ).toEqual(["review-format.md"])
    expect(
      danglingSkillRefs(
        "[a](./refs/a.md) [b](../shared/b.md) [c](scripts/run.sh)",
      ),
    ).toEqual(["./refs/a.md", "../shared/b.md", "scripts/run.sh"])
    // Not dangling: web, anchors, app schemes, absolute desktop paths, self.
    expect(
      danglingSkillRefs(
        "[w](https://example.test/x.md) [a](#section) [o](open-bot://screen) [p](/home/agent/x.md) [s](SKILL.md) [v](viking://resources/x)",
      ),
    ).toEqual([])
    // Code fences and inline code discuss paths; they are not links to load.
    expect(
      danglingSkillRefs(
        "```md\n[x](example.md)\n```\nUse `[y](also-example.md)` syntax",
      ),
    ).toEqual([])
    expect(() =>
      assertSkillInput({
        ...skill,
        body: "The format lives in [review-format.md](review-format.md).",
      }),
    ).toThrow("review-format.md")
    expect(() =>
      assertSkillInput({
        ...skill,
        body: "All inline. See [docs](https://example.test).",
      }),
    ).not.toThrow()
  })

  test("rejects bare references/ companion mentions links miss (#131)", async () => {
    const { danglingSkillRefs } = await import("./viking-skills")
    // The reported github skill sent readers to a bundle file in prose /
    // a code span, never as a markdown link — the #127 guard saw nothing.
    expect(
      danglingSkillRefs(
        "Before creating a repo, read `references/repo-management.md`.",
      ),
    ).toEqual(["references/repo-management.md"])
    expect(
      danglingSkillRefs("Lire references/repo-management.md avant tout."),
    ).toEqual(["references/repo-management.md"])
    expect(
      danglingSkillRefs("See ./references/api.md for the shapes."),
    ).toEqual(["./references/api.md"])
    // Not companion files: absolute paths, URLs, and project-tree paths
    // that merely contain a references/ segment mid-path.
    expect(
      danglingSkillRefs(
        "Edit `/home/agent/references/x.md`, see https://example.test/references/x.md and `src/references.ts`.",
      ),
    ).toEqual([])
    // Fenced examples stay discussion, like the link rule.
    expect(
      danglingSkillRefs("```md\nread `references/example.md`\n```"),
    ).toEqual([])
    expect(() =>
      assertSkillInput({
        ...skill,
        body: "Read `references/repo-management.md` before creating a repo.",
      }),
    ).toThrow("references/repo-management.md")
  })

  test("bare prose alternatives without a file extension are not companion refs (#251)", async () => {
    const { danglingSkillRefs } = await import("./viking-skills")
    // The reported refine procedure used "reference/history" as ordinary
    // prose — no extension, no file to ship.
    expect(
      danglingSkillRefs("Store it under reference/history or journal."),
    ).toEqual([])
    // A real bundle file keeps the guard.
    expect(danglingSkillRefs("Store it under reference/history.md")).toEqual([
      "reference/history.md",
    ])
  })
})

test("skillFileContent renders a loader-discoverable SKILL.md (#15/#19)", () => {
  const content = skillFileContent({
    name: "reverse-engineer-anything",
    description: "Reverse engineer binaries: triage, then deep dive",
    body: "# REA\n\nSteps.",
  })
  expect(content.startsWith("---\nname: reverse-engineer-anything\n")).toBe(
    true,
  )
  expect(content).toContain(
    "description: Reverse engineer binaries: triage, then deep dive\n---\n",
  )
  expect(content.endsWith("# REA\n\nSteps.\n")).toBe(true)
  // A body that already carries frontmatter is not double-wrapped.
  const wrapped = skillFileContent({
    name: "rea",
    description: "d",
    body: "---\nname: rea\n---\n\nBody",
  })
  expect(wrapped.match(/^---$/gm)?.length).toBe(2)
  expect(wrapped).toContain("Body")
})

describe("viking response shapes", () => {
  test("unwrapVikingResult unwraps the result envelope only", () => {
    expect(unwrapVikingResult({ status: "ok", result: { a: 1 } })).toEqual({
      a: 1,
    })
    expect(unwrapVikingResult({ skills: [] })).toEqual({ skills: [] })
    expect(unwrapVikingResult(null)).toBeNull()
  })

  test("vikingSkillList reads the current envelope", () => {
    expect(
      vikingSkillList({
        status: "ok",
        result: {
          root_uris: ["viking://user/agent/skills"],
          skills: [
            {
              name: "search-web",
              uri: "viking://user/agent/skills/search-web",
            },
          ],
          total: 1,
        },
      }),
    ).toEqual([
      { name: "search-web", uri: "viking://user/agent/skills/search-web" },
    ])
  })

  test("vikingSkillList accepts the legacy bare shapes", () => {
    expect(vikingSkillList({ skills: [{ name: "a" }] })).toEqual([
      { name: "a" },
    ])
    expect(vikingSkillList([{ name: "a" }])).toEqual([{ name: "a" }])
  })

  test("vikingSkillList answers empty for junk instead of throwing", () => {
    expect(vikingSkillList(null)).toEqual([])
    expect(vikingSkillList(undefined)).toEqual([])
    expect(vikingSkillList({})).toEqual([])
    expect(vikingSkillList({ result: "not-an-object" })).toEqual([])
    expect(
      vikingSkillList({ status: "ok", result: { skills: "nope" } }),
    ).toEqual([])
  })

  test("list() sees skills riding the envelope", async () => {
    const { fetchImpl } = mockFetch(() => ({
      status: "ok",
      result: {
        skills: [
          {
            name: "search-web",
            description: "Search the web",
            uri: "viking://user/agent/skills/search-web",
          },
        ],
      },
    }))
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    await expect(skills.list()).resolves.toEqual([
      { name: "search-web", description: "Search the web" },
    ])
  })
})

describe("viking timeout diagnostics (#28)", () => {
  test("timeout errors name the endpoint and elapsed time", async () => {
    const { fetchImpl } = mockFetch(() => {
      const timeout = new Error("The operation timed out.")
      timeout.name = "TimeoutError"
      throw timeout
    })
    const skills = createVikingSkills("http://viking:1933", "k", fetchImpl)
    const error = await skills.get("search-web").catch((caught) => caught)
    expect((error as HttpError).message).toContain(
      "GET /api/v1/skills/search-web",
    )
    expect((error as HttpError).message).toMatch(/after \d+ms/)
  })
})
