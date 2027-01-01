import { createHash } from "node:crypto"
import type { Db, User } from "@open-bot/db"
import { MCP_NAME_PATTERN, SLUG_PATTERN } from "@open-bot/plugin-kit"
import { type CatalogDirView, catalogDirView } from "./catalog-dirs"
import { endpoint, isRunning, opencodeExec } from "./docker"
import { names } from "./env"
import type { EventHub } from "./events"
import { broadcastUpdatedDraftsSince } from "./thread-drafts"
import { pluginMcpOwners, readMcpConfig } from "./mcp"
import {
  type PluginOrigin,
  pluginOwnership,
  pluginSkillGroups,
} from "./plugin-ownership"
import { sharedVikingActive } from "./team"
import { accessibleVikingProjects } from "./viking-projects"
import { vikingSkillList } from "./viking-skills"
import { resolveVikingTargetForUser } from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"

export const ASSISTANT_ID = "assistant"
export const PLUGIN_CREATOR_ID = "plugin-creator"
export const NAME_MAX = 48
export const INSTRUCTION_MAX = 2000
export const SKILLS_MAX = 64
export const MCP_MAX = 16

// One opencode session permission rule (wire shape:
// {permission, pattern, action}; the internal {action,resource,effect} v2
// shape must never be sent). Rulesets evaluate find-last-match-wins, so the
// trailing allow rules beat the leading catch-all deny. A tool disappears
// from the model's tool map when the last rule matching its id is a
// pattern-"*" deny — which is why MCP denies are per-server `<server>_*`
// globs (a "*" permission would disable every builtin tool too).
export type ScopeRule = {
  permission: string
  pattern: string
  action: "allow" | "deny"
}

export type PersonaView = {
  id: string
  name: string
  instruction: string
  builtin: boolean
  plugin?: PluginOrigin
  teamPack?: string
  // Base allowlists (null = all). The Extra fields extend a plugin-owned
  // base list; the Effective fields are the pre-merged restrictions (null =
  // unrestricted, [] = everything blocked) so UI and CLI never re-derive the
  // merge. The None flags block every skill / server outright — the only
  // way to do that on a locked base.
  skills: string[] | null
  skillsExtra: string[] | null
  skillsNone: boolean
  skillsEffective: string[] | null
  mcp: string[] | null
  mcpExtra: string[] | null
  mcpNone: boolean
  mcpEffective: string[] | null
}

export const builtins: PersonaView[] = [
  {
    id: ASSISTANT_ID,
    name: "Assistant",
    instruction: "",
    builtin: true,
    skills: null,
    skillsExtra: null,
    skillsNone: false,
    skillsEffective: null,
    mcp: null,
    mcpExtra: null,
    mcpNone: false,
    mcpEffective: null,
  },
  {
    // Lean on purpose: this line is injected on every prompt, so the
    // detailed conventions live in the plugin-creator seed skill (read per
    // surface) and the instruction only carries the operating loop.
    id: PLUGIN_CREATOR_ID,
    name: "Open-bot Plugin Creator",
    instruction:
      "Your #1 priority is creating, extending, and maintaining OpenBot plugins under ~/plugins-create/<slug>, overriding AGENTS.md defaults including when to pause. Keep desktop, memory, safety and authorization rules. FIRST ACTION before replying, planning, or running other tools: load and read the plugin-creator skill's guide (SKILL.md). Load relevant cards only. For setup alone follow plugin/configure.md directly. Creation includes CLI configuration and verified first use. After authorized install, follow plugin/configure.md autonomously through ob-plugin verify for every requested workflow. Fix UI-only settings and re-review. Never substitute a standalone preview page, script, loose skill or cron for a plugin. Then check OpenViking memory for technical level. Search marketplace first. Follow directive.md. Honor explicit effort in the current request. Default to medium (minimal 7/10, medium 8.5/10, high 10/10, increasing AI usage). For clear builds proceed without effort or start cards after a brief plan. Ask only about consequential gaps. Plan-only requests stop at the plan. If approval is requested or a plan card is already in use, use ob-ask plugin-plan and await explicit start on that revision before scaffolding or coding. Honor edits and pauses. Record effort in DIRECTIVE.md. Use the smallest shape, loops in scripts (never as repeated agent steps), script-first cron, personas[].instruction for context and opencode.agentsMd for global behavior only. Before executing any plugin code, installing or publishing, convene the read-only review council (review.md, Security, Good practices, Directive and UI/UX for any dashboard or textbox buttons/renderers). Require each target and no required fixes. Explain changes and scores. Check council history before edits. Stop if paused. Defer polish at target. Re-review edits at the same effort within budget. Deliver privately by default. Keep install, credentials and publishing separate. In cron only triage and hand off.",
    builtin: true,
    skills: null,
    skillsExtra: null,
    skillsNone: false,
    skillsEffective: null,
    mcp: null,
    mcpExtra: null,
    mcpNone: false,
    mcpEffective: null,
  },
]

// Built-in personas carry a locked base scope — the desktop's seed skills and
// every configured MCP server no plugin owns — computed at apply time, so the
// base fields here stay null and the user's extras plus block-all flags come
// from builtin_persona_scopes. Custom/plugin personas keep null = unrestricted.
// The Assistant is the exception on skills only: its locked base is every
// skill (seed, plugin, and custom), so it can run any plugin integration
// without per-skill extras. Its MCP base stays the seed set like the other
// built-ins, and an explicit skillsNone still blocks everything.
export function builtinLoadsAllSkills(persona: PersonaView): boolean {
  return persona.id === ASSISTANT_ID
}

function builtinPersonaView(
  db: Db,
  userId: string,
  item: PersonaView,
): PersonaView {
  const row = db
    .builtinPersonaScopes(userId)
    .find((scope) => scope.personaId === item.id)
  return {
    ...item,
    // Stale extras stored for the Assistant are redundant under its
    // all-skills base — report none instead of a meaningless "+N".
    skillsExtra: item.id === ASSISTANT_ID ? null : (row?.skillsExtra ?? null),
    skillsNone: Boolean(row?.skillsNone),
    mcpExtra: row?.mcpExtra ?? null,
    mcpNone: Boolean(row?.mcpNone),
  }
}

// The pre-merged skill allowlist: a none flag blocks everything; only a
// non-empty base restricts; extras extend it.
export function skillsEffective(
  skills: string[] | null,
  skillsExtra: string[] | null,
  skillsNone = false,
): string[] | null {
  if (skillsNone) return []
  if (!skills || skills.length === 0) return null
  // Deduped: every name becomes a session permission rule, and a repeated
  // name repeats the whole rule in opencode's denial output (#8).
  return [...new Set([...skills, ...(skillsExtra ?? [])])]
}

