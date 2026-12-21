import type { Db, User } from "@open-bot/db"
import type { EventHub } from "./events"
import { HttpError } from "./http-error"
import { drainKnowledge, knowledge, queueKnowledge } from "./pack-knowledge"
import {
  importSnapshot,
  movedPin,
  packReleases,
  prepareSnapshotPlugin,
  resolveSnapshotPreview,
  type SnapshotPreview,
  validatePackPlugin,
  validatePackPluginSettings,
} from "./pack-plugins"
import { validatePackResources } from "./pack-resources"
import {
  acceptsPack,
  audience,
  type Catalog,
  catalog,
  catalogKey,
  type Definition,
  type Pack,
} from "./pack-state"
import { receipt, reconcile } from "./pack-sync"
import { sha256 } from "./passwords"
import {
  listPersonas,
  parseMcpList,
  parsePersonaInput,
  parseSkillList,
} from "./personas"
import { teamMode } from "./team"

function check(
  ok: unknown,
  message = "Invalid pack input",
  status = 400,
): asserts ok {
  if (!ok) throw new HttpError(status, message, "team_pack")
}
function permit(ok: unknown) {
  check(ok, "Not authorized", 403)
}
function ids(value: unknown, allowed?: string[]) {
  check(
    Array.isArray(value) &&
      value.every(
        (s) => typeof s === "string" && (!allowed || allowed.includes(s)),
      ),
    "Invalid selection",
  )
  return [...new Set<string>(value)]
}
function label(name: unknown) {
  check(
    typeof name === "string" && name.trim() && name.length <= 80,
    "Expected a name (1–80 characters)",
  )
  return name.trim()
}
function definition(db: Db, d: Partial<Definition>): Definition {
  const name = label(d.name)
  const { priority = 0, description = "", plugins = [], personas = [] } = d
  check(
    Number.isSafeInteger(priority) &&
      typeof description === "string" &&
      description.length <= 1000,
  )
  check(Array.isArray(plugins) && Array.isArray(personas))
  for (const p of plugins) validatePackPlugin(db, p)
  const seen = new Set<string>()
  return {
    name,
    description,
    priority,
    essential: d.essential === true,
    allowCopies: d.allowCopies === true,
    allowAdditions: d.allowAdditions === true,
    dependencies: ids(d.dependencies ?? []),
    resources: validatePackResources(db, d.resources ?? {}),
    plugins: plugins.map(
      ({
        id,
        version,
        scope,
        groupId,
        snapshot,
        settings,
        dependencyOverrides,
      }) => ({
        ...(dependencyOverrides && { dependencyOverrides }),
        settings,
        id,
        version,
        scope,
        groupId,
        snapshot,
      }),
    ),
    personas: personas.map((item) => {
      const parsed = parsePersonaInput(item.name, item.instruction)
      if ("error" in parsed) throw new HttpError(400, parsed.error, "persona")
      const skills = parseSkillList(item.skills ?? null),
        mcp = parseMcpList(item.mcp ?? null)
      check(!("error" in skills) && !("error" in mcp), "Invalid scope")
      const id = item.id ?? crypto.randomUUID()
      check(
        typeof id === "string" &&
          /^[a-z0-9_-]{1,80}$/.test(id) &&
          !seen.has(id),
        "Invalid or repeated persona ID",
      )
      seen.add(id)
      return {
        ...parsed,
        id,
        ...skills,
        ...mcp,
        skillsNone: item.skillsNone === true,
        mcpNone: item.mcpNone === true,
      }
    }),
  }
}
function validateGraph(c: Catalog) {
  const done = new Set<string>(),
    path = new Set<string>()
  function visit(id: string) {
    if (done.has(id)) return
    const p = c.packs.find((a) => a.id === id)
    check(p && !path.has(id), "Missing or circular dependency")
    path.add(id)
    for (const content of [
      p.draft,
      p.history[p.live - 1]?.content,
      p.trial ? p.history.at(-1)?.content : null,
    ])
      for (const child of content?.dependencies ?? []) visit(child)
    path.delete(id)
    done.add(id)
  }
  for (const p of c.packs) visit(p.id)
}
function audit(db: Db) {
  return JSON.parse(db.getSetting("pack_audit") ?? "[]") as {
    actor: string
    at: number
    op: string
    id: string
    origin: string
    // What an update moved, for the activity view: the plugin and its releases.
    detail?: string
  }[]
}
// What the marketplace offers the plugins of a pack, for the editors who may
// move it: each plugin of the draft with the releases a pack may pin
// (`packReleases`), or as the frozen local snapshot it is — refreshed from the
// administrator's desktop, not from the marketplace. A listing that cannot be
// read is named on its plugin and leaves the others readable.
async function releasesView(
  db: Db,
  c: Catalog,
  u: User,
  id: string,
  agent: boolean,
) {
  const p = c.packs.find((p) => p.id === id)
  // The draft is an editor's to read; this is read off it.
  check(
    p &&
      (u.role === "admin" ||
        (!agent && (p.managers.includes(u.id) || p.editors.includes(u.id)))),
    "Unknown pack",
    404,
  )
  if (!p) throw Error("unreachable")
  const plugins: Record<string, unknown>[] = []
  for (const { id: plugin, version, snapshot } of p.draft.plugins) {
    if (snapshot !== undefined)
      plugins.push({ id: plugin, current: version, frozen: true })
    else
      try {
        plugins.push({
          id: plugin,
          current: version,
          ...(await packReleases(db, plugin)),
        })
      } catch (e) {
        plugins.push({
          id: plugin,
          current: version,
          error: e instanceof HttpError ? e.message : "Marketplace unreachable",
        })
      }
  }
  return { id, plugins }
}
function view(db: Db, c: Catalog, u: User, agent: boolean) {
  const admin = u.role === "admin",
    me = u.id
  const { direct, packs } = audience(db, c, me)
  const users =
    admin || (!agent && c.packs.some((p) => p.managers.includes(me)))
      ? db.listUsers().map(({ id, email }) => ({
          id,
          email,
          sync: admin ? receipt(db, id) : undefined,
        }))
      : []
  // Count each account once, including overlapping group/project assignments.
  // Only managers receive aggregates, never the underlying memberships.
  const reach = new Map<
    string,
    {
      direct: number
      active: number
      inherited: number
      trials: Record<string, number>
      eligibleTrials: Record<string, number>
    }
  >()
  for (const p of c.packs)
    if (!agent && (admin || p.managers.includes(me)))
      reach.set(p.id, {
        direct: 0,
        active: 0,
        inherited: 0,
        trials: {},
        eligibleTrials: {},
      })
  if (reach.size)
    for (const { id } of users) {
      if (db.userById(id)?.disabled) continue
      const resolved = audience(db, c, id)
      const assigned = new Map(resolved.direct.map((p) => [p.id, p]))
      const active = new Set(resolved.packs.map((p) => p.id))
      const groups = admin ? c.groups.filter((g) => g.members.includes(id)) : []
      for (const [key, count] of reach) {
        if (assigned.has(key)) count.direct++
        if (active.has(key)) {
          count.active++
          if (!assigned.has(key)) count.inherited++
        }
        if (assigned.has(key) || active.has(key))
          for (const g of groups) {
            count.eligibleTrials[g.id] = (count.eligibleTrials[g.id] ?? 0) + 1
            const directPack = assigned.get(key)
            if (active.has(key) || (directPack && acceptsPack(directPack, id)))
              count.trials[g.id] = (count.trials[g.id] ?? 0) + 1
          }
      }
    }
  return {
    admin,
    me,
    version: c.version,
    canCreate: admin || (!agent && c.creators.includes(me)),
    creators: admin ? c.creators : undefined,
    users,
    sync: receipt(db, me),
    groups: admin
      ? c.groups
      : users.length
        ? c.groups.map((g) => ({ ...g, members: [] }))
        : [],
    audit: admin ? audit(db) : [],
    projects:
      admin || users.length
        ? db.listVikingProjects().map(({ id, name }) => ({ id, name }))
        : [],
    sources: admin
      ? {
          personas: listPersonas(db, me)
            .filter(
              (x) =>
                !x.plugin &&
                !x.builtin &&
                !db.getSetting(`pack_owner:${me}:${x.id}`),
            )
            .map(({ id, name }) => ({ id, name })),
          plugins: db.installedPlugins(me).map((x) => x.pluginId),
        }
      : undefined,
    packs: c.packs
      .map((p) => {
        const manager = admin || (!agent && p.managers.includes(me)),
          editor = manager || (!agent && p.editors.includes(me))
        const current = packs.find((x) => x.id === p.id),
          published = current ?? p.history[p.live - 1]?.content
        const offered = direct.includes(p) && !!published
        if (!editor && !current && !offered && !(p.discoverable && published))
          return null
        const content = editor ? p.draft : published
        if (!content) return null
        return {
          id: p.id,
          name: content.name,
          description: content.description,
          active: !!current,
          chosen: offered && acceptsPack(p, me),
          knowledge: manager ? knowledge(db, p.id) : undefined,
          offered,
          requested: p.requests.includes(me),
          mode: p.mode,
          revision: current?.revision ?? p.live,
          live: manager ? p.live : undefined,
          reach: reach.get(p.id),
          manager,
          editor,
          items:
            current || offered
              ? {
                  personas: published?.personas.map((x) => x.name),
                  plugins: published?.plugins.map(({ id, scope }) => ({
                    id,
                    scope: scope ?? "personal",
                  })),
                  databases: published?.resources?.databases?.map(
                    ({ id, name, description, scope, groupId, plugins, schema }) => ({
                      id,
                      name: name ?? id,
                      description: description ?? "",
                      scope: scope ?? "pack",
                      ...(scope === "group" && groupId ? { groupId } : {}),
                      ...(plugins ? { plugins } : {}),
                      tables: schema.tables.map((t) => t.name),
                    }),
                  ),
                  resources: Object.keys(published?.resources ?? {}),
                }
              : undefined,
          draft: editor ? p.draft : undefined,
          policy: manager
            ? {
                targets: p.targets,
                requests: p.requests,
                auto: p.auto,
                discoverable: p.discoverable,
                inherit: p.inherit,
                editors: p.editors,
                managers: p.managers,
                trial: p.trial,
              }
            : undefined,
          history: manager ? p.history : undefined,
        }
      })
      .filter(Boolean),
  }
}

