import { randomBytes } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { join } from "node:path"
import { summarize } from "./worker-metrics"

// Run only in the verifier parent. Its temporary directory is on the same
// filesystem as the disposable databases. Never flush a live database or
// allocate a file proportional to the duration of the benchmark.
export async function diskPressure(dir: string, flushed?: () => void) {
  const path = join(dir, "pressure.bin")
  const file = await open(path, "wx", 0o600)
  const samples: number[] = []
  const started = performance.now()
  let stopping = false
  async function write() {
    try {
      await unlink(path)
      const block = randomBytes(128 * 1024)
      while (!stopping) {
        const before = performance.now()
        if (before - started > 1_500_000)
          throw Error("Disk pressure exceeded 25 minutes")
        const offset = (samples.length % 256) * block.length
        const { bytesWritten } = await file.write(
          block,
          0,
          block.length,
          offset,
        )
        if (bytesWritten !== block.length)
          throw Error("Incomplete pressure write")
        await file.datasync()
        const elapsed = performance.now() - before
        samples.push(elapsed)
        flushed?.()
        await Bun.sleep(Math.max(1, 100 - elapsed))
      }
    } finally {
      await file.close()
    }
  }
  const pending = write()
  // Surface failure after the current benchmark has cleaned up its runners.
  void pending.catch(() => {})
  return async () => {
    stopping = true
    await pending
    return {
      elapsedMs: Math.round(performance.now() - started),
      flushMs: summarize(samples),
    }
  }
}
