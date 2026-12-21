import { expect, test } from "bun:test"
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { diskPressure } from "./worker-pressure"

test("the pressure probe syncs a private file and leaves the directory clean", async () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-pressure-"))
  try {
    const stop = await diskPressure(dir)
    await Bun.sleep(230)
    const report = await stop()
    expect(report.flushMs.n).toBeGreaterThan(0)
    expect(report.flushMs.p95).toBeGreaterThanOrEqual(0)
    expect(report.elapsedMs).toBeGreaterThanOrEqual(200)
    expect(readdirSync(dir)).toEqual([])
    writeFileSync(join(dir, "pressure.bin"), "existing")
    await expect(diskPressure(dir)).rejects.toThrow()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
