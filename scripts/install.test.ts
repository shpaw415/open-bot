import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseFrontmatter } from "./gen-agents.ts"

const root = join(import.meta.dir, "..")
const installSh = join(root, "scripts/install.sh")
const installPs1 = join(root, "scripts/install.ps1")

const temps: string[] = []
function makeTemp(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function createMockBin(dockerBody: string) {
  const bin = makeTemp("ob-install-bin-")
  const dockerPath = join(bin, "docker")
  writeFileSync(dockerPath, `#!/usr/bin/env bash\n${dockerBody}\n`, {
    mode: 0o755,
  })
  chmodSync(dockerPath, 0o755)
  return bin
}

function createFakeOpenBotRepo() {
  const work = makeTemp("ob-install-src-")
  const bare = makeTemp("ob-install-bare-")
  const runGit = (cwd: string, args: string[]) => {
    const res = Bun.spawnSync(["git", ...args], { cwd })
    if (res.exitCode !== 0) {
      throw new Error(
        `git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`,
      )
    }
  }
  runGit(bare, ["init", "--bare", "-b", "main"])
  runGit(work, ["init", "-b", "main"])
  runGit(work, ["config", "user.email", "test@example.com"])
  runGit(work, ["config", "user.name", "Test"])
  mkdirSync(join(work, "deploy"), { recursive: true })
  mkdirSync(join(work, "scripts"), { recursive: true })
  writeFileSync(join(work, "deploy/compose.yml"), "services: {}\n")
  writeFileSync(join(work, "scripts/setup.ts"), "console.log('setup')\n")
  runGit(work, ["add", "."])
  runGit(work, ["commit", "-m", "initial"])
  runGit(work, ["remote", "add", "origin", bare])
  runGit(work, ["push", "-u", "origin", "main"])
  return { bare, work, runGit }
}

function runInstallSh(
  args: string[],
  envOverrides: Record<string, string> = {},
) {
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    OPEN_BOT_IN_DOCKER: "",
    ...envOverrides,
  }
  const res = Bun.spawnSync(["bash", installSh, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    code: res.exitCode,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
  }
}

describe("quick install scripts", () => {
  test("install.sh passes bash syntax check and prints help", () => {
    const syntax = Bun.spawnSync(["bash", "-n", installSh])
    expect(syntax.exitCode).toBe(0)

    const help = runInstallSh(["--help"])
    expect(help.code).toBe(0)
    expect(help.stdout).toContain("--dir PATH")
    expect(help.stdout).toContain("--quick")
    expect(help.stdout).toContain("--no-setup")
    expect(help.stdout).toContain("--no-bun-install")
  })

  test("install.sh refuses container execution and unknown flags", () => {
    const inDocker = runInstallSh(["--no-setup"], { OPEN_BOT_IN_DOCKER: "1" })
    expect(inDocker.code).toBe(1)
    expect(inDocker.stderr).toContain("not inside a Docker container")

    const badFlag = runInstallSh(["--bogus"])
    expect(badFlag.code).toBe(1)
    expect(badFlag.stderr).toContain("unknown argument: --bogus")
  })

  test("install.sh diagnoses Docker socket permission errors even when USER is unset", () => {
    const bin = createMockBin(`
case "$1" in
  compose) exit 0 ;;
  info) echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1 ;;
esac
`)
    const res = runInstallSh(["--no-setup", "--no-bun-install"], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      USER: "",
    })
    expect(res.code).toBe(1)
    expect(res.stderr).not.toContain("unbound variable")
    expect(res.stdout).toContain("usermod -aG docker")
  })

  test("install.sh clones, fast-forwards, preserves dirty checkouts, and guards non-empty dirs", () => {
    const bin = createMockBin(`
case "$1" in
  compose) echo "Docker Compose version v2.30.0"; exit 0 ;;
  info) exit 0 ;;
esac
`)
    const { bare, work, runGit } = createFakeOpenBotRepo()
    const target = join(makeTemp("ob-install-target-"), "open-bot")
    const pathEnv = `${bin}:${process.env.PATH ?? ""}`

    // Fresh clone
    const first = runInstallSh(
      [
        "--dir",
        target,
        "--repo",
        bare,
        "--ref",
        "main",
        "--no-setup",
        "--no-bun-install",
      ],
      { PATH: pathEnv },
    )
    expect(first.code).toBe(0)
    expect(existsSync(join(target, "deploy/compose.yml"))).toBe(true)
    expect(first.stdout).toContain("bun run setup")

    // Upstream commit -> fast-forward update on clean checkout
    writeFileSync(join(work, "VERSION.txt"), "2\n")
    runGit(work, ["add", "VERSION.txt"])
    runGit(work, ["commit", "-m", "second"])
    runGit(work, ["push", "origin", "main"])

    const updated = runInstallSh(
      [
        "--dir",
        target,
        "--repo",
        bare,
        "--ref",
        "main",
        "--no-setup",
        "--no-bun-install",
      ],
      { PATH: pathEnv },
    )
    expect(updated.code).toBe(0)
    expect(readFileSync(join(target, "VERSION.txt"), "utf8")).toBe("2\n")

    // Dirty checkout -> preserved with warning
    writeFileSync(join(target, "VERSION.txt"), "local-edit\n")
    const dirty = runInstallSh(
      [
        "--dir",
        target,
        "--repo",
        bare,
        "--ref",
        "main",
        "--no-setup",
        "--no-bun-install",
      ],
      { PATH: pathEnv },
    )
    expect(dirty.code).toBe(0)
    expect(dirty.stderr).toContain("uncommitted changes")
    expect(readFileSync(join(target, "VERSION.txt"), "utf8")).toBe(
      "local-edit\n",
    )

    // Non-empty non-git directory -> refused
    const occupied = makeTemp("ob-install-occupied-")
    writeFileSync(join(occupied, "keep.txt"), "important\n")
    const blocked = runInstallSh(
      [
        "--dir",
        occupied,
        "--repo",
        bare,
        "--ref",
        "main",
        "--no-setup",
        "--no-bun-install",
      ],
      { PATH: pathEnv },
    )
    expect(blocked.code).toBe(1)
    expect(blocked.stderr).toContain("already exists and is not empty")

    // Unrelated git repository -> refused
    const otherGit = makeTemp("ob-install-other-git-")
    runGit(otherGit, ["init", "-b", "main"])
    const wrongRepo = runInstallSh(
      [
        "--dir",
        otherGit,
        "--repo",
        bare,
        "--ref",
        "main",
        "--no-setup",
        "--no-bun-install",
      ],
      { PATH: pathEnv },
    )
    expect(wrongRepo.code).toBe(1)
    expect(wrongRepo.stderr).toContain("not open-bot")
  })

  test("install.sh checks Bun presence and auto-installs when missing", () => {
    const fakeHome = makeTemp("ob-install-home-")
    const customBunRoot = join(fakeHome, "custom-bun")
    const bin = makeTemp("ob-install-nobun-bin-")
    const { bare } = createFakeOpenBotRepo()

    // Symlink only the non-bun tools install.sh needs (excluding any host bun).
    for (const tool of [
      "bash",
      "cat",
      "chmod",
      "dirname",
      "env",
      "git",
      "grep",
      "ls",
      "mkdir",
      "uname",
    ]) {
      const found = Bun.spawnSync(["which", tool])
        .stdout.toString("utf8")
        .trim()
      if (found) {
        Bun.spawnSync(["ln", "-s", found, join(bin, tool)])
      }
    }
    writeFileSync(
      join(bin, "docker"),
      '#!/usr/bin/env bash\ncase "$1" in compose|info) exit 0 ;; esac\n',
      { mode: 0o755 },
    )
    writeFileSync(join(bin, "unzip"), "#!/usr/bin/env bash\nexit 0\n", {
      mode: 0o755,
    })
    // Mock curl returning a fake Bun installer script that installs a stub bun into $BUN_INSTALL/bin.
    writeFileSync(
      join(bin, "curl"),
      `#!/usr/bin/env bash
cat <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
mkdir -p "\${BUN_INSTALL}/bin"
cat <<'BUN' > "\${BUN_INSTALL}/bin/bun"
#!/usr/bin/env bash
echo "1.5.0-mock"
BUN
chmod +x "\${BUN_INSTALL}/bin/bun"
EOS
`,
      { mode: 0o755 },
    )

    // 1. Missing bun with --no-bun-install -> fails clearly
    const refused = runInstallSh(["--no-setup", "--no-bun-install"], {
      HOME: fakeHome,
      BUN_INSTALL: customBunRoot,
      PATH: bin,
    })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain("Bun is not installed")

    // 2. Missing bun without --no-bun-install -> auto-installs Bun and proceeds
    const target = join(fakeHome, "open-bot")
    const installed = runInstallSh(
      ["--dir", target, "--repo", bare, "--ref", "main", "--no-setup"],
      {
        HOME: fakeHome,
        BUN_INSTALL: customBunRoot,
        PATH: bin,
      },
    )
    expect(installed.code).toBe(0)
    expect(installed.stdout).toContain("Bun not found — installing Bun")
    expect(installed.stdout).toContain("Installed Bun 1.5.0-mock")
    expect(installed.stdout).toContain("export PATH=")
    expect(existsSync(join(customBunRoot, "bin/bun"))).toBe(true)

    // 3. Re-running finds bun in $BUN_INSTALL/bin without re-installing
    const reused = runInstallSh(
      ["--dir", target, "--repo", bare, "--ref", "main", "--no-setup"],
      {
        HOME: fakeHome,
        BUN_INSTALL: customBunRoot,
        PATH: bin,
      },
    )
    expect(reused.code).toBe(0)
    expect(reused.stdout).not.toContain("Bun not found — installing Bun")
    expect(reused.stdout).toContain("bun 1.5.0-mock")

    // 4. Missing Docker fails BEFORE attempting to install Bun (no machine mutation)
    const freshBunRoot = join(fakeHome, "should-not-install-bun")
    const noDockerBin = makeTemp("ob-install-nodocker-")
    for (const tool of ["bash", "dirname", "env", "git", "uname"]) {
      const found = Bun.spawnSync(["which", tool])
        .stdout.toString("utf8")
        .trim()
      if (found) Bun.spawnSync(["ln", "-s", found, join(noDockerBin, tool)])
    }
    const failBeforeBun = runInstallSh(["--no-setup"], {
      HOME: fakeHome,
      BUN_INSTALL: freshBunRoot,
      PATH: noDockerBin,
    })
    expect(failBeforeBun.code).toBe(1)
    expect(failBeforeBun.stdout).toContain("Docker is required")
    expect(existsSync(freshBunRoot)).toBe(false)
  })

  test("install.ps1 preserves Windows PowerShell 5.1 & 7+ safety contracts", () => {
    const ps1 = readFileSync(installPs1, "utf8")
    expect(ps1).toContain("OPEN_BOT_DIR")
    expect(ps1).toContain("OPEN_BOT_REF")
    expect(ps1).toContain("OPEN_BOT_REPO")
    expect(ps1).toContain("OPEN_BOT_QUICK")
    expect(ps1).toContain("OPEN_BOT_NO_SETUP")
    expect(ps1).toContain("BUN_INSTALL")
    expect(ps1).toContain("https://bun.sh/install.ps1")
    expect(ps1).toContain("Set-StrictMode -Off")
    expect(ps1).toContain("Invoke-NativeCapture")
    expect(ps1).toContain("2>$null")
    expect(ps1).toContain("@(Get-ChildItem -Force -Path $TargetDir)")
    expect(ps1).toContain("core.autocrlf=input")
    expect(ps1).toContain('"info", "--format", "{{.OSType}}"')
    expect(ps1).toContain("Switch to Linux containers")
    // Checks Docker before installing Bun
    expect(ps1.indexOf("Get-Command docker")).toBeLessThan(
      ps1.indexOf("if (-not (Test-BunAvailable))"),
    )
    // Must not call bare exit when run via `irm ... | iex` (closes user terminal).
    expect(ps1).toContain("if ($MyInvocation.MyCommand.Path)")
    expect(ps1).toContain("bun run setup")
  })

  test("cross-platform image build, multi-arch Dockerfile, and CRLF frontmatter", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
    expect(pkg.scripts.images).toBe("bun scripts/build-images.ts")

    const dockerfile = readFileSync(join(root, "deploy/Dockerfile"), "utf8")
    expect(dockerfile).toContain("arch=$(dpkg --print-architecture)")
    expect(dockerfile).toContain("amd64|arm64) ;;")
    expect(dockerfile).toContain(
      '*) echo "unsupported architecture: $arch" >&2; exit 1 ;;',
    )
    expect(dockerfile).not.toContain("--platform=linux/amd64")

    const crlf =
      "---\r\nname: demo\r\ndescription: >\r\n  Handles Windows\r\n  CRLF line endings.\r\n---\r\nBody\r\n"
    expect(parseFrontmatter(crlf)).toEqual({
      name: "demo",
      description: "Handles Windows CRLF line endings.",
    })
  })
})
