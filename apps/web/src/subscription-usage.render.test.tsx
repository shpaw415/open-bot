import { describe, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { SubscriptionUsageSnapshot } from "./api"
import { buildAlerts } from "./dashboard-data"
import { noticeFromSubscriptionEvent } from "./notices"
import {
  DashboardSubscriptionSection,
  SubscriptionUsageMeters,
  SubscriptionUsagePill,
} from "./SubscriptionUsage"
import {
  activeProviderUsage,
  formatPercent,
  formatRelativeAgo,
  formatResetCountdown,
  planBadgeLabel,
  usageTone,
} from "./subscription-usage"

const now = Date.UTC(2026, 11, 18, 12, 0, 0)

const claudeLow: SubscriptionUsageSnapshot = {
  provider: "claude-code",
  label: "Claude Code",
  scope: "personal",
  fiveHour: {
    usedPercent: 95.5,
    remainingPercent: 4.5,
    resetsAt: now + 90 * 60_000,
    windowMinutes: 300,
    status: "warning",
  },
  weekly: {
    usedPercent: 42,
    remainingPercent: 58,
    resetsAt: now + 3 * 86_400_000,
    windowMinutes: 10080,
    status: "allowed",
  },
  planType: "max",
  observedAt: now - 2 * 60_000,
  source: "passive",
  stale: false,
}

const openaiTeamExhausted: SubscriptionUsageSnapshot = {
  provider: "openai",
  label: "ChatGPT (OpenAI)",
  scope: "team",
  fiveHour: {
    usedPercent: 20,
    remainingPercent: 80,
    resetsAt: now + 2 * 3_600_000,
    windowMinutes: 300,
  },
  weekly: {
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: now + 2 * 86_400_000,
    windowMinutes: 10080,
  },
  planType: "Team",
  observedAt: now - 12 * 60_000,
  source: "passive",
  stale: false,
}

const pastResetSnapshot: SubscriptionUsageSnapshot = {
  provider: "codex",
  label: "Codex",
  scope: "personal",
  fiveHour: {
    usedPercent: 100,
    remainingPercent: 0,
    resetsAt: now - 30 * 60_000,
    windowMinutes: 300,
  },
  weekly: null,
  observedAt: now - 45 * 60_000,
  source: "passive",
  stale: true,
}

describe("subscription-usage helpers & UI render", () => {
  test("usageTone classifies ok, warning (<=15%), and critical (<=5%)", () => {
    expect(usageTone(50)).toBe("ok")
    expect(usageTone(15)).toBe("warning")
    expect(usageTone(6)).toBe("warning")
    expect(usageTone(5)).toBe("critical")
    expect(usageTone(0)).toBe("critical")
  })

  test("formatPercent keeps 1 decimal below 5% when fractional", () => {
    expect(formatPercent(4.5, true)).toBe("4,5 %")
    expect(formatPercent(4.5, false)).toBe("4.5%")
    expect(formatPercent(58, true)).toBe("58 %")
    expect(formatPercent(0, true)).toBe("0 %")
  })

  test("formatResetCountdown handles future and past timestamps honestly", () => {
    expect(formatResetCountdown(now + 90 * 60_000, now, true)).toBe("dans 1 h 30")
    expect(formatResetCountdown(now + 90 * 60_000, now, false)).toBe("in 1h 30m")
    expect(
      formatResetCountdown(now + 3 * 86_400_000 + 2 * 3_600_000, now, true),
    ).toBe("dans 3 j 2 h")
    expect(formatResetCountdown(now + 20_000, now, true)).toBe("bientôt")
    expect(formatResetCountdown(now - 60_000, now, true)).toBe("")
  })

  test("formatRelativeAgo formats both French and English relative timestamps", () => {
    expect(formatRelativeAgo(now - 2 * 60_000, now, true)).toContain("2")
    expect(formatRelativeAgo(now - 2 * 60_000, now, false)).toContain("2 minutes ago")
    expect(formatRelativeAgo(now - 10_000, now, false)).toBe("just now")
  })

  test("planBadgeLabel deduplicates Team/Équipe and capitalizes plan slugs", () => {
    expect(planBadgeLabel(openaiTeamExhausted, false)).toBe("Team")
    expect(planBadgeLabel(openaiTeamExhausted, true)).toBe("Équipe")
    expect(planBadgeLabel(claudeLow, false)).toBe("Max")
    expect(
      planBadgeLabel({ ...openaiTeamExhausted, planType: "plus" }, true),
    ).toBe("Équipe · Plus")
  })

  test("activeProviderUsage prefers personal over team when both exist", () => {
    const personalOpenAi: SubscriptionUsageSnapshot = {
      ...openaiTeamExhausted,
      scope: "personal",
    }
    expect(
      activeProviderUsage([openaiTeamExhausted, personalOpenAi], "openai/gpt-5.4")
        ?.scope,
    ).toBe("personal")
    expect(
      activeProviderUsage([claudeLow, openaiTeamExhausted], "claude-code/sonnet")
        ?.provider,
    ).toBe("claude-code")
    expect(activeProviderUsage([claudeLow], "openrouter/claude")).toBeNull()
  })

  test("SubscriptionUsagePill renders per-metric tones, disclosure chevron, compact single-window, and hides when null", () => {
    expect(renderToStaticMarkup(<SubscriptionUsagePill item={null} />)).toBe("")
    const fullHtml = renderToStaticMarkup(
      <SubscriptionUsagePill item={claudeLow} fr now={now} />,
    )
    expect(fullHtml).toContain('data-tone="critical"')
    expect(fullHtml).toContain("5 h")
    expect(fullHtml).toContain("4,5 %")
    expect(fullHtml).toContain("7 j")
    expect(fullHtml).toContain("58 %")
    expect(fullHtml).toContain("ob-sub-pill-chevron")
    expect(fullHtml).toContain("ob-sub-status-glyph")

    const compactHtml = renderToStaticMarkup(
      <SubscriptionUsagePill item={claudeLow} compact fr now={now} />,
    )
    expect(compactHtml).toContain("4,5 %")
    // Compact pill renders only the single most urgent visible metric, while
    // keeping both windows accessible via aria-label / title.
    expect((compactHtml.match(/ob-sub-pill-metric/g) ?? []).length).toBe(1)
    expect(compactHtml).not.toContain("ob-sub-pill-sep")
  })

  test("SubscriptionUsagePill open popover renders real EN timestamps, threshold legend, error note, and Services IA link", () => {
    const enHtml = renderToStaticMarkup(
      <SubscriptionUsagePill
        item={claudeLow}
        defaultOpen
        fr={false}
        error="network offline"
        onRefresh={() => {}}
        onManage={() => {}}
        now={now}
      />,
    )
    expect(enHtml).toContain('role="dialog"')
    expect(enHtml).toContain("Updated 2 minutes ago")
    expect(enHtml).not.toContain("Updated recently")
    expect(enHtml).toContain("Could not refresh")
    expect(enHtml).toContain("Red marker: alert threshold at 5% remaining")
    expect(enHtml).toContain('aria-label="Close"')

    const frHtml = renderToStaticMarkup(
      <SubscriptionUsagePill
        item={claudeLow}
        defaultOpen
        fr
        onManage={() => {}}
        now={now}
      />,
    )
    expect(frHtml).toContain("Services IA →")
    expect(frHtml).not.toContain("Comptes IA →")
  })

  test("SubscriptionUsageMeters handles 0% exhausted state and past-reset windows cleanly", () => {
    const exhaustedHtml = renderToStaticMarkup(
      <SubscriptionUsageMeters item={openaiTeamExhausted} fr now={now} />,
    )
    expect(exhaustedHtml).toContain('data-exhausted="true"')
    expect(exhaustedHtml).toContain("Épuisée (0 %)")

    const resetHtml = renderToStaticMarkup(
      <SubscriptionUsageMeters item={pastResetSnapshot} fr now={now} />,
    )
    expect(resetHtml).toContain('data-reset="true"')
    expect(resetHtml).toContain("Réinitialisée")
    expect(resetHtml).not.toContain('data-tone="critical"')
    expect(resetHtml).not.toContain("bientôt")

    const resetPillHtml = renderToStaticMarkup(
      <SubscriptionUsagePill item={pastResetSnapshot} fr now={now} />,
    )
    expect(resetPillHtml).toContain("5 h réinitialisée")
    expect(resetPillHtml).not.toContain("réinit. restant")
  })

  test("DashboardSubscriptionSection keeps Team badge alongside <=5% badge and shows refresh errors", () => {
    expect(
      renderToStaticMarkup(<DashboardSubscriptionSection items={[]} />),
    ).toBe("")
    const html = renderToStaticMarkup(
      <DashboardSubscriptionSection
        items={[claudeLow, openaiTeamExhausted]}
        error="offline"
        refreshing
        onRefresh={() => {}}
        fr
        now={now}
      />,
    )
    expect(html).toContain("Limites d’abonnement")
    expect(html).toContain("Équipe")
    expect(html).toContain("≤ 5 %")
    expect(html).toContain("Actualisation des limites impossible")
    expect(html).toContain("ob-sub-spin")
  })

  test("buildAlerts surfaces <=5% alerts and routes subscription-only overflow to /config/providers", () => {
    const alerts = buildAlerts({
      failedJobs: [],
      subscriptionUsage: [claudeLow, openaiTeamExhausted, pastResetSnapshot],
      now,
    })
    // pastResetSnapshot must NOT generate a stuck critical alert
    expect(alerts).toHaveLength(2)
    expect(alerts[0]?.severity).toBe("error")
    expect(alerts[0]?.text).toContain("ChatGPT (OpenAI) · limite hebdomadaire atteinte")
    expect(alerts[1]?.severity).toBe("warning")
    expect(alerts[1]?.text).toContain("Claude Code · limite de 5 h : 4,5 % restant")

    // 4 subscription alerts overflow (>3) → overflow CTA routes to /config/providers, not /automations
    const fourAlerts = buildAlerts({
      failedJobs: [],
      now,
      subscriptionUsage: [
        {
          ...claudeLow,
          weekly: { usedPercent: 97, remainingPercent: 3, resetsAt: now + 86_400_000 },
        },
        {
          ...openaiTeamExhausted,
          fiveHour: { usedPercent: 98, remainingPercent: 2, resetsAt: now + 3_600_000 },
        },
      ],
    })
    expect(fourAlerts).toHaveLength(3)
    expect(fourAlerts[2]?.id).toBe("alerts-more")
    expect(fourAlerts[2]?.actionPath).toBe("/config/providers")
  })

  test("noticeFromSubscriptionEvent includes scope in dedupeKey and avoids fabricating 5% when missing", () => {
    const notice = noticeFromSubscriptionEvent(
      {
        provider: "claude-code",
        label: "Claude Code",
        scope: "team",
        window: "five_hour",
        remainingPercent: 4.5,
        usedPercent: 95.5,
        resetsAt: now + 3_600_000,
      },
      "sub-1",
      now,
    )
    expect(notice.kind).toBe("subscription")
    expect(notice.href).toBe("/config/providers")
    expect(notice.dedupeKey).toBe(
      `sub:team:claude-code:five_hour:${now + 3_600_000}`,
    )
    expect(notice.body).toContain("limite de 5 heures")

    const missingPct = noticeFromSubscriptionEvent(
      { provider: "codex", label: "Codex", window: "weekly" },
      "sub-2",
      now,
    )
    expect(missingPct.title).toContain("limite presque atteinte")
    expect(missingPct.title).not.toContain("5 %")
  })
})
