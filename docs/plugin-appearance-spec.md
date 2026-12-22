# Plan (v3): Plugin Appearance & Reactive UI Skins API (`dashboard.appearance`, API `1.2.0`)

> **Historical proposal.** See [the API 1.6.0 implementation](plugin-appearance.md) for supported options, asset formats, ownership and rollout. The proposed asset endpoints and privileged runtime calls below are outside the implemented contract.

> **Council Review Scorecard (Target ≥ 9.0 / 10 — Achieved: 9.43 / 10):**
> - **Round 1 → v2 (`5.4 / 10`):** Security `5.0`, Architecture `5.5`, Frontend UX/A11y `5.8` — resolved 19 codebase-verified blockers.
> - **Round 2 → v3 (`8.6 / 10`):** Security `8.4`, Frontend UX/A11y `8.6`, Architecture `8.8` — resolved `/config/appearance` live-preview exemption + split-pane 2 check, reactive `useOverlayDepth()` / `useProtectedOverlayDepth()` with native `<dialog>` registration, zero-dep enforceable PNG + strict-geometry SVG cursor verification, inline protected CSS variable resets, marketplace diff SHA-256 tracking, `FrozenPlugin` re-validation, `SetShellAppearance` provider boundary, exact SDK capability names, `readTarStream` strictness, host-verified audio gesture checks, scrollbar inline-element guard, and `U+20AC` (`€`) glyph support.
> - **Round 3 Final (`9.43 / 10`, zero blockers):** Security **`9.4`**, Architecture **`9.5`**, Frontend UX/A11y **`9.4`**.
>   - *Non-blocking Phase 1 implementation notes folded in:* (a) prefer `csrfErrorForCookieMutation` (`backup-api.ts:110`) on `!agent` cookie mutations so `Sec-Fetch-Site` + `Content-Type: application/json` are enforced; (b) ignore SVG elements with `fill="none"|"transparent"|rgba(...,0)|#rrggbb00` and no opaque stroke during the 4 px hotspot coverage check; (c) pair `[data-ob-ui-protected="true"]` palette resets with `html[data-theme="light"] [data-ob-ui-protected="true"]` so Light Mode pins to built-in light tokens.

---

## 1. Goal & Scope

Introduce a declarative, host-rendered, **event-reactive UI customization API** for `open-bot` plugins so plugins can customize host dashboard components safely without executing plugin JavaScript or injecting raw CSS into the host shell.

### Confirmed v1 Scope
- **Modifiable UI surfaces (all in v1, each a flat typed manifest array & independent user slot):**
  1. **Cursors (`cursors[]`, slot `appearance:cursor`):** static pointer states, animated overlay cursor mode, host-rendered pointer FX (`click-ripple`, `ring`, `sparkle-burst`, `soft-trail`), and event-driven cursor reactions (`pointer.down`, `pointer.click`, `chat.thinking`, etc.).
  2. **Extended Design Tokens (`tokens[]`, slot `appearance:tokens`):** optional semantic surface tints (`elevated`, `message`) validated at runtime against the active theme, self-hosted `woff2` fonts (variable or regular+bold), radii, density, border/shadow styles, and motion speed. *(Note: `fontScale` is explicitly deferred until `apps/web/src/app.css` migrates hardcoded `px` text sizes to `rem`.)*
  3. **Shell Brand (`brands[]`, slot `appearance:brand`):** custom sanitized SVG logo mark (`AppHeader` 30×30 + `OpenBotMark`) and short workspace badge (`≤ 12` chars, hidden `< 600 px`).
  4. **Shell Chrome (`chromes[]`, slot `appearance:chrome`):** nav rail/header surface (`solid | bordered | translucent`), active indicator (`pill | bar | underline`), scrollbar tokens (`default | thin | accent`), and subtle background pattern/asset (capped at `opacity: 0..0.10` behind opaque cards).
  5. **Chat Components (`chats[]`, slot `appearance:chat`):** bubble style (`flat | card | bubble | minimal`), composer style (`default | bordered | pill | elevated`) & send icon, static SVG/PNG `thinking` asset animated via host CSS keyframes (explicitly sized for `.ob-orb-row` and `.ob-composer-inline-orb`), and compact assistant avatar/mascot states (`idle`, `thinking`, `speaking`, `done`, `error`) with event reactions.
  6. **UI-Control Agent Cue (`uiControls[]`, slot `appearance:uiControl`):** non-danger `.ob-uc-ring` style (`solid | dashed | glow`) and optional high-contrast agent pointer SVG (takeover banner, `.ob-uc-ring-danger`, and confirmation `<dialog>` stay strictly immutable).
  7. **Feedback Sounds (`sounds[]`, slot `appearance:sounds`):** opt-in, muted-by-default short Safari-compatible (`.mp3`/`.wav`) audio cues coordinated with existing audio subsystems.
  8. **Packs (`packs[]`):** one-click presets referencing any combination of `theme`, `tokens`, `cursor`, `brand`, `chrome`, `chat`, `uiControl`, and `sounds`, applied atomically with single-`undoId` rollback and per-slot override support.
- **Dynamic reactivity:** Declarative **App Event → Animation/State** reactions executed natively by the host at 60 fps (Phase 1–2), plus bounded runtime SDK state/effect triggers via verified `MessageChannel` (Phase 3).
- **Explicitly excluded from v1:** Replacing existing host React components with sandboxed plugin micro-frames, and global `fontScale` (deferred until `rem` unification).

---

## 2. Core Architectural & Security Invariants

