import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as pluginModule from "./seed/plugins/tool-guards"
import { ToolGuards } from "./seed/plugins/tool-guards"

// Helpers ride on the plugin export — they must not be module exports of
// their own (opencode would run each one as a plugin factory).
const { bashDenial } = ToolGuards

type Hooks = {
  "tool.execute.before": (
    input: { tool: string; sessionID: string; callID: string },
    output: { args: Record<string, unknown> },
  ) => Promise<void>
  "tool.execute.after": (
    input: { tool: string; sessionID: string; callID: string },
    output: Record<string, unknown>,
  ) => Promise<void>
}

async function guards(dir: string): Promise<Hooks> {
  return (await ToolGuards({ directory: dir })) as unknown as Hooks
}

function call(tool: string, sessionID: string, callID: string) {
  return { tool, sessionID, callID }
}

test("module carries exactly one export (opencode runs each export as a plugin)", () => {
  // opencode 1.19.5 invoked the extra `bashDenial` export as a plugin
  // factory, took its null return for hooks, and left Config null —
  // /provider then 500'd and no provider could be listed or added.
  expect(Object.keys(pluginModule)).toEqual(["ToolGuards"])
  expect(typeof ToolGuards.bashDenial).toBe("function")
})

test("write refuses an existing file the session never read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "notes.md")
  writeFileSync(file, "original\n")
  const hooks = await guards(dir)
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c1"), {
      args: { filePath: file, content: "clobber" },
    }),
  ).rejects.toThrow("read-first")
})

test("write proceeds after the session read the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "notes.md")
  writeFileSync(file, "original\n")
  const hooks = await guards(dir)
  await hooks["tool.execute.before"](call("read", "s1", "c1"), {
    args: { filePath: file },
  })
  await hooks["tool.execute.after"](call("read", "s1", "c1"), {})
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c2"), {
      args: { filePath: file, content: "updated" },
    }),
  ).resolves.toBeUndefined()
})

test("read-first is per session, and new files stay writable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const existing = join(dir, "a.md")
  const fresh = join(dir, "b.md")
  writeFileSync(existing, "x\n")
  const hooks = await guards(dir)
  await hooks["tool.execute.before"](call("read", "other", "c1"), {
    args: { filePath: existing },
  })
  await hooks["tool.execute.after"](call("read", "other", "c1"), {})
  // Another session's read does not bless this session's overwrite.
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c2"), {
      args: { filePath: existing, content: "y" },
    }),
  ).rejects.toThrow("read-first")
  // Creating a new file is fine, and rewriting it later in the same
  // session (it is now a file this session produced) is fine too.
  await hooks["tool.execute.before"](call("write", "s1", "c3"), {
    args: { filePath: fresh, content: "v1" },
  })
  // The real write tool creates the file between the before/after hooks.
  writeFileSync(fresh, "v1\n")
  await hooks["tool.execute.after"](call("write", "s1", "c3"), {})
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c4"), {
      args: { filePath: fresh, content: "v2" },
    }),
  ).resolves.toBeUndefined()
})

test("write refuses when the file changed since this session read it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "manifest.json")
  writeFileSync(file, '{"a":1}\n')
  const hooks = await guards(dir)
  await hooks["tool.execute.before"](call("read", "s1", "c1"), {
    args: { filePath: file },
  })
  await hooks["tool.execute.after"](call("read", "s1", "c1"), {})
  // A teammate rewrites the file between this session's read and write —
  // the classic parallel read-modify-write clobber.
  await Bun.sleep(5)
  writeFileSync(file, '{"a":1,"b":2}\n')
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c2"), {
      args: { filePath: file, content: '{"a":1,"c":3}\n' },
    }),
  ).rejects.toThrow("changed on disk since you read it")
  // Re-reading refreshes the stamp and the write goes through.
  await hooks["tool.execute.before"](call("read", "s1", "c3"), {
    args: { filePath: file },
  })
  await hooks["tool.execute.after"](call("read", "s1", "c3"), {})
  await expect(
    hooks["tool.execute.before"](call("write", "s1", "c4"), {
      args: { filePath: file, content: '{"a":1,"b":2,"c":3}\n' },
    }),
  ).resolves.toBeUndefined()
})

// --- content, not ownership (#337) ------------------------------------------
// A moved stamp says "look again", not "changed": a chown -R had rewritten
// the ctime of thousands of intact files while sessions were live. These
// drive the real hooks the way opencode does.

