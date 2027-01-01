import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const script = join(import.meta.dir, "ob-thread.sh")

function fakeCurl(home: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  prev="$arg"
done
if [ "$method" = "GET" ]; then
  printf '%s\\n' '{"threads":[{"id":"t1","title":"worker:job"},{"id":"t2","title":"Chat"}]}'
else
  printf '%s\\n' '{"id":"ses_1","title":"worker:Scrape prices","display":false}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  return bin
}

async function run(
  home: string,
  args: string[],
  extra: Record<string, string> = {},
) {
  const proc = Bun.spawn(["sh", script, ...args], {
    cwd: home,
    env: {
      ...process.env,
      OPEN_BOT_SESSION_ID: "",
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
      ...extra,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function argsOf(home: string) {
  return (await Bun.file(join(home, "curl.args")).text()).split("\n")
}

async function bodyOf(home: string) {
  return JSON.parse(await Bun.file(join(home, "curl.body")).text())
}

function dedupeId(target: string, text: string) {
  return createHash("sha256").update(`${target}\n${text}`).digest("hex")
}

test("start posts the title, display flag, and message", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "start",
      "--title",
      "Scrape prices",
      "--message",
      "go fetch",
      "--display",
      "--standalone",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "ses_1",
      title: "worker:Scrape prices",
      display: false,
    })
    const args = await argsOf(home)
    expect(args).toContain("-X")
    expect(args).toContain("POST")
    expect(args.join(" ")).toContain("/api/threads")
    expect(await bodyOf(home)).toEqual({
      title: "Scrape prices",
      display: true,
      message: "go fetch",
      standalone: true,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("start --sandbox sends the profile, copyIn, and broker model", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "start",
      "--sandbox",
      "locked",
      "--title",
      "Paste",
      "--message",
      "do it",
      "--copy-in",
      "/home/agent/workspace/a.txt",
      "--copy-in",
      "/home/agent/workspace/b.txt",
      "--model",
      "small",
    ])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      title: "Paste",
      display: true,
      message: "do it",
      model: "open-bot-sandbox/small",
      sandbox: "locked",
      copyIn: ["/home/agent/workspace/a.txt", "/home/agent/workspace/b.txt"],
    })
    const refused = await run(home, [
      "start",
      "--sandbox",
      "locked",
      "--council",
      "team",
    ])
    expect(refused.code).toBe(2)
    // A provider/model ref is brokered through the vault and passes to
    // the control plane untouched; a bare non-slash model is refused.
    const brokered = await run(home, [
      "start",
      "--sandbox",
      "locked",
      "--model",
      "openai/gpt-5",
    ])
    expect(brokered.code).toBe(0)
    expect((await bodyOf(home)).model).toBe("openai/gpt-5")
    const badModel = await run(home, [
      "start",
      "--sandbox",
      "locked",
      "--model",
      "gpt-5",
    ])
    expect(badModel.code).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("start without --display omits the flag from the body", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["start", "--title", "Job", "--standalone"])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({ title: "Job", standalone: true })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--persona defaults to visible and sends the persona", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "start",
      "--title",
      "Add export",
      "--persona",
      "Software manager",
      "--message",
      "do it",
      "--standalone",
    ])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      title: "Add export",
      display: true,
      persona: "Software manager",
      message: "do it",
      standalone: true,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--hidden overrides the persona visibility default", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "start",
      "--title",
      "bg",
      "--persona",
      "Software manager",
      "--hidden",
      "--standalone",
    ])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      title: "bg",
      persona: "Software manager",
      standalone: true,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("prints the matched persona when the control plane returns one", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"id":"ses_2","title":"worker:Add export","display":false,"persona":{"id":"p1","name":"Software manager","matched":"fuzzy"}}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, [
      "start",
      "--persona",
      "softwre managr",
      "--hidden",
      "--standalone",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "ses_2",
      title: "worker:Add export",
      display: false,
      persona: { id: "p1", name: "Software manager", matched: "fuzzy" },
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("an unknown persona fails with suggestions", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"error":"unknown persona \\"zzz\\"","suggestions":["Software manager","Chef"]}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, [
      "start",
      "--persona",
      "zzz",
      "--standalone",
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("unknown persona")
    expect(result.stderr).toContain("did you mean: Software manager, Chef")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("bare start is refused council-first before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["start"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--council")
    expect(result.stderr).toContain("--standalone")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("a loose helper start is refused; --standalone sends the bypass", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const loose = await run(home, [
      "start",
      "--title",
      "Job",
      "--message",
      "go",
    ])
    expect(loose.code).toBe(2)
    expect(loose.stderr).toContain("user explicitly asked")
    const result = await run(home, ["start", "--standalone"])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({ standalone: true })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("#671 --no-wake needs a standalone start without an explicit creator", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    for (const args of [["--council", "team"], ["--sandbox", "job"], ["--standalone", "--from", "ses_a"]])
      expect((await run(home, ["start", "--no-wake", ...args])).code).toBe(2)
    const result = await run(home, ["start", "--standalone", "--display", "--no-wake"], {
      OPEN_BOT_SESSION_ID: "ses_a",
    })
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      display: true, standalone: true, callerSessionId: "ses_a", noWake: true,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--standalone cannot combine with --council or --sandbox", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const withCouncil = await run(home, [
      "start",
      "--council",
      "team",
      "--standalone",
    ])
    expect(withCouncil.code).toBe(2)
    expect(withCouncil.stderr).toContain("cannot be combined with --council")
    const withSandbox = await run(home, [
      "start",
      "--sandbox",
      "locked",
      "--standalone",
    ])
    expect(withSandbox.code).toBe(2)
    expect(withSandbox.stderr).toContain("cannot be combined with --sandbox")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("start sends per-member persona, model, and effort picks", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "start",
      "--council",
      "auth-review",
      "--role",
      "Reviewer",
      "--persona",
      "Software manager",
      "--model",
      "prov/reasoner",
      "--effort",
      "high",
      "--title",
      "Token storage",
      "--message",
      "Review it",
    ])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      title: "Token storage",
      persona: "Software manager",
      model: "prov/reasoner",
      effort: "high",
      council: "auth-review",
      role: "Reviewer",
      message: "Review it",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("start forwards OPEN_BOT_SESSION_ID as callerSessionId for non-sandbox threads", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(
      home,
      [
        "start",
        "--council",
        "review",
        "--from",
        "ses_orig",
        "--title",
        "Check",
      ],
      { OPEN_BOT_SESSION_ID: "ses_fork" },
    )
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      title: "Check",
      council: "review",
      from: "ses_orig",
      callerSessionId: "ses_fork",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--model without provider/model fails before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["start", "--model", "reasoner"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--model must be provider/model")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("models lists connected models with their effort levels", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '%s\\n' '{"models":[{"providerID":"prov","modelID":"reasoner","name":"Reasoner","variants":["low","high"]},{"providerID":"prov","modelID":"plain","variants":[]}]}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["models"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      "prov/reasoner  Reasoner  [efforts: low, high]\nprov/plain\n",
    )
    expect((await argsOf(home)).join(" ")).toContain("/api/cron/models")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("list issues a GET and prints one line per hidden thread", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["list"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("- [t1] worker:job\n- [t2] Chat\n")
    const args = await argsOf(home)
    expect(args).toContain("GET")
    expect(args.join(" ")).toContain("/api/threads")
    expect(await Bun.file(join(home, "curl.body")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("screen status and ensure use the authoritative per-session endpoint", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '{"sessionId":"ses_fixture","state":"allocating"}'
`,
    )
    const status = await run(home, ["screen", "ses_fixture"])
    expect(status.code).toBe(0)
    expect((await argsOf(home)).join(" ")).toContain(
      "/api/threads/ses_fixture/screen",
    )
    expect(await argsOf(home)).toContain("GET")
    const ensure = await run(home, ["screen", "ses_fixture", "--ensure"])
    expect(await argsOf(home)).toContain("POST")
    expect(JSON.parse(ensure.stdout).state).toBe("allocating")
    // Still provisioning is waitable, not failed: the caller can tell it
    // apart from a refusal (#283).
    expect(ensure.code).toBe(3)
    expect(ensure.stderr).toContain("waitable, not failed")
    // A receipt from an older control plane names no step.
    expect(ensure.stderr).toContain(
      "(state allocating; waiting for the allocator)",
    )
    // With the allocation's own facts, the line says what it waits for and
    // for how long (#305).
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '{"sessionId":"ses_fixture","state":"allocating","step":"queued","queuedAhead":2,"since":1700000000000,"waitingSeconds":95}'
`,
    )
    const queued = await run(home, ["screen", "ses_fixture", "--ensure"])
    expect(queued.code).toBe(3)
    expect(queued.stderr).toContain(
      "(state allocating; waiting for the screen queue of this desktop (2 screen operation(s) ahead) — 95s so far)",
    )
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '{"sessionId":"ses_fixture","state":"ready"}'
`,
    )
    const ready = await run(home, ["screen", "ses_fixture", "--ensure"])
    expect(ready.code).toBe(0)
    expect(JSON.parse(ready.stdout).state).toBe("ready")
    const gone = await run(home, ["screen", "ses_fixture"])
    expect(gone.code).toBe(0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("screen answers a typed waitable receipt when the control plane does not answer (#283)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1)); printf '%s' "$n" > "$FAKE_COUNT"
exit 28
`,
    )
    writeFileSync(join(home, "bin/sleep"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(home, "bin/sleep"), 0o755)
    const extra = { FAKE_COUNT: join(home, "count") }
    // A read is idempotent: it gets the bounded retry, then the envelope.
    const status = await run(home, ["screen", "ses_fixture"], extra)
    expect(status.code).toBe(3)
    expect(JSON.parse(status.stdout)).toMatchObject({
      code: "transport_unavailable",
      retryable: true,
    })
    expect(status.stderr).not.toContain("request to control plane failed")
    expect(await Bun.file(join(home, "count")).text()).toBe("3")
    // A mutation is never replayed: one attempt, then the same envelope
    // saying the result is not confirmed — never a bare prose failure.
    const ensure = await run(home, ["screen", "ses_fixture", "--ensure"], extra)
    expect(ensure.code).toBe(3)
    expect(JSON.parse(ensure.stdout)).toMatchObject({
      code: "transport_unavailable",
    })
    expect(JSON.parse(ensure.stdout).error).toContain("NOT confirmed")
    expect(await Bun.file(join(home, "count")).text()).toBe("4")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council close reconciles an already-gone council and passes explicit force", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
case "$*" in */status*) printf '{"error":"not found"}\\n404' ;; *) printf '{"deleted":[],"skipped":[],"closed":true,"alreadyGone":true}\\n200' ;; esac
`,
    )
    expect((await run(home, ["council", "close", "gone"])).code).toBe(0)
    expect(await argsOf(home)).toContain("DELETE")
    expect(
      (await run(home, ["council", "close", "gone", "--force"])).code,
    ).toBe(0)
    expect((await argsOf(home)).join(" ")).toContain("?force=1")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("control-plane errors fail with the server message", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"error":"title cannot start with the reserved worker: prefix"}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, [
      "start",
      "--title",
      "worker:x",
      "--standalone",
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("reserved worker: prefix")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("unknown options and commands fail before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const badOption = await run(home, ["start", "--stealth"])
    expect(badOption.code).toBe(2)
    expect(badOption.stderr).toContain("unknown option: --stealth")
    const badCmd = await run(home, ["remove", "x"])
    expect(badCmd.code).toBe(2)
    expect(badCmd.stderr).toContain("unknown command: remove")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("missing token fails before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["list"], { OPEN_BOT_LLM_TOKEN: "" })
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("OPEN_BOT_LLM_TOKEN")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlWithDelete(home: string, emptyList = false) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  prev="$arg"
done
if [ "$method" = "GET" ]; then
  ${emptyList ? "printf '%s\\n' '{\"threads\":[]}'" : 'printf \'%s\\n\' \'{"threads":[{"id":"t1","title":"worker:job"},{"id":"t2","title":"worker:cleanup"}]}\''}
elif [ "$method" = "DELETE" ]; then
  printf '%s\\n' '{"deleted":["t1"],"skipped":[{"id":"t2","reason":"not a hidden agent thread"}]}'
else
  printf '%s\\n' '{"id":"ses_1","title":"worker:Scrape prices","display":false}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("delete sends the ids and reports skipped threads", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDelete(home)
    const result = await run(home, ["delete", "t1", "t2"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      "deleted: t1\nskipped [t2]: not a hidden agent thread\n",
    )
    const args = await argsOf(home)
    expect(args).toContain("DELETE")
    expect(args.join(" ")).toContain("/api/threads")
    expect(await bodyOf(home)).toEqual({ ids: ["t1", "t2"] })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("delete --all expands the list into ids", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDelete(home)
    const result = await run(home, ["delete", "--all"])
    expect(result.code).toBe(0)
    // The ids were never passed on the CLI: they came from the list call.
    expect(await bodyOf(home)).toEqual({ ids: ["t1", "t2"] })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("delete --all with nothing to delete fails before the delete call", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDelete(home, true)
    const result = await run(home, ["delete", "--all"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("nothing to delete")
    // Only the list GET ran — no DELETE request carried a body.
    expect(await argsOf(home)).not.toContain("DELETE")
    expect(await Bun.file(join(home, "curl.body")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("delete without ids prints usage", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDelete(home)
    const result = await run(home, ["delete"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("Usage:")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("stop posts to the thread stop route", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["stop", "t1"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ses_1")
    const args = await argsOf(home)
    expect(args).toContain("POST")
    expect(args.join(" ")).toContain("/api/threads/t1/stop")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post sends the message body to the thread post route", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, ["post", "t1", "Stop editing", "and report"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("ses_1")
    const args = await argsOf(home)
    expect(args.join(" ")).toContain("/api/threads/t1/post")
    expect(await bodyOf(home)).toEqual({
      message: "Stop editing and report",
      dedupeId: dedupeId("t1", "Stop editing and report"),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("relay sends the handle and text to the scoped relay route (#134)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    const result = await run(home, [
      "relay",
      "obr_synthetic",
      "Voice transcript",
      "is ready",
    ])
    expect(result.code).toBe(0)
    const args = await argsOf(home)
    expect(args.join(" ")).toContain("/api/thread-relay")
    expect(args.join(" ")).not.toContain("/api/threads/")
    expect(await bodyOf(home)).toEqual({
      token: "obr_synthetic",
      message: "Voice transcript is ready",
      dedupeId: dedupeId("obr_synthetic", "Voice transcript is ready"),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("stop and post usage errors never call curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurl(home)
    expect((await run(home, ["stop"])).code).toBe(2)
    expect((await run(home, ["post", "t1"])).code).toBe(2)
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlWithModel(home: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  prev="$arg"
done
case "$*" in
  */post*)
    printf '%s\\n' '{"id":"t1","posted":true,"model":"prov/reasoner","effort":"high"}' ;;
  *)
    if [ "$method" = "GET" ]; then
      printf '%s\\n' '{"id":"t1","model":"prov/fast","effort":null,"thread":{"model":"prov/fast","effort":null}}'
    else
      printf '%s\\n' '{"id":"t1","model":"prov/reasoner","effort":"high","thread":{"model":"prov/reasoner","effort":"high"},"effortDropped":"low"}'
    fi ;;
esac
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("model without flags reads the thread's current pick", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, ["model", "t1"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      model: "prov/fast",
      effort: null,
      thread: { model: "prov/fast", effort: null },
    })
    const args = await argsOf(home)
    expect(args).toContain("GET")
    expect(args.join(" ")).toContain("/api/threads/t1/model")
    expect(await Bun.file(join(home, "curl.body")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("model with flags posts the switch and reports a dropped effort", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, [
      "model",
      "t1",
      "--model",
      "prov/reasoner",
      "--effort",
      "high",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      model: "prov/reasoner",
      effort: "high",
      thread: { model: "prov/reasoner", effort: "high" },
      effortDropped: "low",
    })
    expect(result.stderr).toContain('pinned effort "low"')
    expect(await bodyOf(home)).toEqual({
      model: "prov/reasoner",
      effort: "high",
    })
    expect((await argsOf(home)).join(" ")).toContain("/api/threads/t1/model")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("model --model default clears the pin with a null half", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, ["model", "t1", "--model", "default"])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({ model: null })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("model with a bare model id fails before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, ["model", "t1", "--model", "reasoner"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--model must be provider/model or default")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post --model/--effort switch rides the message body", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, [
      "post",
      "t1",
      "--model",
      "prov/reasoner",
      "--effort",
      "high",
      "Now the hard part",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      posted: true,
      model: "prov/reasoner",
      effort: "high",
    })
    expect(await bodyOf(home)).toEqual({
      message: "Now the hard part",
      model: "prov/reasoner",
      effort: "high",
      dedupeId: dedupeId("t1", "Now the hard part"),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// #168: the step cap is a per-thread pick like model and effort — `unlimited`
// binds the no-cap agent, `default` the capped one.
function fakeCurlWithSteps(home: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  prev="$arg"
done
case "$*" in
  */post*)
    printf '%s\\n' '{"id":"t1","posted":true,"steps":"unlimited"}' ;;
  *)
    if [ "$method" = "GET" ]; then
      printf '%s\\n' '{"id":"t1","model":"prov/fast","effort":null,"stepCap":"unlimited","thread":{"model":"prov/fast","effort":null,"steps":"unlimited"}}'
    else
      printf '%s\\n' '{"id":"t1","model":"prov/fast","effort":null,"stepCap":512,"thread":{"model":"prov/fast","effort":null,"steps":"default"}}'
    fi ;;
esac
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("model reads and switches the step cap like the other halves (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithSteps(home)
    const read = await run(home, ["model", "t1"])
    expect(read.code).toBe(0)
    // `steps` is the cap the thread runs under; the pinned binding rides
    // `thread.steps`.
    expect(JSON.parse(read.stdout)).toEqual({
      id: "t1",
      model: "prov/fast",
      effort: null,
      steps: "unlimited",
      thread: { model: "prov/fast", effort: null, steps: "unlimited" },
    })
    const unlimited = await run(home, ["model", "t1", "--steps", "unlimited"])
    expect(unlimited.code).toBe(0)
    expect(await bodyOf(home)).toEqual({ steps: "unlimited" })
    const back = await run(home, ["model", "t1", "--steps", "default"])
    expect(back.code).toBe(0)
    // `default` clears the binding with a null half, like --model default
    expect(await bodyOf(home)).toEqual({ steps: null })
    expect(JSON.parse(back.stdout).steps).toBe(512)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("--steps must be unlimited or default, refused before curl (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithSteps(home)
    for (const argv of [
      ["model", "t1", "--steps", "big"],
      ["post", "t1", "--steps", "none", "continue"],
    ]) {
      const refused = await run(home, argv)
      expect(refused.code).toBe(2)
      expect(refused.stderr).toContain("--steps must be unlimited or default")
    }
    // a dangling flag is a usage error
    const dangling = await run(home, ["model", "t1", "--steps"])
    expect(dangling.code).toBe(2)
    expect(dangling.stderr).toContain("Usage:")
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post --steps on an older control plane says the switch was not confirmed (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    // fakeCurlWithModel's post receipt predates the steps switch: it
    // carries no `steps`, so the switch cannot have been applied.
    fakeCurlWithModel(home)
    const result = await run(home, [
      "post",
      "t1",
      "--steps",
      "unlimited",
      "continue",
    ])
    // the message was posted; only the switch is in doubt
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).posted).toBe(true)
    expect(result.stderr).toContain("did not confirm the --steps switch")
    expect(result.stderr).toContain("ob-thread model t1")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post --steps unlimited rides the message body and the receipt (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithSteps(home)
    const result = await run(home, [
      "post",
      "t1",
      "--steps",
      "unlimited",
      "continue: collect the receipts",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      posted: true,
      steps: "unlimited",
    })
    expect(await bodyOf(home)).toEqual({
      message: "continue: collect the receipts",
      steps: "unlimited",
      dedupeId: dedupeId("t1", "continue: collect the receipts"),
    })
    // a deferred post cannot switch the cap either
    const deferred = await run(home, [
      "post",
      "t1",
      "--at",
      "+30m",
      "--steps",
      "unlimited",
      "continue",
    ])
    expect(deferred.code).toBe(2)
    expect(deferred.stderr).toContain(
      "--at cannot switch model, effort, or steps",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post keeps flag-like words inside the text, and -- starts the text", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const mid = await run(home, ["post", "t1", "explain --model flags"])
    expect(mid.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      message: "explain --model flags",
      dedupeId: dedupeId("t1", "explain --model flags"),
    })
    const headed = await run(home, ["post", "t1", "--", "--model is a flag"])
    expect(headed.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      message: "--model is a flag",
      dedupeId: dedupeId("t1", "--model is a flag"),
    })
    const unknown = await run(home, ["post", "t1", "--stealth", "hi"])
    expect(unknown.code).toBe(2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// A control plane answering the deferred-post routes: the post reply for
// POSTs, the inspect reply for GETs.
function fakeCurlWithDeferred(
  home: string,
  postReply: string,
  inspectReply: string,
) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  prev="$arg"
done
if [ "$method" = "GET" ]; then
  printf '%s\\n' '${inspectReply}'
else
  printf '%s\\n' '${postReply}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

const scheduledReceipt =
  '{"id":"t1","posted":false,"scheduled":{"jobId":"job-1","atMs":1796721900000,"at":"2026-12-08T07:25:00.000Z"}}'

test("post --at sends the time with the message and prints the scheduled receipt (#285)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(home, scheduledReceipt, '{"id":"t1","scheduled":null}')
    const result = await run(home, [
      "post",
      "t1",
      "--at",
      "2026-12-08T07:25:00Z",
      "continue: finish",
      "the report",
    ])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      posted: false,
      scheduled: {
        jobId: "job-1",
        atMs: 1796721900000,
        at: "2026-12-08T07:25:00.000Z",
      },
    })
    const args = await argsOf(home)
    expect(args.join(" ")).toContain("/api/threads/t1/post")
    // The time travels as typed — the control plane reads it — and no
    // in-memory dedupeId rides a deferred post: its slot is the dedupe.
    expect(await bodyOf(home)).toEqual({
      message: "continue: finish the report",
      at: "2026-12-08T07:25:00Z",
    })

    // A relative time passes through the same way, and `--` still starts
    // a text that itself looks like a flag.
    const relative = await run(home, [
      "post",
      "t1",
      "--at",
      "+2h",
      "--",
      "--at looks like a flag",
    ])
    expect(relative.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      message: "--at looks like a flag",
      at: "+2h",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post --at reports a replaced pending post and a server refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(
      home,
      '{"id":"t1","posted":false,"replaced":true,"scheduled":{"jobId":"job-2","atMs":1796722600000,"at":"2026-12-08T07:36:40.000Z"}}',
      '{"id":"t1","scheduled":null}',
    )
    const replaced = await run(home, ["post", "t1", "--at", "+90m", "continue"])
    expect(replaced.code).toBe(0)
    expect(JSON.parse(replaced.stdout)).toMatchObject({
      id: "t1",
      posted: false,
      replaced: true,
    })

    // The control plane's typed refusal (past, too far, unreadable) is
    // surfaced like any other server error, not swallowed.
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' '{"error":"at must be at least 30 seconds ahead: \\"2020-01-01T00:00:00Z\\" is in the past","code":"at_in_past"}'
`,
    )
    chmodSync(join(home, "bin/curl"), 0o755)
    const refused = await run(home, [
      "post",
      "t1",
      "--at",
      "2020-01-01T00:00:00Z",
      "continue",
    ])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain(
      "ob-thread: at must be at least 30 seconds ahead",
    )
    expect(refused.stdout).toBe("")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("post --scheduled prints the pending deferred post, or none (#285)", async () => {
  const empty = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(
      empty,
      scheduledReceipt,
      '{"id":"t1","scheduled":null}',
    )
    const result = await run(empty, ["post", "t1", "--scheduled"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("none\n")
    const args = await argsOf(empty)
    expect(args.join(" ")).toContain("/api/threads/t1/post/scheduled")
    expect(args).toContain("GET")
  } finally {
    rmSync(empty, { recursive: true, force: true })
  }
  const pending = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(
      pending,
      scheduledReceipt,
      '{"id":"t1","scheduled":{"jobId":"job-9","at":"2026-12-08T07:25:00.000Z","atMs":1796721900000,"text":"continue: finish the report"}}',
    )
    const result = await run(pending, ["post", "t1", "--scheduled"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      jobId: "job-9",
      at: "2026-12-08T07:25:00.000Z",
      atMs: 1796721900000,
      text: "continue: finish the report",
    })
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
})

test("--at and --scheduled usage errors never call curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(home, scheduledReceipt, '{"id":"t1","scheduled":null}')
    // A missing time or text is a usage error — and so is an empty one:
    // a coordinator building the time from an empty variable must get a
    // refusal, never an immediate post.
    const emptyAt = await run(home, ["post", "t1", "--at", "", "continue"])
    expect(emptyAt.code).toBe(2)
    expect(emptyAt.stderr).toContain("would post immediately")
    expect(await Bun.file(join(home, "curl.body")).exists()).toBe(false)
    expect((await run(home, ["post", "t1", "--at"])).code).toBe(2)
    expect(
      (await run(home, ["post", "t1", "--at", "2026-12-08T07:25:00Z"])).code,
    ).toBe(2)
    // --scheduled inspects only: no text, no time, no model flags.
    expect(
      (await run(home, ["post", "t1", "--scheduled", "continue"])).code,
    ).toBe(2)
    expect(
      (await run(home, ["post", "t1", "--scheduled", "--at", "+1h"])).code,
    ).toBe(2)
    expect(
      (await run(home, ["post", "t1", "--scheduled", "--model", "prov/fast"]))
        .code,
    ).toBe(2)
    expect(
      (await run(home, ["post", "t1", "--at", "+1h", "--scheduled"])).code,
    ).toBe(2)
    // --at cannot switch the model, whichever side of the other flag it sits on.
    for (const argv of [
      ["post", "t1", "--at", "+1h", "--model", "prov/fast", "continue"],
      ["post", "t1", "--model", "prov/fast", "--at", "+1h", "continue"],
      ["post", "t1", "--effort", "high", "--at", "+1h", "continue"],
    ]) {
      const refused = await run(home, argv)
      expect(refused.code).toBe(2)
      expect(refused.stderr).toContain(
        "--at cannot switch model, effort, or steps",
      )
    }
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("an --at typed after the text started is message text, not a flag", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithModel(home)
    const result = await run(home, [
      "post",
      "t1",
      "wait, then --at +1h",
      "is not a flag here",
    ])
    expect(result.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      message: "wait, then --at +1h is not a flag here",
      dedupeId: dedupeId("t1", "wait, then --at +1h is not a flag here"),
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("plugin review stalls, usage limits and step caps name resume instead of post (#401)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const resume = "ob-plugin council resume /home/agent/plugins-create/demo"
    const resetAt = "2026-12-08T07:20:34.000Z"
    const member = {
      role: "Security",
      title: "",
      status: "idle",
      lastReply: "",
    }
    fakeCurlWithDeferred(
      home,
      "{}",
      JSON.stringify({
        name: "review-demo",
        resume,
        members: [
          { ...member, sessionId: "a", stalled: true, endDetail: "error" },
          {
            ...member,
            sessionId: "b",
            stalled: true,
            stopKind: "usage_limit",
            resetAt,
          },
          {
            ...member,
            sessionId: "c",
            stepCapReached: true,
            steps: 512,
            stepCap: 512,
          },
          { ...member, sessionId: "d", relaunch: resume },
        ],
      }),
    )
    const result = await run(home, ["council", "status", "review-demo"])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(resetAt)
    expect(result.stdout).toContain("would void the report")
    expect(result.stdout).not.toContain("ob-thread post")
    const lines = result.stdout
      .split("\n")
      .filter((line) => /STALLED|STEP CAP|NEVER STARTED/.test(line))
    expect(lines).toHaveLength(4)
    for (const line of lines) expect(line).toContain(resume)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait keeps the reviewer's step-cap relaunch (#401)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const relaunch = "ob-plugin council resume /home/agent/plugins-create/demo"
    fakeCurlWithDeferred(
      home,
      "{}",
      JSON.stringify({
        state: "idle",
        stepCapReached: true,
        steps: 512,
        stepCap: 512,
        relaunch,
      }),
    )
    const result = await run(home, ["wait", "a"])
    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(relaunch)
    expect(result.stderr).not.toContain("ob-thread post")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait never suggests a post for a watchdog stop at the step cap", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithDeferred(
      home,
      "{}",
      JSON.stringify({
        state: "stalled",
        stopSource: "watchdog",
        stepCapReached: true,
        steps: 512,
        stepCap: 512,
      }),
    )
    const result = await run(home, ["wait", "a"])
    expect(result.stderr).toContain("watchdog")
    expect(result.stderr).not.toContain("ob-thread post")
    expect(result.stderr).not.toContain("council resume")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council status names the deferred relaunch for a usage-limit stall (#285)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const member = (overrides: Record<string, unknown>) =>
      JSON.stringify({
        sessionId: "ses_m",
        role: "Researcher",
        title: "OAuth paths",
        status: "idle",
        statusSource: "live",
        lastReply: "",
        endState: "error",
        endDetail: "",
        stalled: true,
        providerLimit: false,
        resetAt: null,
        persona: "",
        model: "",
        effort: "",
        ...overrides,
      })
    fakeCurlWithDeferred(
      home,
      "{}",
      `{"name":"auth-review","statusVerified":true,"members":[${member({
        sessionId: "ses_limit",
        endDetail:
          "Usage limit reached for 5 hour. Your limit will reset at 2026-12-08 07:20:34",
        stopSource: "provider",
        stopKind: "usage_limit",
        providerLimit: true,
        resetAt: "2026-12-08T07:20:34.000Z",
      })},${member({
        sessionId: "ses_refusal",
        endDetail: "content flagged for cybersecurity risk",
        stopSource: "provider",
        stopDetail: "content flagged for cybersecurity risk",
      })}]}`,
    )
    const result = await run(home, ["council", "status", "auth-review"])
    expect(result.code).toBe(0)
    // The ready-to-run command, five minutes past the reset.
    expect(result.stdout).toContain(
      'defer the relaunch with ob-thread post ses_limit --at 2026-12-08T07:25:34Z "continue: ..."',
    )
    expect(result.stdout).toContain("ob-cron remove JOBID cancels")
    // A policy refusal keeps its own wording: it is not a usage limit.
    expect(result.stdout).toContain(
      "— refused by the model provider (content flagged for cybersecurity risk) — verify deliverables, relaunch with ob-thread post",
    )
    expect(result.stdout).not.toContain("ses_refusal --at")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council status names each member's step cap, a step-cut member, and the jobs it still owns (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const member = (overrides: Record<string, unknown>) =>
      JSON.stringify({
        sessionId: "ses_x",
        role: "",
        title: "",
        status: "idle",
        statusSource: "live",
        lastReply: "",
        endState: "done",
        endDetail: "",
        stalled: false,
        ...overrides,
      })
    const cut = member({
      sessionId: "ses_cut",
      role: "Builder",
      title: "migrate the db",
      lastReply: "I ran out of steps, here is where I stopped",
      stepCap: 512,
      stepCapReached: true,
      steps: 512,
      processes: [{ id: "job-9", name: "test-run", state: "running" }],
    })
    const unlimited = member({
      sessionId: "ses_inf",
      role: "Researcher",
      status: "busy",
      stepCap: "unlimited",
    })
    // a stalled member whose jobs are all gone says so explicitly
    const stalled = member({
      sessionId: "ses_stall",
      role: "Tester",
      endState: "error",
      endDetail: "provider error",
      stalled: true,
      stepCap: 256,
      processes: [],
      // two jobs on this desktop were started without --session
      unattributedProcesses: 2,
    })
    // stalled AND step-cut: the owned-jobs line follows both verdicts, once
    const both = member({
      sessionId: "ses_both",
      role: "Mover",
      endState: "error",
      endDetail: "provider error",
      stalled: true,
      stepCap: 512,
      stepCapReached: true,
      steps: 512,
      processes: [{ id: "job-8", name: "pack", state: "running" }],
    })
    fakeCurlWithDeferred(
      home,
      "{}",
      `{"name":"build","statusVerified":true,"members":[${cut},${unlimited},${stalled},${both}]}`,
    )
    const result = await run(home, ["council", "status", "build"])
    expect(result.code).toBe(0)
    // the cap each member runs under rides the bracket tags
    expect(result.stdout).toContain("Researcher (busy)")
    expect(result.stdout).toContain("steps: unlimited")
    expect(result.stdout).toContain("steps: 256")
    // a cut turn is named as such, with the relaunch on the no-cap agent
    expect(result.stdout).toContain(
      "STEP CAP: the last turn ran 512 steps and reached the step cap (512)",
    )
    expect(result.stdout).toContain(
      'ob-thread post ses_cut --steps unlimited "continue: ..."',
    )
    // registered jobs nobody will collect: listed, or explicitly none
    expect(result.stdout).toContain(
      "owned processes still running: job-9 test-run (running)",
    )
    // jobs started without --session are counted, never folded into none
    expect(result.stdout).toContain(
      "owned processes: none registered under this member — 2 job(s) on this desktop were started without --session",
    )
    expect(result.stdout).toContain("ob-process start --session SESSION")
    // a member that is both stalled and step-cut lists its jobs ONCE
    expect(result.stdout.match(/job-8 pack \(running\)/g)).toHaveLength(1)
    // once per member the verdicts apply to: cut, stalled, both
    expect(result.stdout.match(/owned processes/g)).toHaveLength(3)
    expect(result.stdout).toContain(
      "STALLED: last turn did not end cleanly (provider error)",
    )
    expect(result.stdout).not.toContain("owned processes: none running")
    // an older control plane that reports no cap: no tag, no verdict
    const olderHome = mkdtempSync(join(tmpdir(), "ob-thread-"))
    try {
      fakeCurlWithDeferred(
        olderHome,
        "{}",
        `{"name":"build","statusVerified":true,"members":[${member({ sessionId: "ses_old" })}]}`,
      )
      const older = await run(olderHome, ["council", "status", "build"])
      expect(older.code).toBe(0)
      expect(older.stdout).not.toContain("steps:")
      expect(older.stdout).not.toContain("STEP CAP")
      expect(older.stdout).not.toContain("owned processes")
    } finally {
      rmSync(olderHome, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlWithStatus(home: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1))
printf '%s' "$n" > "$FAKE_COUNT"
if [ "$n" -le 1 ]; then
  printf '%s\\n' '{"id":"t1","running":true,"state":"busy"}'
else
  printf '%s\\n' '{"id":"t1","running":false,"state":"idle"}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("wait polls until the thread goes idle and prints the final state", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    const result = await run(home, ["wait", "t1", "--timeout", "1"], {
      FAKE_COUNT: join(home, "count"),
    })
    expect(result.code).toBe(0)
    const out = JSON.parse(result.stdout) as {
      id: string
      running: boolean
      state: string
      waitedSeconds: number
      timeout: boolean
    }
    expect(out).toMatchObject({
      id: "t1",
      running: false,
      state: "idle",
      timeout: false,
    })
    expect(out.waitedSeconds).toBeGreaterThanOrEqual(5)
    expect((await argsOf(home)).join(" ")).toContain("/api/threads/t1/status")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 20_000)

test("wait passes a step-cap verdict through and says it on stderr (#168)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"id":"t1","running":false,"state":"idle","stepCap":512,"stepCapReached":true,"steps":512,"processes":[]}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["wait", "t1", "--timeout", "1"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: "t1",
      state: "idle",
      stepCap: 512,
      stepCapReached: true,
      steps: 512,
    })
    // stdout is still the JSON receipt alone; the warning rides stderr
    expect(result.stdout).not.toContain("reached the step cap (512) —")
    expect(result.stderr).toContain(
      "ran 512 steps and reached the step cap (512)",
    )
    expect(result.stderr).toContain(
      'ob-thread post t1 --steps unlimited "continue: ..."',
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council status and wait name a member that waits for the user's answer (ob-ask)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const waiting = JSON.stringify({
      sessionId: "ses_wait",
      role: "Reviewer",
      title: "review",
      status: "idle",
      statusSource: "live",
      lastReply: "I asked which branch to review",
      endState: "done",
      endDetail: "",
      stalled: false,
      stepCap: 512,
      question: { id: "q1", kind: "question", title: "Which branch?" },
    })
    fakeCurlWithDeferred(
      home,
      "{}",
      `{"name":"auth-review","statusVerified":true,"members":[${waiting}]}`,
    )
    const status = await run(home, ["council", "status", "auth-review"])
    expect(status.code).toBe(0)
    // Idle and cleanly ended, but not finished: said apart from a stall.
    expect(status.stdout).toContain(
      'WAITING FOR THE USER: it asked "Which branch?" (ob-ask)',
    )
    expect(status.stdout).toContain(
      "do not post to it (refused while it waits)",
    )
    expect(status.stdout).toContain("do not close the council on its account")
    expect(status.stdout).not.toContain("STALLED")
    expect(status.stdout).not.toContain("STEP CAP")
    // ob-thread wait: stdout stays the JSON receipt, stderr says what "idle"
    // means here.
    const bin = join(home, "bin")
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"id":"t1","running":false,"state":"idle","stepCap":512,"waitingForUser":{"id":"q1","title":"Which branch?"}}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const waited = await run(home, ["wait", "t1", "--timeout", "1"])
    expect(waited.code).toBe(0)
    expect(JSON.parse(waited.stdout).waitingForUser.title).toBe("Which branch?")
    expect(waited.stdout).not.toContain("waits for the user's answer")
    expect(waited.stderr).toContain(
      `waits for the user's answer to "Which branch?"`,
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait validates the timeout and id before calling curl", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    const noId = await run(home, ["wait"])
    expect(noId.code).toBe(2)
    expect(noId.stderr).toContain("Usage:")
    const badTimeout = await run(home, ["wait", "t1", "--timeout", "abc"])
    expect(badTimeout.code).toBe(2)
    expect(badTimeout.stderr).toContain("whole number of minutes")
    const tooBig = await run(home, ["wait", "t1", "--timeout", "111"])
    expect(tooBig.code).toBe(2)
    expect(tooBig.stderr).toContain("limited to 1-110 minutes")
    // The seconds form (#164) is bounded by the same 110-minute cap.
    for (const bad of ["0s", "6661s", "1.5m", "2ms", "5x", "999999"]) {
      const refused = await run(home, ["wait", "t1", "--timeout", bad])
      expect(refused.code).toBe(2)
      expect(refused.stderr).toMatch(/whole number of minutes|1-110 minutes/)
    }
    expect(await Bun.file(join(home, "curl.args")).exists()).toBe(false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlWithFlakyStatus(home: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1))
printf '%s' "$n" > "$FAKE_COUNT"
if [ "$n" -le 1 ]; then
  printf '%s\\n' '{"id":"t1","running":true,"state":"busy"}'
elif [ "$n" -eq 2 ]; then
  printf '%s\\n' '{"error":"desktop is not running"}'
elif [ "$n" -eq 3 ]; then
  printf '%s\\n' '{"id":"t1","running":true,"state":"starting"}'
else
  printf '%s\\n' '{"id":"t1","running":false,"state":"idle"}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("wait rides out the transient desktop-boot error and the starting state", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithFlakyStatus(home)
    const result = await run(home, ["wait", "t1", "--timeout", "1"], {
      FAKE_COUNT: join(home, "count"),
    })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      id: "t1",
      running: false,
      state: "idle",
      timeout: false,
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 45_000)

test("wait still fails fast on a hard status error", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"error":"only worker: or persona-bound threads can be managed"}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["wait", "t2", "--timeout", "1"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("only worker: or persona-bound threads")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait tolerates curl 52 and unknown observations without claiming completion", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1)); printf '%s' "$n" > "$FAKE_COUNT"
if [ "$n" -eq 1 ]; then exit 52; fi
if [ "$n" -eq 2 ]; then printf '%s' '{"id":"t1","running":null,"state":"unknown"}'; exit; fi
printf '%s' '{"id":"t1","running":false,"state":"idle"}'
`,
    )
    writeFileSync(join(home, "bin/sleep"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(home, "bin/sleep"), 0o755)
    const result = await run(home, ["wait", "t1", "--timeout", "1"], {
      FAKE_COUNT: join(home, "count"),
    })
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "idle",
      running: false,
      timeout: false,
    })
    expect(await Bun.file(join(home, "count")).text()).toBe("3")
    const args = await argsOf(home)
    expect(args).toContain("--connect-timeout")
    expect(args).toContain("--max-time")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("persistent observation failures return structured unknown and a lost start is not retried", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1)); printf '%s' "$n" > "$FAKE_COUNT"
exit 52
`,
    )
    writeFileSync(join(home, "bin/sleep"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(home, "bin/sleep"), 0o755)
    const extra = { FAKE_COUNT: join(home, "count") }
    const waited = await run(home, ["wait", "t1", "--timeout", "1"], extra)
    expect(waited.code).toBe(1)
    expect(JSON.parse(waited.stdout)).toMatchObject({
      state: "unknown",
      running: null,
      code: "status_unavailable",
    })
    expect(await Bun.file(join(home, "count")).text()).toBe("12")
    const started = await run(home, ["start", "--standalone"], extra)
    expect(started.code).toBe(1)
    expect(started.stderr).toContain("result NOT confirmed")
    expect(await Bun.file(join(home, "count")).text()).toBe("13")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait clamps each status request to its remaining overall deadline", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    writeFileSync(
      join(home, "bin/date"),
      `#!/bin/sh
n=$(cat "$HOME/clock" 2>/dev/null || echo 0)
printf '%s' "$((n+1))" > "$HOME/clock"
case "$n" in 0) echo 0 ;; 1) echo 59 ;; *) echo 60 ;; esac
`,
    )
    chmodSync(join(home, "bin/date"), 0o755)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
exit 28
`,
    )
    const result = await run(home, ["wait", "t1", "--timeout", "1"])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "unknown",
      running: null,
      timeout: true,
    })
    const args = await argsOf(home)
    expect(args[args.indexOf("--max-time") + 1]).toBe("1")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("wait treats a non-JSON HTTP 503 as a transient observation failure", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlWithStatus(home)
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh
n=$(cat "$HOME/count" 2>/dev/null || echo 0)
printf '%s' "$((n+1))" > "$HOME/count"
if [ "$n" -eq 0 ]; then printf '<html>unavailable</html>\\n503'; exit; fi
printf '{"id":"t1","running":false,"state":"idle"}\\n200'
`,
    )
    writeFileSync(join(home, "bin/sleep"), "#!/bin/sh\nexit 0\n")
    chmodSync(join(home, "bin/sleep"), 0o755)
    const result = await run(home, ["wait", "t1", "--timeout", "1"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "idle",
      running: false,
    })
    expect(await Bun.file(join(home, "count")).text()).toBe("2")
    expect(result.stdout).not.toContain("<html>")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("start retries the transient desktop-boot error", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
n=$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)
n=$((n+1))
printf '%s' "$n" > "$FAKE_COUNT"
if [ "$n" -le 2 ]; then
  printf '%s\\n' '{"error":"desktop is not running"}'
else
  printf '%s\\n' '{"id":"ses_1","title":"worker:Job","display":false}'
fi
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(
      home,
      ["start", "--title", "Job", "--standalone"],
      {
        FAKE_COUNT: join(home, "count"),
      },
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "ses_1",
      title: "worker:Job",
      display: false,
    })
    expect(await Bun.file(join(home, "count")).text()).toBe("3")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)

