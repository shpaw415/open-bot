import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import journal from "../drizzle/meta/_journal.json"
import {
  type CronJob,
  DEFAULT_AGENT_STEP_CAP,
  openDatabase,
  type User,
  validAgentStepCap,
  validCpuCores,
  validDiskGb,
  validMemoryMb,
} from "./index"
import { applyMigrations } from "./migrate"

describe("desktop limit validators", () => {
  test("cpu caps accept 0.5 cores and up", () => {
    expect(validCpuCores(0.5)).toBe(true)
    expect(validCpuCores(2)).toBe(true)
    expect(validCpuCores(1.5)).toBe(true)
    expect(validCpuCores(128)).toBe(true)
    expect(validCpuCores(0.25)).toBe(false)
    expect(validCpuCores(0)).toBe(false)
    expect(validCpuCores(-2)).toBe(false)
    expect(validCpuCores(Number.NaN)).toBe(false)
    expect(validCpuCores(Number.POSITIVE_INFINITY)).toBe(false)
    expect(validCpuCores(null)).toBe(false)
    expect(validCpuCores("2")).toBe(false)
  })

  test("memory caps accept 512 MB through 64 GB", () => {
    expect(validMemoryMb(512)).toBe(true)
    expect(validMemoryMb(4096)).toBe(true)
    expect(validMemoryMb(65_536)).toBe(true)
    expect(validMemoryMb(511)).toBe(false)
    expect(validMemoryMb(65_537)).toBe(false)
    expect(validMemoryMb(0)).toBe(false)
    expect(validMemoryMb(-4096)).toBe(false)
    expect(validMemoryMb(4.5)).toBe(false)
    expect(validMemoryMb(null)).toBe(false)
    expect(validMemoryMb("4096")).toBe(false)
  })

  test("agent step caps default to 512 and accept 1..100000", () => {
    expect(DEFAULT_AGENT_STEP_CAP).toBe(512)
    expect(validAgentStepCap(1)).toBe(true)
    expect(validAgentStepCap(512)).toBe(true)
    expect(validAgentStepCap(100_000)).toBe(true)
    expect(validAgentStepCap(0)).toBe(false)
    expect(validAgentStepCap(100_001)).toBe(false)
    expect(validAgentStepCap(512.5)).toBe(false)
    expect(validAgentStepCap(null)).toBe(false)
    expect(validAgentStepCap("512")).toBe(false)
  })

  test("disk caps accept whole GB from 0", () => {
    expect(validDiskGb(0)).toBe(true)
    expect(validDiskGb(50)).toBe(true)
    expect(validDiskGb(100_000)).toBe(true)
    expect(validDiskGb(-1)).toBe(false)
    expect(validDiskGb(10.5)).toBe(false)
    expect(validDiskGb(100_001)).toBe(false)
    expect(validDiskGb(null)).toBe(false)
    expect(validDiskGb("50")).toBe(false)
  })
})

describe("agent step cap storage", () => {
  test("defaults to null and round-trips a user value", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const db = openDatabase(path)
    db.createUser({
      id: "a",
      email: "a@localhost",
      passwordHash: "hash",
      role: "admin",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.desktop("a")?.agentStepCap).toBeNull()
    db.updateDesktopAgentStepCap("a", 1024)
    expect(db.desktop("a")?.agentStepCap).toBe(1024)
    db.updateDesktopAgentStepCap("a", null)
    expect(db.desktop("a")?.agentStepCap).toBeNull()
  })
})

function user(
  partial: Partial<User> & Pick<User, "id" | "email" | "role">,
): User {
  return {
    passwordHash: "hash",
    createdAt: 1,
    mustChangePassword: false,
    disabled: false,
    marketplaceApiKey: null,
    ...partial,
  }
}

