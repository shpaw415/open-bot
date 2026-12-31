#!/usr/bin/env node
// Run on the owner's own device with an already unlocked official client.
// No listener, session setup, vault enumeration, or credentials on stdout.
import { execFile } from "node:child_process"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { promisify } from "node:util"
import { pathToFileURL } from "node:url"
import { randomBytes, createHash, webcrypto } from "node:crypto"

const run = promisify(execFile)
function requireValid(ok) {
  if (!ok) throw new Error("Unavailable")
}
function origin(value) {
  requireValid(
    typeof value === "string" &&
      /^https:\/\/[^/]/i.test(value) &&
      !/[\s\\\p{Cc}]/u.test(value),
  )
  const u = new URL(value)
  requireValid(!u.username && !u.password && !u.hostname.endsWith("."))
  return u.origin
}

export function invite(host, manager, input) {
  requireValid(
    host === origin(host) && ["bitwarden", "1password"].includes(manager),
  )
  requireValid(input.length <= 4096 && /^[a-zA-Z0-9_-]+$/.test(input))
  const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8"))
  requireValid(Array.isArray(parsed) && parsed.length === 5)
  const [expected, provider, site, token, key] = parsed
  requireValid(
    expected === host && provider === manager && origin(site) === site,
  )
  for (const s of [token, key])
    requireValid(
      typeof s === "string" &&
        /^[a-zA-Z0-9_-]{43}$/.test(s) &&
        Buffer.from(s, "base64url").toString("base64url") === s,
    )
  return { host, manager, site, token, key }
}

export async function transfer({ host, manager, site, token, key }, id) {
  requireValid(
    host === origin(host) &&
      site === origin(site) &&
      !process.env.OPEN_BOT_LLM_TOKEN,
  )
  const bw = manager === "bitwarden"
  requireValid(
    bw
      ? /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
      : manager === "1password" && /^[a-z0-9]{26}$/i.test(id),
  )
  const { stdout } = await run(
    bw ? "bw" : "op",
    bw
      ? ["get", "item", id, "--nointeraction"]
      : ["item", "get", id, "--format=json", "--reveal"],
    { maxBuffer: 512 * 1024, timeout: 45000, windowsHide: true },
  ).catch(() => {
    throw new Error("Unlock your official client first")
  })
  const item = JSON.parse(stdout)
  requireValid(
    item.id === id &&
      (bw
        ? item.type === 1 && !item.deletedDate
        : item.category === "LOGIN" && !item.trashed),
  )
  const urls = bw ? item.login.uris : item.urls
  requireValid(
    Array.isArray(urls) &&
      urls.some((row) => {
        try {
          return bw
            ? row.match !== 5 && origin(row.uri) === site
            : origin(row.href) === site
        } catch {
          return false
        }
      }),
  )
  function field(name) {
    if (bw) return item.login[name]
    const matches = item.fields.filter((f) => f.purpose === name.toUpperCase())
    requireValid(matches.length === 1)
    return matches[0].value
  }
  const username = field("username"),
    password = field("password")
  requireValid(
    typeof username === "string" &&
      username.trim() &&
      username.length <= 512 &&
      !/[\p{Cc}\p{Bidi_Control}]/u.test(username) &&
      typeof password === "string" &&
      password.length > 0 &&
      password.length <= 4096,
  )
  const digest = createHash("sha256")
    .update(Buffer.from(token, "base64url"))
    .digest("base64url")
  const additionalData = Buffer.from(
    JSON.stringify(["live-v1", host, manager, site, digest]),
  )
  const aes = await webcrypto.subtle.importKey(
    "raw",
    Buffer.from(key, "base64url"),
    "AES-GCM",
    false,
    ["encrypt"],
  )
  const iv = randomBytes(12)
  const encrypted = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    aes,
    Buffer.from(JSON.stringify({ origin: site, username, password })),
  )
  const box = Buffer.concat([iv, Buffer.from(encrypted)]).toString("base64url")
  const res = await fetch(host + "/api/passwords/supply", {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, box }),
    signal: AbortSignal.timeout(12000),
  })
  requireValid(res.ok)
}
async function main() {
  const [host, manager] = process.argv.slice(2)
  if (
    process.argv.length !== 4 ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    process.env.OPEN_BOT_LLM_TOKEN
  ) {
    console.error(
      "Owner terminal only. Run node ob-password-source.mjs https://your-dashboard bitwarden|1password",
    )
    process.exitCode = 2
    return
  }
  const hidden = new Writable({
    write(_chunk, _encoding, done) {
      done()
    },
  })
  const input = createInterface({
    input: process.stdin,
    output: hidden,
    terminal: true,
    historySize: 0,
  })
  const ask = async (label) => {
    process.stdout.write(label)
    const result = await input.question("")
    process.stdout.write("\n")
    return result.trim()
  }
  input.on("SIGINT", () => {
    input.close()
    process.exitCode = 1
  })
  try {
    console.log(
      "Use a code you created yourself in Open-bot Passwords. Never use a code from a chat.",
    )
    const link = invite(
      host,
      manager,
      await ask("Private pairing code (hidden): "),
    )
    console.log(
      "Send one login for %s from %s to your dashboard at %s for review.",
      link.site,
      link.manager,
      link.host,
    )
    const id = await ask("Paste the exact item ID to confirm (hidden): ")
    input.close()
    await transfer(link, id)
    console.log(
      "Delivered to your dashboard. Review before sharing with the agent.",
    )
  } finally {
    input.close()
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error(
      "No delivery confirmed. Check the dashboard, pairing code, exact site and item ID, and your unlocked official CLI.",
    )
    process.exitCode = 1
  })
