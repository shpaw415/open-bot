#!/usr/bin/env bun
import { spawn } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import {
  bootstrapPasswordFromLog,
  type ConnectTutorialOptions,
  connectTutorialLines,
  type DeployAnswers,
  dashboardUrl,
  defaultGithubRepo,
  defaultMarketplaceUrl,
  defaultPublishHost,
  defaultPublishPort,
  hasExistingConfig,
  manualCommands,
  maskToken,
  mergeQuickAnswers,
  normalizeOriginUrl,
  normalizePublishHost,
  type ParsedDeployEnv,
  parseDeployEnv,
  parseSetupArgs,
  renderDeployEnv,
  resolvePromptValue,
  type ServiceAnswers,
  stubAiSource,
  validateHosting,
  validatePublish,
  validateServices,
  vikingImage,
} from "./setup-config.ts"

const root = join(import.meta.dir, "..")
const aiPath = join(root, "config/ai.ts")
const envPath = join(root, "deploy/.env")
// A data chunk can carry more than one line (a paste, a scripted driver):
// the remainder waits for the next read instead of being dropped. Declared
// here because top-level `await main()` suspends before later lets run.
let pending = ""
// Wait for the control plane to pass /api/health and emit its first-boot
// bootstrap password before printing the connect tutorial.
const STARTUP_WAIT_MS = 60_000
const STARTUP_POLL_MS = 1_500

await main()

