# React for Open Bot plugin authors

Proposed implementation plan · 2026-12-22

An agent building an inventory app should describe the data, the actions and the layout once. Open Bot should supply the form controls, loading states, bridge subscriptions and working templates. Start opt-in. Make React the Plugin Creator recommendation for new interactive UIs only after the pilot passes. Existing plugins require no conversion.

## What an author builds

| User need | Authoring choice | Acceptance example |
| --- | --- | --- |
| Read-only dashboard | Existing `kind: "page"` cards | Three statistics and a table need no frontend bundle |
| Editable dashboard or Desktop window | React in a `kind: "app"` route | Edit stock in two independent windows, including a narrow one |
| Chat side panel | Action targeting an app route | Switching threads changes notes without leaking the draft |
| FAB or action menu | Host command and `dashboard.floating` or `floating.action` contribution | Add opens a declared modal with the main tab closed |
| Custom floating widget | React at a floating path | A draggable orb expands and collapses in Classic |
| Plugin modal | React at a modal path with declared permission | Submit or dismiss the form exactly once |
| Home, tray, dock and other command slots | Existing host snapshots and commands | Home shows progress without waking the desktop. A dock command opens the app |
| Plugin settings | Existing host-generated forms from `configs` | A public boolean controls FAB visibility. Vault values stay out of React |
| External frames and inline chat renderers | Existing separate contracts | Legacy embeds load. Renderer code receives no app bridge |

The host already uses React and mui-lite. Keep plugin code and styles in the existing sandbox. Never mount plugin components in shell React, replace consent dialogs or expose host dependencies through the parent window. Classic stays the default. Desktop Mode at `/desk` uses app windows. Linux Desktop at `/desktop` is unchanged.

### Proposed author experience

Run `ob-plugin new inventory --template react-dashboard`. The starter supplies the HTML mount, app entry, typed table bindings, translations, styles, tests, manifest and Bun page server. The agent edits a component like this inside the generated provider.

```tsx
import { useDatabase } from "@open-bot/plugin-react"
import { Button, DataTable, Page, Stat } from "@open-bot/plugin-ui"
import { products, useStrings } from "./inventory"

export function Inventory({ onAdd }: { onAdd: () => void }) {
  const t = useStrings()
  const stock = useDatabase(products)
  return (
    <Page title={t.inventory}>
      <Stat label={t.products} value={stock.rows?.length ?? "—"} />
      <DataTable source={stock} columns={products.columns} />
      <Button onClick={onAdd}>{t.add}</Button>
    </Page>
  )
}
```

This is a proposed fixture. Make it compile in CI. The caller opens the declared Add modal in Classic when supported and renders the same form inline otherwise. A FAB click resolves through a manifest command targeting the modal. An optional `useFab("add")` controller sends supported badge, visibility and progress patches while mounted. No click handler depends on a running React tree. The scaffold emits ordinary reviewable manifest JSON before validation. Never infer permissions by executing TSX.

## Delivery sequence

Each step is a separately reviewable change. Step 1 precedes 2 and 3. Step 4 integrates both, then 5 and 6 qualify the default. Paths below are relative to the repository root. New package names and version numbers are proposals.

### 1. Freeze the contract and measure today's workflow

- Characterize current behavior using the unchanged [Stock Dashboard](../examples/stock-dashboard/) and [Floating Voice](../examples/floating-voice/). Freeze journey tests, task prompts, measurement rules and budgets below before creating the new examples. This characterization supplies expected behavior only. Both timed arms run in step 6. Preserve both reference plugins as regression fixtures.
- In [plugin-kit](../packages/plugin-kit/src/manifest.ts), reserve an optional `dashboard.pages.uiRuntime` literal such as `"react-v1"` requiring `ui`, a declared HTML entry and the next free API minor (currently proposed 1.5.0). Keep existing `entry`, `ui` and `files[]` meanings. Absence selects the old build unchanged. Reject unknown runtimes, missing files and incompatible minimum versions. Update types, strict unknown-field handling, schema, compatibility checks, review disclosure and drift tests together.
- Record a matrix of supported actions from [the browser SDK](../packages/plugin-kit/src/sdk.ts), [Classic](../apps/web/src/plugin-tabs.tsx), [Desktop](../docs/desktop-mode.md) and the simulator. First type the missing optional FAB, floating, modal and voice APIs in plugin-kit against [the frame bridge](../apps/control/src/plugin-frame-bridge.ts). Replace the example's handwritten bridge as part of the pilot. Add drift tests against the injected runtime and simulator, including unsupported operations. Bind to existing capabilities and messages. No new permission or grant follows from the runtime. Keep `dependencies` for plugin dependencies.
- Exit when old validated manifests serialize identically, new fixtures survive tag comparison and older planes refuse the new requirement with an upgrade path. Keep publication of new templates off until consumers are ready.

