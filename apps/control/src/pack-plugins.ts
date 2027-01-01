import { reactReceipt, verifyReceipt } from "./plugin-react"
import { isDeepStrictEqual } from "node:util"
import type { Db, InstalledPlugin } from "@open-bot/db"
import {
  compareApiVersion,
  configIsSecret,
  isDevVersion,
  PLUGIN_ID_PATTERN,
  PLUGIN_VERSION_PATTERN,
  type PluginManifest,
  RESERVED_PLUGIN_IDS,
  validateConfigValue,
  validatePluginManifest,
} from "@open-bot/plugin-kit"
import { opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import {
  conflicts,
  dependencyOrder,
  installedGraph,
  refusal,
  saveDependencies,
} from "./plugin-dependencies"
import { reserve } from "./pack-license"
import {
  frozenPlugin,
  type ManagedPlugin,
  managedPlugin,
  packSync,
  saveManagedPlugin,
  serializePlugins,
} from "./pack-plugin-state"
import { sha256 } from "./passwords"
import {
  buildPluginPageServer,
  fetchPluginArtifact,
  fixUiScriptOrder,
  PLUGIN_UI_FILE_NAME,
} from "./plugin-artifact"
import {
  readLocalPluginConfigGuide,
  readLocalPluginFiles,
  readLocalPluginManifest,
} from "./plugin-local"
import { approvedSource } from "./plugin-council"
import {
  checkoutRevision,
  discardSnapshot,
  pluginRevision,
} from "./plugin-revision"
import { fetchDetail, STABLE_VERSION_RE } from "./plugins"
import {
  applyPluginInstall,
  assertPluginCompatible,
  type PluginInstallOptions,
  reapplyPluginConfig,
  retryPluginSetup,
  setPluginEnabled,
} from "./plugins-apply"
import { teamMode } from "./team"

export type PackPlugin = {
  id: string
  version: string
  snapshot?: string
  scope?: "personal" | "group" | "pack" | "organization"
  groupId?: string
  dependencyOverrides?: Record<string, string>
  settings?: Record<string, { mode: "default" | "enforced"; value: string }>
}

function checkPin(p: PackPlugin) {
  if (
    !p ||
    typeof p.id !== "string" ||
    !PLUGIN_ID_PATTERN.test(p.id) ||
    RESERVED_PLUGIN_IDS.has(p.id) ||
    typeof p.version !== "string" ||
    p.version.length > 128 ||
    !PLUGIN_VERSION_PATTERN.test(p.version) ||
    (p.snapshot === undefined && isDevVersion(p.version)) ||
    (p.scope !== undefined &&
      !["personal", "group", "pack", "organization"].includes(p.scope)) ||
    (p.scope === "group"
      ? typeof p.groupId !== "string" || !p.groupId.trim()
      : p.groupId !== undefined)
  )
    throw new HttpError(
      400,
      "Expected an exact plugin version and unambiguous scope; marketplace pins must be stable",
      "pack_plugin_invalid",
    )
}

export function validatePackPlugin(db: Db, p: PackPlugin): void {
  checkPin(p)
  if (
    p.dependencyOverrides !== undefined &&
    (p.snapshot ||
      !p.dependencyOverrides ||
      typeof p.dependencyOverrides !== "object" ||
      Array.isArray(p.dependencyOverrides) ||
      Object.keys(p.dependencyOverrides).length > 32 ||
      Object.entries(p.dependencyOverrides).some(
        ([id, v]) =>
          id === p.id ||
          !PLUGIN_ID_PATTERN.test(id) ||
          typeof v !== "string" ||
          !PLUGIN_VERSION_PATTERN.test(v) ||
          isDevVersion(v),
      ))
  )
    throw new HttpError(
      400,
      "Expected exact stable dependency overrides",
      "pack_plugin_invalid",
    )
  const manifest =
    p.snapshot !== undefined
      ? frozenPlugin(db, p.snapshot, p.id, p.version).manifest
      : (db
          .installedPluginsByPluginId(p.id)
          .find((r) => r.version === p.version && r.source === "marketplace")
          ?.manifest as PluginManifest | undefined)
  if (p.settings !== undefined) {
    if (
      !p.settings ||
      Array.isArray(p.settings) ||
      typeof p.settings !== "object"
    )
      throw Error("Expected plugin settings object")
    for (const [field, rule] of Object.entries(p.settings)) {
      const config = manifest?.configs?.find((x) => x.key === field)
      if (
        !config ||
        configIsSecret(config) ||
        !rule ||
        !["default", "enforced"].includes(rule.mode) ||
        typeof rule.value !== "string" ||
        !validateConfigValue(config, rule.value).ok ||
        Object.keys(rule).some((k) => !["mode", "value"].includes(k))
      )
        throw Error(
          "Use a declared non-secret configuration field from an installed plugin",
        )
    }
  }
}

const MAX_PACK_SNAPSHOT_BYTES = 1024 * 1024 * 1024

export function importSnapshot(db: Db, p: PackPlugin, raw: string) {
  checkPin(p)
  const invalid = new HttpError(400, "Invalid frozen payload", "pack_snapshot")
  if (
    typeof raw !== "string" ||
    Buffer.byteLength(raw) > MAX_PACK_SNAPSHOT_BYTES ||
    sha256(raw) !== p.snapshot
  )
    throw invalid
  const data = JSON.parse(raw)
  const manifest = checkManifest(data.manifest, p)
  const expected = (manifest.files ?? []).map((f) => ({
    name: f.name,
    exec: f.exec !== false,
  }))
  if (manifest.dashboard?.pages?.ui)
    expected.push({ name: PLUGIN_UI_FILE_NAME, exec: false })
  if (
    !Array.isArray(data.files) ||
    data.files.length !== expected.length ||
    (data.guide !== null && typeof data.guide !== "string")
  )
    throw invalid
  for (const [i, f] of expected.entries()) {
    const file = data.files[i]
    if (
      file?.name !== f.name ||
      file.exec !== f.exec ||
      typeof file.content !== "string"
    )
      throw invalid
  }
  if (manifest.dashboard?.pages?.uiRuntime)
    verifyReceipt(
      data.reactUi,
      reactReceipt(manifest, data.files, undefined, data.reactUi?.runtimeDigest),
    )
  db.setSetting(`pack_snapshot:${p.snapshot}`, raw)
}

function checkManifest(
  input: unknown,
  p: PackPlugin,
  marketplace = false,
): PluginManifest {
  const parsed = validatePluginManifest(input)
  if (
    !parsed.ok ||
    parsed.manifest.id !== p.id ||
    parsed.manifest.version !== p.version
  )
    throw new HttpError(
      409,
      `Invalid manifest for ${p.id}@${p.version}`,
      "pack_manifest",
    )
  if (parsed.manifest.services?.exports)
    throw new HttpError(403, "Service workers require a trusted personal installation", "service_local_only")
  if (
    parsed.manifest.pricing &&
    !(marketplace && parsed.manifest.pricing.organization)
  )
    throw licenseRequired(p.id)
  if (parsed.manifest.configs?.some((c) => configIsSecret(c) && c.def))
    throw new HttpError(
      400,
      "Remove secret defaults before distribution",
      "pack_secret",
    )
  return parsed.manifest
}

function licenseRequired(id: string) {
  return new HttpError(
    402,
    `${id} requires a verified organization license`,
    "pack_license",
  )
}

async function marketplaceRelease(db: Db, p: PackPlugin) {
  const detail = await fetchDetail(db, p.id, p.version)
  const release = detail.versions.find((v) => v.version === p.version)
  if (
    !release ||
    detail.plugin.status !== "approved" ||
    (detail.security?.status ?? release.securityStatus) !== "pass" ||
    (release.securityStatus != null && release.securityStatus !== "pass")
  )
    throw new HttpError(
      403,
      `${p.id}@${p.version} is not approved or did not pass review`,
      "pack_review",
    )
  const manifest = checkManifest(detail.manifest, p, true)
  if (detail.plugin.priceCents && !manifest.pricing?.organization)
    throw licenseRequired(p.id)
  const artifact = release.artifactSha256 ?? null
  if (
    artifact
      ? !/^[a-f0-9]{64}$/.test(artifact)
      : manifest.files?.length || manifest.dashboard?.pages?.ui
  )
    throw new HttpError(
      409,
      `Missing reviewed artifact for ${p.id}`,
      "pack_artifact",
    )
  return { manifest, artifact, readme: detail.readme }
}

// What the marketplace offers a pack's marketplace pin, read off the listing
// in one request: its stable releases newest first, each marked whether a pack
// may pin it — the listing approved, the release past its security review.
// `latest` is the first of those, or null when the listing offers none. The
// listing cannot say whether a release carries the artifact its manifest
// needs, so the release a pack moves to is checked in full again
// (`marketplaceRelease`), here and at every sync.
export type PackRelease = {
  version: string
  createdAt: number
  eligible: boolean
}
export async function packReleases(db: Db, id: string) {
  const detail = await fetchDetail(db, id)
  const approved = detail.plugin.status === "approved"
  const releases: PackRelease[] = (detail.versions ?? [])
    .filter((v) => STABLE_VERSION_RE.test(v.version))
    .map((v) => ({
      version: v.version,
      createdAt: v.createdAt,
      eligible: approved && v.securityStatus === "pass",
    }))
    .sort((a, b) => compareApiVersion(b.version, a.version))
  return {
    releases,
    latest: releases.find((v) => v.eligible)?.version ?? null,
  }
}

// The release a pack moves a marketplace pin to: the one asked for, or the
// newest the marketplace offers for "latest". Refused as every sync would
// refuse it — not a stable release, not approved, review not passed, no
// organization license for a premium listing, no reviewed artifact.
export async function resolvePackRelease(
  db: Db,
  id: string,
  target: unknown,
): Promise<{ version: string; manifest: PluginManifest }> {
  let version = target
  if (target === "latest") {
    const { latest } = await packReleases(db, id)
    if (!latest)
      throw new HttpError(
        403,
        `${id} has no approved release that passed review`,
        "pack_review",
      )
    version = latest
  }
  const release = String(version)
  checkPin({ id, version: release })
  return {
    version: release,
    manifest: (await marketplaceRelease(db, { id, version: release })).manifest,
  }
}

// The pin a pack's marketplace pin becomes at another release: the same
// binding (database scope and group) and the settings the release still
// declares and accepts. A frozen local pin is not moved from here — its source
// is a checkout on the administrator's desktop, not the marketplace.
export async function movedPin(
  db: Db,
  plugins: PackPlugin[],
  id: unknown,
  target: unknown,
): Promise<{ previous: PackPlugin; pin: PackPlugin }> {
  if (typeof id !== "string" || !id)
    throw new HttpError(
      400,
      'Missing required field "plugin" (the pack plugin to update)',
      "team_pack",
    )
  const previous = plugins.find((x) => x.id === id)
  if (!previous)
    throw new HttpError(
      404,
      `${id} is not a plugin of this pack`,
      "pack_plugin_missing",
    )
  if (previous.snapshot !== undefined)
    throw new HttpError(
      409,
      `${id} is pinned to a frozen local snapshot; refresh it from the administrator's desktop (snapshot)`,
      "pack_snapshot_pin",
    )
  const release = await resolvePackRelease(db, id, target)
  if (release.version === previous.version)
    throw new HttpError(
      409,
      `${id} is already pinned to ${release.version}`,
      "pack_plugin_same",
    )
  const pin: PackPlugin = { id, version: release.version }
  if (previous.scope !== undefined) pin.scope = previous.scope
  if (previous.groupId !== undefined) pin.groupId = previous.groupId
  if (previous.settings !== undefined) pin.settings = previous.settings
  checkPin(pin)
  const gone = Object.keys(pin.settings ?? {}).filter(
    (key) => !release.manifest.configs?.some((c) => c.key === key),
  )
  if (gone.length)
    throw new HttpError(
      400,
      `${id} ${release.version} no longer declares the configuration field ${gone.join(", ")}: remove ${gone.length === 1 ? "it" : "them"} from the pack plugin before updating`,
      "pack_plugin_settings",
    )
  validatePackPluginSettings(release.manifest, pin.settings)
  return { previous, pin }
}

// Build in the author's desktop. Only the compiled HTML, declared files and
// configuration guide leave the frozen checkout, never its other contents.
async function buildUi(userId: string, root: string, ui: string) {
  const result = await opencodeExec(
    userId,
    [
      "sh",
      "-ec",
      `
    out=$(mktemp -d)
    trap 'rm -rf "$out"' EXIT
    real_root=$(realpath -- "$1")
    entry="$1/$2"
    [ -f "$entry" ] && [ ! -L "$entry" ] || exit 1
    case "$(realpath -- "$entry")" in "$real_root"/*) ;; *) exit 1 ;; esac
    printf '{}\n' > "$out/empty-tsconfig.json"
    : > "$out/empty-bunfig.toml"
    cd "$out"
    HOME="$out" bun build --compile --target=browser --no-install --no-macros --no-env-file --config="$out/empty-bunfig.toml" --tsconfig-override="$out/empty-tsconfig.json" --metafile="$out/meta.json" "$entry" --outdir "$out" >&2
    test -f "$out/meta.json" || exit 1
    jq -r '(.inputs // {}) | keys[]' "$out/meta.json" | while IFS= read -r key; do
      [ -n "$key" ] || continue
      case "$key" in /*) p="$key" ;; *) p="$out/$key" ;; esac
      [ ! -L "$p" ] || exit 1
      rp=$(realpath -- "$p") || exit 1
      case "$rp" in "$real_root"/*) ;; *) exit 1 ;; esac
    done
    set -- "$out"/*.html
    test "$#" = 1 && test -s "$1" && test "$(wc -c < "$1")" -le 33554432 || exit 1
    cat "$1"
  `,
      "pack-ui",
      root,
      ui,
    ],
    120000,
  )
  if (
    result.code ||
    !result.stdout ||
    Buffer.byteLength(result.stdout) > 33554432
  )
    throw new HttpError(
      400,
      "Failed to bundle plugin UI (32 MiB maximum)",
      "pack_ui",
    )
  return {
    name: PLUGIN_UI_FILE_NAME,
    content: fixUiScriptOrder(result.stdout),
    exec: false,
  }
}

async function buildCheckoutPayload(
  userId: string,
  frozenPath: string,
  manifest: PluginManifest,
) {
  const files = await readLocalPluginFiles(userId, frozenPath, manifest)
  const guide = await readLocalPluginConfigGuide(userId, frozenPath)
  const pageEntry = manifest.dashboard?.pages?.entry
  if (pageEntry) {
    const declared = manifest.files ?? []
    const staged = files.flatMap((item) => {
      const decl = declared.find((d) => d.name === item.name)
      return decl
        ? [{ name: item.name, source: decl.source, content: item.content, exec: item.exec }]
        : []
    })
    const bundled = await buildPluginPageServer(staged, pageEntry)
    for (const item of files) {
      if (item.name === pageEntry) {
        item.content = bundled.content
        if (bundled.usesPluginServer) item.usesPluginServer = true
      }
    }
  }
  const ui = manifest.dashboard?.pages?.ui
  const react = manifest.dashboard?.pages?.uiRuntime === "react-v1"
  if (ui && !react) files.push(await buildUi(userId, frozenPath, ui))
  const raw = JSON.stringify({
    manifest,
    files,
    guide,
    ...(react ? { reactUi: reactReceipt(manifest, files) } : {}),
  })
  if (Buffer.byteLength(raw) > MAX_PACK_SNAPSHOT_BYTES)
    throw new HttpError(413, "Plugin snapshot exceeds 1 GiB", "pack_size")
  return raw
}

async function localPayload(row: InstalledPlugin) {
  const { userId, pluginId: id, version } = row
  const manifest = checkManifest(row.manifest, { id, version })
  if (!row.localPath)
    throw new HttpError(409, "Missing local checkout", "pack_checkout")
  const root = row.applied.review?.snapshot ?? row.localPath
  const loaded = await readLocalPluginManifest(userId, root)
  const revision = await checkoutRevision(userId, loaded, true)
  const path = revision.snapshot
  if (!path) throw new HttpError(409, "Cannot freeze checkout", "pack_checkout")
  try {
    if (
      !isDeepStrictEqual(
        JSON.parse(JSON.stringify(loaded.manifest)),
        JSON.parse(JSON.stringify(manifest)),
      ) ||
      (row.applied.review && revision.revision !== row.applied.review.revision)
    )
      throw new HttpError(
        409,
        "Checkout changed; reinstall before snapshotting",
        "pack_checkout",
      )
    return await buildCheckoutPayload(userId, path, manifest)
  } finally {
    await discardSnapshot(userId, path)
  }
}

export type SnapshotSource =
  | { kind: "id"; id: string }
  | { kind: "path"; path: string }

export function parseSnapshotSource(source: unknown): SnapshotSource {
  let raw: string | null = null
  if (typeof source === "string") raw = source.trim()
  else if (
    source &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    typeof (source as { path?: unknown }).path === "string"
  )
    raw = (source as { path: string }).path.trim()
  if (!raw)
    throw new HttpError(
      400,
      "Expected snapshot source as an installed plugin ID or checkout path under /home/agent/plugins-create/",
      "pack_snapshot_source",
    )
  if (raw.startsWith("~/")) raw = `/home/agent/${raw.slice(2)}`
  if (raw.startsWith("/")) return { kind: "path", path: raw }
  return { kind: "id", id: raw }
}

export type SnapshotPreview = {
  kind: "installed" | "checkout"
  id: string
  version: string
  path?: string
  revision?: string
}

export async function resolveSnapshotPreview(
  db: Db,
  userId: string,
  source: unknown,
  agent = false,
): Promise<SnapshotPreview> {
  const user = db.userById(userId)
  if (teamMode(db) !== "team" || user?.role !== "admin" || user.disabled)
    throw new HttpError(403, "Team administrator required", "pack_admin")
  const parsed = parseSnapshotSource(source)
  if (parsed.kind === "path") {
    const rev = agent
      ? await approvedSource(db, userId, parsed.path, false)
      : await pluginRevision(userId, parsed.path, false)
    const manifest = checkManifest(rev.manifest, {
      id: rev.manifest.id,
      version: rev.manifest.version,
    })
    assertPluginCompatible(manifest)
    checkPin({ id: manifest.id, version: manifest.version })
    return {
      kind: "checkout",
      id: manifest.id,
      version: manifest.version,
      path: rev.path,
      revision: rev.revision,
    }
  }
  const row = db.installedPlugin(userId, parsed.id)
  if (!row)
    throw new HttpError(404, "Plugin not installed", "plugin_not_found")
  return { kind: "installed", id: row.pluginId, version: row.version }
}

export type PreparedSnapshot = {
  pin: PackPlugin
  manifest?: PluginManifest
  staged?: { key: string; raw: string }
}

export function validatePackPluginSettings(
  manifest: PluginManifest,
  settings: PackPlugin["settings"],
) {
  for (const [key, rule] of Object.entries(settings ?? {})) {
    const field = manifest.configs?.find((x) => x.key === key)
    if (
      !field ||
      configIsSecret(field) ||
      !validateConfigValue(field, rule.value).ok
    )
      throw new HttpError(
        400,
        `Invalid pack plugin setting "${key}" for ${manifest.id}@${manifest.version}`,
        "pack_plugin_settings",
      )
  }
}

export async function prepareSnapshotPlugin(
  db: Db,
  userId: string,
  source: unknown,
  options?: { agent?: boolean; deferStore?: boolean },
): Promise<PreparedSnapshot> {
  return serializePlugins(userId, async () => {
    const user = db.userById(userId)
    if (teamMode(db) !== "team" || user?.role !== "admin" || user.disabled)
      throw new HttpError(403, "Team administrator required", "pack_admin")
    const parsed = parseSnapshotSource(source)
    if (parsed.kind === "path") {
      const rev = options?.agent
        ? await approvedSource(db, userId, parsed.path, true)
        : await pluginRevision(userId, parsed.path, true)
      const frozenPath = rev.snapshot
      if (!frozenPath)
        throw new HttpError(409, "Cannot freeze checkout", "pack_checkout")
      try {
        const manifest = checkManifest(rev.manifest, {
          id: rev.manifest.id,
          version: rev.manifest.version,
        })
        assertPluginCompatible(manifest)
        const raw = await buildCheckoutPayload(userId, frozenPath, manifest)
        const snapshot = sha256(raw)
        const pin: PackPlugin = {
          id: manifest.id,
          version: manifest.version,
          snapshot,
        }
        checkPin(pin)
        const key = `pack_snapshot:${snapshot}`
        if (!options?.deferStore) db.setSetting(key, raw)
        return {
          pin,
          manifest,
          ...(options?.deferStore ? { staged: { key, raw } } : {}),
        }
      } finally {
        await discardSnapshot(userId, frozenPath)
      }
    }
    const id = parsed.id
    const row = db.installedPlugin(userId, id)
    if (!row)
      throw new HttpError(404, "Plugin not installed", "plugin_not_found")
    const pin: PackPlugin = { id, version: row.version }
    if (row.source === "marketplace") {
      checkPin(pin)
      const release = await marketplaceRelease(db, pin)
      return { pin, manifest: release.manifest }
    }
    const state = managedPlugin(db, userId, id)
    if (state?.snapshot && !row.localPath) {
      const p: PackPlugin = { ...pin, snapshot: state.snapshot }
      validatePackPlugin(db, p)
      const existing = frozenPlugin(db, state.snapshot, id, row.version)
      return { pin: p, manifest: existing.manifest }
    }
    const raw = await localPayload(row)
    const snapshot = sha256(raw)
    const key = `pack_snapshot:${snapshot}`
    if (!options?.deferStore) db.setSetting(key, raw)
    return {
      pin: { ...pin, snapshot },
      manifest: checkManifest(row.manifest, { id, version: row.version }),
      ...(options?.deferStore ? { staged: { key, raw } } : {}),
    }
  })
}

export async function snapshotPlugin(
  db: Db,
  userId: string,
  source: unknown,
): Promise<PackPlugin> {
  const prepared = await prepareSnapshotPlugin(db, userId, source, {
    deferStore: false,
  })
  return prepared.pin
}

// Installs keep a manifest in the form it reached them: a marketplace install
// keeps it as published, a checkout or pack install keeps what the validator
// returned on the day, and the pack holds what the validator returns today.
// The validator names every optional default a manifest leaves out, and adds
// new ones over time, so a release published before an optional field existed
// is not deep-equal to its own validated copy: the same version, refused as
// "1.0.0 vs 1.0.0". Both sides therefore go through the validator before they
// are compared. One the validator refuses is the same release only when it is
// deep-equal as it is.
function sameManifest(stored: unknown, release: unknown): boolean {
  if (isDeepStrictEqual(stored, release)) return true
  const canonical = (input: unknown) => {
    const parsed = validatePluginManifest(input)
    return parsed.ok ? JSON.parse(JSON.stringify(parsed.manifest)) : null
  }
  const left = canonical(stored)
  const right = canonical(release)
  return left !== null && right !== null && isDeepStrictEqual(left, right)
}

const CONFLICT = "pack_plugin_conflict"
const packSource = (p: PackPlugin) =>
  p.snapshot !== undefined ? "a frozen local snapshot" : "the marketplace"
const installSource = (row: InstalledPlugin) =>
  row.source === "local" ? "a local checkout" : "the marketplace"

// A pack never replaces a personal install: on its first contact with one it
// adopts the identical release and refuses any other. An install it adopted is
// then held like any pack install, and follows the pack to the releases the
// administrator moves it to. The versions read the same in every case but
// one, so the refusal names what differs and what would resolve it.
function personalConflict(
  row: InstalledPlugin,
  p: PackPlugin,
  difference: string,
  remedy: string,
) {
  return new HttpError(
    409,
    `Plugin conflict for ${row.pluginId}: this account has a personal install (${row.version} from ${installSource(row)}) but the pack pins ${p.version} from ${packSource(p)}; ${difference}. A pack never replaces a personal install: ${remedy}.`,
    CONFLICT,
  )
}

const versionConflict = (row: InstalledPlugin, p: PackPlugin) =>
  personalConflict(
    row,
    p,
    "the versions differ",
    `update or uninstall it, or pin ${row.version}`,
  )
const sourceConflict = (row: InstalledPlugin, p: PackPlugin) =>
  personalConflict(
    row,
    p,
    "the sources differ",
    "uninstall it, or pin the source it was installed from",
  )
const contentConflict = (row: InstalledPlugin, p: PackPlugin) =>
  personalConflict(
    row,
    p,
    `the installed copy is not the ${row.version} release the pack pins (same version and source, different content)`,
    "reinstall or uninstall it, or pin what is installed",
  )

// The caller resolves assignments, opt-outs and dependencies. Each invocation
// supplies the full desired set; revocations precede fallible release lookups.
export async function syncPackPlugins(
  db: Db,
  userId: string,
  plugins: PackPlugin[],
): Promise<void> {
  return serializePlugins(userId, async () => {
    const user = db.userById(userId)
    if (!user || user.disabled || (plugins.length && teamMode(db) !== "team"))
      throw new HttpError(
        403,
        "Pack deployment requires an active team account",
        "pack_user",
      )
    const wanted = new Map<string, PackPlugin>()
    for (const p of plugins) {
      checkPin(p)
      const other = wanted.get(p.id)
      if (
        other &&
        (other.version !== p.version ||
          other.snapshot !== p.snapshot ||
          (other.scope ?? "personal") !== (p.scope ?? "personal") ||
          other.groupId !== p.groupId)
      )
        throw new HttpError(
          409,
          `Plugin conflict for ${p.id}: pinned twice for this account with different versions or bindings (${other.version} ${other.scope ?? "personal"} vs ${p.version} ${p.scope ?? "personal"})`,
          CONFLICT,
        )
      wanted.set(p.id, p)
    }
    for (const row of db.installedPlugins(userId)) {
      const id = row.pluginId
      if (wanted.has(id)) continue
      const state = managedPlugin(db, userId, id)
      if (!state) continue
      const enable = state.personalEnabled ?? false
      if (row.enabled !== enable)
        await setPluginEnabled(db, user, row, enable, packSync)
      if (!state.retired)
        saveManagedPlugin(
          db,
          userId,
          id,
          state.personalEnabled === undefined
            ? { ...state, retired: true }
            : null,
        )
      if (state.personalEnabled && state.settings)
        await reapplyPluginConfig(db, user, row)
    }

    const graph = installedGraph(db.installedPlugins(userId))
    const plans = new Map<string, () => Promise<void>>()
    for (const p of wanted.values()) {
      const { id, version, snapshot } = p
      const row = db.installedPlugin(userId, id)
      const state = row && managedPlugin(db, userId, id)
      // `adopted`: an install that began as the person's own and that the pack
      // took over at the release it pinned. The person keeps their on/off
      // choice and gets the install back when the pack stops providing it;
      // which release it runs is the pack's for as long as it holds it, so a
      // release the pack moved to is followed, never refused as a conflict
      // with a personal choice — the person cannot change it themselves, and a
      // refusal here would leave the install on a release no one could move.
      const adopted = !!row && !!state && state.personalEnabled !== undefined
      const personal = row && (!state || adopted)
      if (personal && row.version !== version && !adopted)
        throw versionConflict(row, p)
      if (personal && (row.source === "local") !== !!snapshot)
        throw sourceConflict(row, p)
      const frozen =
        snapshot !== undefined ? frozenPlugin(db, snapshot, id, version) : null
      const market = frozen ? null : await marketplaceRelease(db, p)
      const organizationId = market?.manifest.pricing
        ? await reserve(db, id, version)
        : undefined
      const manifest = (frozen ?? market)?.manifest
      if (!manifest)
        throw new HttpError(409, `Missing release: ${id}`, "pack_manifest")
      const pin: ManagedPlugin = frozen
        ? { snapshot }
        : { artifact: market?.artifact }
      pin.settings = p.settings
      for (const [key, rule] of Object.entries(p.settings ?? {})) {
        const field = manifest.configs?.find((x) => x.key === key)
        if (
          !field ||
          configIsSecret(field) ||
          !validateConfigValue(field, rule.value).ok
        )
          throw Error("Invalid pack configuration")
      }
      const identical =
        row &&
        row.version === version &&
        row.source === (frozen ? "local" : "marketplace") &&
        sameManifest(row.manifest, manifest) &&
        (state
          ? state.snapshot === snapshot && state.artifact === pin.artifact
          : !frozen || sha256(await localPayload(row)) === snapshot)
      if (personal) {
        // An adopted install follows the pack's release; a personal one the
        // pack has not taken over is adopted only as the exact release.
        if (!identical && !adopted) throw contentConflict(row, p)
        pin.personalEnabled = state?.personalEnabled ?? row.enabled
      }
      graph.set(id, { manifest, enabled: true })
      plans.set(id, async () => {
        let installed = row
        if (!identical) {
          const options: PluginInstallOptions = {
            [packSync]: pin,
            // marketplaceRelease has checked the approved listing and exact
            // version's review. A frozen local copy has no such authority.
            configurationReviewed: !!market && !frozen,
          }
          if (frozen)
            Object.assign(options, {
              source: "local",
              files: frozen.files,
              reactPin: frozen.reactUi?.runtimeDigest,
              guide: frozen.guide,
            })
          else if (pin.artifact) {
            const fetched = await fetchPluginArtifact(
              db,
              id,
              version,
              undefined,
              pin.artifact,
              organizationId,
              { expectedRepo: manifest.repo },
            )
            options.archive = fetched.tarballPath
            options.requireManifestMatch = fetched.source === "github_release"
            options.configGuideSha256 = fetched.configGuideSha256
            options.artifactMeta = {
              sha256: fetched.sha256,
              source: fetched.source ?? "marketplace_r2",
              ...(fetched.configGuideSha256 !== undefined
                ? { configGuideSha256: fetched.configGuideSha256 }
                : {}),
            }
          } else {
            options.archive = null
          }
          installed = await applyPluginInstall(
            db,
            user,
            {
              id,
              version,
              manifest,
              status: "approved",
              downloads: 0,
              readme: market?.readme ?? null,
            },
            options,
          )
        } else if (
          !state ||
          state.retired ||
          !isDeepStrictEqual(state.settings, p.settings)
        )
          saveManagedPlugin(db, userId, id, pin)
        if (identical && installed?.enabled && (p.settings || state?.settings))
          await reapplyPluginConfig(db, user, installed)
        if (installed?.applied.init?.ok === false) {
          const failure = new HttpError(
            502,
            `Plugin setup failed for ${id}; retry sync`,
            "pack_setup",
          )
          if (!identical) throw failure
          await retryPluginSetup(db, user, installed).catch(() => {
            throw failure
          })
          installed = db.installedPlugin(userId, id)
        }
        if (installed && !installed.enabled)
          await setPluginEnabled(db, user, installed, true, packSync)
      })
    }
    const issues = conflicts(graph, new Set(plans.keys()))
    const blocked = issues.filter((e) => {
      const consumer = wanted.get(e.consumer)
      const provider = wanted.get(e.provider)
      return (
        e.status !== "incompatible" ||
        !provider ||
        !consumer ||
        !!provider.snapshot ||
        !!consumer.snapshot ||
        consumer.dependencyOverrides?.[e.provider] !== provider.version
      )
    })
    if (blocked.length) throw refusal(blocked)
    for (const id of dependencyOrder(graph)) await plans.get(id)?.()
    saveDependencies(db, userId, { approved: issues })
  })
}