async function main() {
  const args = process.argv.slice(2)
  // Planning is a standalone, read-only operation even on a quick-start host.
  if (
    args.some(
      (arg) => arg === "--scaling-plan" || arg.startsWith("--scaling-plan="),
    )
  ) {
    if (
      args.length !== 2 ||
      args[0] !== "--scaling-plan" ||
      !args[1] ||
      args[1].startsWith("-")
    ) {
      console.error("Use --scaling-plan FILE by itself")
      process.exitCode = 2
      return
    }
    const { PlanError, readScalingPlan } = await import("./scaling-plan.ts")
    try {
      const report = readScalingPlan(args[1])
      console.log(JSON.stringify(report, null, 2))
      if (report.budgetReachedAt) process.exitCode = 3
    } catch (error) {
      console.error(
        error instanceof PlanError
          ? error.message
          : "Cannot read scaling plan (use a regular file up to 64 KiB)",
      )
      process.exitCode = 2
    }
    return
  }
  const flags = parseSetupArgs(args, process.env)
  if (flags.help) {
    printUsage()
    return
  }
  if (flags.conflict) {
    console.error("cannot combine --quick and --custom (choose one)")
    process.exit(2)
  }
  if (flags.unknown.length > 0) {
    console.error(`unknown argument: ${flags.unknown[0]} (try --help)`)
    process.exit(2)
  }

  if (existsSync("/.dockerenv") || process.env.OPEN_BOT_IN_DOCKER === "1") {
    console.error("run setup on the host, not inside the open-bot container")
    process.exit(1)
  }
  if (!flags.quick && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    console.error(
      "setup needs an interactive terminal (or pass --quick / OPEN_BOT_QUICK=1 for local defaults)",
    )
    process.exit(1)
  }

  const tutorialBase: ConnectTutorialOptions = {
    platform: process.platform,
    isSsh: Boolean(process.env.SSH_CONNECTION || process.env.SSH_TTY),
    installDir: process.env.OPEN_BOT_INSTALL_DIR || undefined,
    bunInstalledNow: process.env.OPEN_BOT_BUN_INSTALLED === "1",
  }

  console.log(
    [
      "",
      "open-bot setup",
      "--------------",
      "Self-hosted AI assistant with its own Linux desktop.",
      "Re-running is safe: saved settings are preserved and hand-edited",
      "lines in deploy/.env stay intact.",
      "",
    ].join("\n"),
  )

  step(1, 4, "Prerequisites", "checking bun, docker, compose and daemon")
  if (process.env.OPEN_BOT_PREREQS_OK === "1") {
    console.log("  ok (verified by installer)")
  } else {
    const prereqProblem = await checkPrerequisites()
    if (prereqProblem) {
      for (const line of prereqProblem) console.log(`  ${line}`)
      process.exit(1)
    }
    console.log("  ok: bun, docker, compose, daemon")
  }

  const env = loadDeployEnv()
  const existing = hasExistingConfig(env)
  const preferredPort = env.answers.publishPort ?? defaultPublishPort
  const portProbe = existing
    ? { port: preferredPort, busy: false }
    : await pickFreeLocalPort(preferredPort)
  const existingPreview = existing
    ? mergeQuickAnswers(env.answers, preferredPort)
    : null

  const useQuick = await chooseQuickMode(
    flags,
    existing,
    existingPreview ? dashboardUrl(existingPreview) : null,
    portProbe.port,
  )

  let answers: DeployAnswers
  if (useQuick) {
    answers = mergeQuickAnswers(env.answers, portProbe.port)
    step(
      2,
      4,
      existing ? "Saved configuration" : "Local quick start",
      dashboardUrl(answers),
    )
    if (!existing && portProbe.busy) {
      console.log(
        `  warning: ports ${preferredPort}-${preferredPort + 19} appear busy — attempting ${portProbe.port} anyway`,
      )
    } else if (!existing && portProbe.port !== preferredPort) {
      console.log(
        `  note: port ${preferredPort} is already in use — using ${portProbe.port} instead`,
      )
    }
    console.log(
      existing
        ? "  Keeping your existing deploy/.env settings."
        : "  Using local loopback defaults (re-run with --custom anytime for HTTPS, marketplace, or GitHub).",
    )
  } else {
    step(2, 4, "Configuration", "address and optional integrations")
    console.log(
      "  The host is the IPv4 address the dashboard binds to. 127.0.0.1 keeps it",
    )
    console.log(
      "  local to this computer; 0.0.0.0 or a LAN IP lets other devices reach it.",
    )
    const hints = ipv4Hosts()
    if (hints.length > 0)
      console.log(`  this machine's IPv4 addresses: ${hints.join(", ")}`)
    const publish = await collectPublish({
      ...env.answers,
      publishPort: env.answers.publishPort ?? portProbe.port,
    })
    const services = await collectServices(publish.publicUrl, env.answers)
    answers = { ...publish, ...services }
  }

  const issues = validateHosting(answers, answers.publicUrl)
  if (issues.length) throw Error(issues.join("\n"))
  step(3, 4, "Review & write config", "saving deploy/.env")
  printReview(answers)
  if (!useQuick) {
    if (!(await confirm("  Write deploy/.env?", true))) {
      console.log("aborted; nothing written")
      return
    }
  }
  mkdirSync(join(root, "deploy"), { recursive: true })
  // Pre-create bind sources even for a quick start. Otherwise Docker creates
  // root-owned directories with permissions unsuited to trusted sockets.
  const hostingDir = join(root, "deploy", "hosting")
  mkdirSync(hostingDir, { recursive: true })
  for (const name of ["sockets", "certificates"])
    mkdirSync(join(hostingDir, name), { recursive: true, mode: 0o700 })
  if (answers.hosting) {
    // A first-run wizard has no workspace dependencies. Only hosting
    // needs the public suffix database before writing the configuration.
    try {
      Bun.resolveSync("tldts", join(root, "apps", "control"))
    } catch {
      if (
        (await runInherit("bun", [
          "install",
          "--ignore-scripts",
          "--frozen-lockfile",
        ])) !== 0
      )
        throw Error(
          "Install the workspace dependencies to validate the hosting domain",
        )
    }
    const { signInHosts, validatePlatform } = await import(
      "../apps/control/src/sites/platform"
    )
    validatePlatform(
      answers.hostingDomain,
      answers.publicUrl,
      answers.pagesOrigin,
      signInHosts(answers.signInSites),
    )
    const sockets = lstatSync(join(hostingDir, "sockets"))
    if (!sockets.isDirectory() || (sockets.mode & 0o027) !== 0)
      throw Error(
        "Restrict deploy/hosting/sockets to the trusted proxy group (mode 2750). See docs/standalone-sites.md",
      )
    const leaf = join(root, "deploy", "hosting", "certificates", "platform.pem")
    if (!existsSync(leaf))
      throw Error(
        `Export the public wildcard leaf to ${leaf} before enabling hosting. See docs/standalone-sites.md`,
      )
  }
  writeFileSync(envPath, renderDeployEnv(answers, env.others), { mode: 0o600 })
  console.log(`  wrote ${envPath}`)
  ensureStubAiConfig()

  step(
    4,
    4,
    "Build & start",
    "install dependencies, build images, pull OpenViking, start Compose",
  )
  console.log(
    "  First run downloads base images and builds the Linux desktop (~3-8 min",
  )
  console.log(
    "  depending on your connection and CPU). Later runs reuse Docker cache.",
  )
  const start =
    useQuick || (await confirm("  Build images and start open-bot now?", true))
  if (!start) {
    console.log("\nWhen you are ready, run:")
    if (tutorialBase.installDir) {
      console.log(
        process.platform === "win32"
          ? `  Set-Location "${tutorialBase.installDir}"`
          : `  cd "${tutorialBase.installDir}"`,
      )
    }
    for (const command of manualCommands()) console.log(`  ${command}`)
    printConnectTutorial(answers, null, {
      ...tutorialBase,
      started: false,
      healthy: false,
      existingAccount: existing,
    })
    return
  }

  const bootStartedIso = new Date().toISOString()
  const commands: { label: string; command: string; args: string[] }[] = [
    {
      label: "Installing workspace dependencies",
      command: "bun",
      args: ["install"],
    },
    {
      label: "Building desktop & sandbox Docker images",
      command: "bun",
      args: ["run", "images"],
    },
    {
      label: "Pulling OpenViking memory image",
      command: "docker",
      args: ["pull", vikingImage],
    },
    {
      label: "Building & starting control plane",
      command: "docker",
      args: [
        "compose",
        "--env-file",
        "deploy/.env",
        "-f",
        "deploy/compose.yml",
        "up",
        "--build",
        "-d",
      ],
    },
  ]
  for (const [i, item] of commands.entries()) {
    console.log(`\n  [${i + 1}/${commands.length}] ${item.label}`)
    console.log(`  > ${item.command} ${item.args.join(" ")}`)
    const code = await runInherit(item.command, item.args)
    if (code !== 0) {
      const rerunCmd = tutorialBase.installDir
        ? process.platform === "win32"
          ? `Set-Location "${tutorialBase.installDir}"; bun run setup`
          : `cd "${tutorialBase.installDir}" && bun run setup`
        : "bun run setup"
      console.log(
        "\nThe stack did not come up — fix the error above and re-run:",
      )
      console.log(`  ${rerunCmd}`)
      console.log("Your settings in deploy/.env are already saved.")
      if (tutorialBase.bunInstalledNow) {
        console.log(
          process.platform === "win32"
            ? "Note: open a new PowerShell window first so `bun` is on your PATH."
            : 'Note: open a new terminal (or run `export PATH="$HOME/.bun/bin:$PATH"`) first so `bun` is on your PATH.',
        )
      }
      process.exit(code)
    }
  }

  console.log(
    "\n  Containers started — waiting for the dashboard to respond...",
  )
  const startup = await waitForStartup(answers, bootStartedIso, existing)
  if (startup.healthy) {
    console.log(`  dashboard is responding at ${dashboardUrl(answers)}`)
  } else {
    console.log(
      "  warning: control plane is still starting — give it a few seconds and refresh,",
    )
    console.log("  or inspect logs with `docker logs open-bot`.")
  }
  printConnectTutorial(answers, startup.password, {
    ...tutorialBase,
    started: true,
    healthy: startup.healthy,
    existingAccount: startup.existingAccount,
  })
}

