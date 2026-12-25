import { names } from "./env"

// A large checkout or generator can produce far more events than a tab
// can use. Invalidate the project view instead of dropping arbitrary paths.
const MAX_FILES = 256
const MAX_CHARS = 32 * 1024
// Worst case JSON escaping is six bytes per UTF-16 code unit.
const MAX_LINE = MAX_CHARS * 6 + MAX_FILES * 3 + 32
const ignored = [
  ".git",
  "node_modules",
  ".open-bot",
  ".openviking",
  ".config",
  ".cache",
]

export const WATCH_ROOTS = [
  "/home/agent/workspace",
  "/home/agent/plugins-create",
]

export function isWatchedRootPath(file: string): boolean {
  if (!file || file.includes("\0") || file.length > MAX_CHARS) return false
  const root = WATCH_ROOTS.find((dir) => file.startsWith(`${dir}/`))
  if (!root) return false
  return file
    .slice(root.length + 1)
    .split("/")
    .every(
      (part) =>
        part && part !== "." && part !== ".." && !ignored.includes(part),
    )
}

type Changes = { files: string[] } | { refresh: true }
type WatchProcess = Bun.Subprocess<"pipe", "pipe", "ignore">
type Watcher = {
  proc: WatchProcess | null
  retry: ReturnType<typeof setTimeout> | null
  flush: ReturnType<typeof setTimeout> | null
  files: Set<string> | null
  chars: number
  delay: number
}

const watchers = new Map<string, Watcher>()
let sink: ((userId: string, changes: Changes) => void) | null = null

// docker exec can outlive its CLI. Keep stdin attached as a lifetime
// signal so the remote process also exits when control goes away.
const WATCH_SCRIPT = `
const { watch } = require("node:fs");
const roots = ${JSON.stringify(WATCH_ROOTS)};
const ignored = new Set(${JSON.stringify(ignored)});
process.stdin.on("end", () => process.exit(0)).resume();
process.stdout.on("error", () => process.exit(0));
let files = new Set(), chars = 0, scheduled = false;
function flush() {
  scheduled = false;
  if (files && !files.size) return;
  const batch = files ? { files: [...files] } : { refresh: true };
  files = new Set();
  chars = 0;
  if (!process.stdout.write(JSON.stringify(batch) + "\\n")) {
    scheduled = true;
    process.stdout.once("drain", flush);
  }
}
const onEvent = (root) => (event, filename) => {
  if (!filename || !files) return;
  const file = filename.startsWith("/") ? filename : root + "/" + filename;
  if (files.has(file) || file.split("/").some(part => ignored.has(part))) return;
  if (files.size >= ${MAX_FILES} || (chars += file.length) > ${MAX_CHARS}) files = null;
  else files.add(file);
  if (scheduled) return;
  scheduled = true;
  setTimeout(flush, 250);
};
let watching = false;
for (const root of roots) {
  try {
    watch(root, { recursive: true }, onEvent(root)).on("error", () => process.exit(1));
    watching = true;
  } catch {}
}
if (!watching) process.exit(1);
`

export function setFileWatchSink(fn: typeof sink) {
  sink = fn
}

function spawnOne(userId: string, watcher: Watcher) {
  if (watchers.get(userId) !== watcher) return
  try {
    watcher.proc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        "-u",
        "agent",
        "-e",
        "HOME=/home/agent",
        names(userId).opencode,
        "node",
        "-e",
        WATCH_SCRIPT,
      ],
      { stdout: "pipe", stderr: "ignore", stdin: "pipe" },
    )
  } catch {
    scheduleRetry(userId, watcher)
    return
  }
  void pump(userId, watcher, watcher.proc)
}

function scheduleRetry(userId: string, watcher: Watcher) {
  if (watchers.get(userId) !== watcher) return
  watcher.retry = setTimeout(() => {
    watcher.retry = null
    spawnOne(userId, watcher)
  }, watcher.delay)
  watcher.delay = Math.min(60_000, watcher.delay * 2)
}

function batch(userId: string, watcher: Watcher, change: unknown) {
  if (!change || typeof change !== "object") return
  if ("refresh" in change && change.refresh === true) watcher.files = null
  else if (watcher.files && "files" in change && Array.isArray(change.files)) {
    for (const file of change.files) {
      if (
        typeof file !== "string" ||
        watcher.files.has(file) ||
        !isWatchedRootPath(file)
      )
        continue
      watcher.chars += file.length
      if (watcher.files.size >= MAX_FILES || watcher.chars > MAX_CHARS) {
        watcher.files = null
        break
      }
      watcher.files.add(file)
    }
  }
  if (watcher.flush || watcher.files?.size === 0) return
  watcher.flush = setTimeout(() => {
    watcher.flush = null
    if (watchers.get(userId) !== watcher) return
    const files = watcher.files
    watcher.files = new Set()
    watcher.chars = 0
    sink?.(userId, files ? { files: [...files] } : { refresh: true })
  }, 300)
}

async function pump(userId: string, watcher: Watcher, proc: WatchProcess) {
  const started = Date.now()
  const decoder = new TextDecoder()
  let buffer = ""
  let skipping = false
  try {
    for await (const chunk of proc.stdout) {
      if (watchers.get(userId) !== watcher) break
      const text = decoder.decode(chunk, { stream: true })
      let start = 0
      while (start < text.length) {
        const end = text.indexOf("\n", start)
        if (!skipping) {
          buffer += text.slice(start, end === -1 ? undefined : end)
          if (buffer.length > MAX_LINE) {
            skipping = true
            buffer = ""
            batch(userId, watcher, { refresh: true })
          }
        }
        if (end === -1) break
        if (!skipping && buffer.startsWith("{")) {
          try {
            batch(userId, watcher, JSON.parse(buffer))
          } catch {
            // Ignore a broken record without losing the next line.
          }
        }
        buffer = ""
        skipping = false
        start = end + 1
      }
    }
  } catch {
    // The desktop or the exec stream was torn down.
  } finally {
    if (watcher.proc === proc) {
      watcher.proc = null
      await closeProcess(proc)
      if (Date.now() - started >= 30_000) watcher.delay = 2000
      scheduleRetry(userId, watcher)
    }
  }
}

async function closeProcess(proc: WatchProcess) {
  const fallback = setTimeout(() => proc.kill("SIGKILL"), 2000)
  try {
    await proc.stdin.end()
  } catch {
    // Already closed by Docker.
  }
  await proc.exited.catch(() => {})
  clearTimeout(fallback)
}

export function startFileWatch(userId: string) {
  if (watchers.has(userId)) return
  const watcher: Watcher = {
    proc: null,
    retry: null,
    flush: null,
    files: new Set(),
    chars: 0,
    delay: 2000,
  }
  watchers.set(userId, watcher)
  spawnOne(userId, watcher)
}

export function stopFileWatch(userId: string) {
  const watcher = watchers.get(userId)
  if (!watcher) return
  watchers.delete(userId)
  if (watcher.retry) clearTimeout(watcher.retry)
  if (watcher.flush) clearTimeout(watcher.flush)
  const proc = watcher.proc
  watcher.proc = null
  if (proc) return closeProcess(proc)
}

export function stopFileWatches() {
  return Promise.all([...watchers.keys()].map(stopFileWatch))
}
