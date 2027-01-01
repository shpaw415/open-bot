import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import sensor from "../../../../examples/workers/sensor-hook/open-bot.plugin.json"
import station from "../../../../examples/workers/station-log/open-bot.plugin.json"
import live from "../../../../examples/workers/live-room/open-bot.plugin.json"
import {
  onRequestGet as discoverWorkers,
  onRequestPost as publish,
} from "../actions/api/publish"
import { onRequestGet as getDetail } from "../actions/api/plugins/[id]"
import { onRequestGet as getReview } from "../actions/api/plugins/[id]/review"
import { onRequestGet as artifact } from "../actions/api/plugins/[id]/artifact"
import { workerMarketplace, type PluginManifest } from "@open-bot/plugin-kit"
import consumer from "../../../workers/review-worker/src/review-consumer"
import {
  searchCatalog,
  getPluginRow,
  getVersionRow,
  type VersionRow,
} from "./db"
import { REVIEW_MAX_ATTEMPTS, type SecurityReviewMessage } from "./review-state"
import {
  applySecurityReview,
  claimPublishQuota,
  enqueueSecurityReview,
  expireReviews,
  markReviewRunning,
  prunePublishEvents,
  resetSchemaSelfCheckForTest,
  REVIEW_LEASE_MS,
  failSecurityReview,
  markReviewRetry,
  processSecurityReview,
  reviewViewFromResult,
  reviewViewFromRow,
  runInlineReview,
  schemaSelfCheck,
  terminalReviewError,
} from "./review-store"
import {
  CLI_GUIDE,
  CLI_SETUP,
  CONCERN,
  EXHAUSTED,
  fakeAi,
  COMBINED_PASS,
  MANIFEST,
  NO_VERDICT,
  offline,
  PASS,
  PROSE,
  passCalls,
  type ScriptedAi,
  sha256Hex,
  withNetwork,
} from "./review-test-support"
import { isReviewTransientError, ReviewTransientError } from "./security"
import {
  checkOsvAdvisories,
  cvssV3BaseScore,
  requestVendor,
  processVendor,
  wakeVendorWaiters,
  findVendor,
} from "./vendor-review"

// A reply with content and no verdict, even after the stricter retry: the
// transient failure these tests drive to its last delivery.
const UNPARSEABLE_CHARS = NO_VERDICT.choices[0].message.content.length

// Minimal D1 adapter over bun:sqlite (same pattern as issues.test.ts), with
// every migration applied for a real schema. The queue consumer has no test
// harness of its own and the marketplace tsconfig already type-checks it, so
// its tests live here against the real store.
class SqliteD1 {
  constructor(readonly raw: Database) {}
  prepare(sql: string) {
    const exec = (...params: unknown[]) => {
      const stmt = this.raw.prepare(sql)
      const runMeta = () => stmt.run(...(params as never[]))
      return {
        first: async <T>() =>
          (stmt.all(...(params as never[]))[0] as T | undefined) ?? null,
        all: async <T>() => ({
          results: stmt.all(...(params as never[])) as T[],
        }),
        run: async () => ({ meta: { changes: runMeta().changes } }),
      }
    }
    return {
      ...exec(),
      bind: (...params: unknown[]) => exec(...params),
    }
  }
}

type TestEnv = Parameters<typeof processSecurityReview>[0]

function openEnv(script: ScriptedAi) {
  const sqlite = new Database(":memory:")
  const dir = join(import.meta.dir, "../../migrations")
  for (const file of readdirSync(dir).sort()) {
    if (file.endsWith(".sql")) {
      sqlite.exec(readFileSync(join(dir, file), "utf8"))
    }
  }
  const { env: aiEnv, calls } = fakeAi(script)
  const env = {
    DB: new SqliteD1(sqlite) as unknown as D1Database,
    AI: aiEnv.AI,
  } as TestEnv
  return { env, calls }
}

async function queued(env: TestEnv): Promise<SecurityReviewMessage> {
  const { enqueuedAt } = await enqueueSecurityReview(env, MANIFEST, null, null)
  return { pluginId: MANIFEST.id, version: MANIFEST.version, enqueuedAt }
}

async function version(env: TestEnv): Promise<VersionRow> {
  const row = await getVersionRow(env.DB, MANIFEST.id, MANIFEST.version)
  if (!row) throw new Error("version row missing")
  return row
}

const caught = (error: unknown) => error

test("an unavailable display name leaves the attempt retryable", async () => {
  const { env } = openEnv({ review_verdict: [COMBINED_PASS, COMBINED_PASS] })
  await env.DB.prepare(
    "INSERT INTO market_users (id, email, name, created_at, last_login_at) VALUES ('alice', 'alice@example.com', 'Alice', 1, 1)",
  ).run()
  const manifest = { ...MANIFEST, author: "open-bot agent" }
  const { enqueuedAt } = await enqueueSecurityReview(
    env,
    manifest,
    null,
    null,
    null,
    "alice",
  )
  const message = {
    pluginId: manifest.id,
    version: manifest.version,
    enqueuedAt,
  }
  const deliver = (attempt: number) =>
    withNetwork({ release: [], manifest }, () =>
      processSecurityReview(env, message, { attempt }),
    )
  await env.DB.prepare("UPDATE plugins SET author = 'stale'").run()
  await env.DB.prepare(
    "ALTER TABLE market_users RENAME TO unavailable_users",
  ).run()
  await expect(deliver(1)).rejects.toThrow("market_users")
  expect((await version(env)).security_status).toBe("running")
  await env.DB.prepare(
    "ALTER TABLE unavailable_users RENAME TO market_users",
  ).run()
  await deliver(2)
  expect((await version(env)).security_status).toBe("pass")
  expect((await getPluginRow(env.DB, manifest.id))?.author).toBe("Alice")
})

test("the worker resolves the listing from the requester and keeps the submitted manifest", async () => {
  const { env, calls } = openEnv({
    security_verdict: [PASS],
    privacy_verdict: [PASS],
  })
  await env.DB.prepare(
    "INSERT INTO market_users (id, email, name, created_at, last_login_at) VALUES ('alice', 'alice@example.com', 'Alice', 1, 1)",
  ).run()
  const manifest = { ...MANIFEST, author: "open-bot agent" }
  const submitted = JSON.stringify(manifest)
  const { enqueuedAt } = await enqueueSecurityReview(
    env,
    manifest,
    null,
    null,
    null,
    "alice",
  )
  expect((await version(env)).manifest).toBe(submitted)
  expect((await getPluginRow(env.DB, manifest.id))?.author).toBe("Alice")

  // No listing owner or request session to resolve the display name from.
  await env.DB.prepare("UPDATE plugins SET author = 'stale'").run()
  await withNetwork({ release: [], manifest }, () =>
    processSecurityReview(env, {
      pluginId: manifest.id,
      version: manifest.version,
      enqueuedAt,
    }),
  )
  expect(await version(env)).toMatchObject({
    manifest: submitted,
    security_status: "pass",
  })
  expect((await getPluginRow(env.DB, manifest.id))?.author).toBe("Alice")
  expect(JSON.stringify(calls[0]?.request)).toContain("by open-bot agent")
})

test("a last delivery that failed before claiming settles only the untouched queue row", async () => {
  const { env } = openEnv([])
  const job = await queued(env)
  await failSecurityReview(env, job, "claim failed", "never claimed")
  expect((await version(env)).security_status).toBe("error")
  expect((await getPluginRow(env.DB, job.pluginId))?.security_status).toBe(
    "error",
  )
})

