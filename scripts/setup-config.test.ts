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
  manualCommands,
  parseDeployEnv,
  renderDeployEnv,
  stubAiSource,
  stubMarker,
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

  test("the wizard asks for every env value compose consumes", () => {
    // The 2026-12-14 failure: OPEN_BOT_MARKETPLACE_URL was never asked, so a
    // deployment had no catalogue and no paid installs with nothing naming
    // the gap. This pins the contract: every `${VAR:-…}` slot compose reads
    // is one the wizard writes (compose-fixed values excluded).
    const root = join(import.meta.dir, "..")
    const compose = readFileSync(join(root, "deploy/compose.yml"), "utf8")
    const slots = new Set<string>()
    for (const match of compose.matchAll(/\$\{([A-Z_]+):-/g))
      slots.add(match[1] ?? "")
    const writtenByWizard = new Set([
      "PUBLISH_HOST",
      "PUBLISH_PORT",
      "OPEN_BOT_PUBLIC_URL",
      "OPEN_BOT_MARKETPLACE_URL",
      "OPEN_BOT_MARKETPLACE_TOKEN",
      "OPEN_BOT_GITHUB_TOKEN",
      "OPEN_BOT_GITHUB_REPO",
      "OPEN_BOT_PAGES_ORIGIN",
      "OPEN_BOT_PLUGIN_RUNTIMES",
      "OPEN_BOT_SIGN_IN_SITES",
      "COOKIE_SECURE",
    ])
    for (const slot of slots) expect(writtenByWizard.has(slot)).toBe(true)
    // And the defaults the wizard suggests match the marketplace.
    expect(defaultMarketplaceUrl).toBe("https://market.open-bot.app")
    expect(defaultGithubRepo).toBe("shpaw415/open-bot")
  })
})