describe("drizzle migrations", () => {
  test("0059 through 0063 preserve speech, placement and due automations across upgrade", () => {
    // Build the actual 0058 schema. Later migrations must run exactly once.
    const dir = mkdtempSync(join(tmpdir(), "ob-speech-"))
    const path = join(dir, "bot.sqlite")
    try {
      const entries = journal.entries.filter(({ idx }) => idx <= 58)
      mkdirSync(join(dir, "meta"))
      writeFileSync(
        join(dir, "meta/_journal.json"),
        JSON.stringify({ entries }),
      )
      for (const { tag } of entries)
        symlinkSync(
          join(import.meta.dir, "../drizzle", `${tag}.sql`),
          join(dir, `${tag}.sql`),
        )
      const old = new Database(path)
      try {
        applyMigrations(old, dir)
        old.exec(`
          INSERT INTO users (id,email,password_hash,role,created_at)
            VALUES ('a','a@localhost','hash','user',1);
          INSERT INTO desktops (user_id,llm_token,opencode_password,viking_key,last_active_at,voice_language,tts_voice)
            VALUES ('a','tok','p','v',1,'fr-CA','nova');
          INSERT INTO cron_jobs (id,user_id,name,message,kind,created_at,next_run_at)
            VALUES ('existing','a','reminder','hello','at',100,200);
          INSERT INTO placement_nodes VALUES ('node','east','["desktop"]',4000,8192,10000,4,0);
          INSERT INTO placements VALUES ('g','node','desktop','a','a',2000,1024,500,'["home","local"]','east','node','running','running');
        `)
      } finally {
        old.close()
      }
      const upgraded = openDatabase(path)
      const prior = {
        ...upgraded.getVoiceConfig("missing"),
        language: "fr-CA",
        ttsVoice: "nova",
      }
      try {
        const [due] = upgraded.dueCronJobs(200)
        expect(due?.id).toBe("existing")
        expect(upgraded.claimCronOccurrence(due, 200, null)).toBeString()
        expect(upgraded.placement.pendingMoves()).toEqual([])
        expect(upgraded.placement.activeByGeneration("g")).toMatchObject({
          teamStorage: null,
          revision: 0,
          desired: "running",
          observed: "running",
          volumes: ["home", "local"],
        })
        expect(upgraded.getVoiceConfig("a")).toEqual(prior)
        upgraded.setVoiceLanguages("a", {
          language: "fr-CA",
          sttLanguage: "es",
        })
      } finally {
        upgraded.close()
      }
      const reopened = openDatabase(path)
      try {
        expect(reopened.dueCronJobs(201)).toEqual([])
        expect(reopened.recoverCronDispatches()).toBe(1)
        expect(reopened.cronJobById("existing", "a")?.lastError).toContain(
          "interrupted",
        )
        expect(reopened.getVoiceConfig("a")).toEqual({
          ...prior,
          sttLanguage: "es",
        })
        reopened.clearVoiceConfig("a")
        expect(reopened.getVoiceConfig("a").language).toBe("")
        expect(reopened.getVoiceConfig("a").sttLanguage).toBeUndefined()
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("opens a pre-drizzle database without recreating tables", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const sqlite = new Database(path)
    sqlite.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE invites (
        code TEXT PRIMARY KEY,
        email TEXT,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE desktops (
        user_id TEXT PRIMARY KEY,
        llm_token TEXT NOT NULL,
        opencode_password TEXT NOT NULL,
        viking_key TEXT NOT NULL,
        selected_provider TEXT,
        selected_model TEXT,
        last_active_at INTEGER NOT NULL
      );
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE viking_provider (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL,
        embed_model TEXT NOT NULL,
        embed_dimension INTEGER NOT NULL,
        vlm_model TEXT NOT NULL
      );
      CREATE TABLE cron_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        message TEXT NOT NULL,
        kind TEXT NOT NULL,
        cron_expr TEXT,
        every_seconds INTEGER,
        at_ms INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        delete_after_run INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        created_at INTEGER NOT NULL,
        last_run_at INTEGER,
        next_run_at INTEGER,
        run_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );
    `)
    sqlite
      .query(
        "INSERT INTO users (id, email, password_hash, role, created_at, must_change_password) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("a", "a@localhost", "hash", "admin", 1, 0)
    sqlite.close()
    const db = openDatabase(path)
    expect(db.userById("a")?.disabled).toBe(false)
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    db.setUserVikingProvider("a", {
      baseURL: "https://own.test/v1",
      apiKey: "k",
      embedProvider: "custom-openai-compatible",
      embedAccountId: "",
      embedModel: "embed",
      embedDimension: 8,
      vlmModel: "vlm",
      vlmSource: "custom",
      vlmProvider: "",
    })
    expect(db.getVikingProvider("a")?.baseURL).toBe("https://own.test/v1")
    db.setImageProvider("a", {
      provider: "cloudflare-workers-ai",
      accountId: "acct",
      apiKey: "secret",
      model: "@cf/black-forest-labs/flux-2-klein-9b",
    })
    expect(db.getImageProvider("a")?.accountId).toBe("acct")
  })

  test("creates tables missing from older databases", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const sqlite = new Database(path)
    sqlite.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        must_change_password INTEGER NOT NULL DEFAULT 1,
        disabled INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE invites (
        code TEXT PRIMARY KEY,
        email TEXT,
        created_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE desktops (
        user_id TEXT PRIMARY KEY,
        llm_token TEXT NOT NULL,
        opencode_password TEXT NOT NULL,
        viking_key TEXT NOT NULL,
        selected_provider TEXT,
        selected_model TEXT,
        last_active_at INTEGER NOT NULL
      );
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE viking_provider (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL,
        embed_model TEXT NOT NULL,
        embed_dimension INTEGER NOT NULL,
        vlm_model TEXT NOT NULL
      );
    `)
    sqlite.close()
    const db = openDatabase(path)
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createCronJob({
      id: "j1",
      userId: "a",
      name: "job",
      message: "do it",
      kind: "every",
      cronExpr: null,
      everySeconds: 60,
      atMs: null,
      enabled: true,
      deleteAfterRun: false,
      sessionId: null,
      createdAt: 1,
      lastRunAt: null,
      nextRunAt: 2,
      runCount: 0,
      lastError: null,
      providerId: "grok",
      modelId: "grok-4.5",
      personaId: "plugin-creator",
      runKind: "prompt",
      script: null,
    })
    expect(db.cronJobs("a")).toHaveLength(1)
    expect(db.cronJobById("j1", "a")?.modelId).toBe("grok-4.5")
    openDatabase(path)
  })
})

describe("usage ledger", () => {
  test("aggregates tokens by user, kind, and utc day", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "admin" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    const day = Math.floor(Date.now() / 86_400_000) * 86_400_000
    db.recordUsage({
      userId: "a",
      createdAt: day + 1000,
      kind: "chat",
      promptTokens: 10,
      completionTokens: 4,
      totalTokens: 14,
    })
    db.recordUsage({
      userId: "a",
      createdAt: day + 2000,
      kind: "embed",
      promptTokens: 3,
      completionTokens: 0,
      totalTokens: 3,
    })
    db.recordUsage({
      userId: "b",
      createdAt: day - 86_400_000,
      kind: "small",
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
    })
    const rows = db.usageGrouped(day)
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.kind === "chat")?.totalTokens).toBe(14)
    expect(db.usageGrouped(day, "b")).toHaveLength(0)
    db.deleteUser("a")
    expect(db.userById("a")).toBeNull()
    expect(db.usageGrouped(0).every((row) => row.userId !== "a")).toBe(true)
  })

  test("migrates disabled and blocks invite revoke after use", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "admin" }))
    expect(db.listUsers()[0]?.disabled).toBe(false)
    db.setDisabled("a", true)
    expect(db.enabledAdminCount()).toBe(0)
    db.setRole("a", "user")
    db.forcePasswordReset("a")
    const next = db.userById("a")
    expect(next?.role).toBe("user")
    expect(next?.mustChangePassword).toBe(true)
    expect(next?.disabled).toBe(true)
    db.createInvite("code", null)
    expect(db.revokeInvite("code")).toBe(true)
    db.createInvite("used", null)
    expect(db.takeInvite("used")?.code).toBe("used")
    expect(db.revokeInvite("used")).toBe(false)
  })

  test("stores the OpenViking model provider", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    expect(db.getVikingProvider()).toBeNull()
    db.setVikingProvider({
      baseURL: "https://example.test/v1",
      apiKey: "secret",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-1",
      embedModel: "embed-up",
      embedDimension: 1024,
      vlmModel: "vlm-up",
      vlmSource: "custom",
      vlmProvider: "",
    })
    expect(db.getVikingProvider()).toEqual({
      baseURL: "https://example.test/v1",
      apiKey: "secret",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-1",
      embedModel: "embed-up",
      embedDimension: 1024,
      vlmModel: "vlm-up",
      vlmSource: "custom",
      vlmProvider: "",
    })
  })

  test("per-user OpenViking provider overrides the admin default", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    db.ensureDesktop({
      userId: "b",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    db.setVikingProvider({
      baseURL: "https://default.test/v1",
      apiKey: "default-key",
      embedProvider: "openai",
      embedAccountId: "",
      embedModel: "embed-default",
      embedDimension: 1536,
      vlmModel: "vlm-default",
      vlmSource: "custom",
      vlmProvider: "",
    })
    expect(db.getRawVikingProvider("a")).toBeNull()
    expect(db.getVikingProvider("a")).toEqual({
      baseURL: "https://default.test/v1",
      apiKey: "default-key",
      embedProvider: "openai",
      embedAccountId: "",
      embedModel: "embed-default",
      embedDimension: 1536,
      vlmModel: "vlm-default",
      vlmSource: "custom",
      vlmProvider: "",
    })
    db.setUserVikingProvider("a", {
      baseURL: "",
      apiKey: "own-key",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-own",
      embedModel: "embed-own",
      embedDimension: 768,
      vlmModel: "gpt-5-codex",
      vlmSource: "opencode",
      vlmProvider: "openai",
    })
    expect(db.getRawVikingProvider("a")).toEqual({
      baseURL: "",
      apiKey: "own-key",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-own",
      embedModel: "embed-own",
      embedDimension: 768,
      vlmModel: "gpt-5-codex",
      vlmSource: "opencode",
      vlmProvider: "openai",
    })
    expect(db.getVikingProvider("a")).toEqual({
      baseURL: "",
      apiKey: "own-key",
      embedProvider: "cloudflare-workers-ai",
      embedAccountId: "acct-own",
      embedModel: "embed-own",
      embedDimension: 768,
      vlmModel: "gpt-5-codex",
      vlmSource: "opencode",
      vlmProvider: "openai",
    })
    expect(db.getRawVikingProvider("b")).toBeNull()
    expect(db.getVikingProvider("b")?.baseURL).toBe("https://default.test/v1")
  })

  test("stores and clears the thinking effort", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.desktop("a")?.thinkingEffort).toBeNull()
    db.setThinkingEffort("a", "high")
    expect(db.desktop("a")?.thinkingEffort).toBe("high")
    db.setThinkingEffort("a", " medium ")
    expect(db.desktop("a")?.thinkingEffort).toBe("medium")
    db.setThinkingEffort("a", "")
    expect(db.desktop("a")?.thinkingEffort).toBeNull()
    db.setThinkingEffort("a", "xhigh")
    expect(db.desktop("a")?.thinkingEffort).toBe("xhigh")
    db.setThinkingEffort("a", null)
    expect(db.desktop("a")?.thinkingEffort).toBeNull()
  })

  test("stores a per-desktop image provider and clears it", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.getImageProvider("a")).toBeNull()
    db.setImageProvider("a", {
      provider: "cloudflare-workers-ai",
      accountId: "acct",
      apiKey: "secret",
      model: "@cf/black-forest-labs/flux-2-klein-9b",
    })
    expect(db.getImageProvider("a")).toEqual({
      provider: "cloudflare-workers-ai",
      accountId: "acct",
      apiKey: "secret",
      model: "@cf/black-forest-labs/flux-2-klein-9b",
    })
    db.clearImageProvider("a")
    expect(db.getImageProvider("a")).toBeNull()
  })

  test("stores a per-desktop video provider and clears it", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.getVideoProvider("a")).toBeNull()
    db.setVideoProvider("a", {
      provider: "openai",
      accountId: "",
      apiKey: "secret",
      model: "sora-2",
    })
    expect(db.getVideoProvider("a")).toEqual({
      provider: "openai",
      accountId: "",
      apiKey: "secret",
      model: "sora-2",
    })
    db.clearVideoProvider("a")
    expect(db.getVideoProvider("a")).toBeNull()
  })

  test("stores a per-desktop 3d model provider and clears it", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.getModel3dProvider("a")).toBeNull()
    db.setModel3dProvider("a", {
      provider: "meshy",
      accountId: "",
      apiKey: "secret",
      model: "meshy-5",
    })
    expect(db.getModel3dProvider("a")).toEqual({
      provider: "meshy",
      accountId: "",
      apiKey: "secret",
      model: "meshy-5",
    })
    db.clearModel3dProvider("a")
    expect(db.getModel3dProvider("a")).toBeNull()
  })

  test("stores a per-desktop system1 provider and clears it", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "t",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.getSystem1("a")).toBeNull()
    db.setSystem1("a", {
      provider: "laya",
      endpoint: "http://laya.example:8000/v1/systemone",
      apiKey: "",
      gatewayToken: "",
      model: "",
      accountId: "",
      gatewayId: "",
      slug: "",
    })
    expect(db.getSystem1("a")?.endpoint).toBe(
      "http://laya.example:8000/v1/systemone",
    )
    db.clearSystem1("a")
    expect(db.getSystem1("a")).toBeNull()
  })
})

