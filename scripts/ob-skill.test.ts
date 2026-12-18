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

const script = join(import.meta.dir, "ob-skill.sh")

// Every fake ends each answer with the status line the real curl adds through
// `--write-out '\n%{http_code}'`: the script reads the status off that line,
// so a fake printing the body alone exercises a wire format curl never
// produces (#317 — every verb failed on a healthy control plane, and no test
// saw it).
function fakeCurl(
  home: string,
  responses: Record<string, string> = {},
  dirsJson = '{"dirs":[{"id":"dir_1","kind":"skill","label":"Research","position":0}],"items":[]}',
  statuses: Record<string, number> = {},
) {
  const bin = join(home, "bin")
  mkdirSync(bin)
  const cases = Object.entries(responses)
    .map(
      ([key, value]) =>
        `  ${JSON.stringify(key)}) printf '%s\\n' '${value.replace(/'/g, "'\\''")}'; printf '%s\\n' '${statuses[key] ?? 200}'; exit 0 ;;`,
    )
    .join("\n")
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
if [ "$method" = "GET" ] && printf '%s' "$@" | grep -q "kind=skill"; then
  printf '%s\\n' '${dirsJson.replace(/'/g, "'\\''")}'
  printf '%s\\n' 200
  exit 0
fi
key="$method $(printf '%s' "$@" | grep -o '/api/[a-z/?:=&A-Z-]*' | head -n 1)"
case "$key" in
${cases}
esac
printf '%s\\n' '{"ok":true}'
printf '%s\\n' 200
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
  return bin
}

async function run(home: string, args: string[]) {
  const proc = Bun.spawn(["sh", script, ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      OPEN_BOT_LLM_TOKEN: "test",
      PATH: `${join(home, "bin")}:${process.env.PATH ?? ""}`,
      CURL_ARGS: join(home, "curl.args"),
      CURL_BODY: join(home, "curl.body"),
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

function withHome(fn: (home: string) => Promise<void>) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), "ob-skill-"))
    try {
      await fn(home)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
}

test(
  "save sends name, description, and body to PUT /api/skills",
  withHome(async (home) => {
    fakeCurl(home)
    const result = await run(home, [
      "save",
      "logo-cutout",
      "--description",
      "Cut a logo out",
      "--body",
      "# Logo cutout\n\nsteps",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("saved logo-cutout")
    const args = await argsOf(home)
    expect(args).toContain("PUT")
    expect(args.join(" ")).toContain("/api/skills")
    expect(await bodyOf(home)).toEqual({
      name: "logo-cutout",
      description: "Cut a logo out",
      body: "# Logo cutout\n\nsteps",
    })
  }),
)

test(
  "save --file reads the body from a file and assigns the group by label",
  withHome(async (home) => {
    fakeCurl(home)
    const skillFile = join(home, "skill.md")
    writeFileSync(skillFile, "# Steps\n\nhere")
    const result = await run(home, [
      "save",
      "research",
      "--description",
      "Find sources",
      "--file",
      skillFile,
      "--group",
      "Research",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("group: Research")
    // The last request is the group assignment (existing label "Research").
    expect(await bodyOf(home)).toEqual({
      kind: "skill",
      names: ["research"],
      dirId: "dir_1",
    })
  }),
)

test(
  "save --group creates the directory when the label is unknown, then assigns",
  withHome(async (home) => {
    // The dirs list answers empty, so the label "Writing" is unknown and the
    // CLI must POST-create it, then assign to the returned id.
    fakeCurl(
      home,
      {
        "POST /api/catalog/dirs":
          '{"id":"dir_new","kind":"skill","label":"Writing","position":0}',
      },
      '{"dirs":[],"items":[]}',
    )
    const result = await run(home, [
      "save",
      "draft-post",
      "--description",
      "d",
      "--body",
      "b",
      "--group",
      "Writing",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("group: Writing")
    expect(await bodyOf(home)).toEqual({
      kind: "skill",
      names: ["draft-post"],
      dirId: "dir_new",
    })
  }),
)

test(
  "save without a body source is a usage error",
  withHome(async (home) => {
    fakeCurl(home)
    const result = await run(home, ["save", "x", "--description", "d"])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--file")
  }),
)

test(
  "rename fetches the old skill and PUTs with previousName",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills?name=old-name&scope=personal":
        '{"name":"old-name","description":"d","body":"b"}',
    })
    const result = await run(home, ["rename", "old-name", "new-name"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("renamed old-name to new-name")
    expect(await bodyOf(home)).toEqual({
      name: "new-name",
      description: "d",
      body: "b",
      previousName: "old-name",
    })
  }),
)

test(
  "delete sends the name and group --none unassigns",
  withHome(async (home) => {
    fakeCurl(home)
    const removed = await run(home, ["delete", "old-thing"])
    expect(removed.code).toBe(0)
    expect(removed.stdout).toContain("deleted old-thing")
    expect(await bodyOf(home)).toEqual({ name: "old-thing" })
    expect((await argsOf(home)).join(" ")).toContain("DELETE")

    const ungrouped = await run(home, ["group", "old-thing", "--none"])
    expect(ungrouped.code).toBe(0)
    expect(await bodyOf(home)).toEqual({
      kind: "skill",
      names: ["old-thing"],
      dirId: null,
    })
  }),
)

test(
  "get prints the description and body",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills?name=logo":
        '{"name":"logo","description":"Cut logos","body":"# Logo\\n\\nsteps"}',
    })
    const result = await run(home, ["get", "logo"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("# logo — Cut logos")
    expect(result.stdout).toContain("# Logo")
  }),
)

test(
  "get serves pending content with a synchronization diagnostic, and list marks partial coverage",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills?name=pending-skill": JSON.stringify({
        name: "pending-skill",
        description: "d",
        body: "exact authored body",
        pending: true,
        syncError: "waiting for upstream confirmation",
      }),
      "GET /api/skills": JSON.stringify({
        partial: true,
        skills: [{ name: "pending-skill", description: "d" }],
      }),
    })
    const read = await run(home, ["get", "pending-skill"])
    expect(read.code).toBe(0)
    expect(read.stdout).toContain("exact authored body")
    expect(read.stderr).toContain("pending sync")
    expect(read.stderr).toContain("waiting for upstream confirmation")
    const list = await run(home, ["list"])
    expect(list.code).toBe(0)
    expect(list.stdout).toContain("pending-skill")
    expect(list.stderr).toContain("partial catalog")
  }),
)

