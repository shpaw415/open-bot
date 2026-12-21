import type { Db } from "@open-bot/db"
import { type PluginManifest, parsePluginManifest } from "@open-bot/plugin-kit"
import type { WorkerSource } from "../../../../packages/plugin-kit/src/worker-pilot"
import { personalMutation } from "../pack-state"
import { approvedSource } from "../plugin-council"
import { readLocalPluginFiles } from "../plugin-local"
import { reviewForCouncil } from "../plugin-review-state"
import { discardSnapshot } from "../plugin-revision"
import {
  type Approval,
  digest,
  objectInput,
  objectInputV2,
  prepare,
  runtime,
  unavailable,
} from "./placement"

type Snapshot = {
  user: string
  path: string
  council: string
  approvedAt: number
  revision: string
  manifest: PluginManifest
  source: string
}

// A caller cannot substitute a module while keeping a valid council revision.
const captured = new WeakMap<Snapshot, string>()

// Only this authoring step touches a running desktop. The closed council must
// cover the exact bytes copied from the frozen checkout.
export async function captureWorker(
  db: Db,
  user: string,
  path: string,
  council: string,
): Promise<Snapshot> {
  const frozen = await approvedSource(db, user, path, true, "author")
  try {
    if (!frozen.snapshot || !frozen.manifest.worker) throw unavailable()
    const [file] = await readLocalPluginFiles(
      user,
      frozen.snapshot,
      frozen.manifest,
    )
    const declared = frozen.manifest.files?.[0]
    if (
      !file ||
      !declared ||
      file.exec ||
      digest(file.content) !== frozen.files.get(declared.source)
    )
      throw unavailable()
    const snapshot = {
      user,
      path: frozen.path,
      council,
      approvedAt: reviewForCouncil(db, user, council)?.approvedAt ?? 0,
      revision: frozen.revision,
      manifest: frozen.manifest,
      source: file.content,
    }
    assertReviewed(db, snapshot)
    captured.set(snapshot, digest(JSON.stringify(snapshot)))
    return snapshot
  } finally {
    await discardSnapshot(user, frozen.snapshot ?? undefined)
  }
}

export function assertReviewed(db: Db, snapshot: Snapshot) {
  const { user, path, council, revision } = snapshot
  const review = reviewForCouncil(db, user, council)
  const owner = db.userById(user)
  if (
    !owner ||
    owner.disabled ||
    !review?.approvedAt ||
    review.approvedAt !== snapshot.approvedAt ||
    review.path !== path ||
    review.revision !== revision ||
    db.councilById(council, user)
  )
    throw unavailable()
}

// The adapter pilot has one dispatch per installation. Refuse a wider
// declaration until the broker can bind every operation independently.
export function member(snapshot: Snapshot): Approval {
  const { manifest, source, user, revision } = snapshot
  const worker = manifest.worker
  if (!worker) throw unavailable()
  const base = {
    account: user,
    installation: manifest.id,
    revision,
    source,
    digest: digest(source),
    authority: "probe",
    trust: "operator-approved-local" as const,
    entry: worker.entry,
  }
  if (worker.objects?.length === 1)
    return {
      ...base,
      input: worker.objects[0].version === 2 ? objectInputV2 : objectInput,
      target: { effect: "object.commit" },
    }
  if (worker.exports?.length === 1 && worker.exports[0].methods.length === 1) {
    return {
      ...base,
      input: worker.exports[0].methods[0].request,
      target: { effect: "database.receipt" },
    }
  }
  const trigger = worker.triggers?.[0],
    service = worker.imports?.[0]
  if (
    !trigger ||
    !service ||
    worker.triggers?.length !== 1 ||
    worker.imports?.length !== 1 ||
    service.methods.length !== 1
  )
    throw unavailable()
  const request = service.methods[0].request
  return {
    ...base,
    input: trigger.input ?? request,
    target: { binding: trigger.binding, operation: trigger.operation, request },
  }
}

export function buildBundle(snapshot: Snapshot, image: string) {
  const parsed = parsePluginManifest(
    JSON.stringify(snapshot.manifest),
    "author",
  )
  if (
    !parsed.ok ||
    !parsed.manifest.worker ||
    !/^sha256:[a-f0-9]{64}$/.test(image)
  )
    throw unavailable()
  const clean = { ...snapshot, manifest: parsed.manifest }
  const approval = member(clean)
  const placement = {
    account: clean.user,
    generation: clean.revision,
    members: [approval],
  }
  const compiled = prepare(placement, image).slots[0].source
  const payload = JSON.stringify({ snapshot: clean, image, runtime, compiled })
  return { payload, digest: digest(payload), placement }
}

