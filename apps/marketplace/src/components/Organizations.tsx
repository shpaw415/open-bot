import type { OrganizationPricing } from "@open-bot/plugin-kit"
import { useEffect, useState } from "react"
import { priceText } from "../lib/format"
import { Button, Card, Input, SectionHeading } from "./ui"

type Scoped = { organization_id: string }
type Account = {
  userId: string
  organizations: { id: string; name: string }[]
  admins: (Scoped & { user_id: string })[]
  instances: (Scoped & {
    key_id: string
    name: string
    revoked_at: number | null
  })[]
  licenses: (Scoped & {
    plugin_id: string
    capacity: number | null
    used: number
  })[]
  purchases: (Scoped & {
    id: string
    plugin_id: string
    amount_cents: number
    status: string
    seats: number | null
  })[]
}
const row = "mt-3 flex flex-wrap items-center gap-2"
const select = "rounded-lg border border-line bg-surface p-2 text-sm"

async function post(url: string, body: object) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  const result = (await response.json()) as {
    error?: string
    checkoutUrl?: string
  }
  if (!response.ok) throw new Error(result.error ?? "Request failed")
  return result
}

export function Organizations({
  keys,
}: {
  keys: { id: string; label: string; hint: string; revoked: boolean }[]
}) {
  const [data, setData] = useState<Account>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let active = true
    fetch("/api/organizations")
      .then(async (res) => {
        if (!res.ok) throw new Error()
        const account = (await res.json()) as Account
        if (active) setData(account)
      })
      .catch(() => {
        if (active) setError("Could not load organizations.")
      })
    return () => {
      active = false
    }
  }, [revision])
  async function mutate(
    action: string,
    organizationId?: string,
    fields?: object,
  ) {
    setBusy(true)
    setError("")
    try {
      await post("/api/organizations", { action, organizationId, ...fields })
      refresh((n) => n + 1)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed")
    } finally {
      setBusy(false)
    }
  }
  const available = keys.filter(
    (k) => !k.revoked && !data?.instances.some((i) => i.key_id === k.id),
  )
  return (
    <section id="organizations">
      <Card className="mt-6 p-6">
        <SectionHeading label="Organizations" />
        <p className="mt-2 text-sm text-ink-2">
          Buy team licenses on plugin pages. Register the marketplace account
          key configured on each instance. Registration grants no access to
          business records.
        </p>
        {error && (
          <p role="alert" className="text-bad">
            {error}
          </p>
        )}
        <Button
          size="sm"
          onClick={() => {
            setError("")
            refresh((n) => n + 1)
          }}
        >
          Refresh
        </Button>
        {data && (
          <fieldset disabled={busy} className="min-w-0 text-sm">
            <p className="mt-3 break-all">
              Your marketplace ID: <code>{data.userId}</code>
            </p>
            <form
              className={row}
              onSubmit={(e) => {
                e.preventDefault()
                void mutate("create", undefined, {
                  name: new FormData(e.currentTarget).get("name"),
                })
              }}
            >
              <Input
                name="name"
                required
                maxLength={80}
                aria-label="Organization name"
                placeholder="Organization name"
              />
              <Button type="submit">Create organization</Button>
            </form>
            {data.organizations.map(({ id, name }) => {
              const here = (item: Scoped) => item.organization_id === id
              const admins = data.admins.filter(here)
              const instances = data.instances.filter(here)
              return (
                <section key={id} className="mt-6 border-t border-line pt-4">
                  <h3 className="font-semibold">{name}</h3>
                  <code className="break-all text-xs">{id}</code>
                  <h4 className="mt-4 font-semibold">Administrators</h4>
                  {admins.map((a) => (
                    <div className={row} key={a.user_id}>
                      <code className="break-all">{a.user_id}</code>
                      {admins.length > 1 && (
                        <Button
                          size="sm"
                          variant="danger"
                          onClick={() => {
                            if (
                              confirm(`Remove ${a.user_id} as administrator?`)
                            )
                              void mutate("removeAdmin", id, {
                                userId: a.user_id,
                              })
                          }}
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                  ))}
                  <form
                    className={row}
                    onSubmit={(e) => {
                      e.preventDefault()
                      void mutate("addAdmin", id, {
                        userId: new FormData(e.currentTarget).get("userId"),
                      })
                    }}
                  >
                    <Input
                      name="userId"
                      required
                      aria-label="Administrator marketplace ID"
                      placeholder="Marketplace account ID"
                    />
                    <Button type="submit">Add admin</Button>
                  </form>
                  <h4 className="mt-4 font-semibold">Instances</h4>
                  {instances.map((i) => (
                    <div className={row} key={i.key_id}>
                      {i.name} {i.revoked_at ? "(key revoked)" : ""}
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => {
                          if (
                            confirm(
                              `Disconnect ${i.name} and release its seats?`,
                            )
                          )
                            void mutate("unregister", id, { keyId: i.key_id })
                        }}
                      >
                        Disconnect
                      </Button>
                    </div>
                  ))}
                  {available.length ? (
                    <form
                      className={row}
                      onSubmit={(e) => {
                        e.preventDefault()
                        const f = new FormData(e.currentTarget)
                        const previousKeyId = f.get("previousKeyId")
                        if (
                          previousKeyId &&
                          !confirm(
                            "Transfer this instance’s seats to the new key?",
                          )
                        )
                          return
                        void mutate(
                          previousKeyId ? "replace" : "register",
                          id,
                          Object.fromEntries(f),
                        )
                      }}
                    >
                      <select
                        className={select}
                        name="keyId"
                        aria-label="Instance marketplace key"
                      >
                        {available.map((k) => (
                          <option key={k.id} value={k.id}>
                            {k.label} …{k.hint}
                          </option>
                        ))}
                      </select>
                      <select
                        className={select}
                        name="previousKeyId"
                        aria-label="Registration type"
                      >
                        <option value="">New instance</option>
                        {instances.map((i) => (
                          <option key={i.key_id} value={i.key_id}>
                            Replace {i.name}
                          </option>
                        ))}
                      </select>
                      <Input
                        name="name"
                        aria-label="New instance name"
                        maxLength={80}
                        placeholder="Name for new instance"
                      />
                      <Button type="submit">Register key</Button>
                    </form>
                  ) : (
                    <p>
                      Create a separate API key above for each new or
                      replacement instance.
                    </p>
                  )}
                  <h4 className="mt-4 font-semibold">Team licenses</h4>
                  {data.licenses.filter(here).map((l) => (
                    <p key={l.plugin_id}>
                      <a
                        className="underline"
                        href={`/plugins/${encodeURIComponent(l.plugin_id)}`}
                      >
                        {l.plugin_id}
                      </a>{" "}
                      · {l.used} / {l.capacity ?? "unlimited"} seats used
                    </p>
                  ))}
                  <details className="mt-3">
                    <summary>Recent orders</summary>
                    {data.purchases.filter(here).map((p) => (
                      <p key={p.id}>
                        {p.plugin_id} · {p.seats ?? "unlimited"} seats ·{" "}
                        {priceText(p.amount_cents)} · {p.status}
                      </p>
                    ))}
                  </details>
                </section>
              )
            })}
          </fieldset>
        )}
      </Card>
    </section>
  )
}

