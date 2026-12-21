import { definePluginServer, servePlugin } from "@open-bot/plugin-server"

export const app = definePluginServer({
  routes: {
    "GET /api/quotes": async (ctx) => {
      const [legacy, current] = await Promise.all([
        ctx.services.call("LEGACY", "quote", { cents: 1000 }),
        ctx.services.call("CURRENT", "quote", {
          cents: 1000,
          taxBasisPoints: 1500,
        }),
      ])
      return Response.json({ legacy, current })
    },
  },
})

if (import.meta.main) await servePlugin(app)