const CHANGED = "changed on disk since you read it"

async function sessionReads(hooks: Hooks, file: string) {
  await hooks["tool.execute.before"](call("read", "s1", "c1"), {
    args: { filePath: file },
  })
  await hooks["tool.execute.after"](call("read", "s1", "c1"), {})
}

function sessionEdits(hooks: Hooks, file: string, callID: string) {
  return hooks["tool.execute.before"](call("edit", "s1", callID), {
    args: { filePath: file, oldString: "b", newString: "c" },
  })
}

// Linux stamps a file from a coarse clock (about a jiffy), so two changes
// inside one tick can carry the same ctime: wait one out first.
const tick = () => Bun.sleep(20)

test("a chmod that keeps the bytes does not refuse the next edit (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  const hooks = await guards(dir)
  await sessionReads(hooks, file)
  await tick()
  const { mode, ctimeMs } = statSync(file)
  chmodSync(file, mode)
  // The case is a moved ctime with the bytes intact: it proves nothing if
  // the chmod did not move it.
  expect(statSync(file).ctimeMs).not.toBe(ctimeMs)
  await expect(sessionEdits(hooks, file, "c2")).resolves.toBeUndefined()
})

test("the chown from the report does not refuse the next edit either (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  const hooks = await guards(dir)
  await sessionReads(hooks, file)
  await tick()
  // The pass itself, on this tree: the same owner, chowned wholesale. An
  // owner may do that without root, and Linux still rewrites the ctime.
  const { ctimeMs } = statSync(file)
  const chown = spawnSync("chown", [
    "-R",
    `${process.getuid?.()}:${process.getgid?.()}`,
    dir,
  ])
  expect(chown.status).toBe(0)
  expect(statSync(file).ctimeMs).not.toBe(ctimeMs)
  await expect(sessionEdits(hooks, file, "c2")).resolves.toBeUndefined()
})

test("a touch that keeps the bytes does not refuse the next edit (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  const hooks = await guards(dir)
  await sessionReads(hooks, file)
  await tick()
  const { mtimeMs } = statSync(file)
  const later = new Date(Date.now() + 3_600_000)
  utimesSync(file, later, later)
  expect(statSync(file).mtimeMs).not.toBe(mtimeMs)
  await expect(sessionEdits(hooks, file, "c2")).resolves.toBeUndefined()
})

test("a rewrite is refused whether or not it changes the length (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  const hooks = await guards(dir)
  await sessionReads(hooks, file)
  await tick()
  // One byte, same length: only the content tells this from a chmod.
  writeFileSync(file, "export const b = 1\n")
  await expect(sessionEdits(hooks, file, "c2")).rejects.toThrow(CHANGED)
  // Re-reading refreshes what the session saw.
  await sessionReads(hooks, file)
  await tick()
  writeFileSync(file, "export const b = 12\n")
  await expect(sessionEdits(hooks, file, "c3")).rejects.toThrow(CHANGED)
})

test("write keeps read-first and the refusal of a real change (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  const hooks = await guards(dir)
  const write = (callID: string, content: string) =>
    hooks["tool.execute.before"](call("write", "s1", callID), {
      args: { filePath: file, content },
    })
  await expect(write("c1", "x")).rejects.toThrow("read-first")
  await sessionReads(hooks, file)
  await tick()
  writeFileSync(file, "export const b = 1\n")
  await expect(write("c2", "x")).rejects.toThrow(
    "changed on disk since you read it",
  )
  // The current bytes read, a chmod on top of them is nothing.
  await sessionReads(hooks, file)
  await tick()
  const { mode, ctimeMs } = statSync(file)
  chmodSync(file, mode)
  expect(statSync(file).ctimeMs).not.toBe(ctimeMs)
  await expect(write("c3", "x")).resolves.toBeUndefined()
})

test("past the digest cap a file keeps the strict rule (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "blob.bin")
  writeFileSync(file, "x".repeat(64))
  const hooks = (await ToolGuards.createWithDigest(
    (path) => ToolGuards.contentDigest(path, 32),
    { directory: dir },
  )) as unknown as Hooks
  await sessionReads(hooks, file)
  await tick()
  const { mode, ctimeMs } = statSync(file)
  chmodSync(file, mode)
  expect(statSync(file).ctimeMs).not.toBe(ctimeMs)
  await expect(sessionEdits(hooks, file, "c2")).rejects.toThrow(CHANGED)
})

