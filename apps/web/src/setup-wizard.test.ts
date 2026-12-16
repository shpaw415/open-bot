import { describe, expect, test } from "bun:test"
import { blendLoop } from "./setup-ambient"
import {
  CORE_STAGES,
  FINALE_LINES,
  isSkipped,
  SETUP_STAGES,
  STAGE_LABELS,
  stageAt,
  WELCOME_LINES,
  welcomeAudioPath,
  welcomeCaption,
} from "./setup-wizard"

describe("setup wizard stage machine", () => {
  test("the stage order is welcome, three core steps, bonus cards, finale", () => {
    expect(SETUP_STAGES).toEqual([
      "welcome",
      "profile",
      "chat",
      "voice",
      "viking",
      "language",
      "mode",
      "media",
      "keys",
      "personalize",
      "finale",
    ])
    for (const core of CORE_STAGES) expect(SETUP_STAGES).toContain(core)
  })

  test("stageAt clamps both ends", () => {
    expect(stageAt(0)).toBe("welcome")
    expect(stageAt(4)).toBe("viking")
    expect(stageAt(-5)).toBe("welcome")
    expect(stageAt(99)).toBe("finale")
  })

  test("skipped stages are remembered without blocking the flow", () => {
    expect(isSkipped("media", [])).toBe(false)
    expect(isSkipped("media", ["media"])).toBe(true)
  })

  test("labels exist for every stage in both languages", () => {
    for (const stage of SETUP_STAGES) {
      expect(STAGE_LABELS[stage].fr).toBeTruthy()
      expect(STAGE_LABELS[stage].en).toBeTruthy()
    }
  })
})

describe("Laya scripts and welcome audio", () => {
  test("captions follow each recording, including the full closing phrase", () => {
    expect(welcomeCaption("en", 5.5)).toContain("Laya")
    expect(welcomeCaption("fr", 5.5)).toContain("open-bot")
    expect(welcomeCaption("fr", 14)).toBe("Je t'accompagne de bout en bout.")
  })
  test("loop crossfades stereo into the first 250ms and resumes after those samples", () => {
    const channels = [1, -1].map((s) =>
      Float32Array.from({ length: 1000 }, (_, i) => (i < 500 ? s : 0)),
    )
    const start = blendLoop({
      length: 1000,
      sampleRate: 1000,
      numberOfChannels: 2,
      getChannelData: (i: number) => channels[i],
    } as AudioBuffer)
    expect(start).toBe(0.25)
    expect(channels[0][750]).toBe(0)
    expect(channels[0][875]).toBeCloseTo(Math.SQRT1_2)
    expect(channels[1][999]).toBeCloseTo(-1)
  })
  test("welcome and finale lines exist in both languages", () => {
    expect(WELCOME_LINES.fr).toContain("Laya")
    expect(WELCOME_LINES.en).toContain("Laya")
    expect(FINALE_LINES.fr).toBeTruthy()
    expect(FINALE_LINES.en).toBeTruthy()
  })

  test("the pre-baked welcome audio is per language", () => {
    expect(welcomeAudioPath("fr")).toBe("/laya/welcome-fr.mp3")
    expect(welcomeAudioPath("en")).toBe("/laya/welcome-en.mp3")
  })
})