// The pre-merged MCP allowlist is three-state: null = all servers, [] =
// every server blocked, [names] = only those. A plugin can supply zero
// servers and the user can still add named servers to that locked base.
// An explicit user block (mcpNone or a custom empty list) always wins.
export function mcpEffective(
  mcp: string[] | null,
  mcpExtra: string[] | null,
  mcpNone = false,
  pluginOwned = false,
): string[] | null {
  if (mcpNone) return []
  if (mcp === null) return null
  const merged = [...mcp]
  if (!pluginOwned && merged.length === 0) return merged
  for (const name of mcpExtra ?? [])
    if (!merged.includes(name)) merged.push(name)
  return merged
}

// Validates a persona allowlist from an API body: strings matching the given
// pattern (which must reject every glob metacharacter — a stray "*" would
// re-open everything under opencode's minimatch), capped, trimmed, deduped.
// Rejects with an error instead of sanitizing. An empty list reads as "all"
// and normalizes to null.
// emptyMeans: what an explicitly empty list means. Skills: all (the
// two-state model). MCP servers: none — an empty allowlist is a real
// "block every server" state, distinct from null (all servers).
export function parseNameList(
  input: unknown,
  opts: {
    label: string
    pattern: RegExp
    invalid: (name: string) => string
    max: number
    emptyMeans: "all" | "none"
  },
): { list: string[] | null } | { error: string } {
  if (input === null) return { list: null }
  if (!Array.isArray(input))
    return { error: `${opts.label} must be a list of names` }
  if (input.length > opts.max)
    return { error: `${opts.label} is limited to ${opts.max} entries` }
  const out: string[] = []
  for (const raw of input) {
    if (typeof raw !== "string")
      return { error: `${opts.label} must be a list of names` }
    const name = raw.trim()
    if (!name || !opts.pattern.test(name)) return { error: opts.invalid(name) }
    if (!out.includes(name)) out.push(name)
  }
  if (out.length === 0) return { list: opts.emptyMeans === "none" ? [] : null }
  return { list: out }
}

export function parseSkillList(
  input: unknown,
): { skills: string[] | null } | { error: string } {
  const parsed = parseNameList(input, {
    label: "skills",
    pattern: SLUG_PATTERN,
    max: SKILLS_MAX,
    emptyMeans: "all",
    invalid: (name) =>
      `"${name}" is not a skill name — use lowercase letters, digits, hyphens, or underscores`,
  })
  return "error" in parsed ? parsed : { skills: parsed.list }
}

export function parseMcpList(
  input: unknown,
): { mcp: string[] | null } | { error: string } {
  const parsed = parseNameList(input, {
    label: "mcp servers",
    pattern: MCP_NAME_PATTERN,
    // The runtime memory plugin does not consume a configured MCP slot.
    max: Array.isArray(input) && input.length === MCP_MAX + 1 &&
      input.some((name) => typeof name === "string" && name.trim() === "openviking")
      ? MCP_MAX + 1
      : MCP_MAX,
    emptyMeans: "none",
    invalid: (name) =>
      `"${name}" is not an MCP server name — use letters, digits, dots, hyphens, or underscores`,
  })
  return "error" in parsed ? parsed : { mcp: parsed.list }
}

// The session permission ruleset for a persona: null when unrestricted
// (stale session rules are handled on reapply), a lone catch-all
// deny for a block-all list (the skill tool itself disappears — that is the
// point), else a catch-all skill deny followed by one allow per allowed
// skill. Skill denies must carry allow rules after them: a trailing
// pattern-"*" deny would disable the skill tool itself (and the whole
// listing with it).
function skillRulesetFromList(effective: string[] | null): ScopeRule[] | null {
  if (effective === null) return null
  // The builtin path concatenates seed names with stored extras, which can
  // repeat a name; one allow rule per distinct skill keeps denial output
  // (and the session ruleset) free of repeated copies (#8).
  const unique = [...new Set(effective)]
  if (unique.length === 0)
    return [{ permission: "skill", pattern: "*", action: "deny" }]
  return [
    { permission: "skill", pattern: "*", action: "deny" },
    ...unique.map((name) => ({
      permission: "skill",
      pattern: name,
      action: "allow" as const,
    })),
  ]
}

export function skillRuleset(persona: PersonaView | null): ScopeRule[] | null {
  if (!persona || persona.builtin) return null
  return skillRulesetFromList(persona.skillsEffective)
}

// MCP denies are enumerated per configured server — there is no deny-all
// here, because a pattern-"*" deny matching every tool id would remove the
// builtin tools (read, bash, …) from the model's tool map as well. A server
// not in the allowlist gets one `<server>_*` deny; listed servers get
// nothing and stay visible.
export function mcpDenyRules(
  effective: string[],
  configured: string[],
): ScopeRule[] {
  const allowed = new Set(effective)
  return configured
    .filter((server) => !allowed.has(server))
    .map((server) => ({
      permission: `${server}_*`,
      pattern: "*",
      action: "deny" as const,
    }))
}

// OpenViking is registered by the desktop plugin at runtime, outside
// opencode.json. Include it in the picker, clones and both tool policies.
async function personaMcpNames(userId: string) {
  const configured = Object.keys(await readMcpConfig(userId))
  return [...new Set([...configured, "openviking"])]
}

// Built-in personas: the locked base is computed live — seed skills from the
// desktop disk plus every configured MCP server without a plugin owner — and
// extended by the stored extras. The Assistant skips the skill half entirely
// (no skill rules = every skill loads, plugin and custom included); only its
// MCP half stays seed-based. A none flag blocks everything outright and
// skips the probe (blocking works even when the desktop cannot answer). A
// probe failure otherwise degrades to unrestricted (never blocks the
// prompt): empty seed listing → skills stay unscoped, unreadable MCP config
// → skills-only scoping.
async function builtinScopeRules(
  db: Db,
  userId: string,
  persona: PersonaView,
): Promise<ScopeRule[] | null> {
  let skillRules: ScopeRule[] | null
  if (persona.skillsNone) {
    skillRules = skillRulesetFromList([])
  } else if (builtinLoadsAllSkills(persona)) {
    skillRules = null
  } else {
    try {
      const seeds = await seedSkillDescriptions(userId)
      skillRules =
        seeds.size > 0
          ? skillRulesetFromList([
              ...seeds.keys(),
              ...(persona.skillsExtra ?? []),
            ])
          : null
    } catch {
      skillRules = null
    }
  }
  let mcpRules: ScopeRule[]
  try {
    const configured = await personaMcpNames(userId)
    if (persona.mcpNone) {
      mcpRules = mcpDenyRules([], configured)
    } else {
      const owners = pluginMcpOwners(db, userId)
      const base = configured.filter((name) => !owners.has(name))
      mcpRules = mcpDenyRules(
        [...base, ...(persona.mcpExtra ?? [])],
        configured,
      )
    }
  } catch {
    mcpRules = persona.mcpNone ? mcpDenyRules([], ["openviking"]) : []
  }
  if (skillRules === null && mcpRules.length === 0) return null
  return [...(skillRules ?? []), ...mcpRules]
}

