import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { openDatabase, type User } from "@open-bot/db"
import { validatePluginManifest } from "@open-bot/plugin-kit"
import * as docker from "./docker"
import { pluginFrameBridge } from "./plugin-frame-bridge"
import {
  commitPluginVaultAtomic,
  isStructuredVaultValue,
  parseVaultCommitRequest,
  STRUCTURED_VAULT_FORMAT,
  type StructuredVaultEnvelope,
} from "./plugin-vault-store"
import { handlePlugins } from "./plugins"

afterEach(() => {
  mock.restore()
})

const user: User = {
  id: "owner-1",
  email: "owner@localhost",
  role: "user",
  disabled: false,
  passwordHash: "hash",
  createdAt: 1,
  mustChangePassword: false,
}

function setup() {
  const db = openDatabase(":memory:")
  db.createUser(user)
  const parsed = validatePluginManifest({
    id: "mail-bridge",
    name: "Mail Bridge",
    author: "open-bot",
    description: "Multi-account mail bridge",
    repo: "example/mail-bridge",
    category: "utilities",
    version: "1.0.0",
    tags: [],
    permissions: {
      vaultCreate: ["mail_accounts", "flat_token"],
    },
  })
  if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
  db.createInstalledPlugin({
    id: "inst-1",
    userId: user.id,
    pluginId: "mail-bridge",
    version: "1.0.0",
    manifest: JSON.stringify(parsed.manifest),
    source: "marketplace",
    readme: null,
    applied: "{}",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  })
  return { db, manifest: parsed.manifest }
}