describe("cron store", () => {
  function cron(
    partial: Partial<CronJob> & Pick<CronJob, "id" | "userId">,
  ): CronJob {
    return {
      name: "job",
      message: "do it",
      kind: "every",
      cronExpr: null,
      everySeconds: 3600,
      atMs: null,
      enabled: true,
      deleteAfterRun: false,
      sessionId: null,
      createdAt: 1000,
      lastRunAt: null,
      nextRunAt: 2000,
      runCount: 0,
      lastError: null,
      providerId: null,
      modelId: null,
      personaId: null,
      runKind: "prompt",
      script: null,
      ...partial,
    }
  }

  test("only one sweep owns a due occurrence and only its receipt closes it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-claims-"))
    const path = join(dir, "control.sqlite")
    const first = openDatabase(path)
    const second = openDatabase(path)
    try {
      const job = cron({ id: "task", userId: "alice" })
      first.createCronJob(job)
      const [snapshot] = second.dueCronJobs(2000)
      expect(first.claimCronOccurrence(job, 1999, 3000)).toBeNull()
      expect(first.claimCronOccurrence(job, 2000, 2000)).toBeNull()
      expect(
        first.claimCronOccurrence({ ...job, userId: "bob" }, 2000, 3000),
      ).toBeNull()
      const claim = first.claimCronOccurrence(job, 2000, 3000)
      if (!claim) throw Error("Unclaimed due job")
      expect(second.ownsCronDispatch(job, claim, 3000)).toBe(true)
      expect(second.ownsCronDispatch(job, "wrong", 3000)).toBe(false)
      expect(second.ownsCronDispatch(job, null, 3000)).toBe(false)
      expect(second.ownsDeferredPost(job, claim)).toBe(false)
      expect(second.claimCronOccurrence(snapshot, 2000, 3000)).toBeNull()
      expect(second.dueCronJobs(3000)).toEqual([])
      second.finishCronDispatch(job, "wrong")
      second.finishCronDispatch({ ...job, userId: "bob" }, claim)
      expect(first.dueCronJobs(3000)).toEqual([])
      first.finishCronDispatch(job, claim)
      expect(first.ownsCronDispatch(job, claim, 3000)).toBe(false)
      const [next] = second.dueCronJobs(3000)
      expect(next).toEqual({ ...snapshot, nextRunAt: 3000 })
      const nextId = second.claimCronOccurrence(next, 3000, 4000)
      if (!nextId) throw Error("Unclaimed next run")
      first.finishCronDispatch(job, claim)
      expect(first.dueCronJobs(4000)).toEqual([])
      second.finishCronDispatch(next, nextId)
      expect(first.recoverCronDispatches()).toBe(0)
      expect(first.dueCronJobs(4000)).toHaveLength(1)
    } finally {
      first.close()
      second.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("stale sweeps cannot undo edits, cancellation or a newer retry", () => {
    const db = openDatabase(":memory:")
    try {
      const job = cron({ id: "edit", userId: "alice" })
      db.createCronJob(job)
      db.updateCronJob(job.id, job.userId, { message: "changed" })
      expect(db.claimCronOccurrence(job, 2000, 3000)).toBeNull()
      const [edited] = db.dueCronJobs(2000)
      db.updateCronJob(job.id, job.userId, { enabled: false })
      expect(db.claimCronOccurrence(edited, 2000, 3000)).toBeNull()
      db.updateCronJob(job.id, job.userId, { enabled: true })
      const id = db.claimCronOccurrence(edited, 2000, 3000)
      if (!id) throw Error("Unclaimed edited job")
      expect(db.ownsCronDispatch(job, id, 3000)).toBe(false)
      expect(db.ownsCronDispatch(edited, id, 3000)).toBe(true)
      db.setCronNextRun(job.id, 3500)
      expect(db.ownsCronDispatch(edited, id, 3000)).toBe(false)
      db.finishCronDispatch(edited, id, true)
      expect(db.dueCronJobs(3499)).toEqual([])
      expect(db.dueCronJobs(3500)[0]).toMatchObject({
        message: "changed",
        lastError: expect.stringContaining("interrupted"),
      })
      db.setCronNextRun(job.id, 2000)
      expect(db.dueCronJobs(3500)).toHaveLength(1)
      db.deleteCronJob(job.id, job.userId)
      expect(db.claimCronOccurrence(edited, 2000, 3000)).toBeNull()
    } finally {
      db.close()
    }
  })

  test("creates, lists, updates, and deletes jobs per user", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.createCronJob(cron({ id: "j1", userId: "a" }))
    db.createCronJob(
      cron({
        id: "j2",
        userId: "a",
        name: "daily",
        kind: "cron",
        cronExpr: "0 9 * * *",
        everySeconds: null,
      }),
    )
    expect(db.cronJobs("a")).toHaveLength(2)
    expect(db.cronJobs("b")).toHaveLength(0)
    expect(db.cronJobById("j1", "b")).toBeNull()
    const one = db.cronJobById("j1", "a")
    expect(one?.kind).toBe("every")
    expect(one?.everySeconds).toBe(3600)

    const disabled = db.updateCronJob("j1", "a", { enabled: false })
    expect(disabled?.enabled).toBe(false)
    const renamed = db.updateCronJob("j1", "a", { name: "renamed" })
    expect(renamed?.name).toBe("renamed")
    expect(renamed?.enabled).toBe(false)
    const assigned = db.updateCronJob("j1", "a", {
      providerId: "grok",
      modelId: "grok-4.5",
      personaId: "plugin-creator",
    })
    expect(assigned?.providerId).toBe("grok")
    expect(assigned?.personaId).toBe("plugin-creator")
    const cleared = db.updateCronJob("j1", "a", {
      providerId: null,
      modelId: null,
      personaId: null,
    })
    expect(cleared?.modelId).toBeNull()
    expect(cleared?.personaId).toBeNull()
    expect(cleared?.name).toBe("renamed")
    expect(cleared?.runKind).toBe("prompt")
    const scripted = db.updateCronJob("j1", "a", {
      runKind: "both",
      script: "date",
    })
    expect(scripted?.runKind).toBe("both")
    expect(scripted?.script).toBe("date")
    expect(scripted?.message).toBe("do it")
    const auto = db.updateCronJob("j1", "a", {
      runKind: "auto",
      script: "check.sh",
    })
    expect(auto?.runKind).toBe("auto")
    expect(auto?.script).toBe("check.sh")

    expect(db.deleteCronJob("j1", "b")).toBe(false)
    expect(db.deleteCronJob("j1", "a")).toBe(true)
    expect(db.cronJobs("a")).toHaveLength(1)
  })

  test("updates replace the whole schedule in place", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createCronJob(cron({ id: "s1", userId: "a", everySeconds: 180 }))
    const toCron = db.updateCronJob("s1", "a", {
      kind: "cron",
      cronExpr: "0 * * * *",
      everySeconds: null,
      atMs: null,
      deleteAfterRun: false,
    })
    expect(toCron?.kind).toBe("cron")
    expect(toCron?.cronExpr).toBe("0 * * * *")
    expect(toCron?.everySeconds).toBeNull()
    expect(toCron?.atMs).toBeNull()
    expect(toCron?.deleteAfterRun).toBe(false)
    const toAt = db.updateCronJob("s1", "a", {
      kind: "at",
      atMs: 1_800_000_000_000,
      cronExpr: null,
      everySeconds: null,
      deleteAfterRun: true,
    })
    expect(toAt?.kind).toBe("at")
    expect(toAt?.atMs).toBe(1_800_000_000_000)
    expect(toAt?.cronExpr).toBeNull()
    expect(toAt?.deleteAfterRun).toBe(true)
    const toEvery = db.updateCronJob("s1", "a", {
      kind: "every",
      everySeconds: 3600,
      atMs: null,
      deleteAfterRun: false,
    })
    expect(toEvery?.kind).toBe("every")
    expect(toEvery?.everySeconds).toBe(3600)
    expect(toEvery?.atMs).toBeNull()
    expect(toEvery?.deleteAfterRun).toBe(false)
    // Unrelated updates keep the schedule.
    const untouched = db.updateCronJob("s1", "a", { name: "keep" })
    expect(untouched?.kind).toBe("every")
    expect(untouched?.everySeconds).toBe(3600)
  })

  test("returns due jobs and records runs, sessions, and next runs", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createCronJob(cron({ id: "due", userId: "a", nextRunAt: 500 }))
    db.createCronJob(cron({ id: "later", userId: "a", nextRunAt: 5000 }))
    db.createCronJob(
      cron({ id: "off", userId: "a", nextRunAt: 100, enabled: false }),
    )
    const due = db.dueCronJobs(1000)
    expect(due.map((job) => job.id)).toEqual(["due"])

    db.setCronNextRun("due", 9000)
    expect(db.dueCronJobs(1000)).toHaveLength(0)

    db.recordCronRun("due", null)
    db.recordCronRun("due", "prompt failed (500)")
    db.setCronSession("due", "ses_1")
    const after = db.cronJobById("due", "a")
    expect(after?.runCount).toBe(2)
    expect(after?.lastError).toBe("prompt failed (500)")
    expect(after?.sessionId).toBe("ses_1")
    expect(after?.lastRunAt).toBeGreaterThan(0)
  })

  test("publishes unread notices and marks them viewed", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.createCronNotice({
      id: "n1",
      userId: "a",
      jobId: "j1",
      jobName: "daily",
      runSessionId: "run",
      summary: null,
      createdAt: 1,
      viewedAt: null,
    })
    expect(db.pendingCronNotices().map((notice) => notice.id)).toEqual(["n1"])
    expect(db.unreadCronNotices("a")).toHaveLength(0)
    expect(db.settleCronNotice("n1", "found 2 items")).toBe(true)
    expect(db.pendingCronNotices()).toHaveLength(0)
    expect(db.unreadCronNotices("a")[0]?.summary).toBe("found 2 items")
    expect(db.unreadCronNotices("b")).toHaveLength(0)

    db.createCronNotice({
      id: "n2",
      userId: "a",
      jobId: "j1",
      jobName: "daily",
      runSessionId: "run2",
      summary: null,
      createdAt: 2,
      viewedAt: null,
    })
    expect(db.settleCronNotice("n2", "found 2 items")).toBe(true)
    expect(db.cronNoticeById("n2")).toBeNull()
    expect(db.unreadCronNotices("a")).toHaveLength(1)

    db.createCronNotice({
      id: "n2b",
      userId: "a",
      jobId: "j1",
      jobName: "daily",
      runSessionId: "run3",
      summary: null,
      createdAt: 2,
      viewedAt: null,
    })
    expect(db.settleCronNotice("n2b", "different result")).toBe(true)
    expect(db.cronNoticeById("n2b")?.summary).toBe("different result")
    db.viewCronNotice("n2b", "a")
    db.viewCronNotice("n1", "a")
    expect(db.unreadCronNotices("a")).toHaveLength(0)

    db.createCronNotice({
      id: "n3",
      userId: "a",
      jobId: "j1",
      jobName: "daily",
      runSessionId: null,
      summary: "done",
      createdAt: 3,
      viewedAt: null,
    })
    db.viewCronNotice("n3", "b")
    expect(db.unreadCronNotices("a")).toHaveLength(1)
    db.viewCronNotice("n3", "a")
    expect(db.unreadCronNotices("a")).toHaveLength(0)
    db.deleteUser("a")
    expect(db.cronNoticeById("n3")).toBeNull()
  })

  test("deferred post jobs hold one slot per target and keep their outcome notice (#285)", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    const post = (id: string, userId: string, atMs: number) =>
      cron({
        id,
        userId,
        name: "deferred-post ses_x",
        kind: "at",
        cronExpr: null,
        everySeconds: null,
        atMs,
        deleteAfterRun: true,
        runKind: "post",
        targetSessionId: "ses_x",
      })
    db.createCronJob(post("p1", "a", 5000))
    db.createCronJob(cron({ id: "plain", userId: "a" }))
    expect(db.cronJobById("p1", "a")).toMatchObject({
      runKind: "post",
      targetSessionId: "ses_x",
      kind: "at",
      deleteAfterRun: true,
    })
    // Rows outside the post kind read a null target, never undefined.
    expect(db.cronJobById("plain", "a")?.targetSessionId).toBeNull()
    expect(db.postJobsForTarget("a", "ses_x").map((job) => job.id)).toEqual([
      "p1",
    ])
    // The slot is owner-scoped and keyed on the exact session.
    expect(db.postJobsForTarget("b", "ses_x")).toEqual([])
    expect(db.postJobsForTarget("a", "ses_other")).toEqual([])
    expect(db.dueCronJobs(6000).map((job) => job.id)).toContain("p1")

    // A fired one-shot keeps its outcome notice when the job row goes.
    db.createCronNotice({
      id: "n-post",
      userId: "a",
      jobId: "p1",
      jobName: "deferred-post ses_x",
      runSessionId: null,
      summary: "deferred relaunch delivered",
      createdAt: 1,
      viewedAt: null,
    })
    expect(db.deleteCronJob("p1", "a", { keepNotices: true })).toBe(true)
    expect(db.cronJobById("p1", "a")).toBeNull()
    expect(db.cronNoticeById("n-post")?.summary).toBe(
      "deferred relaunch delivered",
    )
    // The default still sweeps the job's notices, as every other caller expects.
    db.createCronNotice({
      id: "n-plain",
      userId: "a",
      jobId: "plain",
      jobName: "hourly",
      runSessionId: null,
      summary: "done",
      createdAt: 1,
      viewedAt: null,
    })
    expect(db.deleteCronJob("plain", "a")).toBe(true)
    expect(db.cronNoticeById("n-plain")).toBeNull()

    // Replacing or deleting a member clears its slot and nothing else.
    db.createCronJob(post("p2", "a", 9000))
    db.createCronJob({
      ...post("older", "a", 9500),
      createdAt: 900,
      enabled: false,
      nextRunAt: null,
    })
    db.createCronJob({ ...post("other", "a", 9000), targetSessionId: "ses_y" })
    db.createCronJob({ ...post("keep", "a", 9000), runKind: "prompt" })
    db.createCronJob(post("theirs", "b", 9000))
    expect(db.postJobsForTarget("a", "ses_x").map((job) => job.id)).toEqual([
      "older",
      "p2",
    ])
    expect(db.postJobsForTarget("", "ses_x")).toEqual([])
    expect(db.deleteCronJobsForTarget("a", "ses_x")).toBe(2)
    expect(db.postJobsForTarget("a", "ses_x")).toEqual([])
    expect(db.cronJobById("keep", "a")).not.toBeNull()
    expect(db.postJobsForTarget("a", "ses_y")).toHaveLength(1)
    expect(db.postJobsForTarget("b", "ses_x")).toHaveLength(1)
    expect(db.deleteCronJobsForTarget("b", "ses_y")).toBe(0)
  })

  test("maps llm tokens to user ids and cleans up on delete", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.ensureDesktop({
      userId: "a",
      llmToken: "tok-1",
      opencodePassword: "p",
      vikingKey: "v",
      selectedProvider: null,
      selectedModel: null,
      thinkingEffort: null,
      lastActiveAt: 1,
    })
    expect(db.userIdByLlmToken("tok-1")).toBe("a")
    expect(db.userIdByLlmToken("nope")).toBeNull()
    db.createCronJob(cron({ id: "j1", userId: "a" }))
    db.createPersona({
      id: "p1",
      userId: "a",
      name: "Chef",
      instruction: "cook",
      skills: null,
      skillsExtra: null,
      skillsNone: false,
      mcp: null,
      mcpExtra: null,
      mcpNone: false,
      createdAt: 1,
    })
    db.setThreadPersona("a", "ses", "p1")
    db.deleteUser("a")
    expect(db.cronJobs("a")).toHaveLength(0)
    expect(db.personas("a")).toHaveLength(0)
    expect(db.threadPersonas("a")).toHaveLength(0)
  })
})

