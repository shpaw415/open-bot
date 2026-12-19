import { describe, expect, test } from "bun:test"
import {
  chatActivityLabel,
  composerPrimaryActions,
  composerSlim,
  effortForModel,
  effortLabel,
  effortOptions,
  estimateReadingChromeShrinkPx,
  MODEL_DEFAULT_EFFORT,
  nextReadingMode,
  orbSizePx,
  orbState,
  READING_ENTER_PX,
  READING_EXIT_PX,
  READING_HYSTERESIS_MARGIN_PX,
  readingEnterThresholdPx,
  reconcileScrollAfterResize,
  shouldStopRecordingOnKeyDown,
  showWelcomeScreen,
  STOP_GUARD_MS,
  voiceMicLabel,
} from "./chat-controls"

describe("effortLabel", () => {
  test("maps known variants to fr-CA labels", () => {
    expect(effortLabel("none")).toBe("Désactivée")
    expect(effortLabel("low")).toBe("Faible")
    expect(effortLabel("medium")).toBe("Moyenne")
    expect(effortLabel("high")).toBe("Haute")
    expect(effortLabel("xhigh")).toBe("Très haute")
    expect(effortLabel("max")).toBe("Maximale")
    expect(effortLabel("thinking")).toBe("Réflexion activée")
  })

  test("falls back to a capitalized passthrough for unknown variants", () => {
    expect(effortLabel("deep")).toBe("Deep")
    expect(effortLabel("")).toBe("")
  })
})

describe("effortForModel", () => {
  test("keeps a level the new model supports", () => {
    expect(effortForModel(["low", "medium", "high"], "high")).toBe("high")
  })

  test("drops a level the new model does not support — never kept silently", () => {
    expect(effortForModel(["low", "high"], "medium")).toBe(MODEL_DEFAULT_EFFORT)
  })

  test("an empty effort stays the model default", () => {
    expect(effortForModel([], "")).toBe(MODEL_DEFAULT_EFFORT)
  })

  test("a model with no variants always resets to the model default", () => {
    expect(effortForModel([], "high")).toBe(MODEL_DEFAULT_EFFORT)
  })
})

describe("effortOptions", () => {
  test("lists the model default first, then the variants", () => {
    expect(effortOptions(["low", "high"], "low")).toEqual(["", "low", "high"])
  })

  test("keeps an unknown saved effort visible so the display stays honest", () => {
    expect(effortOptions(["low"], "mystery")).toEqual(["", "low", "mystery"])
  })

  test("no duplicated current value", () => {
    expect(effortOptions([], "low")).toEqual(["", "low"])
    expect(effortOptions(["low"], "")).toEqual(["", "low"])
  })
})

describe("orbState — visual activity phases", () => {
  test("no activity means no orb", () => {
    expect(orbState(null, false)).toBeNull()
    expect(orbState(null, true)).toBeNull()
  })

  test("initialize reads as thinking, sending or not", () => {
    expect(orbState("initialize", false)).toBe("thinking")
    expect(orbState("initialize", true)).toBe("thinking")
  })

  test("an accepted send waiting for events reads as thinking", () => {
    expect(orbState("working", true)).toBe("thinking")
  })

  test("live turn activity reads as working", () => {
    expect(orbState("working", false)).toBe("working")
  })
})