test(
  "API errors surface on stderr with exit 1",
  withHome(async (home) => {
    fakeCurl(
      home,
      { "PUT /api/skills": '{"error":"name is a built-in skill"}' },
      undefined,
      { "PUT /api/skills": 400 },
    )
    const result = await run(home, [
      "save",
      "cron",
      "--description",
      "d",
      "--body",
      "b",
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("ob-skill: name is a built-in skill")
  }),
)

test(
  "every request carries a hard curl timeout so the CLI cannot hang",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills": '{"skills":[{"name":"a","description":"d"}]}',
    })
    const result = await run(home, ["list"])
    expect(result.code).toBe(0)
    const args = await argsOf(home)
    const at = args.indexOf("--max-time")
    expect(at).toBeGreaterThanOrEqual(0)
    // Server bounds a save to ~15 s + rollback grace; the CLI hard stop
    // tracks that instead of outliving callers by minutes (#88/#92).
    expect(args[at + 1]).toBe("35")
  }),
)

test(
  "save prints the indexing note when the write is durable but unconfirmed",
  withHome(async (home) => {
    fakeCurl(home, {
      "PUT /api/skills": '{"ok":true,"confirmed":false}',
    })
    const result = await run(home, [
      "save",
      "logo-cutout",
      "--description",
      "d",
      "--body",
      "b",
    ])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("saved logo-cutout")
    expect(result.stdout).toContain("still indexing")
    expect(result.stdout).toContain("do not retry")
  }),
)

test(
  "get on a missing skill hints at indexing right after a save",
  withHome(async (home) => {
    fakeCurl(
      home,
      { "GET /api/skills?name=logo": '{"error":"skill not found"}' },
      undefined,
      { "GET /api/skills?name=logo": 404 },
    )
    const result = await run(home, ["get", "logo"])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("skill not found")
    expect(result.stderr).toContain("may still be indexing")
  }),
)

test(
  "list renders plugin-owned skills (plugin is an object, #116)",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills":
        '{"skills":[{"name":"arxiv","description":"Papers","plugin":{"id":"research-pack","name":"Research Pack"}},{"name":"mine","description":"Mine"}]}',
    })
    const result = await run(home, ["list"])
    expect(result.code).toBe(0)
    expect(result.stderr).not.toContain("cannot be added")
    expect(result.stdout).toContain("[plugin:research-pack] arxiv")
    expect(result.stdout).toContain("mine")
  }),
)

// --- transport receipts and states (#179 #222 #234) --------------------------

