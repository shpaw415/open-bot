import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  ProviderAccountSummary,
  SubscriptionUsageSnapshot,
} from "./api"
import { formatAccountSwitchError } from "./subscription-usage"
import {
  DashboardSubscriptionSection,
  SubscriptionUsagePill,
} from "./SubscriptionUsage"

const now = Date.UTC(2026, 11, 25, 12, 0, 0)

const codexActiveExhausted: ProviderAccountSummary = {
  accountId: "11111111-1111-4111-8111-111111111111",
  label: "Work Codex #1",
  provider: "codex",
  scope: "personal",
  active: true,
  planType: "plus",
  accountHint: "work1@example.com",
  weeklyRemainingPct: 0,
  shortWindowRemainingPct: 12,
  resetAt: now + 2 * 86_400_000,
  weeklyResetAt: now + 2 * 86_400_000,
  shortWindowResetAt: now + 2 * 3_600_000,
  status: "exhausted",
  fiveHour: {
    usedPercent: 88,
    remainingPercent: 12,
    resetsAt: now + 2 * 3_600_000,
    windowMinutes: 300,
    status: "warning",
  },
  weekly: {
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: now + 2 * 86_400_000,
    windowMinutes: 10080,
    status: "rejected",
  },
  observedAt: now - 60_000,
  stale: false,
  lastErrorCode: null,
  createdAt: now - 86_400_000,
  lastUsedAt: now - 10_000,
}

const codexStandbyHealthy: ProviderAccountSummary = {
  accountId: "22222222-2222-4222-8222-222222222222",
  label: "Personal Codex #2",
  provider: "codex",
  scope: "personal",
  active: false,
  planType: "plus",
  accountHint: "personal2@example.com",
  weeklyRemainingPct: 94,
  shortWindowRemainingPct: 100,
  resetAt: now + 6 * 86_400_000,
  weeklyResetAt: now + 6 * 86_400_000,
  shortWindowResetAt: null,
  status: "ok",
  fiveHour: {
    usedPercent: 0,
    remainingPercent: 100,
    resetsAt: null,
    windowMinutes: 300,
    status: "allowed",
  },
  weekly: {
    usedPercent: 6,
    remainingPercent: 94,
    resetsAt: now + 6 * 86_400_000,
    windowMinutes: 10080,
    status: "allowed",
  },
  observedAt: now - 120_000,
  stale: false,
  lastErrorCode: null,
  createdAt: now - 50_000,
  lastUsedAt: null,
}

const activeSnapshot: SubscriptionUsageSnapshot = {
  provider: "codex",
  label: "Codex",
  scope: "personal",
  fiveHour: codexActiveExhausted.fiveHour,
  weekly: codexActiveExhausted.weekly,
  planType: "plus",
  observedAt: now - 60_000,
  source: "poll",
  stale: false,
  accountId: codexActiveExhausted.accountId,
  accountLabel: codexActiveExhausted.label,
}

describe("multi-account subscription UI", () => {
  test("SubscriptionUsagePill renders active account label and standby switcher with weekly quota", () => {
    const html = renderToStaticMarkup(
      <SubscriptionUsagePill
        item={activeSnapshot}
        accounts={[codexActiveExhausted, codexStandbyHealthy]}
        defaultOpen
        onSwitchAccount={() => {}}
        now={now}
        fr={false}
      />,
    )
    expect(html).toContain("Codex · Work Codex #1")
    expect(html).toContain("Switch account")
    expect(html).toContain("Personal Codex #2")
    expect(html).toContain("94%")
    expect(html).toContain("Switch")
  })

  test("SubscriptionUsagePill still renders switcher when active account requires re-auth with no usage snapshot", () => {
    const expiredActive: ProviderAccountSummary = {
      ...codexActiveExhausted,
      status: "reauth_required",
      fiveHour: null,
      weekly: null,
      weeklyRemainingPct: null,
      shortWindowRemainingPct: null,
    }
    const html = renderToStaticMarkup(
      <SubscriptionUsagePill
        item={null}
        accounts={[expiredActive, codexStandbyHealthy]}
        defaultOpen
        onSwitchAccount={() => {}}
        now={now}
        fr={false}
      />,
    )
    expect(html).toContain("Re-auth required")
    expect(html).toContain("Personal Codex #2")
    expect(html).toContain("Switch")
  })

  test("DashboardSubscriptionSection shows standby accounts and pending switching state in FR and EN", () => {
    const htmlFr = renderToStaticMarkup(
      <DashboardSubscriptionSection
        items={[activeSnapshot]}
        accounts={[codexActiveExhausted, codexStandbyHealthy]}
        pendingSwitches={{ "personal:codex": codexStandbyHealthy.accountId }}
        onSwitchAccount={() => {}}
        now={now}
        fr
      />,
    )
    expect(htmlFr).toContain("Comptes en veille")
    expect(htmlFr).toContain("Personal Codex #2")
    expect(htmlFr).toContain("94 %")
    expect(htmlFr).toContain("Changement…")

    // Visible even when items is empty and only accounts exist
    const htmlAccountsOnly = renderToStaticMarkup(
      <DashboardSubscriptionSection
        items={[]}
        accounts={[
          { ...codexActiveExhausted, status: "reauth_required", fiveHour: null, weekly: null },
          codexStandbyHealthy,
        ]}
        onSwitchAccount={() => {}}
        now={now}
        fr={false}
      />,
    )
    expect(htmlAccountsOnly).toContain("Standby accounts")
    expect(htmlAccountsOnly).toContain("Personal Codex #2")
    expect(htmlAccountsOnly).toContain("Codex · Work Codex #1")
  })

  test("SubscriptionUsagePill displays human provider name, switch notice, and localized switchError", () => {
    const claudeAccount: ProviderAccountSummary = {
      ...codexActiveExhausted,
      provider: "claude-code",
      label: "Main Claude",
      status: "reauth_required",
      fiveHour: null,
      weekly: null,
      weeklyRemainingPct: null,
      shortWindowRemainingPct: null,
    }
    const html = renderToStaticMarkup(
      <SubscriptionUsagePill
        item={null}
        accounts={[claudeAccount, { ...codexStandbyHealthy, provider: "claude-code", label: "Backup Claude" }]}
        notice="En file d’attente — changement dès la fin des discussions en cours."
        switchError="OpenAI personnel est en pause tant que le courtier OpenAI d’équipe est actif."
        defaultOpen
        onSwitchAccount={() => {}}
        now={now}
        fr
      />,
    )
    expect(html).toContain("Claude Code · Main Claude")
    expect(html).not.toContain("claude-code ·")
    expect(html).toContain("En file d’attente")
    expect(html).toContain("courtier OpenAI d’équipe")
  })

  test("formatAccountSwitchError localizes team_broker_active and reauth_required in FR and EN", () => {
    const brokerErr = { body: { code: "team_broker_active" } }
    expect(formatAccountSwitchError(brokerErr, true)).toContain("courtier OpenAI")
    expect(formatAccountSwitchError(brokerErr, false)).toContain("Team OpenAI broker")

    const reauthErr = { body: { code: "reauth_required" } }
    expect(formatAccountSwitchError(reauthErr, true)).toContain("reconnexion")
    expect(formatAccountSwitchError(reauthErr, false)).toContain("re-authentication")
  })
})
