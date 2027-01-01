import {
  type ManifestPurpose,
  type PluginManifest,
  parsePluginManifest,
  readTarStream,
  type TarWanted,
} from "@open-bot/plugin-kit"
import { opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import { sha256 } from "./passwords"
import { readLocalPluginManifest } from "./plugin-local"

export const MAX_PLUGIN_SNAPSHOT_BYTES = 1024 * 1024 * 1024

// One bounded desktop read. Never invoke the project's package manager, Git
// filters or build hooks to identify unreviewed code. Hash tests and untracked
// files too. A frozen copy preserves relative imports across desktop rebuilds.
export const revisionScript = `
import os, sys, json, hashlib, stat, tempfile, shutil
root, freeze = sys.argv[1:]
rows = []
total = 0
dest = None
manifest = None
docs = {}
MAX_BYTES = ${MAX_PLUGIN_SNAPSHOT_BYTES}
CHUNK = 1048576
if freeze:
    os.makedirs(freeze, mode=0o700, exist_ok=True)
    dest = tempfile.mkdtemp(dir=freeze)
def failed(err): raise err
try:
    for directory, dirs, files, fd in os.fwalk(root, onerror=failed):
        for name in list(dirs):
            if name in ('.git', 'node_modules'): dirs.remove(name)
            elif not stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                sys.exit('remove linked directories before review')
        for name in files:
            if name == '.git': continue
            path = os.path.relpath(os.path.join(directory,name), root)
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            total += st.st_size
            if not stat.S_ISREG(st.st_mode): sys.exit('review requires regular files, no links')
            if len(rows)>=4096 or len(path)>512 or total>MAX_BYTES:
                sys.exit('review requires at most 4096 files, 512-character paths and 1 GiB')
            h = hashlib.sha256()
            read_bytes = 0
            out = None
            target = None
            if dest:
                target = os.path.join(dest, path)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                out = open(target, 'xb')
            doc_chunks = [] if path in ('CONFIG.md','DIRECTIVE.md') and st.st_size<=262144 else None
            manifest_chunks = [] if path == 'open-bot.plugin.json' else None
            try:
                with os.fdopen(os.open(name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK, dir_fd=fd), 'rb') as f:
                    while True:
                        chunk = f.read(CHUNK)
                        if not chunk: break
                        read_bytes += len(chunk)
                        if read_bytes > st.st_size:
                            sys.exit('source changed while reading')
                        h.update(chunk)
                        if doc_chunks is not None: doc_chunks.append(chunk)
                        if out is not None: out.write(chunk)
                        if manifest_chunks is not None:
                            if read_bytes > 1048576: sys.exit('manifest too large')
                            manifest_chunks.append(chunk)
            finally:
                if out is not None: out.close()
            if read_bytes != st.st_size: sys.exit('source changed while reading')
            if manifest_chunks is not None:
                manifest = b''.join(manifest_chunks).decode('utf8')
            if doc_chunks is not None: docs[path]=b''.join(doc_chunks).decode('utf8',errors='replace')
            rows.append([path, h.hexdigest()])
            if target is not None:
                os.chmod(target, 0o500 if st.st_mode & 0o111 else 0o400)
    print(json.dumps([sorted(rows),dest,manifest,docs]))
except BaseException:
    if dest: shutil.rmtree(dest,ignore_errors=True)
    raise
`

export const snapshotRoot = "/home/agent/.open-bot/reviewed-plugins"

export async function discardSnapshot(userId: string, path?: string) {
  if (
    !path?.startsWith(`${snapshotRoot}/`) ||
    !/^tmp[\w-]+$/.test(path.slice(snapshotRoot.length + 1))
  )
    return
  await opencodeExec(userId, ["rm", "-rf", "--", path], 10000).catch(() => {})
}

export async function pluginRevision(
  userId: string,
  path: string,
  freeze = false,
  purpose: ManifestPurpose = "install",
) {
  const loaded = await readLocalPluginManifest(userId, path, purpose)
  if (
    !/^\/home\/agent\/plugins-create\/[a-z0-9][a-z0-9-]{1,62}$/.test(
      loaded.path,
    )
  )
    throw new HttpError(
      400,
      "Review a checkout in ~/plugins-create/<slug>",
      "review_path",
    )
  return checkoutRevision(userId, loaded, freeze, purpose)
}

// Dashboard reinstalls may also come from legacy paths outside plugins-create.
export async function checkoutRevision(
  userId: string,
  loaded: Awaited<ReturnType<typeof readLocalPluginManifest>>,
  freeze = false,
  purpose: ManifestPurpose = "install",
) {
  if (
    snapshotRoot.startsWith(`${loaded.path}/`) ||
    loaded.path === snapshotRoot
  )
    throw new HttpError(400, "Choose a plugin subdirectory", "review_path")
  const result = await opencodeExec(
    userId,
    [
      "python3",
      "-I",
      "-c",
      revisionScript,
      loaded.path,
      freeze ? snapshotRoot : "",
    ],
    180000,
  )
  if (result.code !== 0)
    throw new HttpError(
      409,
      `Cannot snapshot plugin: ${result.stderr.trim().slice(-240)}`,
      "review_source",
    )
  const [rows, snapshot, raw, docs] = JSON.parse(result.stdout) as [
    [string, string][],
    string | null,
    string,
    Record<string,string>?,
  ]
  const parsed = parsePluginManifest(raw ?? "", purpose)
  const files = new Map(rows)
  if (
    !parsed.ok ||
    JSON.stringify(parsed.manifest) !== JSON.stringify(loaded.manifest) ||
    files.get("open-bot.plugin.json") !== sha256(raw) ||
    loaded.manifest.files?.some((f) => !files.has(f.source))
  ) {
    await discardSnapshot(userId, snapshot ?? undefined)
    throw new HttpError(
      409,
      "Manifest and declared sources must be regular checkout files outside .git and node_modules",
      "review_source",
    )
  }
  return { ...loaded, files, snapshot, ...(docs ? { docs } : {}), revision: sha256(JSON.stringify(rows)) }
}

export type PluginRevision = Awaited<ReturnType<typeof pluginRevision>>

// The marketplace reads the tag, not the working directory. Check all files,
// including undeclared imports and optional CONFIG.md, without extracting it.
export async function verifyReviewTag(
  source: PluginRevision,
  manifest: PluginManifest,
) {
  if (
    JSON.stringify(source.manifest) !== JSON.stringify(manifest) ||
    manifest.repo.split("/").some((part) => part === "." || part === "..")
  )
    throw new HttpError(
      409,
      "Publish manifest differs from the reviewed plugin",
      "review_manifest",
    )
  const response = await fetch(
    `https://codeload.github.com/${manifest.repo}/tar.gz/refs/tags/v${encodeURIComponent(manifest.version)}`,
    { redirect: "error", signal: AbortSignal.timeout(180000) },
  )
  if (!response.ok || !response.body)
    throw new HttpError(
      409,
      "Cannot verify the GitHub release tag against the council review",
      "review_tag",
    )
  const wanted = new Map<string, TarWanted>()
  const read = await readTarStream(
    response.body.pipeThrough(new DecompressionStream("gzip")),
    wanted,
    {
      maxUnpackedBytes: MAX_PLUGIN_SNAPSHOT_BYTES,
      maxEntryBytes: 0,
      tooLarge: "release exceeds review budget",
      nameOf(name) {
        const file = name.replace(/^[^/]+\//, "")
        if (file && !file.endsWith("/")) {
          if (!source.files.has(file))
            throw new HttpError(
              409,
              "Release contains an unreviewed file",
              "review_tag",
            )
          wanted.set(file, "digest")
        }
        return file
      },
    },
  )
  if (
    "detail" in read ||
    read.duplicated.size ||
    read.entries.size !== source.files.size ||
    [...read.entries].some(
      ([path, result]) =>
        !("sha256" in result) || result.sha256 !== source.files.get(path),
    )
  )
    throw new HttpError(
      409,
      "Release files differ from the reviewed checkout; check ignored files and the tag",
      "review_tag",
    )
}
