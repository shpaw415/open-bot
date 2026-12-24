import { expect } from "bun:test"
import { randomBytes } from "node:crypto"
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decryptBuffer } from "../apps/control/src/backup-crypto"
import { desktopPlacement } from "../apps/control/src/desktop-placement"
import { openDatabase } from "../packages/db/src"
import { checkFleetSources } from "./backup-fleet"

export const cleanup: (() => void)[] = []
export function fixture(
  mode: "personal" | "managed" | "external" = "personal",
) {
  const dir = mkdtempSync(join(tmpdir(), "ob-backup-"))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const control = join(dir, "control")
  mkdirSync(control, { mode: 0o700 })
  const database = join(control, "open-bot.sqlite")
  const db = openDatabase(database)
  cleanup.push(() => db.close())
  const root = join(dir, "mounted")
  mkdirSync(root, { mode: 0o700 })
  const nodes = ["a", "b"].map((id) => {
    db.placement.register({
      id,
      region: "east",
      kinds: ["desktop", "worker"],
      cpuMillis: 8000,
      memoryMiB: 16384,
      diskMiB: 10000,
      volumeSlots: 8,
    })
    mkdirSync(join(root, id), { mode: 0o700 })
    return { id, machine: null, policy: null }
  })
  db.placement.quota("desktop", 3, 1)
  function volume(node: string, id: string) {
    const path = join(root, node, id)
    mkdirSync(path)
    writeFileSync(join(path, "marker"), "private")
    return path
  }
  const projects = [{ projectId: "proj", volume: "ob-proj-alpha", node: "a" }]
  db.createVikingProject({
    id: "proj",
    slug: "alpha",
    name: "hidden",
    description: "",
    visibility: "restricted",
    accountId: "team",
    createdBy: null,
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
  })
  volume("a", "ob-proj-alpha")
  if (mode !== "personal")
    db.setSetting(
      "team_config",
      JSON.stringify({
        mode: "team",
        sharedViking: {
          enabled: true,
          deployment: mode,
          externalRootKey: "private",
        },
      }),
    )
  if (mode === "managed") volume("b", "ob-viking-team")
  const desktops = ["alice", "bob"].map((owner, i) => {
    db.createUser({
      id: owner,
      email: `${owner}@example.com`,
      role: "user",
      passwordHash: "private",
      disabled: false,
      mustChangePassword: false,
      createdAt: 1,
      marketplaceApiKey: null,
    })
    db.ensureDesktop({
      userId: owner,
      llmToken: "private",
      opencodePassword: "private",
      vikingKey: "private",
      selectedModel: null,
      selectedProvider: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    const node = mode === "personal" && i ? "b" : "a"
    const roles = {
      home: `${owner}-home`,
      usrLocal: `${owner}-tools`,
      personalMemory: mode === "personal" ? `${owner}-mem` : null,
    }
    const generation = `gen-${owner}`
    const request = desktopPlacement(
      { userId: owner, cpuCores: null, memoryMb: null },
      {
        ...roles,
        pinnedNode: mode === "personal" ? null : node,
        region: "east",
        diskMiB: 100,
      },
      generation,
    )
    for (const v of request.volumes) volume(node, v)
    const { placement } =
      mode === "personal"
        ? db.placement.reserve(request, [node])
        : db.placement.reserveTeamDesktop(
            request,
            {
              ...roles,
              memoryMode: mode,
              projects: [
                {
                  projectId: "proj",
                  volume: "ob-proj-alpha",
                  readOnly: i === 1,
                },
              ],
            },
            [node],
          )
    db.placement.desktopIntent(placement, "sleeping")
    db.placement.observe(node, generation, "sleeping", "sleeping", 1)
    return { owner, node, generation, revision: 1, ...roles }
  })
  const input = {
    root,
    nodes,
    desktops,
    projects,
    managedMemory: mode === "managed" ? "b" : null,
    externalRecovery: mode === "external" ? "a".repeat(64) : null,
  }
  const path = join(dir, "approval")
  const save = (value: unknown = input) =>
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  save()
  const args = ["--check", database, path]
  const check = () => checkFleetSources(args)
  const cli = () =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "backup-fleet.ts"),
      ...args,
    ])
  return { db, dir, database, input, root, path, check, save, cli, volume }
}

export function capture(mode: Parameters<typeof fixture>[0] = "personal") {
  const f = fixture(mode)
  const key = randomBytes(32).toString("hex")
  const secret = join(f.dir, "secret")
  writeFileSync(secret, `${key}\n`, { mode: 0o400 })
  const scratch = join(f.dir, "scratch")
  const output = join(f.dir, "output")
  for (const dir of [scratch, output]) mkdirSync(dir, { mode: 0o700 })
  const archive = join(output, "recovery")
  const args = [f.database, f.path, secret, scratch, archive]
  const cli = () =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "capture-fleet.ts"),
      ...args,
    ])
  function unpack() {
    const dest = join(f.dir, "recovered")
    mkdirSync(dest, { mode: 0o700 })
    const bytes = decryptBuffer(readFileSync(archive), key)
    const result = Bun.spawnSync(["/usr/bin/tar", "-xzf", "-", "-C", dest], {
      stdin: bytes,
    })
    expect(result.exitCode).toBe(0)
    return {
      dest,
      manifest: JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8")),
    }
  }
  return {
    ...f,
    control: join(f.dir, "control"),
    key,
    secret,
    scratch,
    output,
    archive,
    args,
    cli,
    unpack,
  }
}
