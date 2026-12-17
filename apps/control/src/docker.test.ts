import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mergeOpencodeAuth, opencodePatchProgram } from "./docker"

const jq = spawnSync("jq", ["--version"])
const hasJq = jq.status === 0

// The desktop image ships jq 1.6 and the host 1.7; has()/index() behave the
// same for this program on both, so the host binary is a valid stand-in.
function runJq(config: unknown, patch: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "oc-jq-"))
  const file = join(dir, "opencode.json")
  writeFileSync(file, JSON.stringify(config))
  try {
    const result = spawnSync("jq", [
      "--argjson",
      "addP",
      JSON.stringify(patch.addPlugins ?? []),
      "--argjson",
      "rmP",
      JSON.stringify(patch.removePlugins ?? []),
      "--argjson",
      "addM",
      JSON.stringify(patch.addMcp ?? {}),
      "--argjson",
      "rmM",
      JSON.stringify(patch.removeMcp ?? []),
      "--argjson",
      "addA",
      JSON.stringify(patch.addAgents ?? {}),
      "--argjson",
      "rmA",
      JSON.stringify(patch.removeAgents ?? []),
      "--argjson",
      "addT",
      JSON.stringify(patch.addAgentTools ?? {}),
      "--argjson",
      "rmT",
      JSON.stringify(patch.removeAgentTools ?? {}),
      "--argjson",
      "addI",
      JSON.stringify(patch.addInstructions ?? []),
      "--argjson",
      "rmI",
      JSON.stringify(patch.removeInstructions ?? []),
      opencodePatchProgram(),
      file,
    ])
    return {
      status: result.status,
      stderr: result.stderr.toString(),
      output: result.status === 0 ? JSON.parse(result.stdout.toString()) : null,
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("opencodePatchProgram", () => {
  test("jq is available", () => {
    if (!hasJq) throw new Error("jq not installed")
  })

  // Regression: a disable of a plugin with opencode.agentTools used to run
  // index() on the glob→bool object and fail with "Cannot index boolean with
  // number", 502ing the disable route and leaving a half-disabled install.
  test("disable patch removes mcp/agents/agentTools/instructions", () => {
    if (!hasJq) return
    const config = {
      plugin: ["@openviking/opencode-plugin"],
      mcp: {
        effectcraft: { type: "local", command: ["bun", "gate.ts"] },
        weather: { type: "remote", url: "https://x" },
      },
      agent: {
        build: { tools: { "effectcraft_*": false, "webfetch_*": true } },
        title: { tools: { "*": false, "effectcraft_*": false } },
        namer: { tools: { "effectcraft_*": false } },
        "effectcraft-worker": { description: "worker" },
        keep: { description: "untouched" },
      },
      instructions: ["a.md", "effectcraft.md", "b.md"],
    } as Record<string, unknown>
    const result = runJq(config, {
      removeMcp: ["effectcraft"],
      removeAgents: ["effectcraft-worker"],
      removeAgentTools: {
        build: { "effectcraft_*": false },
        title: { "effectcraft_*": false },
        namer: { "effectcraft_*": false },
      },
      removeInstructions: ["effectcraft.md"],
    })
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    const out = result.output as Record<string, any>
    expect(Object.keys(out.mcp)).toEqual(["weather"])
    expect(Object.keys(out.agent).sort()).toEqual([
      "build",
      "keep",
      "namer",
      "title",
    ])
    expect(out.agent.build.tools).toEqual({ "webfetch_*": true })
    expect(out.agent.title.tools).toEqual({ "*": false })
    expect(out.agent.namer.tools).toBeUndefined()
    expect(out.instructions).toEqual(["a.md", "b.md"])
    expect(out.plugin).toEqual(["@openviking/opencode-plugin"])
  })

  test("enable patch merges agentTools without touching removals", () => {
    if (!hasJq) return
    const config = {
      plugin: [],
      mcp: {},
      agent: { build: { description: "builder" } },
      instructions: ["a.md"],
    }
    const result = runJq(config, {
      addPlugins: ["some-plugin"],
      addMcp: { weather: { type: "remote", url: "https://x" } },
      addAgents: { worker: { description: "w" } },
      addAgentTools: { build: { "webfetch_*": false } },
      addInstructions: ["plugin.md"],
    })
    expect(result.stderr).toBe("")
    expect(result.status).toBe(0)
    const out = result.output as Record<string, any>
    expect(out.plugin).toEqual(["some-plugin"])
    expect(Object.keys(out.mcp)).toEqual(["weather"])
    expect(out.agent.build.tools).toEqual({ "webfetch_*": false })
    expect(out.instructions).toEqual(["a.md", "plugin.md"])
  })
})

import { phaseDuringStart, runningVerdict } from "./docker"

describe("docker inspect running verdict (#101)", () => {
  test("definite answers only for true/false and missing containers", () => {
    expect(runningVerdict({ code: 0, stdout: "true\n", stderr: "" })).toBe(true)
    expect(runningVerdict({ code: 0, stdout: "false\n", stderr: "" })).toBe(
      false,
    )
    expect(
      runningVerdict({
        code: 1,
        stdout: "",
        stderr: "Error: No such object: x",
      }),
    ).toBe(false)
    expect(
      runningVerdict({
        code: 1,
        stdout: "",
        stderr: "Cannot connect to the Docker daemon",
      }),
    ).toBeNull()
    expect(runningVerdict({ code: 1, stdout: "", stderr: "" })).toBeNull()
    expect(runningVerdict({ code: 0, stdout: "", stderr: "" })).toBeNull()
  })
})

describe("desktop phase while a start job runs", () => {
  test("an ensure on a live desktop is not a start", () => {
    expect(phaseDuringStart(true)).toBe("running")
    expect(phaseDuringStart(false)).toBe("starting")
  })
})

// --- the chown after a plugin setup run (#337) -------------------------------
// A chown rewrites the ctime of every file it visits, and the file guards on
// the desktop compare ctime, so the pass that ends a setup run must touch
// only entries that are not already agent:agent.

// What follows `docker exec <container>`: two find passes — fast critical
// paths (~/.bun, init logs) first so large workspace trees never starve them,
// then workspace + plugins-create — chowning only entries not already agent:agent.
const SETUP_CHOWN_FAST = [
  "find",
  "/home/agent/.bun",
  "/home/agent/.open-bot/plugin-init",
  "(",
  "!",
  "-user",
  "agent",
  "-o",
  "!",
  "-group",
  "agent",
  ")",
  "-exec",
  "chown",
  "-h",
  "agent:agent",
  "{}",
  "+",
]
const SETUP_CHOWN_WORK = [
  "find",
  "/home/agent/workspace",
  "/home/agent/plugins-create",
  "(",
  "!",
  "-user",
  "agent",
  "-o",
  "!",
  "-group",
  "agent",
  ")",
  "-exec",
  "chown",
  "-h",
  "agent:agent",
  "{}",
  "+",
]

// Capture the docker invocations and stdin script `runPluginInitCommands`
// really issued, via a fake `docker` on PATH. Because both ownership-repair
// passes are awaited inside `finally`, no polling loop is needed after
// `runPluginInitCommands` resolves.
function runInitWithFakeDocker(setupExitCode = 0): {
  setupExec: string[]
  setupScript: string
  chownCmds: string[][]
  outcome: { ran: boolean; ok: boolean; timedOut: boolean; output: string }
} {
  const home = mkdtempSync(join(tmpdir(), "ob-plugin-init-"))
  const bin = join(home, "bin")
  const calls = join(home, "docker-calls.log")
  const stdinCapture = join(home, "setup-script.sh")
  const receipt = join(home, "receipt.json")
  mkdirSync(bin)
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
{ printf '%s\\037' "$@"; printf '\\n'; } >> "$FAKE_DOCKER_LOG"
case "$1 $2" in
"inspect -f") echo true ;;
"exec -i")
  : > "$FAKE_DOCKER_STDIN"
  while IFS= read -r line; do printf '%s\\n' "$line" >> "$FAKE_DOCKER_STDIN"; done
  echo "=== done ==="
  exit ${setupExitCode}
  ;;
esac
exit 0
`,
    { mode: 0o755 },
  )
  const program = [
    `import { runPluginInitCommands } from ${JSON.stringify(join(import.meta.dir, "docker"))}`,
    `const outcome = await runPluginInitCommands("chown-test", "demo", ["echo hello"])`,
    `await Bun.write(${JSON.stringify(receipt)}, JSON.stringify(outcome))`,
    `process.exit(0)`,
  ].join("\n")
  const child = Bun.spawnSync([process.execPath, "-e", program], {
    cwd: join(import.meta.dir, "..", "..", ".."),
    env: {
      ...process.env,
      PATH: bin,
      FAKE_DOCKER_LOG: calls,
      FAKE_DOCKER_STDIN: stdinCapture,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(String(child.stderr)).toBe("")
  expect(child.exitCode).toBe(0)
  const outcome = JSON.parse(readFileSync(receipt, "utf8")) as {
    ran: boolean
    ok: boolean
    timedOut: boolean
    output: string
  }
  const setupScript = readFileSync(stdinCapture, "utf8")
  const argvs = readFileSync(calls, "utf8")
    .trim()
    .split("\n")
    .map((line) => line.split("\x1f").slice(0, -1))
  // The setup script, then fast chown (.bun + plugin-init), then workspace chown.
  const execs = argvs.filter((argv) => argv[0] === "exec")
  expect(execs).toHaveLength(3)
  expect(
    argvs.some((argv) => argv.includes("chown") && argv.includes("-R")),
  ).toBe(false)
  rmSync(home, { recursive: true, force: true })
  return {
    setupExec: execs[0],
    setupScript,
    chownCmds: [execs[1].slice(2), execs[2].slice(2)],
    outcome,
  }
}

// Whoever runs the test, as chown spells it: uid:gid.
const uid = process.getuid?.()
const gid = process.getgid?.()
const self = `${uid}:${gid}`

// An owner no entry of the test has, so find selects everything. Root (0)
// is a real owner on a machine that runs the suite as root.
const OTHER = uid === 0 ? 65534 : 0

// A chown command run as the current user: its roots move onto the given
// trees and its owner onto whoever runs the test. `user` is the owner find
// selects by (`-group` keeps the runner's group), so a test can pretend the
// files are someone else's.
function asCurrentUser(
  command: string[],
  roots: Record<string, string>,
  user: number | undefined = uid,
) {
  return command.map((token, index) =>
    token in roots
      ? (roots[token] ?? token)
      : token === "agent"
        ? String(command[index - 1] === "-group" ? gid : user)
        : token === "agent:agent"
          ? self
          : token,
  )
}

describe("the chown after a plugin setup run (#337, #394)", () => {
  test("a setup run isolates root package caches, never root-mkdirs ~/.bun, and awaits ownership repair even on failure", () => {
    const okRun = runInitWithFakeDocker(0)
    expect(okRun.outcome).toMatchObject({
      ran: true,
      ok: true,
      timedOut: false,
    })
    expect(okRun.setupExec).toContain(
      "BUN_INSTALL_CACHE_DIR=/root/.bun/install/cache",
    )
    expect(okRun.setupExec).toContain("npm_config_cache=/root/.npm")
    expect(okRun.setupExec).toContain("PIP_CACHE_DIR=/root/.cache/pip")
    expect(okRun.setupExec).toContain("XDG_CACHE_HOME=/root/.cache")
    expect(okRun.setupScript).toContain(
      "install -d -o agent -g agent /home/agent/.open-bot/plugin-init",
    )
    expect(okRun.setupScript).toContain(
      'touch "$log" && chown agent:agent "$log"',
    )
    expect(okRun.setupScript).not.toContain("/home/agent/.bun")
    expect(okRun.chownCmds).toEqual([SETUP_CHOWN_FAST, SETUP_CHOWN_WORK])

    const failedRun = runInitWithFakeDocker(1)
    expect(failedRun.outcome).toMatchObject({
      ran: true,
      ok: false,
      timedOut: false,
    })
    expect(failedRun.chownCmds).toEqual([SETUP_CHOWN_FAST, SETUP_CHOWN_WORK])

    // Desktop image hygiene (#394): ~/.bun/install/cache pre-created as agent
    // and sudo sets HOME=/root so `sudo bun` never poisons /home/agent/.bun.
    const dockerfile = readFileSync(
      join(import.meta.dir, "../../../images/opencode/Dockerfile"),
      "utf8",
    )
    expect(dockerfile).toContain("mkdir -p /home/agent/.bun/install/cache")
    expect(dockerfile).toContain("chown -R agent:agent /home/agent/.bun")
    expect(dockerfile).toContain("Defaults:agent always_set_home")
  }, 30_000)

  test("the commands it issues leave owned file ctimes alone and tolerate a missing ~/.bun root", async () => {
    const { chownCmds } = runInitWithFakeDocker(0)
    const [fastCmd, workCmd] = chownCmds
    const home = mkdtempSync(join(tmpdir(), "ob-setup-chown-"))
    const roots = {
      "/home/agent/workspace": join(home, "workspace"),
      "/home/agent/plugins-create": join(home, "plugins-create"),
      "/home/agent/.bun": join(home, ".bun"),
      "/home/agent/.open-bot/plugin-init": join(home, ".open-bot/plugin-init"),
    }
    for (const root of Object.values(roots))
      mkdirSync(join(root, "pkg"), { recursive: true })
    const owned = join(roots["/home/agent/workspace"], "pkg", "index.ts")
    writeFileSync(owned, "export {}\n")
    writeFileSync(
      join(roots["/home/agent/plugins-create"], "pkg", "index.ts"),
      "export {}\n",
    )
    const initLog = join(roots["/home/agent/.open-bot/plugin-init"], "demo.log")
    writeFileSync(initLog, "ok\n")
    // A dangling link and a link to a file outside both trees, where a
    // root setup script can leave one.
    const outside = join(home, "outside.txt")
    writeFileSync(outside, "outside\n")
    const dangling = join(
      roots["/home/agent/plugins-create"],
      "pkg",
      "dangling",
    )
    const outward = join(roots["/home/agent/plugins-create"], "pkg", "outward")
    symlinkSync(
      join(roots["/home/agent/plugins-create"], "pkg", "gone"),
      dangling,
    )
    symlinkSync(outside, outward)

    try {
      await Bun.sleep(20)
      const before = statSync(owned).ctimeMs
      const kept = Bun.spawnSync(asCurrentUser(workCmd, roots), {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect([kept.exitCode, String(kept.stderr)]).toEqual([0, ""])
      expect(statSync(owned).ctimeMs).toBe(before)

      // Not vacuous. What the command replaced — the same owner, chowned
      // wholesale — moves the ctime although nothing changes hands.
      await Bun.sleep(20)
      const old = spawnSync("chown", [
        "-R",
        self,
        roots["/home/agent/workspace"],
        roots["/home/agent/plugins-create"],
      ])
      expect(old.status).toBe(0)
      expect(statSync(owned).ctimeMs).not.toBe(before)

      // And the predicate still reaches an entry whose owner differs: with
      // another owner named, every file is selected and chowned (to the
      // same owner, so it needs no root) — and its ctime moves.
      await Bun.sleep(20)
      const settled = statSync(owned).ctimeMs
      const link = lstatSync(outward).ctimeMs
      const target = statSync(outside).ctimeMs
      const selecting = Bun.spawnSync(asCurrentUser(workCmd, roots, OTHER), {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect([selecting.exitCode, String(selecting.stderr)]).toEqual([0, ""])
      expect(statSync(owned).ctimeMs).not.toBe(settled)

      // The links were selected too, and `-h` changed them and nothing
      // else: the pass does not stop on the dangling one, and the file
      // outside the trees is left alone. Without `-h` the dangling link
      // fails the command and the other link's target is chowned.
      expect(lstatSync(outward).ctimeMs).not.toBe(link)
      expect(statSync(outside).ctimeMs).toBe(target)
      expect(lstatSync(dangling).isSymbolicLink()).toBe(true)

      // Even if ~/.bun was removed (e.g. before first bun use), the fast pass
      // still reaches and repairs /home/agent/.open-bot/plugin-init.
      rmSync(roots["/home/agent/.bun"], { recursive: true, force: true })
      await Bun.sleep(20)
      const logBefore = statSync(initLog).ctimeMs
      const partial = Bun.spawnSync(asCurrentUser(fastCmd, roots, OTHER), {
        stdout: "pipe",
        stderr: "pipe",
      })
      expect(partial.exitCode).toBe(1)
      expect(statSync(initLog).ctimeMs).not.toBe(logBefore)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("mergeOpencodeAuth", () => {
  test("merges shared team API keys over desktop volume auth while keeping per-desktop OAuth", () => {
    expect(mergeOpencodeAuth(null, null)).toBeNull()
    expect(
      mergeOpencodeAuth(
        {
          openai: { type: "oauth", refresh: "rt-own" },
          "zai-coding-plan": { type: "api", key: "stale-key" },
        },
        {
          "zai-coding-plan": { type: "api", key: "team-key" },
          xai: { type: "api", key: "team-xai" },
        },
      ),
    ).toEqual({
      openai: { type: "oauth", refresh: "rt-own" },
      "zai-coding-plan": { type: "api", key: "team-key" },
      xai: { type: "api", key: "team-xai" },
    })
    expect(
      mergeOpencodeAuth(null, {
        "zai-coding-plan": { type: "api", key: "team-key" },
      }),
    ).toEqual({
      "zai-coding-plan": { type: "api", key: "team-key" },
    })
  })
})
