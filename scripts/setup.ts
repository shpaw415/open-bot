#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import {
  bootstrapPasswordFromLog,
  connectTutorialLines,
  type DeployAnswers,
  dashboardUrl,
  defaultGithubRepo,
  defaultMarketplaceUrl,
  defaultPublishHost,
  defaultPublishPort,
  manualCommands,
  type ParsedDeployEnv,
  parseDeployEnv,
  renderDeployEnv,
  stubAiSource,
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
// The bootstrap password exists only in the control plane's first startup
// logs, printed once on an empty database. Poll briefly so a fresh install
// that is still booting is covered; a re-run finds the old line at once.
const BOOTSTRAP_LOG_WAIT_MS = 30_000
const BOOTSTRAP_LOG_POLL_MS = 2_000

await main()

async function main() {
  if (existsSync("/.dockerenv") || process.env.OPEN_BOT_IN_DOCKER === "1") {
    console.error("run setup on the host, not inside the open-bot container")
    process.exit(1)
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("setup needs an interactive terminal")
    process.exit(1)
  }

  console.log(
    [
      "",
      "open-bot setup",
      "──────────────",
      "This wizard installs open-bot, the self-hosted AI workstation.",
      "It asks a few questions, writes deploy/.env, builds the Docker",
      "images and starts the stack. Five steps:",
      "",
      "  1. prerequisites   bun, docker, compose, running daemon",
      "  2. address         where your browser reaches the dashboard",
      "  3. services        marketplace, GitHub identity, plugin frames",
      "  4. review          a plain-language summary, then write deploy/.env",
      "  5. bring up        install, build, pull, compose up",
      "",
      "Re-running is safe: previous answers come back pre-filled and",
      "hand-edited lines in deploy/.env survive the rewrite.",
      "",
    ].join("\n"),
  )

  step(1, "Prerequisites", "checking bun, docker, compose and a running daemon")
  const missing = await missingTools()
  if (missing.length > 0) {
    for (const label of missing) console.log(`  missing ${label}`)
    console.log(
      "install the missing tools, start Docker, then re-run bun run setup",
    )
    process.exit(1)
  }
  console.log("  bun, docker, compose, daemon ok")

  const env = loadDeployEnv()
  step(
    2,
    "Address",
    "where the dashboard will be reachable — everything else keeps this default",
  )
  console.log(
    "  The host is the address the dashboard is published on. 127.0.0.1 means",
  )
  console.log(
    "  only this computer can open it; a LAN IP or hostname lets others in.",
  )
  const hints = ipv4Hosts()
  if (hints.length > 0)
    console.log(`  this machine's addresses: ${hints.join(", ")}`)
  const publish = await collectPublish(env.answers)
  step(
    3,
    "Services",
    "optional extras — pressing Enter keeps the defaults shown",
  )
  const services = await collectServices(publish.publicUrl, env.answers)
  const answers: DeployAnswers = { ...publish, ...services }

  step(
    4,
    "Review",
    "check the summary below, then the wizard writes deploy/.env",
  )
  printReview(answers)
  console.log(
    "  OpenViking models and chat providers are set in the web UI after startup.",
  )
  if (!(await confirm("  Write deploy/.env?", true))) {
    console.log("aborted; nothing written")
    return
  }
  mkdirSync(join(root, "deploy"), { recursive: true })
  writeFileSync(envPath, renderDeployEnv(answers, env.others), { mode: 0o600 })
  console.log(`  wrote ${envPath}`)
  if (!existsSync(aiPath)) {
    mkdirSync(join(root, "config"), { recursive: true })
    writeFileSync(aiPath, stubAiSource(), { mode: 0o600 })
    console.log(`  wrote ${aiPath}`)
  }

  step(
    5,
    "Bring up",
    "install dependencies, build images, pull OpenViking, start Compose",
  )
  console.log(
    "  This runs four commands and can take several minutes (image builds",
  )
  console.log(
    "  and a container pull). Declining prints them so you can run them later.",
  )
  const start = await confirm(
    "  Install, build images, pull OpenViking, and start Compose?",
    true,
  )
  if (!start) {
    console.log("\nwhen you are ready, run:")
    for (const command of manualCommands()) console.log(`  ${command}`)
    console.log("\nThen connect:")
    printConnectTutorial(answers)
    return
  }
  const commands: [string, string[]][] = [
    ["bun", ["install"]],
    ["bun", ["run", "images"]],
    ["docker", ["pull", vikingImage]],
    [
      "docker",
      [
        "compose",
        "--env-file",
        "deploy/.env",
        "-f",
        "deploy/compose.yml",
        "up",
        "--build",
        "-d",
      ],
    ],
  ]
  for (const [command, args] of commands) {
    console.log(`\n> ${command} ${args.join(" ")}`)
    const code = await runInherit(command, args)
    if (code !== 0) {
      console.log(
        "\nthe stack did not come up — fix the error above and re-run",
      )
      console.log(
        "bun run setup (answers are kept) or the failing command alone.",
      )
      process.exit(code)
    }
  }
  console.log("\nthe stack is up — containers run in the background")
  console.log(
    "reading the generated admin password from the first startup logs…",
  )
  printConnectTutorial(answers, await fetchBootstrapPassword())
}