function ensureStubAiConfig() {
  if (existsSync(aiPath)) {
    const stats = statSync(aiPath)
    if (stats.isDirectory()) {
      try {
        rmdirSync(aiPath)
        console.log(
          "  note: removed empty config/ai.ts directory left by an earlier Docker mount",
        )
      } catch {
        console.error(
          `error: ${aiPath} is a non-empty directory (expected a file). Remove it and re-run setup.`,
        )
        process.exit(1)
      }
    } else {
      return
    }
  }
  mkdirSync(join(root, "config"), { recursive: true })
  writeFileSync(aiPath, stubAiSource(), { mode: 0o600 })
  console.log(`  wrote ${aiPath}`)
}

function printUsage() {
  console.log(
    [
      "Usage: bun run setup [-- --quick | --custom | --scaling-plan FILE]",
      "  --scaling-plan FILE   Preview capacity and monthly costs without changing setup",
      "                        See deploy/scaling.example.json. Exit 3 at or above budget.",
      "",
      "Options:",
      "  --quick, -y   Zero-prompt local start (or keep saved deploy/.env) and start Compose",
      "  --custom      Walk through all address, marketplace, GitHub, and advanced settings",
      "  -h, --help    Show this help",
      "",
      "Environment:",
      "  OPEN_BOT_QUICK=1   Same as --quick (ignored when --custom is passed)",
    ].join("\n"),
  )
}

