import { expect, test } from "bun:test"
import { line } from "./index"
import { guides, scripts, type Cue } from "./scripts"
import { captionAt, parseTiming } from "./timing"

function sidecar(text: string) {
  const chars = [...text]
  return { audio_timestamps: { graph_chars: chars, graph_times: chars.map((_, i) => [i, i + 1]) } }
}

test("uses original offsets after tags and keeps quotes and French punctuation together", () => {
  const raw = "<soft>Salut !</soft> [pause] « Oui, capitaine ! » [laugh] “Ready?” Go."
  expect(parseTiming(sidecar(raw), "Salut ! « Oui, capitaine ! » “Ready?” Go.")).toEqual([
    { start: raw.indexOf("Salut"), text: "Salut !" },
    { start: raw.indexOf("«"), text: "« Oui, capitaine ! »" },
    { start: raw.indexOf("“"), text: "“Ready?”" },
    { start: raw.indexOf("Go"), text: "Go." },
  ])
})

test("changes on the phrase start, including after backward seeks", () => {
  const phrases = parseTiming(sidecar("[pause] Hi [pause] there"), "Hi there")
  expect(captionAt([], 1)).toBe("")
  expect(captionAt(phrases, 0)).toBe("")
  expect(captionAt(phrases, 19)).toBe("there")
  expect(captionAt(phrases, 18.99)).toBe("Hi")
})

test("rejects stale captions and malformed or unordered timing data", () => {
  expect(parseTiming(sidecar("Hi"), "Hi!")).toEqual([])
  for (const data of [null, {}, { audio_timestamps: null }, { ...sidecar("Hi"), duration: 1 }]) {
    expect(parseTiming(data, "Hi")).toEqual([])
  }
  for (const range of [null, [], [1], [1, 2, 3], ["1", 2], [NaN, 2], [1, Infinity], [-1, 1], [2, 1], [0, 0]]) {
    expect(parseTiming({ audio_timestamps: { graph_chars: ["H", "i"], graph_times: [[0, 1], range] } }, "Hi")).toEqual([])
  }
  expect(parseTiming({ audio_timestamps: { graph_chars: ["H", "i"], graph_times: [[0, 1]] } }, "Hi")).toEqual([])
})

test("all sidecars reproduce the displayed script exactly", async () => {
  let count = 0
  for (const guide of guides) {
    for (const variant of ["female", "male"] as const) {
      for (const cue of Object.keys(scripts[guide][variant]) as Cue[]) {
        for (const lang of ["en", "fr"] as const) {
          const { path, caption } = line({ guide, variant }, lang, cue)
          const root = path.startsWith("/first-login/") ? "../../../../auditions" : "../../public"
          const file = `${import.meta.dir}/${root}${path.replace(/\.mp3$/, ".json")}`
          expect(await Bun.file(`${import.meta.dir}/${root}${path}`).exists(), path).toBe(true)
          const data = await Bun.file(file).json()
          const phrases = parseTiming(data, caption)
          expect(phrases.map(p => p.text).join(" "), path).toBe(caption)
          let previous = -1
          for (const { start, text } of phrases) {
            expect(start, path).toBeGreaterThan(previous)
            expect(start, path).toBeLessThan(data.duration)
            expect(text, path).toMatch(/[\p{L}\p{N}]/u)
            expect(text, path).not.toMatch(/[<>\[\]]|^[.,?!:;»”]|[«“]$/)
            expect(text.length, path).toBeLessThanOrEqual(72)
            expect(captionAt(phrases, start), path).toBe(text)
            previous = start
          }
          count++
        }
      }
    }
  }
  expect(count).toBe(guides.length * 2 * 2 * Object.keys(scripts.Laya.female).length)
})
