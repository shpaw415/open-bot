import { expect, test } from "bun:test"
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  statSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {configurationIndex, validatePluginManifest} from "../packages/plugin-kit/src"
import { digest } from "../packages/plugin-build/src/runtime"
import { scaffold, templates } from "../packages/plugin-build/src/new"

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
        .replaceAll('/opt/open-bot/templates/$template/',home+'/templates/$template/')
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
    for(const [template,example] of Object.entries({"plain":"","theme":"","provider-http":"inference-provider","provider-agent":"inference-runtime","provider-adapter":"ai-connector"})){
      if(example)cpSync(join(import.meta.dir,"../examples",example),join(home,"templates",template),{recursive:true})
      expect(run("new","demo-"+template,"--template",template).exitCode).toBe(0)
      const dir=join(home,"plugins-create","demo-"+template)
      const manifest=JSON.parse(readFileSync(join(dir,"open-bot.plugin.json"),"utf8"))
      const result=validatePluginManifest(manifest)
      if(!result.ok)throw Error(template+JSON.stringify(result.issues))
      const guide = readFileSync(join(dir, "CONFIG.md"), "utf8")
      expect(guide).toContain(configurationIndex(manifest.configuration))
      if (template === "provider-http" || template === "provider-adapter") {
        expect(guide).toContain("protected owner card")
        expect(guide).toContain("Continue verification after approval")
        expect(guide).not.toMatch(/^(In |Open )\**Config → Providers/m)
      }
    }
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
      expect(manifest.compatibility.minApiVersion).toBe("1.13.0")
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
      expect(manifest.compatibility.minApiVersion).toBe("1.13.0")
      expect(validatePluginManifest(manifest).ok).toBe(true)
      expect(readFileSync(join(dir,"CONFIG.md"),"utf8")).toContain(configurationIndex(manifest.configuration))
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

test("ob-plugin test and validate accept server-only SQLite helpers and reject UI imports", () => {
  const home = mkdtempSync(join(tmpdir(), "ob-react-sqlite-"))
  try {
    const dir = join(home, "inventory")
    scaffold(
      dir,
      "react-dashboard",
      "inventory",
      "test",
      "test/inventory",
      "schema",
    )
    const path = join(dir, "open-bot.plugin.json")
    const manifest = JSON.parse(readFileSync(path, "utf8"))
    manifest.files.push({ name: "db.ts", source: "server/db.ts", exec: false })
    writeFileSync(path, JSON.stringify(manifest))
    writeFileSync(
      join(dir, "server/db.ts"),
      'import { Database } from "bun:sqlite"; export const db = new Database()',
    )
    const server = join(dir, "server/server.ts")
    writeFileSync(server, 'import "./db"\n' + readFileSync(server, "utf8"))
    const dev = join(import.meta.dir, "plugin-dev.ts")
    const script = join(home, "ob-plugin")
    writeFileSync(join(home, "empty.toml"), "")
    writeFileSync(join(home, "tsconfig.json"), "{}")
    writeFileSync(
      script,
      readFileSync(join(import.meta.dir, "ob-plugin.sh"), "utf8")
        .replaceAll(
          "/opt/open-bot/react-build.js",
          join(import.meta.dir, "../packages/plugin-build/src/cli.ts"),
        )
        .replaceAll("/opt/open-bot/plugin-dev.js", dev)
        .replaceAll("/opt/open-bot/empty-bunfig.toml", join(home, "empty.toml"))
        .replaceAll(
          "/opt/open-bot/plugin-server-tsconfig.json",
          join(home, "tsconfig.json"),
        ),
    )
    // Only the control-plane calls are simulated. Keep the frozen revision check.
    const approve = () => {
      const files = readdirSync(dir, { recursive: true })
        .filter((f) => statSync(join(dir, f)).isFile())
        .sort()
      const rows = files.map((f) => [
        f,
        digest(readFileSync(join(dir, f), "utf8")),
      ])
      const reply = JSON.stringify({
        approved: true,
        revision: digest(JSON.stringify(rows)),
        ok: true,
      })
      writeFileSync(join(home, "curl"), `#!/bin/sh\necho '${reply}'\n`, {
        mode: 0o755,
      })
    }
    const run = (cmd: string) =>
      Bun.spawnSync(["sh", script, cmd, dir], {
        env: {
          PATH: home + ":" + process.env.PATH,
          HOME: home,
          OPEN_BOT_LLM_TOKEN: "fixture",
        },
      })
    approve()
    for (const cmd of ["test", "validate"]) {
      const result = run(cmd)
      expect(result.exitCode, result.stderr.toString()).toBe(0)
    }
    writeFileSync(join(dir, "ui/main.tsx"), 'import "../server/db"')
    approve()
    for (const cmd of ["test", "validate"]) {
      const result = run(cmd)
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout.toString() + result.stderr.toString()).toContain(
        "unsupported React import bun:sqlite",
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
