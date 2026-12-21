// Deliberately wake a separate disposable desktop under disk load. The
// listener under test must still make zero desktop calls of its own.

import { join } from "node:path"
import type { workerAudit } from "../apps/control/src/workers/audit"
import { workerStages } from "../apps/control/src/workers/stages"
import { checkRoomReport, desktopImages } from "./worker-gates"
import { diskPressure } from "./worker-pressure"

type Entry = Omit<
  ReturnType<ReturnType<typeof workerAudit>["recent"]>[number],
  "id" | "trigger"
>
export function trace({
  at,
  elapsedMs,
  status,
  stage,
  depth,
  queueMs,
  starts,
  startupMs,
  commitMs,
  fanoutMs,
}: Entry) {
  return {
    at,
    elapsedMs,
    status,
    stage,
    depth,
    queueMs,
    starts,
    startupMs,
    commitMs,
    fanoutMs,
  }
}

export async function requestWake() {
  if (!process.send) throw Error("Missing wake coordinator")
  const ack = Promise.withResolvers<void>()
  process.once("message", (message) =>
    message === "started"
      ? ack.resolve()
      : ack.reject(Error("Invalid wake acknowledgement")),
  )
  process.send("wake")
  await ack.promise
}

const cases = ["duplicates", "distinct", "2", "8"] as const
type Scenario = (typeof cases)[number]
type Window = {
  scenario: Scenario
  began: number
  ended: number
  running: number
  flushes: number[]
  entries: ReturnType<typeof trace>[]
}
type Report = {
  image: string
  desktopImages: ReturnType<typeof desktopImages>
  windows: Window[]
  pressure: Awaited<ReturnType<Awaited<ReturnType<typeof diskPressure>>>>
}
function duration(n: unknown) {
  return typeof n === "number" && Number.isFinite(n) && n >= 0
}
export function checkWindow({
  scenario,
  began,
  ended,
  running,
  flushes,
  entries,
}: Window) {
  const room = scenario === "2" || scenario === "8"
  const count = room ? 6 : scenario === "distinct" ? 8 : 16
  const writes = scenario === "duplicates" ? 1 : count
  if (
    !Number.isSafeInteger(began) ||
    began <= 0 ||
    !Number.isSafeInteger(ended) ||
    ended <= began ||
    !Number.isSafeInteger(running) ||
    running < began ||
    running >= ended ||
    !Array.isArray(flushes) ||
    !flushes.length ||
    flushes.some(
      (at) =>
        !Number.isSafeInteger(at) ||
        !entries.some((e) => at >= e.at && at < e.at + (e.elapsedMs ?? 0)),
    ) ||
    entries.length !== count ||
    entries.filter((e) => e.stage === "notified").length !== writes ||
    entries.some(
      (e, i) =>
        !Number.isSafeInteger(e.at) ||
        e.at < running ||
        e.at >= ended ||
        !duration(e.elapsedMs) ||
        e.at + Math.floor(e.elapsedMs ?? 0) > ended ||
        e.status !== 200 ||
        !duration(e.queueMs) ||
        !duration(e.startupMs) ||
        !Number.isSafeInteger(e.starts) ||
        e.starts !==
          Number(
            room
              ? i === 0
              : scenario === "duplicates" && e.stage === "notified",
          ) ||
        (e.starts === 0 ? e.startupMs !== 0 : e.startupMs === 0) ||
        (room && e.depth !== 0) ||
        (e.stage === "notified"
          ? !duration(e.commitMs) ||
            !duration(e.fanoutMs) ||
            (!room && e.depth !== 2)
          : e.stage !== "lookup" ||
            e.depth !== 0 ||
            e.commitMs !== undefined ||
            e.fanoutMs !== undefined ||
            e.starts !== 0),
    )
  )
    throw Error(`Incomplete Worker overlap evidence for ${scenario}`)
}

export function checkOverlap(report: Report, image: string) {
  const images = desktopImages(report.desktopImages)
  const {
    elapsedMs,
    flushMs: { n, p50, p95, max },
  } = report.pressure
  if (![elapsedMs, p50, p95, max].every(duration) || p50 > p95 || p95 > max)
    throw Error("Invalid flush samples")
  if (
    report.image !== image ||
    report.windows.length !== cases.length ||
    !Number.isSafeInteger(report.pressure.flushMs.n) ||
    report.pressure.flushMs.n <
      report.windows.reduce((n, w) => n + w.flushes.length, 0)
  )
    throw Error("Invalid overlap report")
  for (const [i, scenario] of cases.entries()) {
    const w = report.windows[i]
    if (
      w.scenario !== scenario ||
      (i > 0 && w.began < report.windows[i - 1].ended)
    )
      throw Error("Missing independent wake")
    checkWindow(w)
  }
  // Never archive arbitrary output from test processes.
  return {
    image,
    desktopImages: images,
    pressure: { elapsedMs, flushMs: { n, p50, p95, max } },
    windows: report.windows.map(
      ({ scenario, began, ended, running, flushes, entries }) => ({
        scenario,
        began,
        ended,
        running,
        flushes,
        entries: entries.map(trace),
      }),
    ),
  }
}

