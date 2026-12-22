import { expect, test } from "bun:test"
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
