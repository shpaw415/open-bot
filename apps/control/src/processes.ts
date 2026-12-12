import { opencodeExec } from "./docker"
import { HttpError } from "./http-error"
import { stripAnsi } from "./login-urls"
import { redactSecrets } from "./watchdog-rules"

export const PROCESS_ID_PATTERN = /^p-[0-9a-f]{8}$/
const MAX_PROCESSES = 100

export type DesktopProcess = {
  id: string
  name: string
  session: string
  cmd: string
  pid: number
  startedAt: number
  uptimeSeconds: number
  cpuPercent: number | null
  rssBytes: number | null
}

async function runObProcess(
  userId: string,
  args: string[],
  timeoutMs?: number,
) {
  const result = await opencodeExec(
    userId,
    ["/usr/local/bin/ob-process", ...args],
    timeoutMs,
  )
  if (result.code !== 0) {
    // stdout can be partial log output or a private launch record.
    const detail = result.stderr.trim()
    if (/not found|No such file/i.test(detail)) {
      throw new HttpError(
        502,
        "the desktop does not have ob-process yet; update the desktop image first",
        "process_command",
      )
    }
    throw new HttpError(
      502,
      noticePhase(detail) || "the desktop process command failed",
      "process_command",
    )
  }
  return result.stdout
}

/**
 * Parse the JSON array `ob-process list --json` prints. Tolerant like the
 * report and app-catalog parsers: malformed or incomplete rows are skipped,
 * valid rows survive.
 */
export function parseProcessList(text: string): DesktopProcess[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  let raw: unknown
  try {
    raw = JSON.parse(trimmed)
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const processes: DesktopProcess[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue
    const row = item as Record<string, unknown>
    const id = typeof row.id === "string" ? row.id : ""
    const name = typeof row.name === "string" ? row.name.trim() : ""
    const pid = typeof row.pid === "number" ? row.pid : Number.NaN
    if (
      !PROCESS_ID_PATTERN.test(id) ||
      !name ||
      !Number.isInteger(pid) ||
      pid <= 0
    )
      continue
    if (seen.has(id)) continue
    seen.add(id)
    const session = typeof row.session === "string" ? row.session : "unknown"
    const cmd = typeof row.cmd === "string" ? row.cmd : ""
    const startedAt = typeof row.startedAt === "number" ? row.startedAt : 0
    const uptimeSeconds =
      typeof row.uptimeSeconds === "number" && row.uptimeSeconds >= 0
        ? Math.round(row.uptimeSeconds)
        : 0
    const cpuPercent =
      typeof row.cpuPercent === "number" && Number.isFinite(row.cpuPercent)
        ? row.cpuPercent
        : null
    const rssBytes =
      typeof row.rssBytes === "number" && Number.isFinite(row.rssBytes)
        ? Math.max(0, Math.round(row.rssBytes))
        : null
    processes.push({
      id,
      name: noticePhase(name)?.slice(0, 64) || id,
      session: session.slice(0, 128),
      cmd: redactSecrets(stripAnsi(cmd)).slice(0, 256),
      pid,
      startedAt,
      uptimeSeconds,
      cpuPercent,
      rssBytes,
    })
    if (processes.length >= MAX_PROCESSES) break
  }
  return processes.sort((a, b) => a.startedAt - b.startedAt)
}

export async function desktopProcesses(
  userId: string,
  timeoutMs?: number,
): Promise<DesktopProcess[]> {
  return parseProcessList(
    await runObProcess(userId, ["list", "--json"], timeoutMs),
  )
}

/**
 * The same listing, judged: null when what came back is not the JSON array
 * `ob-process list --json` prints (an older image's text, a truncated
 * answer) — "the jobs could not be read", which a receipt must not turn
 * into "none running". The dashboard uses the same check.
 */
export async function desktopProcessesOrUnknown(
  userId: string,
  timeoutMs?: number,
): Promise<DesktopProcess[] | null> {
  const text = await runObProcess(userId, ["list", "--json"], timeoutMs)
  let raw: unknown
  try {
    raw = JSON.parse(text.trim())
  } catch {
    return null
  }
  if (!Array.isArray(raw)) return null
  const rows = parseProcessList(text)
  return raw.length && !rows.length ? null : rows
}

function checkProcessId(id: string) {
  if (!PROCESS_ID_PATTERN.test(id))
    throw new HttpError(400, "bad process id", "bad_process_id")
}

function processJson(text: string) {
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(502, "Unreadable process response", "process_command")
  }
}

