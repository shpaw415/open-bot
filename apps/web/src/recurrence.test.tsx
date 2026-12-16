import { expect, test } from "bun:test"
import { act, useState } from "react"
import { RecurrencePicker } from "./RecurrencePicker"
import { nextOccurrence, parsePreset, presetCron } from "./recurrence"

import { setupReactDom } from "./test-support/react-dom"

const { createRoot } = await setupReactDom()

test("does not simplify complex or noncanonical expressions", () => {
  for (const raw of ["", "*/5 * * * *", "0 9 1 * 1", "0 9 * 2 *", "0 09 * * *",
    "60 1 * * *", "0 24 * * *", "0 0 32 * *", "0 0 * * 8", "0 0 * * 1,3"])
    expect(parsePreset(raw)).toBeNull()
})

test("strictly future UTC occurrences over weekends, year boundaries and short months", () => {
  for (const [cron, from, expected] of [
    ["59 23 * * *", "2026-12-31T23:59Z", "2027-01-01T23:59Z"],
    ["0 9 * * 1-5", "2026-03-06T09:00Z", "2026-03-09T09:00Z"],
    ["0 0 * * 7", "2026-03-07T23:59Z", "2026-03-08T00:00Z"],
    ["0 0 31 * *", "2026-07-31T00:00Z", "2026-08-31T00:00Z"],
    ["0 0 31 * *", "2026-08-31T00:00Z", "2026-10-31T00:00Z"],
    ["5 4 29 * *", "2028-02-01T00:00Z", "2028-02-29T04:05Z"],
  ]) {
    const preset = parsePreset(cron)!
    expect(nextOccurrence(preset, Date.parse(from)).getTime()).toBe(Date.parse(expected))
    expect(presetCron(preset)).toBe(cron.replace(/ 7$/, " 0"))
  }
})

test("controlled calendar preserves raw edits and only emits deliberate changes", () => {
  const changes: string[] = []
  const host = document.createElement("div")
  const root = createRoot(host)
  function Form({ disabled = false }) {
    const [value, setValue] = useState(" 0  9 * * 7 ")
    return <RecurrencePicker value={value} disabled={disabled} language={disabled ? "en" : undefined}
      onChange={raw => { changes.push(raw); setValue(raw) }} />
  }
  function choose(kind: string) {
    const select = host.querySelector("select")!
    act(() => {
      select.value = kind
      select.dispatchEvent(new Event("change", { bubbles: true }))
    })
  }
  try {
    act(() => root.render(<Form />))
    expect(host.textContent).toContain("Prochaine occurrence")
    expect(host.querySelectorAll("select")[1].value).toBe("0")
    choose("custom")
    const input = host.querySelector("input")!
    expect(input.value).toBe(" 0  9 * * 7 ")
    expect(changes).toEqual([])
    expect(host.querySelector("output")).toBeNull()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " 5 4 * * * ")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(changes).toEqual([" 5 4 * * * "])
    expect(host.querySelector("select")!.value).toBe("custom")
    choose("monthly")
    act(() => host.querySelector<HTMLInputElement>('input[value="31"]')!.click())
    expect(changes.at(-1)).toBe("5 4 31 * *")
    act(() => root.render(<Form disabled />))
    expect(host.querySelector("fieldset")!.disabled).toBe(true)
    expect(host.querySelector("select")!.disabled).toBe(true)
    expect(host.textContent).toContain("Months without this date are skipped")
  } finally {
    act(() => root.unmount())
  }
})
