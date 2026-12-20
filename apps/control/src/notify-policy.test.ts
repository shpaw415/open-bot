import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDatabase } from "@open-bot/db"
import {
  clearThreadNotifyRule,
  nativeNotificationAllowed,
  notifyPolicySettingKey,
  patchNotifyPolicy,
  readNotifyPolicy,
} from "./notify-policy"
import { hashPassword } from "./passwords"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "ob-notify-policy-"))
  dirs.push(dir)
  return openDatabase(join(dir, "test.sqlite"))
}

describe("native-notification policy (control plane)", () => {
  test("no policy means every native notification is allowed and no row is written", () => {
    const db = tempDb()
    expect(readNotifyPolicy(db, "u1")).toEqual({ types: {}, threads: {} })
    expect(db.getSetting(notifyPolicySettingKey("u1"))).toBeNull()
    expect(nativeNotificationAllowed(db, "u1", "reply", "ses_1")).toBe(true)
    expect(nativeNotificationAllowed(db, "u1", "security")).toBe(true)
  })

  test("each edit merges per key, a null clears its key, and the row goes when nothing is left", () => {
    const db = tempDb()
    const denied = patchNotifyPolicy(db, "u1", { types: { reply: false } })
    expect(denied.ok).toBe(true)
    expect(readNotifyPolicy(db, "u1")).toEqual({
      types: { reply: false },
      threads: {},
    })
    expect(nativeNotificationAllowed(db, "u1", "reply", "ses_1")).toBe(false)
    expect(nativeNotificationAllowed(db, "u1", "question", "ses_1")).toBe(true)

    // A conversation rule added later keeps the type rule it was read beside.
    const watch = patchNotifyPolicy(db, "u1", {
      threads: { ses_watch: "allow" },
    })
    expect(watch).toEqual({
      ok: true,
      policy: { types: { reply: false }, threads: { ses_watch: "allow" } },
    })
    expect(nativeNotificationAllowed(db, "u1", "reply", "ses_watch")).toBe(true)
    expect(nativeNotificationAllowed(db, "u1", "reply", "ses_other")).toBe(
      false,
    )

    // Two keys in one edit: one cleared, one set.
    const both = patchNotifyPolicy(db, "u1", {
      types: { reply: null, cron: false },
      threads: { ses_quiet: "mute" },
    })
    expect(both).toEqual({
      ok: true,
      policy: {
        types: { cron: false },
        threads: { ses_watch: "allow", ses_quiet: "mute" },
      },
    })

    const reset = patchNotifyPolicy(db, "u1", { reset: true })
    expect(reset).toEqual({ ok: true, policy: { types: {}, threads: {} } })
    expect(db.getSetting(notifyPolicySettingKey("u1"))).toBe("")
  })

  test("what is refused writes nothing", () => {
    const db = tempDb()
    patchNotifyPolicy(db, "u1", { types: { reply: false } })
    const before = db.getSetting(notifyPolicySettingKey("u1"))
    const refused = (patch: unknown, error: string) => {
      const result = patchNotifyPolicy(db, "u1", patch)
      expect(result).toEqual({ ok: false, status: 400, error })
      expect(db.getSetting(notifyPolicySettingKey("u1"))).toBe(before)
    }
    refused(undefined, "body must be an object")
    refused([], "body must be an object")
    refused(
      { types: { reply: false }, extra: 1 },
      'unknown field "extra" — send types, threads or reset',
    )
    refused({ types: "no" }, "types must be an object")
    refused({ types: { pushes: false } }, 'unknown notification type "pushes"')
    refused(
      { types: { reply: "no" } },
      "types.reply must be true, false or null",
    )
    refused({ threads: [] }, "threads must be an object")
    refused(
      { threads: { "bad id": "mute" } },
      "a conversation rule must be keyed by a conversation id",
    )
    refused(
      { threads: { ses_1: "sometimes" } },
      'a conversation rule must be "allow", "mute" or null',
    )
    refused(
      { reset: false },
      "reset must be true and cannot be combined with types or threads",
    )
    refused(
      { reset: true, types: {} },
      "reset must be true and cannot be combined with types or threads",
    )
    // An unknown key is echoed bounded and quoted — JSON-escaped, so a
    // control character in it cannot forge a line of the error.
    refused(
      { [`${"x".repeat(10)}\n`]: 1 },
      `unknown field "${"x".repeat(10)}\\n" — send types, threads or reset`,
    )
    refused(
      { ["y".repeat(300)]: 1 },
      `unknown field "${"y".repeat(64)}" — send types, threads or reset`,
    )
    // The refused edits above included a valid key alongside an invalid one:
    // a refused edit is whole, never half-applied.
    refused(
      { types: { security: false, pushes: true } },
      'unknown notification type "pushes"',
    )
    expect(readNotifyPolicy(db, "u1")).toEqual({
      types: { reply: false },
      threads: {},
    })
  })

  test("conversation rules are capped, and the cap is a refusal, never a silent drop", () => {
    const db = tempDb()
    const first: Record<string, "mute"> = {}
    for (let index = 0; index < 200; index += 1) first[`ses_${index}`] = "mute"
    expect(patchNotifyPolicy(db, "u1", { threads: first }).ok).toBe(true)
    const over = patchNotifyPolicy(db, "u1", { threads: { ses_over: "mute" } })
    expect(over).toEqual({
      ok: false,
      status: 400,
      error: "too many conversation rules (200 max) — remove some first",
    })
    expect(Object.keys(readNotifyPolicy(db, "u1").threads)).toHaveLength(200)
    expect(patchNotifyPolicy(db, "u1", { threads: { ses_0: null } }).ok).toBe(
      true,
    )
    expect(
      patchNotifyPolicy(db, "u1", { threads: { ses_over: "mute" } }).ok,
    ).toBe(true)
  })

  test("a deleted conversation takes its rule and nothing else", () => {
    const db = tempDb()
    patchNotifyPolicy(db, "u1", {
      types: { reply: false },
      threads: { ses_gone: "mute", ses_kept: "allow" },
    })
    clearThreadNotifyRule(db, "u1", "ses_gone")
    expect(readNotifyPolicy(db, "u1")).toEqual({
      types: { reply: false },
      threads: { ses_kept: "allow" },
    })
    // Absent (or already cleared, or another account's): no row appears.
    clearThreadNotifyRule(db, "u1", "ses_never")
    clearThreadNotifyRule(db, "u2", "ses_kept")
    expect(db.getSetting(notifyPolicySettingKey("u2"))).toBeNull()
    // The last rule leaving with its type clears the row.
    clearThreadNotifyRule(db, "u1", "ses_kept")
    patchNotifyPolicy(db, "u1", { types: { reply: null } })
    expect(db.getSetting(notifyPolicySettingKey("u1"))).toBe("")
  })

  test("a damaged row reads as the valid rules it still holds", () => {
    const db = tempDb()
    db.setSetting(notifyPolicySettingKey("u1"), "{not json")
    expect(readNotifyPolicy(db, "u1")).toEqual({ types: {}, threads: {} })
    expect(nativeNotificationAllowed(db, "u1", "reply")).toBe(true)
    db.setSetting(
      notifyPolicySettingKey("u1"),
      JSON.stringify({
        types: { reply: false, bogus: false },
        threads: { "": "mute", ses_1: 3 },
      }),
    )
    expect(readNotifyPolicy(db, "u1")).toEqual({
      types: { reply: false },
      threads: {},
    })
  })

  test("the policy is the account's: another account never reads it, and deleting or resetting the account wipes it", () => {
    const db = tempDb()
    const userId = crypto.randomUUID()
    db.createUser({
      id: userId,
      email: "policy@example.com",
      passwordHash: hashPassword("correct horse battery"),
      role: "user",
      createdAt: Date.now(),
      mustChangePassword: false,
      disabled: false,
      marketplaceApiKey: null,
    })
    patchNotifyPolicy(db, userId, { types: { reply: false } })
    expect(nativeNotificationAllowed(db, "someone-else", "reply")).toBe(true)

    db.resetDesktopState(userId)
    expect(db.getSetting(notifyPolicySettingKey(userId))).toBeNull()
    expect(readNotifyPolicy(db, userId)).toEqual({ types: {}, threads: {} })

    patchNotifyPolicy(db, userId, { threads: { ses_1: "mute" } })
    db.deleteUser(userId)
    expect(db.getSetting(notifyPolicySettingKey(userId))).toBeNull()
  })
})
