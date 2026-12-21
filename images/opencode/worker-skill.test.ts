import { expect, test } from "bun:test"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseSiteArchive } from "../../apps/control/src/sites/archive"
import { checkSiteSource } from "../../apps/control/src/sites/runtime"
import live from "../../examples/workers/live-room/open-bot.plugin.json"
import { buildIndex, skillsDir } from "../../scripts/gen-agents"

const root = join(skillsDir, "worker")
const read = (name: string) => readFileSync(join(root, name), "utf8")
const index = read("SKILL.md")
const block = (guide: string, language = "json") => {
  const fragment = read(guide).split(`\`\`\`${language}\n`)[1]?.split("```")[0]
  if (!fragment) throw Error(`Missing ${language} example in ${guide}`)
  return fragment
}

test("one compact Worker skill links every feature directly", () => {
  expect(buildIndex().match(/^- `worker` — .+$/gm)).toHaveLength(1)
  expect(Buffer.byteLength(index)).toBeLessThan(2_000)
  const guides = readdirSync(root).filter(
    (file) => file.endsWith(".md") && file !== "SKILL.md",
  )
  const routes = Array.from(
    index.matchAll(/^- \[[^\]]+\]\(([^)]+\.md)\) — .+$/gm),
    (match) => match[1],
  )
  expect(routes.sort()).toEqual(guides.sort())
  for (const guide of guides) {
    for (const [, link] of read(guide).matchAll(/\]\(([^)]+\.md)\)/g)) {
      expect(existsSync(join(root, link)), `${guide} → ${link}`).toBe(true)
    }
  }
  for (const skill of ["plugin", "plugin-creator", "preview"]) {
    expect(read(`../${skill}/SKILL.md`)).toContain("../worker/SKILL.md")
  }
})

test("the desktop image ships the manifest and entry for each Worker starter", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")
  for (const name of [
    "intake",
    "ledger",
    "sensor-hook",
    "station-log",
    "room-counter",
    "live-room",
    "occupancy",
  ]) {
    const from = `examples/workers/${name}`
    const dest = `/opt/open-bot/seed/skills/worker/examples/${name}/`
    expect(dockerfile).toContain(
      `COPY ${from}/open-bot.plugin.json ${from}/worker.ts ${dest}`,
    )
  }
  expect(JSON.parse(block("rooms.md"))).toEqual(live.worker.objects[0])
  expect(JSON.parse(block("socket.md"))).toEqual(live.worker.socket)
})

test("the documented site examples pass the archive and handler checks", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ob-worker-guides-"))
  try {
    mkdirSync(join(cwd, "public"))
    mkdirSync(join(cwd, "src"))
    writeFileSync(join(cwd, "public/index.html"), "<h1>Hello</h1>")
    writeFileSync(join(cwd, "src/worker.ts"), block("api.md", "ts"))
    for (const [guide, folder] of [
      ["static.md", "public"],
      ["api.md", "src"],
    ]) {
      writeFileSync(join(cwd, "open-bot.app.json"), block(guide))
      const tar = Bun.spawnSync(
        ["tar", "--format=ustar", "-cf", "-", "open-bot.app.json", folder],
        { cwd },
      )
      expect(tar.exitCode).toBe(0)
      const { program } = parseSiteArchive(tar.stdout)
      expect(!!program).toBe(guide === "api.md")
      if (program) await checkSiteSource(program.entry, program.source)
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})