describe("#376 owner-only atomic structured vault store", () => {
  test("appends bindings atomically without overwriting sibling entries and returns non-secret receipt only", () => {
    const { db } = setup()
    const first = commitPluginVaultAtomic(
      db,
      user.id,
      "mail-bridge",
      parseVaultCommitRequest({
        slug: "mail_accounts",
        mode: "append-binding",
        secret: "super-secret-imap-1",
        destination: "imap.work.example:993",
        permissions: ["Read inbox", "Send mail"],
        secretField: "password",
        binding: {
          id: "work-imap",
          label: "Work IMAP",
          fields: { host: "imap.work.example", port: 993, tls: true },
        },
      }),
    )
    expect(first.receipt).toMatchObject({
      ok: true,
      slug: "mail_accounts",
      mode: "append-binding",
      bindingId: "work-imap",
      bindingCount: 1,
      destination: "imap.work.example:993",
      permissions: ["Read inbox", "Send mail"],
    })
    expect(JSON.stringify(first.receipt)).not.toContain("super-secret-imap-1")

    // Append a second sibling binding — first binding must remain untouched.
    const second = commitPluginVaultAtomic(
      db,
      user.id,
      "mail-bridge",
      parseVaultCommitRequest({
        slug: "mail_accounts",
        mode: "append-binding",
        secret: "super-secret-imap-2",
        destination: "imap.personal.example:993",
        permissions: ["Read inbox"],
        secretField: "password",
        binding: {
          id: "personal-imap",
          label: "Personal IMAP",
          fields: { host: "imap.personal.example", port: 993, tls: true },
        },
      }),
    )
    expect(second.receipt.bindingCount).toBe(2)
    expect(JSON.stringify(second.receipt)).not.toContain("super-secret-imap-2")

    const stored = db.getUserKey(user.id, "mail_accounts")
    expect(isStructuredVaultValue(stored?.apiKey)).toBe(true)
    const env = JSON.parse(stored!.apiKey) as StructuredVaultEnvelope
    expect(env.format).toBe(STRUCTURED_VAULT_FORMAT)
    expect(env.version).toBe(1)
    expect(env.bindings["work-imap"]).toMatchObject({
      id: "work-imap",
      host: "imap.work.example",
      password: "super-secret-imap-1",
    })
    expect(env.bindings["personal-imap"]).toMatchObject({
      id: "personal-imap",
      host: "imap.personal.example",
      password: "super-secret-imap-2",
    })

    // Duplicate binding ID refuses without modifying existing sibling.
    expect(() =>
      commitPluginVaultAtomic(
        db,
        user.id,
        "mail-bridge",
        parseVaultCommitRequest({
          slug: "mail_accounts",
          mode: "append-binding",
          secret: "attempted-overwrite",
          destination: "imap.evil.example:993",
          permissions: ["Read inbox"],
          binding: { id: "work-imap" },
        }),
      ),
    ).toThrow("already exists")

    // Undeclared slug is refused.
    expect(() =>
      commitPluginVaultAtomic(
        db,
        user.id,
        "mail-bridge",
        parseVaultCommitRequest({
          slug: "other_plugin_slug",
          mode: "append-binding",
          secret: "s",
          destination: "https://example.com",
          permissions: ["read"],
          binding: { id: "b1" },
        }),
      ),
    ).toThrow("not declared")

    // Flat secret cannot be overwritten by append-binding, and structured cannot be overwritten by mode=set.
    db.setUserKey(user.id, "flat_token", {
      apiKey: "existing-flat-secret",
      accountId: "",
      gatewayId: "",
      gatewayToken: "",
      gatewaySlug: "",
      baseUrl: "",
    })
    expect(() =>
      commitPluginVaultAtomic(
        db,
        user.id,
        "mail-bridge",
        parseVaultCommitRequest({
          slug: "flat_token",
          mode: "append-binding",
          secret: "x",
          destination: "https://example.com",
          permissions: ["read"],
          binding: { id: "b1" },
        }),
      ),
    ).toThrow("flat secret")

    expect(() =>
      commitPluginVaultAtomic(
        db,
        user.id,
        "mail-bridge",
        parseVaultCommitRequest({
          slug: "mail_accounts",
          mode: "set",
          secret: "flat-overwrite",
          destination: "https://example.com",
          permissions: ["read"],
        }),
      ),
    ).toThrow("structured bindings")
  })

  test("POST /vault/commit enforces owner-only session, same-origin secure context, and guards flat POST /vault", async () => {
    const { db } = setup()
    spyOn(docker, "isRunning").mockResolvedValue(false)
    const payload = {
      slug: "mail_accounts",
      mode: "append-binding",
      secret: "owner-typed-secret-xyz",
      destination: "https://api.mail.example/v1",
      permissions: ["Send notifications"],
      binding: { id: "acct-1", label: "Primary" },
    }
    const callCommit = (
      agentFlag: boolean,
      headers: Record<string, string> = {
        "content-type": "application/json",
        origin: "https://bot.example.com",
      },
    ) =>
      handlePlugins(
        new Request("https://bot.example.com/api/plugins/installed/mail-bridge/vault/commit", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
        new URL("https://bot.example.com/api/plugins/installed/mail-bridge/vault/commit"),
        db,
        user,
        { emit() {} },
        undefined,
        agentFlag,
      )!

    // Agent token is rejected.
    const agentRes = await callCommit(true)
    expect(agentRes.status).toBe(403)
    expect(await agentRes.json()).toMatchObject({ code: "owner_only" })

    // Authorization header is rejected even on non-agent dispatch.
    const authRes = await callCommit(false, {
      "content-type": "application/json",
      origin: "https://bot.example.com",
      authorization: "Bearer leaked",
    })
    expect(authRes.status).toBe(403)

    // Cross-origin or insecure HTTP non-loopback is rejected.
    const badOrigin = await callCommit(false, {
      "content-type": "application/json",
      origin: "https://evil.example.com",
    })
    expect(badOrigin.status).toBe(403)
    expect(await badOrigin.json()).toMatchObject({ code: "origin_required" })

    // Owner dashboard cookie + same-origin HTTPS commits cleanly and returns non-secret receipt.
    const okRes = await callCommit(false)
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get("cache-control")).toBe("no-store")
    const okBody = (await okRes.json()) as Record<string, unknown>
    expect(okBody).toMatchObject({
      ok: true,
      slug: "mail_accounts",
      mode: "append-binding",
      bindingId: "acct-1",
      bindingCount: 1,
    })
    expect(JSON.stringify(okBody)).not.toContain("owner-typed-secret-xyz")

    // Flat POST /vault refuses to clobber the structured slot with a non-empty string.
    const flatClobber = await handlePlugins(
      new Request("https://bot.example.com/api/plugins/installed/mail-bridge/vault", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug: "mail_accounts",
          value: { apiKey: "overwrite-flat" },
        }),
      }),
      new URL("https://bot.example.com/api/plugins/installed/mail-bridge/vault"),
      db,
      user,
      { emit() {} },
      undefined,
      false,
    )!
    expect(flatClobber.status).toBe(409)
    expect(await flatClobber.json()).toMatchObject({ code: "vault_format_conflict" })
  })

  test("pluginFrameBridge exposes vault.request capability and method", () => {
    const html = pluginFrameBridge({ db: false })
    expect(html).toContain('"vault.request"')
    expect(html).toContain('"vault-request"')
  })
})