describe("personas", () => {
  test("legacy persona data and bindings survive account-local IDs and reopen", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const legacy = new Database(path)
    legacy.exec(`CREATE TABLE personas (
      id TEXT PRIMARY KEY, user_id TEXT, name TEXT, instruction TEXT,
      skills TEXT, skills_extra TEXT, mcp TEXT, mcp_extra TEXT,
      skills_none INTEGER, mcp_none INTEGER, created_at INTEGER
    ); INSERT INTO personas VALUES (
      'designer', 'a', 'Design', 'draw', '["media"]', '["preview"]', NULL, NULL, 0, 1, 100
    )`)
    legacy.close()
    const db = openDatabase(path)
    const source = db.personaById("designer", "a")
    if (!source) throw new Error("lost legacy persona")
    expect(source).toMatchObject({
      skills: ["media"],
      skillsExtra: ["preview"],
      mcpNone: true,
      createdAt: 100,
    })
    db.setThreadPersona("a", "chat", "designer")
    db.createPersona({ ...source, userId: "b", instruction: "sketch" })
    db.close()
    const reopened = openDatabase(path)
    expect(reopened.threadPersona("a", "chat")?.personaId).toBe("designer")
    expect(reopened.personaById("designer", "b")?.instruction).toBe("sketch")
    reopened.deletePersona("designer", "b")
    expect(reopened.personaById("designer", "a")).toEqual(source)
    reopened.close()
  })

  test("stores customs and clears thread assignments on delete", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createPersona({
      id: "p1",
      userId: "a",
      name: "Chef",
      instruction: "cook simply",
      skills: null,
      skillsExtra: null,
      skillsNone: false,
      mcp: null,
      mcpExtra: null,
      mcpNone: false,
      createdAt: 1,
    })
    db.setThreadPersona("a", "ses", "p1")
    expect(db.threadPersona("a", "ses")?.personaId).toBe("p1")
    db.setThreadPersona("a", "ses", "plugin-creator")
    expect(db.threadPersona("a", "ses")?.personaId).toBe("plugin-creator")
    db.setThreadPersona("a", "ses", "p1")
    expect(
      db.updatePersona("p1", "a", { name: "Cook", instruction: "shorter" })
        ?.name,
    ).toBe("Cook")
    expect(db.deletePersona("p1", "a")).toBe(true)
    expect(db.personaById("p1", "a")).toBeNull()
    expect(db.threadPersona("a", "ses")).toBeNull()
  })

  test("thread model picks roundtrip, update in place, and clear", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    expect(db.threadModel("a", "ses")).toBeNull()
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    expect(db.threadModel("a", "ses")).toEqual({
      userId: "a",
      sessionId: "ses",
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: null,
    })
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: null,
      modelId: null,
      effort: "low",
    })
    expect(db.threadModel("a", "ses")?.effort).toBe("low")
    expect(db.threadModel("a", "ses")?.providerId).toBeNull()
    db.setThreadModel({
      userId: "a",
      sessionId: "ses-2",
      providerId: "prov",
      modelId: "plain",
      effort: null,
    })
    expect(db.threadModels("a")).toHaveLength(2)
    expect(db.threadModels("b")).toHaveLength(0)
    db.clearThreadModel("a", "ses")
    expect(db.threadModel("a", "ses")).toBeNull()
    expect(db.threadModels("a")).toHaveLength(1)
    db.deleteUser("a")
    expect(db.threadModels("a")).toHaveLength(0)
  })

  test("the thread's agent binding roundtrips and survives model-only saves", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    // An agent-only row: the member started with steps:"unlimited" and no
    // model pick.
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    expect(db.threadModel("a", "ses")).toEqual({
      userId: "a",
      sessionId: "ses",
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build-unlimited",
    })
    // A caller that omits the agent (the dashboard model pickers) keeps the
    // stored binding instead of clearing it.
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
    })
    expect(db.threadModel("a", "ses")).toEqual({
      userId: "a",
      sessionId: "ses",
      providerId: "prov",
      modelId: "reasoner",
      effort: "high",
      agent: "build-unlimited",
    })
    // An explicit switch and an explicit clear both land.
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: null,
      modelId: null,
      effort: null,
      agent: "build",
    })
    expect(db.threadModel("a", "ses")?.agent).toBe("build")
    db.setThreadModel({
      userId: "a",
      sessionId: "ses",
      providerId: null,
      modelId: null,
      effort: null,
      agent: null,
    })
    expect(db.threadModel("a", "ses")?.agent).toBeNull()
    db.clearThreadModel("a", "ses")
    expect(db.threadModel("a", "ses")).toBeNull()
  })

  test("sandbox profiles and threads roundtrip; token lookup and wipes work", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.saveSandboxProfile({
      id: "sp1",
      userId: "a",
      name: "locked",
      profile: "{}",
      createdAt: 1,
      updatedAt: 1,
    })
    db.saveSandboxProfile({
      id: "sp1",
      userId: "a",
      name: "locked",
      profile: '{"network":"off"}',
      createdAt: 1,
      updatedAt: 2,
    })
    expect(db.sandboxProfiles("a")).toHaveLength(1)
    expect(db.sandboxProfileByName("a", "locked")?.profile).toBe(
      '{"network":"off"}',
    )
    expect(db.sandboxProfileByName("a", "nope")).toBeNull()
    db.createSandboxThread({
      id: "sb1",
      userId: "a",
      sessionId: null,
      profileId: "sp1",
      profile: "{}",
      container: "ob-sbx-a-sb1",
      network: "ob-sbx-sb1",
      tokenHash: "hash1",
      state: "starting",
      createdAt: 1,
      expiresAt: 100,
      lastActiveAt: 1,
    })
    expect(db.sandboxByTokenHash("hash1")?.id).toBe("sb1")
    expect(db.sandboxByTokenHash("other")).toBeNull()
    db.updateSandboxThread("sb1", { sessionId: "ses-x", state: "running" })
    expect(db.sandboxBySession("ses-x")?.id).toBe("sb1")
    expect(db.liveSandboxes("a")).toHaveLength(1)
    expect(db.liveSandboxes("b")).toHaveLength(0)
    db.updateSandboxThread("sb1", { state: "destroyed" })
    expect(db.liveSandboxes("a")).toHaveLength(0)
    db.deleteUser("a")
    expect(db.sandboxProfiles("a")).toHaveLength(0)
    expect(db.sandboxByTokenHash("hash1")).toBeNull()
  })

  test("skill allowlists roundtrip and an update keeps extras", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createPersona({
      id: "p1",
      userId: "a",
      name: "Chef",
      instruction: "cook simply",
      skills: ["research", "media"],
      skillsExtra: ["preview"],
      skillsNone: false,
      mcp: null,
      mcpExtra: null,
      mcpNone: false,
      createdAt: 1,
    })
    expect(db.personaById("p1", "a")?.skills).toEqual(["research", "media"])
    expect(db.personaById("p1", "a")?.skillsExtra).toEqual(["preview"])
    // present-set update: replacing skills keeps the untouched extras
    db.updatePersona("p1", "a", { skills: ["research"] })
    const updated = db.personaById("p1", "a")
    expect(updated?.skills).toEqual(["research"])
    expect(updated?.skillsExtra).toEqual(["preview"])
    // null clears a list back to unrestricted
    db.updatePersona("p1", "a", { skillsExtra: null })
    expect(db.personaById("p1", "a")?.skillsExtra).toBeNull()
    db.updatePersona("p1", "a", { skills: null })
    expect(db.personaById("p1", "a")?.skills).toBeNull()
  })

  test("mcp allowlists roundtrip like skills", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createPersona({
      id: "p1",
      userId: "a",
      name: "Trader",
      instruction: "cook",
      skills: null,
      skillsExtra: null,
      skillsNone: false,
      mcp: ["Stock.Data"],
      mcpExtra: ["files"],
      mcpNone: false,
      createdAt: 1,
    })
    expect(db.personaById("p1", "a")?.mcp).toEqual(["Stock.Data"])
    expect(db.personaById("p1", "a")?.mcpExtra).toEqual(["files"])
    db.updatePersona("p1", "a", { mcp: ["stock"] })
    expect(db.personaById("p1", "a")?.mcp).toEqual(["stock"])
    expect(db.personaById("p1", "a")?.mcpExtra).toEqual(["files"])
    db.updatePersona("p1", "a", { mcp: null, mcpExtra: null })
    expect(db.personaById("p1", "a")?.mcp).toBeNull()
    expect(db.personaById("p1", "a")?.mcpExtra).toBeNull()
    // an explicitly empty list is the block-all state and survives storage
    db.updatePersona("p1", "a", { mcp: [] })
    expect(db.personaById("p1", "a")?.mcp).toEqual([])
  })

  test("built-in persona extras upsert per user and wipe with the user", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.setBuiltinPersonaScope("a", "plugin-creator", {
      skillsExtra: ["research"],
      mcpExtra: ["files"],
    })
    expect(db.builtinPersonaScopes("a")).toEqual([
      {
        userId: "a",
        personaId: "plugin-creator",
        skillsExtra: ["research"],
        skillsNone: false,
        mcpExtra: ["files"],
        mcpNone: false,
      },
    ])
    // other users and built-ins are untouched
    expect(db.builtinPersonaScopes("b")).toEqual([])
    // present-set / omitted-keep on the upsert
    db.setBuiltinPersonaScope("a", "plugin-creator", { skillsExtra: ["media"] })
    const scope = db.builtinPersonaScopes("a")[0]
    expect(scope?.skillsExtra).toEqual(["media"])
    expect(scope?.mcpExtra).toEqual(["files"])
    // null clears one list
    db.setBuiltinPersonaScope("a", "plugin-creator", { mcpExtra: null })
    expect(db.builtinPersonaScopes("a")[0]?.mcpExtra).toBeNull()
    // deleting the user removes the rows
    db.deleteUser("a")
    expect(db.builtinPersonaScopes("a")).toEqual([])
  })

  test("reopening remaps removed built-ins to the assistant", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const db = openDatabase(path)
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.setThreadPersona("a", "ses-old", "designer")
    db.setThreadPersona("a", "ses-keep", "plugin-creator")
    db.setBuiltinPersonaScope("a", "political-expert", {
      skillsExtra: ["research"],
    })
    db.createCronJob({
      id: "j1",
      userId: "a",
      name: "job",
      message: "do it",
      kind: "every",
      cronExpr: null,
      everySeconds: 3600,
      atMs: null,
      enabled: true,
      deleteAfterRun: false,
      sessionId: null,
      createdAt: 1000,
      lastRunAt: null,
      nextRunAt: 2000,
      runCount: 0,
      lastError: null,
      providerId: null,
      modelId: null,
      personaId: "software-designer",
      runKind: "prompt",
      script: null,
    })
    db.close()

    const reopened = openDatabase(path)
    // thread bindings point at the assistant (cron jobs store that as null)
    expect(reopened.threadPersona("a", "ses-old")?.personaId).toBe("assistant")
    expect(reopened.threadPersona("a", "ses-keep")?.personaId).toBe(
      "plugin-creator",
    )
    expect(reopened.cronJobs("a")[0]?.personaId).toBeNull()
    // scope rows for removed built-ins are dropped
    expect(reopened.builtinPersonaScopes("a")).toEqual([])
    reopened.close()
  })
})