function step(n: number, title: string, detail: string) {
  console.log(`\n${n}/5 ${title} — ${detail}`)
}

async function fetchBootstrapPassword(): Promise<string | null> {
  const deadline = Date.now() + BOOTSTRAP_LOG_WAIT_MS
  while (Date.now() < deadline) {
    const output = await runCapture("docker", ["logs", "open-bot"])
    if (output) {
      const password = bootstrapPasswordFromLog(output)
      if (password) return password
    }
    await new Promise((resolve) => setTimeout(resolve, BOOTSTRAP_LOG_POLL_MS))
  }
  return null
}

function printReview(answers: DeployAnswers) {
  const rows: [string, string][] = [
    ["dashboard url", dashboardUrl(answers)],
    ["public url", answers.publicUrl || "none (local HTTP only)"],
    [
      "marketplace",
      answers.marketplaceUrl
        ? `${answers.marketplaceUrl} (token …${answers.marketplaceToken.slice(-4)})`
        : "off (no plugin catalogue, installs, or paid plugins)",
    ],
    [
      "github token",
      answers.githubToken
        ? `set (issues go to ${answers.githubRepo})`
        : "none (desktop agents get no gh/git identity)",
    ],
    [
      "pages origin",
      answers.pagesOrigin || "none (app-tab frames run sandboxed)",
    ],
    [
      "plugin runtimes",
      answers.pluginRuntimes === ""
        ? "none (plugins use built-in providers)"
        : "set (desktop runtime registry)",
    ],
    [
      "sign-in sites",
      answers.signInSites === ""
        ? "none (no private sign-in form adapters)"
        : "set (reviewed sign-in adapters)",
    ],
    [
      "secure cookies",
      answers.cookieSecure
        ? "on (https origins only)"
        : "off (plain HTTP works)",
    ],
  ]
  console.log("  summary")
  for (const [label, value] of rows)
    console.log(`    ${label.padEnd(15)} ${value}`)
}

function printConnectTutorial(
  answers: DeployAnswers,
  bootstrapPassword?: string | null,
) {
  for (const line of connectTutorialLines(answers, bootstrapPassword))
    console.log(line)
}

// Captures stdout+stderr with a hard timeout; null when the command could
// not run at all (docker missing, no such container yet).
function runCapture(command: string, args: string[]) {
  return new Promise<string | null>((resolve) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 8_000,
    })
    let out = ""
    child.stdout?.on("data", (chunk) => {
      out += chunk
    })
    child.stderr?.on("data", (chunk) => {
      out += chunk
    })
    child.on("error", () => resolve(null))
    child.on("exit", () => resolve(out === "" ? null : out))
  })
}

function loadDeployEnv(): ParsedDeployEnv {
  return parseDeployEnv(readText(envPath) ?? "")
}

