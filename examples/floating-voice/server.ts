import { definePluginServer, servePlugin } from "@open-bot/plugin-server"

export const app = definePluginServer({
  ui: {
    routes: ["/", "/floating", "/transcript"],
    html: () => import("./index.html"),
  },
  async selfTest(t) {
    await t.check("ui routes serve html", async () => {
      for (const route of ["/", "/floating", "/transcript"]) {
        const res = await t.fetch(route)
        t.assertEqual(res.status, 200, `GET ${route} should return 200`)
      }
    })
  },
})

if (import.meta.main) {
  await servePlugin(app)
}
