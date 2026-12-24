import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isWatchedRootPath, WATCH_ROOTS } from "./file-watch"

describe("watched root paths", () => {
  test("covers the workspace and plugins-create roots", () => {
    expect(WATCH_ROOTS).toContain("/home/agent/workspace")
    expect(WATCH_ROOTS).toContain("/home/agent/plugins-create")
  })

  test("accepts files inside the watched roots", () => {
    expect(isWatchedRootPath("/home/agent/workspace/app/index.ts")).toBe(true)
    expect(isWatchedRootPath("/home/agent/plugins-create/x/README.md")).toBe(
      true,
    )
  })

  test("drops files outside them and prefix lookalikes", () => {
    expect(isWatchedRootPath("/home/agent/.config/open-bot/x")).toBe(false)
    expect(isWatchedRootPath("/home/agent/workspace-sibling/x")).toBe(false)
    expect(isWatchedRootPath("/home/agent/plugins-create-extra/x")).toBe(false)
    expect(isWatchedRootPath("/etc/passwd")).toBe(false)
    expect(isWatchedRootPath("/home/agent/workspace")).toBe(false)
  })
})

test("ignores hidden state, invalid segments and paths outside the watcher", () => {
  for (const path of [
    "a/.git/config",
    "a/node_modules/lib/index.js",
    ".config/settings",
    ".openviking/private",
    ".open-bot/marker",
    "a/.cache",
    "../outside",
    "project/./data",
    "project//file",
    "a\0b",
  ])
    expect(isWatchedRootPath(`${WATCH_ROOTS[0]}/${path}`)).toBe(false)
})

// The fake docker executable runs the real embedded Node watcher with
// synthetic watch callbacks. No desktop or project data is accessed.
function watchFixture(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "ob-file-watch-"))
  const node = Bun.which("node")
  if (!node) throw new Error("Node is required for the IDE fixture")
  try {
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
set -eu
test "$1" = exec && test "$2" = -i || exit 1
while [ "$1" != "node" ]; do shift; done
shift
exec "${node}" --require "$FIXTURE/setup.cjs" "$@"`,
      { mode: 0o755 },
    )
    writeFileSync(
      join(dir, "setup.cjs"),
      `
      const fs = require("node:fs")
      fs.appendFileSync(process.env.FIXTURE+"/events", "start ")
      process.stdin.on("end", () => fs.appendFileSync(process.env.FIXTURE+"/events", "end"))
      fs.watch = (root, opts, change) => {
        if (root.endsWith("/workspace")) { ${source} }
        return { on(){} }
      }
    `,
    )
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `
      import { startFileWatch, setFileWatchSink, stopFileWatches } from "./file-watch"
      const first = Promise.withResolvers()
      const notices = []
      setFileWatchSink((id, update) => { notices.push([id, update]); first.resolve() })
      startFileWatch("alice")
      startFileWatch("alice")
      await first.promise
      await stopFileWatches()
      console.log(JSON.stringify(notices))
    `,
      ],
      { cwd: import.meta.dir, env: { PATH: dir, FIXTURE: dir }, timeout: 6000 },
    )
    expect(result.stderr.toString()).toBe("")
    expect(result.exitCode).toBe(0)
    expect(readFileSync(join(dir, "events"), "utf8")).toBe("start end")
    return JSON.parse(result.stdout.toString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("deduplicates a write storm and terminates the desktop watcher on EOF", () => {
  expect(
    watchFixture(`
    for(let i=0;i<10000;i++) change("change","demo/café.txt")
    change("change","a/.config/private")
    change("change","../outside")
    change("change","/tmp/unrelated")
  `),
  ).toEqual([["alice", { files: ["/home/agent/workspace/demo/café.txt"] }]])
}, 10000)

test("a large checkout becomes one refresh instead of a truncated list", () => {
  expect(
    watchFixture(`
    for(let i=0;i<10000;i++) change("rename","demo/"+i+".txt")
  `),
  ).toEqual([["alice", { refresh: true }]])
}, 10000)

test("bounds an unterminated output record independently of the producer", () => {
  expect(watchFixture(`process.stdout.write("x".repeat(512*1024))`)).toEqual([
    ["alice", { refresh: true }],
  ])
}, 10000)
