import { describe, expect, test } from "bun:test"
import {
  classifySemanticProbe,
  parseStatusTable,
  parseVikingObserver,
  probeVikingHealth,
  type VikingHealth,
  type VikingSemanticOutcome,
} from "./viking-health"
import { vikingUserKey } from "./viking-user"

function okJson(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status })
}

// Bun's `typeof fetch` carries a preconnect member test doubles lack; the
// cast keeps the mocks minimal (same pattern as viking-skills.test.ts).
function asFetch(
  impl: (input: RequestInfo | URL) => Promise<Response>,
): typeof fetch {
  return impl as typeof fetch
}

const QUEUE_TABLE =
  "Queue                 Pending  In Progress  Processed  Errors  Total\nEmbedding             0        0            10         0       10\nSemantic              1        2            10         3       16\nTOTAL                 1        2            20         3       26"

// The format the LIVE server actually draws (2026-11-06 field capture): an
// ASCII box table between "+---+" rules, quite unlike the docs' aligned
// example above. Regression: the first parser shredded these into pipes.
const QUEUE_BOX_TABLE = `+---------------+---------+-------------+-----------+---------+--------+-------+
| Queue         | Pending | In Progress | Processed | Requeued | Errors | Total |
+---------------+---------+-------------+-----------+----------+--------+-------+
| Embedding     | 0       | 0           | 4         | 0        | 0      | 4     |
| Semantic      | 0       | 0           | 2         | 0        | 0      | 2     |
| SessionCommit | 1       | 0           | 0         | 0        | 0      | 1     |
| TOTAL         | 1       | 0           | 6         | 0        | 0      | 7     |
+---------------+---------+-------------+-----------+----------+--------+-------+`

const VIKINGDB_BOX_TABLE = `+--------------+-------------+--------------+--------+
| Collection   | Index Count | Vector Count | Status |
+--------------+-------------+--------------+--------+
| context      | 1           | 55           | OK     |
| projects     | 2           | 1204         | OK     |
| TOTAL        | 3           | 1259         |        |
+--------------+-------------+--------------+--------+`

const VIKINGDB_TABLE =
  "Collection  Index Count  Vector Count  Status\ncontext     1            55            OK\nTOTAL       1            55"

const OBSERVER_HEALTHY = {
  status: "ok",
  result: {
    is_healthy: true,
    errors: [],
    components: {
      queue: {
        name: "queue",
        is_healthy: true,
        has_errors: false,
        status: QUEUE_TABLE,
      },
      vikingdb: {
        name: "vikingdb",
        is_healthy: true,
        has_errors: false,
        status: VIKINGDB_TABLE,
      },
      lock: {
        name: "lock",
        is_healthy: true,
        has_errors: false,
        status: "...",
      },
      models: {
        name: "models",
        is_healthy: false,
        has_errors: true,
        status:
          "provider_model         healthy  detail\ndense_embedding        yes      ok\nvlm                    no       timeout",
      },
    },
  },
  time: 0.1,
}

