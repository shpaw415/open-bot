import { expect, test } from "bun:test"
import { names, workerFeatureRequests } from "./env"

test("names the persistent desktop volumes", () => {
  const named = names("user@example.com")
  expect(named.home).toBe("ob-home-userexamplecom")
  expect(named.usrLocal).toBe("ob-local-userexamplecom")
})

test("Worker feature requests require explicit opt-in at every layer", () => {
  const off = { workers: false, durableObjects: false, webSockets: false }
  expect(workerFeatureRequests({})).toEqual(off)
  const rooms = { OPEN_BOT_DURABLE_OBJECTS: "1", OPEN_BOT_WEBSOCKETS: "1" }
  expect(workerFeatureRequests({ ...rooms, OPEN_BOT_WORKERS: "true" })).toEqual(
    off,
  )
  const pilot = { OPEN_BOT_WORKERS: "1" }
  expect(workerFeatureRequests({ ...pilot, OPEN_BOT_WEBSOCKETS: "1" })).toEqual(
    { ...off, workers: true },
  )
  expect(
    workerFeatureRequests({ ...pilot, OPEN_BOT_DURABLE_OBJECTS: "1" }),
  ).toEqual({ workers: true, durableObjects: true, webSockets: false })
  expect(workerFeatureRequests({ ...pilot, ...rooms })).toEqual({
    workers: true,
    durableObjects: true,
    webSockets: true,
  })
})
