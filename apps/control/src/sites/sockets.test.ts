import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { prepareSockets } from "./sockets"

test("Compose reclaims an abandoned socket but never removes a live listener or an unrelated file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restart-"))
  const unix = join(dir, "sites.sock")
  try {
    const processResult = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'Bun.serve({unix:process.env.SOCKET,fetch:()=>new Response("")});process.exit(0)',
      ],
      { env: { SOCKET: unix } },
    )
    expect(processResult.exitCode).toBe(0)
    await prepareSockets(dir)
    expect(existsSync(unix)).toBeFalse()
    const server = Bun.serve({ unix, fetch: () => new Response("live") })
    try {
      await expect(prepareSockets(dir)).rejects.toThrow("in use")
      expect(await (await fetch("http://localhost/", { unix })).text()).toBe(
        "live",
      )
    } finally {
      server.stop(true)
    }
    const file = join(dir, "management.sock")
    writeFileSync(file, "preserve")
    await expect(prepareSockets(dir)).rejects.toThrow("Unexpected file")
    expect(await Bun.file(file).text()).toBe("preserve")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