describe("parseStatusTable", () => {
  test("parses the queue table with multi-word headers", () => {
    const table = parseStatusTable(QUEUE_TABLE)
    expect(table).not.toBeNull()
    expect(table?.columns).toEqual([
      "Queue",
      "Pending",
      "In Progress",
      "Processed",
      "Errors",
      "Total",
    ])
    expect(table?.rows).toEqual([
      ["Embedding", "0", "0", "10", "0", "10"],
      ["Semantic", "1", "2", "10", "3", "16"],
      ["TOTAL", "1", "2", "20", "3", "26"],
    ])
  })

  test("parses the vikingdb table", () => {
    const table = parseStatusTable(VIKINGDB_TABLE)
    expect(table?.columns).toEqual([
      "Collection",
      "Index Count",
      "Vector Count",
      "Status",
    ])
    expect(table?.rows[0]).toEqual(["context", "1", "55", "OK"])
  })

  test("parses the live box-table format (pipes and +---+ rules)", () => {
    const table = parseStatusTable(QUEUE_BOX_TABLE)
    expect(table?.columns).toEqual([
      "Queue",
      "Pending",
      "In Progress",
      "Processed",
      "Requeued",
      "Errors",
      "Total",
    ])
    expect(table?.rows).toEqual([
      ["Embedding", "0", "0", "4", "0", "0", "4"],
      ["Semantic", "0", "0", "2", "0", "0", "2"],
      ["SessionCommit", "1", "0", "0", "0", "0", "1"],
      ["TOTAL", "1", "0", "6", "0", "0", "7"],
    ])
  })

  test("box-table rules never leak into rows or headers", () => {
    const table = parseStatusTable(VIKINGDB_BOX_TABLE)
    expect(table?.columns).toEqual([
      "Collection",
      "Index Count",
      "Vector Count",
      "Status",
    ])
    expect(
      table?.rows.every((row) => row.every((cell) => !cell.includes("+"))),
    ).toBe(true)
    expect(table?.rows).toHaveLength(3)
  })

  test("parses the live vikingdb key-value block", () => {
    const table = parseStatusTable(
      "Account: default\nBackend: local\nCollection: context\nIndex: default\nDimension: 1024\nVector count: 24",
    )
    expect(table?.columns).toEqual(["Setting", "Value"])
    expect(table?.rows).toEqual([
      ["Account", "default"],
      ["Backend", "local"],
      ["Collection", "context"],
      ["Index", "default"],
      ["Dimension", "1024"],
      ["Vector count", "24"],
    ])
  })

  test("lock key-value lines become a table", () => {
    const table = parseStatusTable(
      "Active locks: 0\nWaiting locks: 0\nConflicts: 0",
    )
    expect(table?.rows).toEqual([
      ["Active locks", "0"],
      ["Waiting locks", "0"],
      ["Conflicts", "0"],
    ])
  })

  test("filesystem: first section wins; a repeated header opens a new section", () => {
    const status = `Mount: /local (plugin: localfs)
============================================
+-------------+-------+
| Operation   | Count |
+-------------+-------+
| read        | 12    |
| stat        | 88    |
+-------------+-------+
+-------------+-------+
| Operation   | Count |
+-------------+-------+
| read        | 99    |
+-------------+-------+`
    const table = parseStatusTable(status)
    // The "Mount" lead line is skipped (a one-line kv block is not a
    // table), the first Operation table wins, the duplicate section is cut.
    expect(table?.columns).toEqual(["Operation", "Count"])
    expect(table?.rows).toEqual([
      ["read", "12"],
      ["stat", "88"],
    ])
  })

  test("values containing colons survive the key-value split", () => {
    const table = parseStatusTable(
      "Path: /data/viking\nLast error: timeout: connection refused",
    )
    expect(table?.rows).toEqual([
      ["Path", "/data/viking"],
      ["Last error", "timeout: connection refused"],
    ])
  })

  test("skips blank lines and tolerates a leading non-table line", () => {
    const table = parseStatusTable("\n[queue] (healthy)\n\nA  B\n1  2\n")
    expect(table?.columns).toEqual(["A", "B"])
    expect(table?.rows).toEqual([["1", "2"]])
  })

  test("null on free-form or single-column text", () => {
    expect(parseStatusTable("...")).toBeNull()
    expect(parseStatusTable("single line")).toBeNull()
    expect(parseStatusTable("Header\n")).toBeNull()
    expect(parseStatusTable("")).toBeNull()
  })
})