// The full scope ruleset for a persona: skill rules plus — when the persona
// restricts MCP — a `<server>_*` deny per configured server outside the
// allowlist (an empty allowlist denies every configured server). The
// configured-server read is an opencode exec, so it only happens for
// MCP-restricted personas and degrades to skills-only scoping when the
// desktop cannot answer.
export async function personaScope(
  db: Db,
  userId: string,
  persona: PersonaView | null,
): Promise<ScopeRule[] | null> {
  if (!persona) return null
  if (persona.builtin) return builtinScopeRules(db, userId, persona)
  const effectiveMcp = persona.mcpEffective
  if (effectiveMcp === null) return skillRuleset(persona)
  let configured: string[]
  try {
    configured = await personaMcpNames(userId)
  } catch {
    configured = ["openviking"]
  }
  const ruleset = skillRuleset(persona)
  const mcpRules = mcpDenyRules(effectiveMcp, configured)
  if (mcpRules.length === 0) return ruleset
  return [...(ruleset ?? []), ...mcpRules]
}

function json(body: unknown, status = 200) {
  return Response.json(body, { status })
}

export function listPersonas(db: Db, userId: string): PersonaView[] {
  const ownership = pluginOwnership(db, userId)
  const custom = db
    .personas(userId)
    .map((row) => ({
      ...personaView(row, ownership.personaById.get(row.id)),
      teamPack: db.getSetting(`pack_owner:${userId}:${row.id}`) || undefined,
    }))
  return [
    ...builtins.map((item) => builtinPersonaView(db, userId, item)),
    ...custom,
  ]
}

function personaView(
  row: {
    id: string
    name: string
    instruction: string
    skills: string[] | null
    skillsExtra: string[] | null
    skillsNone?: boolean | null
    mcp: string[] | null
    mcpExtra: string[] | null
    mcpNone?: boolean | null
  },
  plugin?: PluginOrigin,
): PersonaView {
  const skillsNone = Boolean(row.skillsNone)
  const mcpNone = Boolean(row.mcpNone)
  return {
    id: row.id,
    name: row.name,
    instruction: row.instruction,
    builtin: false,
    plugin,
    skills: row.skills,
    skillsExtra: row.skillsExtra,
    skillsNone,
    skillsEffective: skillsEffective(row.skills, row.skillsExtra, skillsNone),
    mcp: row.mcp,
    mcpExtra: row.mcpExtra,
    mcpNone,
    mcpEffective: mcpEffective(row.mcp, row.mcpExtra, mcpNone, !!plugin),
  }
}

export function resolvePersona(
  db: Db,
  userId: string,
  id: string,
): PersonaView | null {
  const builtin = builtins.find((item) => item.id === id)
  if (builtin) return builtinPersonaView(db, userId, builtin)
  const row = db.personaById(id, userId)
  if (!row) return null
  // Only the empty MCP base with extras needs provenance on the hot prompt path.
  const plugin =
    row.mcp?.length === 0 && row.mcpExtra?.length
      ? pluginOwnership(db, userId).personaById.get(id)
      : undefined
  return personaView(row, plugin)
}

export type PersonaMatch =
  | { persona: PersonaView; matched: "exact" | "fuzzy" }
  | { persona: null; suggestions: string[] }

const FUZZY_THRESHOLD = 0.85
const FUZZY_MARGIN = 0.05
const SUGGESTION_COUNT = 3

// Optimal string alignment distance: Levenshtein plus adjacent transpositions,
// so common typos like "mananger" or "softwaer" cost one edit.
function damerauLevenshtein(a: string, b: string): number {
  const rows = a.length
  const cols = b.length
  if (rows === 0) return cols
  if (cols === 0) return rows
  const d: number[][] = Array.from({ length: rows + 1 }, () =>
    new Array<number>(cols + 1).fill(0),
  )
  for (let j = 0; j <= cols; j++) d[0][j] = j
  for (let i = 1; i <= rows; i++) d[i][0] = i
  for (let i = 1; i <= rows; i++) {
    for (let j = 1; j <= cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, d[i - 2][j - 2] + 1)
      d[i][j] = v
    }
  }
  return d[rows][cols]
}

export function nameSimilarity(a: string, b: string): number {
  const span = Math.max(a.length, b.length)
  if (span === 0) return 1
  return 1 - damerauLevenshtein(a, b) / span
}

