import { describe, expect, test } from "bun:test"
import type { Db } from "@open-bot/db"
import { parseCouncilReceipt } from "../../web/src/council-receipt"
import {
  formatHolderWake,
  formatNeverStartedWake,
  formatWaitingWake,
  wakeText,
} from "./delegations"
import {
  deferredPostLine,
  formatTeammateUpdate,
  isInternalPrompt,
  lateWakeBanner,
  staleSnapshotBanner,
} from "./internal-prompt"

const EMITTED = Date.parse("2026-12-18T05:59:20.203Z")

function stubDb(
  councils: Record<string, { id: string; name: string }>,
  watchCounts: Record<string, number>,
): Db {
  return {
    getSetting: () => null,
    councilById: (id: string) => councils[id] ?? null,
    delegationWatchesByCouncil: (_userId: string, councilId: string) =>
      Array.from({ length: watchCounts[councilId] ?? 0 }, (_, index) => ({
        id: `w${index}`,
        userId: "u1",
        creatorSessionId: "ses_parent",
        subjectSessionId: `ses_${index + 1}`,
        kind: "council",
        councilId,
        pending: 0,
        createdAt: EMITTED,
        wokenAt: null,
      })),
    councilMembers: (_userId: string, councilId: string) =>
      Array.from({ length: watchCounts[councilId] ?? 0 }, (_, index) => ({
        sessionId: `ses_${index + 1}`,
        councilId,
        userId: "u1",
        role: "Reviewer",
        createdAt: EMITTED,
      })),
  } as unknown as Db
}