describe("nextReadingMode — scroll-up reading hysteresis", () => {
  test("enters only well above the bottom, exits back at the bottom", () => {
    expect(nextReadingMode(400, false)).toBe(true)
    expect(nextReadingMode(0, true)).toBe(false)
    expect(nextReadingMode(47, true)).toBe(false)
  })

  test("the band between thresholds keeps the current mode (no flicker)", () => {
    // The shrink itself frees viewport height, which cuts the measured
    // gap by the same amount — inside the band the mode must not flip.
    expect(nextReadingMode(120, false)).toBe(false)
    expect(nextReadingMode(120, true)).toBe(true)
    expect(nextReadingMode(240, false)).toBe(false)
  })

  test("working orb + composer shrink raises entry threshold so collapse never bounces back to bottom", () => {
    const scenarios = [
      {
        name: "wide desktop working",
        input: { hasOrbRow: true, mobile: false, compact: false },
        actualShrink: 212,
      },
      {
        name: "docked desktop working (2-row toolbar)",
        input: { hasOrbRow: true, mobile: false, compact: true },
        actualShrink: 256,
      },
      {
        name: "narrow wrapped toolbar working",
        input: {
          hasOrbRow: true,
          mobile: false,
          compact: true,
          actionsHeightPx: 140,
        },
        actualShrink: 304,
      },
      {
        name: "mobile working",
        input: { hasOrbRow: true, mobile: true, compact: true },
        actualShrink: 200,
      },
    ]

    for (const scenario of scenarios) {
      const shrink = estimateReadingChromeShrinkPx(scenario.input)
      const threshold = readingEnterThresholdPx(shrink)
      // Scrolling up just past the old 240px threshold must NOT collapse the
      // orb row only to land back at the bottom.
      expect(nextReadingMode(250, false, shrink)).toBe(false)
      expect(nextReadingMode(threshold, false, shrink)).toBe(false)

      // Entering just above the threshold and then growing clientHeight by
      // the full chrome shrink must stay well above READING_EXIT_PX.
      const enterGap = threshold + 1
      expect(nextReadingMode(enterGap, false, shrink)).toBe(true)
      const scrollHeight = 2000
      const expandedClientHeight = 500
      const scrollTop = scrollHeight - expandedClientHeight - enterGap
      const slimClientHeight = expandedClientHeight + scenario.actualShrink
      const remainingGap = scrollHeight - scrollTop - slimClientHeight
      expect(remainingGap).toBeGreaterThanOrEqual(
        READING_EXIT_PX + READING_HYSTERESIS_MARGIN_PX - 16,
      )
      expect(nextReadingMode(remainingGap, true, shrink)).toBe(true)
      expect(
        reconcileScrollAfterResize({
          scrollHeight,
          scrollTop,
          clientHeight: slimClientHeight,
          stick: false,
          reading: true,
        }),
      ).toEqual({ stick: false, reading: true, scrollToBottom: false })
    }
  })

  test("idle wide desktop keeps the 240px threshold and ignores NaN measurements", () => {
    const idleShrink = estimateReadingChromeShrinkPx({
      hasOrbRow: false,
      mobile: false,
      compact: false,
      orbRowHeightPx: Number.NaN,
      actionsHeightPx: Number.NaN,
      fieldRowHeightPx: Number.NaN,
    })
    expect(readingEnterThresholdPx(idleShrink)).toBe(READING_ENTER_PX)
    expect(nextReadingMode(241, false, idleShrink)).toBe(true)
  })

  test("mid-animation orb height never underestimates the full orb row shrink", () => {
    const midAnim = estimateReadingChromeShrinkPx({
      hasOrbRow: true,
      mobile: false,
      compact: false,
      orbRowHeightPx: 18,
      actionsHeightPx: 40,
    })
    const full = estimateReadingChromeShrinkPx({
      hasOrbRow: true,
      mobile: false,
      compact: false,
      orbRowHeightPx: 116,
      actionsHeightPx: 40,
    })
    expect(midAnim).toBe(full)
  })
})

describe("orbSizePx — the animation stays, smaller while reading", () => {
  test("full size at the bottom, mini while reading", () => {
    expect(orbSizePx(false, false)).toBe(112)
    expect(orbSizePx(true, false)).toBe(80)
    expect(orbSizePx(false, true)).toBe(32)
    expect(orbSizePx(true, true)).toBe(32)
  })
})

describe("composerSlim — never hides an in-progress composition", () => {
  const idle = {
    reading: true,
    focused: false,
    hasDraft: false,
    hasAttachments: false,
    voiceBusy: false,
  }

  test("slims only while reading an untouched composer", () => {
    expect(composerSlim(idle)).toBe(true)
    expect(composerSlim({ ...idle, reading: false })).toBe(false)
  })

  test("focus, draft text, attachments, or voice keep it full", () => {
    expect(composerSlim({ ...idle, focused: true })).toBe(false)
    expect(composerSlim({ ...idle, hasDraft: true })).toBe(false)
    expect(composerSlim({ ...idle, hasAttachments: true })).toBe(false)
    expect(composerSlim({ ...idle, voiceBusy: true })).toBe(false)
  })
})