describe("parseVikingObserver", () => {
  test("reads the envelope and parses each component table", () => {
    const report = parseVikingObserver(OBSERVER_HEALTHY)
    expect(report).not.toBeNull()
    expect(report?.healthy).toBe(true)
    expect(report?.errors).toEqual([])
    const queue = report?.components.find((c) => c.name === "queue")
    expect(queue?.columns[1]).toBe("Pending")
    expect(queue?.rows).toHaveLength(3)
    const lock = report?.components.find((c) => c.name === "lock")
    expect(lock?.columns).toEqual([])
    expect(lock?.rows).toEqual([])
    expect(lock?.status).toBe("...")
    const models = report?.components.find((c) => c.name === "models")
    expect(models?.healthy).toBe(false)
    expect(models?.rows[1]).toEqual(["vlm", "no", "timeout"])
  })

  test("accepts the bare result shape and component-name fallback", () => {
    const report = parseVikingObserver({
      is_healthy: false,
      errors: ["embedding down", { message: "vlm timeout" }, "embedding down"],
      components: {
        vikingdb: { is_healthy: false, has_errors: true, status: "" },
      },
    })
    expect(report?.healthy).toBe(false)
    // Deduped, order preserved.
    expect(report?.errors).toEqual(["embedding down", "vlm timeout"])
    // A component without a name field falls back to the entry key.
    expect(report?.components[0]?.name).toBe("vikingdb")
  })

  test("null on nothing recognizable", () => {
    expect(parseVikingObserver(null)).toBeNull()
    expect(parseVikingObserver({})).toBeNull()
    expect(parseVikingObserver({ result: { components: {} } })).toBeNull()
    expect(parseVikingObserver("ok")).toBeNull()
  })

  test("keeps realistic tables unclipped; clips only pathological sizes", () => {
    const report = parseVikingObserver({
      is_healthy: false,
      errors: ["x".repeat(500)],
      components: {
        queue: {
          is_healthy: true,
          has_errors: false,
          status: "y".repeat(9000),
        },
      },
    })
    expect(report?.errors[0]?.length).toBeLessThanOrEqual(301)
    // 9000 chars clips at the 8000 guard; a realistic 500-char table rides
    // along whole — the dashboard shows everything.
    expect(report?.components[0]?.status.length).toBe(8001)
    const realistic = parseVikingObserver({
      is_healthy: true,
      errors: [],
      components: {
        queue: { is_healthy: true, has_errors: false, status: QUEUE_TABLE },
      },
    })
    expect(realistic?.components[0]?.status).toBe(QUEUE_TABLE)
  })
})

describe("probeVikingHealth", () => {
  test("healthy observer report maps to status healthy with parsed tables", async () => {
    const health = await probeVikingHealth(
      "http://viking:1933/",
      "root",
      asFetch(async () => okJson(OBSERVER_HEALTHY)),
    )
    expect(health.status).toBe("healthy")
    expect(health.components).toHaveLength(4)
    expect(health.components[0]?.columns.length).toBeGreaterThan(1)
    expect(health.detail).toBe("")
  })

  test("unhealthy observer report carries errors", async () => {
    const health = await probeVikingHealth(
      "http://viking:1933",
      "root",
      asFetch(async () =>
        okJson({
          result: {
            is_healthy: false,
            errors: ["vikingdb missing records"],
            components: {},
          },
        }),
      ),
    )
    expect(health.status).toBe("unhealthy")
    expect(health.errors).toEqual(["vikingdb missing records"])
  })

  test("observer failure falls back to /health: up", async () => {
    const urls: string[] = []
    const health = await probeVikingHealth(
      "http://viking:1933",
      "root",
      asFetch(async (input) => {
        const url = String(input)
        urls.push(url)
        if (url.endsWith("/api/v1/observer/system"))
          return new Response("nope", { status: 404 })
        if (url.endsWith("/api/v1/search/find")) return okJson(FIND_OK)
        return new Response("ok", { status: 200 })
      }),
    )
    // A server that answers /health is up, so the search probe runs next.
    expect(urls).toEqual([
      "http://viking:1933/api/v1/observer/system",
      "http://viking:1933/health",
      "http://viking:1933/api/v1/search/find",
    ])
    expect(health.status).toBe("up")
    expect(health.detail).toContain("observer unavailable (404)")
    expect(health.semantic?.state).toBe("ok")
  })

  test("both fail: down with combined detail", async () => {
    const health = await probeVikingHealth(
      "http://viking:1933",
      "root",
      asFetch(async () => {
        throw new Error("connection refused")
      }),
    )
    expect(health.status).toBe("down")
    expect(health.detail).toContain("connection refused")
  })

  test("observer ok but unparseable body falls back to /health", async () => {
    const health: VikingHealth = await probeVikingHealth(
      "http://viking:1933",
      "root",
      asFetch(async (input) =>
        String(input).endsWith("/health")
          ? okJson({ ok: true })
          : okJson({ status: "ok", result: { unexpected: true } }),
      ),
    )
    expect(health.status).toBe("up")
  })
})