describe("thread dirs", () => {
  test("creates, renames, assigns, and deletes folders per user", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.createThreadDir({
      id: "d1",
      userId: "a",
      name: "Billing",
      projectId: null,
      createdAt: 1,
    })
    expect(db.threadDirs("a")).toHaveLength(1)
    expect(db.threadDirs("b")).toHaveLength(0)
    expect(db.threadDirById("d1", "a")?.name).toBe("Billing")
    expect(db.threadDirById("d1", "b")).toBeNull()
    expect(db.threadDirByName("a", "billing")?.id).toBe("d1")
    expect(db.threadDirByName("a", "nope")).toBeNull()
    db.setThreadDir("a", "ses", "d1")
    expect(
      db.threadDirAssignments("a").map((row) => [row.sessionId, row.dirId]),
    ).toEqual([["ses", "d1"]])
    db.setThreadDir("a", "ses", "d1")
    expect(db.threadDirAssignments("a")).toHaveLength(1)
    expect(db.renameThreadDir("d1", "a", "Invoices")?.name).toBe("Invoices")
    expect(db.renameThreadDir("d1", "b", "X")).toBeNull()
    db.setThreadDir("a", "ses", null)
    expect(db.threadDirAssignments("a")).toHaveLength(0)
    db.setThreadDir("a", "ses", "d1")
    expect(db.deleteThreadDir("d1", "a")).toBe(true)
    expect(db.deleteThreadDir("d1", "a")).toBe(false)
    expect(db.threadDirById("d1", "a")).toBeNull()
    expect(db.threadDirAssignments("a")).toHaveLength(0)
  })

  test("a folder keeps a project reference and loses it with the project", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    const project = db.createVikingProject({
      id: "vp-1",
      slug: "core-api",
      name: "Core API",
      description: "",
      visibility: "company",
      accountId: "proj_core-api",
      createdBy: "a",
      createdAt: 1,
      updatedAt: 1,
      archivedAt: null,
    })
    db.createThreadDir({
      id: "d1",
      userId: "a",
      name: "Billing",
      projectId: project.id,
      createdAt: 1,
    })
    db.setThreadDir("a", "ses", "d1")
    expect(db.threadDirAssignment("a", "ses")?.dirId).toBe("d1")
    expect(db.threadDirAssignment("a", "nope")).toBeNull()
    expect(db.threadDirById("d1", "a")?.projectId).toBe(project.id)
    expect(db.setThreadDirProject("d1", "a", null)?.projectId).toBeNull()
    expect(db.setThreadDirProject("nope", "a", project.id)).toBeNull()
    db.setThreadDirProject("d1", "a", project.id)
    db.deleteVikingProject(project.id)
    expect(db.threadDirById("d1", "a")?.projectId).toBeNull()
  })

  test("clears the assignment when a thread is deleted", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createThreadDir({
      id: "d1",
      userId: "a",
      name: "Work",
      projectId: null,
      createdAt: 1,
    })
    db.setThreadDir("a", "ses", "d1")
    db.clearThreadDir("a", "ses")
    expect(db.threadDirAssignments("a")).toHaveLength(0)
  })

  test("reset wipes the folders and assignments", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createThreadDir({
      id: "d1",
      userId: "a",
      name: "Work",
      projectId: null,
      createdAt: 1,
    })
    db.setThreadDir("a", "ses", "d1")
    db.resetDesktopState("a")
    expect(db.threadDirs("a")).toHaveLength(0)
    expect(db.threadDirAssignments("a")).toHaveLength(0)
  })
})

for (const reset of ["resetDesktopState", "deleteUser"] as const) {
  test(reset + " clears only that account's plugin delivery journal", () => {
    const db = openDatabase(":memory:")
    for (const id of ["a", "b"]) {
      db.createUser(user({ id, email: id + "@localhost", role: "user" }))
      db.setSetting("plugin_delivery:" + id, "pending-" + id)
    }
    db[reset]("a")
    expect(db.getSetting("plugin_delivery:a")).toBeNull()
    expect(db.getSetting("plugin_delivery:b")).toBe("pending-b")
  })
}