### 2. Build a reproducible browser bundle

- Add internal `packages/plugin-build` with one staged input policy and output verifier shared by both sync and async [installer paths](../apps/control/src/plugin-artifact.ts), [test and dev](../scripts/plugin-dev.ts) and [CLI validation and doctor](../scripts/ob-plugin.sh). Preserve each caller's timeouts, cancellation and diagnostics. Keep the server build and its external `@open-bot/plugin-server` boundary separate.
- During trusted image builds, use the frozen lockfile to produce a versioned browser runtime with exact React, React DOM, JSX runtime, SDK and component versions. Update workspace manifests, lockfile and both [control](../deploy/Dockerfile) and [desktop](../images/opencode/Dockerfile) build stages. Use the same Bun version and runtime content digest for control and desktop. Ship licenses, types and the import map with it. Prove with a small TSX fixture that React hooks and the renderer use one React instance before building the full library.
- For opt-in builds stage only reviewed declared UI sources and assets in a fresh directory. Inject the verified runtime in a reserved sibling directory. Resolve only documented package entry points through builder-owned mappings. Reject shadow packages, aliases from plugin config, path escapes, symlinks, undeclared helpers, remote module imports, unapproved subpaths and unresolved imports. Check the complete dependency graph and canonical metafile inputs against the two allowlists. Install no packages and run no plugin build scripts, macros or project configuration. Do not fetch runtime code from a CDN.
- Keep the single self-contained HTML output and 32 MiB cap, bounded build time and isolated environment. Check the emitted document for missing or external executable assets. Review authored TSX, HTML, CSS and helpers under existing marketplace limits. Keep the platform runtime independently versioned and audited. No new `vendored` exemptions. Bind the exact runtime digest to the reviewed runtime identifier. Never silently repoint a published identifier to different bytes.
- Exit when two clean builds from different directories and the installed, CLI and simulator builds agree on output digest and behavior. Test a clean offline image, a tampered runtime, a changed source after review, every rejection above, oversized output and timeout cleanup. Fail with a file and remedy. Never fall back to ambient workspace packages.

#### Installation and recovery cases for step 2

| Path | Required behavior and regression test |
| --- | --- |
| Reviewed local checkout | Build inside the desktop from the approved snapshot at install and refresh. Verify review and source digest before building. Store source revision, runtime ID and digest, and final HTML digest in versioned applied metadata. Atomically activate the verified bundle with the matching page server. In [plugin-pages](../apps/control/src/plugin-pages.ts) pass `OPEN_BOT_PAGE_UI` even with a React checkout entry. Serve the frozen bytes without hot reload. Test that editing the working tree has no effect before fresh approval and refresh. |
| Restart or interrupted refresh | In [plugins-apply](../apps/control/src/plugins-apply.ts) retain the React UI during boot pruning. Recreate missing bytes from the same approved snapshot and pinned toolchain. Check receipt and output before launch. Fail closed on missing review, wrong revision or digest mismatch. Never serve stale HTML or live source as a fallback. A failed refresh leaves the last verified matching pair intact. Test restarts, concurrent refresh, missing output and a failed build. Retain the legacy checkout hot reload test. |
| Private Team Pack | Replace the React branch of [pack-plugins buildUi](../apps/control/src/pack-plugins.ts) with the shared compiler running inside the author's desktop against the frozen checkout. Only existing allowed payloads and verified HTML leave it. Bind the build receipt to the immutable pack snapshot. Verify it during recipient sync, including wake and reinstall. Never build from a recipient checkout. |
| Marketplace and Team Pack pins | Compile from the verified artifact through the shared control builder. Preserve tag, review, license, pin and settings checks. Compare final bytes after script ordering across all paths. Test immediate and sleeping recipients for both private and marketplace packs. Refuse missing or mismatched runtime at build and activation without replacing a working revision. |

Include the toolchain version in the immutable runtime catalog. Keep old builders available for reproducible recovery. Store receipts in existing versioned JSON records, independent of the reviewed manifest. Test round trips through backup and restore. If storage cannot preserve the receipt, resolve schema and downgrade compatibility before shipping.

### 3. Ship typed React primitives and UI components

