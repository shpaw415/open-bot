import {
  type PluginManifest,
  parsePluginManifest,
  readTarStream,
  type TarWanted,
} from "@open-bot/plugin-kit"
import { opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import { sha256 } from "./passwords"
import { readLocalPluginManifest } from "./plugin-local"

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
            if len(rows)>=2048 or len(path)>512 or total>32*1024*1024:
                sys.exit('review requires at most 2048 files, 512-character paths and 32 MiB')
            with os.fdopen(os.open(name, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd),'rb') as f:
                data = f.read(st.st_size+1)
            if len(data)!=st.st_size: sys.exit('source changed while reading')
            if path == 'open-bot.plugin.json':
                if len(data)>524288: sys.exit('manifest too large')
                manifest = data.decode('utf8')
            rows.append([path, hashlib.sha256(data).hexdigest()])
            if dest:
                target = os.path.join(dest,path)
                os.makedirs(os.path.dirname(target),exist_ok=True)
                with open(target,'xb') as f: f.write(data)
                os.chmod(target,0o500 if st.st_mode & 0o111 else 0o400)
    print(json.dumps([sorted(rows),dest,manifest]))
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
) {
  const loaded = await readLocalPluginManifest(userId, path)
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
  return checkoutRevision(userId, loaded, freeze)
}

// Dashboard reinstalls may also come from legacy paths outside plugins-create.
export async function checkoutRevision(
  userId: string,
  loaded: Awaited<ReturnType<typeof readLocalPluginManifest>>,
  freeze = false,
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
    30000,
  )
  if (result.code !== 0)
    throw new HttpError(
      409,
      `Cannot snapshot plugin: ${result.stderr.trim().slice(-240)}`,
      "review_source",
    )
  const [rows, snapshot, raw] = JSON.parse(result.stdout) as [
    [string, string][],
    string | null,
    string,
  ]
  const parsed = parsePluginManifest(raw ?? "")
  const files = new Map(rows)
  if (
    !parsed.ok ||
    JSON.stringify(parsed.manifest) !== JSON.stringify(loaded.manifest) ||
    !files.has("open-bot.plugin.json") ||
    loaded.manifest.files?.some((f) => !files.has(f.source))
  ) {
    await discardSnapshot(userId, snapshot ?? undefined)
    throw new HttpError(
      409,
      "Manifest and declared sources must be regular checkout files outside .git and node_modules",
      "review_source",
    )
  }
  return { ...loaded, files, snapshot, revision: sha256(JSON.stringify(rows)) }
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
    { redirect: "error", signal: AbortSignal.timeout(30000) },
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
      maxUnpackedBytes: 40 * 1024 * 1024,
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
