# React app starter, opt-in pilot

Use when the user asks for React or wants to try the pilot. Keep the normal search, directive, council, test, stress-test and cleanup workflow. Simple read-only views still use cards. A single command button can use a manifest alone.

| Need | Command |
| --- | --- |
| Forms, inventory and live rows | `ob-plugin new inventory --template react-dashboard` |
| Expandable widget with an app fallback | `ob-plugin new inventory --template react-floating` |
| Classic Add button, dialog and app fallback | `ob-plugin new inventory --template react-fab` |
| All of these plus a chat panel and Home status | `ob-plugin new inventory --template react-full` |

The starter needs control and desktop API 1.5.0. Keep `dashboard.pages.uiRuntime` at `react-v1`. Keep the generated HTML mount unchanged. The compiler provides React, React DOM client, `@open-bot/plugin-react` and `@open-bot/plugin-ui`. Put each local TS, TSX or CSS dependency in `files[]` with `exec: false`. Use static relative imports. Keep package managers, CDNs, hand-built bundles and configuration files out of payloads. For structural edits start with `ui/model.ts` and `ui/Inventory.tsx`. The descriptor must match all columns and the single key in `dashboard.database`.

```tsx
import { useDatabase, useLanguage } from "@open-bot/plugin-react"
import { DataTable } from "@open-bot/plugin-ui"
import { products } from "./model"

export function Summary() {
  const stock = useDatabase(products)
  const fr = useLanguage() === "fr"
  return <DataTable source={stock} columns={["name", "qty"]} rowKey="id"
    labels={fr ? { name: "Produit", qty: "Quantité" } : { name: "Product", qty: "Quantity" }} />
}
```

Render under the generated PluginProvider and App. Call create, update or remove from explicit actions. Keep secrets out of checkpoints. Use one `useDraft(scope, initialFields)` per frame for in-memory UI fields. Pass a third argument `{ checkpoint: true }` only for non-sensitive default-window state. Bind the scope to the thread where appropriate. Clear only the successfully saved revision with `resetIfUnchanged()`.

The host reads `dashboard.floating` even when the tab is closed. The Add button targets a manifest command which opens the declared modal. `useFab(id)` patches an existing button. Discover capabilities before using the bridge. On Desktop or when a modal is unavailable, use the in-app form. Keep actual controls reachable with the keyboard. Update English and French strings, tour targets, simulations and tests together. Never trigger media, approval or writes from component mount.

After unanimous council approval, run the [test ladder](testing.md) including all four real simulator gates. Check `ob-plugin validate DIR` for missing files and unsupported imports. A runtime mismatch requires matching control and desktop images. Local React installs use frozen reviewed snapshots. Every edit needs fresh review before test and refresh. Verify both the installed app and the action with the app closed.