test("an equal digest refreshes the stamp, so the next check reads nothing (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  let digests = 0
  const hooks = (await ToolGuards.createWithDigest(
    (path) => {
      digests += 1
      return ToolGuards.contentDigest(path)
    },
    { directory: dir },
  )) as unknown as Hooks
  await sessionReads(hooks, file)
  expect(digests).toBe(1)
  await tick()
  chmodSync(file, statSync(file).mode)
  await expect(sessionEdits(hooks, file, "c2")).resolves.toBeUndefined()
  // The moved stamp cost one read, and the refresh made it the last.
  expect(digests).toBe(2)
  await expect(sessionEdits(hooks, file, "c3")).resolves.toBeUndefined()
  expect(digests).toBe(2)
})

test("contentDigest vouches for the bytes of a file up to the cap", () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "a.txt")
  writeFileSync(file, "same bytes\n")
  const digest = ToolGuards.contentDigest(file)
  expect(digest).toMatch(/^[0-9a-f]{64}$/)
  writeFileSync(file, "same bytes\n")
  expect(ToolGuards.contentDigest(file)).toBe(digest)
  writeFileSync(file, "other bytes\n")
  expect(ToolGuards.contentDigest(file)).not.toBe(digest)
  // Past the cap, or unreadable: nothing is vouched for.
  expect(ToolGuards.contentDigest(file, 8)).toBeNull()
  expect(ToolGuards.contentDigest(join(dir, "missing.txt"))).toBeNull()
  // The cap is inclusive and an empty file is content: both are vouched
  // for, one byte past is not. A directory is not hashed either.
  writeFileSync(file, "x".repeat(8))
  expect(ToolGuards.contentDigest(file, 8)).toMatch(/^[0-9a-f]{64}$/)
  expect(ToolGuards.contentDigest(file, 7)).toBeNull()
  writeFileSync(file, "")
  expect(ToolGuards.contentDigest(file)).toMatch(/^[0-9a-f]{64}$/)
  expect(ToolGuards.contentDigest(dir)).toBeNull()
})

test("the factory never reads a digest off opencode's context (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  // Upstream owns this object: a key named `digest` there is not ours.
  const hooks = (await ToolGuards({
    directory: dir,
    digest: 7,
  } as never)) as unknown as Hooks
  await sessionReads(hooks, file)
  await tick()
  await expect(sessionEdits(hooks, file, "c2")).resolves.toBeUndefined()
})

test("a file that will not hold still while it is digested keeps the strict rule (#337)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "app.ts")
  writeFileSync(file, "export const a = 1\n")
  // The digest moves the stamp every time it is asked: stat, read, stat
  // never agree, so nothing is vouched for.
  const hooks = (await ToolGuards.createWithDigest(
    (path) => {
      const { atime } = statSync(path)
      utimesSync(path, atime, new Date())
      return ToolGuards.contentDigest(path)
    },
    { directory: dir },
  )) as unknown as Hooks
  await sessionReads(hooks, file)
  await tick()
  // Nothing was vouched for, so a stamp that moves with the bytes intact
  // is a change again: the strict rule a file past the cap keeps.
  const { mode, ctimeMs } = statSync(file)
  chmodSync(file, mode)
  expect(statSync(file).ctimeMs).not.toBe(ctimeMs)
  await expect(sessionEdits(hooks, file, "c2")).rejects.toThrow(CHANGED)
})

test("grep with a file path is rewritten onto that one file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "only.log")
  writeFileSync(file, "test result: ok\n")
  const hooks = await guards(dir)
  const output = { args: { pattern: "^test result:", path: file } }
  await hooks["tool.execute.before"](call("grep", "s1", "c1"), output)
  expect(output.args.path).toBe(dir)
  expect(output.args.include).toBe("only.log")
})

test("grep with a directory path is left alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const hooks = await guards(dir)
  const output = { args: { pattern: "x", path: dir } }
  await hooks["tool.execute.before"](call("grep", "s1", "c1"), output)
  expect(output.args).toEqual({ pattern: "x", path: dir })
})

test("grep on a huge single-line file fails with bounded-search guidance (#114)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const file = join(dir, "manifest.json")
  writeFileSync(file, `{"blob":"${"x".repeat(80_000)}"}`)
  const hooks = await guards(dir)
  await expect(
    hooks["tool.execute.before"](call("grep", "s1", "c1"), {
      args: { pattern: "blob", path: file },
    }),
  ).rejects.toThrow("rg -o")
})

