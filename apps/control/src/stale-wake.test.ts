import { afterEach, describe, expect, test } from "bun:test"
import { lastAssistantCompletedAt } from "./delegations"
import { instantOf, isInternalPrompt } from "./internal-prompt"
import {
  readThreadTail,
  STALE_WAKE_MS,
  staleWakeLine,
  TAIL_MESSAGES,
} from "./stale-wake"

// The shape of #341: a thread was split at a council wake, so the branch's
// copied history ends with that wake as its last prompt. Three days later
// the person's first message in the branch sent the model reconciling a
// council the source had closed in the turn the split dropped. The wake
// was never delivered late — it was read late, with nothing saying so.

const WAKE_AT = Date.parse("2026-12-08T05:13:44Z")
// The line and the stamp print full ISO instants, milliseconds included.
const WAKE_ISO = new Date(WAKE_AT).toISOString()
const NOW = Date.parse("2026-12-11T02:21:06Z")
// A wake written before the stamp existed: only its message time tells.
const WAKE =
  "[council: linked-notes-parity-18] All 1 member finished their work. This is an automatic wake-up, not a user reply."
const stamped = (text: string, at: number) =>
  `${text} Emitted at ${new Date(at).toISOString()}.`

const asked = (text: string, created = WAKE_AT) => ({
  info: { role: "user", time: { created } },
  parts: [{ type: "text", text }],
})
// An assistant message: `finish` set once it stopped cleanly or handed
// over to tools, absent on one the desktop went down under.
const replied = (finish?: string) => ({
  info: {
    role: "assistant",
    time: { created: WAKE_AT, ...(finish ? { completed: WAKE_AT } : {}) },
    ...(finish ? { finish } : {}),
  },
  parts: [],
})

