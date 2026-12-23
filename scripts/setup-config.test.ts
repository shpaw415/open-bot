import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  bootstrapPasswordFromLog,
  connectTutorialLines,
  dashboardUrl,
  defaultGithubRepo,
  defaultMarketplaceUrl,
  defaultPublishHost,
  defaultPublishPort,
  hasExistingConfig,
  isValidIpv4,
  manualCommands,
  maskToken,
  mergeQuickAnswers,
  normalizeOriginUrl,
  normalizePublishHost,
  parseDeployEnv,
  parseSetupArgs,
  quickStartAnswers,
  renderDeployEnv,
  resolvePromptValue,
  stubAiSource,
  stubMarker,
  validateHosting,
  validateOriginUrl,
  validatePublicUrl,
  validatePublish,
  validateServices,
  vikingImage,
} from "./setup-config.ts"

const fullAnswers = {
  publishHost: "127.0.0.1",
  publishPort: 9000,
  publicUrl: "https://bot.example.com",
  marketplaceUrl: "https://market.open-bot.app",
  marketplaceToken: "token-secret-value",
  githubToken: "gh-secret-value",
  githubRepo: "shpaw415/open-bot",
  pagesOrigin: "",
  pluginRuntimes: "",
  signInSites: "",
  desktopMode: true,
  workers: true,
  durableObjects: true,
  webSockets: true,
  hosting: true,
  hostingDomain: "sites.example.org",
  cookieSecure: true,
}

