import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { builtinSandboxProfile, sandboxCopyInPath } from "../sandbox"
import { type Assignment, unavailable } from "./protocol"

export type SandboxGrant = {
  assignment: Assignment
  profile: "locked" | "code"
  image: string
  expiresAt: number
  idleMs: number
  completion?: { turn?: true; requestHash: string; modelHash: string }
  inputHash: string | null
}

export type SandboxInput = { source: string; text: string }

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

// Only a caller-provided, reviewed snapshot. Neither peer opens the supplied
// path. The node writes one fixed workspace filename before starting OpenCode.
export function sandboxInput(input?: SandboxInput) {
  if (input === undefined) return { inputHash: null, payload: "" }
  if (
    !input ||
    typeof input.source !== "string" ||
    input.source.length > 1024 ||
    sandboxCopyInPath(input.source) !== input.source
  )
    throw unavailable()
  return sandboxSnapshot(input.text)
}

export function sandboxSnapshot(text: string) {
  if (
    typeof text !== "string" ||
    !text ||
    /[\p{Surrogate}\0]/u.test(text) ||
    Buffer.byteLength(text) > 8192
  )
    throw unavailable()
  return {
    inputHash: hash(text),
    payload: Buffer.from(text).toString("base64"),
  }
}

export function sandboxDigest(grant: SandboxGrant) {
  return hash(`ob-sandbox-v1\n${JSON.stringify(grant)}`)
}

export function sandboxPolicy(grant: Omit<SandboxGrant, "assignment">) {
  const { profile, image, expiresAt, idleMs, inputHash } = grant
  const selected = builtinSandboxProfile(profile)
  if (
    (grant.completion !== undefined &&
      (!grant.completion ||
        (grant.completion.turn !== undefined &&
          (grant.completion.turn !== true ||
            profile !== "locked" ||
            inputHash !== null)) ||
        typeof grant.completion.requestHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(grant.completion.requestHash) ||
        typeof grant.completion.modelHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(grant.completion.modelHash))) ||
    !selected ||
    selected.network !== "off" ||
    selected.mcpSecrets ||
    selected.mcp.length ||
    selected.skills.length ||
    !/^sha256:[a-f0-9]{64}$/.test(image) ||
    typeof image !== "string" ||
    !Number.isSafeInteger(expiresAt) ||
    !Number.isSafeInteger(idleMs) ||
    idleMs < 1000 ||
    idleMs > 60000 ||
    (inputHash !== null &&
      (typeof inputHash !== "string" || !/^[a-f0-9]{64}$/.test(inputHash)))
  )
    throw unavailable()
  return selected
}

export function sandboxProfile(grant: SandboxGrant) {
  const selected = sandboxPolicy(grant)
  const row = grant.assignment
  if (
    row.kind !== "sandbox" ||
    row.teamStorage !== null ||
    row.revision !== 0 ||
    row.desired !== "running" ||
    row.observed !== "pending" ||
    row.workload !== row.generation ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      row.generation,
    ) ||
    row.cpuMillis !== selected.limits.cpus * 1000 ||
    row.memoryMiB !== selected.limits.memoryMb ||
    !Number.isSafeInteger(row.diskMiB) ||
    row.diskMiB < 1 ||
    !isDeepStrictEqual(row.volumes, [`scratch-${row.generation}`])
  )
    throw unavailable()
  return selected
}