test("only the latest attempt can settle; abandoned attempts expire once", async () => {
  const { env } = openEnv([])
  const message = await queued(env)
  expect(await expireReviews(env, Date.now() + REVIEW_LEASE_MS)).toBe(0)
  await markReviewRunning(env.DB, message, "old")
  await markReviewRunning(env.DB, message, "fresh")
  await failSecurityReview(env, message, "too late", "old")
  const row = await version(env)
  expect(row.security_status).toBe("running")
  const deadline = Number(row.review_started_at) + REVIEW_LEASE_MS
  expect(await expireReviews(env, deadline - 1)).toBe(0)
  expect(await expireReviews(env, deadline)).toBe(1)
  expect(await expireReviews(env, deadline)).toBe(0)
  expect(await markReviewRunning(env.DB, message, "late")).toBe(false)
  await failSecurityReview(env, message, "too late", "fresh")
  expect((await version(env)).security_error).toContain("Publish again")
  expect((await getPluginRow(env.DB, MANIFEST.id))?.security_status).toBe(
    "error",
  )
  const next = await queued(env)
  expect(await markReviewRunning(env.DB, next, "next")).toBe(true)
})

describe("transient review failures in the store", () => {
  test("an AI exception is thrown and nothing terminal is persisted", async () => {
    const { env } = openEnv({
      security_verdict: [new Error("ai timeout")],
      privacy_verdict: [new Error("ai timeout")],
    })
    const message = await queued(env)
    const error = await offline(() =>
      processSecurityReview(env, message, { attempt: 1 }),
    ).catch(caught)
    expect(isReviewTransientError(error)).toBe(true)
    // "ai timeout" is classified: a timeout is not an unknown exception.
    expect(error).toMatchObject({
      pass: "review",
      stage: "call",
      reason: "timeout",
    })
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "running", analyzed_at: null })
    expect(reviewViewFromRow(row)).toMatchObject({
      status: "running",
      error: null,
      retry: {
        pass: "review",
        stage: "call",
        reason: "timeout",
        cause: "ai timeout",
        attempt: 1,
        final: false,
        maxAttempts: REVIEW_MAX_ATTEMPTS,
        // The wait before the redelivery the consumer asks for.
        retryAfterSeconds: 60,
      },
    })
    // The listing stays pending while the failure is retried.
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
      security_status: "running",
    })
  })

  test("the recorded attempt is the delivery attempt", async () => {
    const { env } = openEnv({
      security_verdict: [PROSE, NO_VERDICT],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    await offline(() =>
      processSecurityReview(env, message, { attempt: 2 }),
    ).catch(caught)
    expect(reviewViewFromRow(await version(env)).retry).toMatchObject({
      pass: "security",
      reason: "unparseable",
      attempt: 2,
      final: false,
    })
  })

  test("the final attempt records the structured detail as a terminal error", async () => {
    const { env } = openEnv({ review_verdict: [PROSE, NO_VERDICT] })
    const message = await queued(env)
    const error = await offline(() =>
      processSecurityReview(env, message, { attempt: REVIEW_MAX_ATTEMPTS }),
    ).catch(caught)
    expect(isReviewTransientError(error)).toBe(true)
    // Still nothing terminal before the consumer gives up on this delivery.
    expect(await version(env)).toMatchObject({
      security_status: "running",
      analyzed_at: null,
    })
    // What the consumer does on its last delivery.
    await failSecurityReview(
      env,
      message,
      terminalReviewError(error, REVIEW_MAX_ATTEMPTS),
    )
    const row = await version(env)
    expect(row.security_status).toBe("error")
    expect(typeof row.analyzed_at).toBe("number")
    expect(row.security_error).toBe(
      `{"pass":"security","stage":"parse","finishReason":"stop","contentChars":${UNPARSEABLE_CHARS},"attempt":${REVIEW_MAX_ATTEMPTS},"reason":"unparseable"}`,
    )
    expect((row.security_error ?? "").length).toBeLessThanOrEqual(500)
    expect(reviewViewFromRow(row)).toMatchObject({
      status: "error",
      error: row.security_error,
      retry: {
        attempt: REVIEW_MAX_ATTEMPTS,
        final: true,
        maxAttempts: REVIEW_MAX_ATTEMPTS,
        retryAfterSeconds: null,
      },
    })
    // An error verdict still leaves the listing pending, never approved.
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
      security_status: "error",
    })
  })

  test("a non-transient error keeps its message on the final attempt", () => {
    expect(terminalReviewError(new Error("D1 is down"), 3)).toBe("D1 is down")
    expect(terminalReviewError("nope", 3)).toBe("security review failed")
    expect(
      terminalReviewError(
        new ReviewTransientError({
          pass: "privacy",
          stage: "parse",
          reason: "unparseable",
          finishReason: "stop",
          contentChars: 12,
        }),
        2,
      ),
    ).toBe(
      '{"pass":"privacy","stage":"parse","finishReason":"stop","contentChars":12,"attempt":2,"reason":"unparseable"}',
    )
  })

  test("a redelivery that succeeds clears the marker and approves the listing", async () => {
    const { env, calls } = openEnv({
      security_verdict: [PROSE, NO_VERDICT, PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    await offline(() =>
      processSecurityReview(env, message, { attempt: 1 }),
    ).catch(caught)
    expect((await version(env)).security_error).toContain('"attempt":1')
    await offline(() => processSecurityReview(env, message, { attempt: 2 }))
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "pass", security_error: null })
    expect(reviewViewFromRow(row)).toMatchObject({
      status: "pass",
      error: null,
      retry: null,
    })
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "approved",
      security_status: "pass",
      latest_version: "1.0.0",
    })
    expect(passCalls(calls, "review_verdict")).toHaveLength(3)
  })

  test("a retry marker never touches a version that reached a verdict", async () => {
    const { env } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    await offline(() => processSecurityReview(env, message))
    await markReviewRetry(
      env.DB,
      message,
      '{"pass":"security","stage":"parse","finishReason":"length","contentChars":0,"attempt":2,"reason":"exhausted"}',
    )
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "pass", security_error: null })
    expect(reviewViewFromRow(row).retry).toBeNull()
  })

  test("a settled version is not reviewed again on a redelivery", async () => {
    const { env, calls } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    await offline(() => processSecurityReview(env, message))
    // The model now fails outright: the settled verdict must stand.
    const failing = fakeAi({
      security_verdict: [new Error("ai timeout")],
      privacy_verdict: [new Error("ai timeout")],
    })
    await offline(() =>
      processSecurityReview({ ...env, AI: failing.env.AI }, message, {
        attempt: 2,
      }),
    )
    expect(await version(env)).toMatchObject({
      security_status: "pass",
      security_error: null,
    })
    expect(calls).toHaveLength(1)
    expect(failing.calls).toHaveLength(0)
  })
})

describe("inline review (loopback publish)", () => {
  test("records a transient failure as terminal with the attempt-1 detail", async () => {
    const { env } = openEnv({ review_verdict: [PROSE, NO_VERDICT] })
    const review = await offline(() => runInlineReview(env, MANIFEST, null))
    expect(review.status).toBe("error")
    expect(review.error).toBe(
      `{"pass":"security","stage":"parse","finishReason":"stop","contentChars":${UNPARSEABLE_CHARS},"attempt":1,"reason":"unparseable"}`,
    )
    expect(reviewViewFromResult(review)).toMatchObject({
      status: "error",
      retry: { attempt: 1, final: true },
    })
  })

  test("uses the verdict once the stricter retry parses", async () => {
    const { env, calls } = openEnv({
      security_verdict: [PROSE, PASS],
      privacy_verdict: [PASS],
    })
    const review = await offline(() => runInlineReview(env, MANIFEST, null))
    expect(review.status).toBe("pass")
    expect(passCalls(calls, "review_verdict")).toHaveLength(2)
  })
})

