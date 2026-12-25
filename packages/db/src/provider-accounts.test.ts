import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "./index"

const dirs: string[] = []

function makeDb() {
  const dir = mkdtempSync(join(tmpdir(), "ob-db-oauth-"))
  dirs.push(dir)
  return openDatabase(join(dir, "open-bot.sqlite"))
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe("provider_oauth_accounts", () => {
  test("enforces single active account per (user, scope, provider) and atomic switching", () => {
    const db = makeDb()
    try {
      const a1 = crypto.randomUUID()
      const a2 = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id: a1,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Work #1",
        identityHash: "hash-1",
        active: true,
        revision: "rev-1",
        status: "ok",
        createdAt: 1000,
        updatedAt: 1000,
      })
      db.upsertProviderOauthAccount({
        id: a2,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Work #2",
        identityHash: "hash-2",
        active: false,
        revision: "rev-2",
        status: "ok",
        createdAt: 2000,
        updatedAt: 2000,
      })

      expect(
        db.getActiveProviderOauthAccount("u1", "personal", "codex")?.id,
      ).toBe(a1)

      const switched = db.setActiveProviderOauthAccount(
        "u1",
        "personal",
        "codex",
        a2,
        3000,
      )
      expect(switched?.id).toBe(a2)
      expect(switched?.active).toBe(true)
      expect(switched?.lastUsedAt).toBe(3000)
      expect(db.getProviderOauthAccount(a1)?.active).toBe(false)
      expect(
        db.getActiveProviderOauthAccount("u1", "personal", "codex")?.id,
      ).toBe(a2)
    } finally {
      db.close()
    }
  })

  test("enforces unique identityHash per (user, scope, provider)", () => {
    const db = makeDb()
    try {
      db.upsertProviderOauthAccount({
        id: crypto.randomUUID(),
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "One",
        identityHash: "same-hash",
        active: true,
        revision: "r1",
        status: "ok",
        createdAt: 1,
        updatedAt: 1,
      })
      expect(() =>
        db.upsertProviderOauthAccount({
          id: crypto.randomUUID(),
          userId: "u1",
          scope: "personal",
          provider: "codex",
          label: "Dup",
          identityHash: "same-hash",
          active: false,
          revision: "r2",
          status: "ok",
          createdAt: 2,
          updatedAt: 2,
        }),
      ).toThrow()
    } finally {
      db.close()
    }
  })

  test("deleteUser removes personal accounts and settings without touching team accounts", () => {
    const db = makeDb()
    try {
      db.createUser({
        id: "u1",
        email: "u1@example.com",
        passwordHash: "hash",
        role: "user",
        createdAt: 1000,
        mustChangePassword: false,
        disabled: false,
      })
      const personalId = crypto.randomUUID()
      const teamId = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id: personalId,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Personal",
        identityHash: "h-p",
        active: true,
        revision: "r1",
        status: "ok",
        createdAt: 1,
        updatedAt: 1,
      })
      db.upsertProviderOauthAccount({
        id: teamId,
        userId: "__team__",
        scope: "team",
        provider: "openai",
        label: "Team Main",
        identityHash: "h-t",
        active: true,
        revision: "r2",
        status: "ok",
        createdAt: 2,
        updatedAt: 2,
      })
      db.setSetting("provider_accounts_managed:u1:codex", "1")
      db.setSetting("provider_pending_wipe:u1:codex", "1")
      db.setSetting("sub_usage_state:u1", "{}")
      db.setSetting("sub_usage_latches:u1", "{}")

      db.deleteUser("u1")

      expect(db.getProviderOauthAccount(personalId)).toBeNull()
      expect(db.getProviderOauthAccount(teamId)?.id).toBe(teamId)
      expect(db.getSetting("provider_accounts_managed:u1:codex")).toBeNull()
      expect(db.getSetting("provider_pending_wipe:u1:codex")).toBeNull()
      expect(db.getSetting("sub_usage_state:u1")).toBeNull()
      expect(db.getSetting("sub_usage_latches:u1")).toBeNull()
    } finally {
      db.close()
    }
  })

  test("resetDesktopState preserves provider_oauth_accounts and managed/wipe flags; rename/clear/cross-user delete isolate owners", () => {
    const db = makeDb()
    try {
      db.createUser({
        id: "u1",
        email: "u1@example.com",
        passwordHash: "h",
        role: "user",
        createdAt: 1,
        mustChangePassword: false,
        disabled: false,
      })
      db.createUser({
        id: "u2",
        email: "u2@example.com",
        passwordHash: "h",
        role: "user",
        createdAt: 1,
        mustChangePassword: false,
        disabled: false,
      })
      const id1 = crypto.randomUUID()
      const id2 = crypto.randomUUID()
      db.upsertProviderOauthAccount({
        id: id1,
        userId: "u1",
        scope: "personal",
        provider: "codex",
        label: "Work",
        identityHash: "h1",
        active: true,
        revision: "r1",
        status: "ok",
        createdAt: 10,
        updatedAt: 10,
      })
      db.upsertProviderOauthAccount({
        id: id2,
        userId: "u2",
        scope: "personal",
        provider: "codex",
        label: "Other",
        identityHash: "h2",
        active: true,
        revision: "r2",
        status: "ok",
        createdAt: 10,
        updatedAt: 10,
      })
      db.setSetting("provider_accounts_managed:u1:codex", "1")
      db.setSetting("provider_pending_wipe:u1:claude-code", "1")

      // resetDesktopState MUST preserve saved accounts + flags so boot re-materializes them
      db.resetDesktopState("u1")
      expect(db.getProviderOauthAccount(id1)?.id).toBe(id1)
      expect(db.getSetting("provider_accounts_managed:u1:codex")).toBe("1")
      expect(db.getSetting("provider_pending_wipe:u1:claude-code")).toBe("1")

      // Rename updates only matching owner
      expect(
        db.renameProviderOauthAccount("u2", "personal", id1, "Hijack", 20),
      ).toBeNull()
      expect(
        db.renameProviderOauthAccount("u1", "personal", id1, "Work #1", 20)
          ?.label,
      ).toBe("Work #1")

      // Cross-user delete fails safely
      expect(db.deleteProviderOauthAccount("u2", "personal", id1)).toBe(false)
      expect(db.getProviderOauthAccount(id1)?.id).toBe(id1)

      // clearActiveProviderOauthAccount clears only u1
      db.clearActiveProviderOauthAccount("u1", "personal", "codex", 30)
      expect(db.getActiveProviderOauthAccount("u1", "personal", "codex")).toBeNull()
      expect(db.getActiveProviderOauthAccount("u2", "personal", "codex")?.id).toBe(id2)
    } finally {
      db.close()
    }
  })
})