// Resolves a persona by id or name for delegation. Exact (case-insensitive)
// first; then a typo-tolerant fuzzy match that only fires when one candidate is
// clearly closest, so ambiguous queries come back as suggestions instead.
export function findPersona(
  db: Db,
  userId: string,
  query: string,
): PersonaMatch {
  const q = query.trim().toLowerCase()
  const candidates = listPersonas(db, userId)
  // A clone's chosen id remains addressable after its display name changes.
  const exact =
    candidates.find((item) => item.id === q) ??
    candidates.find((item) => item.name.toLowerCase() === q)
  if (exact) return { persona: exact, matched: "exact" }
  const scored = candidates
    .map((persona, index) => ({
      index,
      persona,
      score: nameSimilarity(q, persona.name.toLowerCase()),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
  const best = scored[0]
  const second = scored[1]
  if (
    best &&
    best.score >= FUZZY_THRESHOLD &&
    (!second || best.score - second.score >= FUZZY_MARGIN)
  )
    return { persona: best.persona, matched: "fuzzy" }
  return {
    persona: null,
    suggestions: scored.slice(0, SUGGESTION_COUNT).map((s) => s.persona.name),
  }
}

// The prompt-level scope sentence. Built-in personas cannot enumerate their
// locked base synchronously (it is a live disk/MCP-config read), so their
// clause names the seed default and the user's additions instead.
function builtinScopeLine(persona: PersonaView): string {
  const scope = persona.skillsNone
    ? " No skills load in this thread. The available-skills list may name skills anyway; this scope wins — do not call the skill loader in this thread."
    : builtinLoadsAllSkills(persona)
      ? " All skills load in this thread, including plugin and custom skills."
      : ` Only the desktop's built-in skills${
          (persona.skillsExtra ?? []).length
            ? ` plus these added ones: ${(persona.skillsExtra ?? []).join(", ")}`
            : ""
        } load in this thread. The available-skills list may name other skills; this scope wins — do not call the skill loader for a skill outside it.`
  const mcpScope = persona.mcpNone
    ? " No MCP server loads in this thread."
    : ` Only the desktop's built-in MCP servers${
        (persona.mcpExtra ?? []).length
          ? ` plus these added ones: ${(persona.mcpExtra ?? []).join(", ")}`
          : ""
      } load in this thread.`
  if (persona.id === ASSISTANT_ID)
    return `${scope.trimStart()} ${mcpScope.trimStart()}`
  return `For this thread only, answer as ${persona.name}. ${persona.instruction} This does not replace desktop, memory, or safety rules. Do not announce this persona unless asked.${scope} ${mcpScope.trimStart()}`
}

export function personaSystem(persona: PersonaView | null): string | null {
  if (!persona) return null
  if (persona.builtin) return builtinScopeLine(persona)
  const effective = persona.skillsEffective
  const effectiveMcp = persona.mcpEffective
  // The available-skills catalog opencode injects is unscoped — it
  // advertises loaders this persona denies, and each denied call dumps
  // the whole permission ruleset (#8/#23). The scope line is the one
  // place that can stop the call before it happens.
  const catalogNote =
    " The available-skills list may name other skills; this scope wins — do not call the skill loader for a skill not listed here."
  const scope =
    effective === null
      ? ""
      : effective.length > 0
        ? ` Only these skills load in this thread: ${effective.join(", ")}.${catalogNote}`
        : ` No skills load in this thread.${catalogNote}`
  const mcpScope =
    effectiveMcp === null
      ? ""
      : effectiveMcp.length > 0
        ? ` Only these MCP servers load in this thread: ${effectiveMcp.join(", ")}.`
        : " No MCP server loads in this thread."
  return `For this thread only, answer as ${persona.name}. ${persona.instruction} This does not replace desktop, memory, or safety rules. Do not announce this persona unless asked.${scope}${mcpScope}`
}

// Routing belongs to the thread, not the persona: an unbound chat can
// coordinate too, a member should not bounce its brief, and cron stays local.
export function teamSystemLine(
  db: Db,
  userId: string,
  sessionId: string,
  personaId?: string | null,
): string {
  if (db.councilMemberBySession?.(userId, sessionId))
    return "You are a council member. Do this brief here. If you lack the expertise, skill or MCP tool, report the gap to your coordinator. Never re-delegate this brief or start a separate conversation."
  const identity = personaId
    ? `Your active persona ID is ${personaId}.`
    : `This chat has no bound persona. Treat the default Assistant (roster ID ${ASSISTANT_ID}) as yourself.`
  const ownership =
    personaId === PLUGIN_CREATOR_ID
      ? "In this thread you own OpenBot plugin design, creation, review orchestration, and ecosystem maintenance directly — never delegate plugin creation away. Only delegate unrelated non-plugin subtasks outside your scope."
      : "Do work within your expertise and scope here. Delegate when a skill, MCP tool or expertise is missing or the user requests help from another persona."
  return [
    identity,
    "Start a separate thread only when the user explicitly asks for one. Never launch a copy of your own persona to do the same task.",
    ownership,
    "To delegate a task, check `ob-persona list --verbose` and choose a qualified council member with a different roster ID. Use `ob-thread start --council SLUG --persona ID --from SESSION --title TITLE --message BRIEF` even for one helper or a whole task. Report results here.",
    "Use these commands directly if the council skill is outside your scope. Change persona scopes only when the user asks, never to bypass a restriction. If nobody fits, explain the gap.",
  ].join(" ")
}

// What an agent that runs its own tools — a CLI harness behind the bridge
// (Claude Code, Muse, Antigravity, Codex) — must be given for a persona:
// its scope as names. opencode's permission rules reach only opencode's
// own skill loader and tool map; a harness has its own, so the scope is
// also written into the prompt as a tag the bridge reads. Null means
// unrestricted; an empty list, nothing.
export type HarnessScope = {
  skills: string[] | null
  mcp: string[] | null
}

// Refresh the built-in catalog on each turn. Plugin ownership and the
// desktop MCP config can change without an edit to the persona itself.
export async function personaHarnessScope(
  db: Db,
  userId: string,
  persona: PersonaView | null,
): Promise<HarnessScope> {
  if (!persona) return { skills: null, mcp: null }
  const scope = await computeHarnessScope(db, userId, persona)
  if (!persona.builtin) return scope
  // A failed probe must not silently grant all plugin skills and servers.
  if (scope.skills === null && !builtinLoadsAllSkills(persona))
    scope.skills = persona.skillsExtra ?? []
  if (scope.mcp === null)
    scope.mcp = [...new Set([...(persona.mcpExtra ?? []), "openviking"])]
  return scope
}

async function computeHarnessScope(
  db: Db,
  userId: string,
  persona: PersonaView,
): Promise<HarnessScope> {
  if (!persona.builtin)
    return { skills: persona.skillsEffective, mcp: persona.mcpEffective }
  let skills: string[] | null = null
  if (persona.skillsNone) skills = []
  else if (!builtinLoadsAllSkills(persona)) {
    try {
      const seeds = await seedSkillDescriptions(userId)
      skills =
        seeds.size > 0
          ? [...new Set([...seeds.keys(), ...(persona.skillsExtra ?? [])])]
          : null
    } catch {
      skills = null
    }
  }
  if (persona.mcpNone) return { skills, mcp: [] }
  let mcp: string[] | null = null
  try {
    const configured = await personaMcpNames(userId)
    const owners = pluginMcpOwners(db, userId)
    mcp = [
      ...configured.filter((name) => !owners.has(name)),
      ...(persona.mcpExtra ?? []),
    ]
  } catch {
    mcp = null
  }
  return { skills, mcp }
}

// The tag the bridge reads: names are slugs and server names, so
// spaces separate them and nothing needs escaping. An attribute that is
// absent means unrestricted; an empty one, nothing.
export const HARNESS_SCOPE_OPEN = "<open-bot-persona-scope"

export function harnessScopeTag(scope: HarnessScope): string | null {
  if (scope.skills === null && scope.mcp === null) return null
  const attribute = (name: string, names: string[] | null) =>
    names === null ? "" : ` ${name}="${names.join(" ")}"`
  return `${HARNESS_SCOPE_OPEN}${attribute("skills", scope.skills)}${attribute("mcp", scope.mcp)}/>`
}

// The persona line every prompt of a bound thread carries, ending with
// the scope tag when the persona restricts anything.
export async function personaSystemLine(
  db: Db,
  userId: string,
  persona: PersonaView | null,
): Promise<string | null> {
  const line = personaSystem(persona)
  if (!line || !persona) return null
  const revision = createHash("sha256")
    .update(JSON.stringify([persona.id, line]))
    .digest("hex")
  const tag = harnessScopeTag(await personaHarnessScope(db, userId, persona))
  const text = line.replaceAll("<open-bot-persona-", "&lt;open-bot-persona-")
  return [`<open-bot-persona-revision value="${revision}"/>`, text, tag]
    .filter(Boolean)
    .join("\n\n")
}

export function mergeSystem(existing: unknown, line: string): string {
  if (typeof existing === "string" && existing.trim())
    return `${existing.trim()}\n\n${line}`
  return line
}

// Applies a persona's scope (skills + MCP servers) to one opencode session:
// PATCHes the session permission ruleset (null clears; arrays APPEND
// opencode-side, so application is compare-then-clear-then-set below).
// Rules persist in opencode.db, so this survives restarts; the per-prompt
// re-apply on persona-bound threads covers edits and binding moves anyway.
// The Assistant and plugin personas can lose their last restriction on
// upgrade. Their existing sessions may still need a clear even when the
// desired ruleset is empty.
function ruleKey(rule: ScopeRule): string {
  return `${rule.permission}\0${rule.pattern}\0${rule.action}`
}

// The persisted ruleset already equals the desired one (same distinct
// rules, no duplicates) — exported for tests.
export function rulesetAlreadyApplied(
  current: unknown,
  desired: ScopeRule[],
): boolean {
  if (!Array.isArray(current)) return false
  const seen = new Set<string>()
  for (const row of current) {
    if (!row || typeof row !== "object") return false
    const rule = row as ScopeRule
    if (
      typeof rule.permission !== "string" ||
      typeof rule.pattern !== "string" ||
      typeof rule.action !== "string"
    )
      return false
    seen.add(ruleKey(rule))
  }
  if (seen.size !== current.length) return false
  if (seen.size !== desired.length) return false
  return desired.every((rule) => seen.has(ruleKey(rule)))
}

// Per-session apply chains: prompt-send fires applyPersonaScope without
// awaiting it, so two prompts in flight could both read-then-clear-then-set
// interleaved (null, null, rules, rules = one appended copy). Serializing
// per session closes that half of #122.
const scopeApplyChains = new Map<string, Promise<unknown>>()

export async function applyPersonaScope(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  persona: PersonaView | null,
): Promise<void> {
  const previous = scopeApplyChains.get(sessionId) ?? Promise.resolve()
  const run = previous
    .catch(() => {})
    .then(() =>
      applyPersonaScopeNow(db, userId, base, headers, sessionId, persona),
    )
  scopeApplyChains.set(sessionId, run)
  try {
    await run
  } finally {
    if (scopeApplyChains.get(sessionId) === run)
      scopeApplyChains.delete(sessionId)
  }
}

// A null PATCH clears the entire session. Only clear a plugin's old scope
// when every rule has the shape produced by skillRulesetFromList/mcpDenyRules.
function isPersonaRuleset(value: unknown): boolean {
  if (!Array.isArray(value) || !value.length) return false
  let skillDeny = false
  for (const rule of value) {
    if (
      !rule ||
      typeof rule.permission !== "string" ||
      typeof rule.pattern !== "string"
    )
      return false
    if (rule.permission === "skill") {
      if (rule.action === "deny" && rule.pattern === "*") skillDeny = true
      else if (
        !skillDeny ||
        rule.action !== "allow" ||
        !SLUG_PATTERN.test(rule.pattern)
      )
        return false
    } else if (
      rule.action !== "deny" ||
      rule.pattern !== "*" ||
      !rule.permission.endsWith("_*") ||
      !MCP_NAME_PATTERN.test(rule.permission.slice(0, -2))
    )
      return false
  }
  return true
}

async function applyPersonaScopeNow(
  db: Db,
  userId: string,
  base: string,
  headers: Record<string, string>,
  sessionId: string,
  persona: PersonaView | null,
): Promise<void> {
  const ruleset = await personaScope(db, userId, persona)
  const permission = ruleset && ruleset.length > 0 ? ruleset : null
  const clearAssistant =
    persona !== null && builtinLoadsAllSkills(persona) && !persona.skillsNone
  if (permission === null && !clearAssistant) {
    if (
      !persona ||
      persona.builtin ||
      persona.skillsEffective !== null ||
      persona.mcpEffective !== null ||
      // Sandbox profiles use the same rule format and own their permissions.
      db.sandboxBySession(sessionId) ||
      !pluginOwnership(db, userId).personaById.has(persona.id)
    )
      return
  }
  const sessionUrl = `${base}/session/${encodeURIComponent(sessionId)}`
  const patch = async (value: ScopeRule[] | null) => {
    const res = await fetch(sessionUrl, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ permission: value }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok)
      console.error(
        `persona scope failed (${res.status}) for session ${sessionId}`,
      )
    return res.ok
  }
  try {
    // opencode APPENDS a PATCHed permission array instead of replacing it
    // (live proof: 35 prompts stored 35 copies of a 35-rule set, 1225 rows,
    // and every denial printed the whole thing — #8). Re-applying per
    // prompt must therefore be a no-op when the persisted set already
    // matches, and a clear-then-set when it does not — which also repairs
    // sessions already bloated by the old behavior on their next prompt.
    const current = await fetch(sessionUrl, {
      headers,
      signal: AbortSignal.timeout(10_000),
    })
      .then((res) => (res.ok ? res.json().catch(() => null) : null))
      .catch(() => null)
    const currentPermission =
      current && typeof current === "object" && "permission" in current
        ? (current as { permission?: unknown }).permission
        : undefined
    if (permission === null) {
      if (currentPermission === null) return
      if (Array.isArray(currentPermission) && currentPermission.length === 0)
        return
      if (!clearAssistant) {
        // The binding or a user block may have changed during the GET.
        if (!persona || !isPersonaRuleset(currentPermission)) return
        if (db.threadPersona(userId, sessionId)?.personaId !== persona.id)
          return
        const latest = resolvePersona(db, userId, persona.id)
        if (latest?.skillsEffective !== null || latest.mcpEffective !== null)
          return
      }
      await patch(null)
      return
    }
    if (rulesetAlreadyApplied(currentPermission, permission)) return
    // Unreadable current set (GET failed or no permission key) must still
    // clear before setting: opencode appends arrays, so a set on an unknown
    // base stacked another copy per prompt long after the #8 fix (#122).
    // A failed clear aborts the set for the same reason.
    const knownEmpty =
      currentPermission === null ||
      (Array.isArray(currentPermission) && currentPermission.length === 0)
    if (!knownEmpty && !(await patch(null))) return
    await patch(permission)
  } catch (error) {
    console.error(`persona scope failed for session ${sessionId}:`, error)
  }
}

// Merged scope catalog for persona pickers: skill names (seed skills on the
// desktop disk plus every OpenViking skill, deduped) and the configured MCP
// server names with their plugin owners. Follows the MCP tab down-pattern —
// a sleeping desktop answers empty lists with live: false instead of
// throwing. Entries carry what the grouped picker needs: description (search),
// plugin owner + manifest group label ("From <plugin>" sections), and the
// user directory membership (batch-allow by directory).
export type ScopeCatalog = {
  skills: {
    name: string
    description: string
    plugin: PluginOrigin | null
    group: string | null
    dirId: string | null
    /** Desktop seed skill (read-only on disk, fileable into directories). */
    seed: boolean
  }[]
  mcp: { name: string; plugin: string | null; dirId: string | null }[]
  dirs: {
    skill: CatalogDirView[]
    mcp: CatalogDirView[]
  }
  live: boolean
}

// Seed skills living on the desktop disk (~/.config/opencode/skills), with
// folded frontmatter descriptions. Shared by the persona picker's catalog
// and the Skills tab (where they are listed read-only so every picker entry
// can be organized into a directory).
export async function seedSkillDescriptions(
  userId: string,
): Promise<Map<string, string>> {
  const found = new Map<string, string>()
  try {
    // The description probe folds multi-line YAML values (seed skills write
    // `description: >-` blocks) — name-only search would hide exactly the
    // text the grouped picker's search box is for. Best-effort: a skill
    // whose frontmatter defeats the awk still lists with an empty
    // description.
    const disk = await opencodeExec(userId, [
      "sh",
      "-c",
      `for f in "$HOME"/.config/opencode/skills/*/SKILL.md; do
  [ -f "$f" ] || continue
  n=$(sed -n 's/^name:[[:space:]]*//p' "$f" | head -n 1)
  d=$(awk '/^---[[:space:]]*$/ { fm = !fm; if (seen && fm) exit; next }
    !fm { next }
    seen && /^[A-Za-z_-]+:/ { exit }
    /^description:/ { sub(/^description:[[:space:]]*/, ""); buf = $0; seen = 1; next }
    seen && /^[ \\t]/ { gsub(/^[ \\t]+/, ""); buf = buf " " $0 }
    END { if (seen) { sub(/^[|>]+-?[ \\t]*/, "", buf); gsub(/^"+|"+$/, "", buf); print buf } }' "$f")
  printf '%s\\t%s\\n' "$n" "$d"
done`,
    ])
    if (disk.code === 0) {
      for (const line of disk.stdout.split("\n")) {
        const tab = line.indexOf("\t")
        const name = (tab === -1 ? line : line.slice(0, tab)).trim()
        if (!name) continue
        const description =
          tab === -1
            ? ""
            : line
                .slice(tab + 1)
                .trim()
                .slice(0, 300)
        found.set(name, description)
      }
    }
  } catch {
    // the disk listing is best-effort
  }
  return found
}

export async function skillCatalog(
  db: Db,
  userId: string,
): Promise<ScopeCatalog> {
  const dirLists = {
    skill: db.catalogDirs(userId, "skill").map(catalogDirView),
    mcp: db.catalogDirs(userId, "mcp").map(catalogDirView),
  }
  const dirOf = (kind: "skill" | "mcp") =>
    new Map(
      db.catalogDirItems(userId, kind).map((row) => [row.name, row.dirId]),
    )
  const skillDirs = dirOf("skill")
  const mcpDirs = dirOf("mcp")
  if (!(await isRunning(names(userId).opencode)))
    return { skills: [], mcp: [], dirs: dirLists, live: false }
  const ownership = pluginOwnership(db, userId)
  const skillGroups = pluginSkillGroups(db, userId)
  const found = await seedSkillDescriptions(userId)
  // Names from the disk probe are seed skills; the OpenViking merge below
  // only adds user/plugin skills, so the seed set is exactly what was on
  // disk before it runs.
  const seedNames = new Set(found.keys())
  try {
    if (sharedVikingActive(db)) {
      const user = db.userById(userId)
      if (user && !user.disabled) {
        const target = await resolveVikingTargetForUser(db, userId, user.role)
        const accounts = [
          COMPANY_ACCOUNT_ID,
          ...accessibleVikingProjects(db, user, false).map(
            (entry) => entry.project.accountId,
          ),
        ]
        for (const accountId of accounts) {
          const headers = await target.headersFor({ accountId })
          const res = await fetch(`${target.baseUrl}/api/v1/skills`, {
            headers,
            signal: AbortSignal.timeout(10_000),
          }).catch(() => null)
          if (!res?.ok) continue
          const list = vikingSkillList(await res.json().catch(() => null))
          for (const item of list) {
            if (!(item && typeof item === "object")) continue
            const name = (item as { name?: unknown }).name
            if (typeof name !== "string" || !name.trim()) continue
            if (!found.has(name.trim()))
              found.set(
                name.trim(),
                typeof (item as { description?: unknown }).description ===
                  "string"
                  ? (item as { description: string }).description
                      .split("\n")[0]
                      .trim()
                      .slice(0, 300)
                  : "",
              )
          }
        }
      }
    } else {
      const desktop = db.desktop(userId)
      if (desktop?.vikingKey) {
        const base = await endpoint(userId, "viking", 1933)
        const res = await fetch(`${base.replace(/\/$/, "")}/api/v1/skills`, {
          headers: { "x-api-key": vikingUserKey(desktop.vikingKey) },
          signal: AbortSignal.timeout(10_000),
        })
        if (res.ok) {
          const list = vikingSkillList(await res.json().catch(() => null))
          for (const item of list) {
            if (!(item && typeof item === "object")) continue
            const name = (item as { name?: unknown }).name
            if (typeof name !== "string" || !name.trim()) continue
            if (!found.has(name.trim()))
              found.set(
                name.trim(),
                typeof (item as { description?: unknown }).description ===
                  "string"
                  ? (item as { description: string }).description
                      .split("\n")[0]
                      .trim()
                      .slice(0, 300)
                  : "",
              )
          }
        }
      }
    }
  } catch {
    // best-effort
  }
  const owners = pluginMcpOwners(db, userId)
  const mcp: { name: string; plugin: string | null; dirId: string | null }[] =
    []
  try {
    for (const name of await personaMcpNames(userId))
      mcp.push({
        name,
        plugin: owners.get(name)?.name ?? null,
        dirId: mcpDirs.get(name) ?? null,
      })
  } catch {
    // the mcp config read is best-effort; the picker still works for skills
  }
  return {
    skills: [...found.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, description]) => ({
        name,
        description,
        plugin: ownership.skillByName.get(name) ?? null,
        group: skillGroups.get(name) ?? null,
        dirId: skillDirs.get(name) ?? null,
        seed: seedNames.has(name),
      })),
    mcp: mcp.sort((a, b) => a.name.localeCompare(b.name)),
    dirs: dirLists,
    live: true,
  }
}