// Field #5/#10/#55/#68/#69: the old glob deny map matched checksums and
// prose. The bash guard parses quotes and command position instead.
test("bash guard denies real CDP, browser, and clipboard invocations", () => {
  expect(bashDenial("curl http://127.0.0.1:9224/json/list")).toContain("9224")
  expect(bashDenial("curl http://localhost:9222/json/version")).toContain(
    "9222",
  )
  expect(
    bashDenial("websocat ws://127.0.0.1:9225/devtools/browser/abc"),
  ).not.toBeNull()
  expect(
    bashDenial("google-chrome --remote-debugging-port=9222 about:blank"),
  ).not.toBeNull()
  expect(bashDenial("chromium --headless about:blank")).toContain("chromium")
  expect(bashDenial("echo hi | xclip -selection clipboard")).toContain("xclip")
  expect(bashDenial("xsel --clipboard --output")).toContain("xsel")
  expect(bashDenial("sudo /usr/bin/vncdo capture out.png")).toContain("vncdo")
  expect(bashDenial("FOO=1 Xvfb :99")).toContain("Xvfb")
  expect(bashDenial("echo $(xclip -o)")).toContain("xclip")
  expect(bashDenial('echo "$(xsel -b)"')).toContain("xsel")
  expect(bashDenial("true; websockify 6080 localhost:5900")).toContain(
    "websockify",
  )
})

test("bash guard allows hashes, checksums, and prose mentioning denied words", () => {
  expect(
    bashDenial(
      'ob-thread post ses_1 --message "authority sha256:9224bf0c21 verified"',
    ),
  ).toBeNull()
  expect(
    bashDenial("python3 prep.py --checksum sha256:9223deadbeef --in artifact"),
  ).toBeNull()
  expect(
    bashDenial(
      'ob-thread post ses_1 --message "le prixselection et chromium capture xclip devtools"',
    ),
  ).toBeNull()
  expect(bashDenial("echo prixselection")).toBeNull()
  expect(bashDenial("grep -r xclip docs/")).toBeNull()
  expect(bashDenial("echo total=9223 items at 12:9223ish")).toBeNull()
  expect(bashDenial("ob-page read")).toBeNull()
})

test("bash hook blocks through tool.execute.before with a compact denial", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  const hooks = await guards(dir)
  await expect(
    hooks["tool.execute.before"](call("bash", "s1", "c1"), {
      args: { command: "xclip -selection clipboard < secret.txt" },
    }),
  ).rejects.toThrow("xclip")
  await expect(
    hooks["tool.execute.before"](call("bash", "s1", "c2"), {
      args: {
        command:
          'ob-thread post ses_1 --message "sha256:9224bf0c prixselection"',
      },
    }),
  ).resolves.toBeUndefined()
})

test("apply_patch with two sections for one file is denied (#78)", async () => {
  const { ToolGuards } = await import("./seed/plugins/tool-guards")
  const { patchRepeatDenial } = ToolGuards
  const dup = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    "-x",
    "+y",
    "*** Update File: src/a.ts",
    "@@",
    "-p",
    "+q",
    "*** End Patch",
  ].join("\n")
  expect(patchRepeatDenial(dup)).toContain("src/a.ts")
  expect(patchRepeatDenial(dup)).toContain("one section per file")
  const ok = [
    "*** Begin Patch",
    "*** Update File: src/a.ts",
    "@@",
    "-x",
    "+y",
    "*** Add File: src/b.ts",
    "+new",
    "*** End Patch",
  ].join("\n")
  expect(patchRepeatDenial(ok)).toBeNull()
  expect(patchRepeatDenial("")).toBeNull()
})

// --- OpenViking find/search bounding (#261 #224 #208 #189 #180 #181 #167 #171)
//
// opencode 1.19.5 (packages/opencode/src/session/tools.ts) triggers
// `tool.execute.after` for every MCP tool with the RAW CallToolResult
// (`content[]`), before its text parts are assembled — so rewriting a text
// item in place is what the model sees. The payloads below follow the
// server renderer exactly: `- [<type> <score>%] <uri>\n    <abstract>` with
// unindented continuation lines and the "Use the read tool" trailer.
const { boundVikingFind, identifierTokens } = ToolGuards