async function collectPublish(
  saved: Partial<DeployAnswers>,
  answered: Partial<DeployAnswers> = {},
): Promise<PublishAnswersShape> {
  const publishHost = await ask(
    "Host (127.0.0.1 = local trial; a LAN IP or hostname lets others reach it)",
    answered.publishHost ?? saved.publishHost ?? defaultPublishHost,
  )
  const publishPort = await askInt(
    "Port (the TCP port published on the host)",
    answered.publishPort ?? saved.publishPort ?? defaultPublishPort,
    1,
    65535,
  )
  console.log(
    "  Public URL is the https origin users open (reverse proxy or domain);",
  )
  console.log(
    "  leave empty for a local HTTP trial. Written as OPEN_BOT_PUBLIC_URL.",
  )
  const publicUrl = await ask(
    "Public URL",
    answered.publicUrl ?? saved.publicUrl ?? "",
  )
  const next = { publishHost, publishPort, publicUrl }
  const errors = validatePublish(next)
  if (errors.length === 0) return next
  for (const error of errors) console.log(`  ${error}`)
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
): Promise<ServiceAnswersShape> {
  console.log(
    "  The marketplace serves the plugin catalogue, security reviews, and",
  )
  console.log(
    "  paid installs. Without it, plugins only install from local paths.",
  )
  console.log(
    "  Enter keeps the URL shown; type - on both prompts to run without it.",
  )
  const marketplaceUrl = await ask(
    "Marketplace URL (Enter keeps, - disables)",
    answered.marketplaceUrl ?? saved.marketplaceUrl ?? defaultMarketplaceUrl,
  )
  console.log(
    "  Its instance token (MARKETPLACE_TOKEN on the marketplace deployment)",
  )
  console.log("  rides publish relays and download counting. Input is masked.")
  const marketplaceToken = await askSecret(
    "Marketplace token (paste yours, or Enter to keep/remove)",
    answered.marketplaceToken ?? saved.marketplaceToken ?? "",
  )
  if (marketplaceUrl !== "" && marketplaceToken !== "") {
    await checkMarketplace(marketplaceUrl, marketplaceToken)
  }
  console.log(
    "  GitHub token gives the desktop agents their gh/git identity; empty skips.",
  )
  const githubToken = await askSecret(
    "GitHub token (paste yours, or Enter to keep/remove)",
    answered.githubToken ?? saved.githubToken ?? "",
  )
  const githubRepo = await ask(
    "GitHub repo plugin issues file to (owner/repo)",
    answered.githubRepo ?? saved.githubRepo ?? defaultGithubRepo,
  )
  console.log(
    "  Pages origin is the https origin serving plugin app-tab frames,",
  )
  console.log("  when one exists; usually empty.")
  const pagesOrigin = await ask(
    "Pages origin",
    answered.pagesOrigin ?? saved.pagesOrigin ?? "",
  )
  console.log(
    "  Desktop runtimes let plugin inference providers run local CLI/ACP",
  )
  console.log(
    '  commands — advanced; JSON like {"name":{"protocol":"cli","argv":["/opt/tool"]}}.',
  )
  const pluginRuntimes = await ask(
    "Plugin runtimes (Enter skips)",
    answered.pluginRuntimes ?? saved.pluginRuntimes ?? "",
  )
  console.log(
    "  Sign-in sites are reviewed HTML form adapters letting the agent read",
  )
  console.log(
    "  figures from a private account — advanced; a JSON array, usually empty.",
  )
  const signInSites = await ask(
    "Sign-in sites (Enter skips)",
    answered.signInSites ?? saved.signInSites ?? "",
  )
  const secureDefault = publicUrl.startsWith("https://")
  console.log(
    secureDefault
      ? "  Secure-only session cookies suit an https public URL."
      : "  Plain HTTP origins need cookies without the Secure flag or no login sticks.",
  )
  const cookieSecure = await confirm(
    `  Secure-only session cookies`,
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
    cookieSecure,
  }
  const errors = validateServices(next)
  if (errors.length === 0) return next
  for (const error of errors) console.log(`  ${error}`)
  return collectServices(publicUrl, saved, { ...answered, ...next })
}

type ServiceAnswersShape = {
  marketplaceUrl: string
  marketplaceToken: string
  githubToken: string
  githubRepo: string
  pagesOrigin: string
  pluginRuntimes: string
  signInSites: string
  cookieSecure: boolean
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
      `  marketplace answered HTTP ${response.status} — check the URL and token, continuing anyway`,
    )
}

async function missingTools() {
  const checks: [string, string, string[]][] = [
    ["bun", "bun", ["--version"]],
    ["docker", "docker", ["--version"]],
    ["compose", "docker", ["compose", "version"]],
    ["daemon", "docker", ["info"]],
  ]
  const missing: string[] = []
  for (const [label, command, args] of checks) {
    if (!(await runOk(command, args))) missing.push(label)
  }
  return missing
}

function runOk(command: string, args: string[]) {
  return new Promise<boolean>((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" })
    child.on("error", () => resolve(false))
    child.on("exit", (code) => resolve(code === 0))
  })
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

// "-" clears a saved or default value to empty (the marketplace URL and
// token pair is the one that needs it: Enter keeps, - turns it off).
async function ask(label: string, current: string) {
  const shown = current === "" ? "" : ` [${current}]`
  const answer = (await readLine(`  ${label}${shown}: `)).trim()
  if (answer === "-") return ""
  return answer === "" ? current : answer
}

// Secret input: keystrokes echo as *, the stored value never reprints. The
// shown default is the saved token's tail so re-running setup can keep it
// without exposing it.
async function askSecret(label: string, current: string) {
  const shown = current === "" ? " [empty]" : ` […${maskToken(current)}]`
  const answer = await readLineHidden(`  ${label}${shown}: `)
  return answer === "" ? current : answer.trim()
}

function maskToken(value: string) {
  return value.length <= 4 ? "••••" : `••••${value.slice(-4)}`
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
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding("utf8")
    let value = ""
    const cleanup = () => {
      stdin.off("data", onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    const onData = (text: string) => {
      if (text.includes("\u0003")) {
        cleanup()
        stdout.write("\n")
        process.exit(130)
      }
      let rest = pending + text
      pending = ""
      while (rest.length > 0) {
        if (rest.startsWith("\u001b")) return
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
            value = value.slice(0, -1)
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
    // A line left over from the previous read must answer this prompt even
    // when no new bytes ever arrive (all input was already delivered).
    if (pending !== "") onData("")
  })
}