describe("recent thread titles", () => {
  test("newest first, per user, capped by the limit", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.setThreadTitle({
      userId: "a",
      sessionId: "s1",
      title: "Ancienne",
      author: "ob",
      createdAt: 100,
    })
    db.setThreadTitle({
      userId: "a",
      sessionId: "s2",
      title: "Récente",
      author: "user",
      createdAt: 200,
    })
    db.setThreadTitle({
      userId: "b",
      sessionId: "s3",
      title: "Autre compte",
      author: "ob",
      createdAt: 300,
    })
    const out = db.recentThreadTitles("a", 1)
    expect(out.map((row) => row.sessionId)).toEqual(["s2"])
    expect(db.recentThreadTitles("b", 8).map((row) => row.title)).toEqual([
      "Autre compte",
    ])
  })

  test("a title update moves the row by its new timestamp", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.setThreadTitle({
      userId: "a",
      sessionId: "s1",
      title: "Brouillon",
      author: "ob",
      createdAt: 100,
    })
    db.setThreadTitle({
      userId: "a",
      sessionId: "s1",
      title: "Nom final",
      author: "user",
      createdAt: 500,
    })
    const out = db.recentThreadTitles("a", 8)
    expect(out).toHaveLength(1)
    expect(out[0].title).toBe("Nom final")
  })
})

describe("plugin store", () => {
  function installed(
    partial: Partial<
      Parameters<ReturnType<typeof openDatabase>["createInstalledPlugin"]>[0]
    > &
      Pick<
        Parameters<ReturnType<typeof openDatabase>["createInstalledPlugin"]>[0],
        "id" | "userId" | "pluginId"
      >,
  ) {
    return {
      version: "1.0.0",
      manifest: "{}",
      readme: null,
      enabled: true,
      applied: "{}",
      createdAt: 1,
      updatedAt: 1,
      ...partial,
    }
  }

  test("stores, toggles, and uninstalls plugins per user", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.createInstalledPlugin(
      installed({ id: "r1", userId: "a", pluginId: "weather-pro" }),
    )
    expect(db.installedPlugins("a")).toHaveLength(1)
    expect(db.installedPlugins("b")).toHaveLength(0)
    expect(db.installedPlugin("a", "weather-pro")?.version).toBe("1.0.0")
    expect(db.installedPlugin("a", "weather-pro")?.applied.skills).toEqual([])

    expect(
      db.setInstalledPluginEnabled("a", "weather-pro", false)?.enabled,
    ).toBe(false)
    db.setInstalledPluginApplied("a", "weather-pro", {
      personaIds: ["p1"],
      cronJobIds: [],
      skills: ["weather"],
      keys: ["weatherapi"],
      tools: ["weather"],
      opencode: false,
    })
    expect(db.installedPlugin("a", "weather-pro")?.applied.personaIds).toEqual([
      "p1",
    ])
    const updated = db.updateInstalledPlugin("a", "weather-pro", {
      version: "1.1.0",
      manifest: "{}",
      readme: "# hi",
    })
    expect(updated?.version).toBe("1.1.0")
    expect(updated?.readme).toBe("# hi")
    expect(updated?.source).toBe("marketplace")
    expect(updated?.localPath).toBeNull()

    const local = db.updateInstalledPlugin("a", "weather-pro", {
      version: "1.1.0",
      manifest: "{}",
      readme: "# hi",
      source: "local",
      localPath: "/plugin/root",
    })
    expect(local?.source).toBe("local")
    expect(local?.localPath).toBe("/plugin/root")
    expect(db.installedPlugin("a", "weather-pro")?.source).toBe("local")

    db.setPluginSetting("a", "weather-pro", "units", "metric")
    expect(db.pluginSettings("a", "weather-pro")[0]?.value).toBe("metric")
    db.setPluginSetting("a", "weather-pro", "units", "imperial")
    expect(db.pluginSettings("a", "weather-pro")[0]?.value).toBe("imperial")
    expect(db.pluginSettings("b", "weather-pro")).toHaveLength(0)

    expect(db.deleteInstalledPlugin("a", "nope")).toBe(false)
    expect(db.deleteInstalledPlugin("a", "weather-pro")).toBe(true)
    expect(db.installedPlugins("a")).toHaveLength(0)
    expect(db.pluginSettings("a", "weather-pro")).toHaveLength(0)
  })

  test("webhook secrets are per install and optional", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createUser(user({ id: "b", email: "b@localhost", role: "user" }))
    db.createInstalledPlugin(
      installed({ id: "r1", userId: "a", pluginId: "weather-pro" }),
    )
    expect(db.installedPluginsByPluginId("weather-pro")).toHaveLength(1)
    expect(db.installedPluginsByPluginId("nope")).toHaveLength(0)
    expect(db.installedPlugin("a", "weather-pro")?.webhookToken).toBeNull()
    expect(
      db.setInstalledPluginWebhookToken("a", "weather-pro", "s3cret")
        ?.webhookToken,
    ).toBe("s3cret")
    expect(db.installedPluginsByPluginId("weather-pro")[0]?.webhookToken).toBe(
      "s3cret",
    )
    expect(
      db.setInstalledPluginWebhookToken("a", "weather-pro", null)?.webhookToken,
    ).toBeNull()
    db.createInstalledPlugin(
      installed({ id: "r2", userId: "b", pluginId: "weather-pro" }),
    )
    expect(db.installedPluginsByPluginId("weather-pro")).toHaveLength(2)
    expect(db.setInstalledPluginWebhookToken("a", "nope", "x")).toBeNull()
  })

  test("keeps app settings and cleans up plugins on user delete", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    expect(db.getSetting("plugin_install_policy")).toBeNull()
    db.setSetting("plugin_install_policy", "auto")
    expect(db.getSetting("plugin_install_policy")).toBe("auto")
    db.setSetting("plugin_install_policy", "manual")
    expect(db.getSetting("plugin_install_policy")).toBe("manual")

    db.createUser(user({ id: "a", email: "a@localhost", role: "user" }))
    db.createInstalledPlugin(
      installed({ id: "r1", userId: "a", pluginId: "weather-pro" }),
    )
    db.setPluginSetting("a", "weather-pro", "units", "metric")
    db.deleteUser("a")
    expect(db.installedPlugins("a")).toHaveLength(0)
    expect(db.pluginSettings("a", "weather-pro")).toHaveLength(0)
    expect(db.getSetting("plugin_install_policy")).toBe("manual")
  })
})

describe("thread message queue", () => {
  test("an acknowledgement removes only the submitted version, even after promotion", () => {
    const db = openDatabase(":memory:")
    try {
      const message = {
        id: "first",
        userId: "u",
        sessionId: "s",
        text: "first",
        files: "[]",
        createdAt: 1,
      }
      const first = db.enqueueThreadMessage(message)
      db.enqueueThreadMessage({ ...message, id: "second", text: "second" })
      db.enqueueThreadMessage({
        ...message,
        id: "notice",
        meta: '{"kind":"notice"}',
      })
      expect(db.threadQueueHeadId("other", "s")).toBeNull()
      expect(db.threadQueueAdmission("u", "other").size).toBe(0)
      expect(db.threadQueueAdmission("u", "s")).toMatchObject({
        size: 2,
        tail: { id: "second" },
      })
      expect(
        db.threadQueue("u", "s", { internalOnly: true }).map((row) => row.id),
      ).toEqual(["notice"])
      db.promoteThreadQueueItem("u", "second")
      db.updateThreadQueueItem("u", "first", { text: "edited", files: "[]" })
      db.acknowledgeThreadQueueItem(first)
      expect(db.threadQueueItem("u", "first")?.text).toBe("edited")
      db.acknowledgeThreadQueueItem({ ...first, text: "edited" })
      expect(db.threadQueueItem("u", "first")).toBeNull()
      expect(db.threadQueueHeadId("u", "s")).toBe("second")
    } finally {
      db.close()
    }
  })

  test("orders by enqueue, promotes to head, edits, deletes, clears", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    const at = 1_700_000_000_000
    db.enqueueThreadMessage({
      id: "q1",
      userId: "u1",
      sessionId: "s1",
      text: "first",
      files: "[]",
      createdAt: at,
    })
    db.enqueueThreadMessage({
      id: "q2",
      userId: "u1",
      sessionId: "s1",
      text: "second",
      files: "[]",
      createdAt: at,
    })
    db.enqueueThreadMessage({
      id: "q3",
      userId: "u1",
      sessionId: "s2",
      text: "other thread",
      files: "[]",
      createdAt: at,
    })
    expect(db.threadQueue("u1", "s1").map((row) => row.id)).toEqual([
      "q1",
      "q2",
    ])
    expect(db.threadQueueSessions("u1").sort()).toEqual(["s1", "s2"])
    db.enqueueThreadMessage({
      id: "q4",
      userId: "u2",
      sessionId: "s2",
      text: "other user",
      files: "[]",
      createdAt: at,
    })
    expect(
      db
        .threadQueuePairs()
        .map((row) => `${row.userId}/${row.sessionId}`)
        .sort(),
    ).toEqual(["u1/s1", "u1/s2", "u2/s2"])
    db.promoteThreadQueueItem("u1", "q2")
    expect(db.threadQueue("u1", "s1").map((row) => row.id)).toEqual([
      "q2",
      "q1",
    ])
    const edited = db.updateThreadQueueItem("u1", "q1", {
      text: "first, edited",
      files: "[]",
    })
    expect(edited?.text).toBe("first, edited")
    expect(db.threadQueueItem("u2", "q1")).toBeNull()
    db.deleteThreadQueueItem("u1", "q2")
    expect(db.threadQueue("u1", "s1").map((row) => row.id)).toEqual(["q1"])
    db.clearThreadQueue("u1", "s1")
    expect(db.threadQueue("u1", "s1")).toEqual([])
    expect(db.threadQueue("u1", "s2").map((row) => row.id)).toEqual(["q3"])
    db.createUser(user({ id: "u1", email: "u1@localhost", role: "user" }))
    db.deleteUser("u1")
    expect(db.threadQueue("u1", "s2")).toEqual([])
  })
})

