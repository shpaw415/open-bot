import { definePluginServer, servePlugin } from "@open-bot/plugin-server"

const SNAPSHOT = {
  rpm: "1,240",
  errorRate: "0.18%",
  quarters: [
    { label: "Q1", primary: 48, secondary: 22 },
    { label: "Q2", primary: 64, secondary: 26 },
    { label: "Q3", primary: 79, secondary: 31 },
    { label: "Q4", primary: 92, secondary: 35 },
  ],
}

export const app = definePluginServer({
  ui: {
    routes: ["/", "/compare"],
    html: () => import("./index.html"),
  },
  routes: {
    "GET /api/summary": () => Response.json(SNAPSHOT),
  },
  async selfTest(t) {
    await t.check("ui routes serve html", async () => {
      for (const route of ["/", "/compare"]) {
        const res = await t.fetch(route)
        t.assertEqual(res.status, 200, `GET ${route} should return 200`)
      }
    })
    await t.check("summary endpoint returns metrics", async () => {
      const res = await t.fetch("/api/summary", { auth: "owner" })
      t.assertEqual(res.status, 200, "GET /api/summary should return 200")
      const body = (await res.json()) as { rpm?: string; quarters?: unknown[] }
      t.assert(typeof body.rpm === "string" && Array.isArray(body.quarters), "summary shape")
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
