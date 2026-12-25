// Forced command for disposable SSH tests only. Never fabricate a response or
// log a frame. Drop one real supervisor message, or lose the clean exit.
import { writeFileSync, writeSync } from "node:fs"
import { join } from "node:path"
import { leaseLine } from "./node-lease"

export const failures = [
  "running",
  "confirmed",
  "confirmed-stopped",
  "exit",
] as const
export type Failure = (typeof failures)[number]

async function relay(directory: string, failure: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "supervise-worker.ts"),
      directory,
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 20000,
    },
  )
  const worker = child.stdout.getReader()
  const control = Bun.stdin.stream().getReader()
  try {
    for (const phase of [
      "start",
      "running",
      "confirmed",
      "confirmed-stopped",
    ]) {
      const line = await leaseLine(worker, 11000)
      if (!line.startsWith(`${phase} `)) return
      if (phase === failure) break
      if (writeSync(1, `${line}\n`) !== line.length + 1) return
      if (phase === "confirmed-stopped") break
      const reply = await leaseLine(control, 11000)
      await child.stdin.write(`${reply}\n`)
      await child.stdin.flush()
    }
  } finally {
    await child.stdin.end()
    await child.exited
  }
  const clean = failure === "confirmed-stopped" || failure === "exit"
  if (child.exitCode !== (clean ? 0 : 1)) return
  writeFileSync(join(directory, "lost"), failure, { flag: "wx", mode: 0o600 })
  // The receipt cut must fail even with an otherwise successful SSH exit.
  return failure === "confirmed-stopped" ? 0 : 1
}

if (import.meta.main) {
  const code = await relay(process.argv[2], process.argv[3]).catch(() => 1)
  process.exit(code ?? 1)
}
