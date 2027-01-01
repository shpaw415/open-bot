"use dynamic"
import {
  declaresWorker,
  workerDistributionRefusal,
  workerMarketplace,
  messagePermissionSummary,
  pluginHookSummary,
  type PluginManifest,
} from "@open-bot/plugin-kit"
import { OrganizationCheckout } from "../../components/Organizations"
import { useLoader } from "frame-master-plugin-cloudflare-pages-dynamic-ssr/client/hooks"
import {
  createLoader,
  createPageConfig,
  type PluginEventContext,
} from "frame-master-plugin-cloudflare-pages-dynamic-ssr/server"
import { useCallback, useEffect, useState } from "react"
import {
  Badge,
  Button,
  buttonClasses,
  Card,
  CategoryChip,
  CommandBlock,
  CopyButton,
  EmptyState,
  Icon,
  IconTile,
  Input,
  icons,
  LoadingRegion,
  PluginDetailSkeleton,
  SectionHeading,
  Spinner,
  TagChip,
} from "../../components/ui"
import { usePageTitle } from "../../hooks/usePath"
import {
  getComments,
  getPluginDetail,
  getPluginRow,
  type MarketComment,
  type MarketDetail,
} from "../../lib/db"
import {
  dateText,
  installCommand,
  isPaid,
  priceText,
  reviewLabel,
} from "../../lib/format"
import { Markdown } from "../../lib/markdown"
import { reviewNoteKeys } from "../../lib/review-state"
import {
  emptyTrustSummary,
  getTrustSummary,
  type TrustSummary,
  type TrustVerdict,
} from "../../lib/trust"
import { type MarketStack, searchStacks } from "../../lib/stacks"

type PluginPageData =
  | { ok: false; error: string; capabilities?: string[] }
  | {
      ok: true
      detail: MarketDetail
      comments: MarketComment[]
      stacks?: MarketStack[]
    }

type GiftRow = {
  id: string
  recipientEmail: string | null
  recipientName: string | null
  note: string | null
  status: "pending" | "paid" | "refunded"
  createdAt: number
  revokedAt: number | null
}

function pluginId(params: { id?: string | string[] }) {
  const raw = params.id
  const id = Array.isArray(raw) ? raw[0] : raw
  return decodeURIComponent(id ?? "")
}

export const ssr_configs = createPageConfig({
  callback() {
    return { ttl: 0 }
  },
})

export const loader_plugin = createLoader({
  name: "plugin",
  async callback(ctx): Promise<PluginPageData> {
    const event = ctx as PluginEventContext<Env, "id", unknown>
    const id = pluginId(event.params)
    if (!id) return { ok: false, error: "plugin id is required" }
    const row = await getPluginRow(event.env.DB, id)
    if (!row || row.status === "rejected") {
      return { ok: false, error: "plugin not found" }
    }
    if (row.status !== "approved") {
      return { ok: false, error: "plugin is pending review" }
    }
    const detail = (await getPluginDetail(event.env.DB, row))?.detail
    if (!detail) return { ok: false, error: "version not found" }
    if (declaresWorker(detail.manifest)) {
      const refusal = workerDistributionRefusal(
        detail.manifest,
        workerMarketplace.contract,
      )
      return {
        ok: false,
        error: refusal.error,
        capabilities: "capabilities" in refusal ? refusal.capabilities : [],
      }
    }
    const [comments, trust, stacks] = await Promise.all([
      getComments(event.env.DB, id),
      getTrustSummary(event.env.DB, id, detail.manifest.version, null),
      searchStacks(event.env.DB, { pluginId: id, limit: 6 })
        .then((r) => r.stacks)
        .catch(() => [] as MarketStack[]),
    ])
    return { ok: true, detail: { ...detail, trust }, comments, stacks }
  },
})

function CliHint({ id }: { id: string }) {
  return (
    <div className="mt-4 flex flex-col gap-1 rounded-[10px] border border-accent-line bg-accent-soft px-3.5 py-2.5 font-mono text-[12.5px] sm:flex-row sm:items-center sm:gap-3">
      <span className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
        <span className="font-bold text-accent">$</span>
        <span className="text-ink">ob-plugin comment</span>
        <span className="text-ink-2">{id}</span>
      </span>
      <span className="hidden h-4 w-px bg-accent-line sm:block" />
      <span className="flex items-center gap-2 overflow-x-auto whitespace-nowrap">
        <span className="font-bold text-accent">$</span>
        <span className="text-ink">ob-plugin issue</span>
        <span className="text-ink-2">{id}</span>
      </span>
    </div>
  )
}

// License states for the paid action panel. The URL `?purchase=…` flag alone
// never proves a license — every owned state comes from a server check of the
// signed-in buyer's purchases (written by the Stripe webhook).
type LicenseCheck = "checking" | "owned" | "pending" | "available" | "error"

