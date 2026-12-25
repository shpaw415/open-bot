// Read-only preflight over operator-mounted, offline exports. Physical fencing
// and independent verification of each mount remain operator responsibilities.
import { lstatSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { checkFleetLedgers } from "../apps/control/src/backup-plugin-db"
import {
  fields,
  operatorFile,
  parseOperatorJson,
} from "../apps/control/src/nodes/operator-files"
import {
  type FleetRows,
  inspectFleetBackup,
} from "../packages/db/src/fleet-inventory"
import {
  PROJECT_SLUG_PATTERN,
  PROJECT_VOLUME_PREFIX,
  RESERVED_PROJECT_SLUGS,
  TEAM_DISPLAY_PREFIX,
} from "../packages/team-projects"
import {
  canonical,
  check,
  identity,
  inspectVolume,
  privateDirectory,
  storageMounts,
} from "./offline-storage"

type Desktop = {
  owner: string
  node: string
  generation: string | null
  revision: number | null
  home: string
  usrLocal: string
  personalMemory: string | null
}
export type Approval = {
  root: string
  nodes: { id: string; machine: string | null; policy: string | null }[]
  desktops: Desktop[]
  projects: { projectId: string; node: string; volume: string }[]
  managedMemory: string | null
  externalRecovery: string | null
}

function unique<T>(items: T[], key: (item: T) => string) {
  check(Array.isArray(items))
  const map = new Map<string, T>()
  for (const item of items) {
    const id = key(item)
    check(typeof id === "string" && id.length && !map.has(id))
    map.set(id, item)
  }
  return map
}

export function memoryMode(raw?: string) {
  if (raw === undefined) return "personal"
  const settings = parseOperatorJson(Buffer.from(raw)) as {
    mode: string
    sharedViking?: { enabled: boolean; deployment?: string }
  }
  check(settings.mode === "personal" || settings.mode === "team")
  const shared = settings.sharedViking
  if (shared === undefined) return "personal"
  check(typeof shared.enabled === "boolean")
  if (!shared.enabled || settings.mode === "personal") return "personal"
  check(shared.deployment === "external" || shared.deployment === "managed")
  return shared.deployment
}

export const sharedVolume = "ob-viking-team"
function requiredVolumes(rows: FleetRows, approval: Approval) {
  const claims = unique(approval.nodes, (n) => n.id)
  const lifecycle = unique(rows.pool, (n) => n.node)
  const hosts = new Map<string, string[]>()
  for (const node of rows.nodes) {
    const vm = lifecycle.get(node.id)
    if (vm?.phase === "removed") {
      check(node.draining)
      continue
    }
    check(
      /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(node.id) &&
        isDeepStrictEqual(claims.get(node.id), {
          id: node.id,
          machine: vm?.machine ?? null,
          policy: vm?.policy ?? null,
        }),
    )
    hosts.set(node.id, [])
  }
  check(hosts.size > 0 && hosts.size === claims.size)
  for (const vm of rows.pool)
    check(
      vm.phase === "removed" ||
        (vm.phase === "ready" &&
          !!vm.machine &&
          !!vm.policy &&
          hosts.has(vm.node)),
    )
  const volumes = new Set<string>()
  function requireVolume(node: string, volume: string) {
    const list = hosts.get(node)
    check(
      list &&
        typeof volume === "string" &&
        /^[a-zA-Z0-9][a-zA-Z0-9:._-]{0,127}$/.test(volume) &&
        !volume.startsWith(TEAM_DISPLAY_PREFIX) &&
        !volumes.has(volume),
    )
    volumes.add(volume)
    list.push(volume)
  }
  const mode = memoryMode(rows.team)
  if (mode === "external")
    check(
      typeof approval.externalRecovery === "string" &&
        /^[a-f0-9]{64}$/.test(approval.externalRecovery),
    )
  else check(approval.externalRecovery === null)
  // A retained managed index can still exist after a change of memory mode.
  if (approval.managedMemory !== null)
    requireVolume(approval.managedMemory, sharedVolume)
  else check(mode !== "managed")
  const projects = unique(approval.projects, (p) => p.projectId)
  check(rows.projects.length === projects.size)
  for (const { projectId, slug } of rows.projects) {
    const project = projects.get(projectId)
    check(
      project &&
        PROJECT_SLUG_PATTERN.test(slug) &&
        !RESERVED_PROJECT_SLUGS.has(slug) &&
        project.volume === PROJECT_VOLUME_PREFIX + slug,
    )
    fields(project, ["projectId", "node", "volume"])
    requireVolume(project.node, project.volume)
  }
  const desktops = unique(approval.desktops, (d) => d.owner)
  const assigned = unique(rows.assignments, (d) => d.owner)
  const moves = unique(rows.moves, (m) => m.generation)
  check(rows.moves.every((m) => m.state === "committed"))
  check(rows.owners.length === desktops.size)
  for (const { owner } of rows.owners) {
    const d = desktops.get(owner)
    check(d)
    fields(d, [
      "owner",
      "node",
      "generation",
      "revision",
      "home",
      "usrLocal",
      "personalMemory",
    ])
    const row = assigned.get(owner)
    const ids = [d.home, d.usrLocal]
    if (d.personalMemory !== null) ids.push(d.personalMemory)
    else check(mode !== "personal")
    for (const id of ids) {
      requireVolume(d.node, id)
      check(id !== sharedVolume && !id.startsWith(PROJECT_VOLUME_PREFIX))
    }
    if (!row) {
      check(d.generation === null && d.revision === null)
      continue
    }
    assigned.delete(owner)
    check(
      row.kind === "desktop" &&
        row.workload === owner &&
        row.node === d.node &&
        row.generation === d.generation &&
        row.revision === d.revision &&
        row.desired === row.observed &&
        (row.desired === "stopped" || row.desired === "sleeping") &&
        isDeepStrictEqual(row.volumes, ids.sort()),
    )
    const move = moves.get(row.generation)
    if (move) check(move.owner === owner && move.destination === d.node)
    for (const roles of [move, row.teamStorage])
      if (roles) {
        check(
          roles.home === d.home &&
            roles.usrLocal === d.usrLocal &&
            roles.personalMemory === d.personalMemory,
        )
      }
    if (row.teamStorage) {
      check(row.teamStorage.memoryMode === mode)
      for (const p of row.teamStorage.projects) {
        const project = projects.get(p.projectId)
        check(
          project && project.node === row.node && project.volume === p.volume,
        )
      }
    }
  }
  // Includes service holds, unrecognized workloads and orphaned desktops.
  check(assigned.size === 0)
  return { hosts, count: volumes.size, mode }
}

export function checkFleetSources(
  args: string[],
  options?: {
    exclude?: string[]
    observe?: (path: string, file: ReturnType<typeof canonical>) => void
    recoveredRoot?: string
  },
) {
  const [action, database, path] = args
  check(
    process.platform === "linux" && args.length === 3 && action === "--check",
  )
  const db = canonical(database)
  const file = canonical(path)
  check(db.isFile() && file.isFile() && db.nlink === 1n && file.nlink === 1n)
  const input = operatorFile(path)
  fields(input.value, [
    "root",
    "nodes",
    "desktops",
    "projects",
    "managedMemory",
    "externalRecovery",
  ])
  const approval = input.value as Approval
  // A clean recovery host has its own volume root. Keep the independent
  // approval byte-for-byte intact, including near the operator file limit.
  const root = options?.recoveredRoot ?? approval.root
  const base = privateDirectory(root)
  const control = dirname(database)
  const plugins = join(control, "plugin-db")
  check(
    !path.startsWith(`${root}/`) &&
      !database.startsWith(`${root}/`) &&
      !root.startsWith(`${control}/`),
  )
  return inspectFleetBackup(database, (rows) => {
    const { hosts, count, mode } = requiredVolumes(rows, approval)
    const excluded = new Set([
      ...(options?.exclude ?? []),
      identity(file),
      identity(db),
      identity(canonical(control)),
    ])
    // A bind mount can alias a private ledger directory without changing the
    // file's hard link count. Keep control storage out of every volume scan.
    function excludeTree(dir: string) {
      const stat = lstatSync(dir, { bigint: true, throwIfNoEntry: false })
      if (!stat) return
      const key = identity(stat)
      check(!excluded.has(key))
      excluded.add(key)
      if (stat.isDirectory())
        for (const child of readdirSync(dir)) excludeTree(join(dir, child))
    }
    for (const dir of [
      plugins,
      join(control, "media-vault"),
      join(control, "workspace-media"),
      join(control, "protected-v1"),
      join(control, "private-keys"),
    ])
      excludeTree(dir)
    check(!excluded.has(base))
    const paths = [root, control, path]
    const mounted = storageMounts(paths)
    const roots = new Map<string, string>()
    function directory(dir: string, children: string[]) {
      options?.observe?.(dir, canonical(dir))
      const key = privateDirectory(dir)
      check(!excluded.has(key))
      excluded.add(key)
      roots.set(dir, key)
      check(isDeepStrictEqual(readdirSync(dir).sort(), children.sort()))
    }
    directory(root, [...hosts.keys()])
    for (const [node, ids] of hosts) {
      const dir = join(root, node)
      directory(dir, ids)
      for (const id of ids) {
        const volume = join(dir, id)
        check(!mounted.some(({ path }) => path.startsWith(`${volume}/`)))
        roots.set(volume, identity(canonical(volume)))
        inspectVolume(volume, excluded, options?.observe)
      }
    }
    const ledgers = checkFleetLedgers(rows.ledgers, plugins)
    check(
      input.current() &&
        canonical(database).nlink === 1n &&
        identity(canonical(database)) === identity(db) &&
        isDeepStrictEqual(storageMounts(paths), mounted),
    )
    for (const [dir, key] of roots) check(identity(canonical(dir)) === key)
    return {
      ok: true,
      nodes: hosts.size,
      desktops: rows.owners.length,
      projects: rows.projects.length,
      volumes: count,
      ledgers,
      externalMemory: mode === "external",
    }
  })
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(checkFleetSources(process.argv.slice(2))))
  } catch {
    console.log(
      JSON.stringify({ ok: false, error: "fleet inventory unavailable" }),
    )
    process.exitCode = 2
  }
}
