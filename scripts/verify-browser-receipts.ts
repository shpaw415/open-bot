// Explicit integration verifier; never runs against a user's live desktop.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
const name = `ob-nav-receipts-${crypto.randomUUID().slice(0, 8)}`
const image = process.env.OB_BROWSER_FIXTURE_IMAGE || "open-bot-opencode:local"
const sharing = process.argv.includes("--share")
const fixture = sharing
  ? "browser-share-fixture.ts"
  : process.argv.includes("--actions")
    ? "browser-actions-fixture.ts"
    : "browser-receipts-fixture.ts"
async function docker(...args: string[]) {
  const proc = Bun.spawn(["docker", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (code)
    throw new Error(
      `docker ${args[0]} failed (${code}): ${stderr.slice(0, 1000)}${stdout.slice(0, 1000)}`,
    )
  return stdout.trim()
}
try {
  await docker(
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "none",
    "--memory",
    "2g",
    "--cpus",
    "2",
    "--shm-size",
    "256m",
    "--security-opt",
    "apparmor=unconfined",
    "--cap-add",
    "SYS_ADMIN",
    "-e",
    "HOME=/home/agent",
    "--entrypoint",
    "sleep",
    image,
    "1800",
  )
  await docker(
    "exec",
    name,
    "mkdir",
    "-p",
    "/home/agent/.config/chromium",
    "/home/agent/.config/chromium-threads",
    "/home/agent/.open-bot",
    "/tmp/.X11-unix",
  )
  await docker("exec", name, "chown", "-R", "agent:agent", "/home/agent")
  await docker("cp", `scripts/${fixture}`, `${name}:/tmp/${fixture}`)
  if (sharing) {
    const { pluginShareFixture } = await import("./browser-plugin-share-fixture")
    const files = mkdtempSync(join(tmpdir(), "ob-viewer-"))
    try {
      for (const [page, html] of Object.entries(await pluginShareFixture())) {
        const path = join(files, page + ".html")
        await Bun.write(path, html)
        await docker("cp", path, name + ":/tmp/" + page + ".html")
      }
    } finally {
      rmSync(files, { recursive: true })
    }
    for (const [src, dest] of [
      ["apps/control/src/tab-stream.ts", "/tmp/tab-stream.ts"],
      ["images/opencode/seed/skills/desktop/tab-receiver.ts", "/tmp/tab-receiver.ts"],
      ["images/opencode/seed/skills/desktop/tab-share.js", "/tmp/tab-share.js"],
      ["images/opencode/screen-guard.sh", "/opt/open-bot/screen-guard.sh"],
      ["images/opencode/ob-tab-sweep.sh", "/usr/local/bin/ob-tab-sweep"],
      ["images/opencode/ob-vnc.sh", "/usr/local/bin/ob-vnc"],
    ])
      await docker("cp", src, `${name}:${dest}`)
    await docker(
      "exec",
      name,
      "chmod",
      "755",
      "/usr/local/bin/ob-tab-sweep",
      "/usr/local/bin/ob-vnc",
    )
  }
  await docker(
    "exec",
    name,
    "/opt/open-bot/screen-up.sh",
    "receipt-fixture",
    "2",
  )
  await docker(
    "exec",
    "-d",
    "-u",
    "agent",
    name,
    "bun",
    `/tmp/${fixture}`,
    "--serve",
  )
  // The browser is started in this offline container only; no provider keys,
  // control-plane token, desktop volume or host browser profile is mounted.
  for (let i = 0; ; i++) {
    try {
      await docker(
        "exec",
        name,
        "curl",
        "-fsS",
        "--max-time",
        "1",
        "http://127.0.0.1:9224/json/version",
      )
      break
    } catch (error) {
      if (i >= 30) throw error
      await Bun.sleep(200)
    }
  }
  if (!sharing)
    console.log(
      await docker(
        "exec",
        "-u",
        "agent",
        name,
        "bun",
        `/tmp/${fixture}`,
        "--baseline",
      ),
    )
  await docker(
    "exec",
    name,
    "sh",
    "-c",
    'pkill -f "^bun /opt/open-bot/nav/devtools[.]ts receipt-fixture$" || test "$?" -eq 1',
  )
  await docker("cp", "apps/control/src/nav/.", `${name}:/opt/open-bot/nav/`)
  for (const tool of ["chrome", "page"]) {
    await docker(
      "cp",
      `images/opencode/ob-${tool}.sh`,
      `${name}:/usr/local/bin/ob-${tool}`,
    )
    await docker("exec", name, "chmod", "755", `/usr/local/bin/ob-${tool}`)
  }
  console.log(
    await docker(
      "exec",
      "-u",
      "agent",
      name,
      "bun",
      `/tmp/${fixture}`,
      "--verify",
    ),
  )
} finally {
  await docker("rm", "-f", "-v", name).catch(() => {})
}