// A fake curl that fails at the transport level: the first `failures`
// invocations exit with `code`, later ones answer with `ok`.
function flakyCurl(home: string, failures: number, code: number, ok: string) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
n=$(cat '${home}/curl.count' 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > '${home}/curl.count'
if [ "$n" -le ${failures} ]; then
  echo "curl: (${code}) simulated transport failure" >&2
  exit ${code}
fi
printf '%s\\n' '${ok.replace(/'/g, "'\\''")}'
printf '%s\\n' 200
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

// Replaces the fake curl with one fixed JSON answer for every request.
function answerWith(home: string, json: string, status = 200) {
  const bin = join(home, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
printf '%s\\n' "$@" > "$CURL_ARGS"
printf '%s\\n' '${json.replace(/'/g, "'\\''")}'
printf '%s\\n' '${status}'
`,
  )
  chmodSync(join(bin, "curl"), 0o755)
}

test(
  "a transport failure on a read is retried, then reported as a typed receipt instead of ending on a raw curl line (#179)",
  withHome(async (home) => {
    flakyCurl(
      home,
      1,
      52,
      '{"name":"flaky","description":"d","state":"synced","body":"# Flaky"}',
    )
    const read = await run(home, ["get", "flaky"])
    expect(read.code).toBe(0)
    expect(read.stdout).toContain("# Flaky")
    expect(Number(await Bun.file(join(home, "curl.count")).text())).toBe(2)
    expect(read.stderr).not.toContain("control plane did not answer")
  }),
)

test(
  "a read the control plane never answers ends with a typed NOT-confirmed receipt and exit 1",
  withHome(async (home) => {
    flakyCurl(home, 99, 28, "{}")
    const read = await run(home, ["get", "flaky"])
    expect(read.code).toBe(1)
    expect(read.stderr).toContain("ob-skill: control plane did not answer")
    expect(read.stderr).toContain("curl 28")
    expect(read.stderr).toContain("result NOT confirmed")
    // Two attempts, then the receipt: the CLI never hangs or exits silently.
    expect(Number(await Bun.file(join(home, "curl.count")).text())).toBe(2)
  }),
)

test(
  "a save whose acknowledgement is lost is never replayed and says the result is NOT confirmed",
  withHome(async (home) => {
    flakyCurl(home, 99, 52, "{}")
    const saved = await run(home, [
      "save",
      "maybe-written",
      "--description",
      "d",
      "--body",
      "# body",
    ])
    expect(saved.code).toBe(1)
    expect(saved.stderr).toContain("result NOT confirmed")
    expect(saved.stderr).toContain("read back with ob-skill get")
    // Exactly one write attempt: replaying a lost PUT could replace a
    // newer edit.
    expect(Number(await Bun.file(join(home, "curl.count")).text())).toBe(1)
  }),
)

test(
  "get prints state=accepted with the sync status, never a stale failure as the skill's state (#234)",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills?name=late": JSON.stringify({
        name: "late",
        description: "d",
        body: "# accepted body",
        state: "accepted",
        pending: true,
        revision: 7,
        sync: {
          status: "retrying",
          attempts: 2,
          lastError: "replace of late failed at the write step (HTTP 429)",
        },
      }),
    })
    const read = await run(home, ["get", "late"])
    expect(read.code).toBe(0)
    expect(read.stdout).toContain("# accepted body")
    expect(read.stderr).toContain("state=accepted (pending sync)")
    expect(read.stderr).toContain("sync=retrying")
    expect(read.stderr).toContain("nothing was lost")
    expect(read.stderr).toContain("last sync attempt: replace of late failed")
    expect(read.stderr).not.toContain("restoring the previous content failed")

    answerWith(
      home,
      JSON.stringify({
        name: "late",
        description: "d",
        body: "b",
        state: "accepted",
        pending: true,
        sync: {
          status: "blocked",
          lastError: "OpenViking rejected this revision: x",
        },
      }),
    )
    const rejected = await run(home, ["get", "late"])
    expect(rejected.stderr).toContain("sync=blocked")
    expect(rejected.stderr).toContain("fix the body and save again")
  }),
)

test(
  "get on a stale-index entry names it and never suggests a blind re-save (#179)",
  withHome(async (home) => {
    fakeCurl(
      home,
      {
        "GET /api/skills?name=ghost": JSON.stringify({
          error:
            "OpenViking lists ghost but returns no body for it: its index is stale or a replace is still settling.",
          code: "skill_stale_index",
          staleIndex: true,
          retryable: true,
        }),
      },
      undefined,
      { "GET /api/skills?name=ghost": 404 },
    )
    const read = await run(home, ["get", "ghost"])
    expect(read.code).toBe(1)
    expect(read.stderr).toContain("ob-skill: stale index")
    expect(read.stderr).not.toContain("may still be indexing")
  }),
)

test(
  "a non-JSON error answer from a proxy surfaces as a typed error, not silence",
  withHome(async (home) => {
    const bin = join(home, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
printf '<html>502 Bad Gateway</html>\\n502'
`,
    )
    chmodSync(join(bin, "curl"), 0o755)
    const read = await run(home, ["get", "any"])
    expect(read.code).toBe(1)
    expect(read.stderr).toContain(
      "ob-skill: control plane answered with a non-JSON body",
    )
  }),
)

