import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import {
  councilReceipt,
  currentWorkStep,
  parseCouncilReceipt,
  QueueDock,
  type ThreadQueueItemView,
  WorkLine,
} from "./thread-timeline"

const noop = () => {}
const saveNoop = async () => true

const item = (id: string, text: string): ThreadQueueItemView => ({
  id,
  sessionId: "s1",
  text,
  files: [],
  createdAt: 1,
})

describe("QueueDock — rendered contract", () => {
  test("renders nothing for an empty queue", () => {
    const html = renderToStaticMarkup(
      <QueueDock
        items={[]}
        busyId=""
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(html).toBe("")
  })

  test("queued text renders dashed, in full, with send/edit/remove actions", () => {
    const html = renderToStaticMarkup(
      <QueueDock
        items={[item("q1", "relis le rapport\npuis résume")]}
        busyId=""
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(html).toContain("ob-queue-card")
    expect(html).toContain("relis le rapport")
    expect(html).toContain("Envoyer maintenant")
    expect(html).toContain("Modifier le message en attente")
    expect(html).toContain("Retirer de la file d’attente")
  })

  test("a long queue collapses behind a show-all control", () => {
    const html = renderToStaticMarkup(
      <QueueDock
        items={[
          item("q1", "un"),
          item("q2", "deux"),
          item("q3", "trois"),
          item("q4", "quatre"),
          item("q5", "cinq"),
        ]}
        busyId=""
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(html).toContain("Afficher les 5 messages en attente")
    expect(html).toContain("un")
    expect(html).not.toContain("quatre")
  })

  test("image files render as thumbnails, other files as chips", () => {
    const html = renderToStaticMarkup(
      <QueueDock
        items={[
          {
            ...item("q1", "avec pièces"),
            files: [
              {
                id: "f1",
                name: "photo.png",
                mime: "image/png",
                url: "data:image/png;base64,QQ==",
              },
              {
                id: "f2",
                name: "notes.txt",
                mime: "text/plain",
                url: "data:text/plain;base64,QQ==",
              },
            ],
          },
        ]}
        busyId=""
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(html).toContain("ob-queue-thumb")
    expect(html).toContain("notes.txt")
  })
})

describe("WorkLine — rendered contract", () => {
  test("a finished turn reads as one summary line", () => {
    const html = renderToStaticMarkup(
      <WorkLine
        work={{
          steps: [
            { tool: "read", title: "src/app.ts", status: "completed" },
            { tool: "bash", title: "bash", status: "completed" },
          ],
          durationMs: 134_000,
          running: false,
        }}
      />,
    )
    expect(html).toContain("A travaillé 2 min 14 s · 2 étapes")
    // Steps stay hidden until the row is expanded.
    expect(html).not.toContain("src/app.ts")
  })

  test("a live turn reads as in-progress and shows the current step over the collapsible list", () => {
    const html = renderToStaticMarkup(
      <WorkLine
        work={{
          steps: [
            { tool: "read", title: "src/app.ts", status: "completed" },
            { tool: "bash", title: "bun test", status: "running" },
          ],
          durationMs: null,
          running: true,
        }}
      />,
    )
    expect(html).toContain("En cours · 2 étapes")
    expect(html).toContain("ob-work-current")
    expect(html).toContain("ob-work-dot")
    expect(html).toContain("bash")
    expect(html).toContain("bun test")
    expect(html.indexOf("ob-work-current")).toBeLessThan(
      html.indexOf("ob-work-head"),
    )
    // Earlier completed steps stay hidden until expanded.
    expect(html).not.toContain("src/app.ts")
  })

  test("currentWorkStep prefers the newest active step and falls back to the latest step while running", () => {
    expect(
      currentWorkStep({
        steps: [
          { tool: "read", title: "a.ts", status: "completed" },
          { tool: "bash", title: "bun test", status: "running" },
          { tool: "grep", title: "foo", status: "completed" },
        ],
        durationMs: null,
        running: true,
      }),
    ).toEqual({ tool: "bash", title: "bun test", status: "running" })

    expect(
      currentWorkStep({
        steps: [
          { tool: "read", title: "a.ts", status: "completed" },
          { tool: "edit", title: "b.ts", status: "completed" },
        ],
        durationMs: null,
        running: true,
      }),
    ).toEqual({ tool: "edit", title: "b.ts", status: "completed" })

    expect(
      currentWorkStep({
        steps: [{ tool: "bash", title: "bun test", status: "running" }],
        durationMs: 1_000,
        running: false,
      }),
    ).toBeNull()
  })

  test("a live step whose title equals its tool name does not duplicate the tool text", () => {
    const html = renderToStaticMarkup(
      <WorkLine
        work={{
          steps: [{ tool: "bash", title: "bash", status: "running" }],
          durationMs: null,
          running: true,
        }}
      />,
    )
    expect(html).toContain("En cours · 1 étape")
    expect(html).toContain("ob-work-dot")
    expect(html).toContain('ob-work-tool">bash<')
    expect(html).not.toContain("ob-work-title")
  })
})

describe("councilReceipt — automatic council and teammate wakes", () => {
  test("renders completion wakes (standard, plugin review, stale snapshot, stalled mid-work) with distinct icons", () => {
    const cleanPrompt =
      "[council: review-egm-1df6fd7d] All 3 members finished their work. Emitted at 2026-12-18T05:59:20.203Z. Automatic plugin review wake, not a user reply or proof of approval."
    expect(parseCouncilReceipt(cleanPrompt, "fr")).toEqual({
      title: "review-egm-1df6fd7d",
      label: "3 membres ont terminé",
      tone: "success",
    })
    const cleanHtml = renderToStaticMarkup(
      <>{councilReceipt(cleanPrompt, "fr")}</>,
    )
    expect(cleanHtml).toContain('role="note"')
    expect(cleanHtml).toContain('data-tone="success"')
    expect(cleanHtml).not.toContain('data-warning="true"')
    expect(cleanHtml).toContain('ob-council-receipt-sep" aria-hidden="true">·<')
    expect(cleanHtml).toContain("M12 2C6.48 2 2 6.48")

    expect(
      parseCouncilReceipt(
        "[late wake] This wake was emitted at 2026-12-18T05:59:20.203Z and waited 12 min to reach you.\n\n[stale snapshot] This wake was emitted at 2026-12-18T05:59:20.203Z and the council's membership changed since (2 members now).\n\n[council: plugin-review:abc-123] All 1 member finished their work. Emitted at 2026-12-18T05:59:20.203Z. This is an automatic wake-up, not a user reply.",
        "en",
      ),
    ).toEqual({
      title: "plugin-review:abc-123",
      label: "Membership changed",
      tone: "warning",
    })

    expect(
      parseCouncilReceipt(
        "[council: auth-review] All 2 members finished their work. Emitted at 2026-12-18T05:59:20.203Z. This is an automatic wake-up, not a user reply. Member session ids: ses_1 (Reviewer), ses_2 (Audit). Possibly stopped mid-work (their last turn did not end cleanly): ses_1: rate limit.\n\nTry later. Close the team with `ob-thread council close auth-review` once the work is delivered, and record the completed outcome: a file scope you assigned in a brief was this council's coordination, not a lasting fact — if one was saved as memory, say now that it is released.",
        "fr",
      ),
    ).toEqual({
      title: "auth-review",
      label: "2 terminés · à vérifier",
      tone: "warning",
    })

    // A member title mentioning "Possibly stopped mid-work" must not spoof warning tone.
    expect(
      parseCouncilReceipt(
        "[council: auth-review] All 2 members finished their work. Emitted at 2026-12-18T05:59:20.203Z. This is an automatic wake-up, not a user reply. Member session ids: ses_1 (Fix Possibly stopped mid-work bug), ses_2 (Audit). Close the team with `ob-thread council close auth-review` once the work is delivered.",
        "en",
      ),
    ).toEqual({
      title: "auth-review",
      label: "2 members finished",
      tone: "success",
    })
  })

  test("renders holderWake (member went idle without a completion receipt) with safe cause and warning icon", () => {
    const prompt =
      '[council: review-egm-e2564feb] Member ses_d78462004ffeZytCG7S0DkZHBz went idle without a completion receipt — its last turn Rate limit reached for requests. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. It may hold work in progress: verify its deliverables exist (`ob-thread council status review-egm-e2564feb`, `ob-thread read ses_d78462004ffeZytCG7S0DkZHBz`) before resuming it with `ob-thread post ses_d78462004ffeZytCG7S0DkZHBz "continue: ..."`. Do not start a replacement writer.'
    expect(parseCouncilReceipt(prompt, "fr")).toEqual({
      title: "review-egm-e2564feb",
      label: "Membre interrompu · limite atteinte",
      tone: "warning",
    })
    expect(
      parseCouncilReceipt(`${prompt}\n\nLast reply:\nPartial notes`, "en"),
    ).toEqual({
      title: "review-egm-e2564feb",
      label: "Member interrupted · rate limit",
      tone: "warning",
    })
    const html = renderToStaticMarkup(<>{councilReceipt(prompt, "fr")}</>)
    expect(html).toContain("ob-council-receipt")
    expect(html).toContain('data-warning="true"')
    expect(html).toContain('data-tone="warning"')
    expect(html).toContain("M1 21h22L12 2 1 21z")
    expect(html).toContain("review-egm-e2564feb")
    expect(html).toContain("Membre interrompu · limite atteinte")

    const aborted =
      "[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn was aborted. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. Do not start a replacement writer."
    expect(parseCouncilReceipt(aborted, "fr")).toEqual({
      title: "auth-review",
      label: "Membre interrompu · arrêté",
      tone: "warning",
    })

    for (const detail of ["rate_limit_error", "You exceeded your current quota"]) {
      const providerLimit = `[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn ${detail}. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. Do not start a replacement writer.`
      expect(parseCouncilReceipt(providerLimit, "en")).toEqual({
        title: "auth-review",
        label: "Member interrupted · rate limit",
        tone: "warning",
      })
    }
  })

  test("renders member-never-started, waiting-for-user, deferred-relaunch, and interim notices", () => {
    expect(
      parseCouncilReceipt(
        "[council: auth-review] Member ses_1 never started. Emitted at 2026-12-18T05:59:20.203Z. No brief was found after restart. Check council status before relaunching: ob-thread council status auth-review",
        "fr",
      ),
    ).toEqual({
      title: "auth-review",
      label: "Membre jamais démarré",
      tone: "warning",
    })

    expect(
      parseCouncilReceipt(
        "[council: auth-review] Member ses_1 is waiting for the user's answer to \"Approve deploy?\". Emitted at 2026-12-18T05:59:20.203Z. The user was asked in the dashboard — the request sits in that member's pane. This is not the completion wake: nothing is owed by you until the user answers. If the user asks you about it, point them to the request.",
        "en",
      ),
    ).toEqual({
      title: "auth-review",
      label: "Waiting: Approve deploy?",
      tone: "warning",
    })

    // Emoji landing on the truncation boundary must not split a UTF-16 surrogate pair.
    const emojiTitle = `${"a".repeat(42)}🚀 deploy now`
    const emojiWait = parseCouncilReceipt(
      `[council: auth-review] Member ses_1 is waiting for the user's answer to "${emojiTitle}". Emitted at 2026-12-18T05:59:20.203Z. The user was asked in the dashboard. This is not the completion wake: nothing is owed by you until the user answers. If the user asks you about it, point them to the request.`,
      "en",
    )
    expect(emojiWait?.label).toBe(`Waiting: ${"a".repeat(42)}🚀…`)
    expect(emojiWait?.label.includes("\uFFFD")).toBe(false)

    expect(
      parseCouncilReceipt(
        '[council: auth-review] Deferred relaunch delivered: member ses_1 was posted "continue:\n\nstep 2" and is working again. Emitted at 2026-12-18T05:59:20.203Z. Its completion wake follows when it goes idle — nothing to do until then. This is an automatic notice, not a user reply.',
        "fr",
      ),
    ).toEqual({
      title: "auth-review",
      label: "Membre relancé",
      tone: "success",
    })

    const failedPrompt =
      "[council: auth-review] Deferred relaunch FAILED: member ses_1 could not be posted (desktop asleep). Emitted at 2026-12-18T05:59:20.203Z. Post it directly. This is an automatic notice, not a user reply."
    expect(parseCouncilReceipt(failedPrompt, "fr")).toEqual({
      title: "auth-review",
      label: "Échec de la relance",
      tone: "danger",
    })
    const failedHtml = renderToStaticMarkup(
      <>{councilReceipt(failedPrompt, "en")}</>,
    )
    expect(failedHtml).toContain('data-tone="danger"')
    expect(failedHtml).not.toContain('data-warning="true"')
    expect(failedHtml).toContain(
      "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15",
    )

    expect(
      parseCouncilReceipt(
        "[council: auth-review] Deferred relaunch skipped: the member is already running (member ses_1) — no prompt was sent. Emitted at 2026-12-18T05:59:20.203Z. This is an automatic notice, not a user reply.",
        "fr",
      ),
    ).toEqual({
      title: "auth-review",
      label: "Relance ignorée",
      tone: "warning",
    })

    expect(
      parseCouncilReceipt(
        "[teammate update from ses_9] Emitted at 2026-12-18T05:59:20.203Z. Halfway done, found 2 issues.",
        "en",
      ),
    ).toEqual({
      title: "Teammate",
      label: "Progress update",
      tone: "success",
    })
  })

  test("renders standalone teammate completion (including quotes and multi-subject), waiting, and deferred-relaunch wakes", () => {
    expect(
      parseCouncilReceipt(
        '[teammate] Teammate "Fix "auth" (v2)" (ses_9) finished its current work. Emitted at 2026-12-18T05:59:20.203Z.\nLast reply:\nAll clear.\nThis is an automatic wake-up, not a user reply. Read the full transcript with `ob-thread read <session-id>`.',
        "en",
      ),
    ).toEqual({
      title: 'Fix "auth" (v2)',
      label: "Finished",
      tone: "success",
    })

    expect(
      parseCouncilReceipt(
        '[teammate] Teammate "Docs" (ses_1) finished its current work. Emitted at 2026-12-18T05:59:20.203Z.\nLast reply:\nDone.\nTeammate "Tests" (ses_2) finished its current work.\nIt may have stopped mid-work (rate limit) — verify its deliverables exist.\n(no text reply — read the full transcript)\nThis is an automatic wake-up, not a user reply. Read the full transcript with `ob-thread read <session-id>`.',
        "fr",
      ),
    ).toEqual({
      title: "Équipiers",
      label: "2 terminés · à vérifier",
      tone: "warning",
    })

    expect(
      parseCouncilReceipt(
        '[teammate] ses_9 is waiting for the user\'s answer to "Confirm". Emitted at 2026-12-18T05:59:20.203Z. The user was asked in the dashboard. This is not the completion wake: nothing is owed by you until the user answers. If the user asks you about it, point them to the request.',
        "fr",
      ),
    ).toEqual({
      title: "Équipier",
      label: "En attente : Confirm",
      tone: "warning",
    })

    expect(
      parseCouncilReceipt(
        '[teammate] Deferred relaunch delivered: member ses_9 was posted "continue" and is working again. Emitted at 2026-12-18T05:59:20.203Z. This is an automatic notice, not a user reply.',
        "en",
      ),
    ).toEqual({
      title: "Teammate",
      label: "Resumed",
      tone: "success",
    })
  })

  test("keeps user-authored mentions, partial quotes, and pasted wakes with user commentary readable", () => {
    expect(
      parseCouncilReceipt("[council: auth-review] please close that team"),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: my note with spaces] All 2 members finished their work. This is an automatic wake-up, not a user reply.",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] Member ses_1 went idle without a completion receipt — why did it stop?",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] All 2 members finished their work. This is an automatic wake-up, not a user reply.\n\nCan you explain what happened?",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] All 2 members finished their work. This is an automatic wake-up, not a user reply.\nWhy did member 2 stop?",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] All 2 members finished their work. This is an automatic wake-up, not a user reply. Can you check?",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        '[teammate] Teammate "Docs" (ses_1) finished its current work.\nLast reply:\nDone.\nThis is an automatic wake-up, not a user reply. What should I do next?',
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn was aborted. The council is still working, so this is not the completion wake. Do not start a replacement writer.\n\nWhy did this fail?",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] Member ses_1 never started. No brief was found after restart. Check council status before relaunching: ob-thread council status auth-review\n\nPlease investigate.",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "Here is what I saw: [council: auth-review] All 2 members finished their work. This is an automatic wake-up, not a user reply.",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt(
        "[council: auth-review] Deferred relaunch delivered: let me know when ready",
      ),
    ).toBeNull()
    expect(
      parseCouncilReceipt("[teammate] Can you check on the security audit?"),
    ).toBeNull()
  })

  test("QueueDock localizes queued council receipts and all controls in EN without French bleed, and keeps edit on attached files", () => {
    const wakeText =
      "[council: review-egm-e2564feb] Member ses_1 went idle without a completion receipt — its last turn Rate limit reached for requests. Emitted at 2026-12-18T05:59:20.203Z. The council is still working, so this is not the completion wake. Do not start a replacement writer."
    const html = renderToStaticMarkup(
      <QueueDock
        items={[item("q1", wakeText)]}
        busyId=""
        lang="en"
        interrupting
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(html).toContain("ob-council-receipt")
    expect(html).toContain("review-egm-e2564feb")
    expect(html).toContain("Member interrupted · rate limit")
    expect(html).toContain("Interrupt and send")
    expect(html).toContain("Remove from queue")
    expect(html).toContain('aria-label="1 queued message"')
    expect(html).not.toContain("Interrompre et envoyer")
    expect(html).not.toContain("Retirer de la file")
    expect(html).not.toContain("Edit queued message")

    // With attached files, a queued item keeps the regular card and edit button.
    const withFileHtml = renderToStaticMarkup(
      <QueueDock
        items={[
          {
            ...item("q2", wakeText),
            files: [
              {
                id: "f1",
                name: "notes.txt",
                mime: "text/plain",
                url: "data:text/plain;base64,QQ==",
              },
            ],
          },
        ]}
        busyId=""
        lang="en"
        onSendNow={noop}
        onRemove={noop}
        onSaveEdit={saveNoop}
      />,
    )
    expect(withFileHtml).not.toContain("ob-council-receipt")
    expect(withFileHtml).toContain("Edit queued message")
  })
})
