import type { Db } from "@open-bot/db"
import { spawnProjectShell } from "./project-shell"
import { type ResolvedUserProject, resolveUserProject } from "./shared-projects"
import { parseTtyControl, ttyExitFrame } from "./tty"

type Browser = Pick<
  Bun.ServerWebSocket<unknown>,
  "close" | "send" | "sendBinary" | "getBufferedAmount"
>

// Bind the shell to the signed-in browser, the desktop that was woken and
// the project that supplied its working directory. A hidden terminal can be
// silent for hours, so check idle connections as well as both directions.
export function projectTerminal(
  db: Db,
  userId: string,
  sessionHash: string,
  desktopToken: string,
  project: ResolvedUserProject,
  cols: number,
  rows: number,
) {
  let socket: Browser | undefined
  let proc: ReturnType<typeof spawnProjectShell> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false

  function current() {
    if (closed) return false
    try {
      if (
        !db.projectTerminalAuthorized(
          userId,
          sessionHash,
          desktopToken,
          project.shared ? null : project.id,
          project.path,
          Date.now(),
        )
      )
        return false
      if (!project.shared) return true
      // Include indirect Team Pack membership and read-only mount changes.
      const actor = db.userById(userId)
      const live = actor && resolveUserProject(db, actor, project.id)
      return (
        !!live &&
        !live.mountPending &&
        live.path === project.path &&
        live.readOnly === project.readOnly
      )
    } catch {
      return false
    }
  }
  function close() {
    closed = true
    clearInterval(timer)
    proc?.close()
    proc = undefined
    socket = undefined
  }
  function finish(code: number, exit?: string) {
    const ws = socket
    close()
    if (!ws) return
    try {
      if (exit) ws.send(exit)
    } catch {
      // The peer can disappear between the final read and the exit frame.
    }
    try {
      ws.close(code)
    } catch {
      // Already closed.
    }
  }
  function check() {
    if (current()) return true
    finish(1008)
    return false
  }
  function onData(chunk: Uint8Array) {
    if (!socket || !check()) return
    if (
      socket.getBufferedAmount() + chunk.length > 2 * 1024 * 1024 ||
      socket.sendBinary(chunk) === 0
    )
      finish(1013)
  }
  function failed() {
    if (check()) finish(1011, ttyExitFrame(1, "shell unavailable"))
  }
  return {
    kind: "term" as const,
    current,
    open(ws: Browser) {
      socket = ws
      if (!check()) return
      try {
        proc = spawnProjectShell(userId, {
          cwd: project.path,
          cols,
          rows,
          onData,
        })
        timer = setInterval(check, 2000)
        void proc.exited.then((code) => {
          if (check()) finish(1000, ttyExitFrame(code))
        }, failed)
      } catch {
        failed()
      }
    },
    message(message: string | Buffer) {
      if (!proc || !check()) return
      try {
        if (typeof message === "string") {
          if (message.length > 256) return finish(1009)
          const resize = parseTtyControl(message)
          if (resize) proc.resize(resize.cols, resize.rows)
        } else proc.write(message)
      } catch {
        failed()
      }
    },
    close,
  }
}
