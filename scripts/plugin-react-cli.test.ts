import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { templates } from "../packages/plugin-build/src/new"

test("the installed CLI selects all four React templates and rejects unknown names", () => {
  const home = mkdtempSync(join(tmpdir(), "ob-react-cli-"))
  try {
    const script = join(home, "ob-plugin")
    const source = readFileSync(join(import.meta.dir, "ob-plugin.sh"), "utf8")
    const builder = join(import.meta.dir, "../packages/plugin-build/src")
    writeFileSync(
      script,
      source
        .replaceAll("/opt/open-bot/react-new.js", builder + "/new.ts")
        .replaceAll("/opt/open-bot/react-build.js", builder + "/cli.ts")
        .replaceAll("/opt/open-bot/empty-bunfig.toml", home + "/empty.toml"),
    )
    writeFileSync(home + "/empty.toml", "")
    for (const cmd of ["gh", "curl"])
      writeFileSync(join(home, cmd), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    const run = (...args: string[]) =>
      Bun.spawnSync(["sh", script, ...args], {
        env: {
          PATH: home + ":" + process.env.PATH,
          HOME: home,
          OPEN_BOT_LLM_TOKEN: "fixture",
        },
      })
    for (const verb of ["new", "init"]) {
      const id = `default-${verb}`
      const result = run(verb, id)
      expect(result.exitCode).toBe(0)
      const root = join(home, "plugins-create", id)
      const manifest = JSON.parse(
        readFileSync(join(root, "open-bot.plugin.json"), "utf8"),
      )
      expect(manifest.dashboard.pages).toMatchObject({
        uiRuntime: "react-v1",
        ui: "ui/index.html",
      })
      expect(manifest.compatibility.minApiVersion).toBe("1.5.0")
      expect(manifest.dashboard.floating).toBeUndefined()
      expect(manifest.dashboard.modals).toBeUndefined()
      expect(readFileSync(join(root, "ui/main.tsx"), "utf8")).toContain(
        "@open-bot/plugin-react",
      )
      expect(run(verb, id, "--template", "plain").exitCode).toBe(2)
    }
    const guide = readFileSync(
      join(
        import.meta.dir,
        "../images/opencode/seed/skills/plugin-creator/react.md",
      ),
      "utf8",
    )
    const commands = Array.from(
      guide.matchAll(/\| `ob-plugin (new [^`\n]+)`([^\n]*)/g),
      ([, command = "", cells = ""]) => ({
        args: command.split(" "),
        routes: Array.from(cells.matchAll(/`(\/[^`]*?)`/g), ([, path]) => path),
      }),
    )
    expect(commands.map(({ args }) => args[3]).sort()).toEqual(
      templates.toSorted(),
    )
    for (const { args, routes } of commands) {
      const [, slug, , template] = args
      if (!slug || !template) throw Error("Incomplete React starter command")
      const result = run(...args)
      expect(result.exitCode).toBe(0)
      const dir = join(home, "plugins-create", slug)
      const manifest = JSON.parse(
        readFileSync(join(dir, "open-bot.plugin.json"), "utf8"),
      )
      expect(manifest.compatibility.minApiVersion).toBe("1.5.0")
      const { tabs, actions, modals, floating } = manifest.dashboard
      // The app tab defaults to /. A command-only FAB has no frame path.
      const paths = [
        ...tabs.map((tab: { path?: string }) => tab.path ?? "/"),
        ...[...(actions ?? []), ...(modals ?? []), ...(floating ?? [])]
          .map((item) => item.path)
          .filter(Boolean),
      ]
      expect(routes.sort()).toEqual(paths.sort())
      expect(manifest.dashboard.pages.uiRuntime).toBe("react-v1")
      expect(!!manifest.permissions?.modals).toBe(
        ["react-full", "react-fab"].includes(template),
      )
      if (template === "react-full") {
        writeFileSync(join(dir, "ui/main.tsx"), 'import "unknown-package"')
        const failure = run("validate", dir)
        expect(failure.exitCode).not.toBe(0)
        expect(failure.stderr.toString()).toContain("unsupported React import")
      }
    }
    expect(run("new", "demo", "--template", "react-missing").exitCode).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