test(
  "--json prints the server receipt for get and save",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills?name=late": JSON.stringify({
        name: "late",
        description: "d",
        body: "# accepted body",
        state: "accepted",
        pending: true,
        sync: { status: "awaiting_confirmation" },
      }),
    })
    const read = await run(home, ["get", "late", "--json"])
    expect(read.code).toBe(0)
    expect(JSON.parse(read.stdout)).toMatchObject({
      state: "accepted",
      pending: true,
      sync: { status: "awaiting_confirmation" },
    })

    answerWith(
      home,
      JSON.stringify({
        ok: true,
        status: "committed",
        state: "synced",
        confirmed: true,
      }),
    )
    const saved = await run(home, [
      "save",
      "late",
      "--description",
      "d",
      "--body",
      "# b",
      "--json",
    ])
    expect(saved.code).toBe(0)
    expect(JSON.parse(saved.stdout)).toMatchObject({
      state: "synced",
      confirmed: true,
    })
    expect(saved.stdout).not.toContain("saved late")
  }),
)

test(
  "save receipts name state=accepted for a parked write and state=synced when committed",
  withHome(async (home) => {
    answerWith(
      home,
      JSON.stringify({
        ok: true,
        status: "pending",
        state: "accepted",
        pending: true,
        confirmed: false,
      }),
    )
    const parked = await run(home, [
      "save",
      "parked",
      "--description",
      "d",
      "--body",
      "# b",
    ])
    expect(parked.code).toBe(0)
    expect(parked.stdout).toContain("saved parked")
    expect(parked.stdout).toContain("state=accepted")
    expect(parked.stdout).toContain("do not retry")

    answerWith(
      home,
      JSON.stringify({
        ok: true,
        status: "committed",
        state: "synced",
        confirmed: true,
      }),
    )
    const committed = await run(home, [
      "save",
      "parked",
      "--description",
      "d",
      "--body",
      "# b",
    ])
    expect(committed.stdout).toContain("state=synced")
    expect(committed.stdout).not.toContain("pending sync")
  }),
)

// --- the status line decides success (#317) ----------------------------------

test(
  "a healthy 200 answer never gains an error, on every verb (#317)",
  withHome(async (home) => {
    fakeCurl(home, {
      "GET /api/skills":
        '{"skills":[{"name":"logo","description":"Cut logos"}]}',
      "GET /api/skills?name=logo":
        '{"name":"logo","description":"Cut logos","body":"# Logo"}',
    })
    const list = await run(home, ["list"])
    expect(list.code).toBe(0)
    expect(list.stdout).toContain("logo — Cut logos")
    expect(list.stderr).not.toContain("without an error body")

    const get = await run(home, ["get", "logo"])
    expect(get.code).toBe(0)
    expect(get.stdout).toContain("# Logo")

    const save = await run(home, [
      "save",
      "logo",
      "--description",
      "Cut logos",
      "--body",
      "# Logo",
    ])
    expect(save.code).toBe(0)
    expect(save.stdout).toContain("saved logo")

    const renamed = await run(home, ["rename", "logo", "logo-two"])
    expect(renamed.code).toBe(0)
    expect(renamed.stdout).toContain("renamed logo to logo-two")

    const grouped = await run(home, ["group", "logo", "--label", "Research"])
    expect(grouped.code).toBe(0)
    expect(grouped.stdout).toContain("moved logo to group Research")

    const deleted = await run(home, ["delete", "logo"])
    expect(deleted.code).toBe(0)
    expect(deleted.stdout).toContain("deleted logo")
  }),
)

