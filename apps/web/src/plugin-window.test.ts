import { expect, test } from "bun:test"
import { launchPluginPanel } from "./plugin-panel"
import { checkpoint } from "./plugin-window"
import { buildSplitUrl, splitWindowId, windowOrder } from "./split"

test("identical app checkpoints follow a swap, reload and promotion to primary", () => {
  const rows = new Map<string, string>()
  const storage = {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => rows.set(key, value),
    removeItem: (key: string) => rows.delete(key),
  }
  const scope = ["user", "install", "notes", "edit", "thread"]
  checkpoint(storage, scope, "save", "left")
  checkpoint(storage, scope, "save", "right", 2)
  const swapped = structuredClone({ obReversed: windowOrder(null, "swap") })
  const read = (pane: 1 | 2, reversed: boolean) =>
    checkpoint(storage, scope, "restore", undefined, splitWindowId(pane, reversed))
  expect(read(1, windowOrder(swapped))).toBe("right")
  expect(read(2, windowOrder(swapped))).toBe("left")
  const promoted = windowOrder(swapped, "swap")
  expect(read(1, promoted)).toBe("left")
  checkpoint(storage, scope, "save", null, splitWindowId(1, promoted))
  expect(read(2, windowOrder(swapped))).toBeNull()
  expect(read(1, windowOrder(swapped))).toBe("right")
})

test("cancelled launches leave layout alone on either side; accepted launches focus the target", () => {
  const app = "/notes:edit?obaction=edit&obshare=abc"
  for (const from of [1, 2] as const) {
    let current = buildSplitUrl("/projects", "/chat")
    let accepted = false
    const changes: number[] = []
    const launch = () => launchPluginPanel(app, 0.4, from, {
      currentFullUrl: () => current,
      confirmDirty: () => accepted,
      goExact: (url) => {
        if (accepted) current = url
        return accepted
      },
      setPaneShare: (pane, share) => changes.push(pane, share),
      setFocusPane: (pane) => changes.push(pane),
    })
    expect(launch()).toBe(false)
    expect(changes).toEqual([])
    accepted = true
    expect(launch()).toBe(true)
    expect(changes).toEqual(from === 1 ? [2, 0.4, 2] : [1, 0.4, 1])
  }
})