describe("reconcileScrollAfterResize — collapsing tall steps re-pins at bottom", () => {
  test("re-pins to bottom and exits reading mode when content shrinks into view", () => {
    // Scrolled to top while a 46-step list was expanded (stick=false, reading=true),
    // then collapsed the list so scrollHeight now matches clientHeight with scrollTop=0.
    expect(
      reconcileScrollAfterResize({
        scrollHeight: 700,
        scrollTop: 0,
        clientHeight: 700,
        stick: false,
        reading: true,
      }),
    ).toEqual({ stick: true, reading: false, scrollToBottom: true })
  })

  test("re-pins when remaining gap falls within near-bottom threshold", () => {
    expect(
      reconcileScrollAfterResize({
        scrollHeight: 740,
        scrollTop: 0,
        clientHeight: 700,
        stick: false,
        reading: true,
      }),
    ).toEqual({ stick: true, reading: false, scrollToBottom: true })
  })

  test("preserves scrolled-up position when substantial content remains below", () => {
    expect(
      reconcileScrollAfterResize({
        scrollHeight: 2400,
        scrollTop: 100,
        clientHeight: 700,
        stick: false,
        reading: true,
      }),
    ).toEqual({ stick: false, reading: true, scrollToBottom: false })
  })

  test("keeps sticking to bottom when already pinned", () => {
    expect(
      reconcileScrollAfterResize({
        scrollHeight: 1200,
        scrollTop: 400,
        clientHeight: 700,
        stick: true,
        reading: false,
      }),
    ).toEqual({ stick: true, reading: false, scrollToBottom: true })
  })

  test("ignores hidden containers (clientHeight === 0)", () => {
    expect(
      reconcileScrollAfterResize({
        scrollHeight: 0,
        scrollTop: 0,
        clientHeight: 0,
        stick: false,
        reading: true,
      }),
    ).toEqual({ stick: false, reading: true, scrollToBottom: false })
  })
})

describe("composerPrimaryActions — Send switches to guarded Stop while busy", () => {
  const base = {
    canStop: false,
    sendDisabled: true,
    stopping: false,
    stopBusy: false,
    sending: false,
    stopGuarded: false,
  }

  test("idle shows only Send, never Stop", () => {
    expect(composerPrimaryActions(base)).toEqual({
      showSend: true,
      showStop: false,
      stopDisabled: false,
    })
    expect(composerPrimaryActions({ ...base, sendDisabled: false })).toEqual({
      showSend: true,
      showStop: false,
      stopDisabled: false,
    })
  })

  test("busy with nothing ready to send switches Send to Stop in-place", () => {
    expect(composerPrimaryActions({ ...base, canStop: true })).toEqual({
      showSend: false,
      showStop: true,
      stopDisabled: false,
    })
  })

  test("busy with a typed follow-up draft keeps Stop alongside enabled Send", () => {
    expect(
      composerPrimaryActions({
        ...base,
        canStop: true,
        sendDisabled: false,
      }),
    ).toEqual({
      showSend: true,
      showStop: true,
      stopDisabled: false,
    })
  })

  test("debounce guard and in-flight flags disable Stop to prevent double-click aborts", () => {
    expect(STOP_GUARD_MS).toBeGreaterThanOrEqual(500)
    expect(
      composerPrimaryActions({ ...base, canStop: true, stopGuarded: true })
        .stopDisabled,
    ).toBe(true)
    expect(
      composerPrimaryActions({ ...base, canStop: true, sending: true })
        .stopDisabled,
    ).toBe(true)
    expect(
      composerPrimaryActions({ ...base, canStop: true, stopBusy: true })
        .stopDisabled,
    ).toBe(true)
    expect(
      composerPrimaryActions({ ...base, canStop: true, stopping: true })
        .stopDisabled,
    ).toBe(true)
  })
})

describe("showWelcomeScreen — empty landing hides while sending or active", () => {
  const emptyIdle = {
    shownCount: 0,
    hasMore: false,
    sending: false,
    activeActivity: null as "initialize" | "working" | null,
    threadBusy: false,
  }

  test("shows on a truly empty idle thread", () => {
    expect(showWelcomeScreen(emptyIdle)).toBe(true)
  })

  test("hides immediately while waiting for the first prompt to be accepted", () => {
    expect(showWelcomeScreen({ ...emptyIdle, sending: true })).toBe(false)
    expect(
      showWelcomeScreen({ ...emptyIdle, sending: true, activeActivity: "working" }),
    ).toBe(false)
  })

  test("hides when a turn is already active or busy before messages arrive", () => {
    expect(
      showWelcomeScreen({ ...emptyIdle, activeActivity: "working" }),
    ).toBe(false)
    expect(showWelcomeScreen({ ...emptyIdle, threadBusy: true })).toBe(false)
  })

  test("hides once messages exist or older pages remain", () => {
    expect(showWelcomeScreen({ ...emptyIdle, shownCount: 1 })).toBe(false)
    expect(showWelcomeScreen({ ...emptyIdle, hasMore: true })).toBe(false)
  })
})

