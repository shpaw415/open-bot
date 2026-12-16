import { expect, test } from "bun:test"
import { cronError } from "./cron-validation"

test("custom schedules reject invalid ranges, lists and steps before submission", () => {
  for (const expr of ["99 25 * * *", "0 9 0 * *", "*/0 * * * *", "0 9 * * 5-1", "0 9 * 12,13 *", "0 09 * * *"])
    expect(cronError(expr)).toBeTruthy()
  for (const expr of ["*/15 8-18 * * 1-5", "5/15 0,12 * * 7", "35 14 31 * *"])
    expect(cronError(expr)).toBe("")
})
