import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { mount } from "./index"

export const templates = [
  "react-dashboard",
  "react-floating",
  "react-fab",
  "react-full",
]
export function scaffold(
  root: string,
  template: string,
  id: string,
  author: string,
  repo: string,
  schema: string,
) {
  if (!templates.includes(template)) throw Error("Unknown React starter")
  const full = template === "react-full"
  const modal = full || template === "react-fab"
  const orb = full || template === "react-floating"
  const files: { name: string; source: string; exec: boolean }[] = []
  function file(path: string, text: string, declare = false) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text.trim() + "\n", { flag: "wx" })
    if (declare)
      files.push({
        name: path.split("/").pop()!.toLowerCase(),
        source: path,
        exec: path === "server/server.ts",
      })
  }
  function json(path: string, data: unknown, declare = false) {
    file(path, JSON.stringify(data, null, 2), declare)
  }
  const routes = [
    "/",
    ...(modal ? ["/add"] : []),
    ...(orb ? ["/floating"] : []),
    ...(full ? ["/chat"] : []),
  ]
  file(
    "server/server.ts",
    `import { definePluginServer, servePlugin } from "@open-bot/plugin-server"
const routes = ${JSON.stringify(routes)}
export const app = definePluginServer({
  ui: { routes, html: () => import("../ui/index.html") },
  async selfTest(t) {
    await t.check("All UI routes respond", async () => {
      for (const route of routes) t.assertEqual((await t.fetch(route)).status,200)
    })
  }
})
if (import.meta.main) await servePlugin(app)`,
    true,
  )
  file("ui/index.html", mount, true)
  for (const name of ["main.tsx", "Inventory.tsx"]) {
    file(
      "ui/" + name,
      readFileSync(
        join(
          import.meta.dir,
          import.meta.path.endsWith(".ts") ? "../starter" : "starter",
          name,
        ),
        "utf8",
      ),
      true,
    )
  }
  const columns = [
    { name: "id", type: "text", primaryKey: true },
    { name: "name", type: "text", notNull: true },
    { name: "qty", type: "integer", notNull: true },
  ]
  file(
    "ui/model.ts",
    `import type { Table } from "@open-bot/plugin-react"
export type Product = { ${columns.map((c) => c.name + ": " + (c.type === "text" ? "string" : "number")).join("; ")} }
export const products: Table<Product> = { name:"products", key:"id", columns:${JSON.stringify(columns.map((c) => c.name))} }
export const features = ${JSON.stringify({ full, modal, orb })}`,
    true,
  )
  const title = { en: "Explore inventory", fr: "Découvrir le stock" }
  json(
    "tour.json",
    {
      id: "start",
      version: 1,
      title,
      steps: [
        {
          id: "add",
          title,
          page: "app:inventory",
          target: "add",
          callback: "preview",
          description: {
            en: "Add a product and check quantities here. Use Guided tour to replay this example.",
            fr: "Ajoutez un produit et vérifiez les quantités ici. Relancez cet exemple avec Visite guidée.",
          },
        },
        {
          id: "products",
          title: { en: "Your items", fr: "Vos produits" },
          description: {
            en: "Check quantities here. Removing a row deletes the product.",
            fr: "Vérifiez les quantités ici. Retirer une ligne supprime le produit.",
          },
          page: "app:inventory",
          target: "products",
        },
      ],
    },
    true,
  )
  const floating = [
    ...(modal
      ? [
          {
            id: "add",
            title: "Add · Ajouter",
            command: "create",
            icon: "add",
            enabledWhen: { setting: "show_add", equals: true },
          },
        ]
      : []),
    ...(orb
      ? [
          {
            id: "orb",
            title: "Inventory",
            path: "/floating",
            width: 64,
            height: 64,
            expanded: { width: 360, height: 440 },
            draggable: true,
          },
        ]
      : []),
  ]
  json("open-bot.plugin.json", {
    $schema: schema,
    id,
    name: id,
    author,
    repo,
    description: "Manage inventory · Gérer le stock",
    category: "utilities",
    version: "0.1.0",
    compatibility: { minApiVersion: "1.13.0" },
    configuration: {
      workflows: [{id:"inventory", settings:[], vault:[], checks:["inventory-view"]}],
      cases:[{id:"inventory-view",kind:"owner",outcome:"Inventory opens and shows current products or an empty list."}],
      optionalSettings: modal ? ["show_add"] : [], optionalVault: [],
    },
    files,
    ...(modal
      ? {
          permissions: { modals: true },
          configs: [
            {
              key: "show_add",
              type: "bool",
              label: "Show Add · Afficher Ajouter",
              def: "true",
            },
          ],
        }
      : {}),
    dashboard: {
      pages: { entry: "server.ts", ui: "ui/index.html", uiRuntime: "react-v1" },
      tabs: [{ id: "inventory", kind: "app", title: "Inventory · Stock" }],
      database: { tables: [{ name: "products", columns }] },
      tours: [
        {
          id: "start",
          title: "Guide · Visite",
          source: "tour.json",
          trigger: "first-open",
        },
      ],
      tourTargets: [
        {
          page: "app:inventory",
          target: "products",
          action: "observe",
          risk: "none",
          purpose: "Read the inventory",
          behavior: "Shows saved products.",
        },
        {
          page: "app:inventory",
          target: "add",
          action: "click",
          risk: "write",
          purpose: "Add a product",
          behavior:
            "Opens the form or saves a real product. Review the values first.",
        },
        {
          page: "app:inventory",
          target: "guide",
          action: "click",
          risk: "none",
          purpose: "Replay the inventory tour",
          behavior: "Shows a temporary example without saving it.",
        },
      ],
      ...(floating.length ? { floating } : {}),
      ...(modal
        ? {
            modals: [{ id: "add", title: "Add · Ajouter", path: "/add" }],
            commands: [
              { id: "create", title: "Add · Ajouter", modal: "add" },
              ...(full
                ? [{ id: "inventory", title: "Inventory", tab: "inventory" }]
                : []),
            ],
          }
        : {}),
      ...(full
        ? {
            actions: [
              {
                id: "stock",
                label: "Stock",
                tab: "inventory",
                path: "/chat",
                context: ["thread"],
              },
            ],
            contributions: [{ slot: "home.widget", command: "inventory" }],
          }
        : {}),
    },
  })
  json("tsconfig.json", {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "bundler",
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      jsx: "react-jsx",
      typeRoots: ["/opt/open-bot/ts/node_modules/@types"],
      paths: {
        "@open-bot/plugin-server": [
          "/opt/open-bot/node_modules/@open-bot/plugin-server",
        ],
        "@open-bot/plugin-kit/sdk": ["/opt/open-bot/seed/skills/plugin/sdk.ts"],
        "@open-bot/plugin-react": ["/opt/open-bot/plugin-react/src/index.tsx"],
        "@open-bot/plugin-ui": ["/opt/open-bot/plugin-ui/src/index.tsx"],
        react: ["/opt/open-bot/ts/node_modules/@types/react/index.d.ts"],
        "react/*": ["/opt/open-bot/ts/node_modules/@types/react/*"],
        "react-dom/*": ["/opt/open-bot/ts/node_modules/@types/react-dom/*"],
      },
    },
  })
  file(
    "smoke.test.ts",
    `import {expect,test} from "bun:test"
import {verifyPluginServer} from "@open-bot/plugin-server"
import {app} from "./server/server"
test("page routes", async()=>expect((await verifyPluginServer(app)).ok).toBe(true))`,
  )
  file(
    "README.md",
    "# " +
      id +
      "\n\nEdit ui/Inventory.tsx and ui/model.ts. Keep the HTML mount unchanged. Review the checkout before testing or installing.",
  )
  file("CONFIG.md", [
    "# Inventory",
    "workflows=inventory settings=" + (modal ? "show_add" : "-") + " vault=- inputs=- checks=inventory-view",
    "Run ob-plugin configure " + id + " --plan --json. No credentials are required.",
    ...(modal ? ['show_add defaults to true. Apply {"set":{"show_add":false}} to hide Add or {"clear":["show_add"]} to restore it with ob-plugin configure ' + id + ' --apply --if-current REV --stdin --json.'] : []),
    "Run ob-plugin verify " + id + " --json. Check the inventory without changing data. If unavailable, check the page server and retry."
  ].join("\n\n"))
}
if (import.meta.main)
  scaffold(...(process.argv.slice(2) as Parameters<typeof scaffold>))
