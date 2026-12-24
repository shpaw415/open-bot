import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"

// Snapshot only the reviewed controller copy. Never fetch executable code
// from the assigned desktop or a browser-provided path.
export function fleetViewer(root: string) {
  function invalid(): never {
    throw new Error("Invalid desktop viewer")
  }
  if (!process.getuid || realpathSync.native(root) !== root) invalid()
  const uid = process.getuid()
  const files = new Map<string, Uint8Array>()
  let remaining = 4 * 1024 * 1024
  let entries = 256
  function visit(name: string, depth: number) {
    if (--entries < 0 || depth > 8) invalid()
    const path = join(root, name)
    const stat = lstatSync(path)
    if ((stat.uid !== uid && stat.uid !== 0) || stat.mode & 0o022) invalid()
    if (stat.isDirectory()) {
      const children = name ? readdirSync(path) : ["core", "vendor", "vnc.html"]
      for (const child of children) visit(join(name, child), depth + 1)
    } else {
      if (!stat.isFile() || stat.nlink !== 1) invalid()
      if (name !== "vnc.html" && !name.endsWith(".js")) return
      remaining -= stat.size
      if (remaining < 0) invalid()
      files.set(name, readFileSync(path))
    }
  }
  visit("", 0)
  if (!files.has("core/rfb.js") || !files.has("vnc.html")) invalid()
  return files
}