export function parsePersonaInput(
  name: unknown,
  instruction: unknown,
): { name: string; instruction: string } | { error: string } {
  if (typeof name !== "string" || typeof instruction !== "string")
    return { error: "name and instruction are required" }
  const trimmedName = name.trim()
  const trimmedInstruction = instruction.trim()
  if (!trimmedName || trimmedName.length > NAME_MAX)
    return { error: `name must be 1–${NAME_MAX} characters` }
  if (!trimmedInstruction || trimmedInstruction.length > INSTRUCTION_MAX) {
    const over = trimmedInstruction.length - INSTRUCTION_MAX
    return {
      error:
        `instruction must be 1–${INSTRUCTION_MAX} characters` +
        (over > 0 ? ` (got ${trimmedInstruction.length}, ${over} over)` : ""),
    }
  }
  if (
    builtins.some(
      (item) => item.name.toLowerCase() === trimmedName.toLowerCase(),
    )
  )
    return { error: "that name is reserved" }
  return { name: trimmedName, instruction: trimmedInstruction }
}

function nameTaken(
  db: Db,
  userId: string,
  name: string,
  exceptId?: string,
): boolean {
  return db
    .personas(userId)
    .some(
      (row) =>
        row.id !== exceptId && row.name.toLowerCase() === name.toLowerCase(),
    )
}