function step(n: number, total: number, title: string, detail: string) {
  console.log(`\n[${n}/${total}] ${title} — ${detail}`)
}

async function chooseQuickMode(
  flags: { quick: boolean; custom: boolean },
  existing: boolean,
  existingUrl: string | null,
  freePort: number,
): Promise<boolean> {
  if (flags.quick) return true
  if (flags.custom) return false
  if (existing) {
    console.log("\n  Found existing deploy/.env. What would you like to do?")
    console.log(
      `    1. Keep saved settings (${existingUrl}) and build/start now (recommended)`,
    )
    console.log(
      "    2. Edit settings (address, HTTPS, marketplace, GitHub, advanced)",
    )
  } else {
    console.log("\n  How would you like to set up open-bot?")
    console.log(
      `    1. Local quick start  — http://127.0.0.1:${freePort}, starts immediately (recommended)`,
    )
    console.log(
      "    2. Custom / server    — HTTPS reverse proxy, marketplace, GitHub, advanced options",
    )
  }
  while (true) {
    const answer = (await readLine("  Choose [1/2] (default 1): "))
      .trim()
      .toLowerCase()
    if (
      answer === "" ||
      answer === "1" ||
      answer === "local" ||
      answer === "quick" ||
      answer === "keep"
    )
      return true
    if (
      answer === "2" ||
      answer === "custom" ||
      answer === "server" ||
      answer === "edit"
    )
      return false
    console.log("  enter 1 or 2")
  }
}

async function currentOpenBotPort(): Promise<number | null> {
  const out = await runCapture("docker", ["port", "open-bot", "8787/tcp"])
  if (!out) return null
  const match = out.match(/:(\d+)\s*$/)
  return match ? Number(match[1]) : null
}

function canBindPort(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.unref()
    server.once("error", () => resolve(false))
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolve(true))
    })
  })
}

async function pickFreeLocalPort(
  preferred: number,
): Promise<{ port: number; busy: boolean }> {
  const runningPort = await currentOpenBotPort()
  if (runningPort === preferred) return { port: preferred, busy: false }
  for (let port = preferred; port < preferred + 20 && port <= 65535; port++) {
    if (await canBindPort(defaultPublishHost, port)) {
      return { port, busy: false }
    }
  }
  return { port: preferred, busy: true }
}

async function waitForStartup(
  answers: DeployAnswers,
  bootStartedIso: string,
  existing: boolean,
): Promise<{
  healthy: boolean
  password: string | null
  existingAccount: boolean
}> {
  const healthHost =
    answers.publishHost === "0.0.0.0" ? "127.0.0.1" : answers.publishHost
  const healthUrl = `http://${healthHost}:${answers.publishPort}/api/health`
  const startedAt = Date.now()
  const deadline = startedAt + STARTUP_WAIT_MS
  let healthy = false
  let password: string | null = null

  while (Date.now() < deadline) {
    if (!healthy) {
      try {
        const res = await fetch(healthUrl, {
          signal: AbortSignal.timeout(2_500),
        })
        if (res.ok) healthy = true
      } catch {
        // Still booting
      }
    }
    if (!password) {
      const freshLogs = await runCapture("docker", [
        "logs",
        "--since",
        bootStartedIso,
        "open-bot",
      ])
      if (freshLogs) password = bootstrapPasswordFromLog(freshLogs)
      if (!password && !existing) {
        const allLogs = await runCapture("docker", ["logs", "open-bot"])
        if (allLogs) password = bootstrapPasswordFromLog(allLogs)
      }
    }
    if (healthy && password) {
      return { healthy: true, password, existingAccount: false }
    }
    // Once healthy, give the log buffer a short window to flush any bootstrap
    // line; if none arrives, the database already had an admin account.
    if (healthy && Date.now() - startedAt > 5_000) {
      return { healthy: true, password: null, existingAccount: true }
    }
    await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_MS))
  }
  return { healthy, password, existingAccount: false }
}