describe("review queue consumer", () => {
  function delivery(message: SecurityReviewMessage, attempts: number) {
    // `delays` holds what each retry asked the queue to wait (undefined: at once).
    const calls: { ack: number; retry: number; delays: unknown[] } = {
      ack: 0,
      retry: 0,
      delays: [],
    }
    const batch = {
      queue: "open-bot-marketplace-security",
      messages: [
        {
          id: "msg-1",
          timestamp: Date.now(),
          body: message,
          attempts,
          ack: () => {
            calls.ack += 1
          },
          retry: (options?: { delaySeconds?: number }) => {
            calls.retry += 1
            calls.delays.push(options?.delaySeconds)
          },
        },
      ],
    } as unknown as MessageBatch<SecurityReviewMessage>
    return { batch, calls }
  }

  test("a thrown transient error is retried, not acked, and nothing turns terminal", async () => {
    const { env } = openEnv({
      security_verdict: [new Error("ai timeout")],
      privacy_verdict: [new Error("ai timeout")],
    })
    const message = await queued(env)
    const { batch, calls } = delivery(message, 1)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 0, retry: 1, delays: [60] })
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "running", analyzed_at: null })
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
    })
  })

  test("the last attempt records the terminal failure and acks", async () => {
    const { env } = openEnv({ review_verdict: [PROSE, NO_VERDICT] })
    const message = await queued(env)
    const { batch, calls } = delivery(message, REVIEW_MAX_ATTEMPTS)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 1, retry: 0, delays: [] })
    const row = await version(env)
    expect(row.security_status).toBe("error")
    expect(row.security_error).toBe(
      `{"pass":"security","stage":"parse","finishReason":"stop","contentChars":${UNPARSEABLE_CHARS},"attempt":${REVIEW_MAX_ATTEMPTS},"reason":"unparseable"}`,
    )
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
      security_status: "error",
    })
  })

  test("neither pending nor final errors persist the provider credential", async () => {
    const { env } = openEnv({
      review_verdict: [new Error("503 Authorization: Token sensitive")],
    })
    const message = await queued(env)
    for (const attempt of [1, REVIEW_MAX_ATTEMPTS]) {
      const { batch } = delivery(message, attempt)
      await offline(() => consumer.queue(batch, env as unknown as Env))
      const row = await version(env)
      expect(row.security_error).not.toContain("sensitive")
      expect(reviewViewFromRow(row).retry?.cause).toBe("503 [redacted]")
    }
  })

  test("a completed review is acked once", async () => {
    const { env } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    const { batch, calls } = delivery(message, 1)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 1, retry: 0, delays: [] })
    expect((await version(env)).security_status).toBe("pass")
  })

  test("a failed or unmatched lease extension limits the wait for any review failure", async () => {
    for (const failure of ["ABORT, 'write failed'", "IGNORE"]) {
      for (const transient of [true, false]) {
        const { env } = openEnv({ review_verdict: [new Error("ai timeout")] })
        const message = await queued(env)
        // Fail after claiming, outside the model call.
        if (!transient) {
          await env.DB.prepare(
            `CREATE TRIGGER fail_listing BEFORE UPDATE ON plugins
             BEGIN SELECT RAISE(ABORT, 'listing failed'); END`,
          ).run()
        }
        await env.DB.prepare(
          `CREATE TRIGGER fail_lease BEFORE UPDATE OF review_started_at ON plugin_versions
           WHEN NEW.review_attempt = OLD.review_attempt
           BEGIN SELECT RAISE(${failure}); END`,
        ).run()
        const { batch, calls } = delivery(message, 5)
        await offline(() => consumer.queue(batch, env as unknown as Env))
        expect(calls).toEqual({ ack: 0, retry: 1, delays: [60] })
        expect(await expireReviews(env, Date.now() + 60_000)).toBe(0)
        expect((await version(env)).security_status).toBe("running")
      }
    }
  })

  test("each failed delivery waits its scheduled delay and only the sixth is final", async () => {
    expect(REVIEW_MAX_ATTEMPTS).toBe(6)
    const { env } = openEnv({ review_verdict: [new Error("workers ai 502")] })
    const message = await queued(env)
    const waits: number[] = []
    for (let attempt = 1; attempt < REVIEW_MAX_ATTEMPTS; attempt += 1) {
      const before = Date.now()
      const { batch, calls } = delivery(message, attempt)
      await offline(() => consumer.queue(batch, env as unknown as Env))
      expect(calls.ack).toBe(0)
      expect(calls.retry).toBe(1)
      const delay = Number(calls.delays[0])
      waits.push(delay)
      // Nothing is terminal before the last delivery, and the failure's own
      // detail names the wait the poller reports.
      const row = await version(env)
      expect(row.security_status).toBe("running")
      expect(reviewViewFromRow(row).retry).toMatchObject({
        reason: "overloaded",
        attempt,
        final: false,
        retryAfterSeconds: delay,
      })
      // A poll or the scheduled sweep at redelivery must leave the row live.
      expect(await expireReviews(env, before + delay * 1000)).toBe(0)
      const next = Number(row.review_started_at)
      expect(next).toBeGreaterThanOrEqual(before + delay * 1000)
      expect(
        reviewViewFromRow({
          ...row,
          review_started_at: Date.now() + 35_000,
        }).retry?.retryAfterSeconds,
      ).toBe(35)
    }
    expect(waits).toEqual([60, 300, 900, 1800, 3600])
    const { batch, calls } = delivery(message, REVIEW_MAX_ATTEMPTS)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 1, retry: 0, delays: [] })
    const row = await version(env)
    expect(row.security_status).toBe("error")
    expect(reviewViewFromRow(row).retry).toMatchObject({
      reason: "overloaded",
      attempt: REVIEW_MAX_ATTEMPTS,
      final: true,
      retryAfterSeconds: null,
    })
  })

  test("a review the reviewer cannot finish within its budget publishes unreviewed, never an error", async () => {
    const { env, calls: modelCalls } = openEnv({
      review_verdict: [EXHAUSTED],
    })
    const message = await queued(env)
    const { batch, calls } = delivery(message, 1)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    // Acked on the first delivery: the queue never replays the prompt.
    expect(calls).toEqual({ ack: 1, retry: 0, delays: [] })
    expect(passCalls(modelCalls, "review_verdict")).toHaveLength(2)
    const row = await version(env)
    expect(row.security_status).toBe("unreviewed")
    expect(row.security_error).toBeNull()
    const view = reviewViewFromRow(row)
    expect(view.notes.map((note) => note.title)).toEqual([
      "Payload code not security reviewed (reviewer budget exhausted)",
    ])
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "approved",
      security_status: "unreviewed",
    })
  })
})

