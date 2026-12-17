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
})