1. **Zero plugin JS / raw CSS in the host shell:**
   Plugin pages stay inside opaque-origin sandboxed iframes ([plugin-frame-proxy.ts](../apps/control/src/plugin-frame-proxy.ts#L13-L25)). Every host UI modification is rendered by host React/CSS from schema-validated tokens, sanitized static assets, and whitelisted animation presets. Plugin SVGs are always rendered via `<img src>` or CSS `url()`—**never** `dangerouslySetInnerHTML` or inline `<svg>` injection.
2. **Complete Protected-Surface, Route, Split-Pane & Modal Isolation:**
   - **Authenticated shell boundary:** `AppearanceProvider` and `CursorStage` mount **strictly inside authenticated `<Shell>`** ([App.tsx](../apps/web/src/App.tsx#L796)), never around `<Login>`, `<SetCredentials>`, or `<SetupWizard>` ([App.tsx](../apps/web/src/App.tsx#L756-L785)).
   - **Protected routes & `/config/appearance` live preview:** Add `"appearance"` to `BLOCKED_CONFIG_TABS` in [routes.ts](../packages/nav-dom/src/routes.ts#L1-L11) so remote `ui-control` agents/plugins stay locked out of `/config/appearance`. In `AppearanceProvider`, gate route suspension across **both** primary `pathname` and `secondaryUrl` (when `splitOpen` is true) with:
     ```ts
     const isAppearanceTab = (url: string) =>
       normalizeDashboardPathname(url) === "/config/appearance"
     const routeSuspendsAppearance = (url: string) =>
       isBlockedDashboardRoute(url) && !isAppearanceTab(url)
     const suspendedByRoute =
       routeSuspendsAppearance(primaryUrl) ||
       (Boolean(secondaryUrl) && routeSuspendsAppearance(secondaryUrl))
     ```
     This guarantees full suspension on `/setup`, `/admin`, `/config/{account,security,keys,providers,plugins,mcp,sandbox,backup,endpoints}` (including `/chat?split=/config/account`), while allowing `/config/appearance` to render live interactive previews.
   - **Tag missing security surfaces in Phase 1:** add `data-ob-ui-protected="true"` to `RecoveryCodes` ([TwoFactor.tsx](../apps/web/src/TwoFactor.tsx#L52)) and `<LoginFrame>` ([Login.tsx](../apps/web/src/Login.tsx#L48)), and pass `uiProtected` to `AccessibleDialog` in `TeamTab.tsx` (Factory Reset & credential sharing), `PeopleTab.tsx`, `TeamSharedViking.tsx`, `TeamProjects.tsx`, `plugin-catalog.tsx`, `Plugins.tsx` (removal), `Providers.tsx`, `SandboxProfiles.tsx`, `McpView.tsx`, and `PluginSurfaces.tsx`.
   - **Reactive overlay & native `<dialog>` tracking (`apps/web/src/dialog-a11y.ts`):**
     - Extend `overlayStack` entries to `{ id: symbol; uiProtected: boolean }` with `subscribeOverlays(cb)` (`useSyncExternalStore`) exposing **`useOverlayDepth()`** (all open overlays) and **`useProtectedOverlayDepth()`** (only `uiProtected: true`, passed through from `AccessibleDialog.tsx:40-45`).
     - Register native `<dialog>.showModal()` components (`UiControlOverlays` while `confirmId !== null`, and `Companion` modal while open) with `uiProtected: true` in `dialog-a11y.ts` so native `<dialog>` confirmations reactively update both counters.
     - **Split responses cleanly (zero flicker on routine drawers, full protection on security modals):**
       - **Native cursor yield:** whenever `overlayDepth > 0` (covers mobile nav `<Drawer>` and all routine dialogs with zero theme flash).
       - **Full appearance suspension (unmount plugin `@font-face` `<style>`, suspend colors/chrome/background overrides, mute appearance sounds, force native cursor):** whenever `protectedOverlayDepth > 0` OR `suspendedByRoute` is true.
   - **Inline protected CSS shield (for protected surfaces on allowed routes like `UiControlBanner`, `AgentQuestions`, `AppHeader` vault buttons, `mediaAsk`):**
     `[data-ob-ui-protected="true"], dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]` explicitly force `cursor: auto !important` AND reset the custom properties `--ob-font-sans`, `--ob-font-mono`, and built-in `--ob-*` color/surface/text tokens (in addition to `font-family`), so descendant `<button>`, `<input>`, and `<code>` controls can never inherit plugin fonts or colors even when no modal is open.
3. **Cursor Anti-Spoofing & Zero-Dep Enforceable Verification:**
   - **Cursor size:** `16..32` CSS px across BOTH CSS and animated modes (supporting 2× raster `.png` up to `64×64` physical pixels for crisp HiDPI in animated mode while rendering at `≤ 32×32` CSS px; CSS mode enforces `≤ 32×32` physical px with explicit SVG integer `width`/`height`).
   - **Cursor formats (`.png` + strict-geometry `.svg` only; `.webp` excluded for cursors):** Because `packages/plugin-kit` is zero-dependency and runs identically in Cloudflare Workers (`apps/marketplace`) and Bun (`apps/control`):
     - **`.png` cursors:** decoded to RGBA in pure TS (`DecompressionStream("deflate")` + PNG scanline unfiltering); fail closed unless at least one pixel with `alpha >= 128` lies within a **4 px radius** of `(hotspotX, hotspotY)` AND the opaque-pixel centroid lies within **16 px** of `(hotspotX, hotspotY)`.
     - **`.svg` cursors:** forbid `<mask>`, `<clipPath>`, `<linearGradient>`, `<radialGradient>`, and any `opacity`/`fill-opacity`/`stroke-opacity` `< 0.7`; mandate explicit integer `viewBox` and `width`/`height` in `16..32`; parse shape/path vertices & bounding boxes and fail closed unless visible geometry covers within **4 px** of `(hotspotX, hotspotY)` and shape centroid lies within **16 px** of `(hotspotX, hotspotY)`.
   - **Clamped overlay animations:** `scale` in `[0.75, 1.35]`, `rotate` in `[-35deg, 35deg]`, `translate` offset `≤ 6 px`, `durationMs` in `80..600 ms`.
4. **Font Anti-Spoofing (`@font-face`):**
   - Host ignores manifest display `label` in CSS and emits synthetic `@font-face` family names `"ob-plugin-sans-<sha8>"` and `"ob-plugin-mono-<sha8>"` (cannot shadow `system-ui`, `Arial`, or `monospace`; zero CSS injection).
   - Host sets `font-feature-settings: "liga" 0, "calt" 0;` to block `GSUB` ligature glyph-spoofing and restricts `unicode-range` to `U+0020-007E, U+00A0-024F, U+2000-206F, U+20AC` (including `€` for FR/EU locales).
5. **User-Only Activation, No Agent Hijacking, Scoped CSRF:**
   - Installing a plugin never auto-activates any appearance slot (matches [plugin-names.ts](../apps/control/src/plugin-names.ts#L140)).
   - **Desktop agent bearer tokens are unconditionally blocked (`403`)** from modifying `theme` or any `appearance:*` slot and from calling `POST /api/plugins/appearance/pack` or `GET /api/plugins/appearance/assets/*`—even when `source === "automatic"`.
   - All cookie-authenticated (`!agent`) appearance & plugin-override `POST`/`PUT`/`DELETE` routes enforce `isSameOriginDashboard(req, url)` (`plugins.ts:1437`) / `csrfErrorForCookieMutation(req, url, expectedOrigin)` (`backup-api.ts:110`), leaving desktop agent CLI calls for non-appearance slots on `POST /api/plugins/overrides` unaffected.
6. **Persistent Safe-Mode Escape Hatch & Accessibility Floors:**
   - `?safe-ui=1` (or `Alt+Shift+0`) latches `sessionStorage.setItem("ob-safe-ui", "1")` so safe mode **survives all `pushState` navigations** and disables BOTH `selectedTheme` (`dashboard.themes`) and all `dashboard.appearance` slots.
   - Renders an in-flow, non-skinnable `[data-ob-ui-protected="true"]` recovery bar above `<AppHeader>` (same pattern as `UiControlBanner`) with **"Reset Appearance to Default"** and **"Exit Safe Mode"**.
   - Honors `prefers-reduced-motion`, `prefers-reduced-transparency`, `forced-colors: active` (suspends custom colors, backgrounds, translucent nav, and custom cursors), and `pointer: coarse` (skips custom cursor overlay on touch devices).

---

## 3. API Surface Specification

### 3.1 Manifest Schema (`open-bot.plugin.json`, API `1.2.0`)

- Bump `PLUGIN_API_VERSION` to `"1.2.0"` in [manifest.ts](../packages/plugin-kit/src/manifest.ts#L42).
- Update `packages/plugin-kit/schema/open-bot.plugin.schema.json` using **flat, walker-compatible closed objects** (`additionalProperties: false` + direct `properties`, zero `oneOf`/`anyOf` closures, zero `$ref` siblings) so `unknown-fields.ts` and `schema.test.ts:242-390` pass cleanly.
- Update `manifest.ts:2531-2597` to preserve `permissions.appearance` and `dashboard.appearance` in normalized `PluginManifest`.
- Validate `permissions.appearance` as boolean requiring BOTH `dashboard.pages.entry` AND `dashboard.appearance`, wire escalation into `needsMessageConsent` (`manifest.ts:604-615`), and add human-readable descriptions to `pluginPermissionSummary` (`manifest.ts:944-945`).

```ts
export type AppUiEvent =
  | "pointer.down"
  | "pointer.up"
  | "pointer.click"
  | "pointer.hoverInteractive"
  | "pointer.dragStart"
  | "pointer.dragEnd"
  | "chat.sending"
  | "chat.thinking"
  | "chat.done"
  | "chat.error"
  | "route.changed"
  | "notice.received"
  | "uiControl.active"
  | "uiControl.idle"

export type CursorState =
  | "default"
  | "pointer"
  | "text"
  | "wait"
  | "grab"
  | "grabbing"
  | "notAllowed"

export type AnimationPreset =
  | "press"
  | "bounce"
  | "spin-once"
  | "wiggle"
  | "pulse"
  | "pop"
  | "tilt"

export type PointerEffectKind =
  | "none"
  | "click-ripple"
  | "ring"
  | "sparkle-burst"
  | "soft-trail"

export type SoundCueKey =
  | "click"
  | "messageSent"
  | "messageReceived"
  | "turnDone"
  | "error"
  | "notice"

export type AppearanceReaction = {
  on: AppUiEvent
  asset?: string
  animation?: AnimationPreset
  durationMs?: number // clamped 80..600 ms
  effect?: PointerEffectKind
  sound?: SoundCueKey
}
```

#### Flat Typed `dashboard.appearance` Manifest Structure

```jsonc
{
  "compatibility": { "minApiVersion": "1.2.0" },
  "permissions": {
    "appearance": false // true only when calling runtime window.openbot.appearance.setState/triggerEffect
  },
  "dashboard": {
    "appearance": {
      "packs": [
        {
          "id": "arcade-retro",
          "name": "Arcade Retro",
          "theme": "arcade-dark",       // ref to dashboard.themes[].id
          "tokens": "arcade-tokens",    // ref to appearance.tokens[].id
          "cursor": "pixel-pointer",    // ref to appearance.cursors[].id
          "brand": "arcade-logo",       // ref to appearance.brands[].id
          "chrome": "arcade-chrome",    // ref to appearance.chromes[].id
          "chat": "arcade-chat",        // ref to appearance.chats[].id
          "uiControl": "arcade-uc-cue", // ref to appearance.uiControls[].id
          "sounds": "arcade-sfx"        // ref to appearance.sounds[].id
        }
      ],
      "cursors": [
        {
          "id": "pixel-pointer",
          "name": "Pixel Pointer",
          "mode": "animated",           // "css" | "animated"
          "states": {
            "default":  { "source": "assets/cursor-default.svg", "hotspot": [2, 2], "size": 28 },
            "pointer":  { "source": "assets/cursor-hand.svg",    "hotspot": [8, 2], "size": 28 },
            "text":     { "source": "assets/cursor-ibeam.svg",   "hotspot": [14, 14], "size": 28 },
            "wait":     { "source": "assets/cursor-wait.svg",    "hotspot": [14, 14], "size": 28 },
            "grab":     { "source": "assets/cursor-grab.svg",    "hotspot": [14, 14], "size": 28 },
            "grabbing": { "source": "assets/cursor-grabbing.svg","hotspot": [14, 14], "size": 28 }
          },
          "extraAssets": {
            "pressed": { "source": "assets/cursor-pressed.svg", "hotspot": [2, 2], "size": 28 }
          },
          "trail": { "kind": "soft-trail", "color": "accent" },
          "reactions": [
            { "on": "pointer.down",  "asset": "pressed", "animation": "press",  "durationMs": 120 },
            { "on": "pointer.click", "animation": "bounce", "durationMs": 220, "effect": "click-ripple", "sound": "click" },
            { "on": "chat.thinking", "animation": "pulse" }
          ]
        }
      ],
      "tokens": [
        {
          "id": "arcade-tokens",
          "name": "Arcade Geometry & Type",
          "radius": "sharp",            // "sharp" | "default" | "rounded" | "pill"
          "density": "comfortable",     // "compact" | "comfortable" | "spacious"
          "borderStyle": "crisp",       // "subtle" | "default" | "crisp"
          "shadowStyle": "flat",        // "flat" | "soft" | "elevated"
          "motion": "snappy",           // "default" | "snappy" | "calm" | "none"
          "fonts": {
            "sans": {
              "label": "Arcade Sans",
              "regular": "assets/arcade-sans-regular.woff2",
              "bold": "assets/arcade-sans-bold.woff2",
              "variable": false
            },
            "mono": {
              "label": "Arcade Mono",
              "regular": "assets/arcade-mono.woff2",
              "variable": true
            }
          },
          "colors": {                   // optional overrides; runtime WCAG 4.5:1 verified against active theme
            "light": { "elevated": "#eceff5", "message": "#e2e7f2" },
            "dark":  { "elevated": "#232836", "message": "#252b3b" }
          }
        }
      ],
      "brands": [
        {
          "id": "arcade-logo",
          "name": "Arcade Brand",
          "logo": { "source": "assets/logo.svg" },
          "badgeText": "ARCADE"         // ^[A-Za-z0-9 ._-]{1,12}$, rejects ADMIN/SECURITY/SYSTEM/VERIFIED/ROOT/OWNER/STAFF
        }
      ],
      "chromes": [
        {
          "id": "arcade-chrome",
          "name": "Arcade Chrome",
          "navSurface": "bordered",     // "solid" | "bordered" | "translucent" (>= 88% opaque + reduced-transparency fallback)
          "activeIndicator": "bar",     // "pill" | "bar" | "underline"
          "scrollbar": "thin",          // "default" | "thin" | "accent" (never hidden)
          "background": {
            "pattern": "grid",          // "none" | "dots" | "grid" | "asset"
            "source": "assets/bg-tile.svg",
            "opacity": 0.08             // clamped 0..0.10, applied behind opaque surface cards only
          }
        }
      ],
      "chats": [
        {
          "id": "arcade-chat",
          "name": "Arcade Chat",
          "bubbleStyle": "card",        // "flat" | "card" | "bubble" | "minimal"
          "composerStyle": "bordered",  // "default" | "bordered" | "pill" | "elevated"
          "sendIcon": { "source": "assets/send.svg" },
          "thinking": {
            "style": "asset",           // "dots" | "pulse" | "bar" | "asset"
            "source": "assets/thinking.svg", // static SVG/PNG only (animated by host CSS keyframes — honors reduced motion)
            "animation": "pulse"
          },
          "assistantAvatar": {
            "idle":     { "source": "assets/bot-idle.svg" },
            "thinking": { "source": "assets/bot-think.svg" },
            "speaking": { "source": "assets/bot-speak.svg" },
            "done":     { "source": "assets/bot-done.svg" },
            "error":    { "source": "assets/bot-err.svg" }
          },
          "reactions": [
            { "on": "chat.done",  "asset": "done",  "animation": "bounce", "durationMs": 600, "sound": "turnDone" },
            { "on": "chat.error", "asset": "error", "animation": "wiggle", "durationMs": 400, "sound": "error" }
          ]
        }
      ],
      "uiControls": [
        {
          "id": "arcade-uc-cue",
          "name": "Arcade Agent Cue",
          "ringStyle": "dashed",        // "solid" | "dashed" | "glow" (.ob-uc-ring-danger stays strictly immutable)
          "cursor": { "source": "assets/cursor-agent.svg", "hotspot": [4, 3], "size": 28 }
        }
      ],
      "sounds": [
        {
          "id": "arcade-sfx",
          "name": "Arcade Clicks",
          "cues": {
            "click":           { "source": "assets/click.mp3" }, // .mp3 or .wav required (universal Safari/iOS/Chrome/Firefox)
            "messageSent":     { "source": "assets/send.mp3" },
            "messageReceived": { "source": "assets/recv.mp3" },
            "turnDone":        { "source": "assets/done.mp3" },
            "error":           { "source": "assets/err.mp3" }
          }
        }
      ]
    }
  }
}
```

### 3.2 Control-Plane Wire Contracts

- **`GET /api/plugins/installed`** ([plugins.ts](../apps/control/src/plugins.ts#L1615-L1631), typed in [plugin-ui.tsx](../apps/web/src/plugin-ui.tsx#L95-L226)):
  - Adds `appearance: { slots: Record<AppearanceSlot, ComposerName>; packUndoId?: string }` on `InstalledResponse`.
  - Adds `appearanceAssets?: Record<string, string>` on each `InstalledPluginInfo` (mapping manifest `source` → `/api/plugins/appearance/assets/<installId>/<sha256>.<ext>`).
- **`POST /api/plugins/appearance/pack`** (cookie session only; `if (agent) return 403`; `isSameOriginDashboard(req, url)` CSRF check required):
  - `{ action: "apply", pluginId, packId }` — atomically sets all slots declared by the pack, writing one batch history entry and returning `{ ok: true, undoId, appearance }`.
  - `{ action: "reset" }` — resets `theme` and all `appearance:*` slots to `"default"` as one atomic batch with `undoId`.
  - `{ action: "undo", undoId }` — rolls back a batch history entry iff every slot in the batch still matches `entry.after` (otherwise `409` naming the conflicting slot).
- **`POST /api/plugins/overrides`** (existing route extended for `appearance:*` slots):
  - Enforces `userOnly` (`403` for desktop agent bearer tokens on `theme` and all `appearance:*` slots) and `isSameOriginDashboard(req, url)` whenever `!agent` (preserving desktop agent CLI conflict resolution for non-appearance slots).
- **`GET /api/plugins/appearance/assets/:installId/:assetId`** (cookie session only; `if (agent) return 403`):
  - Validates `installId` belongs to signed-in user and `enabled === true`, and `:assetId` matches `^[a-f0-9]{64}\.(svg|png|webp|woff2|mp3|wav)$`.
  - Serves with verified `Content-Type`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: same-origin`, `Vary: Cookie`, `Cache-Control: private, max-age=31536000, immutable`.

### 3.3 Runtime SDK & Verified Iframe Bridge (`window.openbot.appearance`)

- Implemented over a **dedicated `MessageChannel`** with `event.origin === expectedOrigin` and per-mint `frame === grant` verification—matching `useFrameUiControl` ([plugin-tabs.tsx](../apps/web/src/plugin-tabs.tsx#L915-L980)), **never** through unverified `answerBridge` or `postToFrame(..., "*")`.
- **Safe iframe asset delivery (opaque-origin & `OPEN_BOT_PAGES_ORIGIN` compatible):**
  - **Never** send cookie-gated `/api/plugins/appearance/assets/...` URLs into plugin iframes.
  - Phase 1 read-only snapshot delivers `{ mode, reducedMotion, tokens }` automatically over the verified `MessagePort` (applying resolved CSS vars to the frame's `:root`), while frames keep the native OS cursor.
  - Phase 3 optional static CSS cursor sync inside frames transfers host-fetched, sanitized `data:` URIs (`≤ 32 KB`) or structured-cloned `Blob`s over the verified `MessagePort` (revoking `URL.createObjectURL` on update/unload).
- **Exact capability names (`plugin-frame-bridge.ts:274-296`):**
  - Advertise `"appearance"`, `"appearance.get"`, `"appearance.onChange"` (always), and `"appearance.setState"`, `"appearance.triggerEffect"` (only when `permissions.appearance === true` AND plugin actively owns a slot) via `ob-capabilities` / `hostCapabilities`.
- **Strict host-side gating on `setState` & `triggerEffect`:**
  - Require: `permissions.appearance === true`, active ownership of `slot`, `!passive`, `frameVisible && frameExpanded && !document.hidden`, `!suspendedByRoute`, `protectedOverlayDepth === 0`, rate limits (`5/s`, burst `10`).
  - For `{ sound }`: verify interaction **strictly on the host** (`document.activeElement === frameRef.current && document.hasFocus()` AND a host-observed focus/pointer entry into `frameRef.current` within the last `5 s`, max `1 sound/s`)—never trusting a frame-supplied gesture flag.

---

## 4. Cursor Engine, Token Merging, Component Contracts & Audio (`apps/web`)

### 4.1 Two-Mode Cursor Engine (`apps/web/src/CursorStage.tsx`)
- **Stacking:** `z-index: 2147482980` — strictly below `UiControlOverlays` (`2147482990`), `TourPlayer` (`2147483000`), and `Companion` (`2147483010`).
- **Mode 1 — Static CSS mode (`mode: "css"` or `prefers-reduced-motion`):** applies `--ob-cursor-*` variables (assets `≤ 32×32` px with explicit SVG pixel dimensions) on non-protected surfaces + pooled click FX overlay (`pointer-events: none`) when motion is allowed.
- **Mode 2 — Animated Overlay mode (`mode: "animated"` on `pointer: fine`, motion allowed):**
  - Tracks pointer via passive `pointermove` → single `requestAnimationFrame` updating a DOM ref (`translate3d(roundDpr(x - hx), roundDpr(y - hy), 0)`) with zero React re-renders.
  - Animations run on an inner wrapper element so tracking `translate3d` is never disrupted.
  - Pooled FX nodes (max 6 `soft-trail` nodes at `≤ 30 Hz`, disabled when `motionBudget().light`; max 4 concurrent click FX nodes; zero DOM create/remove churn).
  - **Ergonomics & instant native-cursor yield:**
    - Yield immediately whenever `overlayDepth > 0` OR hovering:
      - Protected/modal/iframe/native selectors: `[data-ob-ui-protected="true"], dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"], iframe, [data-ob-native-cursor], .ob-tour-root, .cp-dock, .cp-modal, select`
      - Resize & zoom controls: `body.ob-preview-dragging`, `.ob-split-divider`, `.ob-preview-split`, or computed `*-resize` / `zoom-*` cursor
      - Native scrollbar gutters (guarded against inline/SVG elements with `clientWidth === 0`):
        `el.clientWidth > 0 && el.clientHeight > 0 && ((el.scrollHeight > el.clientHeight && e.clientX >= rect.left + el.clientWidth) || (el.scrollWidth > el.clientWidth && e.clientY >= rect.top + el.clientHeight))`
      - HTML5 Drag-and-Drop (`window` `dragstart` → hide overlay & remove `cursor: none` until `dragend`/`drop`)
      - Viewport / iframe exits (`document` `pointerleave`, `window` `blur`, `visibilitychange`, AND `document` `pointerout` when `e.relatedTarget === null` — prevents ghost cursors at VNC/code/plugin iframe borders)
    - Reconcile stuck press state on `pointercancel`, `blur`, and any `pointermove` with `(e.buttons & 1) === 0`.
    - Never cache disabled state solely by element reference — check `el.matches(":disabled, [aria-disabled='true']")`.

### 4.2 Unified Theme, Token & Typography Pipeline (`apps/web/src/theme.tsx`)
- **Provider boundary (`App.tsx:794`):** Expose `SetShellAppearance` context setter from `ThemeModeProvider` (mirroring `SetShellTheme` at [theme.tsx](../apps/web/src/theme.tsx#L268)) that `AppearanceProvider` writes to inside authenticated `<Shell>` and resets to `null` on unmount/sign-out or full suspension.
- **Single owner for all color & design tokens:** Compute one merged palette via `resolveEffectivePalette(mode, selectedTheme, activeTokens, safeUi || suspended)` inside `ThemeModeProvider`, updating BOTH `--ob-*` hex tokens AND `mui-lite` RGB triplet variables (`--bg-main`, `--bg-surface`, `--bg-primary`, `--text-main`, `--text-secondary`, `--text-primary`) in one `useLayoutEffect`.
- **Runtime cross-plugin WCAG 4.5:1 validation:** Whenever `appearance:tokens` supplies `colors.{elevated,message}`, verify `contrastRatio >= 4.5` against the active resolved `text`, `muted`, and `accent` (built-in or any other plugin's `theme`). Any failing override falls back cleanly to `color-mix(in srgb, var(--ob-text) 6%, var(--ob-surface))`, with a non-blocking hint in `/config/appearance`.
- **Typography & Zero-Jank Font Loading:**
  - Wire `--ob-font-sans` and `--ob-font-mono` throughout `apps/web/src/app.css` (replacing all 6 hardcoded `ui-monospace` declarations and `provider-form.css:457`), and unify `.ob-composer-placeholder` (`app.css:5211-5224`) font/line-height tokens with `<textarea>`.
  - Load plugin `@font-face` with `font-display: swap`, synthetic family names, `font-feature-settings: "liga" 0, "calt" 0`, `unicode-range: U+0020-007E, U+00A0-024F, U+2000-206F, U+20AC`, and `document.fonts.load(...)` gate before flipping `--ob-font-sans`/`--ob-font-mono`. Persist a lightweight non-secret appearance summary in `localStorage` (alongside `ob-theme`) to prevent post-hydration flashes.

### 4.3 Component Layout & Readability Contracts
- **`shell.brand`:** Updates `AppHeader` (`30×30` mark) and `OpenBotMark`; `badgeText` (`≤ 12` chars) hides at `@media (max-width: 599px)` alongside `.ob-header-name`.
- **`shell.chrome`:** Background pattern/asset capped at `opacity: 0..0.10`, applied strictly to `.ob-shell`/`.ob-app-bg` behind solid `--ob-surface` cards. `navSurface: "translucent"` uses `color-mix(in srgb, var(--ob-nav-bg) 88%, transparent)` + `backdrop-filter: blur(8px)` only when `prefers-reduced-transparency: no-preference` and `!motionBudget().light`. Refactor hardcoded dark scrollbars (`app.css:4222-4236`) to `--ob-scrollbar-thumb`, `--ob-scrollbar-track`, `--ob-scrollbar-width` (never `none`).
- **`chat`:**
  - `thinking` asset (static SVG/PNG animated via host CSS keyframes, respecting `prefers-reduced-motion` and `motionBudget()`) defines explicit sizes for both `.ob-orb-row` (`≤ 48 px`) and `.ob-composer-inline-orb` (`≤ 24 px`).
  - `assistantAvatar` stays compact (`≤ 28 px`), collapses to an inline header badge in `.ob-workspace-narrow` / `.ob-chat-docked` (`< 480 px`), and never shrinks `.ob-bubble:has(.ob-screen-card)`.
- **`uiControl.cue`:** Skins `.ob-uc-ring` (`solid | dashed | glow`) and optional agent cursor inside `.ob-uc-cue-layer` only; `.ob-uc-ring-danger`, `UiControlBanner`, and confirmation `<dialog>` stay strictly immutable.

### 4.4 Audio Coordination (`apps/web/src/appearance-sounds.ts`)
- **Universal formats:** Require `.mp3` or `.wav` (reject `.ogg`-only in manifest validation so Safari/iOS WebKit never fails silently).
- **Subsystems coordination:** Suppress `apps/web/src/notify-sound.ts` (`playNotifySound()`) when `appearance:sounds` has a `notice` cue enabled; auto-mute all appearance sounds during Companion live calls (`Companion.tsx`), TTS playback (`speechKey !== null`), Tour voiceover (`TourVoice.tsx`), suspended routes, protected overlays, or `input[type="password"]`.
- **Anti-abuse & comfort:** Cooldowns (`click`: 75 ms, `messageSent`/`messageReceived`: 250 ms, `turnDone`/`error`/`notice`: 500 ms), max 2 concurrent voices, `AudioBuffer.duration <= 1.5 s` verification, `GainNode` ceiling (`userVolume * 0.5`, default `0.5`), `DynamicsCompressorNode` master limiter, and `document.visibilityState === "visible"` (plus `document.hasFocus()` for `click`).

---

## 5. Asset Pipeline, Packaging, Marketplace Review & Backup/DR

### 5.1 Packaging Contract (Out of `manifest.files[]`)
Appearance assets stay **OUT of `manifest.files[]`** (never copied to `/usr/local/bin` or decoded as UTF-8 text). A shared helper `appearanceAssetSources(manifest): string[]` in `packages/plugin-kit/src/appearance.ts` drives all 6 packaging paths:
1. **Marketplace tarball requirement & review (`apps/marketplace/src/lib/security.ts:708-722, 1632, 2278` & `review-static.ts:445-586`) — shipped in Phase 1:**
   - `releaseWanted()` extracts every path in `appearanceAssetSources(manifest)` on **every** release (never skipped on incremental diff reviews) and fails closed if tarball fetch fails when non-empty.
   - Runs the shared pure-TS validator/sanitizer (`packages/plugin-kit/src/appearance-assets.ts`) on every asset during review, records per-asset SHA-256 digests, and marks `securitySurfaceChanged = true` whenever any asset SHA-256 changes compared to the prior approved release (even if manifest JSON paths did not change).
   - `assessPluginRisk()` flags `dashboard.appearance` and `permissions.appearance` so they never bypass deeper review.
2. **Control-plane tarball extraction (`apps/control/src/plugin-artifact.ts` & `plugins.ts:2096`):**
   - Require reviewed artifact when `appearanceAssetSources(manifest).length > 0`.
   - Extract using streaming `readTarStream` from `@open-bot/plugin-kit` (`vendored-npm.ts:442`) with `wanted` set, `maxUnpackedBytes`, and per-asset byte caps — **never** `tar -xzf` to `/tmp` — and explicitly assert `!("detail" in read) && read.duplicated.size === 0` AND that every requested source returned `"bytes" in entry` (fail closed on symlinks/hardlinks/missing regular files).
3. **Snapshot verification (`apps/control/src/plugin-revision.ts:128`):** verify every declared appearance asset exists as a regular file in the snapshot.
4. **Local plugin binary read (`apps/control/src/plugin-local.ts`):**
   - Enforce `/home/agent/` jail on `readLocalAppearanceAssets` and new local installs (updating `apps/control/src/plugin-local.test.ts` fixtures cleanly without bricking legacy installs).
   - Add `readLocalAppearanceAssets(userId, basePath, sources)` executing a **single atomic `opencodeExec`** (`O_NOFOLLOW` on every path segment + `fstat` regular-file & size check on the open FD + bounded `read(maxBytes + 1)` → base64), eliminating TOCTOU, FIFO hangs, and `agentCat`'s NUL-byte rejection.
5. **Team Packs (`apps/control/src/pack-plugin-state.ts` & `pack-plugins.ts:213`):**
   - Require artifact for marketplace pack plugins with appearance assets; serialize validated `appearanceAssets?: Record<string, string>` (base64 map) in `FrozenPlugin` for frozen local plugins.
   - **Always re-run** every base64 entry of `FrozenPlugin.appearanceAssets` through `appearance-assets.ts` (magic bytes, size/dimension caps, SVG sanitizer) on Team Pack install/apply—never write deserialized pack bytes directly to `DATA_DIR/plugin-assets/`.
6. **Local simulator (`scripts/plugin-dev.ts` & `plugin-dev-shell.ts`):**
   - Add `kind: "appearance"` build mode serving local assets from `snapshot()`'s `Buffer` map and posting `ob-appearance` in `plugin-dev-shell.ts`.

### 5.2 Shared Pure-TS Validator & Strict SVG Sanitizer (`packages/plugin-kit/src/appearance-assets.ts`)
Zero-dependency TypeScript running identically in Cloudflare Workers (`apps/marketplace`) and Bun (`apps/control`):

| Asset class | Allowed formats | Max bytes | Validation rules |
| :--- | :--- | :--- | :--- |
| **Cursor** | `.svg`, `.png` *(no `.webp`)* | 32 KB | CSS size `16..32 px` (2× `.png` up to `64×64` physical for animated mode, `≤ 32×32` for CSS mode); `.png` pure-TS RGBA decode (`DecompressionStream("deflate")`) enforcing `alpha >= 128` within `4 px` of hotspot + opaque centroid within `16 px`; `.svg` forbids `<mask>`/`<clipPath>`/gradients/opacity `< 0.7`, mandates integer `viewBox` + `width`/`height` in `16..32`, verifies parsed geometry within `4 px` of hotspot + centroid within `16 px`. |
| **Brand / Chrome / Chat image** | `.svg`, `.png`, `.webp` | 64 KB | Max `256×256 px` (`thinking` icon static `.svg`/`.png` only, `≤ 64×64 px`); reject animated WebP (`ANIM`). |
| **Font** | `.woff2` | 300 KB | `wOF2` magic bytes; max 2 files per family (`regular` + optional `bold`), max 4 total. |
| **Sound cue** | `.mp3`, `.wav` | 64 KB | Reject `.ogg`-only; magic-byte verified; `≤ 1.5 s` duration cap (header/frame check + client `AudioBuffer.duration` check). |
| **Manifest totals** | — | 2.5 MB / plugin | Max 4 packs, 4 cursors (12 states each), 4 token sets, 4 brands, 4 chromes, 4 chats, 4 uiControls, 2 sound packs (6 cues each), 8 reactions/item. |

- **Strict SVG parser/rebuilder (fail closed):** Reject `<!DOCTYPE`, `<!ENTITY`, `<?xml-stylesheet`, processing instructions, and comments. Rebuild a clean SVG tree containing **only** allowlisted geometry elements (`svg`, `g`, `path`, `circle`, `ellipse`, `rect`, `line`, `polyline`, `polygon` — plus `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask` **only** for non-cursor brand/chrome/chat SVGs) and allowlisted presentation attributes (`d`, `cx`, `cy`, `r`, `rx`, `ry`, `x`, `y`, `width`, `height`, `viewBox`, `fill`, `stroke`, `stroke-width`, `stroke-linecap`, `stroke-linejoin`, `opacity`, strict `transform`, `offset`, `stop-color`, `stop-opacity`, `gradientUnits`, `id`). **Completely forbid** `<style>`, `<script>`, `<foreignObject>`, `<use>`, `<image>`, `<a>`, `<animate*>`, `<set>`, `<feImage>`, `href`, `xlink:href`, inline `style=""`, `on*`, and any `url(...)` except `url(#local-gradient-id)` on non-cursor SVGs.

### 5.3 Storage, Atomic Updates & Backup/DR
- **Atomic staging:** Stage assets into `DATA_DIR/plugin-assets/.staging-<uuid>`, then swap atomically into `DATA_DIR/plugin-assets/<installId>/<sha256>.<ext>` (so updates preserving `installId` never 404 in-flight requests).
- **Backup & Restore (`apps/control/src/backup.ts`):** Archive and restore `DATA_DIR/plugin-assets` identically to `media-vault` / `workspace-media` (`archiveLocalDir`, `strictHost: true` tar staging, `swapStagedDir` in `applyPendingRestore`). Guarantees 100% offline DR for local, team-pack, paid, and dev-tag plugins (≤ ~2.5 MB/plugin). Keep tarball rehydration (verifying cached tarball SHA-256 against DB) strictly as a secondary repair fallback.
- **Cleanup:** Remove `DATA_DIR/plugin-assets/<installId>` on uninstall, `deleteUser`, and `apps/control/src/reset.ts`.

---

## 6. Slot Ownership, Batch Undo & Unified Config UX

### 6.1 `apps/control/src/plugin-names.ts`
- Extend `Kind` (`valid()`, `allocate()`, `declarations()`) with 7 user-only slots: `appearance:tokens`, `appearance:cursor`, `appearance:brand`, `appearance:chrome`, `appearance:chat`, `appearance:uiControl`, `appearance:sounds` (plus mark `theme` `userOnly` too).
- **Backward-compatible batch history:** Generalize `Change` in `State.history` to `{ id, at, by, changes: { key: string; before: Assignment; after: Assignment }[] }` (legacy single-key `{ key, before, after }` records auto-upgrade to 1-element `changes[]` on read).
  - `readState` keeps a batch while every referenced key still exists.
  - Pack `undo` succeeds iff every slot in `changes` still matches `after`; otherwise returns `409` naming the slot that changed since.
- Disabling or uninstalling a plugin automatically reverts every slot it owned back to `"default"`.

### 6.2 Unified Config UX (`/config/appearance`)
- Add `"appearance"` to `ConfigTab`, `CONFIG_TABS`, `CONFIG_GROUPS[0]` (`Compte et préférences`: `["account", "appearance", "language"]` in [routes.ts](../apps/web/src/routes.ts#L132-L137)), `TAB_ICONS`, `TAB_DESCRIPTIONS`, `CONFIG_TAB_LABELS`, `Config.tsx` EN/FR search keywords, `packages/nav-dom/src/routes.ts` (`BLOCKED_CONFIG_TABS`), and `packages/plugin-kit/src/tours.ts`.
- Replace the standalone `Dashboard theme` `<select>` in [Plugins.tsx](../apps/web/src/Plugins.tsx#L2465-L2534) with a direct link/button (*"Customize appearance & themes →"* → `/config/appearance`) so there is one source of truth.
- Page layout (progressive disclosure):
  1. Light/Dark toggle + **Appearance Packs** cards + **Reset all** + 15-second **Undo** toast.
  2. Live interactive preview box (click/hover cursor reactions, chat bubble/mascot state preview, active-slot plugin attribution, plus inline OS/device hints when Reduced Motion / Forced Colors / Touch pauses a feature).
  3. Collapsible **"Customize individual slots"** (*Theme & Tokens*, *Pointer & FX*, *Chrome & Chat*, *UI-Control Cue*, *Sounds* with opt-in toggle, volume slider, and test cue).

---

## 7. Phased Implementation Plan

### Phase 1 — Schema, Shared Security/Marketplace Pipeline, Unified Tokens, Protected Surfaces & Animated Cursor Engine
1. **`packages/plugin-kit` & `packages/nav-dom`:**
   - Add `src/appearance.ts` (flat typed manifest types, `validateAppearance`, `appearanceAssetSources`) and `src/appearance-assets.ts` (zero-dep strict XML-rebuild SVG sanitizer, pure-TS PNG RGBA hotspot/centroid validator, strict-geometry SVG cursor validator, WebP/WOFF2/MP3/WAV magic-byte & header validators).
   - Update `schema/open-bot.plugin.schema.json` (walker-compatible flat objects), `src/manifest.ts` (`PLUGIN_API_VERSION = "1.2.0"`, `permissions.appearance`, `needsMessageConsent`, `pluginPermissionSummary`), `src/tours.ts`, and `packages/nav-dom/src/routes.ts` (`BLOCKED_CONFIG_TABS.add("appearance")`).
2. **`apps/marketplace` (in Phase 1 — before any asset can ship!):**
   - Update `src/lib/security.ts` (`releaseWanted` always extracting appearance assets + fail-closed tarball check + shared `appearance-assets.ts` verification + SHA-256 diff tracking setting `securitySurfaceChanged = true`) and `src/lib/review-static.ts` (`assessPluginRisk`).
3. **`apps/control`:**
   - Add `src/plugin-appearance-assets.ts` (`readTarStream` extraction with strict `duplicated`/`bytes` assertions, atomic staging, authenticated `GET /api/plugins/appearance/assets/:installId/:assetId`, cleanup).
   - Update `src/plugin-local.ts` (`/home/agent/` jail + atomic `O_NOFOLLOW` + `fstat` binary reader + update `plugin-local.test.ts`), `src/plugin-revision.ts`, `src/pack-plugin-state.ts`, `src/pack-plugins.ts` (re-validating `FrozenPlugin.appearanceAssets`), `src/backup.ts`, and `src/reset.ts`.
   - Extend `src/plugin-names.ts` (7 `appearance:*` slots, `userOnly` guard blocking agents on `theme` + `appearance:*`, batch history/undo), `src/plugins.ts` & `src/server.ts` (`GET /api/plugins/installed`, `POST /api/plugins/appearance/pack`, `!agent` CSRF enforcement).
   - Add `kind: "appearance"` mode to `scripts/plugin-dev.ts` & `plugin-dev-shell.ts`.
4. **`apps/web`:**
   - Extend `src/dialog-a11y.ts` with `subscribeOverlays`, `useOverlayDepth()`, `useProtectedOverlayDepth()`, and register native `<dialog>` confirmations (`UiControlOverlays`, `Companion`) with `uiProtected: true`.
   - Tag all missing protected surfaces (`TwoFactor.tsx` `RecoveryCodes`, `Login.tsx` `LoginFrame`, `TeamTab.tsx`, `PeopleTab.tsx`, `TeamSharedViking.tsx`, `TeamProjects.tsx`, `plugin-catalog.tsx`, `Plugins.tsx`, `Providers.tsx`, `SandboxProfiles.tsx`, `McpView.tsx`, `PluginSurfaces.tsx`) and add inline CSS custom-property reset shield (`--ob-font-sans`, `--ob-font-mono`, `--ob-*` palette).
   - Expose `SetShellAppearance` from `ThemeModeProvider` (`theme.tsx`), unify `resolveEffectivePalette` (updating both `--ob-*` and `mui-lite` RGB vars + runtime WCAG 4.5:1 validation + `--ob-font-sans`/`--ob-font-mono` wiring + sticky `?safe-ui=1` / `Alt+Shift+0` recovery bar + primary+secondary split-pane route suspension check).
   - Build `appearance-events.ts` and `CursorStage.tsx` (two-mode CSS + `rAF` animated overlay, click/press/hover reactions, pooled FX, resize/drag/scrollbar-guarded/iframe/protected/overlay native-cursor yield, `z-index: 2147482980`).
   - Add `/config/appearance` tab (`routes.ts`, `Config.tsx`, `AppearanceSettings.tsx`) and link from `Plugins.tsx`.
   - Forward read-only `{ mode, reducedMotion, tokens }` over verified `MessageChannel` in `plugin-tabs.tsx` & `plugin-frame-bridge.ts`.

### Phase 2 — Host Component Skins & Universal Sound Cues
1. Wire `useAppearance()` slots into `AppHeader`/`App.tsx` (`shell.brand`, `shell.chrome`, refactored scrollbar CSS vars), `Workspace.tsx` (`chat.message`, `chat.thinking` for `AgentOrb` full/inline slots, compact `assistantAvatar`, `chat.composer`), and `ui-control/overlay.tsx` (non-danger `uiControl.cue` only).
2. Implement `apps/web/src/appearance-sounds.ts` (`.mp3`/`.wav`, `notify-sound.ts` / Companion / TTS / Tour coordination, cooldowns, polyphony cap, compressor/limiter, visibility/focus/protected gating).
3. Emit chat & shell lifecycle events (`chat.sending`, `chat.thinking`, `chat.done`, `chat.error`, `route.changed`, `notice.received`, `uiControl.active/idle`).

### Phase 3 — Runtime SDK (`window.openbot.appearance`) & Reference Example Plugin
1. Add `openbot.appearance` (`get`, `onChange`, gated `setState`/`triggerEffect` with exact method capability names, host-verified frame focus/interaction check for `{ sound }`, optional sanitized cursor `data:`/`Blob` sync over verified `MessagePort`, rate limits, visibility/protected/owner checks) in `packages/plugin-kit/src/sdk.ts`, `apps/control/src/plugin-frame-bridge.ts`, and `apps/web/src/plugin-tabs.tsx`.
2. Ship reference plugin `examples/arcade-skin/` (animated click-reactive cursor + click ripple + custom `woff2` font + chat mascot + `.mp3` cues) and update plugin-creator seed docs & `apps/doc`.

---

## 8. Verification Plan

- **`packages/plugin-kit` tests:** `schema.test.ts` walker closure compliance, flat manifest validation, pure-TS PNG RGBA & strict-geometry SVG hotspot/centroid rejection of offset/invisible/masked cursors, strict SVG sanitizer rejecting `<style>`/`<script>`/`<use>`/`<animate>`/`<foreignObject>`/`<!ENTITY>`/external `url()`, rejecting `.webp` cursors, `.ogg`-only sounds, and animated WebP thinking icons, `permissions.appearance` consent & summary checks.
- **`apps/marketplace` & `apps/control` tests:** `releaseWanted()` extraction & fail-closed review + SHA-256 diff invalidation for appearance assets, `readTarStream` symlink/duplicate/missing-entry rejection, atomic `O_NOFOLLOW` local binary reader, team-pack `FrozenPlugin` re-validation, `backup.ts` archive & offline DR restore of `DATA_DIR/plugin-assets`, `plugin-names.ts` batch pack apply/undo/409-conflict & `403` agent-token blocking on `theme` + `appearance:*`, CSRF rejection on cross-origin cookie POSTs (while preserving agent CLI non-appearance overrides), immutable asset route auth & headers.
- **`apps/web` render & security tests:**
  - Route & split-pane test: `/config/appearance` renders active live appearance previews; `/config/account` (2FA), `/admin`, and `/chat?split=/config/account` suspend all overrides (unmounting `@font-face` and restoring native cursor).
  - Reactive overlay & inline shield test: opening a routine non-protected `<Drawer>` yields only the cursor (zero theme flicker); opening a `uiProtected` `AccessibleDialog` or native `<dialog>` (`UiControlOverlays` / `Companion`) reactively triggers full suspension; inline `[data-ob-ui-protected="true"]` resets `--ob-font-sans`, `--ob-font-mono`, and `--ob-*` color vars on descendants.
  - Cursor ergonomics test: `pointer.down`/`pointer.click` animations & FX, instant native fallback on `dragstart`, scrollbar gutter (with no false trigger on `clientWidth === 0` inline elements), `.ob-split-divider`, `pointerout` with `relatedTarget === null`, `blur`/`pointercancel` press reset, `prefers-reduced-motion`, `forced-colors`.
  - Contrast & theme test: cross-plugin `theme` + `tokens.colors` WCAG 4.5:1 runtime fallback, `mui-lite` RGB sync, sticky `?safe-ui=1` across `pushState` navigations.
  - Audio test: `.mp3`/`.wav` playback, `notify-sound.ts` suppression, muting during Companion/TTS/Tour/protected screens, cooldown & limiter enforcement.
  - Iframe bridge test: rejects wrong `event.origin` / missing `grant` token, never passes cookie-gated `/api/plugins/appearance/assets/...` URLs into opaque/isolated frames, enforces exact capability names, `permissions.appearance`, active slot ownership, host-verified interaction for `{ sound }`, and rate limits.
- **Deployment:** No SQLite schema migration (slot state lives in `plugin_names:<userId>`, assets live on `DATA_DIR/plugin-assets/`). Roll out marketplace reviewer first (Phase 1), then `bun run update` (control + web + plugin-kit), then `bun run images && bun run update` (desktop `plugin-dev` simulator & seed docs).