describe("chatActivityLabel — honest sending vs working captions", () => {
  test("returns empty string when there is no active activity", () => {
    expect(
      chatActivityLabel({
        activeActivity: null,
        sending: false,
        threadBusy: false,
        startingSandbox: false,
        fr: true,
      }),
    ).toBe("")
  })

  test("labels pre-acceptance sending separately from an active turn", () => {
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        threadBusy: false,
        startingSandbox: false,
        fr: true,
      }),
    ).toBe("Envoi en cours…")
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        threadBusy: false,
        startingSandbox: false,
        fr: false,
      }),
    ).toBe("Sending…")
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        threadBusy: false,
        startingSandbox: true,
        fr: true,
      }),
    ).toBe("Démarrage du bac à sable…")
  })

  test("labels middleware review while waiting for user approval", () => {
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        reviewing: true,
        threadBusy: false,
        startingSandbox: false,
        fr: true,
      }),
    ).toBe("Validation requise…")
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        reviewing: true,
        threadBusy: false,
        startingSandbox: false,
        fr: false,
      }),
    ).toBe("Awaiting approval…")
  })

  test("keeps the working caption when queuing on an already-busy thread or during a live turn", () => {
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: true,
        threadBusy: true,
        startingSandbox: false,
        fr: true,
      }),
    ).toBe("En cours…")
    expect(
      chatActivityLabel({
        activeActivity: "working",
        sending: false,
        threadBusy: true,
        startingSandbox: false,
        fr: false,
      }),
    ).toBe("Working…")
    expect(
      chatActivityLabel({
        activeActivity: "initialize",
        sending: false,
        threadBusy: false,
        startingSandbox: false,
        fr: false,
      }),
    ).toBe("Initializing…")
  })
})

describe("shouldStopRecordingOnKeyDown — click-to-talk Space shortcut", () => {
  const baseEvent = {
    key: " ",
    code: "Space",
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    target: null as EventTarget | null,
  }

  test("matches plain Space (by key or code)", () => {
    expect(shouldStopRecordingOnKeyDown(baseEvent)).toBe(true)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, key: "", code: "Space" })).toBe(true)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, key: " ", code: "" })).toBe(true)
  })

  test("ignores non-Space keys, key repeats, modifiers, and IME composition", () => {
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, key: "Enter", code: "Enter" })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, repeat: true })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, metaKey: true })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, ctrlKey: true })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, altKey: true })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, shiftKey: true })).toBe(false)
    expect(shouldStopRecordingOnKeyDown({ ...baseEvent, isComposing: true })).toBe(false)
  })
})

describe("voiceMicLabel — click-to-talk labels", () => {
  test("explains click-to-start and click-or-Space-to-stop on desktop", () => {
    expect(voiceMicLabel({ recording: false, mobile: false, fr: true })).toBe("Cliquer pour parler")
    expect(voiceMicLabel({ recording: true, mobile: false, fr: true })).toBe(
      "Cliquer ou appuyer sur Espace pour arrêter",
    )
    expect(voiceMicLabel({ recording: false, mobile: false, fr: false })).toBe("Click to speak")
    expect(voiceMicLabel({ recording: true, mobile: false, fr: false })).toBe(
      "Click or press Space to stop",
    )
  })

  test("uses tap wording on mobile without mentioning Space", () => {
    expect(voiceMicLabel({ recording: false, mobile: true, fr: true })).toBe("Appuyer pour parler")
    expect(voiceMicLabel({ recording: true, mobile: true, fr: true })).toBe("Appuyer pour arrêter")
    expect(voiceMicLabel({ recording: false, mobile: true, fr: false })).toBe("Tap to speak")
    expect(voiceMicLabel({ recording: true, mobile: true, fr: false })).toBe("Tap to stop")
  })
})
