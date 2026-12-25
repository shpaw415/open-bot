import type { InstalledPlugin } from "@open-bot/db"
import type { PluginManifest } from "@open-bot/plugin-kit"
import type { PluginToolFile } from "./docker"
import { HttpError } from "./http-error"
import { readLocalPluginFiles, readLocalPluginManifest } from "./plugin-local"
import { reactFiles, reactReceipt, verifyReceipt } from "./plugin-react"
import { checkoutRevision } from "./plugin-revision"

export async function checkReactSnapshot(row: InstalledPlugin) {
  const { review, reactUi } = row.applied
  if (review && review.revision === reactUi?.revision) {
    const loaded = await readLocalPluginManifest(row.userId, review.snapshot)
    if (
      loaded.path === review.snapshot &&
      (await checkoutRevision(row.userId, loaded)).revision === review.revision
    )
      return review.snapshot
  }
  throw new HttpError(
    409,
    "React source changed. Review the checkout again.",
    "plugin_react_revision",
  )
}

// A private pin has already been verified by frozenPlugin. An adopted personal
// installation still has a receipt for the unbundled, reviewed server.
export async function recoverReactFiles(
  row: InstalledPlugin,
  manifest: PluginManifest,
  frozen: PluginToolFile[] | undefined,
  readReviewed = async () =>
    readLocalPluginFiles(
      row.userId,
      await checkReactSnapshot(row),
      manifest,
      row.applied.reactUi?.runtimeDigest,
    ),
) {
  const entry = manifest.dashboard?.pages?.entry
  const local = row.source === "local" && row.localPath
  if (!entry || (local && !row.applied.review) || (!local && !frozen))
    throw new HttpError(
      409,
      "Missing approved React source",
      "plugin_react_revision",
    )
  const files = local ? await readReviewed() : frozen!
  const receipt = reactReceipt(
    manifest,
    files,
    row.applied.review?.revision,
    row.applied.reactUi?.runtimeDigest,
  )
  verifyReceipt(row.applied.reactUi, receipt)
  return reactFiles(files, receipt, entry)
}
