import { randomBytes } from "node:crypto"
import { unavailable } from "./protocol"
import type { desktopRoutes } from "./routes"

type Stream = Awaited<ReturnType<ReturnType<typeof desktopRoutes>["open"]>>

const freshnessMs = 3000
const intervalMs = 500

// One challenge at a time. A delayed or buffered reply must never restore
// access after the original deadline, even if the event loop was stalled.
export async function monitorHold(
  stream: Stream,
  { thread, display }: { thread: string; display: number },
  signal: AbortSignal,
  now = () => performance.now(),
) {
  let stopped = false
  let expires = now() + freshnessMs
  let timer: ReturnType<typeof setTimeout>
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
    stream.close()
  }
  function current() {
    if (now() >= expires || signal.aborted) stop()
    return !stopped
  }
  async function probe(first: boolean) {
    if (!current()) throw unavailable()
    const deadline = now() + freshnessMs
    timer = setTimeout(stop, expires - now())
    if (first) await stream.write(Buffer.from(`${thread} ${display}\n`))
    const expected = randomBytes(16)
    await stream.write(expected)
    let offset = 0
    while (offset < expected.length) {
      const chunk = await stream.read()
      if (
        !chunk?.length ||
        !expected.subarray(offset, offset + chunk.length).equals(chunk)
      )
        throw unavailable()
      offset += chunk.length
    }
    if (!current()) throw unavailable()
    clearTimeout(timer)
    expires = deadline
    timer = setTimeout(() => void probe(false).catch(stop), intervalMs)
  }
  signal.addEventListener("abort", stop, { once: true })
  try {
    await probe(true)
    return current
  } catch {
    stop()
    throw unavailable()
  }
}