describe("control-plane ↔ web receipt contract", () => {
  test("council completion wakes (standard, plugin review, stalled, fallback id, late/stale banners)", () => {
    const db = stubDb(
      {
        c1: { id: "c1", name: "auth-review" },
        "plugin-review:abc-123": {
          id: "plugin-review:abc-123",
          name: "review-egm-1df6fd7d",
        },
      },
      { c1: 2, "plugin-review:abc-123": 3, "plugin-review:gone-9": 1 },
    )

    const clean = wakeText(
      db,
      "u1",
      { kind: "council", councilId: "c1", rows: [], creator: "ses_parent" },
      ["ses_1", "ses_2"],
      new Map([
        [
          "ses_1",
          {
            title: "Fix Possibly stopped mid-work bug",
            reply: "ok",
            end: { state: "done", detail: "" },
            completedAt: EMITTED,
          },
        ],
        [
          "ses_2",
          {
            title: "Audit",
            reply: "ok",
            end: { state: "done", detail: "" },
            completedAt: EMITTED,
          },
        ],
      ]),
      EMITTED,
    )
    expect(isInternalPrompt(clean)).toBe(true)
    expect(parseCouncilReceipt(clean, "fr")).toEqual({
      title: "auth-review",
      label: "2 membres ont terminé",
      tone: "success",
    })

    const stalled = wakeText(
      db,
      "u1",
      { kind: "council", councilId: "c1", rows: [], creator: "ses_parent" },
      ["ses_1", "ses_2"],
      new Map([
        [
          "ses_1",
          {
            title: "Reviewer",
            reply: "",
            end: {
              state: "error",
              detail: "Rate limit reached for requests\n\nTry again later.",
            },
            completedAt: null,
          },
        ],
        [
          "ses_2",
          {
            title: "Audit",
            reply: "ok",
            end: { state: "done", detail: "" },
            completedAt: EMITTED,
          },
        ],
      ]),
      EMITTED,
    )
    expect(isInternalPrompt(stalled)).toBe(true)
    expect(parseCouncilReceipt(stalled, "fr")).toEqual({
      title: "auth-review",
      label: "2 terminés · à vérifier",
      tone: "warning",
    })

    const completed = {
      title: "Reviewer",
      reply: "",
      end: { state: "done" as const, detail: "" },
      completedAt: EMITTED,
    }
    const pluginReview = wakeText(
      db,
      "u1",
      {
        kind: "council",
        councilId: "plugin-review:abc-123",
        rows: [],
        creator: "ses_parent",
      },
      ["ses_1", "ses_2", "ses_3"],
      new Map(["ses_1", "ses_2", "ses_3"].map((id) => [id, completed])),
      EMITTED,
    )
    expect(isInternalPrompt(pluginReview)).toBe(true)
    expect(parseCouncilReceipt(pluginReview, "fr")).toEqual({
      title: "review-egm-1df6fd7d",
      label: "3 membres ont terminé",
      tone: "success",
    })

    for (const partial of [
      { ...completed, completedAt: null },
      { ...completed, end: { state: "unknown" as const, detail: "" } },
    ]) {
      const text = wakeText(
        db,
        "u1",
        {
          kind: "council",
          councilId: "plugin-review:abc-123",
          rows: [],
          creator: "ses_parent",
        },
        ["ses_1", "ses_2"],
        new Map<string, typeof completed | typeof partial>([
          ["ses_1", completed],
          ["ses_2", partial],
        ]),
        EMITTED,
      )
      expect(isInternalPrompt(text)).toBe(true)
      expect(text).toContain("Review completion unverified for ses_2.")
      expect(parseCouncilReceipt(text, "en")?.label).toBe(
        "Review completion unverified",
      )
      expect(parseCouncilReceipt(text, "fr")?.tone).toBe("warning")
      expect(parseCouncilReceipt(`${text} User text`, "en")).toBeNull()
    }

    const stopped = wakeText(
      Object.assign({}, db, {
        latestStoppedWatchdogFinding: () => ({
          id: "finding",
          title: "Stopped",
          lastSeenAt: EMITTED,
        }),
      }),
      "u1",
      {
        kind: "council",
        councilId: "plugin-review:abc-123",
        rows: [],
        creator: "ses_parent",
      },
      ["ses_1", "ses_2", "ses_3"],
      new Map([
        [
          "ses_1",
          {
            title: "Security",
            reply: "",
            end: { state: "cut", detail: "aborted" },
            completedAt: EMITTED,
          },
        ],
      ]),
      EMITTED,
    )
    expect(isInternalPrompt(stopped)).toBe(true)
    expect(parseCouncilReceipt(stopped, "en")?.tone).toBe("warning")
    expect(stopped).not.toContain("council resume")

    // Council row deleted before wakeText runs: falls back to councilId `plugin-review:gone-9`.
    const fallbackId = wakeText(
      db,
      "u1",
      {
        kind: "council",
        councilId: "plugin-review:gone-9",
        rows: [],
        creator: "ses_parent",
      },
      ["ses_1"],
      new Map([["ses_1", completed]]),
      EMITTED,
    )
    expect(isInternalPrompt(fallbackId)).toBe(true)
    expect(parseCouncilReceipt(fallbackId, "en")).toEqual({
      title: "plugin-review:gone-9",
      label: "1 member finished",
      tone: "success",
    })

    // Real queue banners stacking [late wake] + [stale snapshot].
    const stale = staleSnapshotBanner(EMITTED, "auth-review", 2)
    const bannered = `${lateWakeBanner(EMITTED, "15 minutes")}${stale}${clean}`
    expect(parseCouncilReceipt(stale, "en")).toEqual({
      title: "auth-review",
      label: "Membership changed",
      tone: "warning",
    })
    expect(isInternalPrompt(bannered)).toBe(true)
    expect(parseCouncilReceipt(bannered, "fr")).toEqual({
      title: "auth-review",
      label: "Composition modifiée",
      tone: "warning",
    })
  })

  test("holderWake, never-started, waitingWake, deferredPostLine, and notifyParent all match", () => {
    const holderRateLimit = formatHolderWake(
      "review-egm-e2564feb",
      "ses_d78462004ffeZytCG7S0DkZHBz",
      { state: "error", detail: "Rate limit reached for requests" },
      EMITTED,
      "",
    )
    expect(isInternalPrompt(holderRateLimit)).toBe(true)
    expect(parseCouncilReceipt(holderRateLimit, "fr")).toEqual({
      title: "review-egm-e2564feb",
      label: "Membre interrompu · limite atteinte",
      tone: "warning",
    })

    const stopped = formatHolderWake(
      "review-egm-e2564feb",
      "ses_1",
      { state: "cut", detail: "aborted" },
      EMITTED,
      "",
      "ob-plugin council resume DIR",
      { source: "watchdog", detail: "Stopped" },
    )
    expect(isInternalPrompt(stopped)).toBe(true)
    expect(parseCouncilReceipt(stopped, "en")?.tone).toBe("warning")

    const holderWithResetAndReply = formatHolderWake(
      "review-egm-e2564feb",
      "ses_1",
      {
        state: "error",
        detail: "You have reached your usage limit. Resets 11pm UTC.",
      },
      EMITTED,
      "Partial findings\n\nStill checking auth.",
    )
    expect(isInternalPrompt(holderWithResetAndReply)).toBe(true)
    expect(parseCouncilReceipt(holderWithResetAndReply, "en")).toEqual({
      title: "review-egm-e2564feb",
      label: "Member interrupted · rate limit",
      tone: "warning",
    })

    const neverStarted = formatNeverStartedWake(
      "auth-review",
      "ses_1",
      EMITTED,
      "ob-thread council status auth-review",
    )
    expect(isInternalPrompt(neverStarted)).toBe(true)
    expect(parseCouncilReceipt(neverStarted, "fr")).toEqual({
      title: "auth-review",
      label: "Membre jamais démarré",
      tone: "warning",
    })

    const councilWaiting = formatWaitingWake(
      "auth-review",
      "ses_1",
      'Approve "prod" deploy?',
      EMITTED,
    )
    expect(isInternalPrompt(councilWaiting)).toBe(true)
    expect(parseCouncilReceipt(councilWaiting, "en")).toEqual({
      title: "auth-review",
      label: 'Waiting: Approve "prod" deploy?',
      tone: "warning",
    })

    const teammateWaiting = formatWaitingWake(
      null,
      "ses_9",
      "Confirm rollout",
      EMITTED,
    )
    expect(isInternalPrompt(teammateWaiting)).toBe(true)
    expect(parseCouncilReceipt(teammateWaiting, "fr")).toEqual({
      title: "Équipier",
      label: "En attente : Confirm rollout",
      tone: "warning",
    })

    for (const [prefix, isCouncil] of [
      ["[council: auth-review]", true],
      ["[teammate]", false],
    ] as const) {
      const delivered = deferredPostLine(
        prefix,
        { kind: "delivered" },
        "ses_1",
        "continue:\n\nstep 2",
        EMITTED,
      )
      expect(isInternalPrompt(delivered)).toBe(true)
      expect(parseCouncilReceipt(delivered, "fr")).toEqual({
        title: isCouncil ? "auth-review" : "Équipier",
        label: isCouncil ? "Membre relancé" : "Relancé",
        tone: "success",
      })

      const failed = deferredPostLine(
        prefix,
        { kind: "failed", error: "desktop unreachable" },
        "ses_1",
        "continue",
        EMITTED,
      )
      expect(isInternalPrompt(failed)).toBe(true)
      expect(parseCouncilReceipt(failed, "fr")).toEqual({
        title: isCouncil ? "auth-review" : "Équipier",
        label: "Échec de la relance",
        tone: "danger",
      })

      for (const reason of [
        "no_target",
        "session_gone",
        "council_closed",
        "busy",
        "newer_turn",
        "waiting_for_user",
      ] as const) {
        const skipped = deferredPostLine(
          prefix,
          { kind: "skipped", reason },
          "ses_1",
          "continue",
          EMITTED,
        )
        expect(isInternalPrompt(skipped)).toBe(true)
        expect(parseCouncilReceipt(skipped, "en")).toEqual({
          title: isCouncil ? "auth-review" : "Teammate",
          label: "Relaunch skipped",
          tone: "warning",
        })
      }
    }

    const interim = formatTeammateUpdate(
      "ses_9",
      EMITTED,
      "Halfway through the audit.",
    )
    expect(isInternalPrompt(interim)).toBe(true)
    expect(parseCouncilReceipt(interim, "fr")).toEqual({
      title: "Équipier",
      label: "Point d’étape",
      tone: "success",
    })
  })

  test("standalone persona wakes (quoted title, multi-subject with 2nd stalled)", () => {
    const db = stubDb({}, {})
    const quotedTitle = wakeText(
      db,
      "u1",
      { kind: "persona", councilId: null, rows: [], creator: "ses_parent" },
      ["ses_9"],
      new Map([
        [
          "ses_9",
          {
            title: 'Fix "login" (oauth) bug',
            reply: "Patched.",
            end: { state: "done", detail: "" },
            completedAt: EMITTED,
          },
        ],
      ]),
      EMITTED,
    )
    expect(isInternalPrompt(quotedTitle)).toBe(true)
    expect(parseCouncilReceipt(quotedTitle, "en")).toEqual({
      title: 'Fix "login" (oauth) bug',
      label: "Finished",
      tone: "success",
    })

    const multiWithSecondStalled = wakeText(
      db,
      "u1",
      { kind: "persona", councilId: null, rows: [], creator: "ses_parent" },
      ["ses_1", "ses_2"],
      new Map([
        [
          "ses_1",
          {
            title: "Docs",
            reply: "Updated README.",
            end: { state: "done", detail: "" },
            completedAt: EMITTED,
          },
        ],
        [
          "ses_2",
          {
            title: "Tests",
            reply: "",
            end: { state: "error", detail: "Rate limit" },
            completedAt: null,
          },
        ],
      ]),
      EMITTED,
    )
    expect(isInternalPrompt(multiWithSecondStalled)).toBe(true)
    expect(parseCouncilReceipt(multiWithSecondStalled, "en")).toEqual({
      title: "Teammates",
      label: "2 finished · review",
      tone: "warning",
    })
  })
})