export async function desktopProcessHistory(userId: string) {
  const rows = processJson(
    await runObProcess(userId, ["history", "--limit", "30", "--json"], 8000),
  )
  if (!Array.isArray(rows))
    throw new HttpError(502, "Process history unavailable", "process_command")
  // Markers also contain the original argv, cwd and log path. Never forward them.
  return rows.slice(0, 30).flatMap((row) => {
    if (typeof row?.id !== "string" || !PROCESS_ID_PATTERN.test(row.id))
      return []
    return [
      {
        id: row.id,
        name: noticePhase(row.name) || row.id,
        finishedAt:
          Number.isSafeInteger(row.finishedAt) && row.finishedAt > 0
            ? row.finishedAt
            : null,
        estimated: row.estimated === true,
        lost: row.killedBy === "desktop_restart",
        signal: noticePhase(row.signal),
        exitCode: Number.isInteger(row.exitCode) ? row.exitCode : null,
      },
    ]
  })
}

export async function desktopProcessLog(userId: string, id: string) {
  checkProcessId(id)
  const text = await runObProcess(userId, ["log", id, "--tail", "100"], 8000)
  const clean = redactSecrets(stripAnsi(text))
  return { log: clean.slice(-32768), truncated: clean.length > 32768 }
}

export async function stopDesktopProcess(userId: string, id: string) {
  checkProcessId(id)
  const row = processJson(
    await runObProcess(userId, ["stop", id, "--grace", "10"], 20000),
  )
  if (
    row?.id !== id ||
    row.ok !== true ||
    typeof row.stopped !== "boolean" ||
    typeof row.escalated !== "boolean" ||
    (row.state !== "exited" && row.state !== "lost") ||
    (row.escalated && !row.stopped) ||
    (row.state === "lost" && row.stopped)
  )
    throw new HttpError(502, "Process stop unconfirmed", "process_command")
  return {
    ok: true,
    stopped: row.stopped,
    escalated: row.escalated,
    lost: row.state === "lost",
  }
}

export async function killDesktopProcess(
  userId: string,
  id: string,
): Promise<void> {
  checkProcessId(id)
  await runObProcess(userId, ["kill", id], 8000)
}

export type LostProcess = {
  id: string
  name: string
  lastPhase: string | null
  relaunch: string
}

// The `lost` lookup runs inside the screen route's per-user lock, at the
// very moment a desktop is saturated by its relaunch (#279): the caller
// waits no longer than this, and the exec client is killed soon after so
// none is left hanging behind the wait.
export const LOST_PROCESSES_BUDGET_MS = 4_000
export const LOST_PHASE_MAX = 160
// What a tombstone may carry into a prompt: an id is an ob-process id and
// nothing wider, a name one short printable line.
export const LOST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
export const LOST_NAME_MAX = 64

/**
 * A job's last log line as a notice may quote it: ANSI stripped, secrets
 * redacted (a build can echo a token), whitespace folded, capped — and
 * capped only after redaction, so a token is never cut into a prefix no
 * rule would recognise first.
 */
export function noticePhase(text: unknown): string | null {
  if (typeof text !== "string") return null
  const clean = redactSecrets(stripAnsi(text)).replace(/\s+/g, " ").trim()
  return clean ? clean.slice(0, LOST_PHASE_MAX) : null
}

/**
 * Jobs a desktop restart killed for one session (#291): ob-process
 * tombstones. Best-effort by design, because this only feeds an
 * informational notice: a desktop that cannot answer within the budget, an
 * image without `lost`, an answer that cannot be read — each is `null`,
 * "nothing known". That is not "nothing died": the caller says so and
 * names the command that answers.
 */
export async function lostDesktopProcesses(
  userId: string,
  sessionId: string,
  budgetMs: number = LOST_PROCESSES_BUDGET_MS,
): Promise<LostProcess[] | null> {
  let text: string
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    text = await Promise.race([
      runObProcess(
        userId,
        ["lost", "--session", sessionId, "--json"],
        budgetMs + 1_500,
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("lost lookup timed out")),
          budgetMs,
        )
      }),
    ])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
  try {
    const rows = JSON.parse(text)
    if (!Array.isArray(rows)) return null
    const out: LostProcess[] = []
    for (const row of rows) {
      if (!row || typeof row !== "object") continue
      const record = row as Record<string, unknown>
      if (typeof record.id !== "string" || !LOST_ID_PATTERN.test(record.id))
        continue
      const name =
        typeof record.name === "string"
          ? record.name.replace(/[^\x20-\x7e]/g, "").slice(0, LOST_NAME_MAX)
          : ""
      out.push({
        id: record.id,
        name: name || "?",
        lastPhase: noticePhase(record.lastPhase),
        relaunch: `ob-process relaunch ${record.id}`,
      })
    }
    return out
  } catch {
    return null
  }
}
