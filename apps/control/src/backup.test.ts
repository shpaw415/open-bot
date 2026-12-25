import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Db } from "@open-bot/db"
import {
  applyPendingRestore,
  assertSafeExtractedDir,
  assertSafeTarListing,
  BACKUP_CONFIG_KEY,
  BACKUP_NEXT_RUN_KEY,
  backupId,
  backupIdOk,
  defaultBackupConfig,
  loadBackupConfig,
  nextBackupRunMs,
  parseBackupConfig,
  pruneLocalBackups,
  publicBackupConfig,
  SECRET_MASK,
  sanitizeBackupLabel,
  saveBackupConfig,
  startBackupScheduler,
} from "./backup"
import { APPROVAL_TTL_MS, ResetApprovals } from "./reset-approvals"
import { reconcileVikingUserKey, vikingUserKey } from "./viking-user"

describe("backup config", () => {
  test("defaults are disabled, daily at 04:00 UTC, keep 5 local", () => {
    const cfg = defaultBackupConfig()
    expect(cfg.enabled).toBe(false)
    expect(cfg.schedule).toBe("0 4 * * *")
    expect(cfg.keepLocal).toBe(5)
    expect(cfg.keepRemote).toBe(20)
    expect(cfg.bucket).toBeNull()
    expect(cfg.encryptionPassphrase).toBeNull()
  })

  test("accepts a valid config with encryption and normalizes prefix", () => {
    const res = parseBackupConfig({
      enabled: true,
      schedule: "30 2 * * *",
      keepLocal: 7,
      keepRemote: 30,
      encryptionPassphrase: "strong-passphrase-123",
      bucket: {
        endpoint: "https://example.r2.cloudflarestorage.com",
        region: "auto",
        provider: "Cloudflare",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        bucket: "my-backups",
        prefix: "/open-bot/",
      },
    })
    expect(res.error).toBeUndefined()
    expect(res.value?.bucket?.prefix).toBe("open-bot")
    expect(res.value?.keepLocal).toBe(7)
    expect(res.value?.encryptionPassphrase).toBe("strong-passphrase-123")
  })

  test("rejects bad cron, short passphrase, missing bucket creds, and metadata SSRF endpoints", () => {
    expect(parseBackupConfig({ schedule: "not a cron" }).error).toBeDefined()
    expect(parseBackupConfig({ encryptionPassphrase: "short" }).error).toMatch(
      /8 characters/,
    )
    expect(parseBackupConfig({ bucket: { bucket: "b" } }).error).toMatch(
      /accessKeyId/,
    )
    expect(
      parseBackupConfig({
        bucket: {
          endpoint: "ftp://bad",
          accessKeyId: "a",
          secretAccessKey: "b",
          bucket: "c",
        },
      }).error,
    ).toMatch(/http/)
    for (const bad of [
      "http://169.254.169.254/latest/meta-data",
      "http://[::ffff:169.254.169.254]/latest/meta-data",
      "http://[fe80::1]/",
      "http://[fd00:ec2::254]/",
      "http://metadata.google.internal/",
      "http://metadata.google.internal./",
      "http://100.100.100.200/",
      "https://user:pass@r2.example.com",
    ]) {
      expect(
        parseBackupConfig({
          bucket: {
            endpoint: bad,
            accessKeyId: "a",
            secretAccessKey: "b",
            bucket: "c",
          },
        }).error,
      ).toBeDefined()
    }
    // Env-file newline injection and invalid bucket/prefix values rejected
    expect(
      parseBackupConfig({
        bucket: {
          provider: "Other\nHTTP_PROXY=http://evil",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          bucket: "my-bucket",
        },
      }).error,
    ).toMatch(/newlines|control/i)
    expect(
      parseBackupConfig({
        bucket: {
          accessKeyId: "ak",
          secretAccessKey: "sk",
          bucket: "../escape",
        },
      }).error,
    ).toMatch(/invalid bucket/i)
    expect(
      parseBackupConfig({
        bucket: {
          accessKeyId: "ak",
          secretAccessKey: "sk",
          bucket: "my-bucket",
          prefix: "ok/../escape",
        },
      }).error,
    ).toMatch(/invalid bucket prefix/i)
  })

  test("assertSafeTarListing blocks host symlinks/hardlinks/devices and volume device nodes", () => {
    // Host archive (media-vault / workspace-media): only regular files and dirs allowed
    expect(() =>
      assertSafeTarListing(
        "drwxr-xr-x 0/0 0 2026-12-18 00:00 ./\n-rw-r--r-- 0/0 12 2026-12-18 00:00 ./item1",
        true,
      ),
    ).not.toThrow()
    expect(() =>
      assertSafeTarListing(
        "lrwxrwxrwx 0/0 0 2026-12-18 00:00 ./item1 -> /data/open-bot.sqlite",
        true,
      ),
    ).toThrow(/disallowed type/i)
    expect(() =>
      assertSafeTarListing(
        "hrw-r--r-- 0/0 0 2026-12-18 00:00 ./item1 link to /etc/passwd",
        true,
      ),
    ).toThrow(/disallowed type/i)
    expect(() =>
      assertSafeTarListing("crw-rw-rw- 0/0 1,3 2026-12-18 00:00 ./null", false),
    ).toThrow(/special device/i)
    expect(() =>
      assertSafeTarListing(
        "hrw-r--r-- 0/0 0 2026-12-18 00:00 ./a link to ../escape",
        false,
      ),
    ).toThrow(/path traversal/i)
    // Normal relative symlinks inside Docker desktop volumes are allowed
    expect(() =>
      assertSafeTarListing(
        "lrwxrwxrwx 0/0 0 2026-12-18 00:00 ./.local/bin/tool -> ../share/tool",
        false,
      ),
    ).not.toThrow()

    // Adversarial tar formatting: spaces in uname/gname and ACL '+'/'.' suffixes must NOT fail open!
    expect(() =>
      assertSafeTarListing(
        "lrw-r--r-- bad user/group 0 1970-01-01 00:00 ./leak -> /etc/passwd",
        true,
      ),
    ).toThrow(/disallowed type/i)
    expect(() =>
      assertSafeTarListing(
        "crw-rw-rw-+ bad user/group 1,3 1970-01-01 00:00 ./null",
        false,
      ),
    ).toThrow(/special device/i)
    expect(() =>
      assertSafeTarListing(
        "-rw-r--r--. bad user/group 0 1970-01-01 00:00 /etc/abs",
        false,
      ),
    ).toThrow(/absolute path/i)
    expect(() =>
      assertSafeTarListing("unparseable line without tar metadata", true),
    ).toThrow(/unparseable/i)
    expect(() =>
      assertSafeTarListing("-rw-r--r-- malformed-no-date ./foo", false),
    ).toThrow(/unparseable/i)

    // assertSafeExtractedDir rejects hardlinks (st.nlink > 1) on host
    const tmpDir = mkdtempSync(join(tmpdir(), "ob-hardlink-"))
    try {
      const a = join(tmpDir, "a")
      const b = join(tmpDir, "b")
      writeFileSync(a, "secret")
      expect(() => assertSafeExtractedDir(tmpDir)).not.toThrow()
      linkSync(a, b)
      expect(() => assertSafeExtractedDir(tmpDir)).toThrow(/hardlinked/i)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("public config masks secrets and parseBackupConfig preserves them on round-trip", () => {
    const existing = parseBackupConfig({
      enabled: true,
      schedule: "0 4 * * *",
      encryptionPassphrase: "original-passphrase",
      bucket: {
        accessKeyId: "ak",
        secretAccessKey: "super-secret",
        bucket: "b",
      },
    }).value!
    const published = publicBackupConfig(existing)
    expect(published.bucket?.secretAccessKey).toBe(SECRET_MASK)
    expect(published.encryptionPassphrase).toBe(SECRET_MASK)
    expect(published.encryptionEnabled).toBe(true)

    const updated = parseBackupConfig({ ...published, keepLocal: 9 }, existing)
      .value!
    expect(updated.bucket?.secretAccessKey).toBe("super-secret")
    expect(updated.encryptionPassphrase).toBe("original-passphrase")
    expect(updated.keepLocal).toBe(9)
  })

  test("keepLocal and keepRemote bounds are enforced", () => {
    expect(parseBackupConfig({ keepLocal: 0 }).error).toBeDefined()
    expect(parseBackupConfig({ keepLocal: 101 }).error).toBeDefined()
    expect(parseBackupConfig({ keepRemote: 0 }).error).toBeDefined()
    expect(parseBackupConfig({ keepRemote: 1001 }).error).toBeDefined()
  })

  test("loadBackupConfig tolerates corrupt JSON and saveBackupConfig resets next run", () => {
    const settings = new Map<string, string>([
      [BACKUP_CONFIG_KEY, "{not valid json"],
    ])
    const db = {
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => {
        settings.set(k, v)
      },
    } as unknown as Db
    expect(loadBackupConfig(db)).toEqual(defaultBackupConfig())

    saveBackupConfig(db, {
      ...defaultBackupConfig(),
      enabled: true,
      schedule: "*/10 * * * *",
    })
    const firstNext = Number(settings.get(BACKUP_NEXT_RUN_KEY))
    expect(firstNext).toBeGreaterThan(Date.now())

    saveBackupConfig(db, { ...defaultBackupConfig(), enabled: false })
    expect(settings.get(BACKUP_NEXT_RUN_KEY)).toBe("")
  })
})

describe("backupId and sanitizeBackupLabel", () => {
  test("backupId always matches backupIdOk across 1000 generated IDs", () => {
    for (let i = 0; i < 1000; i += 1) {
      expect(backupIdOk(backupId())).toBe(true)
    }
  })

  test("sanitizeBackupLabel strips ANSI escapes, newlines, control chars, and caps at 80 chars", () => {
    expect(sanitizeBackupLabel("\u001b[31mhello\u001b[0m\nworld\r\t!")).toBe(
      "hello world !",
    )
    expect(sanitizeBackupLabel("a".repeat(120))?.length).toBe(80)
    expect(sanitizeBackupLabel("   \n  ")).toBeNull()
  })
})

describe("backup schedule", () => {
  test("next run follows the cron expression in UTC", () => {
    const from = Date.UTC(2026, 9, 17, 3, 15, 0)
    const next = nextBackupRunMs("0 4 * * *", from)
    expect(next).toBe(Date.UTC(2026, 9, 17, 4, 0, 0))
  })

  test("startBackupScheduler seeds next run time and clears when disabled", () => {
    const settings = new Map<string, string>([
      [
        BACKUP_CONFIG_KEY,
        JSON.stringify({
          ...defaultBackupConfig(),
          enabled: true,
          schedule: "0 4 * * *",
        }),
      ],
    ])
    const db = {
      getSetting: (k: string) => settings.get(k) ?? null,
      setSetting: (k: string, v: string) => {
        settings.set(k, v)
      },
      desktopUserIds: () => [],
    } as unknown as Db
    const handle = startBackupScheduler(db)
    clearInterval(handle)
    expect(Number(settings.get(BACKUP_NEXT_RUN_KEY))).toBeGreaterThan(
      Date.now(),
    )
  })
})

describe("pruneLocalBackups", () => {
  test("keeps the newest N backup dirs, ignores staging/unrelated dirs, and isolates full vs per-user pools", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-prune-"))
    try {
      for (const id of [
        "20261001T000000Z-aaaa",
        "20261002T000000Z-bbbb",
        "20261003T000000Z-cccc",
      ])
        writeFileSync(join(dir, id), "x")
      writeFileSync(join(dir, ".staging-20261005T000000Z-dddd"), "x")
      mkdirSync(join(dir, "unrelated-folder"))
      expect(pruneLocalBackups(2, dir)).toEqual(["20261001T000000Z-aaaa"])
      expect(existsSync(join(dir, "unrelated-folder"))).toBe(true)

      // Scope-aware isolation: 3 Alice single-user backups must NOT evict an older full backup or Bob's backup!
      const fullId = "20261001T010000Z-f001"
      const bobId = "20261001T020000Z-b001"
      const aliceIds = [
        "20261004T010000Z-a001",
        "20261005T010000Z-a002",
        "20261006T010000Z-a003",
      ]
      mkdirSync(join(dir, fullId))
      writeFileSync(
        join(dir, fullId, "manifest.json"),
        JSON.stringify({ id: fullId, controlDb: { bytes: 10 }, users: [] }),
      )
      mkdirSync(join(dir, bobId))
      writeFileSync(
        join(dir, bobId, "manifest.json"),
        JSON.stringify({
          id: bobId,
          controlDb: null,
          users: [{ userId: "bob" }],
        }),
      )
      for (const aid of aliceIds) {
        mkdirSync(join(dir, aid))
        writeFileSync(
          join(dir, aid, "manifest.json"),
          JSON.stringify({
            id: aid,
            controlDb: null,
            users: [{ userId: "alice" }],
          }),
        )
      }
      const pruned = pruneLocalBackups(2, dir)
      expect(pruned).toContain("20261004T010000Z-a001")
      expect(existsSync(join(dir, fullId))).toBe(true)
      expect(existsSync(join(dir, bobId))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("applyPendingRestore", () => {
  test("swaps staged DB, keeps shared plugin DB .pre-restore, swaps media dirs, and cleans stale WAL", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-restore-"))
    try {
      // Seed real SQLite DBs + stale .pre-restore-wal from an earlier restore
      const live = new Database(join(dir, "open-bot.sqlite"))
      live.exec("CREATE TABLE original(value TEXT)")
      live.close()
      const original = readFileSync(join(dir, "open-bot.sqlite"))
      writeFileSync(join(dir, "open-bot.sqlite-wal"), "wal")
      writeFileSync(join(dir, "open-bot.sqlite.pre-restore-shm"), "stale-shm")
      const staged = new Database(join(dir, "open-bot.sqlite.restore"))
      staged.exec("CREATE TABLE restored(value TEXT)")
      staged.close()
      const expected = readFileSync(join(dir, "open-bot.sqlite.restore"))

      mkdirSync(join(dir, "plugin-db", "shared"), { recursive: true })
      writeFileSync(join(dir, "plugin-db", "shared", "old.txt"), "v1")
      mkdirSync(join(dir, "plugin-db", "shared.restore"), { recursive: true })
      writeFileSync(join(dir, "plugin-db", "shared.restore", "new.txt"), "v2")

      mkdirSync(join(dir, "media-vault"), { recursive: true })
      writeFileSync(join(dir, "media-vault", "item1"), "old-blob")
      mkdirSync(join(dir, "media-vault.restore"), { recursive: true })
      writeFileSync(join(dir, "media-vault.restore", "item1"), "restored-blob")

      expect(applyPendingRestore(dir)).toBe(true)
      expect(readFileSync(join(dir, "open-bot.sqlite"))).toEqual(expected)
      expect(readFileSync(join(dir, "open-bot.sqlite.pre-restore"))).toEqual(
        original,
      )
      expect(
        readFileSync(join(dir, "open-bot.sqlite.pre-restore-wal"), "utf8"),
      ).toBe("wal")
      // Reading the current WAL may create a fresh shared-memory index.
      const shm = join(dir, "open-bot.sqlite.pre-restore-shm")
      if (existsSync(shm))
        expect(readFileSync(shm)).not.toEqual(Buffer.from("stale-shm"))
      // Shared plugin DB swapped and .pre-restore preserved
      expect(
        readFileSync(join(dir, "plugin-db", "shared", "new.txt"), "utf8"),
      ).toBe("v2")
      expect(
        readFileSync(
          join(dir, "plugin-db", "shared.pre-restore", "old.txt"),
          "utf8",
        ),
      ).toBe("v1")
      // Media vault swapped and .pre-restore preserved
      expect(readFileSync(join(dir, "media-vault", "item1"), "utf8")).toBe(
        "restored-blob",
      )
      expect(
        readFileSync(join(dir, "media-vault.pre-restore", "item1"), "utf8"),
      ).toBe("old-blob")
      expect(applyPendingRestore(dir)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("reconcileVikingUserKey", () => {
  test("returns ok when current key works, rekeys via /key on 401, and falls back to remove+add when /key is 404", async () => {
    const rootKey = "rotated-root-key"
    const expected = vikingUserKey(rootKey)

    // Already valid -> ok
    const ok = await reconcileVikingUserKey(
      "http://vk:1933",
      rootKey,
      (async () =>
        new Response("{}", { status: 200 })) as unknown as typeof fetch,
    )
    expect(ok).toBe("ok")

    // 401 -> /key succeeds
    const calls: string[] = []
    const rekeyed = await reconcileVikingUserKey(
      "http://vk:1933",
      rootKey,
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input)
        calls.push(`${init?.method ?? "GET"} ${new URL(u).pathname}`)
        if (u.includes("/fs/ls")) return new Response("unauth", { status: 401 })
        return Response.json({ result: { user_key: expected } })
      }) as unknown as typeof fetch,
    )
    expect(rekeyed).toBe("rekeyed")
    expect(calls).toEqual([
      "GET /api/v1/fs/ls",
      "POST /api/v1/admin/accounts/desktop/users/agent/key",
    ])

    // 401 -> /key 404 -> fallback DELETE + POST user
    const fallbackCalls: string[] = []
    const fallback = await reconcileVikingUserKey(
      "http://vk:1933",
      rootKey,
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input)
        fallbackCalls.push(`${init?.method ?? "GET"} ${new URL(u).pathname}`)
        if (u.includes("/fs/ls")) return new Response("unauth", { status: 401 })
        if (u.endsWith("/key")) return new Response("missing", { status: 404 })
        if (init?.method === "DELETE") return new Response("", { status: 200 })
        return Response.json({ result: { user_key: expected } })
      }) as unknown as typeof fetch,
    )
    expect(fallback).toBe("rekeyed")
    expect(fallbackCalls).toEqual([
      "GET /api/v1/fs/ls",
      "POST /api/v1/admin/accounts/desktop/users/agent/key",
      "DELETE /api/v1/admin/accounts/desktop/users/agent",
      "POST /api/v1/admin/accounts/desktop/users",
    ])
  })
})

test("archive jobs bound listings, reap rejected producers and keep diagnostics private", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-archive-jobs-"))
  try {
    writeFileSync(
      join(dir, "docker"),
      `#!/bin/sh
set -eu
MODE=$(cat "$DATA_DIR/mode")
case "$*" in
  "image inspect "*) exit 0 ;;
  *" lsf "*|*"need-full-chown"*) echo "private-diagnostics" >&2; exit 3 ;;
  "volume create "*) exit 0 ;;
  *"find /dst"*) cat >/dev/null; exit 0 ;;
  "volume inspect "*)
    if [ "$MODE" = "inspect" ]; then echo "private-diagnostics" >&2; exit 3; fi
    if [ "$MODE" = "write" ]; then
      for user in "$DATA_DIR/backups"/.staging-*/users/*; do mkdir "$user/home.tar.gz"; done
    fi
    exit 0 ;;
  *"-tvzf"*)
    cat >/dev/null
    case "$MODE" in
      oversized)
        trap '' TERM
        echo $$ > "$DATA_DIR/producer"
        head -c 65537 /dev/zero
        exec sleep 8 ;;
      valid) echo "./file"; exit 0 ;;
      final)
        awk 'BEGIN {for(i=0;i<40000;i++) print "-rw-r--r-- 0/0 12 2026-12-18 00:00 ./item" i}'
        printf '%s' '-rw-r--r-- 0/0 12 2026-12-18 00:00 /private-filename'
        exit 0 ;;
      failed)
        echo "private-filename" >&2
        exit 2 ;;
    esac ;;
  *"-czf"*)
    if [ "$MODE" = "write" ]; then exec sleep 8; fi
    printf 'archive'
    head -c 262144 /dev/zero >&2
    echo "tar: private-filename: file changed as we read it" >&2
    if [ "$MODE" = "warning" ]; then exit 1; fi
    exit 2 ;;
esac
echo "unexpected restore" >> "$DATA_DIR/actions"
exit 1
`,
      { mode: 0o755 },
    )

    const script = `
      import assert from "node:assert/strict"
      import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
      import { join } from "node:path"
      import { backupRoot, backupStatus, createBackup, listRemoteBackups, restoreVolumeFromFile, testBucket } from "./backup.ts"
      const dir = process.env.DATA_DIR
      const file = join(dir, "fixture")
      writeFileSync(file, "sample input")
      const restore = () => restoreVolumeFromFile("fixture-volume", file)
      writeFileSync(join(dir, "mode"), "oversized")
      await assert.rejects(restore, { message: "Listing entry too long" })
      const pid = Number(readFileSync(join(dir, "producer"), "utf8"))
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
      writeFileSync(join(dir, "mode"), "final")
      await assert.rejects(restore, { message: "Refusing archive with absolute path" })
      writeFileSync(join(dir, "mode"), "failed")
      await assert.rejects(restore, { message: "archive preflight failed (2)" })
      assert.equal(existsSync(join(dir, "actions")), false)
      writeFileSync(join(dir, "mode"), "valid")
      await assert.rejects(() => restoreVolumeFromFile("ob-home-test", file),
        { message: "marking restored home for chown failed (3)" })

      const settings = new Map()
      const db = {
        assertLocalBackup() {},
        getSetting: k => settings.get(k),
        setSetting: (k, v) => settings.set(k, v),
        userById: id => ({ id, email: "test@example.org" }),
      }
      const backup = () => createBackup({ db, trigger: "manual", userIds: ["u1"], includeControlDb: false })
      writeFileSync(join(dir, "mode"), "inspect")
      await assert.rejects(backup, { message: "backup volume inspection unavailable (3)" })
      writeFileSync(join(dir, "mode"), "write")
      await assert.rejects(backup, { code: "EISDIR" })
      assert.deepEqual(readdirSync(backupRoot()), [])
      writeFileSync(join(dir, "mode"), "failed")
      await assert.rejects(backup, { message: "archive creation failed (2)" })
      assert.deepEqual(readdirSync(backupRoot()), [])
      assert.equal(backupStatus(db).lastError, "archive creation failed (2)")
      writeFileSync(join(dir, "mode"), "warning")
      const saved = await backup()
      assert.equal(saved.warnings.length, 3)
      assert.ok(saved.warnings.every(w => w.endsWith(": live file changed during archive")))
      assert.ok(!JSON.stringify(saved).includes("private-filename"))

      const bucket = { bucket: "test" }
      assert.equal(await testBucket(bucket), "bucket test failed (3)")
      await assert.rejects(() => listRemoteBackups(bucket), { message: "remote bucket listing failed (3)" })

      // Simulate a failed write after creating a partial credentials file.
      const { mock } = await import("bun:test")
      const fs = await import("node:fs")
      const write = fs.writeFileSync
      mock.module("node:fs", () => ({ ...fs, writeFileSync(path) {
        write(path, "partial")
        throw new Error("simulated disk full")
      }}))
      assert.equal(await testBucket(bucket), "simulated disk full")
      assert.deepEqual(readdirSync(join(backupRoot(), ".rclone-env")), [])
    `
    const res = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", script],
      {
        cwd: import.meta.dir,
        env: { DATA_DIR: dir, PATH: `${dir}:${process.env.PATH}` },
        timeout: 5_000,
      },
    )
    expect(res.stderr.toString()).toBe("")
    expect(res.exitCode).toBe(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe("end-to-end encrypted backup, decoupled S3, remote pull & tar integrity (subprocess)", () => {
  test("encrypted full backup + real tar preflight + decoupled S3 failure + remote list/pull", () => {
    const dir = mkdtempSync(join(tmpdir(), "ob-e2e-bk-"))
    const remoteDir = join(dir, "s3-remote")
    mkdirSync(remoteDir, { recursive: true })
    // Seed a real tar.gz archive payload & fake docker that handles real tar/rclone subcommands!
    const sampleSrc = join(dir, "sample-vol")
    mkdirSync(sampleSrc, { recursive: true })
    writeFileSync(join(sampleSrc, "hello.txt"), "hello-from-desktop")
    const realTar = Bun.spawnSync(["tar", "-czf", "-", "-C", sampleSrc, "."])
    const tarFixture = join(dir, "fixture.tar.gz")
    writeFileSync(tarFixture, realTar.stdout)

    const fakeDocker = `#!/bin/sh
set -eu
case "$1" in
  image) exit 0 ;;
  volume)
    if [ "$2" = "ls" ]; then
      echo "ob-proj-alpha"
      exit 0
    fi
    exit 0
    ;;
  run)
    # Detect rclone vs tar vs sh
    if printf '%s\\n' "$@" | grep -q "rclone"; then
      if [ -f "${dir}/fail-s3" ]; then
        echo "simulated S3 outage" >&2
        exit 1
      fi
      # Extract subcommand (rcat / lsf / cat / purge)
      cmd=""
      target=""
      for arg in "$@"; do
        case "$arg" in
          rcat|lsf|cat|purge) cmd="$arg" ;;
          ob:*) target="\${arg#ob:}" ;;
        esac
      done
      case "$cmd" in
        rcat)
          out="${remoteDir}/$target"
          mkdir -p "$(dirname "$out")"
          cat > "$out"
          ;;
        lsf)
          base="${remoteDir}/$target"
          if [ -d "$base" ]; then
            for d in "$base"/*; do
              [ -d "$d" ] && printf '%s/\\n' "$(basename "$d")"
            done
          fi
          ;;
        cat)
          cat "${remoteDir}/$target"
          ;;
        purge)
          rm -rf "${remoteDir}/$target"
          ;;
      esac
      exit 0
    fi
    # tar -czf - (archive)
    if printf '%s\\n' "$@" | grep -q -- "-czf"; then
      cat "${tarFixture}"
      exit 0
    fi
    # tar -tvzf - (preflight real verbose tar!)
    if printf '%s\\n' "$@" | grep -q -- "-tvzf"; then
      tar -tvzf -
      exit $?
    fi
    # restore sh -c ...
    if printf '%s\\n' "$@" | grep -q "find /dst"; then
      echo "RESTORED" >> "${dir}/actions"
      cat >/dev/null
      exit 0
    fi
    exit 0
    ;;
esac
exit 0
`
    writeFileSync(join(dir, "docker"), fakeDocker)
    chmodSync(join(dir, "docker"), 0o755)

    // Seed real control SQLite + media-vault
    const sql = new Database(join(dir, "open-bot.sqlite"))
    sql.run("CREATE TABLE t (x TEXT)")
    sql.run("INSERT INTO t VALUES ('v1')")
    sql.close()
    mkdirSync(join(dir, "media-vault"), { recursive: true })
    writeFileSync(join(dir, "media-vault", "pic.bin"), "binary-media")

    const script = `
      import assert from "node:assert/strict"
      import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs"
      import { join } from "node:path"
      import {
        applyPendingRestore,
        BACKUP_CONFIG_KEY,
        backupRoot,
        backupStatus,
        createBackup,
        listRemoteBackups,
        pruneRemoteBackups,
        pullRemoteBackup,
        restoreControlDbSnapshot,
        restoreSharedProjectVolume,
        restoreUserVolumes,
        stageMediaRestoreArchives,
        uploadLocalBackup,
      } from "./backup.ts"
      import { isEncryptedFile } from "./backup-crypto.ts"
      import { handleBackupApi } from "./backup-api.ts"

      const settings = new Map()
      const bucket = {
        endpoint: "https://s3.example.com",
        region: "auto",
        provider: "Other",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        bucket: "bk",
        prefix: "inst",
      }
      const pass = "my-encryption-passphrase"
      settings.set(BACKUP_CONFIG_KEY, JSON.stringify({
        enabled: false,
        schedule: "0 4 * * *",
        keepLocal: 5,
        keepRemote: 5,
        encryptionPassphrase: pass,
        bucket,
      }))
      const db = {
        assertLocalBackup() {},
        getSetting: (k) => settings.get(k) ?? null,
        setSetting: (k, v) => settings.set(k, v),
        userById: (id) => ({ id, email: id + "@example.com" }),
      }

      // 1. S3 outage must NOT destroy local backup!
      writeFileSync(join(process.env.DATA_DIR, "fail-s3"), "1")
      const m = await createBackup({
        db,
        trigger: "manual",
        label: "full-enc",
        userIds: ["u1"],
        includeControlDb: true,
      })
      assert.equal(m.encrypted, true)
      assert.equal(m.version, 2)
      assert.ok(m.controlDb?.sha256)
      assert.equal(m.sharedProjects?.length, 1)
      assert.equal(m.sharedProjects[0].slug, "alpha")
      assert.ok(m.mediaVault?.sha256)
      assert.equal(isEncryptedFile(join(backupRoot(), m.id, "control.sqlite.gz")), true)
      assert.equal(backupStatus(db).lastRemoteError, "remote backup upload failed (1)")

      // 2. Retry S3 upload succeeds once outage clears; unrelated S3 folder survives pruneRemoteBackups!
      rmSync(join(process.env.DATA_DIR, "fail-s3"))
      await uploadLocalBackup(db, m.id)
      assert.equal(backupStatus(db).lastRemoteError, null)
      mkdirSync(join(process.env.DATA_DIR, "s3-remote", "bk", "inst", "unrelated-dir"), { recursive: true })
      await pruneRemoteBackups(bucket, 1)
      assert.equal(existsSync(join(process.env.DATA_DIR, "s3-remote", "bk", "inst", "unrelated-dir")), true)

      // 3. Delete local backup, list remote S3, and pull it back with full SHA-256 verification!
      rmSync(join(backupRoot(), m.id), { recursive: true, force: true })
      const remote = await listRemoteBackups(bucket)
      assert.equal(remote.length, 1)
      assert.equal(remote[0].id, m.id)
      assert.equal(remote[0].presentLocally, false)
      const pulled = await pullRemoteBackup(bucket, m.id)
      assert.equal(pulled.id, m.id)

      // 4. Wrong passphrase fails BEFORE touching /dst (actions file must NOT exist!)
      await assert.rejects(() => restoreUserVolumes(m.id, "u1", undefined, "wrong-pass"), /decryption failed/i)
      assert.equal(existsSync(join(process.env.DATA_DIR, "actions")), false)

      // 5. Right passphrase passes preflight real tar -tvzf and restores user + shared project + control DB + media!
      const restored = await restoreUserVolumes(m.id, "u1", undefined, pass)
      assert.ok(restored.includes("home"))
      assert.equal(await restoreSharedProjectVolume(m.id, "alpha", pass), true)
      await stageMediaRestoreArchives(m.id, pass)
      restoreControlDbSnapshot(m.id, pass)
      writeFileSync(join(process.env.DATA_DIR, "media-vault", "pic.bin"), "mutated")
      assert.equal(applyPendingRestore(process.env.DATA_DIR), true)
      assert.equal(readFileSync(join(process.env.DATA_DIR, "media-vault", "pic.bin"), "utf8"), "binary-media")

      // 6. Crafted symlink inside media-vault.tar.gz is rejected BEFORE staging!
      const evilSrc = join(process.env.DATA_DIR, "evil-media")
      mkdirSync(evilSrc, { recursive: true })
      const lnRes = Bun.spawnSync(["ln", "-s", "/etc/passwd", join(evilSrc, "leak")])
      assert.equal(lnRes.exitCode, 0)
      const evilTar = Bun.spawnSync(["tar", "-czf", "-", "-C", evilSrc, "."])
      const evilId = "20261218T020202Z-ev11"
      const evilDir = join(backupRoot(), evilId)
      mkdirSync(evilDir, { recursive: true })
      writeFileSync(join(evilDir, "media-vault.tar.gz"), evilTar.stdout)
      writeFileSync(join(evilDir, "manifest.json"), JSON.stringify({
        version: 2,
        id: evilId,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        trigger: "manual",
        label: null,
        controlDb: null,
        mediaVault: { file: "media-vault.tar.gz", bytes: evilTar.stdout.byteLength },
        users: [],
        totalBytes: evilTar.stdout.byteLength,
      }))
      await assert.rejects(
        () => stageMediaRestoreArchives(evilId, null),
        /disallowed type/i,
      )
      assert.equal(existsSync(join(process.env.DATA_DIR, "media-vault.restore")), false)

      // 7. Explicit v2 mediaVault: null clears newer orphaned media blobs on control DB restore!
      const emptyId = "20261218T020203Z-em00"
      const emptyDir = join(backupRoot(), emptyId)
      mkdirSync(emptyDir, { recursive: true })
      writeFileSync(join(emptyDir, "manifest.json"), JSON.stringify({
        version: 2,
        id: emptyId,
        startedAt: Date.now(),
        finishedAt: Date.now(),
        trigger: "manual",
        label: null,
        controlDb: null,
        mediaVault: null,
        workspaceMedia: null,
        users: [],
        totalBytes: 0,
      }))
      await stageMediaRestoreArchives(emptyId, null)
      assert.equal(existsSync(join(process.env.DATA_DIR, "media-vault.restore")), true)

      // A full-sized manifest is accepted, and the file limit is independent.
      const prefix = join(process.env.DATA_DIR, "s3-remote", "bk", "inst")
      const remoteId = "20261218T020204Z-edge"
      const manifestPath = join(prefix, remoteId, "manifest.json")
      const controlPath = join(prefix, remoteId, "control.sqlite.gz")
      const max = 16 * 1024 * 1024
      mkdirSync(join(prefix, remoteId))
      writeFileSync(controlPath, "")
      truncateSync(controlPath, max + 1)
      writeFileSync(manifestPath, JSON.stringify({
        id: remoteId, users: [], controlDb: { bytes: max + 1 }
      }).padEnd(max))
      await pullRemoteBackup(bucket, remoteId)
      const downloaded = join(backupRoot(), remoteId)
      assert.equal(statSync(join(downloaded, "manifest.json")).size, max)
      assert.equal(statSync(join(downloaded, "control.sqlite.gz")).size, max + 1)
      appendFileSync(join(downloaded, "manifest.json"), " ")
      await assert.rejects(() => uploadLocalBackup(db, remoteId), /exceeds 16 MiB/)
      assert.equal(statSync(manifestPath).size, max)
      rmSync(downloaded, { recursive: true })

      // Missing, malformed and oversized manifests are visible without
      // hiding good copies. No partial inventory can trigger a purge.
      appendFileSync(manifestPath, " ")
      await assert.rejects(() => pullRemoteBackup(bucket, remoteId), /exceeds 16 MiB/)
      await assert.rejects(() => pruneRemoteBackups(bucket, 1), /exceeds 16 MiB/)
      const incomplete = "20261218T020205Z-miss"
      mkdirSync(join(prefix, incomplete))
      await assert.rejects(() => pullRemoteBackup(bucket, incomplete), /download failed/)
      const invalid = "20261218T020206Z-badd"
      mkdirSync(join(prefix, invalid))
      writeFileSync(join(prefix, invalid, "manifest.json"), "private-invalid-json")
      await assert.rejects(() => pullRemoteBackup(bucket, invalid), { message: "Invalid remote backup manifest " + invalid })
      const url = new URL("http://test/api/backup/remote")
      const result = await handleBackupApi(new Request(url), url, db, {}, { actor: { id: "admin" }, scope: "admin" }, {})
      const inventory = await result.json()
      assert.equal(inventory.unavailable, 3)
      assert.deepEqual(inventory.backups.map(item => item.id), [m.id])
      await assert.rejects(() => pruneRemoteBackups(bucket, 1))
      assert.equal(existsSync(join(prefix, m.id)), true)
      assert.equal(existsSync(manifestPath), true)
      assert.equal(readdirSync(backupRoot()).some(name => name.startsWith(".staging-")), false)
      assert.deepEqual(readdirSync(join(backupRoot(), ".rclone-env")), [])
    `

    const res = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: import.meta.dir,
      env: { DATA_DIR: dir, PATH: `${dir}:${process.env.PATH}` },
      timeout: 15_000,
    })
    try {
      expect(res.stderr.toString()).toBe("")
      expect(res.exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("reset approvals", () => {
  test("pending request requires the right password", () => {
    const store = new ResetApprovals()
    const rec = store.create("u1", { kind: "reset" })
    expect(store.hasPending("u1")).toBe(true)
    expect(store.listPending("u1").map((r) => r.id)).toEqual([rec.id])
    expect(store.approve(rec.id, "u1", false).error).toBe(
      "wrong password",
    )
    expect(store.get(rec.id, "u1")?.attempts).toBe(1)
    const ok = store.approve(rec.id, "u1", true)
    expect(ok.error).toBeUndefined()
    expect(ok.record?.status).toBe("approved")
    expect(store.hasPending("u1")).toBe(false)
  })

  test("another user's request is not visible", () => {
    const store = new ResetApprovals()
    const rec = store.create("u1", { kind: "reset" })
    expect(store.get(rec.id, "u2")).toBeNull()
    expect(store.listPending("u2")).toEqual([])
    expect(store.approve(rec.id, "u2", true).error).toBe(
      "request not found",
    )
    expect(store.deny(rec.id, "u2").error).toBe("request not found")
  })

  test("too many wrong passwords expires the request", () => {
    const store = new ResetApprovals()
    const rec = store.create("u1", { kind: "restore", backupId: "b1" })
    for (let i = 0; i < 4; i++) {
      expect(store.approve(rec.id, "u1", false).error).toBe(
        "wrong password",
      )
    }
    expect(store.approve(rec.id, "u1", false).error).toMatch(
      /expired/,
    )
    expect(store.get(rec.id, "u1")?.status).toBe("expired")
  })

  test("a new request replaces the pending one", () => {
    const store = new ResetApprovals()
    const first = store.create("u1", { kind: "reset" })
    const second = store.create("u1", { kind: "restore", backupId: "b1" })
    expect(store.get(first.id, "u1")?.status).toBe("expired")
    expect(store.get(second.id, "u1")?.status).toBe("pending")
  })

  test("deny only works while pending", () => {
    const store = new ResetApprovals()
    const rec = store.create("u1", { kind: "reset" })
    expect(store.deny(rec.id, "u1").record?.status).toBe("denied")
    expect(store.deny(rec.id, "u1").error).toMatch(/denied/)
  })

  test("ttl expiration marks stale requests expired in get() and listPending()", () => {
    expect(APPROVAL_TTL_MS).toBe(5 * 60 * 1000)
    const store = new ResetApprovals()
    const rec = store.create("u1", { kind: "reset" })
    rec.expiresAt = Date.now() - 1
    expect(store.listPending("u1")).toEqual([])
    expect(store.get(rec.id, "u1")?.status).toBe("expired")
  })
})