const CARD = [
  "# Clef (Cloudflare Workers AI)",
  "Cloudflare Workers AI navigation/decision model implementing the System One API contract.",
  "",
  "## Description",
  ...Array.from(
    { length: 60 },
    (_, i) =>
      `- Requirement ${i} of the stored card: a long line that used to be injected whole.`,
  ),
].join("\n")
const OVERVIEW = Array.from(
  { length: 80 },
  (_, i) =>
    `## Event ${i}\nSomething unrelated happened in another project on day ${i}.`,
).join("\n")

function vikingPayload(): string {
  return [
    "Found 5 item(s):",
    "",
    "- [memory 63%] viking://user/x/peers/github.com-x/memories/preferences/open-bot/live preview setup.md",
    "    - Prefers concise written updates with decisions and next actions.",
    "- [memory 61%] viking://user/x/memories/entities/ai_model/clef.md",
    `    ${CARD}`,
    "- [memory 60%] viking://user/x/peers/github.com-x/memories/preferences/navigation/communication style.md",
    "    - Prefers concise written updates with decisions and next actions.",
    "- [resource 60%] viking://resources/volcengine/OpenViking/docs/images/helper/.abstract.md",
    "    A desktop companion for managing AI coding-agent integrations and long-term memory.",
    "- [skill 60%] viking://user/x/skills/durable-objects/.abstract.md",
    "    name: durable-objects",
    "description: Create and review Cloudflare Durable Objects.",
    "  Covers Workers integration and testing with Vitest.",
    "",
    "Use the read tool to expand a URI.",
  ].join("\n")
}

const HIT_LINE = /^- \[[\w-]+ \d+%\] viking:\/\/.+$/

test("find with read_content false keeps every hit and caps each abstract (#261 #224)", () => {
  const server = vikingPayload()
  const out = boundVikingFind(server, { readContent: false })
  const hits = out.split("\n").filter((line) => HIT_LINE.test(line))
  // The URIs contain spaces; a space-free header pattern dropped them.
  expect(hits).toHaveLength(5)
  for (const uri of [
    "live preview setup.md",
    "ai_model/clef.md",
    "communication style.md",
    "helper/.abstract.md",
    "durable-objects/.abstract.md",
  ])
    expect(out).toContain(uri)
  expect(out).toContain("Found 5 item(s):")
  expect(out.trimEnd().endsWith("Use the read tool to expand a URI.")).toBe(
    true,
  )
  expect(out).toContain("capped at 280 chars")
  const clef = out.slice(
    out.indexOf("ai_model/clef.md"),
    out.indexOf("communication style.md"),
  )
  expect(clef.length).toBeLessThan(480)
  expect(clef).toMatch(/… \(\+\d+ chars\)/)
  expect(clef).not.toContain("Requirement 40")
  expect(out.length).toBeLessThan(2400)
  expect(server.length).toBeGreaterThan(out.length * 2)
})

test("hits without a query identifier shrink to a lead and exactMatch is stated (#171 #180)", () => {
  const out = boundVikingFind(vikingPayload(), {
    readContent: false,
    query: "R42 Capstone distribution STATIC PE",
  })
  expect(out).toContain("identifiers: R42, Capstone, STATIC, PE")
  // Capstone and STATIC only appear in this payload through Clef's card?
  // Neither does: every hit is unrelated, which must read as "no exact match".
  expect(out).toContain("exactMatch none")
  expect(out).toContain('"memory has no exact match"')
  for (const line of out.split("\n")) expect(line.length).toBeLessThan(420)
  expect(out.match(/no exact-identifier match/g)?.length).toBe(5)
})

test("a hit containing an identifier keeps a capped abstract and counts as exact", () => {
  const server = [
    "Found 3 item(s):",
    "",
    "- [memory 86%] viking://user/x/memories/entities/tripo.md",
    "    Tripo API V2 entity that is semantically near and unrelated.",
    "- [memory 78%] viking://user/x/memories/entities/software_project/round-42-contract.md",
    `    ${CARD.replace(/Requirement/g, "R42 requirement")}`,
    "- [memory 70%] viking://user/x/memories/2026/12/04.overview.md",
    `    ${OVERVIEW}`,
    "",
    "Use the read tool to expand a URI.",
  ].join("\n")
  const out = boundVikingFind(server, {
    readContent: false,
    query: "R42 preflight STATIC PE",
  })
  expect(out).toContain("exactMatch 1/3 — 2 hits contain none of them")
  const matched = out.slice(
    out.indexOf("round-42-contract.md"),
    out.indexOf("tripo.md"),
  )
  expect(matched).toContain("… (+")
  expect(matched).toContain("R42 requirement")
  expect(matched.length).toBeLessThan(480)
  // The overview aggregate that used to flood the lookup is a lead now.
  const overview = out.slice(
    out.indexOf("04.overview.md"),
    out.indexOf("Use the read tool"),
  )
  expect(overview).toContain("no exact-identifier match")
  // Only the lead survives: 5,660 characters of aggregate history become
  // one line, and the body never reaches the context.
  expect(overview).toContain("abstract 5660 chars, not shown")
  expect(overview).not.toContain("## Event 5")
  expect(overview.length).toBeLessThan(300)
  expect(out.length).toBeLessThan(1500)
})

