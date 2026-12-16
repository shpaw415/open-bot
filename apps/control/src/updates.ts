import { version as current } from "../../../package.json"

const supported =
  process.env.OPEN_BOT_IN_DOCKER === "1" &&
  process.env.CONTROL_CONTAINER === "open-bot"
const worker = "open-bot-update"
type Release = { latest: string; available: boolean; digest: string }
type Metadata = {
  tag_name: string
  draft: boolean
  prerelease: boolean
  assets: { name: string; digest: string }[]
}

export function stableRelease(data: Metadata, installed = current): Release {
  if (
    data.draft !== false ||
    data.prerelease !== false ||
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(data.tag_name)
  )
    throw Error("Invalid stable release")
  const latest = data.tag_name.slice(1)
  const digest =
    data.assets.find((a) => a.name === "open-bot.tar.gz")?.digest ?? ""
  return {
    latest,
    available: Bun.semver.order(latest, installed) > 0,
    digest: /^sha256:[a-f0-9]{64}$/.test(digest) ? digest.slice(7) : "",
  }
}

async function lookup() {
  const r = await fetch(
    "https://api.github.com/repos/shpaw415/open-bot/releases/latest",
    {
      headers: { "User-Agent": "open-bot-updater" },
      signal: AbortSignal.timeout(5000),
    },
  )
  if (r.status === 404) return null
  if (!r.ok) throw Error("GitHub unavailable")
  return stableRelease((await r.json()) as Metadata)
}

let checked = 0
let release: Release | null = null
let offline = false
let checking: Promise<void> | undefined
function refresh(force: boolean) {
  if (checking) return checking
  if (!force && Date.now() - checked < (offline ? 60000 : 3600000)) return
  checking = lookup()
    .then(
      (result) => {
        release = result
        offline = false
      },
      () => {
        offline = true
      },
    )
    .finally(() => {
      checked = Date.now()
      checking = undefined
    })
  return checking
}

async function docker(...args: string[]) {
  const proc = Bun.spawn(["docker", ...args], {
    stdout: "pipe",
    stderr: "ignore",
    timeout: 5000,
  })
  const output = await new Response(proc.stdout).text()
  if ((await proc.exited) !== 0) throw Error("Docker unavailable")
  return output.trim()
}

type Job = {
  target: string
  step: number
  state: "running" | "failed" | "done" | "warning"
}
async function status() {
  if (!supported) return null
  const file = Bun.file("/data/update-status.json")
  if (!(await file.exists())) return null
  const job = (await file.json()) as Job
  if (
    job.state === "running" &&
    !(await docker("ps", "--filter", `name=^/${worker}$`, "-q"))
  ) {
    const last = (await file.json()) as Job
    if (last.state === "running") last.state = "failed"
    return last
  }
  return job
}

async function launch(target: Release) {
  const [info] = JSON.parse(await docker("inspect", "open-bot"))
  const labels = info.Config.Labels
  const dir = labels["com.docker.compose.project.working_dir"]
  const project = labels["com.docker.compose.project"]
  if (
    !dir?.endsWith("/deploy") ||
    !project ||
    info.Config.Image !== `${project}-open-bot` ||
    labels["com.docker.compose.project.config_files"] !== `${dir}/compose.yml`
  )
    throw Error("Unsupported deployment")
  await docker(
    "run",
    "--rm",
    "-d",
    "--name",
    worker,
    "--volumes-from",
    "open-bot",
    "--mount",
    `type=bind,src=${dir},dst=${dir},readonly`,
    info.Image,
    "bash",
    "/app/scripts/release-update.sh",
    target.latest,
    target.digest,
    dir,
    project,
    info.Image,
  )
}

let starting = false
export async function handleUpdates(req: Request, url: URL) {
  const error = (message: string, status: number) =>
    Response.json({ error: message }, { status })
  try {
    if (req.method === "GET") {
      const job = await status()
      if (job?.state !== "running")
        await refresh(url.searchParams.has("refresh"))
      return Response.json(
        {
          current,
          checked,
          starting,
          offline,
          latest: release?.latest,
          available: release?.available,
          verifiedAsset: !!release?.digest,
          supported,
          job,
        },
        { headers: { "Cache-Control": "no-store" } },
      )
    }
    if (req.method !== "POST") return error("Method not allowed", 405)
    if (!supported) return error("Requires Docker Compose", 409)
    if (req.headers.get("x-open-bot-update") !== "confirm")
      return error("Confirmation required", 403)
    const body = (await req.json().catch(() => null)) as {
      target?: string
    } | null
    if (starting) return error("Update already starting", 409)
    starting = true
    try {
      if ((await status())?.state === "running")
        return error("Update already running", 409)
      await refresh(true)
      if (
        offline ||
        !release?.available ||
        !release.digest ||
        release.latest !== body?.target
      )
        return error("Check for updates again before installing.", 409)
      await launch(release)
      return Response.json({ ok: true }, { status: 202 })
    } finally {
      starting = false
    }
  } catch {
    return error("Check Docker and the host Compose configuration.", 503)
  }
}