export function verifyBundle(
  payload: string,
  expected: string,
  user: string,
  plugin: string,
  image: string,
) {
  if (digest(payload) !== expected) throw unavailable()
  const data = JSON.parse(payload)
  const snapshot: Snapshot = data.snapshot
  if (
    !snapshot.council ||
    !snapshot.approvedAt ||
    !snapshot.revision ||
    snapshot.user !== user ||
    snapshot.manifest.id !== plugin ||
    data.image !== image ||
    JSON.stringify(data.runtime) !== JSON.stringify(runtime)
  )
    throw unavailable()
  return snapshot
}

async function typecheck(entry: string, source: string) {
  const child = Bun.spawn(
    [process.execPath, "--no-install", `${import.meta.dir}/typecheck.ts`],
    {
      stdin: new Blob([JSON.stringify({ entry, source })]),
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10000,
      killSignal: "SIGKILL",
      env: {},
    },
  )
  if ((await child.exited) !== 0) throw Error("Worker type check failed")
}

// Only a verified capture can reach this probe. Require the owner-approved
// digest before execution. No broker access, shared instance process cap.
export async function stageWorker(
  db: Db,
  snapshot: Snapshot,
  image: string,
  operatorDigest: string,
  sample: unknown,
  probe: (member: Approval, sample: unknown) => Promise<void>,
  stopped: AbortSignal,
  authorize?: () => void,
) {
  const copy = structuredClone(snapshot)
  if (captured.get(snapshot) !== digest(JSON.stringify(copy)))
    throw unavailable()
  const {
    user,
    manifest: { id },
  } = copy
  return personalMutation(db, user, id, async () => {
    stopped.throwIfAborted()
    authorize?.()
    assertReviewed(db, copy)
    const row = db.installedPlugin(user, id)
    if (
      row &&
      (!row.applied.worker ||
        !Object.hasOwn(row.manifest, "worker") ||
        !db.workers.deployment(row.id))
    )
      throw unavailable()
    const built = buildBundle(copy, image)
    if (built.digest !== operatorDigest) throw unavailable()
    const m = built.placement.members[0]
    await typecheck(m.entry, m.source)
    stopped.throwIfAborted()
    authorize?.()
    await probe(m, sample)
    stopped.throwIfAborted()
    return db.atomic(() => {
      authorize?.()
      assertReviewed(db, copy)
      if (db.installedPlugin(user, id)?.frameRevision !== row?.frameRevision)
        throw unavailable()
      return db.workers.stage(
        user,
        id,
        row?.frameRevision ?? null,
        built.payload,
      )
    })
  })
}

// A two-file release can travel through the owner's browser without a
// desktop. Reconstruct the exact checkout inventory used by pluginRevision.
// Additional files require a frozen desktop capture instead.
export async function reviewedWorker(
  db: Db,
  user: string,
  source: WorkerSource,
) {
  const { council, upload } = source
  if (typeof council !== "string" || !/^[a-zA-Z0-9:_-]{1,128}$/.test(council))
    throw unavailable()
  const review = reviewForCouncil(db, user, council)
  if (
    !review?.approvedAt ||
    db.councilById(council, user) ||
    !/^\/home\/agent\/plugins-create\/[a-z0-9][a-z0-9-]{1,62}$/.test(
      review.path,
    )
  )
    throw unavailable()
  if (!upload) return captureWorker(db, user, review.path, council)
  const { manifest: raw, filename, source: code } = upload
  if (
    typeof raw !== "string" ||
    typeof code !== "string" ||
    typeof filename !== "string" ||
    Buffer.from(raw).toString() !== raw ||
    Buffer.from(code).toString() !== code
  )
    throw unavailable()
  const parsed = parsePluginManifest(raw, "author")
  if (
    !parsed.ok ||
    !parsed.manifest.worker ||
    parsed.manifest.files?.length !== 1 ||
    parsed.manifest.files[0].source !== filename ||
    filename.includes("/") ||
    filename === "open-bot.plugin.json"
  )
    throw unavailable()
  const files = [
    ["open-bot.plugin.json", digest(raw)],
    [filename, digest(code)],
  ].sort(([a], [b]) => (a < b ? -1 : 1))
  const snapshot = {
    user,
    path: review.path,
    council,
    approvedAt: review.approvedAt,
    revision: digest(JSON.stringify(files)),
    manifest: parsed.manifest,
    source: code,
  }
  assertReviewed(db, snapshot)
  captured.set(snapshot, digest(JSON.stringify(snapshot)))
  return snapshot
}