describe("thread relay grants", () => {
  test("claims each use once, owner-scoped, with release and revoke (#134)", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "u1", email: "u1@localhost", role: "user" }))
    const row = {
      id: "g1",
      userId: "u1",
      targetSessionId: "s1",
      tokenHash: "h".repeat(64),
      remainingUses: 2,
      createdAt: 100,
      expiresAt: 10_000,
      revokedAt: null,
      lastUsedAt: null,
    }
    db.createThreadRelayGrant(row)
    expect(db.threadRelayGrantByHash("u1", row.tokenHash)?.id).toBe("g1")
    expect(db.threadRelayGrantByHash("u2", row.tokenHash)).toBeNull()
    expect(db.threadRelayGrants("u1", "s1").map((grant) => grant.id)).toEqual([
      "g1",
    ])
    expect(db.claimThreadRelayGrant("u2", "g1", 200)).toBeNull()
    expect(db.claimThreadRelayGrant("u1", "g1", 200)?.remainingUses).toBe(1)
    db.releaseThreadRelayGrant("u1", "g1")
    expect(db.threadRelayGrantById("u1", "g1")?.remainingUses).toBe(2)
    expect(db.claimThreadRelayGrant("u1", "g1", 300)?.remainingUses).toBe(1)
    expect(db.claimThreadRelayGrant("u1", "g1", 400)?.remainingUses).toBe(0)
    expect(db.claimThreadRelayGrant("u1", "g1", 500)).toBeNull()
    expect(db.revokeThreadRelayGrant("u1", "g1", 600)).toBe(true)
    expect(db.revokeThreadRelayGrant("u1", "g1", 700)).toBe(false)

    db.createThreadRelayGrant({
      ...row,
      id: "g2",
      tokenHash: "x".repeat(64),
      remainingUses: 1,
    })
    db.deleteThreadRelayGrantsForTarget("u1", "s1")
    expect(db.threadRelayGrants("u1")).toEqual([])
  })
})

describe("thread forks", () => {
  const watch = (
    db: ReturnType<typeof openDatabase>,
    id: string,
    creatorSessionId: string,
    subjectSessionId: string,
    createdAt: number,
  ) =>
    db.createDelegationWatch({
      id,
      userId: "u1",
      kind: "council",
      creatorSessionId,
      subjectSessionId,
      councilId: "c1",
      createdAt,
      wokenAt: null,
      pending: false,
    })

  test("one lineage row per branch, oldest first, cleared with the branch", () => {
    const db = openDatabase(":memory:")
    db.setThreadFork({
      userId: "u1",
      sessionId: "branch",
      sourceSessionId: "source",
      messageId: "m2",
      createdAt: 20,
    })
    db.setThreadFork({
      userId: "u1",
      sessionId: "other",
      sourceSessionId: "branch",
      messageId: "m9",
      createdAt: 30,
    })
    // The same branch split again replaces its row instead of stacking one.
    db.setThreadFork({
      userId: "u1",
      sessionId: "branch",
      sourceSessionId: "source",
      messageId: "m4",
      createdAt: 25,
    })
    expect(
      db.threadForks("u1").map((row) => [row.sessionId, row.messageId]),
    ).toEqual([
      ["branch", "m4"],
      ["other", "m9"],
    ])
    expect(db.threadForks("u2")).toEqual([])
    db.clearThreadFork("u1", "branch")
    expect(db.threadForks("u1").map((row) => row.sessionId)).toEqual(["other"])
  })

  test("re-homing moves the named watches only and keeps their wake state", () => {
    const db = openDatabase(":memory:")
    watch(db, "w1", "source", "member-1", 10)
    watch(db, "w2", "source", "member-2", 20)
    watch(db, "w3", "elsewhere", "member-3", 20)
    db.markDelegationsWoken("u1", ["w1"], 99)
    expect(
      db.rehomeDelegationWatches("u1", ["w1", "w3", "nope"], "branch"),
    ).toBe(2)
    expect(db.rehomeDelegationWatches("u1", [], "branch")).toBe(0)
    expect(
      db.delegationWatchesByCreator("u1", "branch").map((row) => row.id),
    ).toEqual(["w1", "w3"])
    expect(
      db.delegationWatchesByCreator("u1", "source").map((row) => row.id),
    ).toEqual(["w2"])
    expect(db.delegationWatchesBySubject("u1", "member-1")[0]?.wokenAt).toBe(99)
  })
})