test("identifier tokens are structural, and separator spellings are one identifier (#20 #165)", () => {
  expect(
    identifierTokens(
      "R42 R43 Capstone distribution module version preflight STATIC PE",
    ),
  ).toEqual(["R42", "R43", "Capstone", "STATIC", "PE"])
  expect(
    identifierTokens("Miniflare RPC poisoned stub snapshot before dispose"),
  ).toEqual(["Miniflare", "RPC"])
  expect(
    identifierTokens(
      "filons_pme_quebec filons-pme-quebec-quotidien reports coverage",
    ),
  ).toEqual(["filons_pme_quebec", "filons-pme-quebec-quotidien"])
  expect(identifierTokens("Where is the sessionCommit stored")).toEqual([
    "sessionCommit",
  ])
  // Plain natural language earns no marker: nothing in it is an identifier.
  expect(
    identifierTokens("how do i set up the preview for the client"),
  ).toEqual([])
  expect(identifierTokens("")).toEqual([])
  const snake =
    "Found 1 item(s):\n\n- [memory 80%] viking://user/x/memories/reports.md\n    Quotidien report for filons_pme_quebec coverage.\n\nUse the read tool to expand a URI."
  // The same identifier in another separator spelling is still a match, so
  // a short abstract that needs no cap comes back byte-identical.
  expect(
    boundVikingFind(snake, { readContent: false, query: "filons-pme-quebec" }),
  ).toBe(snake)
  // A different identifier is not: quotidien is part of this one.
  expect(
    boundVikingFind(snake, {
      readContent: false,
      query: "filons-pme-quebec-quotidien",
    }),
  ).toContain("exactMatch none")
  // A short token sits on word boundaries: PE must not match "open".
  const open =
    "Found 1 item(s):\n\n- [memory 80%] viking://user/x/memories/open.md\n    The open port.\n\nUse the read tool to expand a URI."
  expect(boundVikingFind(open, { readContent: false, query: "PE" })).toContain(
    "exactMatch none",
  )
})

test("read_content true keeps readable content but is never unbounded (#208)", () => {
  const body = Array.from(
    { length: 200 },
    (_, i) => `line ${i} ${"x".repeat(40)}`,
  ).join("\n")
  const hits = Array.from(
    { length: 6 },
    (_, i) =>
      `- [memory ${90 - i}%] viking://user/x/memories/card-${i}.md\n    ${body}`,
  )
  const server = `Found 6 item(s):\n\n${hits.join("\n")}\n\nUse the read tool to expand a URI.`
  const out = boundVikingFind(server, { readContent: true, query: "card-0" })
  expect(out).toContain("content capped at 4000 chars per hit")
  expect(out).toContain(
    "openviking_read viking://user/x/memories/card-0.md for the full body",
  )
  expect(out).toContain("total budget reached — later hits are URI-only")
  expect(out.split("\n").filter((line) => HIT_LINE.test(line))).toHaveLength(6)
  // The explicit content request keeps line structure (no whitespace collapse).
  expect(out).toContain("line 1 ")
  expect(out.length).toBeLessThan(18000)
  expect(server.length).toBeGreaterThan(50000)
})

test("text that is not the server format passes through untouched", () => {
  const small =
    "Found 2 item(s):\n\n- [memory 80%] viking://user/x/memories/entities/a.md\n    - Short abstract.\n\nUse the read tool to expand a URI."
  expect(boundVikingFind(small, {})).toBe(small)
  expect(boundVikingFind(small, { query: "the client preview setup" })).toBe(
    small,
  )
  expect(boundVikingFind("No matching context found.", { query: "R42" })).toBe(
    "No matching context found.",
  )
  expect(boundVikingFind("Found 3 bugs in the build log", {})).toBe(
    "Found 3 bugs in the build log",
  )
  expect(boundVikingFind("", {})).toBe("")
})