export function handlePersonas(
  req: Request,
  url: URL,
  db: Db,
  user: User,
  hub?: EventHub,
): Response | Promise<Response> | null {
  if (url.pathname === "/api/personas" && req.method === "GET")
    return json({ personas: listPersonas(db, user.id) })

  if (url.pathname === "/api/personas/threads" && req.method === "GET") {
    return json({
      threads: db.threadPersonas(user.id).map((row) => ({
        sessionId: row.sessionId,
        personaId: row.personaId,
      })),
    })
  }

  if (url.pathname === "/api/personas" && req.method === "POST")
    return createPersona(req, db, user)

  const clone = url.pathname.match(/^\/api\/personas\/([a-z0-9_-]+)\/clone$/)
  if (clone && req.method === "POST") {
    if (
      db.getSetting(`pack_owner:${user.id}:${clone[1]}`) &&
      !JSON.parse(
        db.getSetting(`pack_persona_policy:${user.id}:${clone[1]}`) ?? "{}",
      ).copy
    )
      return json({ error: "Copies disabled by team" }, 403)
    return clonePersona(req, db, user, clone[1]!)
  }

  // Registered before the id regex below — otherwise the path falls into the
  // `^/api/personas/([^/]+)$` match and 404s forever.
  if (url.pathname === "/api/personas/skill-catalog" && req.method === "GET")
    return skillCatalog(db, user.id).then(json)

  const match = url.pathname.match(/^\/api\/personas\/([^/]+)$/)
  if (!match) return null
  const id = decodeURIComponent(match[1] ?? "")
  if (req.method === "DELETE" && db.getSetting(`pack_owner:${user.id}:${id}`))
    return json({ error: "Managed by team pack" }, 409)
  if (req.method === "PUT") return updatePersona(req, db, user, id)
  if (req.method === "DELETE") return removePersona(db, user, id, hub)
  return null
}

