import { describe, expect, spyOn, test } from "bun:test"
import * as docker from "./docker"
import {
  desktopProcesses,
  desktopProcessesOrUnknown,
  killDesktopProcess,
  lostDesktopProcesses,
  noticePhase,
  parseProcessList,
} from "./processes"

const validRow = {
  id: "p-1a2b3c4d",
  name: "webapp",
  session: "ses_123",
  cmd: "bun run dev",
  pid: 4242,
  startedAt: 1700000000000,
  uptimeSeconds: 65,
  cpuPercent: 3.4,
  rssBytes: 123456789,
}

function execResult(stdout: string, code = 0, stderr = "") {
  return { code, stdout, stderr }
}

describe("parseProcessList", () => {
  test("keeps valid rows and skips junk", () => {
    const text = JSON.stringify([
      validRow,
      { id: "nope" },
      null,
      "x",
      { ...validRow, id: "BAD", name: "x" },
      { ...validRow, id: "p-ffffffff", pid: 0 },
    ])
    const rows = parseProcessList(text)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe("p-1a2b3c4d")
    expect(rows[0]?.name).toBe("webapp")
    expect(rows[0]?.cpuPercent).toBe(3.4)
  })

  test("garbage output parses as empty", () => {
    expect(parseProcessList("")).toEqual([])
    expect(parseProcessList("not json")).toEqual([])
    expect(parseProcessList("{}")).toEqual([])
  })

  test("missing metrics degrade to null, never crash", () => {
    const rows = parseProcessList(
      JSON.stringify([
        {
          id: "p-00000001",
          name: "srv",
          pid: 7,
          cmd: "",
          startedAt: 0,
        },
      ]),
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.cpuPercent).toBeNull()
    expect(rows[0]?.rssBytes).toBeNull()
    expect(rows[0]?.session).toBe("unknown")
  })

  test("rows sort by start time and duplicate ids collapse", () => {
    const rows = parseProcessList(
      JSON.stringify([
        { ...validRow, startedAt: 200 },
        { ...validRow, id: "p-00000002", startedAt: 100 },
        { ...validRow },
      ]),
    )
    expect(rows.map((row) => row.id)).toEqual(["p-00000002", "p-1a2b3c4d"])
  })
})

describe("control routes ride opencodeExec on the shim", () => {
  test("list execs ob-process list --json and parses", async () => {
    const spy = spyOn(docker, "opencodeExec").mockImplementation(async () =>
      execResult(JSON.stringify([validRow])),
    )
    try {
      const rows = await desktopProcesses("u1")
      expect(rows).toHaveLength(1)
      expect(spy.mock.calls[0]).toEqual([
        "u1",
        ["/usr/local/bin/ob-process", "list", "--json"],
      ])
    } finally {
      spy.mockRestore()
    }
  })

  test("kill validates the id before exec", async () => {
    const spy = spyOn(docker, "opencodeExec").mockImplementation(async () =>
      execResult('{"ok":true,"id":"p-1a2b3c4d","killed":true}'),
    )
    try {
      await expect(killDesktopProcess("u1", "../etc/passwd")).rejects.toThrow(
        "bad process id",
      )
      expect(spy.mock.calls).toHaveLength(0)
      await killDesktopProcess("u1", "p-1a2b3c4d")
      expect(spy.mock.calls[0]).toEqual([
        "u1",
        ["/usr/local/bin/ob-process", "kill", "p-1a2b3c4d"],
      ])
    } finally {
      spy.mockRestore()
    }
  })

  test("a missing shim points at the image update", async () => {
    const spy = spyOn(docker, "opencodeExec").mockImplementation(async () =>
      execResult("", 127, "sh: /usr/local/bin/ob-process: not found"),
    )
    try {
      await expect(desktopProcesses("u1")).rejects.toThrow(
        "update the desktop image",
      )
    } finally {
      spy.mockRestore()
    }
  })
})

describe("desktopProcessesOrUnknown", () => {
  test("the listing when it is one, null when the desktop answered anything else", async () => {
    const spy = spyOn(docker, "opencodeExec")
    try {
      spy.mockImplementation(async () => execResult(JSON.stringify([validRow])))
      expect(await desktopProcessesOrUnknown("u1", 5_000)).toMatchObject([
        { id: "p-1a2b3c4d", name: "webapp" },
      ])
      expect(spy.mock.calls[0]?.[1]).toEqual([
        "/usr/local/bin/ob-process",
        "list",
        "--json",
      ])
      expect(spy.mock.calls[0]?.[2]).toBe(5_000)
      // An older image's text, a truncated answer, an object, nothing.
      for (const text of [
        "ob-process: list: command failed",
        '[{"id":',
        "{}",
        "",
      ]) {
        spy.mockImplementation(async () => execResult(text))
        expect(await desktopProcessesOrUnknown("u1"), text).toBeNull()
      }
      // The dashboard's listing stays tolerant where this one refuses.
      spy.mockImplementation(async () => execResult("not a listing"))
      expect(await desktopProcesses("u1")).toEqual([])
      spy.mockImplementation(async () => {
        throw new Error("desktop does not have ob-process")
      })
      await expect(desktopProcessesOrUnknown("u1")).rejects.toThrow()
    } finally {
      spy.mockRestore()
    }
  })
})