describe("project rename", () => {
  test("rename keeps the id, path, and owner scoping (#95)", () => {
    const path = join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite")
    const db = openDatabase(path)
    db.createUser({
      id: "a",
      email: "a@localhost",
      passwordHash: "hash",
      role: "admin",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.createProject({
      id: "p1",
      userId: "a",
      name: "Old name",
      path: "/home/agent/workspace/old",
      createdAt: 1,
    })
    expect(db.renameProject("p1", "a", "New name")).toBe(true)
    expect(db.projectById("p1", "a")).toMatchObject({
      id: "p1",
      name: "New name",
      path: "/home/agent/workspace/old",
    })
    expect(db.renameProject("p1", "other", "Nope")).toBe(false)
    expect(db.renameProject("missing", "a", "Nope")).toBe(false)
  })
})

describe("shared viking projects and scoped pending skills", () => {
  test("creates projects, manages members and thread bindings, and cascades user deletion", () => {
    const db = openDatabase(":memory:")
    db.createUser({
      id: "u-admin",
      email: "admin@acme.test",
      passwordHash: "h",
      role: "admin",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    db.createUser({
      id: "u-emp",
      email: "emp@acme.test",
      passwordHash: "h",
      role: "user",
      createdAt: 2,
      mustChangePassword: false,
      disabled: false,
    })
    const project = db.createVikingProject({
      id: "vp-1",
      slug: "core-api",
      name: "Core API",
      description: "Main backend",
      visibility: "restricted",
      accountId: "proj_core-api",
      createdBy: "u-admin",
      createdAt: 10,
      updatedAt: 10,
      archivedAt: null,
    })
    expect(db.vikingProjectBySlug("core-api")?.id).toBe(project.id)
    db.setVikingProjectMember({
      projectId: project.id,
      userId: "u-emp",
      role: "viewer",
      addedBy: "u-admin",
      addedAt: 20,
    })
    expect(db.vikingProjectMember(project.id, "u-emp")?.role).toBe("viewer")
    db.setVikingProjectMember({
      projectId: project.id,
      userId: "u-emp",
      role: "editor",
      addedBy: "u-admin",
      addedAt: 30,
    })
    expect(db.vikingProjectMember(project.id, "u-emp")?.role).toBe("editor")
    db.setThreadVikingProject("u-emp", "ses-1", project.id)
    expect(db.threadVikingProject("u-emp", "ses-1")?.projectId).toBe(project.id)

    db.createProject({
      id: "lp-1",
      userId: "u-emp",
      name: "Local App",
      path: "/home/agent/workspace/local-app",
      createdAt: 15,
    })
    db.createThreadDir({
      id: "dir-local",
      userId: "u-emp",
      name: "Local Folder",
      projectId: "local:lp-1",
      createdAt: 16,
    })
    db.setThreadVikingProject("u-emp", "ses-local", "local:lp-1")
    expect(db.deleteProject("lp-1", "u-emp")).toBe(true)
    expect(db.threadDirById("dir-local", "u-emp")?.projectId).toBeNull()
    expect(db.threadVikingProject("u-emp", "ses-local")).toBeNull()

    db.setPendingSkill({
      userId: "u-emp",
      scope: "personal",
      name: "deploy",
      previousName: "",
      description: "personal deploy",
      body: "# personal",
      attempts: 0,
      lastError: "",
      createdAt: 1,
      updatedAt: 1,
    })
    db.setPendingSkill({
      userId: "u-emp",
      scope: "project:core-api",
      name: "deploy",
      previousName: "",
      description: "project deploy",
      body: "# project",
      attempts: 0,
      lastError: "",
      createdAt: 2,
      updatedAt: 2,
    })
    expect(db.pendingSkill("u-emp", "deploy", "personal")?.description).toBe(
      "personal deploy",
    )
    expect(
      db.pendingSkill("u-emp", "deploy", "project:core-api")?.description,
    ).toBe("project deploy")

    db.deleteUser("u-emp")
    expect(db.vikingProjectMember(project.id, "u-emp")).toBeNull()
    expect(db.threadVikingProject("u-emp", "ses-1")).toBeNull()
    expect(db.vikingProjectById(project.id)).not.toBeNull()

    db.deleteVikingProject(project.id)
    expect(db.vikingProjectById(project.id)).toBeNull()
  })
})

describe("thread drafts", () => {
  test("round-trips drafts with version conflict detection, soft tombstones, delta sync, and TTL pruning", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    const t0 = 1_700_000_000_000
    const created = db.upsertThreadDraft("u1", {
      id: "d_alpha1234",
      text: "Hello persona",
      personaId: "coder",
      dirId: "dir-1",
      projectId: "local:proj-1",
      unlimitedSteps: true,
      sandboxProfile: null,
      modelKey: "openai/gpt-5",
      effort: "high",
      now: t0,
    })
    expect(created.status).toBe("ok")
    if (created.status !== "ok") throw new Error("expected ok")
    expect(created.draft.version).toBe(1)
    expect(created.draft.personaId).toBe("coder")
    expect(created.draft.unlimitedSteps).toBe(true)

    // User isolation
    expect(db.threadDrafts("u2").drafts).toHaveLength(0)
    expect(db.threadDraftById("u2", "d_alpha1234")).toBeNull()

    // Versioned update succeeds with matching baseVersion
    const updated = db.upsertThreadDraft("u1", {
      id: "d_alpha1234",
      text: "Hello persona updated",
      personaId: "coder",
      dirId: "dir-1",
      projectId: "local:proj-1",
      unlimitedSteps: true,
      sandboxProfile: null,
      modelKey: "openai/gpt-5",
      effort: "high",
      baseVersion: 1,
      now: t0 + 100,
    })
    expect(updated.status).toBe("ok")
    if (updated.status !== "ok") throw new Error("expected ok")
    expect(updated.draft.version).toBe(2)

    // Stale baseVersion returns conflict with current server row
    const conflict = db.upsertThreadDraft("u1", {
      id: "d_alpha1234",
      text: "Stale edit",
      personaId: "assistant",
      dirId: null,
      projectId: null,
      unlimitedSteps: false,
      sandboxProfile: null,
      modelKey: null,
      effort: null,
      baseVersion: 1,
      now: t0 + 200,
    })
    expect(conflict.status).toBe("conflict")
    if (conflict.status !== "conflict") throw new Error("expected conflict")
    expect(conflict.draft.version).toBe(2)
    expect(conflict.draft.text).toBe("Hello persona updated")

    // Soft-delete leaves a tombstone for delta sync and removes from active list
    const tomb = db.deleteThreadDraft("u1", "d_alpha1234", t0 + 300)
    expect(tomb).toEqual({
      status: "deleted",
      tombstone: {
        id: "d_alpha1234",
        version: 3,
        deletedAt: t0 + 300,
      },
    })
    // Tombstoned draft ID can never be revived by a racing upsert
    const revive = db.upsertThreadDraft("u1", {
      id: "d_alpha1234",
      text: "Resurrect?",
      personaId: "coder",
      dirId: null,
      projectId: null,
      unlimitedSteps: false,
      sandboxProfile: null,
      modelKey: null,
      effort: null,
      now: t0 + 310,
    })
    expect(revive.status).toBe("conflict")
    if (revive.status === "conflict") {
      expect(revive.draft.deletedAt).toBe(t0 + 300)
    }

    // createTombstoneIfMissing blocks a late WS upsert for an un-synced draft
    const preTomb = db.deleteThreadDraft("u1", "d_never_synced", t0 + 320, {
      createTombstoneIfMissing: true,
    })
    expect(preTomb.status).toBe("deleted")
    expect(
      db.upsertThreadDraft("u1", {
        id: "d_never_synced",
        text: "Late WS frame",
        personaId: "assistant",
        dirId: null,
        projectId: null,
        unlimitedSteps: false,
        sandboxProfile: null,
        modelKey: null,
        effort: null,
        now: t0 + 325,
      }).status,
    ).toBe("conflict")

    expect(db.threadDrafts("u1", { now: t0 + 350 }).drafts).toHaveLength(0)
    // Same-millisecond inclusive gte(since) never misses edits at timestamp T
    const delta = db.threadDrafts("u1", { since: t0 + 300, now: t0 + 350 })
    expect(delta.full).toBe(false)
    expect(delta.drafts).toHaveLength(0)
    expect(delta.deleted.map((d) => d.id)).toContain("d_alpha1234")

    // Tombstone pruned after TTL and triggers full snapshot fallback
    const afterTtl = db.threadDrafts("u1", {
      since: t0,
      now: t0 + 15 * 24 * 60 * 60 * 1000,
    })
    expect(afterTtl.full).toBe(true)
    expect(afterTtl.deleted).toHaveLength(0)
  })

  test("cascades persona, folder, project, sandbox profile, reset, and user deletes", () => {
    const db = openDatabase(
      join(mkdtempSync(join(tmpdir(), "ob-")), "bot.sqlite"),
    )
    db.createUser(user({ id: "u1", email: "u1@localhost", role: "user" }))
    db.createPersona({
      id: "p-custom",
      userId: "u1",
      name: "Reviewer",
      instruction: "Review code",
      createdAt: 1,
      skills: null,
      skillsExtra: null,
      skillsNone: false,
      mcp: null,
      mcpExtra: null,
      mcpNone: false,
    })
    db.createThreadDir({
      id: "dir-1",
      userId: "u1",
      name: "Work",
      projectId: null,
      createdAt: 1,
    })
    db.createProject({
      id: "proj-1",
      userId: "u1",
      name: "My App",
      path: "/home/agent/project/app",
      createdAt: 1,
    })
    db.saveSandboxProfile({
      id: "sb-1",
      userId: "u1",
      name: "locked-down",
      profile: "{}",
      createdAt: 1,
      updatedAt: 1,
    })

    // Draft with text + options + a persona-only draft (auto-tombstoned on persona delete)
    const futureTs = Date.now() + 5_000
    db.upsertThreadDraft("u1", {
      id: "d_cascade123",
      text: "Check this",
      personaId: "p-custom",
      dirId: "dir-1",
      projectId: "local:proj-1",
      unlimitedSteps: false,
      sandboxProfile: "locked-down",
      modelKey: null,
      effort: null,
      now: futureTs,
    })
    db.upsertThreadDraft("u1", {
      id: "d_persona_only",
      text: "",
      personaId: "p-custom",
      dirId: null,
      projectId: null,
      unlimitedSteps: false,
      sandboxProfile: null,
      modelKey: null,
      effort: null,
      now: futureTs,
    })

    // Monotonic updatedAt advances even when existing updatedAt > Date.now()
    db.deletePersona("p-custom", "u1")
    const afterPersona = db.threadDraftById("u1", "d_cascade123")
    expect(afterPersona?.personaId).toBe("assistant")
    expect((afterPersona?.updatedAt ?? 0) > futureTs).toBe(true)
    // Persona-only draft became meaningless -> auto-tombstoned!
    expect(db.threadDraftById("u1", "d_persona_only")).toBeNull()
    expect(
      db.threadDraftById("u1", "d_persona_only", true)?.deletedAt,
    ).not.toBeNull()

    db.deleteThreadDir("dir-1", "u1")
    expect(db.threadDraftById("u1", "d_cascade123")?.dirId).toBeNull()

    db.deleteProject("proj-1", "u1")
    expect(db.threadDraftById("u1", "d_cascade123")?.projectId).toBeNull()

    db.deleteSandboxProfile("u1", "sb-1")
    expect(db.threadDraftById("u1", "d_cascade123")?.sandboxProfile).toBeNull()

    // resetDesktopState soft-tombstones drafts so delta sync informs clients
    const beforeReset = db.threadDraftById("u1", "d_cascade123")!.updatedAt
    db.resetDesktopState("u1")
    expect(db.threadDrafts("u1").drafts).toHaveLength(0)
    const resetDelta = db.threadDrafts("u1", { since: beforeReset + 1 })
    expect(resetDelta.deleted.map((d) => d.id)).toContain("d_cascade123")

    db.upsertThreadDraft("u1", {
      id: "d_userdel123",
      text: "Bye",
      personaId: "assistant",
      dirId: null,
      projectId: null,
      unlimitedSteps: false,
      sandboxProfile: null,
      modelKey: null,
      effort: null,
      now: futureTs + 1000,
    })
    db.deleteUser("u1")
    expect(db.threadDrafts("u1").drafts).toHaveLength(0)
  })
})

describe("thread screen outcomes", () => {
  test("persists, updates, clears, and cascades on reset/user deletion", () => {
    const db = openDatabase(":memory:")
    db.createUser({
      id: "u1",
      email: "u1@example.test",
      passwordHash: "h",
      role: "user",
      createdAt: 1,
      mustChangePassword: false,
      disabled: false,
    })
    expect(db.threadScreenOutcome("u1", "ses_1")).toBeNull()
    db.setThreadScreenOutcome({
      userId: "u1",
      sessionId: "ses_1",
      stamp: "id:msg_1",
      kind: "later",
      updatedAt: 100,
    })
    expect(db.threadScreenOutcome("u1", "ses_1")).toEqual({
      userId: "u1",
      sessionId: "ses_1",
      stamp: "id:msg_1",
      kind: "later",
      updatedAt: 100,
    })
    db.setThreadScreenOutcome({
      userId: "u1",
      sessionId: "ses_1",
      stamp: "id:msg_1",
      kind: "done",
      updatedAt: 200,
    })
    expect(db.threadScreenOutcome("u1", "ses_1")).toEqual({
      userId: "u1",
      sessionId: "ses_1",
      stamp: "id:msg_1",
      kind: "done",
      updatedAt: 200,
    })
    expect(db.threadScreenOutcome("u2", "ses_1")).toBeNull()
    db.clearThreadScreenOutcome("u1", "ses_1")
    expect(db.threadScreenOutcome("u1", "ses_1")).toBeNull()

    db.setThreadScreenOutcome({
      userId: "u1",
      sessionId: "ses_2",
      stamp: "id:msg_2",
      kind: "later",
      updatedAt: 300,
    })
    db.resetDesktopState("u1")
    expect(db.threadScreenOutcome("u1", "ses_2")).toBeNull()

    db.setThreadScreenOutcome({
      userId: "u1",
      sessionId: "ses_3",
      stamp: "id:msg_3",
      kind: "done",
      updatedAt: 400,
    })
    db.deleteUser("u1")
    expect(db.threadScreenOutcome("u1", "ses_3")).toBeNull()
  })
})