function printReview(answers: DeployAnswers) {
  const rows: [string, string][] = [
    ["dashboard url", dashboardUrl(answers)],
    ["public url", answers.publicUrl || "none (local HTTP only)"],
    [
      "marketplace",
      answers.marketplaceUrl
        ? `${answers.marketplaceUrl} (token ${maskToken(answers.marketplaceToken)})`
        : "off (local plugin installs still work)",
    ],
    [
      "github token",
      answers.githubToken
        ? `set (issues go to ${answers.githubRepo})`
        : "none (optional)",
    ],
    [
      "secure cookies",
      answers.cookieSecure
        ? "on (https origins only)"
        : "off (plain HTTP works)",
    ],
  ]
  if (answers.hosting)
    rows.push(["hosting", `${answers.hostingDomain} · local proxy sockets`])
  if (answers.desktopMode) rows.push(["Desktop Mode", "enabled at /desk"])
  if (answers.workers)
    rows.push([
      "Worker supervisor",
      "requested (requires OPEN_BOT_WORKER_IMAGE, routes stay closed)",
    ])
  if (answers.pagesOrigin) rows.push(["pages origin", answers.pagesOrigin])
  if (answers.pluginRuntimes)
    rows.push(["plugin runtimes", "set (desktop runtime registry)"])
  if (answers.signInSites)
    rows.push(["sign-in sites", "set (reviewed sign-in adapters)"])

  console.log("  summary")
  for (const [label, value] of rows)
    console.log(`    ${label.padEnd(15)} ${value}`)
  console.log(
    "  OpenViking models and chat providers are set in the web UI after startup.",
  )
}

function printConnectTutorial(
  answers: DeployAnswers,
  bootstrapPassword?: string | null,
  options?: ConnectTutorialOptions,
) {
  for (const line of connectTutorialLines(answers, bootstrapPassword, options))
    console.log(line)
}

function runCommandResult(command: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (resolve) => {
      const child = spawn(command, args, {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 8_000,
      })
      let stdout = ""
      let stderr = ""
      child.stdout?.on("data", (chunk) => {
        stdout += chunk
      })
      child.stderr?.on("data", (chunk) => {
        stderr += chunk
      })
      child.on("error", () => resolve({ code: 127, stdout, stderr }))
      child.on("exit", (code) => resolve({ code: code ?? 1, stdout, stderr }))
    },
  )
}

// Captures stdout+stderr with a hard timeout; null when the command could
// not run at all (docker missing, no such container yet).
async function runCapture(command: string, args: string[]) {
  const res = await runCommandResult(command, args)
  const combined = `${res.stdout}${res.stderr}`
  return combined === "" ? null : combined
}

async function checkPrerequisites(): Promise<string[] | null> {
  if ((await runCommandResult("bun", ["--version"])).code !== 0) {
    return ["missing bun — install it from https://bun.sh and re-run."]
  }
  if ((await runCommandResult("docker", ["--version"])).code !== 0) {
    if (process.platform === "darwin") {
      return [
        "missing docker — install Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/",
      ]
    }
    if (process.platform === "win32") {
      return [
        "missing docker — install Docker Desktop (WSL 2): https://docs.docker.com/desktop/setup/install/windows-install/",
      ]
    }
    return [
      "missing docker — install Docker Engine: https://docs.docker.com/engine/install/",
    ]
  }
  if ((await runCommandResult("docker", ["compose", "version"])).code !== 0) {
    return [
      "missing Docker Compose v2 — install the Compose plugin or update Docker Desktop.",
    ]
  }
  const info = await runCommandResult("docker", [
    "info",
    "--format",
    "{{.OSType}}",
  ])
  if (info.code !== 0) {
    const err = `${info.stdout}\n${info.stderr}`
    if (/permission denied/i.test(err)) {
      const user = process.env.USER || "$USER"
      return [
        "cannot access /var/run/docker.sock (permission denied).",
        `Run: sudo usermod -aG docker "${user}"`,
        "Then log out and back in (or run `newgrp docker`) and re-run `bun run setup`.",
      ]
    }
    if (process.platform === "darwin") {
      return [
        "Docker daemon is not running — start Docker Desktop (`open -a Docker`), wait until ready, then re-run.",
      ]
    }
    if (process.platform === "win32") {
      return [
        "Docker daemon is not running — start Docker Desktop, wait until ready, then re-run.",
      ]
    }
    return [
      "Docker daemon is not running — start it (e.g. `sudo systemctl start docker`) and re-run.",
    ]
  }
  const osType = info.stdout.trim()
  if (process.platform === "win32" && osType && osType !== "linux") {
    return [
      `Docker Desktop is in '${osType}' container mode, but open-bot requires Linux containers.`,
      "Right-click the Docker tray icon → 'Switch to Linux containers...', then re-run.",
    ]
  }
  return null
}