// ── semantic probe (#273) ─────────────────────────────────────────────────
// Every body below is the deployed OpenViking build's wire shape (v0.4.23,
// rev df32bf6e), captured in a throwaway container of that image: a rejected
// desktop key and a dead upstream provider credential are BOTH HTTP 401 and
// differ only in the error body.

const FIND_OK = {
  status: "ok",
  result: { memories: [], resources: [], skills: [], total: 0 },
}

const KEY_REJECTED = {
  status: "error",
  result: null,
  error: { code: "UNAUTHENTICATED", message: "Invalid API Key", details: {} },
  telemetry: null,
  profile: null,
}

const UPSTREAM_401 = {
  status: "error",
  result: null,
  error: {
    code: "UNAUTHENTICATED",
    message:
      "Upstream model authentication failed (HTTP 401): OpenAI API error 401 Authentication error (code 10000)",
    details: {
      upstream_message:
        "OpenAI API error 401 Authentication error (code 10000)",
      upstream_status_code: 401,
      upstream_error_type: "AuthenticationError",
    },
  },
  telemetry: null,
  profile: null,
}

const UPSTREAM_429 = {
  status: "error",
  result: null,
  error: {
    code: "RESOURCE_EXHAUSTED",
    message:
      "Upstream model quota or rate limit exceeded (HTTP 429): rate limit exceeded",
    details: {
      upstream_message: "rate limit exceeded",
      upstream_status_code: 429,
      upstream_error_type: "RateLimitError",
    },
  },
}

const response = (status: number, body: unknown): VikingSemanticOutcome => ({
  kind: "response",
  status,
  body,
})