describe("staleWakeLine", () => {
  test("a finished reply, then the wake as the last message, is the fork's shape", () => {
    const line = staleWakeLine(
      [
        asked("ship the plugin", WAKE_AT - 60_000),
        replied("tool-calls"),
        replied("stop"),
        asked(WAKE),
      ],
      NOW,
    )
    expect(line).toContain("Stale wake:")
    expect(line).toContain(`emitted at ${WAKE_ISO}`)
    expect(line).toContain("never answered here")
    expect(line).toContain("history, not as pending work")
    expect(line).toContain("`ob-thread councils`")
    expect(line).toContain("`ob-thread council status <name>`")
    expect(line).toContain("a council that no longer exists owes nothing")
  })

  test("a completed turn gives no line", () => {
    expect(staleWakeLine([asked(WAKE), replied("stop")], NOW)).toBe("")
    // Nor an open-ended finish or a turn that handed over to tools: a turn
    // that progressed at all means the wake was answered.
    expect(staleWakeLine([asked(WAKE), replied("length")], NOW)).toBe("")
    expect(staleWakeLine([asked(WAKE), replied("tool-calls")], NOW)).toBe("")
    // The source thread on 12-08: the turn worked — it closed the council
    // — and the desktop went down under it. It answered the wake all the
    // same.
    expect(
      staleWakeLine([asked(WAKE), replied("tool-calls"), replied()], NOW),
    ).toBe("")
  })

  test("a cut turn whose last assistant message has no finish gives the line", () => {
    expect(staleWakeLine([asked(WAKE), replied()], NOW)).toContain(
      "Stale wake:",
    )
    expect(staleWakeLine([asked(WAKE), replied(), replied()], NOW)).toContain(
      "Stale wake:",
    )
    // The turn may never have started at all: the wake is still unanswered.
    expect(staleWakeLine([asked(WAKE)], NOW)).toContain("Stale wake:")
  })

  test("anything else after the wake means it is not the last prompt", () => {
    // The person spoke after it.
    expect(
      staleWakeLine([asked(WAKE), replied("stop"), asked("thanks")], NOW),
    ).toBe("")
    expect(staleWakeLine([asked(WAKE), replied(), asked("and?")], NOW)).toBe("")
    expect(
      staleWakeLine(
        [asked(WAKE), { info: { role: "system" }, parts: [] }],
        NOW,
      ),
    ).toBe("")
  })

  test("a tail with no user message gives none", () => {
    expect(staleWakeLine([], NOW)).toBe("")
    expect(staleWakeLine([replied("stop"), replied()], NOW)).toBe("")
  })

  test("a malformed tail gives none", () => {
    for (const tail of [
      null,
      undefined,
      {},
      "x",
      [null],
      [42],
      ["wake"],
      [null, asked(WAKE)],
    ])
      expect(staleWakeLine(tail as unknown as unknown[], NOW)).toBe("")
    expect(staleWakeLine([{ parts: [] }], NOW)).toBe("")
  })

  test("an internal prompt under ten minutes gives none", () => {
    expect(staleWakeLine([asked(WAKE, NOW - STALE_WAKE_MS + 1_000)], NOW)).toBe(
      "",
    )
    // A stamp in the future (a clock that moved) is not old either.
    expect(staleWakeLine([asked(stamped(WAKE, NOW + 60_000))], NOW)).toBe("")
    // A wake whose age cannot be read is never called stale.
    expect(
      staleWakeLine(
        [{ info: { role: "user" }, parts: [{ type: "text", text: WAKE }] }],
        NOW,
      ),
    ).toBe("")
  })

  test("ten minutes is the line", () => {
    expect(staleWakeLine([asked(WAKE, NOW - STALE_WAKE_MS)], NOW)).toContain(
      "Stale wake:",
    )
  })

  test("the stamp in the text wins over the message time", () => {
    // Copied or re-sent: the message is fresh, the wake it carries is not.
    const copied = staleWakeLine(
      [asked(stamped(WAKE, WAKE_AT), NOW - 60_000)],
      NOW,
    )
    expect(copied).toContain("Stale wake:")
    expect(copied).toContain(`emitted at ${WAKE_ISO}`)
    // And the other way round: a young wake on an old message is young.
    expect(
      staleWakeLine([asked(stamped(WAKE, NOW - 60_000), WAKE_AT)], NOW),
    ).toBe("")
  })

  test("only an internal prompt counts, by the start of its text", () => {
    // The person quoting a wake further down is still the person.
    expect(staleWakeLine([asked(`I got this:\n${WAKE}`)], NOW)).toBe("")
    expect(staleWakeLine([asked("continue with the next council")], NOW)).toBe(
      "",
    )
    // Leading whitespace is not part of the text.
    expect(staleWakeLine([asked(`  ${WAKE}\n`)], NOW)).toContain("Stale wake:")
    // Every internal prompt, not only a council wake.
    for (const text of [
      '[teammate] Teammate "Animate" (ses_1) finished its current work.',
      "[council: auth-review] Member ses_1 went idle without a completion receipt — its last turn was aborted.",
      "[council: auth-review] Deferred relaunch delivered: member ses_1 was posted and is working again.",
      "[teammate] Deferred relaunch skipped: the member's session no longer exists (member ses_1).",
      "[teammate update from ses_1] the contract is settled",
      "[screen] This thread's screen was re-provisioned: The previous screen was evicted.",
    ])
      expect(staleWakeLine([asked(text)], NOW)).toContain("Stale wake:")
  })

  test("the recalled context the memory plugin puts in front is not the prompt", () => {
    // The OpenViking plugin unshifts the recalled context onto the user
    // message as its own `synthetic` text part: on the daemon, a wake does
    // not start at index 0.
    const line = staleWakeLine(
      [
        {
          info: { role: "user", time: { created: NOW - 60_000 } },
          parts: [
            {
              type: "text",
              text: "<openviking-context>\n## Message:\nship the plugin\n…</openviking-context>",
              synthetic: true,
            },
            { type: "text", text: stamped(WAKE, WAKE_AT) },
            {
              type: "file",
              url: "data:image/png;base64,AAAA",
              mime: "image/png",
            },
          ],
        },
      ],
      NOW,
    )
    expect(line).toContain("Stale wake:")
    expect(line).toContain(`emitted at ${WAKE_ISO}`)
  })

  test("the line carries the wake's time and never its text", () => {
    // The thread's own words stay in the thread: the line adds the reading
    // and the time, nothing a later prompt would otherwise repeat.
    const line = staleWakeLine([asked(WAKE)], NOW)
    expect(line).not.toContain(WAKE)
    expect(line).toContain(`emitted at ${WAKE_ISO}`)
  })
})