function loadDeployEnv(): ParsedDeployEnv {
  return parseDeployEnv(readText(envPath) ?? "")
}

async function collectPublish(
  saved: Partial<DeployAnswers>,
  answered: Partial<DeployAnswers> = {},
): Promise<PublishAnswersShape> {
  const rawHost = await ask(
    "Host IPv4 (127.0.0.1 = local only; 0.0.0.0 = all interfaces; or a LAN IP)",
    answered.publishHost ?? saved.publishHost ?? defaultPublishHost,
  )
  const publishHost = normalizePublishHost(rawHost)
  if (rawHost.trim().toLowerCase() === "localhost") {
    console.log(
      "  note: using 127.0.0.1 for localhost (Docker Compose requires an IPv4 address)",
    )
  }
  const publishPort = await askInt(
    "Port (TCP port published on the host)",
    answered.publishPort ?? saved.publishPort ?? defaultPublishPort,
    1,
    65535,
  )
  console.log(
    "  Public URL is the https origin users open behind a reverse proxy",
  )
  console.log("  (e.g. https://bot.example.com). Leave empty for local HTTP.")
  const publicUrl = normalizeOriginUrl(
    await ask("Public URL", answered.publicUrl ?? saved.publicUrl ?? ""),
  )
  const next = { publishHost, publishPort, publicUrl }
  const errors = validatePublish(next)
  if (errors.length === 0) return next
  for (const error of errors) console.log(`  error: ${error}`)
  return collectPublish(saved, { ...answered, ...next })
}

type PublishAnswersShape = {
  publishHost: string
  publishPort: number
  publicUrl: string
}

