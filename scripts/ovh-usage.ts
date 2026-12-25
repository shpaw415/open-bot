import { readJson } from "./nova-session"
import type { SpendEvidence } from "./scaling-spend"

export type UsageConfig = {
  account: "ca" | "eu" | "us"
  controlProject: string
  maxAgeSeconds: number
  token: () => string
  send?: (url: string, init: BunFetchRequestInit) => Promise<Response>
}

function check(condition: unknown): asserts condition {
  if (!condition) throw Error("OVHcloud project usage unavailable")
}

function record(value: unknown) {
  check(value && typeof value === "object" && !Array.isArray(value))
  return value as Record<string, unknown>
}

function timestamp(value: unknown) {
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|\+00:00)$/.test(value),
  )
  const time = Date.parse(value)
  check(new Date(time).toISOString().slice(0, 19) === value.slice(0, 19))
  return time
}

// Preserve numeric tokens until the aggregate is identified. Never round a
// charge down through a binary float, even at a one-millionth boundary.
class Decimal {
  constructor(readonly source: string) {}
  micros() {
    check(this.source.length <= 64)
    const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(this.source)
    check(match)
    const fraction = match[2] ?? ""
    const shift = 6 + Number(match[3] ?? 0) - fraction.length
    check(Math.abs(shift) <= 400)
    const amount = BigInt(match[1] + fraction)
    const factor = 10n ** BigInt(Math.abs(shift))
    const result =
      shift >= 0 ? amount * factor : (amount + factor - 1n) / factor
    check(result <= BigInt(Number.MAX_SAFE_INTEGER))
    return Number(result)
  }
}

function total(data: Record<string, unknown>, currency: string, month: string) {
  const price = record(data.totalPrice)
  const period = record(data.period)
  const updated = timestamp(data.lastUpdate)
  const start = timestamp(`${month}-01T00:00:00Z`)
  const end = new Date(start)
  end.setUTCMonth(end.getUTCMonth() + 1)
  const to = timestamp(period.to)
  check(
    price.currencyCode === currency &&
      price.value instanceof Decimal &&
      timestamp(period.from) === start &&
      updated >= start &&
      updated < end.getTime() &&
      to >= updated &&
      to <= end.getTime(),
  )
  return { amount: price.value.micros(), updated }
}

// Construction pins both projects and the API origin. Billing has a separate
// read-only identity. No Keystone token or host inventory enters this client.
export function projectUsage(pool: string, options: UsageConfig) {
  const {
    account,
    controlProject,
    maxAgeSeconds,
    token,
    send = fetch,
  } = options
  check(
    (account === "ca" || account === "eu" || account === "us") &&
      [pool, controlProject].every(
        (id) => typeof id === "string" && /^[a-f0-9]{32}$/.test(id),
      ) &&
      pool !== controlProject &&
      Number.isSafeInteger(maxAgeSeconds) &&
      maxAgeSeconds >= 1 &&
      maxAgeSeconds <= 86400 &&
      typeof token === "function" &&
      typeof send === "function",
  )
  const base = `https://api.${account}.ovhcloud.com/v1/cloud/project/`

  return async (
    stop: AbortSignal,
    { period, currency }: Pick<SpendEvidence, "period" | "currency">,
    authorized: (credential?: string) => boolean = () => true,
  ) => {
    const started = performance.now()
    const now = Date.now()
    let last = now
    const signal = AbortSignal.any([stop, AbortSignal.timeout(5000)])
    try {
      check(
        !signal.aborted &&
          new Date(now).toISOString().slice(0, 7) === period &&
          authorized() &&
          !signal.aborted,
      )
      const credential = token()
      check(
        typeof credential === "string" &&
          /^[A-Za-z0-9_.~+/-]{1,8192}={0,2}$/.test(credential),
      )
      async function read(project: string) {
        check(!signal.aborted && authorized(credential) && !signal.aborted)
        const response = await send(`${base}${project}/usage/current`, {
          method: "GET",
          signal,
          proxy: false,
          redirect: "error",
          keepalive: false,
          tls: { rejectUnauthorized: true },
          decompress: false,
          verbose: false,
          credentials: "omit",
          headers: {
            Accept: "application/json",
            "Accept-Encoding": "identity",
            "Cache-Control": "no-store",
            Authorization: `Bearer ${credential}`,
          },
        })
        try {
          check(
            !signal.aborted && response.status === 200 && !response.redirected,
          )
          const report = total(
            await readJson(response, (source) => new Decimal(source)),
            currency,
            period,
          )
          // Carry the same clock guard through both responses and dispatch.
          const wall = Date.now()
          check(wall >= last && report.updated <= wall)
          last = wall
          return report
        } finally {
          void response.body?.cancel().catch(() => {})
        }
      }
      const [control, compute] = await Promise.allSettled([
        read(controlProject),
        read(pool),
      ])
      check(
        control.status === "fulfilled" &&
          compute.status === "fulfilled" &&
          !signal.aborted,
      )
      const next = new Date(`${period}-01T00:00:00Z`)
      next.setUTCMonth(next.getUTCMonth() + 1)
      const expires = Math.min(
        next.getTime(),
        Math.min(control.value.updated, compute.value.updated) +
          maxAgeSeconds * 1000,
      )
      const until = started + (expires - now)
      let valid = true
      function fresh() {
        const wall = Date.now()
        const mono = performance.now()
        valid =
          valid &&
          !stop.aborted &&
          wall >= last &&
          wall < expires &&
          mono >= started &&
          mono < until
        last = wall
        return valid
      }
      check(fresh())
      return {
        control: control.value.amount,
        pool: compute.value.amount,
        fresh,
        until,
      }
    } catch {
      // Missing either project freezes purchases but leaves recovery available.
      return undefined
    }
  }
}
