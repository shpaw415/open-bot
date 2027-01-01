import { describe, expect, test } from "bun:test"
import {
  redactDashboardReceipt,
  redactSensitivePatterns,
  SENSITIVE_MASK,
} from "./privacy"
import {
  dashboardActionExitCode,
  normalizeDashboardActionObservation,
} from "./receipts"
import {
  isBlockedDashboardRoute,
  normalizeDashboardPathname,
  sanitizeDashboardRoute,
} from "./routes"

describe("@open-bot/nav-dom privacy & receipts", () => {
  test("redacts tokens, bearer headers, JWTs, data URIs, and webhook paths", () => {
    const raw =
      "Bearer secret_tok_123456789 sk-proj_abcdef1234567890 https://bot.example/hooks/usr123456/secret?code=1 data:image/svg+xml;base64,PHN2Zz4xMjM0NTY3ODkwPC9zdmc+"
    const out = redactSensitivePatterns(raw)
    expect(out).not.toContain("secret_tok_123456789")
    expect(out).not.toContain("sk-proj_abcdef1234567890")
    expect(out).not.toContain("code=1")
    expect(out).not.toContain("usr123456")
    expect(out).not.toContain("PHN2Zz4")
  })

  test("redacts dashboard receipt fields and enforces SENSITIVE_MASK", () => {
    const receipt = redactDashboardReceipt({
      url: "https://bot.example/automations?token=abc",
      text: "Bearer abcdefgh12345678",
      elements: [
        { id: "n1", label: "Password", value: "raw", sensitive: true },
        { id: "n2", label: "Key", value: "sk-1234567890abcdef", sensitive: false },
      ],
    })
    expect(receipt.url).toBe("https://bot.example/automations")
    expect(receipt.text).not.toContain("abcdefgh12345678")
    expect(receipt.elements[0].value).toBe(SENSITIVE_MASK)
    expect(receipt.elements[1].value).not.toContain("sk-1234567890abcdef")
  })

  test("normalizes dashboard action observations across all 5 kinds", () => {
    const selectOk = normalizeDashboardActionObservation(
      {
        dispatch: "acknowledged",
        verification: "postcondition_met",
        changes: ["control_state"],
        coverage: "bounded",
      },
      "select",
      "n3",
    )
    expect(selectOk.verification).toBe("postcondition_met")
    expect(dashboardActionExitCode(selectOk)).toBe(0)

    const refused = normalizeDashboardActionObservation(
      {
        dispatch: "not_sent",
        verification: "not_attempted",
        changes: [],
        coverage: "bounded",
        reason: "protected_surface",
      },
      "click",
      "n1",
    )
    expect(refused.reason).toBe("protected_surface")
    expect(dashboardActionExitCode(refused)).toBe(1)
  })

  test("canonicalizes dashboard routes and blocks dot-segments, backslashes, setup, encoded split, and multi-tab", () => {
    for (const bad of [
      "/chat/../admin",
      "/chat/%2e%2e/admin",
      "/config/chat/../account",
      // What reaches the user's screen is the user's decision, never the agent's.
      "/config/passwords",
      "/config?tab=passwords",
      "/config/notifications",
      "/config/workers",
      "/config?tab=workers",
      "/config/endpoints",
      "/config?tab=endpoints",
      "/config/plugins",
      "/config?tab=plugins",
      "/config?tab=notifications",
      "/config/team-projects",
      "/config?tab=team-projects",
      "/\\admin",
      "/config\\account",
      "//evil.example/admin",
      "/?setup=1",
      "/config?tab=chat&tab=account",
      "/config/unknown",
      "/admin",
    ]) {
      expect(isBlockedDashboardRoute(bad)).toBe(true)
    }

    expect(normalizeDashboardPathname("/chat/../admin")).toBe("")
    expect(normalizeDashboardPathname("/chat/%2e%2e/admin")).toBe("")
    expect(normalizeDashboardPathname("/\\admin")).toBe("")
    expect(sanitizeDashboardRoute("/?%73plit=/admin", { rejectSplit: true })).toBeNull()
    expect(sanitizeDashboardRoute("/apps?split=/config/keys", { rejectSplit: true })).toBeNull()
    expect(sanitizeDashboardRoute("/?setup=1", { preserveSetup: true })).toBe("/?setup=1")
    expect(isBlockedDashboardRoute("/?setup=1")).toBe(true)
    expect(isBlockedDashboardRoute("/config/appearance")).toBe(true)
    expect(isBlockedDashboardRoute("/config/chat")).toBe(false)
    expect(isBlockedDashboardRoute("/automations")).toBe(false)
  })
})