- `packages/plugin-react` wraps the injected SDK using one provider per frame. Expose `useCapabilities`, `useTheme`, `useLanguage`, `useWindowState`, `useThread`, `useDatabase`, `useFab`, `useFloating` and `useModal`. Reuse SDK types. Discover with `system.info()` before `supports()`. Distinguish pending, unavailable, denied, cancelled and failed. Standalone preview has safe defaults and visibly unavailable privileged actions.
- Subscribe with stable snapshots and idempotent cleanup. Cancel or ignore outdated results after thread change, unmount, access loss or revision change. Pause live work while hidden and reconnect once when visible. Store drafts per window and thread. Use the existing safe checkpoint and dirty-state rules. Never serialize tokens, media or permissions. Recovery remains paused until explicit resume with fresh grants.
- Generate typed table descriptors from the declared database. Bind values with positional parameters, allow only declared tables and columns, expose explicit create, update and delete actions with pending/error state, and refresh on relevant change events. Prevent duplicate writes, stale responses and echo loops. Keep server-backed data adapters for apps like Stock. Do not move existing server data into a new database.
- `packages/plugin-ui` supplies App, Page, Stack, Stat, DataTable, Button, fields, forms, modal content, loading, empty, error and retry states. Keep UI independent of the bridge through props and typed adapters. Reuse mui-lite conventions where compatible with sandboxing and bundle size. Map host theme tokens with a system fallback, follow the dashboard language, supply English and French component strings and type-check author translation keys.
- Exit with strict types, hook cleanup tests under Strict Mode, keyboard and focus tests, accessible labels, screen reader status, reduced motion, contrast and narrow layouts. Exercise light and dark themes, both languages, missing bridge, denied calls, lost grants, stale updates and two simultaneous copies. A failed save leaves the draft dirty. No mount effect initiates a write or requests consent.

### 4. Give agents working starters

| Proposed template | Generated working path |
| --- | --- |
| `react-dashboard` | Typed inventory form, table, database and inline fallback |
| `react-floating` | App tab and custom expandable floating route |
| `react-fab` | Command, declared host FAB, modal form and in-app action |
| `react-full` | Dashboard, chat action, floating route, FAB, modal, Home status and settings |

- Generate `server/server.ts` with [plugin-server](../packages/plugin-server/), `ui/index.html`, `ui/main.tsx`, `ui/App.tsx`, needed route components and tests only. Declare each required payload. Include a hermetic zero-port `selfTest(t)`, an exported app and an `import.meta.main` guard. Generate strict TSX editor configuration outside `files[]`. Preserve relative requests, owner auth, CORS, page health and frozen HTML serving. No public routes or unused privileges by default. Keep bare `ob-plugin new`, provider templates and non-React workflows working.
- For every app tab generate an English and French first-open guided tour unless the user explicitly opts out in `DIRECTIVE.md`. Declare non-executable `tour.json` and `dashboard.tours`. Forward stable `data-ob-tour` attributes to actual controls and declare discoverable `tourTargets`. Include Help replay, reversible simulated examples and skippable, clearly explained real writes. Verify validation, unique visible targets across rerenders, replay and cleanup with no persisted demo writes.
- Package starters, compiler, SDK declarations, schema, IDE support and simulator in the desktop image. Update [Plugin Creator](../images/opencode/seed/skills/plugin-creator/SKILL.md), seed references, CLI help and [public docs](../apps/doc/src/pages/docs/plugins.mdx) together. Include a surface chooser, copyable examples, permission requirements, unsupported-mode fallbacks and build diagnostics.
- Exit when all four templates pass the following ladder in a clean desktop image without manual npm setup, HTML wiring or bridge boilerplate.

#### Preserve the Plugin Creator workflow

Apply the [creator workflow](../images/opencode/seed/skills/plugin-creator/SKILL.md) to starters and pilots. These plugin checks are separate from the two plan and code reviewers.

1. Search first, record goals in private `DIRECTIVE.md`, choose the smallest shape and include `CONFIG.md` where required. Strip unused parts.
2. Before executing plugin code, installing or publishing, require unanimous read-only council approval from Security, Good practices, Directive and UI/UX. Finish and check the council result on the exact snapshot. Every edit restarts review and repeats the ladder.
3. Run sandboxed typecheck and tests, then `ob-plugin` compat-test, test, validate and doctor. All local gates must pass. Check remote release metadata when published.
4. Run all four [live simulator gates](../images/opencode/seed/skills/plugin-creator/testing.md) in dev. Check landing, framing and request loops (A), navigation, auth and permissions (B), responsive layouts and themes (C), tour targets and surfaces outside frames (D).
5. Install locally with `ob-plugin install --path`, verify from the user's seat, stress-test, clean up mock data and recheck the installed revision. Follow the existing development tag and stable release process.