test("the after hook rewrites openviking_find/search text in place and leaves other tools alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guards-"))
  try {
    const hooks = await guards(dir)
    const callWith = (tool: string, args: unknown) => ({
      ...call(tool, "s1", "c9"),
      args,
    })
    // opencode hands MCP tools the raw CallToolResult.
    const result = {
      content: [{ type: "text", text: vikingPayload() }],
      isError: false,
    }
    await hooks["tool.execute.after"](
      callWith("openviking_find", { query: "R42" }) as never,
      result as never,
    )
    const text = (result.content[0] as { text: string }).text
    expect(text).toContain("Found 5 item(s):")
    expect(text).toContain("exactMatch none")
    expect(text.split("\n").filter((line) => HIT_LINE.test(line))).toHaveLength(
      5,
    )
    expect(result.isError).toBe(false)

    const search = { content: [{ type: "text", text: vikingPayload() }] }
    await hooks["tool.execute.after"](
      callWith("openviking_search", { read_content: false }) as never,
      search as never,
    )
    expect((search.content[0] as { text: string }).text).toContain(
      "capped at 280 chars",
    )

    // Other Viking tools and builtin tools are not touched.
    const read = {
      content: [{ type: "text", text: vikingPayload() }],
      output: vikingPayload(),
    }
    await hooks["tool.execute.after"](
      callWith("openviking_read", { uris: "viking://x" }) as never,
      read as never,
    )
    await hooks["tool.execute.after"](
      callWith("read", { filePath: "a.md" }) as never,
      read as never,
    )
    expect((read.content[0] as { text: string }).text).toBe(vikingPayload())
    expect(read.output).toBe(vikingPayload())

    // A {output: string} shape is bounded too, for other tool paths.
    const flat = { output: vikingPayload() }
    await hooks["tool.execute.after"](
      callWith("openviking_find", { query: "R42" }) as never,
      flat as never,
    )
    expect(flat.output).toContain("exactMatch none")
    expect(flat.output.length).toBeLessThan(2400)

    // read_content true rides the content budget from the call arguments.
    const content = {
      output: vikingPayload().replace(/- Short/g, "- Short") + CARD,
    }
    await hooks["tool.execute.after"](
      callWith("openviking_find", { read_content: true }) as never,
      content as never,
    )
    expect(content.output).not.toContain("capped at 280 chars")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// --- the skills the model is shown --------------------------------------------
const { personaSkillScope, trimSkillList } = ToolGuards

const skillEntry = (name: string) =>
  `  <skill>\n    <name>${name}</name>\n    <description>Does ${name} things.</description>\n    <location>/home/agent/.config/opencode/skills/${name}/SKILL.md</location>\n  </skill>\n`
// The shape of opencode's system prompt on a desktop: the instructions,
// then its skill list behind a lead-in sentence.
const skillList = (...names: string[]) =>
  `Instructions from: /home/agent/.config/opencode/AGENTS.md\n# OpenBot\n\nSkills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\n<available_skills>\n${names.map((name) => skillEntry(name)).join("")}</available_skills>`
const scopeTag = (skills: string) =>
  `For this thread only, answer as Chef. Only these skills load in this thread: ${skills}.\n\n<open-bot-persona-scope skills="${skills}"/>`

test("the persona's skill scope is read off the prompt, with its three states", () => {
  expect(personaSkillScope(["no tag here"])).toBeNull()
  expect(personaSkillScope([scopeTag("apps media")])).toEqual(["apps", "media"])
  // Empty: nothing. Absent: unrestricted.
  expect(
    personaSkillScope(['<open-bot-persona-scope skills="" mcp="rea"/>']),
  ).toEqual([])
  expect(personaSkillScope(['<open-bot-persona-scope mcp="rea"/>'])).toBeNull()
})

test("a scoped prompt shows only the persona's skills, without their paths", () => {
  const text = skillList("apps", "web-perf", "xlsx")
  const scoped = trimSkillList(text, ["apps"])
  expect(scoped?.text).toContain("<name>apps</name>")
  expect(scoped?.text).toContain("<description>Does apps things.</description>")
  expect(scoped?.text).not.toContain("web-perf")
  expect(scoped?.text).not.toContain("<location>")
  // The instructions in front of the list are kept byte for byte.
  expect(
    scoped?.text.startsWith(
      "Instructions from: /home/agent/.config/opencode/AGENTS.md\n# OpenBot\n\nSkills provide",
    ),
  ).toBe(true)
  expect(scoped?.trim).toMatchObject({
    shown: 1,
    total: 3,
    scoped: true,
    before: text.length,
  })
  expect(scoped?.trim.after ?? 0).toBeLessThan(text.length / 2)
})

test("an unrestricted prompt keeps every skill and still loses the paths", () => {
  const text = skillList("apps", "web-perf")
  const open = trimSkillList(text, null)
  expect(open?.text).toContain("<name>apps</name>")
  expect(open?.text).toContain("<name>web-perf</name>")
  expect(open?.text).not.toContain("<location>")
  expect(open?.trim).toMatchObject({ shown: 2, total: 2, scoped: false })
})

test("a persona with no skill gets a list that says so; a prompt without a list is untouched", () => {
  const none = trimSkillList(skillList("apps"), [])
  expect(none?.text).toContain("No skill is available in this thread")
  expect(none?.text).not.toContain("<skill>")
  expect(none?.trim.shown).toBe(0)
  expect(trimSkillList("no list here", ["apps"])).toBeNull()
  expect(trimSkillList("<available_skills> never closed", ["apps"])).toBeNull()
})

test("the system hook rewrites the prompt in place and notes what it cut", async () => {
  const home = mkdtempSync(join(tmpdir(), "ob-skill-trim-"))
  const previous = process.env.HOME
  process.env.HOME = home
  try {
    const plugin = (await ToolGuards({})) as unknown as {
      "experimental.chat.system.transform": (
        input: unknown,
        output: unknown,
      ) => Promise<void>
    }
    const system = [
      "You are a conversational bot.",
      scopeTag("apps"),
      skillList("apps", "web-perf", "xlsx"),
    ]
    await plugin["experimental.chat.system.transform"](
      { sessionID: "ses_1", model: {} },
      { system },
    )
    // The same array, the other entries as they were.
    expect(system).toHaveLength(3)
    expect(system[0]).toBe("You are a conversational bot.")
    expect(system[1]).toBe(scopeTag("apps"))
    expect(system[2]).toContain("<name>apps</name>")
    expect(system[2]).not.toContain("web-perf")
    expect(system[2]).not.toContain("<location>")
    const rows = readFileSync(join(home, ".open-bot", "skill-trim.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(rows.at(-1)).toMatchObject({ shown: 1, total: 3, scoped: true })
    expect(rows.at(-1)?.after as number).toBeLessThan(
      rows.at(-1)?.before as number,
    )
    // An output without a system array is left alone.
    await plugin["experimental.chat.system.transform"]({}, {})
  } finally {
    process.env.HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test("shell.env injects OPEN_BOT_SESSION_ID from the executing session", async () => {
  const plugin = (await ToolGuards({})) as unknown as {
    "shell.env": (
      input: { cwd?: string; sessionID?: string; callID?: string },
      output: { env: Record<string, string> },
    ) => Promise<void>
  }
  const env: Record<string, string> = {}
  await plugin["shell.env"]({ cwd: "/tmp", sessionID: "ses_fork_1" }, { env })
  expect(env.OPEN_BOT_SESSION_ID).toBe("ses_fork_1")
  const empty: Record<string, string> = {}
  await plugin["shell.env"]({ cwd: "/tmp" }, { env: empty })
  expect(empty.OPEN_BOT_SESSION_ID).toBeUndefined()
})

test("model history drops CLI activity while keeping stored parts, literal text and native reasoning", async () => {
  const hooks = await ToolGuards()
  const text = { type: "text", text: "Document [ob-step] and [tool] here" }
  const reasoning = {
    type: "reasoning",
    text: "[tool] legacy details\n[ob-step] {}",
  }
  const tool = { type: "tool", tool: "bash" }
  const original = [
    "codex",
    "claude-code",
    "muse-code",
    "antigravity",
    "native",
  ].map((providerID) => ({
    info: { role: "assistant", providerID },
    parts: [reasoning, text, tool],
  }))
  original.push({
    info: { role: "user", providerID: "codex" },
    parts: [text, reasoning],
  })
  const output = { messages: [...original] }
  for (let i = 0; i < 2; i++)
    await hooks["experimental.chat.messages.transform"]({}, output)
  for (let i = 0; i < 4; i++) {
    expect(output.messages[i]?.parts).toEqual([text, tool])
    expect(original[i]?.parts).toEqual([reasoning, text, tool])
  }
  expect(output.messages.slice(4)).toEqual(original.slice(4))
})