describe("classifySemanticProbe", () => {
  test("a 2xx ok envelope is ok", () => {
    expect(classifySemanticProbe(response(200, FIND_OK))).toEqual({
      state: "ok",
      status: 200,
      detail: "",
    })
  })

  test("401 with OpenViking's own key error is auth, not an upstream failure", () => {
    for (const status of [401, 403]) {
      const verdict = classifySemanticProbe(response(status, KEY_REJECTED))
      expect(verdict.state).toBe("auth")
      expect(verdict.status).toBe(status)
      expect(verdict.detail).toContain("this desktop's key")
    }
  })

  test("the same 401 carrying an upstream status is upstream_credential", () => {
    const verdict = classifySemanticProbe(response(401, UPSTREAM_401))
    expect(verdict.state).toBe("upstream_credential")
    expect(verdict.status).toBe(401)
    // The provider's own words ride along; the server's label is not repeated.
    expect(verdict.detail).toContain("provider rejected")
    expect(verdict.detail).toContain("(HTTP 401)")
    expect(verdict.detail).toContain(
      "OpenAI API error 401 Authentication error (code 10000)",
    )
    expect(verdict.detail).not.toContain("Upstream model authentication")
  })

  test("a 403 from the provider is upstream_credential too", () => {
    expect(classifySemanticProbe(response(403, UPSTREAM_401)).state).toBe(
      "upstream_credential",
    )
  })

  test("quota, rate limit and other provider failures are upstream", () => {
    const verdict = classifySemanticProbe(response(429, UPSTREAM_429))
    expect(verdict.state).toBe("upstream")
    expect(verdict.detail).toContain("(HTTP 429)")
    expect(verdict.detail).toContain("rate limit exceeded")
  })

  test("the 'Upstream model' label alone marks an upstream failure", () => {
    const verdict = classifySemanticProbe(
      response(500, {
        status: "error",
        error: { code: "INTERNAL", message: "Upstream model error: boom" },
      }),
    )
    expect(verdict.state).toBe("upstream")
    expect(verdict.detail).toContain("boom")
  })

  test("a key word in an own-auth message never flips it to upstream", () => {
    // No upstream status, no label: still the desktop's key.
    const verdict = classifySemanticProbe(
      response(401, {
        status: "error",
        error: {
          code: "UNAUTHENTICATED",
          message: "Unauthorized: Invalid API key",
          details: { reason: "unauthorized" },
        },
      }),
    )
    expect(verdict.state).toBe("auth")
  })

  test("an upstream status outside 100-599 is ignored", () => {
    const verdict = classifySemanticProbe(
      response(401, {
        status: "error",
        error: {
          code: "UNAUTHENTICATED",
          message: "Invalid API Key",
          details: { upstream_status_code: 9999 },
        },
      }),
    )
    expect(verdict.state).toBe("auth")
  })

  test("timeout is slow and names the tool error", () => {
    const verdict = classifySemanticProbe({ kind: "timeout" })
    expect(verdict).toEqual({
      state: "slow",
      status: null,
      detail: expect.stringContaining("-32001"),
    })
  })

  test("a connection failure is unavailable", () => {
    const verdict = classifySemanticProbe({
      kind: "network",
      message: "connection refused",
    })
    expect(verdict.state).toBe("unavailable")
    expect(verdict.detail).toBe("connection refused")
    expect(
      classifySemanticProbe({ kind: "network", message: "" }).detail,
    ).toContain("could not be reached")
  })

  test("a missing route is unsupported", () => {
    expect(classifySemanticProbe(response(404, null)).state).toBe("unsupported")
    expect(
      classifySemanticProbe(response(405, "Method Not Allowed")).state,
    ).toBe("unsupported")
  })

  test("anything else is error, including a 2xx without an ok envelope", () => {
    expect(
      classifySemanticProbe(response(200, { status: "error" })).state,
    ).toBe("error")
    expect(classifySemanticProbe(response(500, null)).state).toBe("error")
    expect(classifySemanticProbe(response(500, "oops")).state).toBe("error")
    expect(classifySemanticProbe(response(400, KEY_REJECTED)).state).toBe(
      "error",
    )
    expect(classifySemanticProbe(response(502, null)).detail).toBe(
      "search answered HTTP 502",
    )
  })

  test("a provider message never carries key material or an API base", () => {
    const verdict = classifySemanticProbe(
      response(401, {
        status: "error",
        error: {
          code: "UNAUTHENTICATED",
          message: "Upstream model authentication failed (HTTP 401)",
          details: {
            upstream_status_code: 401,
            upstream_message:
              "Incorrect API key provided: sk-proj-abcdefghijklmnopqrstuvwx1234",
            vlm_api_base: "https://secret-gateway.internal/v1",
            vlm_model: "probe-vlm",
          },
        },
      }),
    )
    expect(verdict.state).toBe("upstream_credential")
    expect(verdict.detail).not.toContain("sk-proj-abc")
    expect(verdict.detail).toContain("[redacted:")
    expect(verdict.detail).not.toContain("secret-gateway")
  })

  test("a runaway provider message is clipped", () => {
    const verdict = classifySemanticProbe(
      response(500, {
        status: "error",
        error: {
          code: "INTERNAL",
          message: `Upstream model error: ${"x".repeat(5000)}`,
        },
      }),
    )
    expect(verdict.detail.length).toBeLessThan(400)
  })
})

// Records every call the probe makes: method, headers, body.
function recordingFetch(
  answer: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    return await answer(url, init)
  }) as unknown as typeof fetch
  return { calls, impl }
}

const isFind = (url: string) => url.endsWith("/api/v1/search/find")