describe("lostDesktopProcesses (#291)", () => {
  test("lists the session's tombstones with the relaunch command", async () => {
    const spy = spyOn(docker, "opencodeExec").mockImplementation(async () =>
      execResult(
        JSON.stringify([
          {
            id: "p-abcdef01",
            name: "c12-run",
            session: "ses_1",
            lastPhase: "phase-2",
          },
        ]),
      ),
    )
    try {
      expect(await lostDesktopProcesses("u1", "ses_1")).toEqual([
        {
          id: "p-abcdef01",
          name: "c12-run",
          lastPhase: "phase-2",
          relaunch: "ob-process relaunch p-abcdef01",
        },
      ])
      expect(spy.mock.calls[0]?.[1]).toEqual([
        "/usr/local/bin/ob-process",
        "lost",
        "--session",
        "ses_1",
        "--json",
      ])
    } finally {
      spy.mockRestore()
    }
  })

  test("a last phase is text a notice may quote: no ANSI, no secret, capped after redaction", () => {
    expect(noticePhase("\u001b[1;32mphase-3\u001b[0m  done\n")).toBe(
      "phase-3 done",
    )
    expect(
      noticePhase("token Bearer sk-abcdefghijklmnopqrstuvwx used"),
    ).not.toContain("sk-abcdefghijklmnopqrstuvwx")
    expect(noticePhase("x".repeat(400))?.length).toBe(160)
    // Redacted before it is capped: a secret that starts inside the cap is
    // not left as a prefix no rule would recognise.
    const long = noticePhase(
      `${"x".repeat(150)} Bearer sk-abcdefghijklmnopqrstuvwx`,
    )
    expect(long).not.toContain("sk-abcdefghijklmnopqrstuvwx")
    expect(long).not.toMatch(/sk-[a-z]{0,20}$/)
    expect(long?.startsWith("x".repeat(150))).toBe(true)
    expect(noticePhase(7)).toBeNull()
    expect(noticePhase("   ")).toBeNull()
  })

  test("junk rows are skipped, and an id or name is only what a prompt may carry", async () => {
    const spy = spyOn(docker, "opencodeExec")
    try {
      spy.mockImplementation(async () =>
        execResult(
          JSON.stringify([
            null,
            { id: 5 },
            {
              id: "p-okokokok",
              name: "run\u0007\nwith controls",
              lastPhase: 7,
            },
            // Not an ob-process id: never built into a command.
            { id: "p-x; rm -rf /", name: "nope" },
            { id: `p-${"a".repeat(80)}` },
            { id: "p-longname", name: `n${"m".repeat(100)}` },
          ]),
        ),
      )
      expect(await lostDesktopProcesses("u1", "ses_1")).toEqual([
        {
          id: "p-okokokok",
          name: "runwith controls",
          lastPhase: null,
          relaunch: "ob-process relaunch p-okokokok",
        },
        {
          id: "p-longname",
          name: `n${"m".repeat(63)}`,
          lastPhase: null,
          relaunch: "ob-process relaunch p-longname",
        },
      ])
    } finally {
      spy.mockRestore()
    }
  })

  test('a desktop that cannot say is null — not "nothing died"', async () => {
    const spy = spyOn(docker, "opencodeExec")
    try {
      spy.mockImplementation(async () => execResult("not json"))
      expect(await lostDesktopProcesses("u1", "ses_1")).toBeNull()
      spy.mockImplementation(async () => execResult("{}"))
      expect(await lostDesktopProcesses("u1", "ses_1")).toBeNull()
      spy.mockImplementation(async () => {
        throw new Error("desktop does not have ob-process")
      })
      expect(await lostDesktopProcesses("u1", "ses_1")).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  test("a lookup that never answers gives up within its budget", async () => {
    // The screen route awaits this inside its per-user lock at the very
    // moment a desktop is saturated (#279): it must not hang the route.
    const spy = spyOn(docker, "opencodeExec").mockImplementation(
      () => new Promise(() => {}),
    )
    try {
      const started = Date.now()
      expect(await lostDesktopProcesses("u1", "ses_1", 80)).toBeNull()
      expect(Date.now() - started).toBeLessThan(2_000)
      // and the exec client itself is killed soon after the wait (the
      // budget plus a margin, so a late answer is still read)
      expect(spy.mock.calls[0]?.[2]).toBeGreaterThanOrEqual(1_500)
    } finally {
      spy.mockRestore()
    }
  })
})
