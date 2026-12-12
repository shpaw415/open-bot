# Testing: cheapest first, never ship untested

Run the ladder in order and stop at the first failure. Each rung is an order of magnitude more expensive than the one before — a manifest typo caught by rung 1 must never reach the browser rung.

## The ladder

1. **Source review first** (`review.md`): Security, Good practices and UI/UX for any dashboard or textbox buttons/renderers. Require `ob-plugin council check DIR` to pass for the ladder below. Only `ob-plugin council test DIR` may run earlier under the Security-approved offline exception in review.md. Repeat from here after **every** edit.
2. **Test in isolation.** From the approved plugin root, follow the `sandbox` skill: `ob-sandbox check`, then `ob-sandbox run --copy -- bun test` for hermetic tests including `smoke.test.ts`. Use stubs for external services, tools and cron side effects; no real keys or live state. If confinement is unverified, stay source-only and report the block. Use the throwaway fixture below for approved server tests needing loopback (the offline box has no network interfaces). Never run hostile code on the desktop.
3. **`ob-plugin validate ~/plugins-create/<slug>`** — the last line is the verdict: `valid`, `valid with warnings` (advisory), `rejected for publish: <reason>` (exit 1), or `unverified: <reason>` (exit 1 — the control plane reached no verdict: it did not answer, or refused the check, and the reason says which; retry once the cause is fixed). The size budget prints first, before any build; fix every rejection in one pass.
4. **Coordinator UI check** for app pages: use a disposable `ob-process start --name review-ui --session SESSION -- ...` fixture with a fresh temp `DATA_DIR` and fresh, distinct page and owner tokens injected server-side by the test proxy. Never disable auth or use `dev-preview`. Load `desktop`; navigate to the fixture with `ob-chrome --session SESSION navigate URL`, inspect desktop and mobile (`viewport mobile`, then `viewport off`) with `ob-page --session SESSION read` and `ob-vnc --session SESSION capture FILE 2`. Use `ob-chrome --session SESSION emulate color-scheme light`, then `dark`, restore `auto`. Stop with `ob-process stop ID`. Without a fixture, `ob-preview up --session SESSION --entry ~/plugins-create/<slug>/server/server.ts` and `ob-preview relay --session SESSION` check the authenticated relay. Inspect the actual relay HTTP status, not just reachability; a 401 is a failure. Ask for the user's visual check via `![title](open-bot://preview)` if needed. Stop the preview before editing.
5. **`ob-plugin install --path ~/plugins-create/<slug>`** and test the *installed* payload, never the draft: run the `ob-plugin-<id>-*` binaries, read the installed skill copy (`ob-skill get <name>`) and follow it literally.
6. **Installed UI:** `ob-plugin page <id>` reports `starting: true` while warming. A bare port has neither proxy credentials nor `window.openbot`. This desktop's browser cannot open the signed-in dashboard: use the `panels.md` stub and installed server checks, leave the actual pane click to the user and report it as unverified. A reviewed install uses a snapshot; edits require new approval and reinstall.
7. **Stress-test** with the `stress-test` skill before any publish (and after any behavior change): 3–5 cases from the user's seat — happy path end-to-end, missing/default config, hostile input (empty / very long / unicode / nonsense), dependency-down failure path, and a repeat run that must not corrupt state. File defects with `ob-report`, iterate, cap at 3 rounds. Personas and cron jobs are exercised via one-shot `ob-cron` runs (`--persona`, `ob-cron run`) since the current thread cannot switch. If fixes change security, UI, or behavior, run a follow-up `review.md` pass before handing over for use or publishing.

## The test convention

- Tests are `*.test.ts` at the plugin root, run with `bun test`, written with `bun:test`. They are **not** declared in `files[]`, so they never ship — but they are committed to the repo and the doctor runs them on every pre-publish check.
- Keep `smoke.test.ts` and add one `describe` per surface you ship. Priorities, in order:
  1. Pure logic (parsing, shaping, guards) — export it from the module and assert on it directly. Free to run, no ports.
  2. Tool entry behavior with bad input: exit code and the single `{error}` JSON line.
  3. Server routes: spawn your own instance (below) and assert `/healthz`, the main route's happy path, and one hostile request.
- Tests are **hermetic**: no network beyond loopback, no reliance on another plugin being installed, no clock-dependent assertions. A test that needs a key tests the *key-missing* path instead — that path is a feature.
- **Guard/auto scripts get the silence test:** stub the CLIs they call (fixture files + PATH stubs in a temp `HOME`), then assert the contract — first run emits `[cron-agent]` with the items, an immediate second run prints *nothing*, a new/changed fixture line emits only that line, and a failing fetch exits non-zero without advancing the seen state (the next good run still emits the item). The same shape tests any loop-batching tool: one call over a multi-page fixture returns the complete result.

## The data-safety rule (non-negotiable)

A harness that hits a live server must never be able to touch real user data — a real plugin's cleanup once deleted every live vault account because it ran against the default port. Always:

- Spawn **your own** server instance on a throwaway port (env `OPEN_BOT_PAGE_PORT=0` picks an ephemeral one — read the actual port from the server handle or stdout, never assume).
- Point every data/config env (`DATA_DIR`, config paths, sqlite paths, `OPEN_BOT_PAGE_TOKEN`) at a **fresh temp directory / test value**.
- Before any cleanup or delete, assert the target is that temp directory. Refuse to run against a default port, default path, or missing env.

Skeleton for the server rung:

```ts
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("server answers healthz and the main route on a throwaway instance", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ob-plugin-test-"))
  const token = crypto.randomUUID()
  const proc = Bun.spawn(["bun", "server/server.ts"], {
    cwd: import.meta.dir,
    env: {
      HOME: dataDir,
      PATH: process.env.PATH,
      OPEN_BOT_PAGE_PORT: "4891", // throwaway, never the 4740-4759 live range
      OPEN_BOT_PAGE_TOKEN: token,
      OPEN_BOT_PAGE_OWNER_TOKEN: crypto.randomUUID(),
      DATA_DIR: dataDir,
    },
    stdout: "ignore",
    stderr: "ignore",
  })
  try {
    // poll /healthz until the server is up (bounded; a 503 means still loading)
    let up = false
    for (let i = 0; i < 50 && !up; i++) {
      up = await fetch("http://127.0.0.1:4891/healthz")
        .then((r) => r.ok)
        .catch(() => false)
      if (!up) await Bun.sleep(100)
    }
    expect(up).toBe(true)
    const res = await fetch("http://127.0.0.1:4891/api/ping", {
      headers: { "x-open-bot-page-token": token },
    })
    expect(res.ok).toBe(true)
  } finally {
    proc.kill()
    await proc.exited
  }
})
```

## When something fails

- A real plugin bug: fix in the checkout, re-run the ladder from rung 1 for that surface. Never patch the installed payload — it hides the bug and the next install resurrects it.
- Work left after this thread: `ob-report add --plugin <slug> --kind bug --title "..." --detail "Expected: ... Actual: ... Repeat: ..."`. A defect in open-bot itself surfaced by the test: `ob-improve add`. No secrets in any report.
- Save a working harness (ports, commands, assertions) as a `shortcut` skill so the next session reuses it instead of re-deriving it.
