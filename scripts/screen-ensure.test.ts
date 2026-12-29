import { expect, test } from "bun:test"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

async function fixture(body: string, args = ["ses_fixture"]) {
  const home = mkdtempSync(join(tmpdir(), "screen-ensure-"))
  try {
    mkdirSync(join(home, "bin"))
    for (const [name, source] of Object.entries({
      curl: body,
      sleep: "exit 0",
      // The wrapper's deadline is wall-clock; advance a fake clock 15 s per
      // call so the 90 s bound elapses in a handful of iterations.
      date: 'n=$(cat "$HOME/ticks" 2>/dev/null || echo 0); n=$((n + 15)); echo "$n" > "$HOME/ticks"; echo $((1700000000 + n))',
    })) {
      const file = join(home, "bin", name)
      writeFileSync(file, `#!/bin/sh\n${source}\n`)
      chmodSync(file, 0o755)
    }
    const proc = Bun.spawn(
      [
        "sh",
        join(import.meta.dir, "../images/opencode/screen-ensure.sh"),
        ...args,
      ],
      {
        env: {
          ...process.env,
          HOME: home,
          OPEN_BOT_LLM_TOKEN: "synthetic-token",
          PATH: `${join(home, "bin")}:${process.env.PATH}`,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ])
    const calls = await Bun.file(join(home, "calls"))
      .text()
      .catch(() => "")
    return { code, stdout, stderr, calls }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

test("screen recovery makes one authoritative POST and polls GET until ready", async () => {
  const result = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"
if [ ! -f "$HOME/posted" ]; then touch "$HOME/posted"; printf '{"state":"allocating"}'; else printf '{"state":"ready","sessionId":"ses_fixture"}'; fi`)
  expect(result.code).toBe(0)
  expect(result.calls.match(/-X POST/g)).toHaveLength(1)
  expect(result.calls.match(/-X GET/g)).toHaveLength(1)
  expect(result.calls).toContain("/api/threads/ses_fixture/screen")
  expect(result.stdout).toBe("")
})

test("capacity is actionable and a lost allocation receipt is not blindly replayed", async () => {
  const capacity = await fixture(
    `printf '%s\\n' "$*" >> "$HOME/calls"; printf '{"state":"capacity","message":"all screens are occupied"}'`,
  )
  expect(capacity.code).toBe(1)
  expect(capacity.stderr).toContain("all screens are occupied")
  expect(capacity.stderr).toContain("ob-thread screen ses_fixture")
  // A lost response is not a verdict and never replays the mutation: the
  // wrapper falls back to GET polls inside its deadline (#279).
  const lost = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"; exit 52`)
  expect(lost.code).toBe(3)
  expect(lost.stderr).toContain('"state":"provisioning"')
  expect(lost.stderr).not.toContain("unverified")
  expect(lost.calls.match(/-X POST/g)).toHaveLength(1)
  expect(lost.calls.match(/-X GET/g).length).toBeGreaterThan(0)
  expect(lost.stderr).not.toContain("synthetic-token")
})

test("a transport timeout on the first call keeps polling and succeeds when the screen is ready (#279)", async () => {
  // The relaunch shape: the first POST times out against a saturated
  // desktop (curl 28), then GET polls see allocating, then ready.
  const result = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"
n=$(cat "$HOME/n" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$HOME/n"
case "$n" in 1) exit 28 ;; 2) printf '{"state":"allocating"}' ;; *) printf '{"state":"ready","sessionId":"ses_fixture"}' ;; esac`)
  expect(result.code).toBe(0)
  expect(result.stdout).toBe("")
  expect(result.stderr).toBe("")
  expect(result.calls.match(/-X POST/g)).toHaveLength(1)
  expect(result.calls.match(/-X GET/g).length).toBeGreaterThanOrEqual(2)
})

test("the first call is one bounded long-poll and the screen stays waitable, not failed", async () => {
  const result = await fixture(`printf '%s\\n' "$*" >> "$HOME/calls"
if [ "$1" = "-sS" ] && printf '%s' "$*" | grep -q -- '-X POST'; then printf '%s' "$*" > "$HOME/post-args"; fi
printf '{"state":"ready","sessionId":"ses_fixture"}'`)
  expect(result.code).toBe(0)
  expect(result.calls).toContain('"waitSeconds":60')
  expect(result.calls).toMatch(/--max-time 70/)
})

test("a held screen is a definite refusal, never polled", async () => {
  const held = await fixture(
    `printf '%s\\n' "$*" >> "$HOME/calls"; printf '{"state":"held","code":"screen_held","message":"The user holds this screen."}'`,
  )
  expect(held.code).toBe(1)
  expect(held.stderr).toContain("The user holds this screen.")
  expect(held.calls.match(/-X POST/g)).toHaveLength(1)
  expect(held.calls.match(/-X GET/g)).toBeNull()
})

test("ready requires the exact root and an absent or explicitly free hold", async () => {
  for (const receipt of [
    {},
    { sessionId: false },
    { sessionId: "other" },
    ...["unverified", true, null, 0].map((held) => ({
      sessionId: "ses_fixture",
      held,
    })),
  ]) {
    const response = JSON.stringify({ state: "ready", ...receipt })
    const result = await fixture("printf '%s' '" + response + "'")
    expect(result.code, response).toBe(1)
    expect(result.stderr).toContain("unverified")
  }
})
