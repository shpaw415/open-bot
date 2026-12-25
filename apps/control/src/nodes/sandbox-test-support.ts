import { openDatabase } from "@open-bot/db"
import { account } from "./event-test-support"

export function sandboxFixture(image = `sha256:${"1".repeat(64)}`) {
  const db = openDatabase(":memory:")
  db.placement.register({
    id: "east",
    region: "east",
    cpuMillis: 2000,
    memoryMiB: 3072,
    diskMiB: 512,
    kinds: ["sandbox"],
    volumeSlots: 2,
  })
  db.placement.quota("sandbox", 1, 1)
  const login = {
    owner: "alice",
    sessionTokenHash: account(db, "alice").sessionTokenHash,
  }
  const plan = {
    profile: "locked" as const,
    image,
    idleMs: 2000,
    expiresAt: Date.now() + 100000,
    region: "east",
    diskMiB: 128,
    input: { source: "/home/agent/workspace/sample.txt", text: "hello 世界\n" },
  }
  return { db, login, plan }
}