type Change = Partial<Pack> & {
  draftOnly?: boolean
  snapshots?: Record<string, string>
  approval?: string
  preview?: boolean
  op: string
  version: number
  name: string
  members: string[]
  enabled: boolean
  revision: number
  source: string | { path: string }
  userId: string
  // `update`: the pack plugin to move, and the release to move it to — a
  // stable version, or "latest" for the newest the marketplace approves.
  plugin: string
  target: string
  // `update`: publish the moved pin at once, as `publish` would.
  publish: boolean
}
export async function handlePacks(
  req: Request,
  db: Db,
  user: User,
  agent = false,
  hub?: EventHub,
) {
  try {
    if (req.method === "POST")
      permit(
        req.headers.get("sec-fetch-site") !== "cross-site" &&
          req.headers.get("content-type")?.split(";")[0] === "application/json",
      )
    let b: Change | null = null
    if (req.method === "POST") {
      try {
        b = (await req.json()) as Change
      } catch {
        throw new HttpError(
          400,
          'Invalid or empty JSON request body (expected a JSON object with "op" and numeric catalog "version")',
          "invalid_json",
        )
      }
    }
    const u = db.userById(user.id)
    check(
      u && !u.disabled && teamMode(db) === "team",
      "Team mode required",
      403,
    )
    const me = u.id,
      admin = u.role === "admin",
      c = catalog(db)
    if (req.method === "GET") {
      const releases = new URL(req.url).searchParams.get("releases")
      return releases
        ? Response.json(await releasesView(db, c, u, releases, agent), {
            headers: { "cache-control": "no-store" },
          })
        : Response.json(view(db, c, u, agent))
    }
    permit(!agent || admin)
    check(
      b && typeof b === "object" && !Array.isArray(b) && typeof b.op === "string",
      'Missing required field "op"',
    )
    if (typeof b.version !== "number" || !Number.isInteger(b.version))
      throw new HttpError(
        400,
        'Missing or invalid required catalog "version" field (read the current catalog version from ob-pack list or status)',
        "missing_version",
      )
    check(
      b.version === c.version,
      "Packs changed. Refresh before editing.",
      409,
    )
    const people = db.listUsers().map((x) => x.id)
    const groups = c.groups.map((g) => g.id)
    const { op } = b
    let id = b.id ?? crypto.randomUUID()
    const p = c.packs.find((p) => p.id === id)
    const previousLive = p?.live
    const manager = admin || p?.managers.includes(me)
    const editor = manager || p?.editors.includes(me)
    if (op === "export") {
      permit(admin)
      check(p)
      const snapshots: Record<string, string> = {}
      for (const pin of p.draft.plugins)
        if (pin.snapshot) {
          validatePackPlugin(db, pin)
          snapshots[pin.snapshot] =
            db.getSetting(`pack_snapshot:${pin.snapshot}`) ?? ""
        }
      return Response.json(
        { format: "team-pack-v1", draft: p.draft, snapshots },
        { headers: { "cache-control": "no-store" } },
      )
    }
    let snapshotPreview: SnapshotPreview | null = null
    if (op === "snapshot" && (!agent || b.preview || Boolean(b.approval))) {
      permit(admin)
      check(p, "Unknown pack", 404)
      snapshotPreview = await resolveSnapshotPreview(db, me, b.source, agent)
    }
    // The release the update moves the pin to is resolved before anything is
    // written, so a refusal names the release and the agent's confirmation
    // carries the exact version; the marketplace is asked once.
    let moved: Awaited<ReturnType<typeof movedPin>> | null = null
    if (op === "update" && (!agent || b.preview || Boolean(b.approval))) {
      permit(admin)
      check(p, "Unknown pack", 404)
      moved = await movedPin(db, p.draft.plugins, b.plugin, b.target)
    }
    if (
      agent &&
      ([
        "create",
        "import",
        "save",
        "snapshot",
        "update",
        "publish",
        "rollback",
        "promote",
        "assign",
        "delete",
        "creators",
        "group",
        "transfer",
      ].includes(op) ||
        p?.auto)
    ) {
      const { approval, preview, ...change } = b
      const draft = b.draft
      const effective =
        op === "rollback"
          ? p?.history[b.revision - 1]?.content
          : op === "promote"
            ? p?.history.at(-1)?.content
            : ((op === "save" ||
                op === "publish" ||
                op === "create" ||
                op === "import") &&
                draft) ||
              p?.draft
      const overrides = (effective?.plugins ?? []).flatMap((x) =>
        Object.entries(x.dependencyOverrides ?? {}).map(
          ([dep, v]) => `Override ${x.id}@${x.version} → ${dep}@${v}`,
        ),
      )
      const sourceSummary =
        op === "snapshot" && snapshotPreview
          ? snapshotPreview.kind === "checkout"
            ? `${snapshotPreview.id}@${snapshotPreview.version} (${snapshotPreview.path} @ ${snapshotPreview.revision?.slice(0, 12)})`
            : `${snapshotPreview.id}@${snapshotPreview.version}`
          : typeof b.source === "string"
            ? b.source
            : ""
      const summary = [
        draft?.name ?? p?.draft.name ?? b.name ?? "team",
        ...overrides,
        ...(op === "snapshot" || op === "transfer" ? [sourceSummary] : []),
        ...(moved
          ? [
              `${moved.pin.id}: ${moved.previous.version} → ${moved.pin.version}${b.publish === true ? " · publish" : ""}`,
            ]
          : []),
        ...(draft || op === "create" || op === "import"
          ? [
              `Personas: ${draft?.personas?.map((x) => x.name).join(", ") || "—"}`,
              `Plugins: ${draft?.plugins?.map((x) => `${x.id}@${x.version}`).join(", ") || "—"}`,
              ...Object.keys(draft?.resources ?? {}),
              ...(draft?.dependencies ?? []),
            ]
          : []),
      ].join(" · ")
      const digest = sha256(
        JSON.stringify([
          me,
          change,
          overrides,
          people.map((uid) => [
            uid,
            db.userVikingProjectMemberships(uid).map((m) => m.projectId),
          ]),
          ...(snapshotPreview?.revision ? [snapshotPreview.revision] : []),
        ]),
      )
      const context = `Team Packs ${op} · ${summary.length > 1800 ? `${summary.slice(0, 1800)}…` : summary} · ${digest}`
      if (preview)
        return Response.json({
          context,
          targets: b.targets ?? p?.targets,
          members: b.members,
          version: c.version,
          ...(snapshotPreview ? { snapshot: snapshotPreview } : {}),
          ...(moved
            ? {
                update: {
                  plugin: moved.pin.id,
                  from: moved.previous.version,
                  to: moved.pin.version,
                  publish: b.publish === true,
                },
              }
            : {}),
        })
      const q = approval && db.userQuestion(approval, me)
      check(
        q &&
          q.source === "thread" &&
          q.spec.kind === "approval" &&
          q.answer === "Approved once" &&
          q.spec.context === context &&
          q.answeredAt &&
          Date.now() - q.answeredAt < 900000,
        "Preview the change and confirm the exact operation with ob-ask",
        403,
      )
    } else if (b.preview)
      return Response.json({ confirmation: false, version: c.version })
    let stagedSnapshot: { key: string; raw: string } | undefined
    if (op === "group") {
      permit(admin)
      const g = c.groups.find((g) => g.id === id)
      check(g || !b.id)
      const data = { id, name: label(b.name), members: ids(b.members, people) }
      if (g) Object.assign(g, data)
      else c.groups.push(data)
    } else if (op === "creators") {
      permit(admin)
      c.creators = ids(b.members, people)
    } else if (op === "sync") {
      permit(admin)
      check(!b.userId || people.includes(b.userId))
    } else if (op === "create" || op === "import") {
      permit(admin || c.creators.includes(me))
      id = crypto.randomUUID()
      const draft = db.atomic(() => {
        if (op === "import" && b.snapshots !== undefined)
          check(
            b.snapshots &&
              typeof b.snapshots === "object" &&
              !Array.isArray(b.snapshots),
          )
        if (op === "import" && b.draft?.plugins?.some((pin) => pin.snapshot))
          permit(admin)
        if (op === "import" && b.snapshots && Object.keys(b.snapshots).length) {
          permit(admin)
          for (const pin of b.draft?.plugins ?? [])
            if (pin.snapshot)
              importSnapshot(db, pin, b.snapshots[pin.snapshot] ?? "")
        }
        const draft = definition(db, b.draft ?? { name: b.name })
        if (draft.plugins.some((pin) => pin.dependencyOverrides)) permit(admin)
        return draft
      })
      c.packs.push({
        id,
        draft,
        live: 0,
        history: [],
        targets: [],
        requests: [],
        mode: "required",
        choices: {},
        inherit: [],
        editors: [me],
        managers: [],
        auto: false,
        discoverable: false,
      })
    } else {
      check(p, "Unknown pack", 404)
      if (op === "request") {
        permit(p.discoverable && p.live)
        if (!p.requests.includes(me)) p.requests.push(me)
      } else if (op === "choose") {
        permit(p.mode !== "required" && audience(db, c, me).direct.includes(p))
        check(typeof b.enabled === "boolean")
        p.choices[me] = b.enabled
      } else if (op === "delete") {
        permit(admin)
        c.packs = c.packs.filter((x) => x !== p)
      } else if (op === "assign") {
        permit(manager)
        p.targets = ids(b.targets, [
          "*",
          ...people.map((x) => `user:${x}`),
          ...groups.map((x) => `group:${x}`),
          ...db.listVikingProjects().map((x) => `project:${x.id}`),
        ])
        p.requests = p.requests.filter(
          (x) => !audience(db, c, x).direct.includes(p),
        )
        if (b.mode) {
          check(["available", "recommended", "required"].includes(b.mode))
          p.mode = b.mode
        }
        if (admin) {
          if (b.editors) p.editors = ids(b.editors, people)
          if (b.managers) p.managers = ids(b.managers, people)
          if (b.inherit) p.inherit = ids(b.inherit, p.draft.dependencies)
          if (b.discoverable !== undefined)
            p.discoverable = b.discoverable === true
          if (b.auto !== undefined) p.auto = b.auto === true
        }
      } else if (op === "promote") {
        permit(admin && p.trial)
        p.live = p.history.length
        delete p.trial
      } else {
        permit(editor)
        if (op === "snapshot") {
          permit(admin)
          const prepared = await prepareSnapshotPlugin(db, me, b.source, {
            agent,
            deferStore: true,
          })
          const existing = p.draft.plugins.find(
            (x) => x.id === prepared.pin.id,
          )
          const merged = {
            ...prepared.pin,
            ...(existing?.scope ? { scope: existing.scope } : {}),
            ...(existing?.groupId ? { groupId: existing.groupId } : {}),
            ...(existing?.settings ? { settings: existing.settings } : {}),
          }
          if (prepared.manifest && merged.settings)
            validatePackPluginSettings(prepared.manifest, merged.settings)
          stagedSnapshot = prepared.staged
          p.draft.plugins = [
            ...p.draft.plugins.filter((x) => x.id !== merged.id),
            merged,
          ]
        } else if (op === "update") {
          permit(admin)
          // Resolved above for every request that reaches this far; an agent
          // without the confirmed preview was refused at the gate.
          if (!moved) throw new HttpError(400, "Nothing to update", "team_pack")
          p.draft.plugins = [
            ...p.draft.plugins.filter((x) => x.id !== moved.pin.id),
            moved.pin,
          ]
        } else if (op === "transfer") {
          permit(admin)
          const row = listPersonas(db, me).find((x) => x.id === b.source)
          check(
            row &&
              !row.builtin &&
              !row.plugin &&
              !db.getSetting(`pack_owner:${me}:${row.id}`),
          )
          check(
            !c.packs.some((x) => x.draft.personas.some((a) => a.id === row.id)),
            "Already linked",
          )
          p.draft = definition(db, {
            ...p.draft,
            personas: [...p.draft.personas, row],
          })
        } else if (op === "rollback") {
          permit(manager)
          const rev = p.history[b.revision - 1]
          check(rev)
          p.draft = definition(db, rev.content)
        } else if (op === "save" || op === "publish") {
          const draft = definition(db, b.draft ?? p.draft)
          if (draft.plugins.some((pin) => pin.dependencyOverrides))
            permit(admin)
          p.draft = draft
        } else check(false, "Unknown operation")
        if (
          op === "publish" ||
          op === "rollback" ||
          (op === "update" && b.publish === true) ||
          (p.auto && manager && !(op === "save" && b.draftOnly === true))
        ) {
          permit(manager)
          permit(
            admin ||
              (!p.draft.plugins.length &&
                !Object.keys(p.draft.resources).length &&
                !p.draft.dependencies.length),
          )
          check(!b.trial || (admin && groups.includes(b.trial)))
          p.history.push({ content: p.draft, at: Date.now(), actor: me })
          p.trial = b.trial || undefined
          if (!p.trial) p.live = p.history.length
        }
      }
    }
    validateGraph(c)
    for (const uid of people) audience(db, c, uid)
    const changedLive = p && p.live !== previousLive
    if (p && changedLive) {
      for (const doc of p.history[p.live - 1]?.content.resources.documents ??
        []) {
        if (doc.mode !== "knowledge" || !doc.projectId) continue
        permit(admin)
        const project = db.vikingProjectById(doc.projectId)
        check(
          project && project.archivedAt === null,
          "Missing knowledge project",
        )
      }
    }
    db.atomic(() => {
      check(c.version === catalog(db).version, "Concurrent change", 409)
      permit(
        teamMode(db) === "team" &&
          db.userById(me)?.role === u.role &&
          !db.userById(me)?.disabled,
      )
      if (stagedSnapshot)
        db.setSetting(stagedSnapshot.key, stagedSnapshot.raw)
      if (op === "transfer")
        db.setSetting(`pack_origin:${me}:${id}:${b.source}`, String(b.source))
      c.version++
      db.setSetting(catalogKey, JSON.stringify(c))
      if (p && (changedLive || op === "delete"))
        queueKnowledge(db, p, me, op === "delete")
      db.setSetting(
        "pack_audit",
        JSON.stringify(
          [
            {
              at: Date.now(),
              actor: me,
              origin: agent ? "agent" : "dashboard",
              op,
              id,
              ...(moved
                ? {
                    detail: `${moved.pin.id} ${moved.previous.version} → ${moved.pin.version}`,
                  }
                : {}),
            },
            ...audit(db),
          ].slice(0, 1000),
        ),
      )
    })
    if (changedLive || (op === "sync" && !b.userId))
      for (const pack of c.packs)
        if (knowledge(db, pack.id) && (op === "sync" || pack.id === id))
          void drainKnowledge(db, pack.id).catch(console.error)
    for (const uid of people)
      void reconcile(
        db,
        c,
        uid,
        op === "sync" && (!b.userId || uid === b.userId),
        false,
        hub,
      )?.catch(console.error)
    return Response.json({ ...view(db, c, u, agent), changed: id })
  } catch (e) {
    if (e instanceof HttpError)
      return Response.json(
        { error: e.message, code: e.code },
        { status: e.status },
      )
    return Response.json(
      {
        error:
          e instanceof Error && !(e instanceof TypeError)
            ? e.message
            : "Invalid pack request",
      },
      { status: 400 },
    )
  }
}
