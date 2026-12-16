/** Public descriptions of app controls. Actions describe user gestures, never automation. */
export type PluginTourTarget = {
  page: string
  target: string
  purpose: string
  behavior: string
  action: "click" | "input" | "observe" | "select" | "toggle"
  risk: "none" | "write" | "sensitive" | "destructive"
  requires?: string[]
  keywords?: string[]
  example?: string
}

// Same app tab and simple path segments as plugin tour steps. No host routes.
const appPage = /^app:([a-z0-9][a-z0-9_-]{0,63})(?:\/[-a-zA-Z0-9_]+)*$/
// The frame bridge resolves the bare name "page" to document.body.
const targetName = /^(?!page$)[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value.trim().length > 0
}

function validName(value: unknown): value is string {
  return text(value, 128) && targetName.test(value)
}

function uniqueList(value: unknown, max: number, valid: (item: unknown) => boolean) {
  if (!Array.isArray(value) || value.length > max) return false
  for (const item of value) if (!valid(item)) return false
  return new Set(value).size === value.length
}

export function validTourTargets(value: unknown, appTabs: string[]): value is PluginTourTarget[] {
  if (!Array.isArray(value) || value.length > 64) return false
  const dependencies = new Map<string, string[]>()
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false
    if (!text(entry.page, 200)) return false
    const tab = appPage.exec(entry.page)?.[1]
    if (!tab || !appTabs.includes(tab)) return false
    if (!validName(entry.target) || dependencies.has(entry.target)) return false
    if (!text(entry.purpose, 200) || !text(entry.behavior, 500)) return false
    if (!["click", "input", "observe", "select", "toggle"].includes(entry.action)) return false
    if (!["none", "write", "sensitive", "destructive"].includes(entry.risk)) return false
    if (entry.requires !== undefined && !uniqueList(entry.requires, 8, validName)) return false
    if (entry.keywords !== undefined && !uniqueList(entry.keywords, 12, k => text(k, 48))) return false
    if (entry.example !== undefined && !text(entry.example, 200)) return false
    dependencies.set(entry.target, entry.requires ?? [])
  }

  // Resolve after collecting all names so forward references and shared prerequisites work.
  const visiting = new Set<string>()
  const resolved = new Set<string>()
  function visit(name: string): boolean {
    if (resolved.has(name)) return true
    const requires = dependencies.get(name)
    if (!requires || visiting.has(name)) return false
    visiting.add(name)
    if (!requires.every(visit)) return false
    visiting.delete(name)
    resolved.add(name)
    return true
  }
  for (const name of dependencies.keys()) if (!visit(name)) return false
  return true
}
