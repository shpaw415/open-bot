import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProtectedVault, slots } from "./protected-vault"
import { parseGitHubRepo, validGitLease } from "./secret-git"
import { type PluginSecretsAdapter, SecretRequests } from "./secret-requests"

const noPlugins: PluginSecretsAdapter = {
  target: () => null,
  apply: async () => ({ result: "refused" }),
}

function makeFixture(opts?: {
  fetchImpl?: typeof fetch
  upstreamOrigin?: string
  timeoutMs?: number
  now?: () => number
}) {
  const dir = mkdtempSync(join(tmpdir(), "ob-secret-git-"))
  const vault = new ProtectedVault(join(dir, "vault"), join(dir, "keys"))
  const wakes: string[] = []
  const changes: string[] = []
  const bucket = new SecretRequests(
    async () => "accepted",
    600000,
    vault,
    async () => ["1.1.1.1"],
    undefined,
    opts,
  )
  const agent = {
    userId: "u1",
    origin: null as string | null,
    valid: async (id: string) => id === "ses_1",
    changed: (id: string) => changes.push(id),
    wake: (_id: string, text: string) => wakes.push(text),
    plugins: noPlugins,
  }
  const dashboard = {
    ...agent,
    origin: "https://bot.example",
  }
  const send = (
    method: string,
    path: string,
    ctx: typeof agent,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ) => {
    const url = new URL(`http://control/api/secrets/${path}`)
    const headers: Record<string, string> = { ...(extraHeaders ?? {}) }
    if (ctx.origin) headers.origin = ctx.origin
    if (body !== undefined && typeof body !== "string" && !(body instanceof Uint8Array)) {
      headers["content-type"] = "application/json"
    }
    const reqBody: BodyInit | undefined =
      body === undefined
        ? undefined
        : typeof body === "string"
          ? body
          : body instanceof Uint8Array
            ? new Uint8Array(body)
            : JSON.stringify(body)
    if (reqBody !== undefined && !("content-length" in headers)) {
      headers["content-length"] = String(
        typeof reqBody === "string"
          ? Buffer.byteLength(reqBody)
          : reqBody.byteLength,
      )
    }
    return bucket.handle(
      new Request(url, { method, headers, body: reqBody }),
      url,
      ctx,
    )
  }
  return {
    dir,
    vault,
    bucket,
    wakes,
    changes,
    agent,
    dashboard,
    send,
    cleanup() {
      bucket.clear()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe("secret-git validation", () => {
  test("parseGitHubRepo accepts canonical OWNER/REPO and rejects traversal or .git", () => {
    expect(parseGitHubRepo("M2Tech-Solutions/maza-bar-a-pates")).toBe(
      "M2Tech-Solutions/maza-bar-a-pates",
    )
    expect(parseGitHubRepo("a/b")).toBe("a/b")
    expect(parseGitHubRepo("org-1/repo.js")).toBe("org-1/repo.js")

    for (const bad of [
      "",
      "only-owner",
      "a/b/c",
      "-bad/repo",
      "bad-/repo",
      "owner/..",
      "owner/.",
      "owner/a..b",
      "owner/repo.git",
      "owner/repo.GIT",
      "owner/repo?x=1",
      "owner/repo#frag",
      "https://github.com/owner/repo",
    ]) {
      expect(parseGitHubRepo(bad)).toBeNull()
    }
  })

  test("validGitLease enforces mode-specific duration allowlists", () => {
    expect(validGitLease({ durationSeconds: 900 }, "read")).toBe(true)
    expect(validGitLease({ durationSeconds: 3600 }, "read")).toBe(true)
    expect(validGitLease({ durationSeconds: 14400 }, "read")).toBe(true)
    expect(validGitLease({ durationSeconds: 900 }, "push")).toBe(true)
    expect(validGitLease({ durationSeconds: 3600 }, "push")).toBe(true)

    expect(validGitLease({ durationSeconds: 14400 }, "push")).toBe(false)
    expect(validGitLease({ durationSeconds: 86400 }, "read")).toBe(false)
    expect(validGitLease({ durationSeconds: 3600, extra: 1 }, "read")).toBe(
      false,
    )
    expect(validGitLease(null, "read")).toBe(false)
  })
})

describe("secret-git proxy and grants", () => {
  test("github.git.read/push require linked GitHub vault token and reject agent-supplied leases", async () => {
    const f = makeFixture()
    try {
      // Unstored slot -> 400
      const unstored = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/private-repo",
      })
      expect(unstored.status).toBe(400)

      // Store token unlinked -> still 400
      f.vault.apply("u1", slots[0], null, "store", "ghp_secret_pat_1", false)
      const unlinked = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/private-repo",
      })
      expect(unlinked.status).toBe(400)

      // Link slot
      const rev = f.vault.metadata("u1", slots[0]).revision
      f.vault.apply("u1", slots[0], rev, "link")

      // Missing source -> 400
      const noSource = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        target: "acme/private-repo",
      })
      expect(noSource.status).toBe(400)

      // Agent attempting to pass gitLease -> 400
      const agentLease = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/private-repo",
        gitLease: { durationSeconds: 3600 },
      })
      expect(agentLease.status).toBe(400)
    } finally {
      f.cleanup()
    }
  })

  test("one-shot read grant proxies Smart-HTTP v2 upload-pack, blocks push/redirects/wrong-repo, strips auth headers, and burns on DELETE", async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = []
    let mode: "ok" | "redirect" | "unauth" = "ok"
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v
      })
      const body = init?.body ? await new Response(init.body as BodyInit).text() : ""
      seen.push({ url: String(input), method: init?.method ?? "GET", headers, body })
      expect(init?.redirect).toBe("error")
      if (mode === "redirect") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        })
      }
      if (mode === "unauth") {
        return new Response("secret github html", {
          status: 401,
          headers: {
            "www-authenticate": 'Basic realm="GitHub"',
            "set-cookie": "gh_sess=abc",
          },
        })
      }
      return new Response("001e# service=git-upload-pack\n0000", {
        status: 200,
        headers: {
          "content-type": "application/x-git-upload-pack-advertisement",
          "www-authenticate": 'Basic realm="GitHub"',
          "set-cookie": "gh_sess=leak",
        },
      })
    }) as typeof fetch

    const f = makeFixture({ fetchImpl: mockFetch })
    try {
      const pat = "ghp_super_secret_token_999"
      f.vault.apply("u1", slots[0], null, "store", pat, true)

      const created = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "M2Tech-Solutions/maza-bar-a-pates",
      })
      expect(created.status).toBe(201)
      const card = (await created.json()) as {
        id: string
        git: { repo: string; mode: string; leaseDurations: number[] }
      }
      expect(card.git).toEqual({
        repo: "M2Tech-Solutions/maza-bar-a-pates",
        mode: "read",
        leaseDurations: [900, 3600, 14400],
      })

      const approved = await f.send(
        "POST",
        `requests/${card.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1" },
      )
      expect(approved.status).toBe(200)
      const done = (await approved.json()) as {
        status: string
        gitGrant: { id: string; kind: string }
      }
      expect(done.status).toBe("accepted")
      expect(done.gitGrant.kind).toBe("oneshot")
      const grantId = done.gitGrant.id

      // Wake notice carries grant ID and command, NEVER the raw PAT.
      expect(f.wakes.at(-1)).toContain(grantId)
      expect(f.wakes.at(-1)).toContain("ob-secret git")
      expect(f.wakes.at(-1)).not.toContain(pat)

      // 1. Allowed GET info/refs (case-insensitive owner/repo match, forwards canonical)
      const refsRes = await f.send(
        "GET",
        `git/${grantId}/m2tech-solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack`,
        f.agent,
        undefined,
        { "git-protocol": "version=2", cookie: "should-strip=1" },
      )
      expect(refsRes.status).toBe(200)
      expect(refsRes.headers.get("www-authenticate")).toBeNull()
      expect(refsRes.headers.get("set-cookie")).toBeNull()
      expect(refsRes.headers.get("cache-control")).toBe("no-store")
      expect(seen[0].url).toBe(
        "https://github.com/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack",
      )
      expect(seen[0].headers.authorization).toBe(
        `Basic ${Buffer.from(`x-access-token:${pat}`).toString("base64")}`,
      )
      expect(seen[0].headers["git-protocol"]).toBe("version=2")
      expect(seen[0].headers.cookie).toBeUndefined()

      // 2. Allowed multiple POST git-upload-pack requests (Git v2 ls-refs + fetch)
      for (const payload of ["0014command=ls-refs\n0000", "0012command=fetch\n0000"]) {
        const upRes = await f.send(
          "POST",
          `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/git-upload-pack`,
          f.agent,
          payload,
          {
            "content-type": "application/x-git-upload-pack-request",
            "git-protocol": "version=2",
          },
        )
        expect(upRes.status).toBe(200)
      }

      // 3. Disallowed: receive-pack, wrong repo, extra query params, wrong content-type
      expect(
        (
          await f.send(
            "GET",
            `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-receive-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await f.send(
            "POST",
            `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/git-receive-pack`,
            f.agent,
            "data",
            { "content-type": "application/x-git-receive-pack-request" },
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await f.send(
            "GET",
            `git/${grantId}/other-org/other-repo.git/info/refs?service=git-upload-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await f.send(
            "GET",
            `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack&extra=1`,
            f.agent,
          )
        ).status,
      ).toBe(403)

      // 4. Upstream 302 redirect fails closed as 502 without following
      mode = "redirect"
      const redirRes = await f.send(
        "GET",
        `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack`,
        f.agent,
      )
      expect(redirRes.status).toBe(502)

      // 5. Upstream 401 returns clean plain text without WWW-Authenticate or raw body
      mode = "unauth"
      const unauthRes = await f.send(
        "GET",
        `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack`,
        f.agent,
      )
      expect(unauthRes.status).toBe(401)
      expect(unauthRes.headers.get("www-authenticate")).toBeNull()
      expect(await unauthRes.text()).not.toContain("secret github html")

      // 6. Agent burns one-shot grant on exit
      mode = "ok"
      const burn = await f.send("DELETE", `git/${grantId}`, f.agent)
      expect(burn.status).toBe(200)
      expect(await burn.json()).toEqual({ ok: true, burned: true })

      // Subsequent request fails with 403
      const afterBurn = await f.send(
        "GET",
        `git/${grantId}/M2Tech-Solutions/maza-bar-a-pates.git/info/refs?service=git-upload-pack`,
        f.agent,
      )
      expect(afterBurn.status).toBe(403)
    } finally {
      f.cleanup()
    }
  })

  test("one-shot push grant allows exactly one git-receive-pack POST and rejects upload-pack", async () => {
    const mockFetch = (async () =>
      new Response("ok", {
        status: 200,
        headers: { "content-type": "application/x-git-receive-pack-result" },
      })) as unknown as typeof fetch
    const f = makeFixture({ fetchImpl: mockFetch })
    try {
      f.vault.apply("u1", slots[0], null, "store", "ghp_push_pat", true)
      const created = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.push",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/app",
      })
      const card = (await created.json()) as { id: string }
      const approved = await f.send(
        "POST",
        `requests/${card.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1" },
      )
      const grantId = ((await approved.json()) as { gitGrant: { id: string } })
        .gitGrant.id

      // upload-pack rejected on push grant
      expect(
        (
          await f.send(
            "GET",
            `git/${grantId}/acme/app.git/info/refs?service=git-upload-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)

      // info/refs for receive-pack succeeds
      expect(
        (
          await f.send(
            "GET",
            `git/${grantId}/acme/app.git/info/refs?service=git-receive-pack`,
            f.agent,
          )
        ).status,
      ).toBe(200)

      // 1st receive-pack POST succeeds and immediately burns the one-shot push grant
      expect(
        (
          await f.send(
            "POST",
            `git/${grantId}/acme/app.git/git-receive-pack`,
            f.agent,
            "pack-data",
            { "content-type": "application/x-git-receive-pack-request" },
          )
        ).status,
      ).toBe(200)

      // 2nd receive-pack POST is refused
      expect(
        (
          await f.send(
            "POST",
            `git/${grantId}/acme/app.git/git-receive-pack`,
            f.agent,
            "pack-data-2",
            { "content-type": "application/x-git-receive-pack-request" },
          )
        ).status,
      ).toBe(403)
    } finally {
      f.cleanup()
    }
  })

  test("owner opt-in time-bounded lease is reusable, listed in vault, revocable in Keys, and invalidated on vault mutation or expiry", async () => {
    let clock = 1_700_000_000_000
    const mockFetch = (async () =>
      new Response("ok", {
        status: 200,
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      })) as unknown as typeof fetch
    const f = makeFixture({ fetchImpl: mockFetch, now: () => clock })
    try {
      f.vault.apply("u1", slots[0], null, "store", "ghp_lease_pat", true)

      const created = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/private",
      })
      const card = (await created.json()) as { id: string }

      // Invalid duration refused
      const badLease = await f.send(
        "POST",
        `requests/${card.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1", gitLease: { durationSeconds: 999999 } },
      )
      expect(badLease.status).toBe(400)

      // Valid 1-hour owner opt-in lease succeeds
      const approved = await f.send(
        "POST",
        `requests/${card.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1", gitLease: { durationSeconds: 3600 } },
      )
      expect(approved.status).toBe(200)
      const done = (await approved.json()) as {
        gitGrant: { id: string; kind: string; expiresAt: number }
      }
      expect(done.gitGrant.kind).toBe("lease")
      expect(done.gitGrant.expiresAt).toBe(clock + 3600 * 1000)
      const leaseId = done.gitGrant.id

      // Listed in /api/secrets/git/grants and /api/secrets/vault
      const grantsRes = await f.send(
        "GET",
        "git/grants?repo=acme/private&mode=read",
        f.agent,
      )
      expect(grantsRes.status).toBe(200)
      const grantsBody = (await grantsRes.json()) as {
        grants: { id: string; kind: string; repo: string; mode: string }[]
      }
      expect(grantsBody.grants).toHaveLength(1)
      expect(grantsBody.grants[0]).toMatchObject({
        id: leaseId,
        kind: "lease",
        repo: "acme/private",
        mode: "read",
      })

      const vaultRes = await f.send("GET", "vault", f.dashboard)
      const vaultBody = (await vaultRes.json()) as {
        gitLeases: { id: string; uses: number }[]
      }
      expect(vaultBody.gitLeases).toHaveLength(1)
      expect(vaultBody.gitLeases[0].id).toBe(leaseId)

      // Agent DELETE does NOT burn an owner lease
      const delRes = await f.send("DELETE", `git/${leaseId}`, f.agent)
      expect(await delRes.json()).toEqual({ ok: true, burned: false })

      // Reusable across multiple commands
      for (let i = 0; i < 3; i++) {
        expect(
          (
            await f.send(
              "GET",
              `git/${leaseId}/acme/private.git/info/refs?service=git-upload-pack`,
              f.agent,
            )
          ).status,
        ).toBe(200)
      }

      // Agent cannot call dashboard revoke route
      expect(
        (
          await f.send("POST", `git/leases/${leaseId}/revoke`, f.agent)
        ).status,
      ).toBe(403)

      // Dashboard revoke immediately kills lease
      const revokeRes = await f.send(
        "POST",
        `git/leases/${leaseId}/revoke`,
        f.dashboard,
      )
      expect(revokeRes.status).toBe(200)
      expect(
        (
          await f.send(
            "GET",
            `git/${leaseId}/acme/private.git/info/refs?service=git-upload-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)

      // Re-issue a 15m lease and verify vault revoke purges it immediately
      const c2 = (await (
        await f.send("POST", "requests", f.agent, {
          sessionId: "ses_1",
          operation: "github.git.read",
          source: "api/github/GITHUB_TOKEN",
          target: "acme/private",
        })
      ).json()) as { id: string }
      const l2 = (await (
        await f.send("POST", `requests/${c2.id}/submit`, f.dashboard, {
          sessionId: "ses_1",
          gitLease: { durationSeconds: 900 },
        })
      ).json()) as { gitGrant: { id: string } }

      const rev = f.vault.metadata("u1", slots[0]).revision
      expect(
        (
          await f.send("POST", "vault", f.dashboard, {
            target: "api/github/GITHUB_TOKEN",
            revision: rev,
            mode: "revoke",
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await f.send(
            "GET",
            `git/${l2.gitGrant.id}/acme/private.git/info/refs?service=git-upload-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)

      // Re-link, issue 15m lease, advance clock past expiry -> 403
      const rev2 = f.vault.metadata("u1", slots[0]).revision
      f.vault.apply("u1", slots[0], rev2, "link")
      const c3 = (await (
        await f.send("POST", "requests", f.agent, {
          sessionId: "ses_1",
          operation: "github.git.read",
          source: "api/github/GITHUB_TOKEN",
          target: "acme/private",
        })
      ).json()) as { id: string }
      const l3 = (await (
        await f.send("POST", `requests/${c3.id}/submit`, f.dashboard, {
          sessionId: "ses_1",
          gitLease: { durationSeconds: 900 },
        })
      ).json()) as { gitGrant: { id: string } }

      clock += 901 * 1000
      expect(
        (
          await f.send(
            "GET",
            `git/${l3.gitGrant.id}/acme/private.git/info/refs?service=git-upload-pack`,
            f.agent,
          )
        ).status,
      ).toBe(403)
    } finally {
      f.cleanup()
    }
  })

  test("stalled upstream stream releases concurrency slot on timeout and one-shot push info/refs enforces exact cap of 4", async () => {
    let stall = true
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (stall) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.error(new Error("aborted"))
              } catch {
                /* already closed */
              }
            })
          },
        })
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/x-git-upload-pack-advertisement" },
        })
      }
      return new Response("ok", {
        status: 200,
        headers: { "content-type": "application/x-git-upload-pack-advertisement" },
      })
    }) as unknown as typeof fetch

    const f = makeFixture({ fetchImpl: mockFetch, timeoutMs: 40 })
    try {
      f.vault.apply("u1", slots[0], null, "store", "ghp_timeout_pat", true)
      const created = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.read",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/stall",
      })
      const card = (await created.json()) as { id: string }
      const approved = await f.send(
        "POST",
        `requests/${card.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1", gitLease: { durationSeconds: 900 } },
      )
      const leaseId = ((await approved.json()) as { gitGrant: { id: string } })
        .gitGrant.id

      // Occupy all 4 concurrency slots with stalled streams.
      const stalled = await Promise.all(
        Array.from({ length: 4 }, () =>
          f.send(
            "GET",
            `git/${leaseId}/acme/stall.git/info/refs?service=git-upload-pack`,
            f.agent,
          ),
        ),
      )
      expect(stalled.every((r) => r.status === 200)).toBe(true)

      // 5th concurrent request hits 429 while stalled streams are still open.
      const limited = await f.send(
        "GET",
        `git/${leaseId}/acme/stall.git/info/refs?service=git-upload-pack`,
        f.agent,
      )
      expect(limited.status).toBe(429)

      // Wait for timeoutMs (40ms) to abort stalled streams and release all slots.
      await Bun.sleep(90)
      stall = false
      const recovered = await f.send(
        "GET",
        `git/${leaseId}/acme/stall.git/info/refs?service=git-upload-pack`,
        f.agent,
      )
      expect(recovered.status).toBe(200)
      await recovered.text()

      // One-shot push allows exactly 4 info/refs, 5th returns 403.
      const pCreated = await f.send("POST", "requests", f.agent, {
        sessionId: "ses_1",
        operation: "github.git.push",
        source: "api/github/GITHUB_TOKEN",
        target: "acme/stall",
      })
      const pCard = (await pCreated.json()) as { id: string }
      const pApproved = await f.send(
        "POST",
        `requests/${pCard.id}/submit`,
        f.dashboard,
        { sessionId: "ses_1" },
      )
      const pushId = ((await pApproved.json()) as { gitGrant: { id: string } })
        .gitGrant.id
      for (let i = 0; i < 4; i++) {
        const res = await f.send(
          "GET",
          `git/${pushId}/acme/stall.git/info/refs?service=git-receive-pack`,
          f.agent,
        )
        expect(res.status).toBe(200)
        await res.text()
      }
      const fifth = await f.send(
        "GET",
        `git/${pushId}/acme/stall.git/info/refs?service=git-receive-pack`,
        f.agent,
      )
      expect(fifth.status).toBe(403)
    } finally {
      f.cleanup()
    }
  })
})