test(
  "a 2xx status passes the answer through and any other status is an error naming it",
  withHome(async (home) => {
    const body = '{"name":"x","description":"d","body":"b"}'
    for (const status of [200, 201, 202, 204]) {
      answerWith(home, body, status)
      const ok = await run(home, ["get", "x"])
      expect(ok.code).toBe(0)
      expect(ok.stdout).toContain("# x — d")
      expect(ok.stderr).not.toContain("ob-skill:")
    }
    for (const status of [301, 400, 401, 403, 404, 409, 429, 500, 502, 503]) {
      answerWith(home, body, status)
      const refused = await run(home, ["get", "x", "--json"])
      expect(refused.code).toBe(1)
      expect(refused.stderr).toContain(`HTTP ${status} without an error body`)
      expect(JSON.parse(refused.stdout)).toMatchObject({
        httpStatus: status,
        code: "http_error",
      })
    }
  }),
)

test(
  "a non-2xx JSON answer without an error names its status and its keys, never a value",
  withHome(async (home) => {
    answerWith(
      home,
      '{"code":"password_change_required","retryAfter":9,"token":"secret-value"}',
      403,
    )
    const refused = await run(home, ["get", "x"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain(
      "ob-skill: control plane answered HTTP 403 without an error body (keys: code, retryAfter, token)",
    )
    expect(refused.stderr).not.toContain("secret-value")
  }),
)

test(
  "an empty answer on a non-2xx status is named as empty, not as non-JSON",
  withHome(async (home) => {
    answerWith(home, "", 404)
    const refused = await run(home, ["get", "x"])
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain(
      "ob-skill: control plane answered HTTP 404 with an empty body",
    )
  }),
)

test(
  "list renders team pack skills with their pack badge and ref alias, and prints partial note from server",
  withHome(async (home) => {
    answerWith(
      home,
      JSON.stringify({
        partial: true,
        note: "OpenViking catalog unavailable; showing team pack skills",
        skills: [
          {
            name: "quote-review",
            runtimeName: "pack-1234567890abcdef1234-quote-review",
            aliases: [
              "sales-playbook/quote-review",
              "pack-1234567890abcdef1234-quote-review",
            ],
            description: "Check quote margins",
            scope: "pack",
            teamPack: { id: "pack-sales", name: "Sales Playbook" },
            seed: false,
          },
        ],
      }),
    )
    const listed = await run(home, ["list", "--scope", "pack"])
    expect(listed.code).toBe(0)
    expect(listed.stdout.trim()).toBe(
      "[pack:Sales Playbook] quote-review — Check quote margins  (ref: sales-playbook/quote-review)",
    )
    expect(listed.stderr).toContain(
      "ob-skill: partial catalog — OpenViking catalog unavailable; showing team pack skills",
    )
  }),
)

test(
  "list renders team pack skills when aliases are empty or omitted (runtimeName fallback)",
  withHome(async (home) => {
    answerWith(
      home,
      JSON.stringify({
        skills: [
          {
            name: "fallback-skill",
            runtimeName: "pack-1234567890abcdef1234-fallback-skill",
            aliases: [],
            description: "Empty aliases array",
            scope: "pack",
            teamPack: { id: "pack-sales", name: "Sales" },
            seed: false,
          },
          {
            name: "bare-pack-skill",
            description: "No aliases or runtimeName",
            scope: "pack",
            teamPack: { id: "pack-sales", name: "Sales" },
            seed: false,
          },
        ],
      }),
    )
    const listed = await run(home, ["list"])
    expect(listed.code).toBe(0)
    expect(listed.stdout.trim().split("\n")).toEqual([
      "[pack:Sales] fallback-skill — Empty aliases array  (ref: pack-1234567890abcdef1234-fallback-skill)",
      "[pack:Sales] bare-pack-skill — No aliases or runtimeName",
    ])
  }),
)

test(
  "get --scope pack fetches pack-qualified skills and surfaces 409 ambiguity errors",
  withHome(async (home) => {
    answerWith(
      home,
      JSON.stringify({
        name: "deploy",
        description: "Sales deploy",
        body: "# Deploy",
        scope: "pack",
        state: "synced",
      }),
    )
    const ok = await run(home, ["get", "sales/deploy", "--scope", "pack"])
    expect(ok.code).toBe(0)
    expect(ok.stdout).toContain("# deploy — Sales deploy")
    expect(ok.stdout).toContain("# Deploy")
    expect((await argsOf(home)).join(" ")).toContain(
      "/api/skills?name=sales%2Fdeploy&scope=pack",
    )

    answerWith(
      home,
      JSON.stringify({
        error: 'multiple team packs define skill "deploy": alpha/deploy, beta/deploy',
        code: "skill_ambiguous",
      }),
      409,
    )
    const ambig = await run(home, ["get", "deploy", "--scope", "pack"])
    expect(ambig.code).toBe(1)
    expect(ambig.stderr).toContain('multiple team packs define skill "deploy"')
  }),
)
