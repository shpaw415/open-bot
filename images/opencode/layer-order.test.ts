import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

// As the shell reads it: line continuations joined.
const joined = readFileSync(
  join(import.meta.dir, "Dockerfile"),
  "utf8",
).replace(/\\\n\s*/g, " ")
const lines = joined
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith("#"))
const first = (text: string) => lines.findIndex((line) => line.includes(text))
const last = (predicate: (line: string) => boolean) =>
  lines.findLastIndex(predicate)

// Most commits change a seed skill, an ob-*.sh script, nav/ or cli-bridge/,
// all copied near the end of this Dockerfile. What sits below those copies
// re-runs each time, so only small steps may.
describe("desktop image layer order", () => {
  for (const [name, pkg, prefix] of [
    ["claude", "@anthropic-ai/claude-code", "/opt/claude-code"],
    ["codex", "@openai/codex", "/opt/codex"],
  ]) {
    test(`${name} publishes only a working launcher before the volume snapshot`, () => {
      const install = first(pkg)
      expect(install).toBeGreaterThan(-1)
      expect(install).toBeLessThan(
        first("cp -a /usr/local /opt/image-usr-local"),
      )
      const command = lines[install]
      const mount = "RUN --mount=type=tmpfs,target=/home/agent "
      expect(command).toStartWith(mount)
      // Exercise the Dockerfile's actual shell branching without downloading
      // packages, changing user or writing to /opt on the test machine.
      const run = (fail: string) => {
        const result = Bun.spawnSync(
          [
            "/bin/sh",
            "-c",
            `chown() { echo "chown $*"; }
             npm() { echo "npm $*"; [ "$FAIL" != npm ]; }
             su() { echo "su $*"; [ "$FAIL" != version ]; }
             ln() { echo "ln $*"; }
             rm() { echo "rm $*"; }
             ${command.slice(mount.length)}`,
          ],
          { env: { PATH: "/nonexistent", FAIL: fail } },
        )
        expect(result.exitCode).toBe(0)
        return result.stdout.toString()
      }
      const bin = `${prefix}/bin/${name}`
      const ok = run("")
      expect(ok).toContain("chown agent:agent /home/agent")
      expect(ok).toContain(`npm install -g --prefix ${prefix} ${pkg}`)
      expect(ok).toContain(`su -s /bin/sh agent -c ${bin} --version`)
      expect(ok).toContain(`ln -s ${bin} /usr/local/bin/${name}`)
      expect(ok).not.toContain("rm ")
      for (const failure of ["npm", "version"]) {
        const output = run(failure)
        expect(output).not.toContain("ln ")
        // An older persistent link must not resolve to a partial download.
        expect(output).toContain(`rm -rf ${prefix}`)
      }
    })
  }

  test("the /usr/local snapshot is taken once, with the downloads", () => {
    const copies = lines.filter((line) =>
      line.includes("cp -a /usr/local /opt/image-usr-local"),
    )
    expect(copies).toHaveLength(1)
    expect(first("cp -a /usr/local /opt/image-usr-local")).toBeGreaterThan(
      last((line) => line.includes("/tmp/agy-install.sh")),
    )
    expect(first("cp -a /usr/local /opt/image-usr-local")).toBeLessThan(
      first("COPY images/opencode/gpio-3d"),
    )
  })

  test("the snapshot is synced, not rewritten, after the last CLI copy", () => {
    const sync = first("rsync -aHAX --delete /usr/local/ /opt/image-usr-local/")
    expect(sync).toBeGreaterThan(-1)
    const lastCopyInto = (file: string) =>
      last(
        (line) =>
          line.startsWith("COPY ") && line.includes(`/usr/local/bin/${file}`),
      )
    expect(sync).toBeGreaterThan(lastCopyInto("ob-tab-sweep"))
    expect(sync).toBeGreaterThan(lastCopyInto("agy"))
    // Anything after the sync that wrote under /usr/local would leave the
    // snapshot behind what the desktop boots with. The sync sits in the last
    // RUN: no instruction after it may touch that tree.
    const lastWriting = last(
      (line) => /^(RUN|COPY|ADD) /.test(line) && line.includes("/usr/local"),
    )
    expect(lines[sync]).toBe(lines[lastWriting])
  })

  test("the sync mirrors the tree with the attributes the boot restore uses", () => {
    const entrypoint = readFileSync(
      join(import.meta.dir, "entrypoint.sh"),
      "utf8",
    )
    const restore = entrypoint.match(/\/usr\/bin\/rsync +(-[\w-]+) +/)?.[1]
    const syncLine = lines[first("/usr/local/ /opt/image-usr-local/")]
    const sync = syncLine.match(/rsync +(-[\w-]+) +/)?.[1]
    // -HAX: hard links, ACLs and xattrs survive the snapshot the way they
    // survive the restore into the desktop's persistent volume.
    expect(restore).toBe("-aHAX")
    expect(sync).toBe("-aHAX")
    expect(syncLine).toContain("--delete")
  })
  test("the pinned npm installs sit with the downloads, not behind the copies", () => {
    const typescript = first("typescript@5.9.2 @types/bun@1.5.0")
    const viking = first("@openviking/opencode-plugin@")
    expect(typescript).toBeGreaterThan(-1)
    expect(viking).toBeGreaterThan(-1)
    for (const install of [typescript, viking]) {
      expect(install).toBeLessThan(first("COPY images/opencode/gpio-3d"))
      expect(install).toBeGreaterThan(first("node-v26.10.0-linux"))
    }
  })
})