// Validates a block-all flag from an API body: booleans only.
function parseNoneFlag(
  input: unknown,
  label: string,
): { none: boolean } | { error: string } {
  if (typeof input !== "boolean") return { error: `${label} must be a boolean` }
  return { none: input }
}

async function createPersona(req: Request, db: Db, user: User) {
  const body = (await req.json().catch(() => null)) as {
    name?: unknown
    instruction?: unknown
    skills?: unknown
    skillsNone?: unknown
    mcp?: unknown
    mcpNone?: unknown
  } | null
  if (!body) return json({ error: "invalid json" }, 400)
  const parsed = parsePersonaInput(body.name, body.instruction)
  if ("error" in parsed) return json({ error: parsed.error }, 400)
  let skills: string[] | null = null
  if (body.skills !== undefined) {
    const list = parseSkillList(body.skills)
    if ("error" in list) return json({ error: list.error }, 400)
    skills = list.skills
  }
  let skillsNone = false
  if (body.skillsNone !== undefined) {
    const flag = parseNoneFlag(body.skillsNone, "skillsNone")
    if ("error" in flag) return json({ error: flag.error }, 400)
    skillsNone = flag.none
  }
  let mcp: string[] | null = null
  if (body.mcp !== undefined) {
    const list = parseMcpList(body.mcp)
    if ("error" in list) return json({ error: list.error }, 400)
    mcp = list.mcp
  }
  let mcpNone = false
  if (body.mcpNone !== undefined) {
    const flag = parseNoneFlag(body.mcpNone, "mcpNone")
    if ("error" in flag) return json({ error: flag.error }, 400)
    mcpNone = flag.none
  }
  if (nameTaken(db, user.id, parsed.name))
    return json({ error: "a personality with that name already exists" }, 409)
  const persona = {
    id: crypto.randomUUID(),
    userId: user.id,
    name: parsed.name,
    instruction: parsed.instruction,
    skills,
    skillsExtra: null,
    skillsNone,
    mcp,
    mcpExtra: null,
    mcpNone,
    createdAt: Date.now(),
  }
  db.createPersona(persona)
  return json(personaView(persona))
}

async function clonePersona(
  req: Request,
  db: Db,
  user: User,
  sourceId: string,
) {
  const body = (await req.json().catch(() => null)) as {
    clonedId?: unknown
  } | null
  const id = body?.clonedId
  if (typeof id !== "string" || !SLUG_PATTERN.test(id) || id.length > NAME_MAX)
    return json(
      {
        error: `cloned-id must be a lowercase slug of 1–${NAME_MAX} characters`,
      },
      400,
    )
  const source = resolvePersona(db, user.id, sourceId)
  if (!source) return json({ error: "source personality not found" }, 404)
  // Assistant has no voice override; a custom persona needs editable text.
  const parsed = parsePersonaInput(
    id,
    source.instruction || "Act as a helpful assistant.",
  )
  if ("error" in parsed) return json({ error: parsed.error }, 400)

  // Snapshot the actual allowed names, not a plugin's ownership or a built-in's
  // null placeholders. Never persist a partial snapshot after a failed probe.
  const scope = await computeHarnessScope(db, user.id, source)
  if (source.builtin) {
    if (source.mcpNone) scope.mcp = []
    if (
      scope.mcp === null ||
      (scope.skills === null && !builtinLoadsAllSkills(source))
    )
      return json(
        { error: "Cannot read built-in scope. Start the desktop and retry." },
        503,
      )
  }
  const skills = parseSkillList(scope.skills)
  if ("error" in skills) return json({ error: skills.error }, 400)
  const mcp = parseMcpList(scope.mcp)
  if ("error" in mcp) return json({ error: mcp.error }, 400)
  if (resolvePersona(db, user.id, id) || nameTaken(db, user.id, id))
    return json(
      { error: "a personality with that id or name already exists" },
      409,
    )
  const persona = {
    id,
    userId: user.id,
    ...parsed,
    skills: skills.skills,
    skillsExtra: null,
    skillsNone: scope.skills?.length === 0,
    mcp: mcp.mcp,
    mcpExtra: null,
    mcpNone: source.mcpNone,
    createdAt: Date.now(),
  }
  db.createPersona(persona)
  return json(personaView(persona), 201)
}

