import { existsSync, readFileSync } from "node:fs"
import { boundCdpPort } from "./cdp"

// The same display and CDP port can be reused after a switch. Check the
// process birth time and the control-issued epoch before using either one.
// A pending ticket is available to the owner guide while agent tools wait.
export function loginTicketMatches(
  ticket: string,
  expected: string,
  port: number,
  stat: (pid: string) => string,
) {
  const fields = ticket.trim().split(" ")
  const [epoch, state, pid, started, display] = fields
  if (
    fields.length !== 5 ||
    epoch !== (expected || "legacy") ||
    !["ready", "pending"].includes(state) ||
    !/^[1-9]\d*$/.test(pid) ||
    !/^\d+$/.test(started) ||
    !/^[2-9]$/.test(display) ||
    9222 + Number(display) !== port
  )
    return false
  // /proc/<pid>/stat has a parenthesized comm that may contain spaces.
  const record = stat(pid)
  const tail = record.slice(record.lastIndexOf(")") + 2).split(" ")
  return (
    record.startsWith(pid + " (") && tail[0] !== "Z" && tail[19] === started
  )
}

export function loginPort(session: string) {
  const port = boundCdpPort(session, 0)
  const epoch = process.env.OPEN_BOT_LOGIN_EPOCH ?? ""
  const tickets = "/run/open-bot/screens/.commands"
  if (!epoch && !existsSync(tickets)) return port
  if (
    !loginTicketMatches(
      readFileSync(tickets + "/" + session + ".ticket", "utf8"),
      epoch,
      port,
      (pid) => readFileSync("/proc/" + pid + "/stat", "utf8"),
    )
  )
    throw Error("Login screen changed")
  return port
}