describe("a wake the queue delivered behind its banners", () => {
  // The flush delivers a late wake behind `[late wake]`, and one whose
  // membership moved behind `[stale snapshot]`, stacked or alone. Both are
  // the control plane's lines and each names the emission time.
  const late = (at: string) =>
    `[late wake] This wake was emitted at ${at} and waited 45 minutes to reach you. The council or teammate it names may have changed or closed since: check what still exists before acting on it (\`ob-thread councils\`).\n\n`
  const stale = (at: string) =>
    `[stale snapshot] This wake was emitted at ${at} and the council's membership changed since (2 members now). Treat the list below as a historical snapshot, not proof that the present members finished: run \`ob-thread council status linked-notes-parity-18\` before closing the council or resuming anyone.\n\n`

  test("it is still an internal prompt, and its banner dates a wake with no stamp", () => {
    // The message itself is fresh; the wake it carries is three days old.
    const delivered = NOW - 60_000
    for (const text of [
      late(WAKE_ISO) + WAKE,
      stale(WAKE_ISO) + WAKE,
      late(WAKE_ISO) + stale(WAKE_ISO) + stamped(WAKE, WAKE_AT),
    ]) {
      expect(isInternalPrompt(text)).toBe(true)
      const line = staleWakeLine([asked(text, delivered)], NOW)
      expect(line).toContain("Stale wake:")
      expect(line).toContain(`emitted at ${WAKE_ISO}`)
    }
  })

  test("a banner dates only a wake: what follows is read for what it is", () => {
    expect(
      isInternalPrompt(`${late(WAKE_ISO)}Close that council for me.`),
    ).toBe(false)
    // A young wake behind a banner that names a young time is not stale.
    const young = new Date(NOW - 60_000).toISOString()
    expect(staleWakeLine([asked(late(young) + WAKE, NOW - 60_000)], NOW)).toBe(
      "",
    )
  })
})

describe("times the control plane did not write itself", () => {
  test("a moment outside the range Date can print reads as none", () => {
    expect(instantOf(1e18)).toBeNull()
    expect(instantOf(-1e18)).toBeNull()
    expect(instantOf(NaN)).toBeNull()
    expect(instantOf("")).toBeNull()
    expect(instantOf(null)).toBeNull()
    expect(instantOf(WAKE_AT)).toBe(WAKE_AT)
    expect(instantOf(WAKE_ISO)).toBe(WAKE_AT)
  })

  test("a corrupt message time is neither a throw nor a date", () => {
    // The stamp stands in for it; with neither there is no date, and the
    // line stays out.
    expect(
      staleWakeLine([asked(stamped(WAKE, WAKE_AT), -1e18)], NOW),
    ).toContain("Stale wake:")
    expect(staleWakeLine([asked(WAKE, -1e18)], NOW)).toBe("")
    expect(staleWakeLine([asked(WAKE, 1e18)], NOW)).toBe("")
  })

  test("a member's finish time is read only when Date can print it", () => {
    // A corrupt `time.completed` must not throw inside the wake naming it.
    const transcript = (completed: unknown) => [
      { info: { role: "assistant", time: { completed } }, parts: [] },
    ]
    expect(lastAssistantCompletedAt(transcript(1e18))).toBeNull()
    expect(lastAssistantCompletedAt(transcript(WAKE_AT))).toBe(WAKE_AT)
  })

  test("a turn that failed on its first step leaves the wake unanswered", () => {
    const failed = { info: { role: "assistant", error: {} }, parts: [] }
    expect(staleWakeLine([asked(WAKE), failed], NOW)).toContain("Stale wake:")
  })
})

describe("readThreadTail", () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test("asks opencode for the newest TAIL_MESSAGES messages, under a deadline", async () => {
    const seen: {
      url: string
      headers: HeadersInit | undefined
      signal: AbortSignal | null | undefined
    }[] = []
    globalThis.fetch = (async (input, init) => {
      seen.push({
        url: String(input),
        headers: init?.headers,
        signal: init?.signal as AbortSignal | undefined,
      })
      return Response.json([{ info: { role: "user" }, parts: [] }])
    }) as typeof fetch
    const tail = await readThreadTail(
      "http://opencode:4096",
      { authorization: "Basic x" },
      "ses_1",
    )
    expect(tail).toEqual([{ info: { role: "user" }, parts: [] }])
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url).toBe(
      `http://opencode:4096/session/ses_1/message?limit=${TAIL_MESSAGES}`,
    )
    expect(seen[0]?.headers).toEqual({ authorization: "Basic x" })
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal)
  })

  test("an unreadable answer is null, never an error", async () => {
    for (const answer of [
      () => {
        throw new Error("connection refused")
      },
      () => new Response("nope", { status: 503 }),
      () => new Response("not json", { status: 200 }),
      () => Response.json({ messages: [] }),
    ]) {
      globalThis.fetch = (async () => answer()) as unknown as typeof fetch
      expect(
        await readThreadTail("http://opencode:4096", {}, "ses_1"),
      ).toBeNull()
    }
  })
})
