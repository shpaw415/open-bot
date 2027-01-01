// Control invokes this fixed program as the desktop user. Never forward stderr,
// credentials, caller-provided executable names or a plugin's arbitrary stdout.
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
const digest = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex")
async function main() {
  const { id, expected, tool, action, message, fields, keys } = await Bun.stdin.json()
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(id)) throw Error()
  const path = homedir() + "/.config/open-bot/plugin-" + id + ".json"
  const current = () => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) return false
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw Error()
    return digest(JSON.stringify(JSON.parse(readFileSync(path, "utf8")))) === expected
  }
  if (!current()) return { code: "sync_pending" }
  if (action === "readback") return { ok: true }
  const binary = "/usr/local/bin/ob-plugin-" + id + "-config"
  if (
    !["verify", "inspect", "plan", "apply", "reset"].includes(action) ||
    !tool ||
    !lstatSync(binary).isFile() ||
    digest(readFileSync(binary)) !== tool
  )
    throw Error()
  const child = Bun.spawn(["/usr/bin/timeout", "-k", "1", "10", binary, action], {
    cwd: homedir(),
    env: { HOME: homedir(), PATH: "/usr/local/bin:/usr/bin:/bin", OPEN_BOT_PLUGIN_ID: id },
    stdin: new TextEncoder().encode(JSON.stringify(message) + "\n"),
    stdout: "pipe",
    stderr: "ignore",
  })
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const part of child.stdout) {
    size += part.length
    if (size > 16384) {
      child.kill(9)
      throw Error()
    }
    chunks.push(part)
  }
  if ((await child.exited) !== 0 || !current() || digest(readFileSync(binary)) !== tool)
    throw Error()
  const out = JSON.parse(Buffer.concat(chunks).toString())
  if (!out || typeof out !== "object" || Array.isArray(out)) throw Error()
  const values: Record<string, unknown> = {}
  for (const field of fields) {
    const v = out[field]
    if (
      !Object.hasOwn(out, field) ||
      !["boolean", "number", "string"].includes(typeof v) ||
      (typeof v === "string" && v.length > 64)
    )
      throw Error()
    values[field] = v
  }
  if (
    keys.length &&
    (!Array.isArray(out.configured) ||
      out.configured.length > keys.length ||
      new Set(out.configured).size !== out.configured.length ||
      out.configured.some((key: unknown) => !keys.includes(key)) ||
      typeof out.revision !== "string" ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(out.revision))
  )
    throw Error()
  const configured: string[] = keys.filter((k: string) => out.configured.includes(k))
  return {
    ok: true,
    values,
    configured,
    ...(action === "plan" && typeof out.changed === "boolean" ? { changed: out.changed } : {}),
    ...(keys.length ? { revision: out.revision } : {}),
  }
}
try {
  console.log(JSON.stringify(await main()))
} catch {
  console.log('{"code":"check_failed"}')
}