export function OrganizationCheckout({
  plan,
  pluginId,
}: {
  plan: OrganizationPricing
  pluginId: string
}) {
  const [orgs, setOrgs] = useState<Account["organizations"]>([])
  const [seats, setSeats] = useState(
    plan.model === "tiered" ? (plan.tiers[0]?.seats ?? 1) : 1,
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    fetch("/api/organizations?summary")
      .then(async (res) => {
        if (res.status === 401) return
        if (!res.ok) throw new Error()
        setOrgs(((await res.json()) as Account).organizations)
      })
      .catch(() => setError("Could not load organizations."))
  }, [])
  const amountCents =
    plan.model === "tiered"
      ? plan.tiers.find((t) => t.seats === seats)?.amount
      : plan.amount * (plan.model === "per-seat" ? seats : 1)
  return (
    <Card className="mt-4 p-5">
      <SectionHeading label="Organization license" />
      <p className="mt-2 text-sm">
        One-time purchase for team packs ·{" "}
        {plan.model === "tiered"
          ? plan.tiers
              .map((t) => `${t.seats} seats for ${priceText(t.amount)}`)
              .join(" · ")
          : `${priceText(plan.amount)} ${plan.model === "per-seat" ? "per seat" : "for unlimited seats"}`}
      </p>
      {orgs.length > 0 && (
        <form
          className={row}
          onSubmit={async (e) => {
            e.preventDefault()
            setBusy(true)
            setError("")
            try {
              const result = await post(
                `/api/plugins/${encodeURIComponent(pluginId)}/checkout`,
                {
                  organizationId: new FormData(e.currentTarget).get(
                    "organizationId",
                  ),
                  seats: plan.model === "unlimited" ? null : seats,
                  amountCents,
                },
              )
              if (!result.checkoutUrl) throw new Error("Checkout unavailable")
              window.location.assign(result.checkoutUrl)
            } catch (e) {
              setError(e instanceof Error ? e.message : "Checkout failed")
              setBusy(false)
            }
          }}
        >
          <select
            className={select}
            required
            name="organizationId"
            aria-label="Buying organization"
          >
            <option value="">Choose organization</option>
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name} · {o.id.slice(0, 8)}
              </option>
            ))}
          </select>
          {plan.model === "tiered" && (
            <select
              className={select}
              aria-label="Seat bundle"
              value={seats}
              onChange={(e) => setSeats(Number(e.target.value))}
            >
              {plan.tiers.map((t) => (
                <option key={t.seats} value={t.seats}>
                  {t.seats} seats
                </option>
              ))}
            </select>
          )}
          {plan.model === "per-seat" && (
            <label>
              Seats{" "}
              <input
                className={select}
                required
                type="number"
                min={1}
                max={Math.min(1000000, Math.floor(99999999 / plan.amount))}
                value={seats || ""}
                onChange={(e) => setSeats(Number(e.target.value))}
              />
            </label>
          )}
          <Button type="submit" disabled={busy || !amountCents}>
            Buy for organization · {priceText(amountCents ?? 0)}
          </Button>
        </form>
      )}
      <a className="mt-3 block text-sm underline" href="/account#organizations">
        Create or manage organizations
      </a>
      {error && (
        <p role="alert" className="text-bad">
          {error}
        </p>
      )}
    </Card>
  )
}