async function collectServices(
  publicUrl: string,
  saved: Partial<DeployAnswers>,
  answered: Partial<DeployAnswers> = {},
): Promise<ServiceAnswers> {
  let marketplaceUrl = answered.marketplaceUrl ?? saved.marketplaceUrl ?? ""
  let marketplaceToken =
    answered.marketplaceToken ?? saved.marketplaceToken ?? ""
  const hasMarketplace = marketplaceUrl !== "" || marketplaceToken !== ""
  const configureMarketplace = await confirm(
    "\n  Connect to a plugin marketplace? (needs an instance token; local installs work without it)",
    hasMarketplace,
  )
  if (configureMarketplace) {
    marketplaceUrl = normalizeOriginUrl(
      await ask(
        "Marketplace URL (Enter keeps, - disables)",
        marketplaceUrl || defaultMarketplaceUrl,
      ),
    )
    marketplaceToken = await askSecret(
      "Marketplace token (paste yours, Enter keeps, - clears)",
      marketplaceToken,
    )
    if (marketplaceUrl !== "" && marketplaceToken !== "") {
      await checkMarketplace(marketplaceUrl, marketplaceToken)
    }
  } else {
    marketplaceUrl = ""
    marketplaceToken = ""
  }

  let githubToken = answered.githubToken ?? saved.githubToken ?? ""
  let githubRepo = answered.githubRepo ?? saved.githubRepo ?? defaultGithubRepo
  const hasGithub =
    githubToken !== "" ||
    (githubRepo !== "" && githubRepo !== defaultGithubRepo)
  const configureGithub = await confirm(
    "  Configure GitHub token for desktop agents' git/gh identity?",
    hasGithub,
  )
  if (configureGithub) {
    githubToken = await askSecret(
      "GitHub token (paste yours, Enter keeps, - clears)",
      githubToken,
    )
    githubRepo = await ask(
      "GitHub repo plugin issues file to (owner/repo)",
      githubRepo || defaultGithubRepo,
    )
  } else {
    githubToken = ""
    githubRepo = defaultGithubRepo
  }

  let pagesOrigin = answered.pagesOrigin ?? saved.pagesOrigin ?? ""
  let pluginRuntimes = answered.pluginRuntimes ?? saved.pluginRuntimes ?? ""
  let signInSites = answered.signInSites ?? saved.signInSites ?? ""
  let desktopMode = answered.desktopMode ?? saved.desktopMode ?? false
  let workers = answered.workers ?? saved.workers ?? false
  let durableObjects = answered.durableObjects ?? saved.durableObjects ?? false
  let webSockets = answered.webSockets ?? saved.webSockets ?? false
  let hosting = answered.hosting ?? saved.hosting ?? false
  let hostingDomain = answered.hostingDomain ?? saved.hostingDomain ?? ""
  const hasAdvanced =
    hosting ||
    desktopMode ||
    workers ||
    pagesOrigin !== "" ||
    pluginRuntimes !== "" ||
    signInSites !== ""
  const configureAdvanced = await confirm(
    "  Configure advanced options (Desktop Mode, Workers, Hosting, Pages origin, plugin runtimes, sign-in adapters)?",
    hasAdvanced,
  )
  if (configureAdvanced) {
    desktopMode = await confirm(
      "  Enable the optional Desktop Mode at /desk?",
      desktopMode,
    )
    console.log(
      "  Set OPEN_BOT_WORKER_IMAGE separately to check the runner on startup. Production routes stay closed.",
    )
    workers = await confirm("  Check Worker readiness on startup?", workers)
    durableObjects =
      workers &&
      (await confirm(
        "  Request Durable Objects when available?",
        durableObjects,
      ))
    webSockets =
      durableObjects &&
      (await confirm("  Request Worker WebSockets when available?", webSockets))
    console.log(
      "  Pages origin is an optional https origin serving plugin app-tab frames.",
    )
    pagesOrigin = normalizeOriginUrl(await ask("Pages origin", pagesOrigin))
    console.log(
      "  Hosting requires a separate registrable domain, a local TLS proxy and deploy/hosting/certificates/platform.pem. See docs/standalone-sites.md.",
    )
    hosting = await confirm("  Enable standalone website hosting?", hosting)
    if (hosting)
      hostingDomain = (await ask("Hosting domain", hostingDomain))
        .trim()
        .toLowerCase()
    console.log(
      '  Desktop runtimes: JSON like {"name":{"protocol":"cli","argv":["/opt/tool"]}}.',
    )
    pluginRuntimes = await ask("Plugin runtimes (Enter skips)", pluginRuntimes)
    console.log("  Sign-in sites: JSON array of reviewed HTML form adapters.")
    signInSites = await ask("Sign-in sites (Enter skips)", signInSites)
  } else {
    desktopMode = false
    hosting = false
    workers = false
    durableObjects = false
    webSockets = false
    pagesOrigin = ""
    pluginRuntimes = ""
    signInSites = ""
  }

  const secureDefault = publicUrl.startsWith("https://")
  console.log(
    secureDefault
      ? "  Secure-only session cookies suit an https public URL."
      : "  Plain HTTP origins need Secure-only cookies off or logins will not stick.",
  )
  const cookieSecure = await confirm(
    "  Secure-only session cookies?",
    secureDefault,
  )

  const next = {
    marketplaceUrl,
    marketplaceToken,
    githubToken,
    githubRepo,
    pagesOrigin,
    pluginRuntimes,
    signInSites,
    desktopMode,
    workers,
    durableObjects,
    webSockets,
    hosting,
    hostingDomain,
    cookieSecure,
  }
  const errors = [
    ...validateServices(next),
    ...validateHosting(next, publicUrl),
  ]
  if (errors.length === 0) return next
  for (const error of errors) console.log(`  error: ${error}`)
  return collectServices(publicUrl, saved, { ...answered, ...next })
}

// Best-effort proof the marketplace answers before it is written to .env:
// a wrong URL or token would otherwise surface only as catalogue and paid
// install failures after bring-up.
async function checkMarketplace(url: string, token: string) {
  let response: Response
  try {
    response = await fetch(`${url.replace(/\/$/, "")}/api/plugins?limit=1`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(4_000),
    })
  } catch {
    console.log("  could not reach the marketplace — continuing anyway")
    return
  }
  if (response.ok) console.log("  marketplace answered ok")
  else
    console.log(
      `  warning: marketplace answered HTTP ${response.status} — check the URL and token, continuing anyway`,
    )
}

function runInherit(command: string, args: string[]) {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: "inherit" })
    child.on("error", reject)
    child.on("exit", (code) => resolve(code ?? 1))
  })
}

