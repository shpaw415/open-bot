import { expect, test } from "bun:test"
import { pilots, score } from "./plugin-react-score"

const data = pilots.flatMap((pilot) =>
  Array.from({ length: 5 }, (_, i) =>
    [false, true].map((react) => ({
      pilot,
      react,
      pair: i + 1,
      minutes: react ? 20 : 30,
      lines: react ? 100 : 200,
      pass: true,
      errors: 0,
      repairs: 0,
      regression: false,
    })),
  ).flat(),
)
test("promotion requires complete evidence and cannot reward abandoned attempts", () => {
  expect(score(data).authoringGate).toBe(true)
  expect(() => score(data.slice(1))).toThrow()
  expect(() => score([...data.slice(1), data[1]!])).toThrow()
  expect(score(data.map((r) => ({ ...r, lines: 200 }))).authoringGate).toBe(
    false,
  )
  const failed = score(
    data.map((r) =>
      r.react && r.pair === 1 ? { ...r, pass: false, minutes: 0, lines: 0 } : r,
    ),
  )
  expect(failed.authoringGate).toBe(false)
  expect(failed.react.repairs).toBe(24)
  expect(failed.react.errors).toBe(18)
})
