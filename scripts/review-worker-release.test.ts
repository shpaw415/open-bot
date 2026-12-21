import { expect, test } from "bun:test"
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sensor from "../examples/workers/sensor-hook/open-bot.plugin.json"
import { workerMarketplace } from "../packages/plugin-kit/src/worker-marketplace"
import {
  inspectWorkerArchive,
  recheckWorkerRelease,
} from "./review-worker-release"

const manifest = {
  ...sensor,
  files: [{ ...sensor.files[0], source: "src/handler.ts" }],
}
const source = "export default function handler() { return 'private-marker' }"
function tar(tag: unknown = manifest, code = source, extra = "") {
  const dir = mkdtempSync(join(tmpdir(), "ob-worker-review-"))
  try {
    mkdirSync(join(dir, "release/src"), { recursive: true })
    writeFileSync(
      join(dir, "release/open-bot.plugin.json"),
      JSON.stringify(tag),
    )
    writeFileSync(join(dir, "release/worker.ts"), source)
    if (extra === "link")
      symlinkSync("../worker.ts", join(dir, "release/src/handler.ts"))
    else writeFileSync(join(dir, "release/src/handler.ts"), code)
    const result = Bun.spawnSync(
      [
        "tar",
        "--format=ustar",
        "-czf",
        "-",
        "release",
        ...(extra === "duplicate" ? ["release/src/handler.ts"] : []),
      ],
      { cwd: dir },
    )
    expect(result.exitCode).toBe(0)
    return result.stdout
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("review binds archived source, manifest and complete archive without executing code", async () => {
  const bytes = tar()
  const report = await inspectWorkerArchive(manifest, bytes)
  expect(report.entrySha256).toBe(
    new Bun.CryptoHasher("sha256").update(source).digest("hex"),
  )
  expect(report.capabilities.join(" ")).toContain("LOG.observe")
  expect(JSON.stringify(report)).not.toContain("private-marker")
  expect(report.workerReview).toMatchObject({
    placement: "dedicated",
    distribution: "disabled",
  })
  for (const bad of [
    tar({ ...manifest, author: "someone else" }),
    tar({ ...manifest, worker: { ...manifest.worker, triggers: [] } }),
    tar(manifest, "import './external';export default function handler(){}"),
    tar(manifest, source, "duplicate"),
    tar(manifest, source, "link"),
    Bun.gzipSync(Bun.gunzipSync(Uint8Array.from(bytes)).slice(0, 4096)),
    bytes.slice(0, 70),
  ])
    await expect(inspectWorkerArchive(manifest, bad)).rejects.toThrow()
})

test("recheck refuses rejected, replaced, withdrawn and ambiguous releases even with a passing listing", async () => {
  const bytes = tar()
  const report = await inspectWorkerArchive(manifest, bytes)
  const { id, version, repo, artifactSha256 } = report
  const plugin = { id, version, repo, status: "approved" }
  const row = { version, securityStatus: "pass", artifactSha256 }
  const detail = {
    workerReview: workerMarketplace,
    plugin,
    manifest,
    security: { status: "pass" },
    versions: [row],
  }
  expect(await recheckWorkerRelease(report, detail, bytes)).toEqual(report)
  for (const update of [
    { plugin: { ...plugin, status: "rejected" } },
    { plugin: { ...plugin, version: "2.0.0" } },
    { plugin: { ...plugin, id: "different" } },
    { versions: [] },
    { versions: [row, row] },
    { security: { status: "concern" } },
    { versions: [{ ...row, securityStatus: "unreviewed" }] },
    { versions: [{ ...row, artifactSha256: null }] },
    { workerReview: { contract: "1.3.0" } },
    ...["manifestApi", "placement", "grants", "distribution"].map((key) => ({
      workerReview: { ...workerMarketplace, [key]: "changed" },
    })),
  ])
    await expect(
      recheckWorkerRelease(report, { ...detail, ...update }, bytes),
    ).rejects.toThrow()
  const changed = tar(manifest, source + "\n// changed")
  const next = await inspectWorkerArchive(manifest, changed)
  expect(next.entrySha256).not.toBe(report.entrySha256)
  const republished = {
    ...detail,
    versions: [{ ...row, artifactSha256: next.artifactSha256 }],
  }
  await expect(
    recheckWorkerRelease(report, republished, changed),
  ).rejects.toThrow()
  expect(await recheckWorkerRelease(next, republished, changed)).toEqual(next)
})
