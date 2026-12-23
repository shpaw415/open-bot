# React plugin UI

React is the default for new interactive apps. Running `ob-plugin new <slug>` selects `react-dashboard`. For plain TypeScript or hosts below API 1.5.0 use `--template plain`. Keep existing apps on their declared runtime unless the user requests migration. Use cards for read-only summaries and a manifest command for a button that needs no custom frame. Keep the normal search, directive, review and [test ladder](testing.md).

## Choose one starter before scaffolding

For a new plugin, replace the example name with the slug and run only the matching command. For an existing React plugin, edit its checkout in place. Follow `dashboard.pages.ui` to the HTML mount and its sibling `main.tsx`. The paths below describe the starters.

| Requested surface | Command | Generated routes |
| --- | --- | --- |
| Interactive dashboard with forms and live rows | `ob-plugin new inventory --template react-dashboard` | `/` |
| Expandable floating widget with an app fallback | `ob-plugin new stock-widget --template react-floating` | `/`, `/floating` |
| Classic floating action button (FAB) with an Add dialog | `ob-plugin new quick-add --template react-fab` | `/`, `/add` |
| All three, a chat panel and a Home shortcut | `ob-plugin new stock-suite --template react-full` | `/`, `/add`, `/floating`, `/chat` |

Record the chosen surfaces, state to preserve and fallback in `DIRECTIVE.md`. The full starter adds `home.widget`. For a dock shortcut also declare `workspace.dock` with the existing `inventory` command. Remove unused inventory examples, routes, permissions and settings together.

## Adapt the generated files

- Keep `compatibility.minApiVersion` at least `1.5.0`, `dashboard.pages.uiRuntime` at `react-v1` and the `ui/index.html` mount unchanged. A runtime mismatch needs matching control and desktop builds.
- In `server/server.ts`, keep every UI path in `ui.routes`. Test a 200 response for each static UI route. Test owner authentication separately on protected data endpoints.
- Declare server helpers in `files[]` with `exec: false`. Keep Bun imports such as `bun:sqlite` in modules used only by the server. The browser build follows static imports and re-exports from `main.tsx`. Use `import type` to share types without loading server code.
- In `ui/main.tsx`, keep `PluginProvider` and `App`. Use the generated route selection, theme, language and capability hooks. React renders inside the sandboxed frame. The host owns commands, grants and consent.
- Adapt `ui/Inventory.tsx` and `ui/model.ts`. The compiler supplies React, React DOM client, `@open-bot/plugin-react` and `@open-bot/plugin-ui`. Use static relative imports for local TS, TSX and CSS. Declare each source in `files[]` with `exec: false`. Give modules distinct names even ignoring case. Keep package managers, CDNs, hand-built bundles and build configuration out of the payload.

For example, render this table beside the generated form in `ui/`. The descriptor must match the columns and single key in `dashboard.database`.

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

## Connect the requested surfaces

- **Classic FAB.** The shell reads `dashboard.floating` with the tab closed. The starter's `add` button dispatches command `create`, which opens modal `add` at `/add`. Keep `permissions.modals` and the `show_add` setting in sync. `useFab("add")` patches the declared button. Use `useModal("add")` to open the same form from the app.
- **Widget and Desktop.** The `orb` entry hosts `/floating`. Use `useFloating()` for expand and collapse, and unsubscribe on teardown. Keep the inline form on `/` when the host lacks floating or modal capabilities, including [Desktop Mode](desktop-mode.md). See [shell surfaces](reference/shell-surfaces.md) for voice consent and cleanup.
- **Chat and drafts.** Use one `useDraft(scope, initialFields)` per frame so independent forms cannot overwrite the window checkpoint or clear each other’s dirty flag. For chat, scope it to the current thread ID from `useThread()`. Drafts live in memory per frame. For reloads, [persist drafts privately](pages-theme.md#restoring-ui-state) by document and thread. Opt into `{ checkpoint: true }` only for non-sensitive default-window state. Call `resetIfUnchanged()` after a successful save. Handle an `unconfirmed` agent request before `actionFailure`. Preserve the draft and tell the user to check chat before retrying.
- **Data.** Call `create`, `update` or `remove` from explicit actions. A cached `db.status` can outlive an outage. Check the result of an explicit sync on the current bridge before restoring writes. Retain drafts after failed retries. See [database sync](reference/databases-sync.md).

## Verify the selected surfaces

Before running code, obtain [unanimous review](review.md) for this revision. Follow [testing.md](testing.md), including validation, all four simulator gates, installed checks, stress testing and cleanup. Local React installs use frozen snapshots.

- Check keyboard access, English and French, and narrow layouts. In `tour.json`, match each primary `target` to one visible `data-ob-tour` element and each simulation `callback` to a registered name. Keep tours and mount effects free of real writes, live media and approval prompts.
- Test the FAB with its app closed, then with `show_add=false`. Exercise widget collapse, modal denial and the inline fallback. Switch chat threads and back, then check reload behavior against the directive.
- For live rows, change a quantity in one window and observe the other without reloading. The local simulator can miss browser-originated writes in sibling frames. Recheck in two installed windows and report any unverified delivery. A manual refresh does not establish live sync.