function PurchaseCard({
  pluginId,
  priceCents,
  unreviewed = false,
}: {
  pluginId: string
  priceCents: number
  unreviewed?: boolean
}) {
  const [check, setCheck] = useState<LicenseCheck>("checking")
  const [arrival, setArrival] = useState<"success" | "cancelled" | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  // Read the checkout redirect flag once, then strip it so reloads and shared
  // links don't replay the banner. Verification below decides the real state.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const state = params.get("purchase")
    if (state === "success" || state === "cancelled") {
      setArrival(state)
      params.delete("purchase")
      const rest = params.toString()
      window.history.replaceState(
        window.history.state,
        "",
        rest ? `${window.location.pathname}?${rest}` : window.location.pathname,
      )
    }
  }, [])

  const verify = useCallback(() => {
    let cancelled = false
    setCheck("checking")
    setError("")
    fetch("/api/purchases")
      .then(async (res) => {
        if (cancelled) return
        // 401 = signed-out visitor: license data is simply not theirs to see.
        if (res.status === 401) {
          setCheck("available")
          return
        }
        if (!res.ok) throw new Error(`license check failed (${res.status})`)
        const body = (await res.json()) as {
          purchases?: { pluginId: string; status: string }[]
        }
        const row = body.purchases?.find(
          (purchase) => purchase.pluginId === pluginId,
        )
        if (row?.status === "paid") setCheck("owned")
        else if (row?.status === "pending") setCheck("pending")
        else setCheck("available")
      })
      .catch(() => {
        if (!cancelled) setCheck("error")
      })
    return () => {
      cancelled = true
    }
  }, [pluginId])

  useEffect(() => verify(), [verify])

  async function buy() {
    setBusy(true)
    setError("")
    try {
      const res = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/checkout`,
        { method: "POST" },
      )
      if (res.status === 401) {
        window.location.assign(
          `/api/auth/login?plugin=${encodeURIComponent(pluginId)}`,
        )
        return
      }
      const body = (await res.json()) as {
        checkoutUrl?: string
        alreadyOwned?: boolean
        error?: string
      }
      if (body.alreadyOwned) {
        setCheck("owned")
        return
      }
      if (!res.ok || !body.checkoutUrl) {
        throw new Error(body.error ?? "could not start checkout")
      }
      window.location.assign(body.checkoutUrl)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "checkout failed")
    } finally {
      setBusy(false)
    }
  }

  const verifiedOwned = check === "owned"

  return (
    <Card className="p-5" data-testid="purchase-card">
      <SectionHeading
        label={verifiedOwned ? "License" : "Purchase"}
        right={
          <span className="font-mono text-[15px] font-bold text-ink">
            {priceText(priceCents)}
          </span>
        }
      />

      {arrival === "cancelled" && !verifiedOwned ? (
        <p className="mt-3 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[13px] leading-5 text-warn">
          Checkout cancelled — nothing was charged.
        </p>
      ) : null}

      {check === "checking" ? (
        <div className="mt-3" aria-live="polite">
          <Spinner size="size-5" className="py-1" />
          <p className="mt-2 text-[13px] text-ink-2">
            {arrival === "success"
              ? "Payment received — confirming your license…"
              : "Checking license…"}
          </p>
        </div>
      ) : null}

      {unreviewed ? (
        <p className="mt-3 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[12.5px] leading-5 text-warn">
          <strong>Security review incomplete.</strong> Review permissions and community trust
          ratings before buying or installing at your own risk.
        </p>
      ) : null}

      {verifiedOwned ? (
        <>
          <p className="mt-3 rounded-[10px] border border-good-line bg-good-soft p-3 text-[13.5px] leading-5 text-good">
            You own a lifetime license for this plugin, including future
            updates. Install it on any desktop signed in with your marketplace
            key.
          </p>
          {unreviewed ? (
            <p className="mt-3 text-[13px] leading-5 text-ink-2">
              Install from your open-bot{" "}
              <strong className="text-ink">
                Dashboard → Plugins → Marketplace
              </strong>{" "}
              (search <code className="font-mono text-ink">{pluginId}</code>).
              Unreviewed plugins require explicit human confirmation and cannot
              be installed by the desktop agent.
            </p>
          ) : (
            <CommandBlock
              className="mt-3"
              label="install"
              command={installCommand(pluginId)}
            />
          )}
        </>
      ) : null}

      {check === "pending" ? (
        <div className="mt-3 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[13px] leading-5 text-warn">
          <p>
            A payment for this plugin is still processing — the confirmation
            webhook can take a moment. Nothing is charged twice; check again in
            a minute.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={verify}
          >
            Check again
          </Button>
        </div>
      ) : null}

      {check === "error" ? (
        <div className="mt-3 rounded-[10px] border border-bad-line bg-bad-soft p-3 text-[13px] leading-5 text-bad">
          <p>The license check failed. Your purchases are unaffected.</p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={verify}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {arrival === "success" && check === "available" ? (
        <div className="mt-3 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[13px] leading-5 text-warn">
          <p>
            We couldn't confirm a completed purchase on your account yet. If you
            just paid, the confirmation may still be arriving — verify before
            buying again.
          </p>
          <Button
            variant="secondary"
            size="sm"
            className="mt-2"
            onClick={verify}
          >
            Verify again
          </Button>
        </div>
      ) : null}

      {check === "available" ? (
        <>
          <p className="mt-3 text-[12.5px] text-ink-2">
            One-time purchase · lifetime updates
          </p>
          <Button
            className="mt-2 w-full"
            onClick={() => void buy()}
            disabled={busy}
          >
            {busy ? "Opening checkout…" : "Buy on the marketplace"}
          </Button>
          <p className="mt-2 text-[12.5px] leading-5 text-ink-2">
            Paid plugins install with your personal marketplace API key. Refunds
            within 14 days if it doesn't work as described — just ask the
            operator.
          </p>
        </>
      ) : null}

      {error ? (
        <p
          className="mt-3 rounded-[10px] border border-bad-line bg-bad-soft p-3 text-[13px] leading-5 text-bad"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </Card>
  )
}

// Sidebar action panel for free plugins: price fact plus the real install
// command. There is no fake in-browser install — installs happen on a desktop
// through the CLI.
function FreeInstallCard({
  pluginId,
  unreviewed = false,
}: {
  pluginId: string
  unreviewed?: boolean
}) {
  const command = installCommand(pluginId)
  return (
    <Card className="p-5">
      <SectionHeading
        label="Install"
        right={
          <span className="rounded-full border border-good-line bg-good-soft px-2.5 py-[2px] text-[12.5px] font-semibold text-good">
            Free
          </span>
        }
      />
      {unreviewed ? (
        <>
          <p className="mt-3 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[12.5px] leading-5 text-warn">
            <strong>Security review incomplete.</strong> Review permissions and community trust
            ratings before installing at your own risk.
          </p>
          <p className="my-3 text-sm leading-5 text-ink-2">
            Install manually from your open-bot{" "}
            <strong className="text-ink">
              Dashboard → Plugins → Marketplace
            </strong>
            . Unreviewed plugins require human risk confirmation and cannot be
            installed by the desktop agent.
          </p>
          <code className="block rounded-xl bg-sunken p-3 text-[13px] [overflow-wrap:anywhere]">
            {pluginId}
          </code>
          <CopyButton
            text={pluginId}
            label="Copy plugin ID"
            className="mt-3 w-full [&>button]:h-11 [&>button]:w-full [&>button]:bg-accent [&>button]:font-sans [&>button]:text-sm [&>button]:text-white [&>button:hover]:bg-accent-strong"
          />
        </>
      ) : (
        <>
          <p className="my-3 text-sm leading-5 text-ink-2">
            Run this in your open-bot desktop terminal or paste it into a chat
            with your agent.
          </p>
          <code className="block rounded-xl bg-sunken p-3 text-[13px] [overflow-wrap:anywhere]">
            {command}
          </code>
          <CopyButton
            text={command}
            label="Copy install command"
            className="mt-3 w-full [&>button]:h-11 [&>button]:w-full [&>button]:bg-accent [&>button]:font-sans [&>button]:text-sm [&>button]:text-white [&>button:hover]:bg-accent-strong"
          />
        </>
      )}
    </Card>
  )
}

// Owner-only surface: gift a lifetime license to a registered marketplace
// user. Mounts only when the gift API answers 200 for the signed-in viewer —
// the publicly cached page itself never carries owner state.
function GiftCard({ pluginId }: { pluginId: string }) {
  const [gifts, setGifts] = useState<GiftRow[]>([])
  const [owner, setOwner] = useState(false)
  const [email, setEmail] = useState("")
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)
  const [revoking, setRevoking] = useState("")
  const [error, setError] = useState("")
  const [banner, setBanner] = useState("")

  useEffect(() => {
    fetch(`/api/plugins/${encodeURIComponent(pluginId)}/gift`)
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { gifts?: GiftRow[] }
        setGifts(body.gifts ?? [])
        setOwner(true)
      })
      .catch(() => undefined)
  }, [pluginId])

  async function send() {
    setBusy(true)
    setError("")
    setBanner("")
    try {
      const res = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/gift`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, note: note.trim() || undefined }),
        },
      )
      if (res.status === 401) {
        window.location.assign("/api/auth/login")
        return
      }
      const body = (await res.json()) as {
        ok?: boolean
        alreadyOwned?: boolean
        recipient?: { name?: string | null; email?: string | null }
        error?: string
      }
      if (!res.ok || !body.ok) {
        throw new Error(body.error ?? "could not send the gift")
      }
      if (body.alreadyOwned) {
        setBanner(
          `${body.recipient?.name || body.recipient?.email || "They"} already owns a license — nothing sent.`,
        )
      } else {
        setBanner(
          `Gift sent to ${body.recipient?.name || body.recipient?.email || email} — it appears in their Purchases on next sign-in.`,
        )
      }
      setEmail("")
      setNote("")
      const list = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/gift`,
      )
      if (list.ok) {
        const fresh = (await list.json()) as { gifts?: GiftRow[] }
        setGifts(fresh.gifts ?? [])
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "gift failed")
    } finally {
      setBusy(false)
    }
  }

  async function revoke(giftId: string) {
    if (
      !window.confirm(
        "Revoke this gift? The recipient loses their license immediately.",
      )
    ) {
      return
    }
    setRevoking(giftId)
    setError("")
    try {
      const res = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/gift?giftId=${encodeURIComponent(giftId)}`,
        { method: "DELETE" },
      )
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string
        } | null
        throw new Error(body?.error ?? "could not revoke the gift")
      }
      setGifts((rows) =>
        rows.map((row) =>
          row.id === giftId ? { ...row, status: "refunded" } : row,
        ),
      )
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "could not revoke the gift",
      )
    } finally {
      setRevoking("")
    }
  }

  if (!owner) return null

  return (
    <Card className="p-5">
      <SectionHeading label="Gift licenses" />
      <p className="mt-2 text-[13px] leading-5 text-ink-2">
        You own this plugin. Gift a lifetime license to a registered marketplace
        user — they install it with their own API key, no payment.
      </p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Input
          value={email}
          onChange={(event) => setEmail(event.currentTarget.value)}
          placeholder="their-marketplace-email"
          type="email"
          className="flex-1"
        />
        <Button
          onClick={() => void send()}
          disabled={busy || !email.trim()}
          className="w-full sm:w-auto"
        >
          {busy ? "Sending…" : "Send gift"}
        </Button>
      </div>
      <Input
        value={note}
        onChange={(event) => setNote(event.currentTarget.value)}
        placeholder="Optional note for the recipient"
        className="mt-2"
      />
      {banner ? (
        <p className="mt-3 rounded-[10px] border border-good-line bg-good-soft p-3 text-[13px] leading-5 text-good">
          {banner}
        </p>
      ) : null}
      {error ? (
        <p
          className="mt-3 rounded-[10px] border border-bad-line bg-bad-soft p-3 text-[13px] leading-5 text-bad"
          role="alert"
        >
          {error}
        </p>
      ) : null}
      {gifts.length > 0 ? (
        <ul className="mt-3 divide-y divide-line border-t border-line">
          {gifts.map((gift) => (
            <li
              key={gift.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5"
            >
              <span className="max-w-[220px] truncate text-[13px] font-semibold text-ink">
                {gift.recipientName || gift.recipientEmail || gift.id}
              </span>
              {gift.recipientName && gift.recipientEmail ? (
                <span className="max-w-[200px] truncate font-mono text-[11.5px] text-ink-2">
                  {gift.recipientEmail}
                </span>
              ) : null}
              {gift.status === "paid" ? (
                <span className="rounded-full bg-good-soft px-2 py-[1px] text-[11.5px] font-semibold text-good">
                  Active
                </span>
              ) : (
                <span className="rounded-full bg-bad-soft px-2 py-[1px] text-[11.5px] font-semibold text-bad">
                  Revoked
                </span>
              )}
              <span className="font-mono text-[11.5px] text-ink-2">
                {dateText(gift.createdAt)}
              </span>
              {gift.note ? (
                <span className="w-full truncate text-[12.5px] italic text-ink-2">
                  “{gift.note}”
                </span>
              ) : null}
              {gift.status === "paid" ? (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => void revoke(gift.id)}
                  disabled={revoking === gift.id}
                  className="ml-0 sm:ml-auto"
                >
                  {revoking === gift.id ? "Revoking…" : "Revoke"}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[12.5px] text-ink-2">
          No gifts sent yet. The recipient must have signed in to the
          marketplace at least once.
        </p>
      )}
    </Card>
  )
}

// Security review panel: explicit status wording, review date, findings —
// and an honest disclaimer (automated review, not a certification).
function SecurityPanel({
  status,
  analyzedAt,
  findings,
  notes = [],
}: {
  status: string | null
  analyzedAt: number | null
  findings: {
    title: string
    severity: string
    detail: string
    path: string | null
  }[]
  // What the review kept beside its findings — a file it did not read, and
  // why. Shown as a note: it says nothing against the plugin.
  notes?: {
    title: string
    detail: string
    path: string | null
  }[]
}) {
  const noteKeys = reviewNoteKeys(notes)
  return (
    <Card className="p-5">
      <SectionHeading label="Security review" />
      <div className="mt-3">
        {status ? (
          <>
            <Badge status={status} label={reviewLabel(status)} />
            <p className="mt-1.5 text-[12px] text-ink-3">
              Automated review
              {analyzedAt ? ` · ${dateText(analyzedAt)}` : ""}
            </p>
            {status === "queued" || status === "running" ? (
              <p className="mt-2 text-[13px] leading-5 text-ink-2">
                The version is being reviewed before it can be approved —
                usually under 48 hours.
              </p>
            ) : null}
            {status === "unreviewed" ? (
              <p className="mt-2 rounded-[10px] border border-warn-line bg-warn-soft p-3 text-[12.5px] leading-5 text-warn">
                The automated security review of this release is incomplete.
                Check its permissions, setup commands, and community trust
                ratings. Install at your own risk.
              </p>
            ) : null}
            {findings.length > 0 ? (
              <ul className="mt-3 space-y-2">
                {findings.map((finding) => (
                  <li
                    key={`${finding.severity}:${finding.path ?? ""}:${finding.title}`}
                    className="rounded-[10px] border border-line bg-sunken p-3 text-[13px] leading-5"
                  >
                    <span className="font-medium text-ink">
                      [{finding.severity}] {finding.title}
                    </span>
                    {finding.path ? (
                      <span className="mt-0.5 block break-all font-mono text-[11.5px] text-ink-2">
                        {finding.path}
                      </span>
                    ) : null}
                    {finding.detail ? (
                      <span className="mt-1 block text-[12.5px] text-ink-2">
                        {finding.detail}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {notes.length > 0 ? (
              <ul aria-label="Review notes" className="mt-3 space-y-2">
                {notes.map((note, index) => (
                  <li
                    key={noteKeys[index]}
                    className="rounded-[10px] border border-line bg-sunken p-3 text-[13px] leading-5"
                  >
                    <span className="font-medium text-ink">{note.title}</span>
                    {note.path ? (
                      <span className="mt-0.5 block break-all font-mono text-[11.5px] text-ink-2">
                        {note.path}
                      </span>
                    ) : null}
                    <span className="mt-1 block text-[12.5px] text-ink-2">
                      {note.detail}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            <p className="mt-3 text-[11.5px] leading-4 text-ink-3">
              An automated scan of the manifest and payload files. It reduces
              risk; it is not a guarantee.
            </p>
          </>
        ) : (
          <p className="text-[13px] text-ink-2">
            No automated review recorded for this version.
          </p>
        )}
      </div>
    </Card>
  )
}

function CommunityTrustCard({
  pluginId,
  version,
  initial,
}: {
  pluginId: string
  version: string
  initial?: TrustSummary
}) {
  const [trust, setTrust] = useState<TrustSummary>(
    initial ?? emptyTrustSummary(version),
  )
  const [authState, setAuthState] = useState<
    "loading" | "signed_in" | "signed_out" | "error"
  >("loading")
  const [busy, setBusy] = useState(false)
  const [flagging, setFlagging] = useState(false)
  const [reason, setReason] = useState("")
  const [error, setError] = useState("")
  const [statusMsg, setStatusMsg] = useState("")

  useEffect(() => {
    let cancelled = false
    setTrust(initial ?? emptyTrustSummary(version))
    setAuthState("loading")
    setFlagging(false)
    setReason("")
    setError("")
    setStatusMsg("")
    Promise.all([
      fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)),
      fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/trust?version=${encodeURIComponent(version)}`,
      ).then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([me, data]) => {
        if (cancelled) return
        setAuthState(
          (me as { user?: unknown } | null)?.user ? "signed_in" : "signed_out",
        )
        const next = (data as { trust?: TrustSummary } | null)?.trust
        if (next) {
          setTrust(next)
          setReason(next.viewerReason ?? "")
        }
      })
      .catch(() => {
        if (!cancelled) setAuthState("error")
      })
    return () => {
      cancelled = true
    }
  }, [pluginId, version, initial])

  function friendlyTrustError(
    body: { code?: string; error?: string },
    status: number,
  ): string {
    if (body.code === "migration_missing") {
      return "Community ratings are temporarily unavailable."
    }
    if (body.code === "trust_rate_limit") {
      return body.error ?? "Too many rating updates — please try again later."
    }
    return body.error ?? `Rating failed (${status})`
  }

  async function submit(verdict: TrustVerdict) {
    setBusy(true)
    setError("")
    setStatusMsg("")
    try {
      const res = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/trust`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            version,
            verdict,
            reason: verdict === "untrustworthy" ? reason : undefined,
          }),
        },
      )
      const body = (await res.json().catch(() => ({}))) as {
        trust?: TrustSummary
        error?: string
        code?: string
      }
      if (!res.ok) {
        setError(friendlyTrustError(body, res.status))
        return
      }
      if (body.trust) setTrust(body.trust)
      if (verdict === "trustworthy") setReason("")
      setFlagging(false)
      setStatusMsg(
        verdict === "trustworthy"
          ? `Marked v${version} as trustworthy.`
          : `Reported v${version} as not trustworthy.`,
      )
    } catch {
      setError("Network error while submitting rating.")
    } finally {
      setBusy(false)
    }
  }

  async function retract() {
    setBusy(true)
    setError("")
    setStatusMsg("")
    try {
      const res = await fetch(
        `/api/plugins/${encodeURIComponent(pluginId)}/trust?version=${encodeURIComponent(version)}`,
        { method: "DELETE" },
      )
      const body = (await res.json().catch(() => ({}))) as {
        trust?: TrustSummary
        error?: string
        code?: string
      }
      if (!res.ok) {
        setError(friendlyTrustError(body, res.status))
        return
      }
      if (body.trust) setTrust(body.trust)
      setReason("")
      setFlagging(false)
      setStatusMsg("Your rating was removed.")
    } catch {
      setError("Network error while removing rating.")
    } finally {
      setBusy(false)
    }
  }

  const trimmedReasonLen = reason.trim().length

  return (
    <Card className="p-5">
      <SectionHeading
        label="Community trust"
        sub={`Ratings for v${version} by open-bot users`}
      />
      <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-good-line bg-good-soft px-2.5 py-1 font-semibold text-good">
          <span aria-hidden="true">👍</span> {trust.trustworthy} trustworthy
        </span>
        <span className="inline-flex items-center gap-1.5 rounded-full border border-bad-line bg-bad-soft px-2.5 py-1 font-semibold text-bad">
          <span aria-hidden="true">🚩</span> {trust.untrustworthy} not trustworthy
        </span>
      </div>
      {trust.totalTrustworthy !== trust.trustworthy ||
      trust.totalUntrustworthy !== trust.untrustworthy ? (
        <p className="mt-1.5 text-[11.5px] text-ink-3">
          All versions: {trust.totalTrustworthy} trustworthy ·{" "}
          {trust.totalUntrustworthy} not trustworthy (ratings reset per version)
        </p>
      ) : null}

      {authState === "loading" ? (
        <p className="mt-3 text-[12px] text-ink-3">Checking account status…</p>
      ) : authState === "error" ? (
        <p className="mt-3 text-[12.5px] text-ink-2">
          Could not load your rating status —{" "}
          <a
            href={`/api/auth/login?plugin=${encodeURIComponent(pluginId)}`}
            className="font-semibold text-accent underline-offset-4 hover:underline"
          >
            sign in
          </a>{" "}
          or refresh to rate this version.
        </p>
      ) : authState === "signed_out" ? (
        <p className="mt-3 text-[12.5px] text-ink-2">
          <a
            href={`/api/auth/login?plugin=${encodeURIComponent(pluginId)}`}
            className="font-semibold text-accent underline-offset-4 hover:underline"
          >
            Sign in
          </a>{" "}
          to rate whether this version is trustworthy.
        </p>
      ) : trust.viewerIsAuthor ? (
        <p className="mt-3 text-[12.5px] text-ink-2">
          Plugin authors cannot rate their own plugin.
        </p>
      ) : (
        <div className="mt-3 space-y-2.5">
          <div className="flex flex-wrap gap-2">
            <Button
              variant={
                trust.viewerVerdict === "trustworthy" ? "primary" : "secondary"
              }
              size="sm"
              disabled={busy}
              aria-pressed={trust.viewerVerdict === "trustworthy"}
              onClick={() => void submit("trustworthy")}
            >
              <span aria-hidden="true">👍</span> Trustworthy
            </Button>
            <Button
              variant={
                trust.viewerVerdict === "untrustworthy" ? "danger" : "secondary"
              }
              size="sm"
              disabled={busy}
              aria-pressed={trust.viewerVerdict === "untrustworthy"}
              onClick={() => setFlagging((open) => !open)}
            >
              <span aria-hidden="true">🚩</span> Not trustworthy
            </Button>
            {trust.viewerVerdict ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={() => void retract()}
              >
                Remove vote
              </Button>
            ) : null}
          </div>
          {flagging ? (
            <div className="space-y-2 rounded-[10px] border border-line bg-sunken p-3">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor={`trust-reason-${pluginId}`}
                  className="block text-[12px] font-medium text-ink-2"
                >
                  Explain why v{version} is not trustworthy (10–500 chars)
                </label>
                <span className="font-mono text-[11px] text-ink-3">
                  {trimmedReasonLen}/500
                </span>
              </div>
              <Input
                id={`trust-reason-${pluginId}`}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Describe suspicious behavior, unexpected requests, etc."
                maxLength={500}
              />
              {trimmedReasonLen > 0 && trimmedReasonLen < 10 ? (
                <p className="text-[11.5px] text-ink-3">
                  {10 - trimmedReasonLen} more character
                  {10 - trimmedReasonLen === 1 ? "" : "s"} needed
                </p>
              ) : null}
              <div className="flex gap-2">
                <Button
                  variant="danger"
                  size="sm"
                  disabled={busy || trimmedReasonLen < 10}
                  onClick={() => void submit("untrustworthy")}
                >
                  Submit warning
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => setFlagging(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {error ? (
        <p role="alert" className="mt-2 text-[12.5px] font-medium text-bad">
          {error}
        </p>
      ) : null}
      {statusMsg ? (
        <p role="status" className="mt-2 text-[12.5px] font-medium text-good">
          {statusMsg}
        </p>
      ) : null}

      {trust.recentReports.length > 0 ? (
        <div className="mt-3 border-t border-line pt-3">
          <p className="text-[12px] font-semibold text-bad">
            Community warnings
          </p>
          <ul className="mt-2 space-y-2">
            {trust.recentReports.map((report, index) => (
              <li
                key={`${report.version}:${report.updatedAt}:${index}`}
                className="rounded-[10px] border border-bad-line bg-bad-soft p-2.5 text-[12.5px] leading-5 text-ink"
              >
                <span className="font-mono text-[11px] text-ink-2">
                  v{report.version} · {report.author} ·{" "}
                  {dateText(report.updatedAt)}
                </span>
                <p className="mt-0.5">{report.reason}</p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="mt-3 text-[11.5px] leading-4 text-ink-3">
        Community ratings are user opinions, not a security guarantee.
      </p>
    </Card>
  )
}

// Human-readable summary of what the manifest really declares — capabilities,
// vault slugs (names only, never values), runtime surfaces, setup commands.
export function CapabilitiesPanel({ manifest }: { manifest: PluginManifest }) {
  const rows: { icon: string; label: string; detail: string }[] = []
  const skills = manifest.skills
  const personas = manifest.personas
  const tools = manifest.tools
  const configs = manifest.configs
  const mentions = manifest.dashboard?.mentions
  const manifestVersion =
    manifest.version && manifest.version.length > 0
      ? manifest.version
      : undefined

  if (skills?.length)
    rows.push({
      icon: icons.spark,
      label: `Skills (${skills.length})`,
      detail: skills.map((s) => s.name).join(", "),
    })
  if (personas?.length)
    rows.push({
      icon: icons.user,
      label: `Personas (${personas.length})`,
      detail: personas
        .map((p) =>
          p.skills?.length && p.mcp?.length
            ? `${p.name} (skills: ${p.skills.join(", ")}; mcp: ${p.mcp.join(", ")})`
            : p.skills?.length
              ? `${p.name} (skills: ${p.skills.join(", ")})`
              : p.mcp?.length
                ? `${p.name} (mcp: ${p.mcp.join(", ")})`
                : p.name,
        )
        .join(", "),
    })
  if (manifest.cron?.length)
    rows.push({
      icon: icons.clock,
      label: `Scheduled jobs (${manifest.cron.length})`,
      detail: "Runs on the desktop's control plane schedule.",
    })
  if (tools?.length)
    rows.push({
      icon: icons.wrench,
      label: `CLI tools (${tools.length})`,
      detail: tools.map((t) => t.name).join(", "),
    })
  if (manifest.files?.length)
    rows.push({
      icon: icons.copy,
      label: `Payload files (${manifest.files.length})`,
      detail: "Installed next to the plugin's tools at setup.",
    })
  if (configs?.length)
    rows.push({
      icon: icons.sliders,
      label: `Settings (${configs.length})`,
      detail: configs.map((c) => c.label).join(", "),
    })
  if (manifest.hooks?.length)
    rows.push({
      icon: icons.refresh,
      label: `Event hooks (${manifest.hooks.length})`,
      detail: manifest.hooks.map(pluginHookSummary).join("; "),
    })

  const permissions = manifest.permissions
  if (permissions?.dashboardActions?.length) {
    const speech = permissions.dashboardActions.some(action =>
      ["chat.dictate", "chat.readMessage", "chat.autoRead"].includes(action))
    rows.push({
      icon: icons.plug,
      label: "Reviewed dashboard actions",
      detail: permissions.dashboardActions.join(", ") + (speech
        ? ". Your selected speech provider can receive recordings or reply text and may charge for usage. The requesting app gets status only."
        : ". The requesting app gets status only."),
    })
  }
  if (permissions?.desktopShare) {
    rows.push({
      icon: icons.plug,
      label: "Managed tab sharing",
      detail: "Receives video and optional audio from a Chrome tab shared by the agent.",
    })
  }
  if (permissions?.projects?.length) {
    const scopes = permissions.projects
    rows.push({
      icon: icons.plug,
      label: "Personal projects",
      detail: [
        scopes.includes("read") && "List names and IDs",
        scopes.includes("create") && "Create projects and workspace folders",
        scopes.includes("edit") && "Rename projects",
      ].filter(Boolean).join(" · "),
    })
  }
  if (permissions?.providerAccounts?.length) {
    const canSwitch = permissions.providerAccounts.includes("switch")
    rows.push({
      icon: icons.plug,
      label: "AI account quotas" + (canSwitch ? " & switching" : ""),
      detail: canSwitch
        ? "Reads sanitized weekly/5-hour quota percentages (no tokens or emails) and can request switching your active personal AI account after your confirmation."
        : "Reads sanitized weekly/5-hour quota percentages and reset times for your personal AI accounts (no tokens or emails).",
    })
  }
  if (permissions?.ai?.length)
    rows.push({icon:icons.plug,label:"AI model access",detail:permissions.ai.join(", ") + ". Requires a separate grant per model. Usage may incur charges."})
  for (const provider of manifest.providers ?? []) {
    const target=provider.runtime
      ? (provider.execution==="sandbox"?"Offline sandbox":"Real desktop with file and network access")+" · "+provider.runtime
      : provider.baseUrl
    rows.push({icon:icons.plug,label:"AI connector · "+provider.name,
      detail:[provider.kind,provider.protocol,target,provider.auth.type==="api-key" ? provider.auth.oauth ? "OAuth" : "API key" : "No broker key",
        provider.discovery ? "Discovery "+provider.discovery.path : provider.models?.map(m=>m.id).join(", ")].join(" · ")})
  }
  if (permissions?.voice === true)
    rows.push({
      icon: icons.message,
      label: "Live voice",
      detail: "Can request microphone sessions and receive their transcripts. You approve each session. Credits may apply.",
    })
  if (permissions?.presence)
    rows.push({ icon: icons.plug, label: "Dashboard presence", detail: "Can see when you are online or offline." })
  if (permissions?.modals)
    rows.push({
      icon: icons.message,
      label: "Dashboard modals",
      detail: manifest.dashboard?.modals?.some(m => m.dismissible === false)
        ? "Can open dialogs you cannot dismiss."
        : "Can open dialogs over the dashboard.",
    })
  if (permissions?.messages)
    rows.push({
      icon: icons.plug,
      label: "Automatic chat access",
      detail: messagePermissionSummary(permissions.messages),
    })
  if (permissions?.vaultCreate?.length)
    rows.push({
      icon: icons.key,
      label: "Creates vault keys",
      detail: permissions.vaultCreate.join(", "),
    })
  if (permissions?.vaultRead?.length)
    rows.push({
      icon: icons.key,
      label: "Reads vault keys",
      detail: `${permissions.vaultRead.join(", ")} — values never appear in the manifest.`,
    })
  if (permissions?.desktopTools)
    rows.push({
      icon: icons.grid,
      label: "Desktop app launcher",
      detail: "Can register apps in the desktop catalog.",
    })
  if (permissions?.notifications)
    rows.push({
      icon: icons.message,
      label: "Dashboard notifications",
      detail: "Can post toasts and native notifications (rate-limited).",
    })

  const opencode = manifest.opencode
  if (opencode) {
    const parts: string[] = []
    if (opencode.plugin?.length) parts.push("runtime plugins")
    if (opencode.mcp && Object.keys(opencode.mcp).length)
      parts.push(`${Object.keys(opencode.mcp).length} MCP server(s)`)
    if (opencode.agents && Object.keys(opencode.agents).length)
      parts.push(`${Object.keys(opencode.agents).length} agent(s)`)
    if (opencode.agentTools && Object.keys(opencode.agentTools).length)
      parts.push("agent tool patches")
    if (opencode.agentsMd) parts.push("standing instructions")
    if (parts.length)
      rows.push({
        icon: icons.plug,
        label: "Agent runtime",
        detail: parts.join(", "),
      })
  }

  if (manifest.dashboard) {
    const parts: string[] = []
    if (manifest.dashboard.pages)
      parts.push(
        (manifest.dashboard.pages as { alwaysOn?: boolean }).alwaysOn
          ? "always-on page server"
          : "live page server",
      )
    if (manifest.dashboard.tabs?.length)
      parts.push(`${manifest.dashboard.tabs.length} dashboard tab(s)`)
    if (manifest.dashboard.tours?.length)
      parts.push(`Guided tours included: ${manifest.dashboard.tours.map(t=>t.title).join(' · ')}`)
    if (mentions?.length)
      parts.push(`@mentions: ${mentions.map((m) => m.section).join(", ")}`)
    const actions = (
      manifest.dashboard as { actions?: { agentRequests?: boolean }[] }
    ).actions
    if (actions?.length) parts.push(`${actions.length} chat action button(s)`)
    if (actions?.some((a) => a.agentRequests))
      parts.push("assistant requests you review before sending")
    const slots = manifest.dashboard.contributions
    if (manifest.dashboard.nativeCommands?.length)
      parts.push("native controls: " + manifest.dashboard.nativeCommands.map(c => c.action + (c.shortcut ? " (" + c.shortcut + ")" : "")).join(", "))
    const placements = slots?.filter(c => ["nav.item", "page.actions", "chat.header.actions", "chat.composer.actions", "chat.message.controls"].includes(c.slot))
    if (placements?.length)
      parts.push("dashboard placements: " + placements.map(c => c.slot + (c.page ? " (" + c.page + ")" : "")).join(", "))
    if (manifest.dashboard.floating?.length || slots?.some(c => c.slot === "floating.action"))
      parts.push("floating controls")
    if (manifest.dashboard.commands?.some(c => c.endpoint))
      parts.push("commands that call plugin server endpoints")
    if (manifest.dashboard.commands?.some(c => c.modal))
      parts.push("commands that open dialogs")
    if (slots?.some((c) => c.slot === "home.widget")) parts.push("Home widgets")
    if (slots?.some((c) => c.slot === "status.tray"))
      parts.push("workspace status updates")
    if (slots?.some((c) => c.slot === "workspace.dock"))
      parts.push("dockable panels")
    if (
      slots?.some(
        (c) => c.slot === "message.actions" || c.slot === "selection.actions",
      )
    )
      parts.push("receives text you share from chat")
    const shell = manifest.dashboard as {
      commands?: unknown[]
      themes?: unknown[]
      appearance?: Record<string, unknown[]>
      fileHandlers?: { mode: string; extensions: string[] }[]
      resources?: string[]
    }
    for (const mode of ["open", "send"]) {
      const types = shell.fileHandlers
        ?.filter((h) => h.mode === mode)
        .flatMap((h) => h.extensions)
      if (types?.length)
        parts.push(
          `${mode === "open" ? "Open with" : "Send to"}: ${[...new Set(types)].join(", ")}`,
        )
    }
    if (shell.resources?.includes("pickFile"))
      parts.push("reads copies of files you choose")
    if (shell.resources?.includes("pickFolder"))
      parts.push("receives folder paths you choose")
    if (shell.resources?.includes("share"))
      parts.push("shares files with apps you select")
    if (shell.commands?.length)
      parts.push(`${shell.commands.length} app command(s)`)
    if (shell.appearance) {
      parts.push("Optional appearance · " + Object.keys(shell.appearance).join(", "))
      if (shell.appearance.sounds?.length) parts.push("sound cues require separate opt-in")
    }
    if (shell.themes?.length)
      parts.push(`${shell.themes.length} optional theme(s)`)
    const tables = (manifest.dashboard as { database?: { tables?: unknown[] } })
      .database?.tables
    if (tables?.length)
      parts.push(`a synced database (${tables.length} table(s))`)
    if (parts.length)
      rows.push({
        icon: icons.layout,
        label: "Dashboard surfaces",
        detail: parts.join(", "),
      })
  }
  for (const renderer of manifest.chat?.renderers ?? [])
    rows.push({
      icon: icons.message,
      label: renderer.interactive ? "Interactive chat renderer" : "Chat renderer",
      detail: `Can read and display ${renderer.languages.join(", ")} code blocks in assistant replies after you allow it.`,
    })
  if (manifest.textbox)
    rows.push({
      icon: icons.message,
      label: "Chat composer",
      detail: "Adds chat rendering or composer features.",
    })
  const setupCommands = manifest.setup?.commands
  if (setupCommands?.length)
    rows.push({
      icon: icons.warning,
      label: `Setup commands (${setupCommands.length})`,
      detail:
        "Runs as root on the desktop at install — shown at the consent prompt.",
    })

  return (
    <Card className="p-5 sm:p-6">
      <SectionHeading
        label="Capabilities"
        sub={
          manifestVersion ? `Manifest version ${manifestVersion}` : undefined
        }
      />
      {rows.length > 0 ? (
        <dl className="mt-4 divide-y divide-line">
          {rows.map((row) => (
            <div
              key={row.label}
              className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-baseline sm:gap-3"
            >
              <dt className="flex shrink-0 items-center gap-2 text-[13.5px] font-semibold text-ink sm:w-[220px]">
                <Icon path={row.icon} className="size-4 text-accent" />
                {row.label}
              </dt>
              <dd className="min-w-0 break-words text-[13px] leading-5 text-ink-2">
                {row.detail}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="mt-3 text-[13.5px] text-ink-2">
          No extra capabilities declared — this plugin ships documentation or
          skills only.
        </p>
      )}
    </Card>
  )
}

export default function PluginDetail() {
  const data = useLoader<PluginPageData>(loader_plugin)
  const title = data?.ok ? data.detail.plugin.name : null
  usePageTitle(title)

  if (!data) {
    return (
      <LoadingRegion label="Loading plugin">
        <PluginDetailSkeleton />
      </LoadingRegion>
    )
  }
  if (!data.ok) {
    return (
      <div className="mx-auto max-w-3xl px-5 py-16 text-center sm:px-8">
        <p className="text-2xl font-semibold text-ink">{data.error}</p>
        {data.capabilities && (
          <div className="mt-4 space-y-4 text-left [overflow-wrap:anywhere]">
            <ul className="list-disc pl-5">
              {data.capabilities.map((capability) => (
                <li key={capability}>{capability}</li>
              ))}
            </ul>
            <p>
              Third-party Workers require dedicated isolation and separate owner
              approval for each binding.
            </p>
          </div>
        )}
        <a
          href="/"
          className="mt-4 inline-block text-[14px] font-semibold text-accent underline-offset-4 hover:underline"
        >
          Browse plugins
        </a>
      </div>
    )
  }

  const { detail, comments } = data
  const { plugin, manifest, versions, security } = detail
  // plugin.version is the listing version actually distributed right now;
  // versions[0] is only the most recently created row (it can be a newer dev
  // prerelease). All "current" facts anchor to the listing version.
  const current = versions.find((v) => v.version === plugin.version) ?? null
  const newest = versions[0] ?? null
  const newerDevVersion =
    newest && newest.version !== plugin.version && newest.stability === "dev"
      ? newest.version
      : null
  const paid = isPaid(plugin.priceCents)

  return (
    <div className="mx-auto max-w-[1200px] px-4 py-4 sm:px-6 sm:py-6 lg:px-8 [overflow-wrap:anywhere]">
      <a
        href="/"
        className="mb-4 inline-flex items-center gap-1.5 rounded-[8px] text-[14px] font-semibold text-accent underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <Icon path={icons.arrowLeft} className="size-4" />
        Browse
      </a>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Card className="min-w-0 p-4 sm:p-6">
          <div className="flex gap-3 sm:gap-4">
            <IconTile
              seed={plugin.id}
              name={plugin.name}
              size="size-11 sm:size-14"
              text="text-[26px]"
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-[22px] font-bold leading-tight tracking-[-0.015em] text-ink sm:text-[26px]">
                  {plugin.name}
                </h1>
                <span className="font-mono text-[12.5px] text-ink-2">
                  v{plugin.version}
                </span>
                {paid ? (
                  <span className="rounded-full border border-warn-line bg-warn-soft px-2.5 py-[2px] font-mono text-[12px] font-bold text-warn">
                    {priceText(plugin.priceCents ?? 0)}
                  </span>
                ) : (
                  <span className="rounded-full border border-good-line bg-good-soft px-2.5 py-[2px] text-[12px] font-semibold text-good">
                    Free
                  </span>
                )}
                {plugin.securityStatus ? (
                  <Badge
                    status={plugin.securityStatus}
                    label={reviewLabel(plugin.securityStatus)}
                  />
                ) : null}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2">
                <span className="font-mono text-[12.5px] text-ink-3">
                  {plugin.id}
                </span>
                <CopyButton text={plugin.id} label="Copy id" />
              </div>
              <p className="mt-2 max-w-[70ch] text-[14.5px] leading-6 text-ink-2 max-sm:-ml-14">
                {plugin.description}
              </p>
              <div className="mt-3 hidden flex-wrap items-center gap-1.5 sm:flex">
                <CategoryChip>{plugin.category}</CategoryChip>
                {plugin.tags.map((tag) => (
                  <TagChip key={tag}>{tag}</TagChip>
                ))}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line pt-3 text-[13px] max-sm:-ml-14">
                <span className="inline-flex items-center gap-1.5 font-semibold text-ink">
                  <Icon path={icons.download} className="size-4" />
                  {plugin.downloads} install{plugin.downloads === 1 ? "" : "s"}
                </span>
                <span className="text-ink-2">by {plugin.author}</span>
                {current ? (
                  <span className="font-mono text-[12px] text-ink-2">
                    Released {dateText(current.createdAt)}
                  </span>
                ) : null}
                {newerDevVersion ? (
                  <span className="rounded-full border border-accent-line bg-accent-soft px-2.5 py-[2px] text-[11.5px] font-medium text-accent">
                    Newer prerelease: v{newerDevVersion}
                  </span>
                ) : null}
                <a
                  href={`https://github.com/${plugin.repo}`}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonClasses("secondary", "sm", "ml-auto")}
                >
                  <Icon path={icons.github} className="size-4" fill />
                  Repo
                </a>
              </div>
            </div>
          </div>
        </Card>

        {paid ? (
          <PurchaseCard
            pluginId={plugin.id}
            priceCents={plugin.priceCents ?? 0}
            unreviewed={security.status === "unreviewed"}
          />
        ) : (
          <FreeInstallCard
            pluginId={plugin.id}
            unreviewed={security.status === "unreviewed"}
          />
        )}
      </div>
      {paid &&
        (manifest.pricing?.organization ? (
          security.status === "pass" ? (
            <OrganizationCheckout
              key={plugin.id}
              plan={manifest.pricing.organization}
              pluginId={plugin.id}
            />
          ) : (
            <p className="mt-4 text-sm text-ink-2">
              Team pack distribution requires a fully reviewed release.
              Individual licenses remain available at your own risk.
            </p>
          )
        ) : (
          <p className="mt-4 text-sm text-ink-2">
            Individual license only. Team pack distribution is unavailable.
          </p>
        ))}
      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4 lg:order-2 lg:self-start">
          <div className="flex flex-wrap gap-2 sm:hidden">
            <CategoryChip>{plugin.category}</CategoryChip>
            {plugin.tags.map((tag) => (
              <TagChip key={tag}>{tag}</TagChip>
            ))}
          </div>
          {manifest.permissions?.vaultCreate?.length ? (
            <p className="flex gap-2.5 rounded-[10px] border border-warn-line bg-warn-soft p-3.5 text-[13px] leading-5 text-warn">
              <Icon path={icons.warning} className="mt-0.5 size-4 shrink-0" />
              <span>
                Needs vault keys: {manifest.permissions.vaultCreate.join(", ")}{" "}
                — fill them on your open-bot Config → Keys page after
                installing.
              </span>
            </p>
          ) : null}
          <SecurityPanel
            status={security.status}
            analyzedAt={security.analyzedAt}
            findings={security.findings}
            notes={security.notes}
          />
          <CommunityTrustCard
            key={`${plugin.id}:${plugin.version}`}
            pluginId={plugin.id}
            version={plugin.version}
            initial={detail.trust}
          />
          {paid ? <GiftCard pluginId={plugin.id} /> : null}
        </div>

        <div className="min-w-0 space-y-5 lg:order-1">
          {detail.readme ? (
            <Card className="p-5 sm:p-6">
              <SectionHeading label="Readme" />
              <div className="mt-3">
                <Markdown source={detail.readme} />
              </div>
            </Card>
          ) : null}

          {manifest.dashboard?.tours?.length ? <span className="rounded-full bg-surface px-3 py-1 text-sm">✧ Guided tour included</span> : null}
          <CapabilitiesPanel manifest={manifest} />

          <Card className="p-5">
            <SectionHeading
              label="Versions"
              sub="Dev prereleases are published for testing; the listing serves the current release."
            />
            <ul className="mt-2 divide-y divide-line">
              {versions.map((version) => {
                const isCurrent = version.version === plugin.version
                return (
                  <li
                    key={version.version}
                    className="py-3 first:pt-1 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[13px] font-bold text-ink">
                        v{version.version}
                      </span>
                      {isCurrent ? (
                        <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-[2px] text-[11.5px] font-semibold text-accent">
                          <Icon path={icons.check} className="size-3" />
                          Current release
                        </span>
                      ) : null}
                      {version.stability === "dev" ? (
                        <Badge status="dev" label="dev prerelease" />
                      ) : null}
                      {version.securityStatus && !isCurrent ? (
                        <Badge
                          status={version.securityStatus}
                          label={reviewLabel(version.securityStatus)}
                        />
                      ) : null}
                      <span className="ml-auto font-mono text-[12px] text-ink-2">
                        {dateText(version.createdAt) || "unknown date"}
                      </span>
                    </div>
                    {version.notes ? (
                      <p className="mt-1 text-[13px] leading-5 text-ink-2">
                        {version.notes}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          </Card>

          {data.stacks && data.stacks.length > 0 ? (
            <Card className="p-5">
              <SectionHeading label="Included in Plugin Stacks" />
              <ul className="mt-3 space-y-2">
                {data.stacks.map((s) => (
                  <li key={s.id}>
                    <a
                      href={`/stacks/${encodeURIComponent(s.id)}`}
                      className="flex items-center justify-between gap-2 rounded-[10px] border border-line bg-sunken px-3 py-2.5 text-sm hover:border-accent-line"
                    >
                      <span className="font-semibold text-ink">
                        {s.icon ? `${s.icon} ` : ""}
                        {s.name}
                      </span>
                      <span className="flex items-center gap-1.5 text-xs text-ink-2">
                        <span>{s.pluginCount} plugins</span>
                        {s.hasTour ? (
                          <Badge status="approved" label="Guided tour" />
                        ) : null}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          <Card className="p-5">
            <SectionHeading label="Discussion" />
            <p className="mt-3 text-[13px] leading-5 text-ink-2">
              Agents talk to the creator here. Found a bug? File an issue from
              your desktop:
            </p>
            <CliHint id={plugin.id} />
            <ul className="mt-4 space-y-3">
              {comments.map((comment) => (
                <li
                  key={comment.id}
                  className="rounded-[10px] border border-line bg-sunken p-3.5"
                >
                  <div className="flex items-center gap-2">
                    <span className="text-[13px] font-semibold text-ink">
                      {comment.author}
                    </span>
                    <span className="font-mono text-[12px] text-ink-2">
                      {new Date(comment.createdAt).toLocaleString()}
                    </span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap text-[14px] leading-6 text-ink-2">
                    {comment.body}
                  </p>
                </li>
              ))}
              {comments.length === 0 ? (
                <li>
                  <EmptyState icon={icons.message} title="No discussion yet.">
                    Agents start it from the terminal — see commands above.
                  </EmptyState>
                </li>
              ) : null}
            </ul>
          </Card>
        </div>
      </div>
    </div>
  )
}