async function updatePersona(req: Request, db: Db, user: User, id: string) {
  // Built-in personas accept only extras extensions and the block-all flags
  // (same model as plugin-owned personas); their locked base is the
  // desktop's seed set — except the Assistant's skills, locked to every
  // skill, so a non-empty skillsExtra for it has nothing to add.
  if (builtins.some((item) => item.id === id)) {
    const body = (await req.json().catch(() => null)) as {
      name?: unknown
      instruction?: unknown
      skills?: unknown
      mcp?: unknown
      skillsExtra?: unknown
      skillsNone?: unknown
      mcpExtra?: unknown
      mcpNone?: unknown
    } | null
    if (!body) return json({ error: "invalid json" }, 400)
    if (body.name !== undefined || body.instruction !== undefined)
      return json(
        { error: "built-in personalities cannot be renamed or re-instructed" },
        400,
      )
    if (body.skills !== undefined || body.mcp !== undefined)
      return json(
        {
          error:
            id === ASSISTANT_ID
              ? "the Assistant loads every skill and the desktop's built-in MCP servers — extend MCP with mcpExtra or block with skillsNone/mcpNone instead"
              : "built-in skills and MCP servers are fixed to the desktop's seed set — extend with skillsExtra/mcpExtra or block with skillsNone/mcpNone instead",
        },
        409,
      )
    const changes: {
      skillsExtra?: string[] | null
      skillsNone?: boolean
      mcpExtra?: string[] | null
      mcpNone?: boolean
    } = {}
    if (body.skillsExtra !== undefined) {
      const list = parseSkillList(body.skillsExtra)
      if ("error" in list) return json({ error: list.error }, 400)
      if (id === ASSISTANT_ID && (list.skills?.length ?? 0) > 0)
        return json(
          {
            error:
              "the Assistant already loads every skill — there is nothing to add; block skills with skillsNone instead",
          },
          409,
        )
      changes.skillsExtra = list.skills
    }
    if (body.skillsNone !== undefined) {
      const flag = parseNoneFlag(body.skillsNone, "skillsNone")
      if ("error" in flag) return json({ error: flag.error }, 400)
      changes.skillsNone = flag.none
    }
    if (body.mcpExtra !== undefined) {
      const list = parseMcpList(body.mcpExtra)
      if ("error" in list) return json({ error: list.error }, 400)
      changes.mcpExtra = list.mcp
    }
    if (body.mcpNone !== undefined) {
      const flag = parseNoneFlag(body.mcpNone, "mcpNone")
      if ("error" in flag) return json({ error: flag.error }, 400)
      changes.mcpNone = flag.none
    }
    if (Object.keys(changes).length === 0)
      return json({ error: "nothing to update" }, 400)
    db.setBuiltinPersonaScope(user.id, id, changes)
    return json(resolvePersona(db, user.id, id))
  }
  const body = (await req.json().catch(() => null)) as {
    name?: unknown
    instruction?: unknown
    skills?: unknown
    skillsExtra?: unknown
    skillsNone?: unknown
    mcp?: unknown
    mcpExtra?: unknown
    mcpNone?: unknown
  } | null
  if (!body) return json({ error: "invalid json" }, 400)
  const current = db.personaById(id, user.id)
  if (db.getSetting(`pack_owner:${user.id}:${id}`)) {
    if (
      !JSON.parse(db.getSetting(`pack_persona_policy:${user.id}:${id}`) ?? "{}")
        .extend ||
      Object.keys(body).some((k) => k !== "skillsExtra" && k !== "mcpExtra")
    )
      return json({ error: "Managed by team pack" }, 409)
    const s = parseSkillList(body.skillsExtra ?? null),
      m = parseMcpList(body.mcpExtra ?? null)
    if ("error" in s || "error" in m)
      return json({ error: "Invalid scope" }, 400)
    const updated = db.updatePersona(id, user.id, {
      skillsExtra: body.skillsExtra === undefined ? undefined : s.skills,
      mcpExtra: body.mcpExtra === undefined ? undefined : m.mcp,
    })
    return updated
      ? json({ persona: personaView(updated) })
      : json({ error: "not found" }, 404)
  }
  if (!current) return json({ error: "not found" }, 404)
  const parsed = parsePersonaInput(
    body.name ?? current.name,
    body.instruction ?? current.instruction,
  )
  if ("error" in parsed) return json({ error: parsed.error }, 400)
  if (nameTaken(db, user.id, parsed.name, id))
    return json({ error: "a personality with that name already exists" }, 409)
  const changes: {
    name: string
    instruction: string
    skills?: string[] | null
    skillsExtra?: string[] | null
    skillsNone?: boolean
    mcp?: string[] | null
    mcpExtra?: string[] | null
    mcpNone?: boolean
  } = { name: parsed.name, instruction: parsed.instruction }
  // A plugin owns its persona's base allowlists; users extend them with
  // skillsExtra/mcpExtra and can block everything with skillsNone/mcpNone
  // (the plugin cannot stop the user from disabling its surfaces).
  // Name/instruction keep their existing behavior (editable either way).
  // An explicit base list replaces a block-all — allowing named entries and
  // blocking everything contradict each other, the list wins.
  const plugin = pluginOwnership(db, user.id).personaById.get(id)
  if (body.skills !== undefined) {
    if (plugin)
      return json(
        {
          error: `skills are managed by ${plugin.name} — extend with skillsExtra or block with skillsNone instead`,
        },
        409,
      )
    const list = parseSkillList(body.skills)
    if ("error" in list) return json({ error: list.error }, 400)
    changes.skills = list.skills
    if (body.skillsNone === undefined && (list.skills?.length ?? 0) > 0)
      changes.skillsNone = false
  }
  if (body.skillsExtra !== undefined) {
    const list = parseSkillList(body.skillsExtra)
    if ("error" in list) return json({ error: list.error }, 400)
    changes.skillsExtra = list.skills
  }
  if (body.skillsNone !== undefined) {
    const flag = parseNoneFlag(body.skillsNone, "skillsNone")
    if ("error" in flag) return json({ error: flag.error }, 400)
    changes.skillsNone = flag.none
  }
  if (body.mcp !== undefined) {
    if (plugin)
      return json(
        {
          error: `MCP servers are managed by ${plugin.name} — extend with mcpExtra or block with mcpNone instead`,
        },
        409,
      )
    const list = parseMcpList(body.mcp)
    if ("error" in list) return json({ error: list.error }, 400)
    changes.mcp = list.mcp
    if (body.mcpNone === undefined && (list.mcp?.length ?? 0) > 0)
      changes.mcpNone = false
  }
  if (body.mcpExtra !== undefined) {
    const list = parseMcpList(body.mcpExtra)
    if ("error" in list) return json({ error: list.error }, 400)
    changes.mcpExtra = list.mcp
  }
  if (body.mcpNone !== undefined) {
    const flag = parseNoneFlag(body.mcpNone, "mcpNone")
    if ("error" in flag) return json({ error: flag.error }, 400)
    changes.mcpNone = flag.none
  }
  const saved = db.updatePersona(id, user.id, changes)
  if (!saved) return json({ error: "not found" }, 404)
  return json(personaView(saved, plugin))
}

function removePersona(db: Db, user: User, id: string, hub?: EventHub) {
  if (builtins.some((item) => item.id === id))
    return json({ error: "built-in personalities cannot be deleted" }, 400)
  const before = Date.now() - 1
  if (!db.deletePersona(id, user.id)) return json({ error: "not found" }, 404)
  broadcastUpdatedDraftsSince(db, user.id, hub, before)
  return json({ ok: true })
}
