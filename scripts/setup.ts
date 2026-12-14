#!/usr/bin/env bun
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import {
  defaultGithubRepo,
  defaultMarketplaceUrl,
  defaultPublishHost,
  defaultPublishPort,
  manualCommands,
  type DeployAnswers,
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

  console.log("open-bot setup")
  step(1, "Prerequisites")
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
  step(2, "Publish address")
  const hints = ipv4Hosts()
  if (hints.length > 0) console.log(`  addresses: ${hints.join(", ")}`)
  const publish = await collectPublish(env.answers)
  step(3, "Services")
  const services = await collectServices(publish.publicUrl, env.answers)
  const answers: DeployAnswers = { ...publish, ...services }

  step(4, "Write")
  console.log(`  url: http://${answers.publishHost}:${answers.publishPort}`)
  console.log(
    answers.publicUrl
      ? `  public url: ${answers.publicUrl}`
      : "  public url: none (local HTTP)",
  )
  console.log(
    answers.marketplaceUrl
      ? `  marketplace: ${answers.marketplaceUrl} (token …${answers.marketplaceToken.slice(-4)})`
      : "  marketplace: off (no catalogue, installs, or paid plugins)",
  )
  console.log(
    answers.githubToken
      ? `  github token: set (repo ${answers.githubRepo})`
      : "  github token: none (desktop agents get no gh/git identity)",
  )
  console.log(
    answers.pagesOrigin
      ? `  pages origin: ${answers.pagesOrigin}`
      : "  pages origin: none (app-tab frames run sandboxed)",
  )
  console.log(
    `  secure cookies: ${answers.cookieSecure ? "on (https origins only)" : "off (plain HTTP works)"}`,
  )
  console.log("  OpenViking models and chat providers are set in the web UI.")
  if (!(await confirm("  Write deploy/.env?", true))) {
    console.log("aborted; nothing written")
    return
  }
  mkdirSync(join(root, "deploy"), { recursive: true })
  writeFileSync(
    envPath,
    renderDeployEnv(answers, env.others),
    { mode: 0o600 },
  )
  console.log(`  wrote ${envPath}`)
  if (!existsSync(aiPath)) {
    mkdirSync(join(root, "config"), { recursive: true })
    writeFileSync(aiPath, stubAiSource(), { mode: 0o600 })
    console.log(`  wrote ${aiPath}`)
  }

  step(5, "Bring up")
  const start = await confirm(
    "  Install, build images, pull OpenViking, and start Compose?",
    true,
  )
  if (!start) {
    console.log("\nwhen you are ready:")
    for (const command of manualCommands()) console.log(`  ${command}`)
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
    if (code !== 0) process.exit(code)
  }
  console.log(
    `\nopen ${answers.publicUrl || `http://${answers.publishHost}:${answers.publishPort}`}`,
  )
  console.log("login: admin@localhost / changeme")
  console.log("the first login must set a new password")
  console.log("then set OpenViking models in Admin")
  console.log("chat models are connected on the Config page's Providers tab")
}

function step(n: number, title: string) {
  console.log(`\n${n}/5 ${title}`)
}

function loadDeployEnv(): ParsedDeployEnv {
  return parseDeployEnv(readText(envPath) ?? "")
}

async function collectPublish(
  saved: Partial<DeployAnswers>,
  answered: Partial<DeployAnswers> = {},
): Promise<PublishAnswersShape> {
  const publishHost = await ask(
    "Host",
    answered.publishHost ?? saved.publishHost ?? defaultPublishHost,
  )
  const publishPort = await askInt(
    "Port",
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
  const marketplaceUrl = await ask(
    "Marketplace URL",
    answered.marketplaceUrl ??
      saved.marketplaceUrl ??
      defaultMarketplaceUrl,
  )
  console.log(
    "  Its instance token (MARKETPLACE_TOKEN on the marketplace deployment)",
  )
  console.log("  rides publish relays and download counting. Input is masked.")
  const marketplaceToken = await askSecret(
    "Marketplace token",
    answered.marketplaceToken ?? saved.marketplaceToken ?? "",
  )
  if (marketplaceUrl !== "" && marketplaceToken !== "") {
    await checkMarketplace(marketplaceUrl, marketplaceToken)
  }
  console.log(
    "  GitHub token gives the desktop agents their gh/git identity; empty skips.",
  )
  const githubToken = await askSecret(
    "GitHub token",
    answered.githubToken ?? saved.githubToken ?? "",
  )
  const githubRepo = await ask(
    "GitHub repo for plugin issues",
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

async function ask(label: string, current: string) {
  const shown = current === "" ? "" : ` [${current}]`
  const answer = (await readLine(`  ${label}${shown}: `)).trim()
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
      let rest = text
      while (rest.length > 0) {
        if (rest.startsWith("\u001b")) return
        if (
          rest.startsWith("\r\n") ||
          rest.startsWith("\n") ||
          rest.startsWith("\r")
        ) {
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
  })
}