function ipv4Hosts() {
  const found: string[] = []
  for (const rows of Object.values(networkInterfaces())) {
    for (const row of rows ?? []) {
      if (row.family === "IPv4" && !row.internal) found.push(row.address)
    }
  }
  return found
}

function readText(path: string) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

// "-" clears a saved or default value to empty (both plain and secret prompts,
// so the marketplace URL/token pair and saved tokens can be turned off cleanly).
async function ask(label: string, current: string) {
  const shown = current === "" ? "" : ` [${current}]`
  return resolvePromptValue(await readLine(`  ${label}${shown}: `), current)
}

// Secret input: keystrokes echo as *, the stored value never reprints. The
// shown default is the saved token's tail so re-running setup can keep it
// without exposing it; "-" clears a saved value to empty.
async function askSecret(label: string, current: string) {
  const shown = current === "" ? " [empty]" : ` […${maskToken(current)}]`
  return resolvePromptValue(
    await readLineHidden(`  ${label}${shown}: `),
    current,
  )
}

async function askInt(
  label: string,
  current: number,
  min: number,
  max: number,
) {
  while (true) {
    const answer = (await readLine(`  ${label} [${current}]: `)).trim()
    if (answer === "") return current
    const value = Number(answer)
    if (Number.isInteger(value) && value >= min && value <= max) return value
    console.log(`  enter an integer from ${min} to ${max}`)
  }
}

async function confirm(label: string, fallback: boolean): Promise<boolean> {
  const hint = fallback ? "Y/n" : "y/N"
  const answer = (await readLine(`${label} [${hint}] `)).trim().toLowerCase()
  if (answer === "") return fallback
  if (answer === "y" || answer === "yes") return true
  if (answer === "n" || answer === "no") return false
  console.log("  enter y or n")
  return confirm(label, fallback)
}

function readLine(prompt: string) {
  return readLineRaw(prompt, false)
}

function readLineHidden(prompt: string) {
  return readLineRaw(prompt, true)
}

function readLineRaw(prompt: string, hidden: boolean) {
  return new Promise<string>((resolve) => {
    const stdin = process.stdin
    const stdout = process.stdout
    stdout.write(prompt)
    const rawCapable = typeof stdin.setRawMode === "function"
    if (rawCapable) stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    let value = ""
    const cleanup = () => {
      stdin.off("data", onData)
      stdin.off("end", onEnd)
      if (rawCapable) stdin.setRawMode(false)
      stdin.pause()
    }
    const onEnd = () => {
      cleanup()
      stdout.write("\n")
      process.exit(130)
    }
    const onData = (text: string) => {
      if (text.includes("\u0003") || text.includes("\u0004")) {
        cleanup()
        stdout.write("\n")
        process.exit(130)
      }
      let rest = pending + text
      pending = ""
      while (rest.length > 0) {
        // Strip ANSI CSI / bracketed-paste escape sequences without dropping
        // the pasted characters that follow them.
        if (rest.startsWith("\u001b")) {
          const afterEsc = rest.slice(1)
          const csi = /^\[[0-9;?]*[ -/]*[@-~]/.exec(afterEsc)
          if (csi) {
            rest = afterEsc.slice(csi[0].length)
            continue
          }
          const ss3 = /^O./.exec(afterEsc)
          if (ss3) {
            rest = afterEsc.slice(ss3[0].length)
            continue
          }
          rest = afterEsc
          continue
        }
        let newlineLength = 0
        if (rest.startsWith("\r\n")) newlineLength = 2
        else if (rest.startsWith("\n") || rest.startsWith("\r"))
          newlineLength = 1
        if (newlineLength > 0) {
          pending = rest.slice(newlineLength)
          cleanup()
          stdout.write("\n")
          resolve(value)
          return
        }
        if (rest.startsWith("\u007f") || rest.startsWith("\b")) {
          if (value.length > 0) {
            value = [...value].slice(0, -1).join("")
            stdout.write("\b \b")
          }
          rest = rest.slice(1)
          continue
        }
        const char = [...rest][0] ?? ""
        if (char < " ") {
          rest = rest.slice(char.length || 1)
          continue
        }
        value += char
        stdout.write(hidden ? "*" : char)
        rest = rest.slice(char.length)
      }
    }
    stdin.on("data", onData)
    stdin.once("end", onEnd)
    // A line left over from the previous read must answer this prompt even
    // when no new bytes ever arrive (all input was already delivered).
    if (pending !== "") onData("")
  })
}
