import { expect, test } from "bun:test"
import { recentCronResults, taughtMode } from "./CronView"

test("only a leading teaching marker identifies a scheduled lesson", () => {
  expect(taughtMode("[teach:supervised]\nCheck")).toBe("supervised")
  expect(taughtMode("[teach:autonomous]\nCheck")).toBe("autonomous")
  expect(taughtMode("Quote [teach:supervised]\nCheck")).toBeNull()
  expect(taughtMode("[teach:unknown]\nCheck")).toBeNull()
})

test("history keeps repeated runs newest first and scopes unread by job id", () => {
  const old = {
    id: "1",
    jobId: "a",
    jobName: "Rapport",
    summary: "OK",
    createdAt: 1,
    viewedAt: null,
  }
  const read = { ...old, id: "2", createdAt: 2, viewedAt: 3 }
  const other = { ...old, id: "3", jobId: "b", createdAt: 4 }
  const rows = Object.freeze([old, other, read])
  expect(recentCronResults(rows)).toEqual([other, read, old])
  expect(recentCronResults(rows, [{ id: "a" }])).toEqual([read, old])
  expect(recentCronResults(rows, [{ id: "a" }], true)).toEqual([old])
  expect(recentCronResults(rows, [])).toEqual([])
})