describe("setup config", () => {
  test("round-trips the full deploy env and preserves unknown keys", () => {
    expect(parseDeployEnv(renderDeployEnv(fullAnswers)).answers).toEqual(
      fullAnswers,
    )
    // Hand-added env lines survive a setup re-run untouched.
    const others = parseDeployEnv(
      `${renderDeployEnv(fullAnswers)}MY_EXTRA_ENV=keep-me\n`,
    )
    expect(others.others).toEqual([["MY_EXTRA_ENV", "keep-me"]])
    expect(renderDeployEnv(fullAnswers, others.others)).toContain(
      "MY_EXTRA_ENV=keep-me",
    )
    expect(
      renderDeployEnv(fullAnswers, others.others).indexOf("MY_EXTRA_ENV"),
    ).toBeGreaterThan(renderDeployEnv(fullAnswers).indexOf("COOKIE_SECURE"))
    expect(
      parseDeployEnv("PUBLISH_HOST=127.0.0.1\n").answers.publicUrl,
    ).toBeUndefined()
    expect(
      validatePublish({
        publishHost: "bad host",
        publishPort: 0,
        publicUrl: "",
      }),
    ).toHaveLength(2)
    const stub = stubAiSource()
    expect(stub).toContain(stubMarker)
    expect(stub).not.toContain("openai-compatible")
    expect(manualCommands().join("\n")).not.toContain("AI_BASE_URL")
  })

  test("cookie secure parses from the compose value", () => {
    expect(parseDeployEnv("COOKIE_SECURE=1\n").answers.cookieSecure).toBe(true)
    expect(parseDeployEnv("COOKIE_SECURE=0\n").answers.cookieSecure).toBe(false)
    expect(renderDeployEnv({ ...fullAnswers, cookieSecure: false })).toContain(
      "COOKIE_SECURE=0",
    )
  })

  test("public url is an optional http(s) origin", () => {
    expect(validatePublicUrl("")).toHaveLength(0)
    expect(validatePublicUrl("https://bot.example.com")).toHaveLength(0)
    expect(validatePublicUrl("http://127.0.0.1:8787")).toHaveLength(0)
    expect(validatePublicUrl("bot.example.com")).toHaveLength(1)
    expect(validatePublicUrl("ftp://bot.example.com")).toHaveLength(1)
    expect(validatePublicUrl("https://bot.example.com/dashboard")).toHaveLength(
      1,
    )
    expect(validatePublicUrl("https://bot.example.com/?x=1")).toHaveLength(1)
    expect(validateOriginUrl("", "marketplace url")).toHaveLength(0)
    expect(validateOriginUrl("nope", "marketplace url")).toHaveLength(1)
  })

  test("the marketplace rides a url and token pair or stays off entirely", () => {
    expect(validateServices({ ...fullAnswers })).toHaveLength(0)
    // Both empty: the marketplace is off, which is valid.
    expect(
      validateServices({
        ...fullAnswers,
        marketplaceUrl: "",
        marketplaceToken: "",
      }),
    ).toHaveLength(0)
    // Exactly one set: a half-configured marketplace that silently
    // disables the catalogue.
    const half = validateServices({
      ...fullAnswers,
      marketplaceUrl: defaultMarketplaceUrl,
      marketplaceToken: "",
    })
    expect(half).toHaveLength(1)
    expect(half[0]).toContain("both")
    expect(
      validateServices({
        ...fullAnswers,
        marketplaceUrl: "",
        marketplaceToken: "token",
      }),
    ).toHaveLength(1)
    expect(
      validateServices({ ...fullAnswers, githubRepo: "not a repo shape" }),
    ).toHaveLength(1)
    // The runtime registry must parse as a JSON object when set; the
    // control plane re-validates each entry's shape at read time.
    expect(
      validateServices({
        ...fullAnswers,
        pluginRuntimes: '{"codex":{"protocol":"cli","argv":["/opt/codex"]}}',
      }),
    ).toHaveLength(0)
    expect(
      validateServices({ ...fullAnswers, pluginRuntimes: "{oops" }),
    ).toHaveLength(1)
    expect(
      validateServices({ ...fullAnswers, pluginRuntimes: "[1]" }),
    ).toHaveLength(1)
    expect(
      validateServices({ ...fullAnswers, signInSites: "[]" }),
    ).toHaveLength(0)
    expect(
      validateServices({ ...fullAnswers, signInSites: "{oops" }),
    ).toHaveLength(1)
    expect(
      validateServices({ ...fullAnswers, signInSites: "{}" }),
    ).toHaveLength(1)
  })

  test("quick start defaults are valid out of the box and preserve saved config on merge", () => {
    const fresh = quickStartAnswers()
    expect(fresh.publishHost).toBe("127.0.0.1")
    expect(fresh.publishPort).toBe(8787)
    expect(fresh.desktopMode).toBe(false)
    expect(fresh.workers).toBe(false)
    expect(fresh.durableObjects).toBe(false)
    expect(fresh.webSockets).toBe(false)
    expect(fresh.cookieSecure).toBe(false)
    expect(validatePublish(fresh)).toHaveLength(0)
    expect(validateServices(fresh)).toHaveLength(0)

    const altPort = quickStartAnswers(8788)
    expect(altPort.publishPort).toBe(8788)

    // Re-running --quick with an existing deploy/.env preserves saved values
    // instead of wiping HTTPS or marketplace settings.
    const merged = mergeQuickAnswers(fullAnswers, 8799)
    expect(merged).toEqual(fullAnswers)

    // Partial saved config with https public URL derives cookieSecure=true.
    const partial = mergeQuickAnswers({
      publishHost: "10.0.0.5",
      publicUrl: "https://bot.example.com",
    })
    expect(partial.publishHost).toBe("10.0.0.5")
    expect(partial.cookieSecure).toBe(true)

    expect(hasExistingConfig(parseDeployEnv(""))).toBe(false)
    expect(hasExistingConfig(parseDeployEnv("PUBLISH_HOST=127.0.0.1\n"))).toBe(
      true,
    )
  })

  test("setup CLI argument parser recognizes --quick, --custom, env, conflicts, and unknown flags", () => {
    expect(parseSetupArgs([])).toEqual({
      quick: false,
      custom: false,
      help: false,
      conflict: false,
      unknown: [],
    })
    expect(parseSetupArgs(["--quick"])).toEqual({
      quick: true,
      custom: false,
      help: false,
      conflict: false,
      unknown: [],
    })
    expect(parseSetupArgs([], { OPEN_BOT_QUICK: "1" })).toEqual({
      quick: true,
      custom: false,
      help: false,
      conflict: false,
      unknown: [],
    })
    expect(parseSetupArgs(["--custom"], { OPEN_BOT_QUICK: "1" })).toEqual({
      quick: false,
      custom: true,
      help: false,
      conflict: false,
      unknown: [],
    })
    expect(parseSetupArgs(["-y", "--custom"])).toEqual({
      quick: true,
      custom: true,
      help: false,
      conflict: true,
      unknown: [],
    })
    expect(parseSetupArgs(["--help", "--wat"])).toEqual({
      quick: false,
      custom: false,
      help: true,
      conflict: false,
      unknown: ["--wat"],
    })
  })

  test("IPv4 validation, empty port guard, origin normalization, and 0.0.0.0 dashboardUrl", () => {
    expect(isValidIpv4("127.0.0.1")).toBe(true)
    expect(isValidIpv4("0.0.0.0")).toBe(true)
    expect(isValidIpv4("192.168.1.42")).toBe(true)
    expect(isValidIpv4("localhost")).toBe(false)
    expect(isValidIpv4("myserver.local")).toBe(false)
    expect(isValidIpv4("256.0.0.1")).toBe(false)
    expect(isValidIpv4("01.2.3.4")).toBe(false)

    expect(normalizePublishHost(" localhost ")).toBe("127.0.0.1")
    expect(
      validatePublish({
        publishHost: "localhost",
        publishPort: 8787,
        publicUrl: "",
      }),
    ).toHaveLength(0)
    expect(
      validatePublish({
        publishHost: "myserver.local",
        publishPort: 8787,
        publicUrl: "",
      }),
    ).toHaveLength(1)

    expect(
      parseDeployEnv("PUBLISH_PORT=\n").answers.publishPort,
    ).toBeUndefined()
    expect(
      parseDeployEnv("PUBLISH_PORT=0\n").answers.publishPort,
    ).toBeUndefined()
    expect(normalizeOriginUrl("https://bot.example.com/")).toBe(
      "https://bot.example.com",
    )
    expect(
      parseDeployEnv("OPEN_BOT_PUBLIC_URL=https://bot.example.com/\n").answers
        .publicUrl,
    ).toBe("https://bot.example.com")

    expect(
      dashboardUrl({
        publishHost: "0.0.0.0",
        publishPort: 8787,
        publicUrl: "",
      }),
    ).toBe("http://127.0.0.1:8787")
    expect(maskToken("abc")).toBe("••••")
    expect(maskToken("abcdef12")).toBe("••••ef12")
  })

  test("connect tutorial adapts to unstarted, unhealthy, Windows, SSH, HTTPS, and returning users", () => {
    const base = { publishHost: "127.0.0.1", publishPort: 8787, publicUrl: "" }

    const unstarted = connectTutorialLines(base, null, {
      started: false,
      healthy: false,
    }).join("\n")
    expect(unstarted).toContain("Next steps once open-bot is running")
    expect(unstarted).not.toContain("open-bot is ready!")

    const booting = connectTutorialLines(base, null, {
      started: true,
      healthy: false,
    }).join("\n")
    expect(booting).toContain("open-bot is still starting")
    expect(booting).not.toContain("open-bot is ready!")

    const returning = connectTutorialLines(base, null, {
      existingAccount: true,
    }).join("\n")
    expect(returning).toContain(
      "2. Sign in with your existing account (database already initialized).",
    )
    expect(returning).not.toContain("Sign in with these credentials:")
    expect(returning).not.toContain("bootstrap admin")

    const allInterfaces = connectTutorialLines({
      publishHost: "0.0.0.0",
      publishPort: 8787,
      publicUrl: "",
    }).join("\n")
    expect(allInterfaces).toContain("Open http://127.0.0.1:8787 in a browser")
    expect(allInterfaces).toContain("plain HTTP on a non-local address")

    const win = connectTutorialLines(base, null, {
      platform: "win32",
      installDir: "C:\\Users\\me\\open-bot",
      bunInstalledNow: true,
    }).join("\n")
    expect(win).toContain('Select-String "bootstrap admin"')
    expect(win).toContain('Set-Location "C:\\Users\\me\\open-bot"')
    expect(win).toContain("open a new PowerShell window")

    const ssh = connectTutorialLines(base, "pw", {
      isSsh: true,
      installDir: "/home/me/open-bot",
      bunInstalledNow: true,
    }).join("\n")
    expect(ssh).toContain("ssh -L 8787:127.0.0.1:8787")
    expect(ssh).toContain('cd "/home/me/open-bot" && bun run setup -- --custom')
    expect(ssh).toContain('export PATH="$HOME/.bun/bin:$PATH"')

    const proxy = connectTutorialLines({
      publishHost: "127.0.0.1",
      publishPort: 8787,
      publicUrl: "https://bot.example.com",
    }).join("\n")
    expect(proxy).toContain("Reverse proxy checklist:")
    expect(proxy).toContain("X-Forwarded-Proto: https")
    expect(proxy).toContain("WebSockets")
  })

  test("prompt values keep defaults on Enter and clear on -", () => {
    expect(resolvePromptValue("", "saved-token")).toBe("saved-token")
    expect(resolvePromptValue("   ", "saved-token")).toBe("saved-token")
    expect(resolvePromptValue("-", "saved-token")).toBe("")
    expect(resolvePromptValue(" - ", "")).toBe("")
    expect(resolvePromptValue("  new-token  ", "saved-token")).toBe("new-token")
  })

  test("compose publish defaults match the wizard", () => {
    const root = join(import.meta.dir, "..")
    const compose = readFileSync(join(root, "deploy/compose.yml"), "utf8")
    const dockerignore = readFileSync(join(root, ".dockerignore"), "utf8")
    const gitignore = readFileSync(join(root, ".gitignore"), "utf8")
    expect(compose).toContain(
      `"\${PUBLISH_HOST:-${defaultPublishHost}}:\${PUBLISH_PORT:-${defaultPublishPort}}:8787"`,
    )
    expect(compose).toContain('BIND_HOST: "0.0.0.0"')
    expect(compose).toContain("OPEN_BOT_AI_CONFIG: /app/config/ai.ts")
    expect(compose).toContain("../config/ai.ts:/app/config/ai.ts:ro")
    expect(compose).toContain(`OPEN_BOT_PUBLIC_URL: \${OPEN_BOT_PUBLIC_URL:-}`)
    expect(dockerignore).toContain("config/ai.ts")
    expect(gitignore).toContain("deploy/.env")
    expect(manualCommands()[2]).toBe(`docker pull ${vikingImage}`)
  })

  test("the connect tutorial names real credentials, never a fixed password", () => {
    // The bootstrap password is random and lives in the control plane's
    // first startup logs. Without a fetched password the tutorial says so
    // with the exact log command — the old ending printed
    // "login: admin@localhost / changeme", a password the server refuses
    // (server.ts rejects "changeme" outright).
    const local = connectTutorialLines({
      publishHost: "127.0.0.1",
      publishPort: 8787,
      publicUrl: "",
    }).join("\n")
    expect(local).toContain("admin@localhost")
    expect(local).toContain(
      'docker logs open-bot 2>&1 | grep "bootstrap admin"',
    )
    expect(local).toContain("password: <random>")
    expect(local).toContain("first sign-in asks you to choose a new password")
    expect(local.toLowerCase()).not.toContain("changeme")
    expect(
      dashboardUrl({
        publishHost: "127.0.0.1",
        publishPort: 8787,
        publicUrl: "",
      }),
    ).toBe("http://127.0.0.1:8787")

    // When setup read the generated password back from the logs, it is
    // shown directly instead of pointing at the grep command.
    const shown = connectTutorialLines(
      { publishHost: "127.0.0.1", publishPort: 8787, publicUrl: "" },
      "s3cret-pw-42",
    ).join("\n")
    expect(shown).toContain("password: s3cret-pw-42")
    expect(shown).toContain("first sign-in asks you to choose a new password")
    expect(shown).not.toContain("password: <random>")
    expect(shown).not.toContain("read it from the logs:")

    // A public https origin replaces the local host:port everywhere.
    const https = connectTutorialLines({
      publishHost: "127.0.0.1",
      publishPort: 8787,
      publicUrl: "https://bot.example.com",
    }).join("\n")
    expect(https).toContain("Open https://bot.example.com in a browser")
    expect(https).not.toContain("http://127.0.0.1:8787")

    // Plain HTTP on a non-local address carries a keep-it-trusted note.
    const lan = connectTutorialLines({
      publishHost: "192.168.1.10",
      publishPort: 8787,
      publicUrl: "",
    }).join("\n")
    expect(lan).toContain("plain HTTP on a non-local address")
    const loopback = connectTutorialLines({
      publishHost: "localhost",
      publishPort: 8787,
      publicUrl: "",
    }).join("\n")
    expect(loopback).not.toContain("plain HTTP on a non-local address")
  })

  test("the bootstrap password parses from the real log line", () => {
    // Exact shape printed by apps/control/src/index.ts on an empty
    // database, alongside unrelated log noise from the same boot.
    const log = [
      "listening on 0.0.0.0:8787",
      "open-bot bootstrap admin admin@localhost password: 9f2c1ab77e044d1e",
      "desktop 0 ready",
    ].join("\n")
    expect(bootstrapPasswordFromLog(log)).toBe("9f2c1ab77e044d1e")
    expect(bootstrapPasswordFromLog("no bootstrap here\n")).toBeNull()
    expect(bootstrapPasswordFromLog("")).toBeNull()
    // A re-run finds the old line among later boots' noise; the first
    // match is the first-ever bootstrap.
    const twice = `${log}\nopen-bot bootstrap admin admin@localhost password: second\n`
    expect(bootstrapPasswordFromLog(twice)).toBe("9f2c1ab77e044d1e")
  })

  test("setup writes every Compose setting or preserves its operator registry", () => {
    // The 2026-12-14 failure: OPEN_BOT_MARKETPLACE_URL was never asked, so a
    // deployment had no catalogue and no paid installs with nothing naming
    // the gap. This pins the contract: every `${VAR:-…}` slot compose reads
    // is one the wizard writes (compose-fixed values excluded).
    const root = join(import.meta.dir, "..")
    const compose = readFileSync(join(root, "deploy/compose.yml"), "utf8")
    const slots = new Set<string>()
    for (const match of compose.matchAll(/\$\{([A-Z_]+):-/g))
      slots.add(match[1] ?? "")
    // The wizard preserves operator-managed AI registries, image and service pins.
    const fresh = renderDeployEnv(quickStartAnswers())
    expect(fresh).not.toMatch(/^OPEN_BOT_SERVICE_WORKERS=/m)
    expect(compose).toContain(
      `OPEN_BOT_SERVICE_WORKERS: \${OPEN_BOT_SERVICE_WORKERS:-}`,
    )
    const registries = [
      "OPEN_BOT_CONNECTOR_OAUTH",
      "OPEN_BOT_LOCAL_CONNECTORS",
    ].map((name) => `${name}=[]`)
    // The model switches are operator overrides. Fresh installs use Compose defaults.
    for (const name of ["OPEN_BOT_MODEL_REFRESH", "OPEN_BOT_MODEL_AUTO"]) {
      expect(compose).toContain(`${name}: \${${name}:-1}`)
      expect(fresh).not.toMatch(new RegExp(`^${name}=`, "m"))
      registries.push(`${name}=0`)
    }
    registries.push(
      `OPEN_BOT_WORKER_IMAGE=sha256:${"a".repeat(64)}`,
      `OPEN_BOT_SERVICE_WORKERS=accounting@3.0.0/quote.ts=${"b".repeat(64)},accounting@3.0.0/tax.ts=${"c".repeat(64)}`,
    )
    const saved = parseDeployEnv(registries.join("\n"))
    const env = renderDeployEnv(quickStartAnswers(), saved.others)
    for (const entry of registries) expect(env.split("\n")).toContain(entry)
    for (const slot of slots) expect(env).toMatch(new RegExp(`^${slot}=`, "m"))
    for (const slot of [
      "OPEN_BOT_WORKERS",
      "OPEN_BOT_HOSTING",
      "OPEN_BOT_DURABLE_OBJECTS",
      "OPEN_BOT_WEBSOCKETS",
    ]) {
      expect(env.split("\n")).toContain(`${slot}=0`)
      expect(compose).toContain(`${slot}: \${${slot}:-0}`)
    }
    // And the defaults the wizard suggests match the marketplace.
    expect(defaultMarketplaceUrl).toBe("https://market.open-bot.app")
    expect(defaultGithubRepo).toBe("shpaw415/open-bot")
  })
})

test("hosting requires secure origins and dedicated proxy sockets", () => {
  const saved = mergeQuickAnswers(
    parseDeployEnv(renderDeployEnv(fullAnswers)).answers,
  )
  expect(saved.hosting).toBeTrue()
  expect(quickStartAnswers().hosting).toBeFalse()
  expect(validateHosting(saved, saved.publicUrl)).toEqual([])
  for (const hostingDomain of [
    "",
    "*.example.org",
    "https://example.org",
    "example.com",
    "a:123",
    "x/y",
  ])
    expect(
      validateHosting({ ...saved, hostingDomain }, saved.publicUrl),
    ).not.toEqual([])
  expect(
    validateHosting({ ...saved, cookieSecure: false }, saved.publicUrl),
  ).not.toEqual([])
  expect(validateHosting(saved, "http://example.org")).not.toEqual([])
  const compose = readFileSync(
    join(import.meta.dir, "../deploy/compose.yml"),
    "utf8",
  )
  expect(compose).toContain("./hosting/sockets:/run/hosting/sockets")
  expect(compose).toContain(
    "./hosting/certificates:/run/hosting/certificates:ro",
  )
})