export function failureTrace(output: string) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"failedOverlap":'))
  if (lines.length !== 1 || lines[0].length > 16384) return
  const { failedOverlap, entries } = JSON.parse(lines[0])
  if (
    !cases.includes(failedOverlap) ||
    !Array.isArray(entries) ||
    entries.length > 16
  )
    return
  return { failedOverlap, entries: safeEntries(entries) }
}

function safeEntries(entries: Entry[]) {
  return entries.map((e) => {
    const { stage, ...numbers } = trace(e)
    if (
      (stage !== undefined && !workerStages.includes(stage)) ||
      !Object.values(numbers).every((n) => n === undefined || duration(n))
    )
      throw Error("Invalid diagnostic")
    return { stage, ...numbers }
  })
}

export function roomDiagnostics(output: string) {
  const lines = output
    .split("\n")
    .filter((line) => line.startsWith('{"roomTrace":'))
  if (lines.length > 4) throw Error("Too many room reports")
  return lines.map((line) => {
    if (line.length > 8192) throw Error("Invalid room report")
    const {
      roomTrace,
      phase,
      elapsedMs,
      desktopCalls,
      version,
      attempts,
      starts,
      warmP95Ms,
      messagesPerSecond,
      entries,
    } = JSON.parse(line)
    if (
      !["2", "8", "16", "paced"].includes(roomTrace) ||
      ![1, 2].includes(version) ||
      !["setup", "client", "metrics", "cleanup", "complete"].includes(phase) ||
      !duration(elapsedMs) ||
      !Number.isSafeInteger(desktopCalls) ||
      desktopCalls < 0 ||
      ![attempts, starts].every(
        (n) => Number.isSafeInteger(n) && n >= 0 && n <= 125,
      ) ||
      ![warmP95Ms, messagesPerSecond].every(
        (n) => n === undefined || duration(n),
      ) ||
      !Array.isArray(entries) ||
      entries.length !== Math.min(attempts, 6)
    )
      throw Error("Invalid room diagnostic")
    return {
      roomTrace,
      phase,
      elapsedMs,
      desktopCalls,
      version,
      attempts,
      starts,
      warmP95Ms,
      messagesPerSecond,
      entries: safeEntries(entries),
    }
  })
}

export async function exerciseOverlap(
  dir: string,
  images: Record<string, string>,
  sleepDesktop: () => Promise<void>,
  hit: () => Promise<number>,
  isRunning: () => Promise<boolean>,
) {
  const image = process.env.TEST_WORKER_IMAGE
  if (!image) throw Error("Missing Worker image")
  const times: number[] = []
  const stop = await diskPressure(dir, () => times.push(Date.now()))
  const windows: Window[] = []
  let pressure: Report["pressure"]
  try {
    for (const scenario of cases) {
      await sleepDesktop()
      const room = scenario === "2" || scenario === "8"
      let wake: Promise<void> | undefined
      let began = 0,
        ended = 0,
        running = 0
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "test",
          join(
            import.meta.dir,
            room ? "bench-worker-rooms.test.ts" : "bench-worker-orders.test.ts",
          ),
          "-t",
          room ? "isolated room benchmark" : "overlap order burst",
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            TMPDIR: dir,
            DATA_DIR: dir,
            TEST_WORKER_IMAGE: image,
            WORKER_OVERLAP: scenario,
            BENCH_WORKER_ROOMS: room ? scenario : undefined,
          },
          stdout: "pipe",
          stderr: "inherit",
          ipc(message, proc) {
            if (message !== "wake" || wake) return
            began = Date.now()
            // Wait for Docker to observe the new container, before the page
            // has answered. Do not count the loopback fetch itself as startup.
            const response = hit().finally(() => {
              ended = Date.now()
            })
            void response.catch(() => {})
            wake = (async () => {
              try {
                while (!ended && Date.now() - began < 15000) {
                  if (await isRunning()) {
                    if (!ended) running = Date.now()
                    break
                  }
                  await Bun.sleep(50)
                }
                proc.send(running ? "started" : "failed")
              } finally {
                await response
              }
            })()
            void wake.catch(() => {})
          },
        },
      )
      const output = await new Response(child.stdout).text()
      const code = await child.exited
      const lines = output
        .split("\n")
        .filter((l) => l.startsWith('{"overlap":'))
      const entries: Window["entries"] =
        lines.length === 1 ? JSON.parse(lines[0]).overlap.map(trace) : []
      try {
        await wake
        if (code !== 0 || !wake || !running)
          throw Error(`Worker overlap failed for ${scenario}`)
        if (room) checkRoomReport(output, scenario, image)
        const flushes = times.filter((at) =>
          entries.some((e) => at >= e.at && at < e.at + (e.elapsedMs ?? 0)),
        )
        const window = { scenario, began, running, ended, flushes, entries }
        checkWindow(window)
        windows.push(window)
      } catch (error) {
        console.log(JSON.stringify({ failedOverlap: scenario, entries }))
        throw error
      }
    }
  } finally {
    pressure = await stop()
  }
  const report = {
    image,
    desktopImages: desktopImages(images),
    windows,
    pressure,
  }
  return checkOverlap(report, image)
}