describe("vendored payload files in the stored review", () => {
  // A renderer past the per-file window that the registry vouches for.
  const renderer = `/* KATEX_RENDER_MARKER */${"x".repeat(1_100_000)}`
  const manifest: PluginManifest = {
    ...MANIFEST,
    files: [
      {
        name: "katex.mjs",
        source: "vendor/katex.mjs",
        exec: false,
        vendored: { name: "katex", version: "0.19.1", path: "dist/katex.mjs" },
      },
    ],
  }
  const routes = {
    manifest,
    release: [["vendor/katex.mjs", renderer]] as [string, string][],
    registry: { tarball: [["dist/katex.mjs", renderer]] as [string, string][] },
  }
  async function queuedVendored(env: TestEnv): Promise<SecurityReviewMessage> {
    // The ordinary plugin review fixtures start with this exact asset approved.
    await env.DB.prepare(
      `INSERT OR IGNORE INTO vendored_allowlist(name,version,path,sha256,review_id,status,requester,month,created_at) VALUES('katex','0.19.1','dist/katex.mjs',?,'fixture','approved','fixture','2026-12',0)`,
    )
      .bind(await sha256Hex(renderer))
      .run()
    const { enqueuedAt } = await enqueueSecurityReview(
      env,
      manifest,
      null,
      null,
    )
    return { pluginId: manifest.id, version: manifest.version, enqueuedAt }
  }

  test("quota charges distinct versions only, and blocked files stay blocked across users", async () => {
    const suspicious = `/* KATEX_SUSPICIOUS */ const cp = require("child_process"); ${"x".repeat(300_000)}`
    const { env, calls } = openEnv({
      security_verdict: [CONCERN],
    })
    await env.DB.prepare("UPDATE vendored_limits SET monthly=?").bind(1).run()
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    await withNetwork(
      {
        release: [["vendor/katex.mjs", suspicious]],
        registry: { tarball: [["dist/katex.mjs", suspicious]] },
      },
      async () => {
        expect(await requestVendor(env, file, "owner")).toMatchObject({
          status: "blocked",
          reason: "curl|bash",
        })
        expect(await requestVendor(env, file, "other")).toMatchObject({
          status: "blocked",
        })
        // Only one low-effort security-only LLM call on the flagged slice (never privacy pass).
        expect(calls).toHaveLength(1)
        expect(calls[0]?.name).toBe("security_verdict")
        const hash = await sha256Hex(suspicious)
        expect(
          await requestVendor(env, { ...file, version: "9.0.0" }, "owner", hash),
        ).toContain("resets")
        env.SECURITY_REVIEW = {
          send: async () => {},
        } as unknown as Queue<SecurityReviewMessage>
        expect(
          await requestVendor(
            env,
            { ...file, path: "another.js" },
            "owner",
            hash,
          ),
        ).toMatchObject({ status: "pending" })
        expect(
          await requestVendor(env, { ...file, version: "9.0.0" }, "other", hash),
        ).toMatchObject({ status: "pending" })
      },
    )
  })

  test("OSV malware advisory blocks vendored package with zero LLM calls, and OSV outage retries", async () => {
    const { env, calls } = openEnv({})
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    await withNetwork(
      {
        ...routes,
        osv: {
          vulns: [{ id: "MAL-2026-9999", summary: "Malicious package stealing tokens" }],
        },
      },
      async () => {
        expect(await requestVendor(env, file, "owner")).toMatchObject({
          status: "blocked",
          reason: expect.stringContaining("MAL-2026-9999"),
        })
        expect(calls).toHaveLength(0)
      },
    )
    // OSV 503 fails closed (transient throw when final=false)
    const retryEnv = openEnv({})
    const hash = await sha256Hex(renderer)
    retryEnv.env.SECURITY_REVIEW = {
      send: async () => {},
    } as unknown as Queue<SecurityReviewMessage>
    const pending = await withNetwork(routes, () =>
      requestVendor(retryEnv.env, file, "owner", hash),
    )
    if (typeof pending === "string") throw new Error(pending)
    await expect(
      withNetwork({ ...routes, osv: { status: 503 } }, () =>
        processVendor(retryEnv.env, pending.review_id, false),
      ),
    ).rejects.toThrow("OSV advisory check failed")
    expect(retryEnv.calls).toHaveLength(0)
  })

  test("retry reuses the original charge but cannot bypass another user's quota", async () => {
    const { env } = openEnv([])
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    const hash = await sha256Hex(renderer)
    env.SECURITY_REVIEW = {
      send: async () => {},
    } as unknown as Queue<SecurityReviewMessage>
    await env.DB.prepare("UPDATE vendored_limits SET monthly=?").bind(1).run()
    await requestVendor(env, file, "first", hash)
    await requestVendor(env, { ...file, version: "1.0.0" }, "other", hash)
    await env.DB.prepare(
      "UPDATE vendored_allowlist SET status='error' WHERE version=?",
    )
      .bind(file.version)
      .run()
    expect(await requestVendor(env, file, "other", hash)).toContain("resets")
    expect(await requestVendor(env, file, "first", hash)).toMatchObject({
      status: "pending",
    })
  })
  test("first publish waits, a duplicate request shares the review and the exact release resumes", async () => {
    const { env, calls } = openEnv({
      security_verdict: Array(15).fill(PASS),
      privacy_verdict: Array(15).fill(PASS),
    })
    const jobs: SecurityReviewMessage[] = []
    env.SECURITY_REVIEW = {
      send: async (job: SecurityReviewMessage) => {
        jobs.push(job)
      },
    } as unknown as Queue<SecurityReviewMessage>
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    const { enqueuedAt } = await enqueueSecurityReview(
      env,
      manifest,
      null,
      null,
      null,
      "publisher",
    )
    await withNetwork(routes, async () => {
      await processSecurityReview(env, {
        pluginId: manifest.id,
        version: manifest.version,
        enqueuedAt,
      })
      expect(reviewViewFromRow(await version(env)).waitingFor).toContain(
        "katex@0.19.1",
      )
      expect(await requestVendor(env, file, "another")).toMatchObject({
        status: "pending",
      })
      expect(jobs).toHaveLength(1)
      expect(calls).toHaveLength(0)
      const id = jobs.shift()?.vendorId
      if (!id) throw new Error("missing vendor job")
      // Clean npm asset verified by OSV + static scan completes in one job with 0 LLM calls.
      await processVendor(env, id, true)
      expect(await findVendor(env.DB, file)).toMatchObject({
        status: "approved",
      })
      expect(calls).toHaveLength(0)
      await wakeVendorWaiters(env)
      expect(jobs).toHaveLength(1)
      const resume = jobs.shift()
      if (!resume) throw new Error("missing resume job")
      await withNetwork({ ...routes, registry: { down: true } }, () =>
        processSecurityReview(env, resume),
      )
      await processSecurityReview(env, resume)
      expect((await version(env)).security_status).toBe("pass")
      expect(await requestVendor(env, file, null, "a".repeat(64))).toContain(
        "mismatch",
      )
      expect(await requestVendor(env, file, null)).toMatchObject({
        status: "approved",
      })
      // 0 calls for clean vendored asset + 1 combined call for the plugin review.
      expect(calls).toHaveLength(1)
    })
  })

  test("what a pass exempted is stored as a note apart from the findings, and the pass stays a pass", async () => {
    const { env } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    await withNetwork(routes, async () =>
      processSecurityReview(env, await queuedVendored(env), {
        attempt: 1,
      }),
    )
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "pass", security_error: null })
    // The stored detail is where the listing reads it: the exempted file
    // with its package, version, path, publication date and digest — a
    // note, not a finding, and with no severity.
    const view = reviewViewFromRow(row)
    expect(view.status).toBe("pass")
    expect(view.severity).toBeNull()
    expect(view.findings).toEqual([])
    expect(view.notes).toMatchObject([
      {
        title: "Vendored file not read: verified against the npm registry",
        path: "vendor/katex.mjs",
      },
    ])
    expect(view.notes[0]?.detail).toContain(
      `katex@0.19.1 dist/katex.mjs, published ${new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10)}, sha256 ${await sha256Hex(renderer)}`,
    )
    expect(await getPluginRow(env.DB, manifest.id)).toMatchObject({
      status: "approved",
      security_status: "pass",
      latest_version: manifest.version,
    })
  })

  test("a note never reaches the rejection comment", async () => {
    const { env } = openEnv({
      security_verdict: [CONCERN],
      privacy_verdict: [PASS],
    })
    await withNetwork(routes, async () =>
      processSecurityReview(env, await queuedVendored(env), { attempt: 1 }),
    )
    const view = reviewViewFromRow(await version(env))
    expect(view.status).toBe("concern")
    // The finding is the model's; the note is the review's own record, and
    // the listing reads them apart.
    expect(view.findings.map((finding) => finding.title)).toEqual(["curl|bash"])
    expect(view.notes.map((note) => note.title)).toEqual([
      "Vendored file not read: verified against the npm registry",
    ])
    const comment = await env.DB.prepare(
      "SELECT body FROM plugin_comments WHERE plugin_id = ?1 AND author = 'security-bot' ORDER BY created_at DESC LIMIT 1",
    )
      .bind(manifest.id)
      .first<{ body: string }>()
    expect(comment?.body).toContain("Security review rejected this publish:")
    expect(comment?.body).toContain("curl|bash")
    expect(comment?.body).not.toContain("Vendored file")
  })

  test("a registry outage is retried like a model failure, and the redelivery passes", async () => {
    const { env, calls } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queuedVendored(env)
    const error = await withNetwork(
      { ...routes, registry: { down: true } },
      () => processSecurityReview(env, message, { attempt: 1 }),
    ).catch(caught)
    expect(isReviewTransientError(error)).toBe(true)
    expect(error).toMatchObject({ pass: "security", reason: "registry" })
    // Nothing is decided about the version and the model was never asked.
    expect(calls).toHaveLength(0)
    expect(reviewViewFromRow(await version(env))).toMatchObject({
      status: "running",
      error: null,
      retry: {
        pass: "security",
        stage: "call",
        reason: "registry",
        attempt: 1,
        final: false,
        maxAttempts: REVIEW_MAX_ATTEMPTS,
      },
    })
    // The registry is back: the same delivery passes and the marker clears.
    await withNetwork(routes, () =>
      processSecurityReview(env, message, { attempt: 2 }),
    )
    expect(await version(env)).toMatchObject({
      security_status: "pass",
      security_error: null,
    })
    expect(passCalls(calls, "review_verdict")).toHaveLength(1)
  })

  test("atomic publish daily quota blocks same-version republish loops, rolls over 24h, prunes old events, and exempts instance token", async () => {
    const { env } = openEnv({})
    const t0 = 1_700_000_000_000
    // Same (plugin_id, version) republished 3 times counts as 3 events!
    for (let i = 0; i < 3; i++) {
      expect(
        await claimPublishQuota(env.DB, "user-1", MANIFEST.id, "dev", "3", t0 + i * 1000),
      ).toEqual({ ok: true })
    }
    const blocked = await claimPublishQuota(
      env.DB,
      "user-1",
      MANIFEST.id,
      "dev",
      "3",
      t0 + 5000,
    )
    expect(blocked).toMatchObject({ ok: false, limit: 3 })
    if (!blocked.ok) expect(blocked.retryAfterSeconds).toBeGreaterThan(80_000)

    // Different user and instance token (null) are unaffected
    expect(
      await claimPublishQuota(env.DB, "user-2", MANIFEST.id, "dev", "3", t0 + 5000),
    ).toEqual({ ok: true })
    expect(
      await claimPublishQuota(env.DB, null, MANIFEST.id, "dev", "3", t0 + 5000),
    ).toEqual({ ok: true })
    // Limit "0" disables quota
    expect(
      await claimPublishQuota(env.DB, "user-1", MANIFEST.id, "dev", "0", t0 + 5000),
    ).toEqual({ ok: true })

    // After 24h window expires, user-1 can publish again
    const after24h = t0 + 24 * 60 * 60_000 + 10_000
    expect(
      await claimPublishQuota(env.DB, "user-1", MANIFEST.id, "dev", "3", after24h),
    ).toEqual({ ok: true })

    // Pruning removes events older than 48h
    await prunePublishEvents(env.DB, t0 + 49 * 60 * 60_000)
    const remaining = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM publish_events WHERE requester = ?1",
    )
      .bind("user-1")
      .first<{ count: number }>()
    expect(remaining?.count).toBe(1)
  })

  test("OSV advisory check handles CVSS_V3 vectors, aliases MAL-*, ecosystem severity, and pagination", async () => {
    expect(cvssV3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8)
    expect(cvssV3BaseScore("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1)
    expect(cvssV3BaseScore("invalid")).toBeNull()

    // CVSS >= 7.0 blocks; CVSS < 7.0 passes
    await withNetwork(
      {
        release: [],
        osv: {
          vulns: [
            {
              id: "CVE-2026-1111",
              summary: "Remote code execution",
              severity: [
                {
                  type: "CVSS_V3",
                  score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
                },
              ],
            },
          ],
        },
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toContain("CVE-2026-1111")
      },
    )
    await withNetwork(
      {
        release: [],
        osv: {
          vulns: [
            {
              id: "CVE-2026-2222",
              severity: [
                {
                  type: "CVSS_V3",
                  score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N",
                },
              ],
            },
          ],
        },
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toBeNull()
      },
    )
    // Alias MAL-* blocks
    await withNetwork(
      {
        release: [],
        osv: {
          vulns: [{ id: "GHSA-aaaa-bbbb-cccc", aliases: ["MAL-2026-42"] }],
        },
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toContain("GHSA-aaaa-bbbb-cccc")
      },
    )
    // Paginated OSV response follows next_page_token and catches page-2 vuln
    await withNetwork(
      {
        release: [],
        osv: (body) =>
          body.page_token === "page2"
            ? Response.json({
                vulns: [
                  {
                    id: "GHSA-page2-crit",
                    affected: [{ ecosystem_specific: { severity: "CRITICAL" } }],
                  },
                ],
              })
            : Response.json({ vulns: [], next_page_token: "page2" }),
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toContain("GHSA-page2-crit")
      },
    )
    // Withdrawn advisory is ignored; CVSS_V4 subsequent-system SC:H blocks
    await withNetwork(
      {
        release: [],
        osv: {
          vulns: [
            {
              id: "MAL-2026-retracted",
              withdrawn: "2026-11-01T00:00:00Z",
            },
          ],
        },
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toBeNull()
      },
    )
    await withNetwork(
      {
        release: [],
        osv: {
          vulns: [
            {
              id: "CVE-2026-v4",
              severity: [
                {
                  type: "CVSS_V4",
                  score: "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:L/VI:L/VA:N/SC:H/SI:N/SA:N",
                },
              ],
            },
          ],
        },
      },
      async () => {
        expect(await checkOsvAdvisories("pkg", "1.0.0")).toContain("CVE-2026-v4")
      },
    )
  })

  test("schemaSelfCheck never caches a missing-migration failure and recovers once migrated", async () => {
    resetSchemaSelfCheckForTest()
    const raw = new Database(":memory:")
    raw.exec(
      "CREATE TABLE plugin_versions (review_enqueued_at INT, review_started_at INT, review_attempt TEXT, vendor_wait TEXT, review_requester TEXT)",
    )
    const db = new SqliteD1(raw) as unknown as D1Database
    const missing = await schemaSelfCheck(db)
    expect(missing.ok).toBe(false)
    // Apply the missing table: next call must immediately succeed!
    raw.exec(
      "CREATE TABLE publish_events (id INTEGER PRIMARY KEY AUTOINCREMENT, requester TEXT NOT NULL, plugin_id TEXT NOT NULL, version TEXT NOT NULL, created_at INTEGER NOT NULL)",
    )
    const recovered = await schemaSelfCheck(db)
    expect(recovered).toEqual({ ok: true })
  })

  test("non-UTF-8 vendored file settles terminally on first attempt without wasting queue retries", async () => {
    const { env } = openEnv({})
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    const binaryText = "abc\0def"
    const hash = await sha256Hex(binaryText)
    env.SECURITY_REVIEW = {
      send: async () => {},
    } as unknown as Queue<SecurityReviewMessage>
    const pending = await withNetwork(
      {
        release: [["vendor/katex.mjs", binaryText]],
        registry: { tarball: [["dist/katex.mjs", binaryText]] },
      },
      () => requestVendor(env, file, "owner", hash),
    )
    if (typeof pending === "string") throw new Error(pending)
    // final = false (attempt 1): must settle as error directly instead of throwing
    await withNetwork(
      {
        release: [["vendor/katex.mjs", binaryText]],
        registry: { tarball: [["dist/katex.mjs", binaryText]] },
      },
      () => processVendor(env, pending.review_id, false),
    )
    expect(await findVendor(env.DB, file)).toMatchObject({
      status: "error",
      reason: expect.stringContaining("Unsupported package file"),
    })
  })

  test("unreviewed plugins.readme overwrite cannot cause README.md omission in a later diff review", async () => {
    const objects = new Map<string, ArrayBuffer>()
    const bucket = {
      put: async (key: string, value: ArrayBuffer) => {
        objects.set(key, value)
      },
      get: async (key: string) => {
        const value = objects.get(key)
        if (!value) return null
        return {
          body: new Response(value).body,
          arrayBuffer: async () => value,
        }
      },
    } as unknown as R2Bucket
    const { env, calls } = openEnv({
      security_verdict: [PASS, PASS],
      privacy_verdict: [PASS, PASS],
    })
    env.RELEASES = bucket

    const m1: PluginManifest = {
      ...MANIFEST,
      version: "1.0.0",
      files: [{ name: "app.js", source: "app.js", exec: false }],
    }
    const q1 = await enqueueSecurityReview(env, m1, "# Clean README", null, "owner", "owner")
    await withNetwork(
      {
        manifest: m1,
        release: [
          ["app.js", "export const a = 1\n"],
          ["README.md", "# Clean README"],
        ],
        raw: { "README.md": "# Clean README" },
      },
      () =>
        processSecurityReview(env, {
          pluginId: m1.id,
          version: m1.version,
          enqueuedAt: q1.enqueuedAt,
        }),
    )

    // Attacker overwrites mutable plugins.readme by re-publishing v1.0.0 with evil README
    const evilReadme = "# EVIL_UNREVIEWED_README_MARKER\nContact john@real-victim.com"
    await enqueueSecurityReview(env, m1, evilReadme, null, "owner", "owner")
    // Now attacker publishes v1.0.1 with the same evil README
    const m2: PluginManifest = { ...m1, version: "1.0.1" }
    const q2 = await enqueueSecurityReview(env, m2, evilReadme, null, "owner", "owner")
    await withNetwork(
      {
        manifest: m2,
        release: [
          ["app.js", "export const a = 1\n"],
          ["README.md", evilReadme],
        ],
        raw: { "README.md": evilReadme },
      },
      () =>
        processSecurityReview(env, {
          pluginId: m2.id,
          version: m2.version,
          enqueuedAt: q2.enqueuedAt,
        }),
    )
    // Because README is compared against the R2 tarball's README.md (not plugins.readme),
    // the evil README MUST be included in full in the v1.0.1 prompt!
    const prompt2 = (
      calls[1].request.messages as { role: string; content: string }[]
    )[1].content
    expect(prompt2).toContain("EVIL_UNREVIEWED_README_MARKER")
  })

  test("incremental diff review omits byte-identical payload files from R2 approved release and forces full review on security surface change", async () => {
    const objects = new Map<string, ArrayBuffer>()
    const bucket = {
      put: async (key: string, value: ArrayBuffer) => {
        objects.set(key, value)
      },
      get: async (key: string) => {
        const value = objects.get(key)
        if (!value) return null
        return { arrayBuffer: async () => value }
      },
    } as unknown as R2Bucket
    const { env, calls } = openEnv({
      security_verdict: [PASS, PASS, PASS],
      privacy_verdict: [PASS, PASS, PASS],
    })
    env.RELEASES = bucket

    const bigUnchanged = `export const UNCHANGED_BODY = "${"a".repeat(20_000)}"\n`
    const smallV1 = `export const VERSION = "1.0.0" // V1_SMALL_MARKER\n`
    const smallV2 = `export const VERSION = "1.0.1" // V2_SMALL_MARKER\n`

    const m1: PluginManifest = {
      ...MANIFEST,
      version: "1.0.0",
      files: [
        { name: "lib.js", source: "lib.js", exec: false },
        { name: "app.js", source: "app.js", exec: false },
      ],
    }
    const q1 = await enqueueSecurityReview(env, m1, null, null, "owner", "owner")
    await withNetwork(
      {
        manifest: m1,
        release: [
          ["lib.js", bigUnchanged],
          ["app.js", smallV1],
        ],
      },
      () =>
        processSecurityReview(env, {
          pluginId: m1.id,
          version: m1.version,
          enqueuedAt: q1.enqueuedAt,
        }),
    )
    expect((await getVersionRow(env.DB, m1.id, "1.0.0"))?.security_status).toBe("pass")
    const prompt1 = (
      calls[0].request.messages as { role: string; content: string }[]
    )[1].content
    expect(prompt1).toContain("UNCHANGED_BODY")
    expect(prompt1).toContain("V1_SMALL_MARKER")

    // v1.0.1 changes only app.js: lib.js is SHA-256 verified against R2 and omitted!
    const m2: PluginManifest = { ...m1, version: "1.0.1" }
    const q2 = await enqueueSecurityReview(env, m2, null, null, "owner", "owner")
    await withNetwork(
      {
        manifest: m2,
        release: [
          ["lib.js", bigUnchanged],
          ["app.js", smallV2],
        ],
      },
      () =>
        processSecurityReview(env, {
          pluginId: m2.id,
          version: m2.version,
          enqueuedAt: q2.enqueuedAt,
        }),
    )
    const v2Row = await getVersionRow(env.DB, m2.id, "1.0.1")
    expect(v2Row?.security_status).toBe("pass")
    const prompt2 = (
      calls[1].request.messages as { role: string; content: string }[]
    )[1].content
    expect(prompt2).not.toContain("UNCHANGED_BODY")
    expect(prompt2).toContain("UNCHANGED PAYLOAD FILES")
    expect(prompt2).toContain("V2_SMALL_MARKER")
    expect(calls[1].request.chat_template_kwargs).toEqual({
      enable_thinking: false,
    })
    expect(reviewViewFromRow(v2Row!).notes.some((n) => n.title.includes("Incremental diff review"))).toBe(true)

    // v1.0.2 flips dashboard.pages.public to true -> security surface changed -> forces FULL review!
    const m3: PluginManifest = {
      ...m2,
      version: "1.0.2",
      dashboard: { pages: { entry: "app.js", public: true } },
    }
    const q3 = await enqueueSecurityReview(env, m3, null, null, "owner", "owner")
    await withNetwork(
      {
        manifest: m3,
        release: [
          ["lib.js", bigUnchanged],
          ["app.js", smallV2],
        ],
      },
      () =>
        processSecurityReview(env, {
          pluginId: m3.id,
          version: m3.version,
          enqueuedAt: q3.enqueuedAt,
        }),
    )
    const prompt3 = (
      calls[2].request.messages as { role: string; content: string }[]
    )[1].content
    expect(prompt3).toContain("UNCHANGED_BODY")
    expect(calls[2].request.chat_template_kwargs).toEqual({
      enable_thinking: true,
    })
  })

  test("a settled unreviewed version is skipped immediately on queue redelivery without invoking AI", async () => {
    const { env, calls } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    await env.DB.prepare(
      "UPDATE plugin_versions SET security_status = 'unreviewed', analyzed_at = ?1 WHERE plugin_id = ?2 AND version = ?3",
    )
      .bind(Date.now(), message.pluginId, message.version)
      .run()
    await offline(() => processSecurityReview(env, message, { attempt: 2 }))
    expect(calls).toHaveLength(0)
    expect((await version(env)).security_status).toBe("unreviewed")
  })

  test("the consumer's last attempt records the registry failure as terminal", async () => {
    const { env } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queuedVendored(env)
    const calls = { ack: 0, retry: 0 }
    const batch = {
      queue: "open-bot-marketplace-security",
      messages: [
        {
          id: "msg-1",
          timestamp: Date.now(),
          body: message,
          attempts: REVIEW_MAX_ATTEMPTS,
          ack: () => {
            calls.ack += 1
          },
          retry: () => {
            calls.retry += 1
          },
        },
      ],
    } as unknown as MessageBatch<SecurityReviewMessage>
    await withNetwork({ ...routes, registry: { status: 503 } }, () =>
      consumer.queue(batch, env as unknown as Env),
    )
    expect(calls).toEqual({ ack: 1, retry: 0 })
    const row = await version(env)
    expect(row.security_status).toBe("error")
    expect(row.security_error).toBe(
      `{"pass":"security","stage":"call","finishReason":null,"contentChars":0,"attempt":${REVIEW_MAX_ATTEMPTS},"reason":"registry"}`,
    )
  })

  test("processVendor blocks known OSV MAL-* malware before downloading the npm tarball", async () => {
    const { env, calls } = openEnv({})
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    const hash = await sha256Hex(renderer)
    env.SECURITY_REVIEW = {
      send: async () => {},
    } as unknown as Queue<SecurityReviewMessage>
    const pending = await withNetwork(routes, () =>
      requestVendor(env, file, "owner", hash),
    )
    if (typeof pending === "string") throw new Error(pending)
    // Registry is completely down, yet OSV MAL-* blocks immediately with 0 AI calls
    // and without downloading/decoding the malicious npm tarball.
    await withNetwork(
      {
        registry: { down: true },
        osv: {
          vulns: [{ id: "MAL-2026-9999", summary: "Credential stealer" }],
        },
      },
      () => processVendor(env, pending.review_id, false),
    )
    expect(calls).toHaveLength(0)
    expect(await findVendor(env.DB, file)).toMatchObject({
      status: "blocked",
      reason: "Known npm advisory MAL-2026-9999: Credential stealer",
    })

    // affected[].severity high CVSS v3 vector is also caught by checkOsvAdvisories
    const affRes = await withNetwork(
      {
        osv: {
          vulns: [
            {
              id: "GHSA-aff-sev-0001",
              summary: "Per-package high severity",
              affected: [
                {
                  severity: [
                    {
                      type: "CVSS_V3",
                      score: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
      () => checkOsvAdvisories("pkg", "1.0.0"),
    )
    expect(affRes).toContain("GHSA-aff-sev-0001")

    // scheduled() isolates per-task errors so later maintenance tasks still run
    let prunedStaging = false
    const cronEnv = {
      ...env,
      SECURITY_REVIEW: {
        send: async () => {
          throw new Error("queue hiccup")
        },
      },
      RELEASES: {
        list: async () => {
          prunedStaging = true
          return { objects: [], truncated: false }
        },
        delete: async () => {},
      },
    }
    await consumer.scheduled({} as ScheduledController, cronEnv as unknown as Env)
    expect(prunedStaging).toBe(true)
  })
})

describe("marketplace plugin dependencies", () => {
  const consumer = {
    ...MANIFEST,
    ...CLI_SETUP,
    dependencies: { ledger: "^1.2.0" },
    optionalDependencies: { mailer: "2.1.0" },
  }

  function post(env: TestEnv, manifest: PluginManifest = consumer) {
    const request = new Request("https://market.test/api/publish", {
      method: "POST",
      headers: { authorization: "Bearer publisher" },
      body: JSON.stringify({ manifest }),
    })
    return offline(
      () =>
        publish({
          env: { ...env, MARKETPLACE_TOKEN: "publisher" },
          request,
        } as never),
      manifest,
      CLI_GUIDE,
    )
  }

  async function release(env: TestEnv, id: string, version: string) {
    const manifest = { ...MANIFEST, id, version }
    const { enqueuedAt } = await enqueueSecurityReview(
      env,
      manifest,
      null,
      null,
    )
    await processSecurityReviewOffline(env, manifest, enqueuedAt)
  }

  async function processSecurityReviewOffline(
    env: TestEnv,
    manifest: PluginManifest,
    enqueuedAt: number,
  ) {
    await offline(
      () =>
        processSecurityReview(env, {
          pluginId: manifest.id,
          version: manifest.version,
          enqueuedAt,
        }),
      manifest,
      CLI_GUIDE,
    )
  }

  test("only existing legacy listings can publish without CLI setup and opting in is permanent", async () => {
    const { env } = openEnv({ review_verdict: [COMBINED_PASS] })
    const legacy = { ...MANIFEST, compatibility: { minApiVersion: "1.3.0" } }
    const first = await post(env, legacy)
    expect(first.status).toBe(400)
    expect(await first.json()).toMatchObject({ code: "configuration_required" })
    expect(await getPluginRow(env.DB, legacy.id)).toBeNull()

    await release(env, legacy.id, "0.9.0")
    expect((await post(env, legacy)).status).toBe(200)
    const enrolled = { ...legacy, ...CLI_SETUP, version: "1.1.0" }
    expect((await post(env, enrolled)).status).toBe(200)
    expect((await getVersionRow(env.DB, enrolled.id, enrolled.version))?.security_status).toBe("pass")
    const downgrade = await post(env, { ...legacy, version: "1.2.0" })
    expect(downgrade.status).toBe(400)
    expect(await downgrade.json()).toMatchObject({ code: "configuration_required" })
    expect(await getVersionRow(env.DB, legacy.id, "1.2.0")).toBeNull()
  })

  test("rejects missing required and optional versions before enqueue and accepts older matches", async () => {
    const { env, calls } = openEnv({ review_verdict: [COMBINED_PASS] })
    const missing = await post(env)
    expect(missing.status).toBe(409)
    expect(await missing.json()).toMatchObject({
      code: "dependency_unavailable",
      error: expect.stringContaining("ledger matches ^1.2.0"),
    })
    expect(calls).toHaveLength(0)
    await release(env, "ledger", "2.0.0")
    await release(env, "ledger", "1.3.0-rc")
    await release(env, "ledger", "beta")
    expect((await post(env)).status).toBe(409)
    await release(env, "ledger", "1.10.0")
    await release(env, "ledger", "3.0.0")
    await release(env, "mailer", "2.1.1")
    expect((await (await post(env)).json()).error).toContain(
      "mailer matches 2.1.0",
    )
    expect(await getPluginRow(env.DB, MANIFEST.id)).toBeNull()
    await release(env, "mailer", "2.1.0")
    const accepted = await post(env)
    expect(accepted.status).toBe(200)
    expect((await version(env)).security_status).toBe("pass")
    expect((await getPluginRow(env.DB, MANIFEST.id))?.status).toBe("approved")
  })

  test("only passed, correctly identified desktop releases on approved listings count", async () => {
    const { env } = openEnv({ review_verdict: [COMBINED_PASS] })
    const manifest = { ...consumer, dependencies: { ledger: ">=1.0.0 <2.0.0" } }
    await release(env, "mailer", "2.1.0")
    await release(env, "ledger", "1.9.0")
    const db = (env.DB as unknown as SqliteD1).raw
    db.run("UPDATE plugins SET status='rejected' WHERE id='ledger'")
    expect((await post(env, manifest)).status).toBe(409)
    db.run("UPDATE plugins SET status='approved' WHERE id='ledger'")
    for (const status of [
      "queued",
      "running",
      "error",
      "concern",
      "unreviewed",
    ]) {
      db.run(
        "UPDATE plugin_versions SET security_status=? WHERE plugin_id='ledger'",
        [status],
      )
      expect((await post(env, manifest)).status).toBe(409)
    }
    for (const raw of [
      "{",
      JSON.stringify({ ...MANIFEST, id: "other", version: "1.9.0" }),
      JSON.stringify({ ...MANIFEST, id: "ledger" }),
      JSON.stringify({ ...sensor, id: "ledger", version: "1.9.0" }),
    ]) {
      db.run(
        "UPDATE plugin_versions SET manifest=?, security_status='pass' WHERE plugin_id='ledger'",
        [raw],
      )
      expect((await post(env, manifest)).status).toBe(409)
    }
  })

  test("the verdict write checks the selected versions again after lookup", async () => {
    const { env } = openEnv({ review_verdict: [COMBINED_PASS] })
    await release(env, "ledger", "1.2.0")
    await release(env, "mailer", "2.1.0")
    const { enqueuedAt } = await enqueueSecurityReview(
      env,
      consumer,
      null,
      null,
    )
    const db = env.DB as unknown as SqliteD1
    const prepare = db.prepare.bind(db)
    db.prepare = (sql) => {
      if (sql.includes("RETURNING 1 AS settled")) {
        db.prepare = prepare
        db.raw.run("UPDATE plugins SET status='rejected' WHERE id='ledger'")
      }
      return prepare(sql)
    }
    await processSecurityReviewOffline(env, consumer, enqueuedAt)
    expect(await version(env)).toMatchObject({
      security_status: "error",
      security_error: expect.stringContaining("dependency changed"),
      artifact_key: null,
    })
    expect((await getPluginRow(env.DB, consumer.id))?.status).not.toBe(
      "approved",
    )
  })

  test("a withdrawal during queued review cannot leave a passed or unreviewed consumer", async () => {
    for (const status of ["pass", "unreviewed"] as const) {
      const { env } = openEnv({ review_verdict: [COMBINED_PASS] })
      await release(env, "ledger", "1.2.0")
      await release(env, "mailer", "2.1.0")
      const { enqueuedAt } = await enqueueSecurityReview(
        env,
        consumer,
        null,
        null,
      )
      await env.DB.prepare(
        "UPDATE plugins SET status='rejected' WHERE id='mailer'",
      ).run()
      if (status === "pass")
        await processSecurityReviewOffline(env, consumer, enqueuedAt)
      else
        await applySecurityReview(
          env,
          consumer,
          {
            status,
            artifactKey: "pending",
            artifactSha256: "b".repeat(64),
            findings: [],
            notes: [],
            severity: null,
            issueUrl: null,
            error: null,
          },
          enqueuedAt,
          null,
        )
      expect(await version(env)).toMatchObject({
        security_status: "error",
        artifact_key: null,
        security_error: expect.stringContaining("mailer matches 2.1.0"),
      })
      expect((await getPluginRow(env.DB, consumer.id))?.status).not.toBe(
        "approved",
      )
    }
  })
})

test("Worker negotiation discloses capabilities without enqueuing or granting access", async () => {
  const { env, calls } = openEnv({})
  const discovery = await discoverWorkers().json()
  expect(discovery.workerReview).toEqual(workerMarketplace)
  const post = async (manifest: unknown, workerContract?: string) => {
    const request = new Request("https://market.test/api/publish", {
      method: "POST",
      headers: { authorization: "Bearer publisher" },
      body: JSON.stringify({ manifest, workerContract }),
    })
    return publish({
      env: { ...env, MARKETPLACE_TOKEN: "publisher" },
      request,
    } as never)
  }
  const contract = workerMarketplace.contract
  for (const version of [undefined, "1.3.0", "open-bot.worker-review.v2"])
    expect((await post(sensor, version)).status).toBe(409)
  for (const invalid of [
    { ...sensor, worker: null },
    { ...sensor, compatibility: undefined },
    { ...sensor, services: {} },
    MANIFEST,
  ])
    expect((await post(invalid, contract)).status).toBe(400)
  for (const [manifest, fragment] of [
    [sensor, "telemetry.v1.observe"],
    [station, "database.receipt"],
    [live, "WebSocket"],
  ] as const) {
    const res = await post(manifest, contract)
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe("worker_distribution_disabled")
    expect(body.capabilities.join(" ")).toContain(fragment)
    expect(body.workerReview).toMatchObject({
      placement: "dedicated",
      distribution: "disabled",
      grants: "separate-owner-approval",
    })
    expect(await getPluginRow(env.DB, manifest.id)).toBeNull()
  }
  expect(calls).toHaveLength(0)
})

test("a queued Worker or late pass cannot publish an update or replace a good release", async () => {
  const { env, calls } = openEnv({})
  const message = await queued(env)
  const worker = {
    ...sensor,
    id: MANIFEST.id,
    version: MANIFEST.version,
  } as unknown as PluginManifest
  const db = (env.DB as unknown as SqliteD1).raw
  db.run(
    "UPDATE plugins SET status='approved',latest_version='0.9.0',security_status='pass'",
  )
  db.run("UPDATE plugin_versions SET manifest=?", [JSON.stringify(worker)])
  await expect(enqueueSecurityReview(env, worker, null, null)).rejects.toThrow(
    "disabled",
  )
  expect(await runInlineReview(env, worker, null)).toMatchObject({
    status: "error",
    artifactKey: null,
  })
  await processSecurityReview(env, message)
  expect(await version(env)).toMatchObject({
    security_status: "error",
    artifact_key: null,
    artifact_sha256: null,
  })
  db.run(
    "UPDATE plugin_versions SET security_status='queued',review_attempt=NULL",
  )
  const pass = {
    status: "pass" as const,
    artifactKey: "bad",
    artifactSha256: "a".repeat(64),
    findings: [],
    notes: [],
    severity: null,
    issueUrl: null,
    error: null,
  }
  expect(
    await applySecurityReview(env, MANIFEST, pass, message.enqueuedAt, null),
  ).toBeFalse()
  await applySecurityReview(env, worker, pass, message.enqueuedAt, null)
  expect(await version(env)).toMatchObject({
    security_status: "error",
    artifact_key: null,
    artifact_sha256: null,
  })
  expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
    status: "approved",
    latest_version: "0.9.0",
    security_status: "pass",
  })
  expect(calls).toHaveLength(0)
})

test("old Worker verdicts and pinned releases cannot expose a download or an installable listing", async () => {
  const { env } = openEnv({})
  await queued(env)
  const db = (env.DB as unknown as SqliteD1).raw
  const worker = { ...sensor, id: MANIFEST.id, version: MANIFEST.version }
  db.run("UPDATE plugins SET status='approved',security_status='pass'")
  db.run(
    "UPDATE plugin_versions SET manifest=?,security_status='pass',artifact_sha256=?",
    [JSON.stringify(worker), "a".repeat(64)],
  )
  const id = worker.id
  const context = {
    env: { ...env, MARKETPLACE_TOKEN: "publisher" },
    params: { id },
    request: new Request(
      `https://market.test/api/plugins/${id}?version=${worker.version}`,
      { headers: { authorization: "Bearer publisher" } },
    ),
  } as never
  expect((await getDetail(context)).status).toBe(403)
  expect((await searchCatalog(env.DB, {})).total).toBe(0)
  for (const status of ["pass", "unreviewed", "concern"])
    for (const locator of ["release.tar.gz", "github-release:invalid"]) {
      db.run("UPDATE plugin_versions SET security_status=?,artifact_key=?", [
        status,
        locator,
      ])
      expect((await artifact(context)).status).toBe(403)
      expect((await getReview(context)).status).toBe(404)
    }
  db.run("UPDATE plugins SET status='rejected'")
  expect((await getDetail(context)).status).toBe(404)
  expect((await artifact(context)).status).toBe(403)
})

test("withdrawing the listed version removes an approved listing from discovery", async () => {
  const { env } = openEnv({})
  await queued(env)
  const db = (env.DB as unknown as SqliteD1).raw
  db.run("UPDATE plugins SET status='approved',security_status='pass'")
  expect((await searchCatalog(env.DB, {})).total).toBe(1)
  db.run("DELETE FROM plugin_versions")
  expect((await searchCatalog(env.DB, {})).total).toBe(0)
})
