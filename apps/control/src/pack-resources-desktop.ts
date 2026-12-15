import { createHash } from "node:crypto"
import type { Db } from "@open-bot/db"
import { restartOpencode } from "./docker"
import { names } from "./env"
import { type McpEntry, withDefaultMcpPath } from "./mcp"
import type { ResourcePack } from "./pack-resources"
import { sh } from "./shell"
import { skillFileContent } from "./viking-skills"

export function namespace(...parts: string[]) {
  return (
    "pack-" +
    createHash("sha256")
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 20)
  )
}

type Inventory = {
  files: string[]
  servers: string[]
  instructions: string[]
  pending?: boolean
}
export function desktopPlan(packs: ResourcePack[]) {
  const files: Record<string, string> = {}
  const templates: Record<string, string> = {}
  const servers: Record<string, McpEntry> = {}
  const instructions: string[] = []
  for (const p of packs) {
    const prefix = namespace(p.id)
    const r = p.resources
    for (const skill of r.skills ?? []) {
      const name = `${prefix}-${skill.name}`
      files[`.config/opencode/skills/${name}/SKILL.md`] = skillFileContent({
        ...skill,
        name,
        description: JSON.stringify(skill.description),
      })
    }
    if (r.agentsMd) {
      const path = `.config/open-bot/team-packs/${prefix}.md`
      files[path] = r.agentsMd
      instructions.push(path)
    }
    for (const [name, value] of Object.entries(r.mcp ?? {}))
      servers[`${prefix}-${name}`] = value
    for (const doc of r.documents ?? []) {
      if (doc.mode === "knowledge") continue
      const copy = doc.mode === "template"
      const path = `workspace/Team/${prefix}/${copy ? "Templates" : "Managed"}/${doc.name}`
      if (copy) templates[path] = doc.content
      else files[path] = doc.content
    }
  }
  return {
    files,
    templates,
    servers: withDefaultMcpPath(servers),
    instructions,
  }
}

// One bounded, unprivileged exec. Keep payloads off argv, avoid jq's argv
// ceiling, compare actual disk state on every wake, and replace atomically.
export const reconcileScript = String.raw`
import json, os, sys, tempfile
from pathlib import Path
home=Path(os.environ['HOME'])
data=json.load(sys.stdin)
old=data['old']
reload=old.get('pending',False)
def target(name):
    p=home/name
    if not p.is_relative_to(home) or '..' in p.parts or p.resolve()!=p:
        raise ValueError('unsafe path')
    return p
def write(p,body,mode):
    p.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=p.parent,delete=False) as f:
        f.write(body.encode())
        os.fchmod(f.fileno(),mode)
    os.replace(f.name,p)
# Reject collisions before any mutation. A refused path must never become
# managed merely because the caller recorded a write-ahead inventory.
for name in data['files']:
    if name not in old['files'] and target(name).exists(): sys.exit(3)
if data['servers'] or data['instructions']:
    current=json.loads(target('.config/opencode/opencode.json').read_bytes())
    if (set(data['servers'])-set(old['servers'])) & set(current.get('mcp',{})): sys.exit(3)
    added=set(data['instructions'])-set(old['instructions'])
    if {str(target(n)) for n in added} & set(current.get('instructions',[])): sys.exit(3)
for name in old['files']:
    if name not in data['files']:
        p=target(name)
        if p.exists():
            p.unlink()
            reload |= name.startswith('.config/')
for name,body in data['files'].items():
    p=target(name)
    if not p.exists() or p.read_bytes()!=body.encode():
        if p.exists() and name not in old['files']: raise ValueError('file collision')
        write(p,body,0o444)
        reload |= name.startswith('.config/')
for name,body in data['templates'].items():
    p=target(name)
    if not p.exists(): write(p,body,0o600)
if old['servers'] or old['instructions'] or data['servers'] or data['instructions']:
    p=target('.config/opencode/opencode.json')
    original=p.read_bytes()
    config=json.loads(original)
    if old['servers'] or data['servers']:
        servers=config.setdefault('mcp',{})
        for key in old['servers']: servers.pop(key,None)
        if servers.keys() & data['servers'].keys(): raise ValueError('MCP collision')
        servers.update(data['servers'])
    if old['instructions'] or data['instructions']:
        remove={str(target(n)) for n in old['instructions']+data['instructions']}
        config['instructions']=[n for n in config.get('instructions',[]) if n not in remove]+[str(target(n)) for n in data['instructions']]
    if config!=json.loads(original):
        if p.read_bytes()!=original: raise ValueError('concurrent config edit')
        write(p,json.dumps(config),0o600)
        reload=True
print('reload' if reload else 'ok')
`

export async function deployResources(
  db: Db,
  userId: string,
  packs: ResourcePack[],
) {
  const key = `pack_desktop:${userId}`
  const old: Inventory = JSON.parse(
    db.getSetting(key) ?? '{"files":[],"servers":[],"instructions":[]}',
  )
  const plan = desktopPlan(packs)
  const next: Inventory = {
    files: Object.keys(plan.files),
    servers: Object.keys(plan.servers),
    instructions: plan.instructions,
  }
  if (
    !old.pending &&
    !old.files.length &&
    !old.servers.length &&
    !next.files.length &&
    !next.servers.length &&
    !Object.keys(plan.templates).length
  )
    return
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])]
  const pending = {
    files: union(old.files, next.files),
    servers: union(old.servers, next.servers),
    instructions: union(old.instructions, next.instructions),
    pending: true,
  }
  db.setSetting(key, JSON.stringify(pending))
  const result = await sh(
    [
      "docker",
      "exec",
      "-i",
      "-u",
      "agent",
      "-e",
      "HOME=/home/agent",
      names(userId).opencode,
      "python3",
      "-c",
      reconcileScript,
    ],
    JSON.stringify({ ...plan, old }),
    30000,
  )
  if (result.code === 3) {
    db.setSetting(key, JSON.stringify(old))
    throw Error("Team pack path or server name already in use")
  }
  if (result.code !== 0)
    throw Error(
      "Team pack file or MCP sync failed; check desktop availability, paths and config",
    )
  if (result.stdout.trim() === "reload") await restartOpencode(userId, { db })
  db.setSetting(key, JSON.stringify(next))
}