test("start still fails after the retry budget is spent", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' '{"error":"desktop is not running"}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["start", "--title", "Job", "--standalone"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("desktop is not running")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}, 30_000)

function fakeCurlCouncilStatus(home: string, busyStatus: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
prev=""
method=""
is_status=""
for arg in "$@"; do
  if [ "$prev" = "-X" ]; then method="$arg"; fi
  case "$arg" in */status) is_status=1 ;; esac
  prev="$arg"
done
if [ -n "$is_status" ]; then
  printf '%s\\n' '{"members":[{"sessionId":"ses_a","role":"Researcher","status":"${busyStatus}","title":"","lastReply":""}]}'
else
  printf '%s\\n' '{"deleted":["ses_a"],"skipped":[]}'
fi
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("council close refuses while a member is still running", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlCouncilStatus(home, "busy")
    const refused = await run(home, ["council", "close", "auth-review"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("still running")
    expect(refused.stderr).toContain("[ses_a]")
    // No DELETE went out.
    expect(await Bun.file(join(home, "curl.args")).text()).not.toContain(
      "DELETE",
    )
    const forced = await run(home, [
      "council",
      "close",
      "auth-review",
      "--force",
    ])
    expect(forced.code).toBe(0)
    expect(forced.stdout).toContain("deleted: ses_a")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlMessages(home: string, messagesJson: string) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh\nprintf '%s\\n' '${messagesJson}'\n`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test("read reaches past tool-only tail messages instead of printing nothing (#106)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const toolOnly = (n: number) =>
      `{"info":{"role":"assistant"},"parts":[{"type":"tool","tool":"bash","state":{"title":"step ${n}"}}]}`
    const messages = [
      `{"info":{"role":"user"},"parts":[{"type":"text","text":"do the job"}]}`,
      `{"info":{"role":"assistant"},"parts":[{"type":"text","text":"starting now"}]}`,
      ...[1, 2, 3, 4, 5, 6].map(toolOnly),
    ]
    fakeCurlMessages(home, `[${messages.join(",")}]`)
    const result = await run(home, ["read", "ses_1", "2"])
    expect(result.code).toBe(0)
    // Last 2 raw rows are tool-only; read must fall back to the last
    // messages that carry text instead of succeeding with empty output.
    expect(result.stdout).toContain("starting now")
    expect(result.stdout).toContain("do the job")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("read explains an all-tool transcript instead of empty success (#106)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlMessages(
      home,
      `[{"info":{"role":"assistant"},"parts":[{"type":"tool","tool":"bash","state":{}}]}]`,
    )
    const result = await run(home, ["read", "ses_1", "2"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("no text messages yet")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("council close proceeds when every member is idle", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlCouncilStatus(home, "idle")
    const result = await run(home, ["council", "close", "auth-review"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("council auth-review closed")
    // The close is where an assigned scope ends: say so (#196).
    expect(result.stderr).toContain(
      "ob-thread: record the completed outcome — a file scope assigned in a brief was this council's coordination, not a lasting fact; if it was saved as memory, say it is released",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("read filters tool-only messages before taking the last N (#106)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    const messages = JSON.stringify([
      { info: { role: "user" }, parts: [{ type: "text", text: "start" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "first" }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash" }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "read" }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash" }] },
    ])
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s' '${messages}'\n`)
    chmodSync(join(bin, "curl"), 0o755)
    const older = await run(home, ["read", "w1", "1"])
    expect(older.code).toBe(0)
    expect(older.stdout).toContain("[assistant] first")
    expect(older.stdout).toContain("tool-only entries hidden")
    const allTool = await run(home, ["read", "w1", "0"])
    expect(allTool.stdout).toContain("start")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("read explains an all-tool tail instead of printing nothing (#106)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    const messages = JSON.stringify([
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash" }] },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "read" }] },
    ])
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s' '${messages}'\n`)
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["read", "w1", "2"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("no text messages yet")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("models retries a bounded provider-list timeout instead of failing (#279)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-models-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
n=$(cat "$HOME/count" 2>/dev/null || echo 0)
n=$((n + 1))
printf '%s' "$n" > "$HOME/count"
if [ "$n" -le 1 ]; then
  printf '%s\\n' '{"error":"provider list timed out — the desktop\\u0027s OpenCode may be restarting; retry shortly","code":"provider_list_timeout"}'
else
  printf '%s\\n' '{"models":[{"providerID":"zai-coding-plan","modelID":"glm-5.4","variants":["high","max"]}]}'
fi
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["models"], { FAKE_COUNT: "" })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("zai-coding-plan/glm-5.4")
    expect(result.stdout).toContain("[efforts: high, max]")
    expect(await Bun.file(join(home, "count")).text()).toBe("2")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("screen --ensure --wait posts the bounded wait and --release hits the release route (#278/#279)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-screen-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '%s' "$2" > /dev/null 2>&1 || true
for arg in "$@"; do
  if [ "$prev" = "-d" ]; then printf '%s' "$arg" > "$CURL_BODY"; fi
  prev="$arg"
done
printf '%s\\n' '{"sessionId":"ses_fixture","state":"ready"}'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const waited = await run(home, [
      "screen",
      "ses_fixture",
      "--ensure",
      "--wait",
      "30",
    ])
    expect(waited.code).toBe(0)
    expect(JSON.parse(waited.stdout).state).toBe("ready")
    const waitArgs = (await argsOf(home)).join(" ")
    expect(waitArgs).toContain("/api/threads/ses_fixture/screen")
    expect(waitArgs).toContain("POST")
    expect(JSON.parse(await Bun.file(join(home, "curl.body")).text())).toEqual({
      waitSeconds: 30,
    })
    const release = await run(home, ["screen", "ses_fixture", "--release"])
    expect(release.code).toBe(0)
    expect((await argsOf(home)).join(" ")).toContain(
      "/api/threads/ses_fixture/screen/release",
    )
    // --wait is bounded and numeric; a bad value never reaches curl.
    const bad = await run(home, ["screen", "ses_fixture", "--wait", "abc"])
    expect(bad.code).toBe(2)
    const tooLong = await run(home, ["screen", "ses_fixture", "--wait", "241"])
    expect(tooLong.code).toBe(2)
    expect(tooLong.stderr).toContain("1-240 seconds")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeCurlRecording(home: string, body: string) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '%s\\n' '${body}'
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

const ACTIVITY_BODY = JSON.stringify({
  rows: [
    {
      at: Date.UTC(2026, 11, 8, 14, 3, 12),
      tool: "text",
      title: "Implement CSV export",
      status: "",
      ms: null,
      role: "user",
    },
    {
      at: Date.UTC(2026, 11, 8, 14, 3, 20),
      tool: "read",
      title: "src/index.ts",
      status: "completed",
      ms: 12,
      paths: ["src/index.ts", "src/other.ts"],
    },
    {
      at: Date.UTC(2026, 11, 8, 14, 3, 21),
      tool: "bash",
      title: "bun test",
      status: "error",
      ms: 3000,
      error: "exit code 1",
    },
    {
      at: Date.UTC(2026, 11, 8, 14, 3, 22),
      tool: "grep",
      title: "TODO",
      status: "running",
      ms: null,
    },
    { at: 0, tool: "edit", title: "x", status: "completed", ms: null },
  ],
  elided: { synthetic: 1, toolOnly: 4, summary: 0 },
  total: 45,
  scanned: 5,
  dropped: 2,
})

test("activity prints one bounded line per row and scans the newest N messages (#200)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-activity-"))
  try {
    fakeCurlRecording(home, ACTIVITY_BODY)
    const result = await run(home, ["activity", "ses_1"])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe("")
    expect(result.stdout).toBe(
      [
        "14:03:12 text [user] Implement CSV export",
        "14:03:20 read completed src/index.ts (12ms)  [src/index.ts, src/other.ts]",
        "14:03:21 bash error bun test (3000ms)  ! exit code 1",
        "14:03:22 grep running TODO (running)",
        "--:--:-- edit completed x (no timing)",
        "elided: synthetic=1 toolOnly=4 summary=0 dropped=2  total: 45 message(s), scanned: 5",
        "",
      ].join("\n"),
    )
    expect((await argsOf(home)).join(" ")).toContain(
      "/api/opencode/session/ses_1/message?view=activity&limit=40",
    )
    // N bounds the raw messages scanned; --json prints the raw object.
    const bounded = await run(home, ["activity", "ses_1", "12", "--json"])
    expect(bounded.code).toBe(0)
    expect(JSON.parse(bounded.stdout)).toEqual(JSON.parse(ACTIVITY_BODY))
    expect(bounded.stdout.trim().split("\n")).toHaveLength(1)
    expect((await argsOf(home)).join(" ")).toContain(
      "/api/opencode/session/ses_1/message?view=activity&limit=12",
    )
    // No id, a non-numeric or zero count, or an unknown flag never call curl.
    for (const args of [
      ["activity"],
      ["activity", "ses_1", "abc"],
      ["activity", "ses_1", "0"],
      ["activity", "ses_1", "--bogus"],
      ["activity", "ses_1", "5", "7"],
    ]) {
      const refused = await run(home, args)
      expect(refused.code).toBe(2)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("activity names a control plane without the view instead of printing a transcript", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-activity-"))
  try {
    fakeCurlRecording(
      home,
      JSON.stringify([
        { info: { role: "user" }, parts: [{ type: "text", text: "legacy" }] },
      ]),
    )
    const legacy = await run(home, ["activity", "ses_1"])
    expect(legacy.code).toBe(1)
    expect(legacy.stdout).toBe("")
    expect(legacy.stderr).toContain("did not return the activity view")
    expect(legacy.stderr).toContain("bun run update")
    // An older control plane that reads `limit` as paging answers the page
    // object; that is still not the activity view.
    fakeCurlRecording(
      home,
      JSON.stringify({ messages: [], total: 0, hasMore: false }),
    )
    const paged = await run(home, ["activity", "ses_1"])
    expect(paged.code).toBe(1)
    expect(paged.stderr).toContain("did not return the activity view")
    // A server error keeps the shared typed error path.
    fakeCurlRecording(
      home,
      JSON.stringify({
        error: "only worker: or persona-bound threads can be managed",
      }),
    )
    const denied = await run(home, ["activity", "ses_1"])
    expect(denied.code).toBe(1)
    expect(denied.stderr).toContain("only worker: or persona-bound threads")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("activity explains an empty window", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-activity-"))
  try {
    fakeCurlRecording(
      home,
      JSON.stringify({
        rows: [],
        elided: { synthetic: 0, toolOnly: 0, summary: 0 },
        total: 3,
        scanned: 3,
        dropped: 0,
      }),
    )
    const result = await run(home, ["activity", "ses_1", "3"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      "(no activity rows in the newest 3 message(s) — only synthetic text, summaries, or empty entries)\nelided: synthetic=0 toolOnly=0 summary=0 dropped=0  total: 3 message(s), scanned: 3\n",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("read hides synthetic/ignored text and summaries, and its footnote counts visible messages (#200)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    const messages = JSON.stringify([
      {
        info: { role: "user", summary: { diffs: [] } },
        parts: [
          {
            type: "text",
            text: "<openviking-context>PROFILE</openviking-context>",
            synthetic: true,
          },
          { type: "text", text: "do the job" },
        ],
      },
      {
        info: { role: "assistant", summary: true },
        parts: [{ type: "text", text: "compaction summary" }],
      },
      {
        info: { role: "assistant" },
        parts: [
          { type: "text", text: "hidden reminder", ignored: true },
          { type: "text", text: "first" },
        ],
      },
      { info: { role: "assistant" }, parts: [{ type: "tool", tool: "bash" }] },
      {
        info: { role: "assistant" },
        parts: [{ type: "text", text: "second" }],
      },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "third" }] },
    ])
    fakeCurlMessages(home, messages)
    const last = await run(home, ["read", "ses_1", "1"])
    expect(last.code).toBe(0)
    expect(last.stdout).toContain("[assistant] third")
    expect(last.stdout).not.toContain("[user] do the job")
    // Four visible messages, not six raw ones: the footnote used to read
    // "the last 1 visible of 6" whenever any tool-only entry existed.
    expect(last.stdout).toBe(
      "[assistant] third\n\n(showing the last 1 visible of 4 text message(s); 2 more message(s) carry no visible text — tool-only entries hidden, plus synthetic/ignored parts and summaries; older text: `ob-thread read ses_1 0`; recent tool work: `ob-thread activity ses_1`)\n",
    )
    const all = await run(home, ["read", "ses_1", "6"])
    expect(all.stdout).toContain("[user] do the job")
    expect(all.stdout).toContain("[assistant] first")
    expect(all.stdout).toContain("[assistant] second")
    expect(all.stdout).toContain(
      "(all 4 text message(s) shown; 2 more message(s) carry no visible text — tool-only entries hidden, plus synthetic/ignored parts and summaries; recent tool work: `ob-thread activity ses_1`)",
    )
    expect(all.stdout).not.toContain("showing the last")
    // A transcript with nothing hidden gets no "0 more message(s)" clause.
    const plainJson = JSON.stringify([
      { info: { role: "user" }, parts: [{ type: "text", text: "one" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "two" }] },
      { info: { role: "user" }, parts: [{ type: "text", text: "three" }] },
    ])
    writeFileSync(
      join(home, "bin/curl"),
      `#!/bin/sh\nprintf '%s\\n' '${plainJson}'\n`,
    )
    const plain = await run(home, ["read", "ses_1", "1"])
    expect(plain.stdout).toBe(
      "[user] three\n\n(showing the last 1 visible of 3 text message(s); older text: `ob-thread read ses_1 0`; recent tool work: `ob-thread activity ses_1`)\n",
    )
    // Everything the dashboard hides stays out of the transcript.
    for (const hidden of ["PROFILE", "compaction summary", "hidden reminder"])
      expect(all.stdout).not.toContain(hidden)
    // A clean transcript keeps the bare output, with no footnote at all.
    fakeCurlRecording(
      home,
      JSON.stringify([
        { info: { role: "user" }, parts: [{ type: "text", text: "go" }] },
        {
          info: { role: "assistant" },
          parts: [{ type: "text", text: "done" }],
        },
      ]),
    )
    const clean = await run(home, ["read", "ses_1"])
    expect(clean.stdout).toBe("[user] go\n\n[assistant] done\n")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("read points at activity when the thread has no visible text at all (#200)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-"))
  try {
    fakeCurlMessages(
      home,
      JSON.stringify([
        {
          info: { role: "user" },
          parts: [
            { type: "text", text: "<openviking-context>", synthetic: true },
          ],
        },
        {
          info: { role: "assistant", summary: true },
          parts: [{ type: "text", text: "summary" }],
        },
        {
          info: { role: "assistant" },
          parts: [{ type: "tool", tool: "bash" }],
        },
      ]),
    )
    const result = await run(home, ["read", "ses_1", "2"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("no text messages yet")
    expect(result.stdout).toContain("`ob-thread activity ses_1` shows")
    expect(result.stdout).toContain("`ob-thread wait ses_1` blocks")
    expect(result.stdout).not.toContain("openviking-context")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

function fakeWaitClock(home: string, epoch: number, step = 0) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' '{"id":"t1","running":false,"state":"idle"}'
`,
  )
  // A fixed clock: every JSON line can be asserted exactly, deadlineAt
  // included. The default step of 0 never lets the deadline pass.
  writeFileSync(
    join(bin, "date"),
    `#!/bin/sh
n=$(cat "$HOME/clock" 2>/dev/null || echo 0)
n=$((n+1))
printf '%s' "$n" > "$HOME/clock"
echo $(( ${epoch} + (n - 1) * ${step} ))
`,
  )
  for (const name of ["curl", "date"]) chmodSync(join(bin, name), 0o755)
}

test("wait states its units on stderr and in every JSON line, and accepts Ns and Nm (#164)", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-wait-"))
  try {
    // 2023-11-14T22:13:20Z on a frozen clock.
    fakeWaitClock(home, 1_700_000_000)
    const minutes = await run(home, ["wait", "t1", "--timeout", "30"])
    expect(minutes.code).toBe(0)
    expect(JSON.parse(minutes.stdout)).toEqual({
      id: "t1",
      running: false,
      state: "idle",
      waitedSeconds: 0,
      timeout: false,
      timeoutSeconds: 1800,
      timeoutMinutes: 30,
      deadlineAt: "2023-11-14T22:43:20Z",
    })
    expect(minutes.stderr).toContain(
      "waiting up to 30 min (1800s) for t1 — --timeout is minutes; use a suffix like 90s for seconds",
    )
    // A bare 5 is five minutes — the trap in the report — and says so.
    const five = await run(home, ["wait", "t1", "--timeout", "5"])
    expect(JSON.parse(five.stdout)).toMatchObject({
      timeoutSeconds: 300,
      timeoutMinutes: 5,
      deadlineAt: "2023-11-14T22:18:20Z",
    })
    expect(five.stderr).toContain("waiting up to 5 min (300s) for t1")
    const seconds = await run(home, ["wait", "t1", "--timeout", "90s"])
    expect(JSON.parse(seconds.stdout)).toMatchObject({
      timeoutSeconds: 90,
      timeoutMinutes: 1.5,
      deadlineAt: "2023-11-14T22:14:50Z",
    })
    expect(seconds.stderr).toContain("waiting up to 90s for t1")
    const explicit = await run(home, ["wait", "t1", "--timeout", "2m"])
    expect(JSON.parse(explicit.stdout)).toMatchObject({
      timeoutSeconds: 120,
      timeoutMinutes: 2,
      deadlineAt: "2023-11-14T22:15:20Z",
    })
    expect(explicit.stderr).toContain("waiting up to 2 min (120s) for t1")
    // Leading zeros are decimal, never shell octal ("08" used to abort
    // after passing validation, "010" read as eight minutes).
    const padded = await run(home, ["wait", "t1", "--timeout", "090s"])
    expect(JSON.parse(padded.stdout)).toMatchObject({ timeoutSeconds: 90 })
    const paddedMinutes = await run(home, ["wait", "t1", "--timeout", "08"])
    expect(JSON.parse(paddedMinutes.stdout)).toMatchObject({
      timeoutSeconds: 480,
      timeoutMinutes: 8,
      deadlineAt: "2023-11-14T22:21:20Z",
    })
    // The default is still 60 minutes.
    const defaults = await run(home, ["wait", "t1"])
    expect(JSON.parse(defaults.stdout)).toMatchObject({
      timeoutSeconds: 3600,
      timeoutMinutes: 60,
    })
    expect(defaults.stderr).toContain("waiting up to 60 min (3600s) for t1")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("the wait timeout line carries the same unit fields", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-wait-"))
  try {
    // The clock jumps past a 90s deadline before the first status check.
    fakeWaitClock(home, 1_700_000_000, 200)
    const result = await run(home, ["wait", "t1", "--timeout", "90s"])
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toEqual({
      id: "t1",
      running: null,
      state: "unknown",
      waitedSeconds: 200,
      timeout: true,
      timeoutSeconds: 90,
      timeoutMinutes: 1.5,
      deadlineAt: "2023-11-14T22:14:50Z",
      code: "status_unavailable",
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("dirs prints each folder and appends its team project slug when present", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-thread-dirs-"))
  try {
    const bin = join(home, "bin")
    mkdirSync(bin)
    const body = JSON.stringify({
      dirs: [
        {
          id: "d1",
          name: "Billing team",
          project: { id: "p1", slug: "billing", name: "Billing" },
        },
        { id: "d2", name: "General", project: null },
      ],
    })
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nprintf '%s\\n' '${body}'\n`)
    chmodSync(join(bin, "curl"), 0o755)
    const result = await run(home, ["dirs"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(
      "- [d1] Billing team · project: billing\n- [d2] General\n",
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
