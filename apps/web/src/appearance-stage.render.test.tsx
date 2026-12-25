import { expect, test } from "bun:test"
import { act } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import Markdown from "react-markdown"
import {
  AppearanceBrand,
  AppearanceStage,
  AppearanceWallpaper,
  appearanceAttributes,
  ThinkingIndicator,
} from "./AppearanceStage"
import { type ActiveAppearance, AppearanceContext } from "./appearance-context"
import { MarkdownCodeBlock } from "./code-copy"
import { setupReactDom } from "./test-support/react-dom"

const dom = setupReactDom()
const named = { id: "example", name: "Private provider name" }
const art = "apst....".repeat(8)
const skin: ActiveAppearance = {
  tokens: { ...named, radius: "rounded", font: "serif", weight: "medium" },
  chat: { ...named, code: "tinted", mascot: "cat", thinking: "dots" },
  brand: { ...named, badge: "Team", art },
  cursor: { ...named, shape: "diamond", effect: "trail" },
  desktop: { ...named, wallpaper: "grid", art },
  audioEnabled: false,
}

test("only public presets reach styling attributes, pixel data stays inside host SVG", () => {
  expect(appearanceAttributes(skin)).toEqual({
    "data-ob-skin": "",
    "data-ob-skin-radius": "rounded",
    "data-ob-skin-font": "serif",
    "data-ob-skin-weight": "medium",
    "data-ob-skin-code": "tinted",
    "data-ob-skin-wallpaper": "grid",
  })
  const render = (value: ActiveAppearance) =>
    renderToStaticMarkup(
      <AppearanceContext.Provider value={value}>
        <AppearanceBrand />
        <AppearanceWallpaper />
        <ThinkingIndicator state="working" size={48} />
      </AppearanceContext.Provider>,
    )
  const html = render(skin)
  expect(html).toContain("Team")
  expect(html).not.toContain(named.name)
  expect(html).toContain("ob-skin-dots")
  expect(html).toContain("ob-skin-wallpaper")
  expect(html.match(/<rect /g)).toHaveLength(65)
  const invalid = { ...named, art: "<script>alert(1)</script>" }
  const safe = render({ ...skin, brand: invalid, desktop: invalid })
  expect(safe).toContain("/logo-mark.png")
  expect(safe).not.toContain("ob-skin-wallpaper")
  expect(safe).not.toContain("alert(1)")
})

test("diff tint keeps original source text, prefixes and line endings", () => {
  const source = "+added\n deleted?\n-removed\n"
  for (const [language, value, highlight] of [
    ["diff", skin, true],
    ["patch", skin, true],
    ["js", skin, false],
    ["diff", { audioEnabled: false }, false],
  ] as const) {
    const el = document.createElement("div")
    el.innerHTML = renderToStaticMarkup(
      <AppearanceContext.Provider value={value}>
        <Markdown
          components={{ pre: MarkdownCodeBlock }}
        >{`\`\`\`${language}\n${source}\`\`\``}</Markdown>
      </AppearanceContext.Provider>,
    )
    expect(el.querySelector("pre")?.textContent).toBe(source)
    expect(el.querySelector(".ob-diff-add")?.textContent).toBe(
      highlight ? "+added\n" : undefined,
    )
    expect(el.querySelector(".ob-diff-remove")?.textContent).toBe(
      highlight ? "-removed\n" : undefined,
    )
  }
})

test("live motion preferences, suspension and unmount remove effects and styling", async () => {
  const { createRoot } = await dom
  const root = createRoot(document.createElement("div"))
  const media = window.matchMedia
  const query = Object.assign(new EventTarget(), { matches: false })
  window.matchMedia = () => query as unknown as MediaQueryList
  const pointer = () => document.querySelector(".ob-skin-pointer")
  const html = document.documentElement
  const set = (value: ActiveAppearance) =>
    act(async () => {
      root.render(
        <AppearanceContext.Provider value={value}>
          <AppearanceStage />
        </AppearanceContext.Provider>,
      )
    })
  try {
    await set(skin)
    expect(html.dataset.obSkinRadius).toBe("rounded")
    expect(pointer()).not.toBeNull()
    query.matches = true
    query.dispatchEvent(new Event("change"))
    expect(pointer()).toBeNull()
    query.matches = false
    query.dispatchEvent(new Event("change"))
    expect(pointer()).not.toBeNull()
    await set({ audioEnabled: false })
    expect(pointer()).toBeNull()
    expect(html.hasAttribute("data-ob-skin")).toBe(false)
    await set(skin)
  } finally {
    await act(async () => root.unmount())
    window.matchMedia = media
  }
  expect(pointer()).toBeNull()
  expect(html.dataset.obSkinRadius).toBeUndefined()
})