### 5. Prove parity in the two pilots

- Add sibling React examples with distinct plugin IDs. Stock must preserve CSV preview and handoff, filtering, edits, live updates, chat notes, per-thread drafts and AI confirmation. Keep the original tour and target IDs, summary cards, mentions, theme, file handlers, textbox actions and all existing host contributions. Check them against the original manifest and exercise each entry point. Floating Voice must preserve the orb, transcript modal, simulation and explicit opt-in live voice. Reuse shared form and transcript components in app routes on Desktop, where FAB, floating, modal and UI-control capabilities are absent.
- Test Classic with the main tab closed, a disabled setting, denied modal, interrupted voice, cancelled request, retry and teardown. Preserve host-controlled English and French consent and source-specific stop behavior. Test Desktop with two copies, hidden and restored windows, revocation, a paused reload and narrow layout. Keep the inline chat renderer on its separate restricted channel.
- Run existing suites separately, including plugin-kit, plugin-server, artifact and page tests, CLI, plugin-dev, simulator, marketplace review, dashboard tabs, floating, media, Desktop frame and peer tests. Add new package suites to root typecheck and CI. Run `node scripts/verify-desktop.cjs` and `node scripts/verify-plugin-media.cjs` in a prepared environment with Playwright and Chrome. Record browser versions, fixture revisions, bundle sizes, failures and accessibility results.
- Exit with all parity checks passing on both installation and preview where supported. Exercise real host behavior separately from simulator coverage.

### 6. Decide whether agents should default to React

After the starters exist, run five paired fresh-agent attempts per pilot (current plain TypeScript versus React) using the same task prompt, model, effort, tools, time limit, approval policy and clean image for both arms of each pair. Use identical acceptance tests. Alternate order. Give each attempt only its assigned starter and matching documentation. Use recorded functional tests and a reviewer unaware of the assigned workflow to score outcomes. Count timeouts and failures. Keep prompts, anonymized results and reproducible commands with the pilot report.

Proposed scoring rules, frozen in step 1. Allow 60 active minutes and 12 repair turns per attempt, excluding council queue time equally. Stop at the first verified pass. Count each failing acceptance check on the first submission as one error, with omitted checks counted as failures. Score any incomplete or failed run as 60 minutes, 12 repairs and the full first-pass error count. For the line metric assign failures one more than the largest successful edit count across both arms of that pilot. Report raw numbers and successful-only medians alongside the penalized results. If either arm has no successes on a pilot, withhold promotion.

Promotion gate across ten pairs

- At least nine React attempts pass unaided, with no lower success count on either pilot than baseline. Zero permission, isolation, accessibility or data-loss regressions in the reference journeys.
- Reduce median active authoring time and median hand-written UI lines by at least 25% each. Count added and removed nonblank authored frontend lines from each starter, including edits to generated files. Exclude untouched scaffold and dependency code. Measure first-pass errors and repair turns. Neither total may increase.
- Record compressed and raw bundle bytes, first usable render and idle memory for one and three copies on fixed hardware. For each reference pilot, allow at most 150 KiB additional gzip and 1 MiB additional raw HTML versus the original and retain the 32 MiB hard limit. At each copy count, allow at most 250 ms additional median time to first enabled action over 20 cold launches and 15 MiB additional idle JS heap per copy after 30 seconds. Use the same browser build, viewport and fixture data. These are proposed limits, not measured results.

If any gate fails, retain opt-in status, document the failure, fix it and rerun the same matrix. If all pass, update the agent's selection guide to favor React for interactive UIs. Keep simple cards and command-only FABs first for small tasks. No forced migration.

## Release, rollback and reviews

1. Ship compatible readers and marketplace validation first. Ship control, web, CLI, SDK, docs and rebuilt desktop image together through the existing update pipeline. Verify runtime digests, simulator, local install, marketplace install and a Team Pack pin in staging before enabling templates. Publish pilots after support lands. No database migration is planned.
2. Roll back the recommendation and template exposure first. Retain runtime support for installed revisions and pinned releases. Test restoration of a previous compatible build with both old and React plugins. Block incompatible downgrades and report the required version. Do not uninstall, rewrite packs or discard user data.
3. For this plan and every implementation PR, request two independent subagent scores out of 10 on the same revision. Code quality covers contracts, maintainability, safety, executable tests and rollback. Steering covers agent effort, requested surfaces, backward compatibility, project guidance and measurable outcomes. Each reviewer must identify evidence and deductions. Resolve findings and request both reviews again after changes. Require two actual 10/10 scores with no open findings. Record revision, scores and fixes in the review report. Plan scores do not certify future code.
