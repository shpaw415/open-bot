import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { PluginManifest } from "@open-bot/plugin-kit"
import consumer from "../../../workers/review-worker/src/review-consumer"
import { getPluginRow, getVersionRow, type VersionRow } from "./db"
import { REVIEW_MAX_ATTEMPTS, type SecurityReviewMessage } from "./review-state"
import {
  enqueueSecurityReview,
  expireReviews,
  markReviewRunning,
  REVIEW_LEASE_MS,
  failSecurityReview,
  markReviewRetry,
  processSecurityReview,
  reviewViewFromResult,
  reviewViewFromRow,
  runInlineReview,
  terminalReviewError,
} from "./review-store"
import {
  CONCERN,
  EXHAUSTED,
  fakeAi,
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
  requestVendor,
  processVendor,
  wakeVendorWaiters,
  findVendor,
} from "./vendor-review"

// Minimal D1 adapter over bun:sqlite (same pattern as issues.test.ts), with
// every migration applied for a real schema. The queue consumer has no test
// harness of its own and the marketplace tsconfig already type-checks it, so
// its tests live here against the real store.
class SqliteD1 {
  constructor(readonly raw: Database) {}
  prepare(sql: string) {
    return {
      bind: (...params: unknown[]) => {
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
      },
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
    expect(error).toMatchObject({ stage: "call", reason: "exception" })
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "running", analyzed_at: null })
    expect(reviewViewFromRow(row)).toMatchObject({
      status: "running",
      error: null,
      retry: {
        pass: "security",
        stage: "call",
        reason: "exception",
        attempt: 1,
        final: false,
        maxAttempts: REVIEW_MAX_ATTEMPTS,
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
    const { env } = openEnv({
      security_verdict: [EXHAUSTED],
      privacy_verdict: [PASS],
    })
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
      '{"pass":"security","stage":"parse","finishReason":"length","contentChars":0,"attempt":3,"reason":"exhausted"}',
    )
    expect((row.security_error ?? "").length).toBeLessThanOrEqual(500)
    expect(reviewViewFromRow(row)).toMatchObject({
      status: "error",
      error: row.security_error,
      retry: { attempt: 3, final: true, maxAttempts: REVIEW_MAX_ATTEMPTS },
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
    expect(passCalls(calls, "security_verdict")).toHaveLength(3)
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
    expect(calls).toHaveLength(2)
    expect(failing.calls).toHaveLength(0)
  })
})

describe("inline review (loopback publish)", () => {
  test("records a transient failure as terminal with the attempt-1 detail", async () => {
    const { env } = openEnv({
      security_verdict: [EXHAUSTED],
      privacy_verdict: [PASS],
    })
    const review = await offline(() => runInlineReview(env, MANIFEST, null))
    expect(review.status).toBe("error")
    expect(review.error).toBe(
      '{"pass":"security","stage":"parse","finishReason":"length","contentChars":0,"attempt":1,"reason":"exhausted"}',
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
    expect(passCalls(calls, "security_verdict")).toHaveLength(2)
  })
})

describe("review queue consumer", () => {
  function delivery(message: SecurityReviewMessage, attempts: number) {
    const calls = { ack: 0, retry: 0 }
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
          retry: () => {
            calls.retry += 1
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
    expect(calls).toEqual({ ack: 0, retry: 1 })
    const row = await version(env)
    expect(row).toMatchObject({ security_status: "running", analyzed_at: null })
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
    })
  })

  test("the last attempt records the terminal failure and acks", async () => {
    const { env } = openEnv({
      security_verdict: [EXHAUSTED],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    const { batch, calls } = delivery(message, REVIEW_MAX_ATTEMPTS)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 1, retry: 0 })
    const row = await version(env)
    expect(row.security_status).toBe("error")
    expect(row.security_error).toBe(
      '{"pass":"security","stage":"parse","finishReason":"length","contentChars":0,"attempt":3,"reason":"exhausted"}',
    )
    expect(await getPluginRow(env.DB, MANIFEST.id)).toMatchObject({
      status: "pending",
      security_status: "error",
    })
  })

  test("a completed review is acked once", async () => {
    const { env } = openEnv({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const message = await queued(env)
    const { batch, calls } = delivery(message, 1)
    await offline(() => consumer.queue(batch, env as unknown as Env))
    expect(calls).toEqual({ ack: 1, retry: 0 })
    expect((await version(env)).security_status).toBe("pass")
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
    const { env, calls } = openEnv({
      security_verdict: [CONCERN],
      privacy_verdict: [PASS],
    })
    await env.DB.prepare("UPDATE vendored_limits SET monthly=?").bind(1).run()
    const file = manifest.files?.[0]?.vendored
    if (!file) throw new Error("missing fixture")
    await withNetwork(routes, async () => {
      expect(await requestVendor(env, file, "owner")).toMatchObject({
        status: "blocked",
        reason: "curl|bash",
      })
      expect(await requestVendor(env, file, "other")).toMatchObject({
        status: "blocked",
      })
      expect(calls).toHaveLength(2)
      const hash = await sha256Hex(renderer)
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
    })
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
      for (let chunk = 0; chunk < 12; chunk++) {
        const id = jobs.shift()?.vendorId
        if (!id) throw new Error("missing chunk job")
        await processVendor(env, id, true)
        if (chunk < 11)
          expect((await findVendor(env.DB, file))?.status).toBe("pending")
      }
      expect(await findVendor(env.DB, file)).toMatchObject({
        status: "approved",
      })
      expect(calls).toHaveLength(24)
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
      expect(calls).toHaveLength(26)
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
    expect(passCalls(calls, "security_verdict")).toHaveLength(1)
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
      '{"pass":"security","stage":"call","finishReason":null,"contentChars":0,"attempt":3,"reason":"registry"}',
    )
  })
})
