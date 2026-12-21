// Upload authority only. Never accept a dashboard cookie or follow a redirect.
import { sitesPath } from "../packages/hosting"

async function upload() {
  const [op, dashboard, id, archive, ...extra] = process.argv.slice(2)
  if (
    op !== "upload" ||
    !dashboard ||
    !archive ||
    extra.length ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      id,
    ) ||
    !dashboard.startsWith("https://") ||
    new URL(dashboard).origin !== dashboard
  )
    throw Error(
      "Usage: bun scripts/ob-site.ts upload https://dashboard.example SITE_ID build.tar < token-file",
    )
  const file = Bun.file(archive)
  if (!file.size || file.size > 10 * 1024 * 1024)
    throw Error("Expected an uncompressed .tar file up to 10 MiB")
  if (process.stdin.isTTY)
    throw Error("Pipe the site's deployment token to standard input")
  const token = (await Bun.stdin.text()).trim()
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid deployment token")
  const response = await fetch(`${dashboard}${sitesPath}/${id}/upload`, {
    method: "POST",
    body: file,
    redirect: "error",
    signal: AbortSignal.timeout(35000),
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-tar",
    },
  })
  if (!response.ok) throw Error(`Upload refused (HTTP ${response.status})`)
  const { build, ok } = await response.json()
  if (
    ok !== true ||
    typeof build !== "string" ||
    !/^[a-f0-9-]{36}$/.test(build)
  )
    throw Error("Missing upload receipt")
  console.log(
    `Uploaded ${build}. Review the private preview in Hosting → Sites before promotion.`,
  )
}
try {
  await upload()
} catch (error) {
  console.error(
    error instanceof Error &&
      /^(Usage: |Expected an |Pipe the |Invalid deployment |Upload refused|Missing upload)/.test(
        error.message,
      )
      ? error.message
      : "Upload failed. Check the dashboard URL, certificate and connection.",
  )
  process.exitCode = 1
}
