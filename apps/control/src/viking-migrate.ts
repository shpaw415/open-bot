import type { Db } from "@open-bot/db"
import { endpoint, isRunning } from "./docker"
import { names } from "./env"
import { HttpError } from "./http-error"
import { sharedVikingActive } from "./team"
import { createVikingSkills } from "./viking-skills"
import {
  buildUpstreamHeaders,
  resolveSharedVikingUpstream,
  vikingEmployeeUserId,
  vikingPersonalSkillsRoot,
} from "./viking-target"
import { COMPANY_ACCOUNT_ID } from "./viking-uri"
import { vikingUserKey } from "./viking-user"

export type PersonalImportOptions = {
  userId: string
  includeSkills?: boolean
  includeResources?: boolean
  targetProjectSlug?: string | null
  fetchImpl?: typeof fetch
}

export type PersonalImportReport = {
  userId: string
  skillsImported: string[]
  skillsSkipped: string[]
  resourcesImported: string[]
  resourcesFailed: string[]
  note?: string
}

async function listSourceResourcesRecursive(
  base: string,
  headers: Record<string, string>,
  uri: string,
  fetchImpl: typeof fetch,
  out: string[],
  depth = 0,
): Promise<void> {
  if (depth > 8 || out.length >= 200) return
  const res = await fetchImpl(
    `${base}/api/v1/fs/ls?uri=${encodeURIComponent(uri)}&output=original`,
    { headers, signal: AbortSignal.timeout(10_000) },
  ).catch(() => null)
  if (!res?.ok) return
  const body = (await res.json().catch(() => null)) as {
    result?: unknown
  } | null
  const entries = Array.isArray(body?.result) ? body.result : []
  for (const item of entries) {
    if (!item || typeof item !== "object") continue
    const rec = item as { name?: unknown; uri?: unknown; isDir?: unknown }
    const name = typeof rec.name === "string" ? rec.name : ""
    if (!name || name.startsWith(".")) continue
    const itemUri =
      typeof rec.uri === "string" && rec.uri ? rec.uri : `${uri}/${name}`
    if (rec.isDir) {
      await listSourceResourcesRecursive(
        base,
        headers,
        itemUri,
        fetchImpl,
        out,
        depth + 1,
      )
    } else {
      out.push(itemUri)
    }
  }
}

export async function importPersonalVikingToShared(
  db: Db,
  options: PersonalImportOptions,
): Promise<PersonalImportReport> {
  if (!sharedVikingActive(db)) {
    throw new HttpError(
      400,
      "shared OpenViking is not enabled",
      "shared_viking_disabled",
    )
  }
  const user = db.userById(options.userId)
  if (!user) throw new HttpError(404, "user not found", "user_not_found")
  const desktop = db.desktop(user.id)
  if (!desktop)
    throw new HttpError(404, "desktop not found for user", "desktop_missing")

  const fetchImpl = options.fetchImpl ?? fetch
  const report: PersonalImportReport = {
    userId: user.id,
    skillsImported: [],
    skillsSkipped: [],
    resourcesImported: [],
    resourcesFailed: [],
  }

  if (!(await isRunning(names(user.id).viking))) {
    throw new HttpError(
      409,
      "that user's personal OpenViking container is not running; start it in personal mode first or import while it is up",
      "personal_viking_not_running",
    )
  }

  const sourceBase = (await endpoint(user.id, "viking", 1933)).replace(
    /\/+$/,
    "",
  )
  const sourceKey = vikingUserKey(desktop.vikingKey)
  const sourceHeaders = { "x-api-key": sourceKey }
  const upstream = await resolveSharedVikingUpstream(db)
  const empUserId = vikingEmployeeUserId(user.id)

  if (options.includeSkills !== false) {
    const srcSkills = createVikingSkills(sourceBase, sourceKey, fetchImpl)
    const dstHeaders = await buildUpstreamHeaders(
      upstream,
      {
        accountId: COMPANY_ACCOUNT_ID,
        userId: empUserId,
        role: user.role === "admin" ? "admin" : "user",
      },
      fetchImpl,
    )
    const list = await srcSkills.list().catch(() => [])
    const personalTarget = vikingPersonalSkillsRoot(user.id)
    for (const item of list) {
      try {
        const detail = await srcSkills.get(item.name)
        const res = await fetchImpl(`${upstream.baseUrl}/api/v1/skills`, {
          method: "POST",
          headers: { ...dstHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            data: {
              name: detail.name,
              description: detail.description,
              content: detail.body,
            },
            target_uri: personalTarget,
            wait: false,
          }),
          signal: AbortSignal.timeout(15_000),
        })
        if (res.ok) report.skillsImported.push(item.name)
        else report.skillsSkipped.push(item.name)
      } catch {
        report.skillsSkipped.push(item.name)
      }
    }
  }

  if (options.includeResources) {
    let targetAccount = COMPANY_ACCOUNT_ID
    let prefix = "viking://resources/company/imported"
    if (options.targetProjectSlug) {
      const project = db.vikingProjectBySlug(
        options.targetProjectSlug.trim().toLowerCase(),
      )
      if (!project)
        throw new HttpError(
          404,
          "target project not found",
          "project_not_found",
        )
      targetAccount = project.accountId
      prefix = "viking://resources"
    }
    const dstHeaders = await buildUpstreamHeaders(
      upstream,
      { accountId: targetAccount, userId: "ob_admin", role: "admin" },
      fetchImpl,
    )
    const files: string[] = []
    await listSourceResourcesRecursive(
      sourceBase,
      sourceHeaders,
      "viking://resources",
      fetchImpl,
      files,
    )
    if (files.length >= 200) {
      report.note =
        "Import capped at 200 resource files (depth 8); remaining files were skipped."
    }
    for (const fileUri of files) {
      const rel = fileUri.replace(/^viking:\/\/resources\/?/, "")
      if (!rel) continue
      try {
        const readRes = await fetchImpl(
          `${sourceBase}/api/v1/content/read?uri=${encodeURIComponent(fileUri)}&raw=true`,
          { headers: sourceHeaders, signal: AbortSignal.timeout(15_000) },
        )
        if (!readRes.ok) {
          report.resourcesFailed.push(fileUri)
          continue
        }
        const readBody = (await readRes.json().catch(() => null)) as {
          result?: unknown
        } | null
        const content =
          typeof readBody?.result === "string" ? readBody.result : ""
        if (!content) {
          report.resourcesFailed.push(fileUri)
          continue
        }
        const writeRes = await fetchImpl(
          `${upstream.baseUrl}/api/v1/content/write`,
          {
            method: "POST",
            headers: { ...dstHeaders, "content-type": "application/json" },
            body: JSON.stringify({
              uri: `${prefix}/${rel}`,
              content,
              mode: "replace",
            }),
            signal: AbortSignal.timeout(15_000),
          },
        )
        if (writeRes.ok) report.resourcesImported.push(`${prefix}/${rel}`)
        else report.resourcesFailed.push(fileUri)
      } catch {
        report.resourcesFailed.push(fileUri)
      }
    }
  }

  return report
}