describe("probeVikingHealth: semantic search", () => {
  test("asks find with the scoped user key, the peer header and limit 1", async () => {
    const { calls, impl } = recordingFetch((url) =>
      okJson(isFind(url) ? FIND_OK : OBSERVER_HEALTHY),
    )
    const health = await probeVikingHealth("http://viking:1933", "root", impl, {
      peerId: "user-abc",
    })
    expect(calls.map((call) => call.url)).toEqual([
      "http://viking:1933/api/v1/observer/system",
      "http://viking:1933/api/v1/search/find",
    ])
    const find = calls[1]?.init
    expect(find?.method).toBe("POST")
    // The desktop's scoped user key — never the root key.
    const headers = find?.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${vikingUserKey("root")}`)
    expect(headers.authorization).not.toContain("Bearer root")
    expect(headers["x-api-key"]).toBeUndefined()
    expect(headers["x-openviking-actor-peer"]).toBe("user-abc")
    expect(JSON.parse(String(find?.body))).toEqual({
      query: "health probe",
      limit: 1,
    })
    expect(find?.signal).toBeInstanceOf(AbortSignal)
    expect(health.semantic).toEqual({
      state: "ok",
      status: 200,
      detail: "",
      ms: expect.any(Number),
    })
  })

  test("the observer can be green while the search is broken", async () => {
    const health = await probeVikingHealth(
      "http://viking:1933",
      "root",
      recordingFetch((url) =>
        okJson(
          isFind(url) ? UPSTREAM_401 : OBSERVER_HEALTHY,
          isFind(url) ? 401 : 200,
        ),
      ).impl,
    )
    // Component health is OpenViking's own view and stays untouched…
    expect(health.status).toBe("healthy")
    // …the search verdict is what says the tools fail.
    expect(health.semantic?.state).toBe("upstream_credential")
  })

  test("a slow search leaves the observer verdict alone and says slow", async () => {
    const health = await probeVikingHealth(
      "http://viking:1933",
      "root",
      recordingFetch((url) => {
        if (!isFind(url)) return okJson(OBSERVER_HEALTHY)
        throw new DOMException("The operation timed out.", "TimeoutError")
      }).impl,
    )
    expect(health.status).toBe("healthy")
    expect(health.semantic?.state).toBe("slow")
    expect(health.semantic?.status).toBeNull()
  })

  test("the search probe follows a successful /health fallback", async () => {
    const { calls, impl } = recordingFetch((url) => {
      if (url.endsWith("/api/v1/observer/system"))
        return new Response("nope", { status: 404 })
      if (isFind(url)) return okJson(KEY_REJECTED, 401)
      return new Response("ok", { status: 200 })
    })
    const health = await probeVikingHealth("http://viking:1933", "root", impl)
    expect(calls.map((call) => call.url)).toEqual([
      "http://viking:1933/api/v1/observer/system",
      "http://viking:1933/health",
      "http://viking:1933/api/v1/search/find",
    ])
    expect(health.status).toBe("up")
    expect(health.semantic?.state).toBe("auth")
  })

  test("an unreachable server is never asked to search", async () => {
    const refused = recordingFetch(() => {
      throw new Error("connection refused")
    })
    const refusedHealth = await probeVikingHealth(
      "http://viking:1933",
      "root",
      refused.impl,
    )
    expect(refusedHealth.status).toBe("down")
    expect(refusedHealth.semantic).toBeNull()
    expect(refused.calls.some((call) => isFind(call.url))).toBe(false)

    const unhealthy = recordingFetch((url) =>
      url.endsWith("/health")
        ? new Response("down", { status: 503 })
        : new Response("nope", { status: 503 }),
    )
    const unhealthyHealth = await probeVikingHealth(
      "http://viking:1933",
      "root",
      unhealthy.impl,
    )
    expect(unhealthyHealth.status).toBe("down")
    expect(unhealthyHealth.detail).toContain("/health answered 503")
    expect(unhealthyHealth.semantic).toBeNull()
    expect(unhealthy.calls.some((call) => isFind(call.url))).toBe(false)
  })

  test("no peer id sends no actor header", async () => {
    const { calls, impl } = recordingFetch((url) =>
      okJson(isFind(url) ? FIND_OK : OBSERVER_HEALTHY),
    )
    await probeVikingHealth("http://viking:1933", "root", impl)
    const headers = calls[1]?.init?.headers as Record<string, string>
    expect(headers["x-openviking-actor-peer"]).toBeUndefined()
    expect(headers.authorization).toBe(`Bearer ${vikingUserKey("root")}`)
  })
})
