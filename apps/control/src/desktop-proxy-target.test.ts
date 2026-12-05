import { expect, test } from "bun:test"
import { DesktopProxyTargets } from "./desktop-proxy-target"

test("a noVNC module burst shares one probe and never boots a running desktop", async () => {
  let endpoints = 0, probes = 0, starts = 0
  const cache = new DesktopProxyTargets({
    endpoint: async () => { endpoints++; return "http://computer:6080" },
    probe: async () => { probes++; return true },
  })
  const start = async () => { starts++ }
  const results = await Promise.all(Array.from({length: 60}, () => cache.get("user", "computer", 6080, start)))
  expect(new Set(results)).toEqual(new Set(["http://computer:6080"]))
  expect({ endpoints, probes, starts }).toEqual({endpoints:1, probes:1, starts:0})
  await cache.get("user", "computer", 6080, start)
  expect(endpoints).toBe(1)
})

test("sleeping desktops wake once; failed starts are retried", async () => {
  let running = false, starts = 0
  const cache = new DesktopProxyTargets({
    endpoint: async () => { if (!running) throw new Error("no address"); return "http://computer:6080" },
    probe: async () => running,
  })
  await expect(cache.get("u", "computer", 6080, async () => { throw new Error("boot failed") })).rejects.toThrow("boot failed")
  const start = async () => { starts++; running = true }
  await Promise.all([cache.get("u", "computer", 6080, start), cache.get("u", "computer", 6080, start)])
  expect(starts).toBe(1)
})

test("expiry and connection failures refresh addresses, isolated by user and service", async () => {
  let now = 0, endpoints = 0
  const cache = new DesktopProxyTargets({
    now: () => now,
    endpoint: async (user, role) => { endpoints++; return `http://${user}-${role}-${endpoints}` },
    probe: async () => true,
  }, 10)
  const start = async () => { throw new Error("must stay running") }
  expect(await cache.get("a", "computer", 6080, start)).toBe("http://a-computer-1")
  expect(await cache.get("b", "computer", 6080, start)).toBe("http://b-computer-2")
  expect(await cache.get("a", "opencode", 7681, start)).toBe("http://a-opencode-3")
  cache.invalidate("a", "computer", 6080)
  expect(await cache.get("a", "computer", 6080, start)).toBe("http://a-computer-4")
  now = 11
  expect(await cache.get("a", "computer", 6080, start)).toBe("http://a-computer-5")
})

test("an existing but unready service takes the healing startup path", async () => {
  let base = "http://old-address", starts = 0
  const cache = new DesktopProxyTargets({
    endpoint: async () => base,
    probe: async () => false,
  })
  expect(await cache.get("u", "computer", 6080, async () => {
    starts++
    base = "http://healed-address"
  })).toBe("http://healed-address")
  expect(starts).toBe(1)
})
