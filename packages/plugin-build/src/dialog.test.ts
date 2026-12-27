import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { buildDialog } from "./dialog"

test("React dialog inputs are self-contained and limited to the UI library", () => {
  for (const path of [
    "@open-bot/plugin-react",
    "./View",
    "react-dom/client",
    "node:fs",
    "some-library",
  ]) {
    expect(() =>
      buildDialog(
        `import "${path}"; export default function View(){return null}`,
      ),
    ).toThrow("Dialog components")
  }
  expect(() => buildDialog("x".repeat(96001))).toThrow("96000 bytes")
  expect(() => buildDialog("export const wrong = 42")).toThrow(
    "React build failed",
  )
})

test("buildDialog compiles multi-dashboard starter using PluginDashboard prop without breaking size cap", () => {
  const source = readFileSync(
    join(import.meta.dir, "../../../examples/agent-dialogs/multi-dashboard.tsx"),
    "utf8",
  )
  const html = buildDialog(source)
  expect(html).toContain("open-bot-dashboard")
  expect(html).toContain("sales-crm")
  expect(html).toContain("metrics")
  expect(html.length).toBeLessThanOrEqual(320_000)
})
