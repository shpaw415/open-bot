import { expect, test } from "bun:test"
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  applyAppearancePack,
  PLUGIN_API_VERSION,
  resolveTheme,
  validatePluginManifest,
} from "../packages/plugin-kit/src"

test("the desktop creator guide advertises the running plugin API", () => {
  const guide = readFileSync(
    join(
      import.meta.dir,
      "../images/opencode/seed/skills/plugin-creator/manifest.md",
    ),
    "utf8",
  )
  expect(guide).toContain(`Current platform API is \`${PLUGIN_API_VERSION}\``)
  expect(guide).toContain("`dashboard.appearance`")
})

for (const verb of ["new", "init"]) {
  test(`ob-plugin ${verb} --template theme creates a manifest-only pack`, () => {
    const home = mkdtempSync(join(tmpdir(), "ob-theme-cli-"))
    try {
      for (const cmd of ["gh", "curl"])
        writeFileSync(join(home, cmd), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
      const slug = "evening-star"
      const run = () =>
        Bun.spawnSync(
          [
            "sh",
            join(import.meta.dir, "ob-plugin.sh"),
            verb,
            slug,
            "--template",
            "theme",
          ],
          {
            env: {
              PATH: `${home}:${process.env.PATH}`,
              HOME: home,
              OPEN_BOT_LLM_TOKEN: "fixture",
            },
          },
        )
      const result = run()
      expect(result.exitCode, result.stderr.toString()).toBe(0)
      expect(result.stdout.toString()).toContain("Config → Appearance")
      const dir = join(home, "plugins-create", slug)
      expect(readdirSync(dir).sort()).toEqual([
        "CONFIG.md",
        "README.md",
        "open-bot.plugin.json",
      ])
      const raw = JSON.parse(
        readFileSync(join(dir, "open-bot.plugin.json"), "utf8"),
      )
      expect(Object.keys(raw.dashboard).sort()).toEqual([
        "appearance",
        "themes",
      ])
      for (const k of [
        "permissions",
        "files",
        "skills",
        "tools",
        "setup",
        "hooks",
        "cron",
      ])
        expect(raw[k]).toBeUndefined()
      const validated = validatePluginManifest(raw)
      if (!validated.ok) throw new Error(JSON.stringify(validated.issues))
      expect(validated.manifest.compatibility?.minApiVersion).toBe("1.13.0")
      const { appearance, themes } = validated.manifest.dashboard ?? {}
      const pack = appearance?.packs?.[0]
      const theme = themes?.[0]
      if (!appearance || !pack || !theme) throw Error("Missing theme or pack")
      expect(validated.manifest.configuration?.cases).toEqual([
        { id: "appearance", kind: "appearance", pack: pack.id },
      ])
      const selection = applyAppearancePack({}, slug, pack)
      expect(selection.theme).toBe(`${slug}:${theme.id}`)
      expect(appearance.brands?.[0]?.art).toMatch(/^[.apst]{64}$/)
      expect(appearance.chats?.[0]?.mascot).toBe("star")
      for (const mode of ["light", "dark"] as const) {
        const colors = appearance.tokens?.[0]?.colors?.[mode]
        if (!colors) throw Error(`Missing ${mode} tints`)
        const resolved = resolveTheme(mode, theme[mode], colors)
        expect(resolved.rejected).toEqual([])
        expect(resolved.tokens).toMatchObject(colors)
      }
      const check = Bun.spawnSync([
        process.execPath,
        join(import.meta.dir, "plugin-dev.ts"),
        "test",
        dir,
      ])
      expect(check.exitCode, check.stderr.toString()).toBe(0)
      expect(JSON.parse(check.stdout.toString())).toMatchObject({
        ok: true,
        mode: "none",
      })
      expect(run().exitCode).toBe(2)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}
