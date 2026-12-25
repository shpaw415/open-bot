# React UI for plugin authors

New interactive plugins on API 1.5.0 default to React. Both `ob-plugin new NAME` and `ob-plugin init NAME` select `react-dashboard`. Use `--template plain` for a plain TypeScript starter. Existing plugins retain their declared runtime. Provider templates remain explicit. Read the [starter guide](../images/opencode/seed/skills/plugin-creator/react.md) for commands and a typed table example. The [design](plugin-react-plan.md) and [its review](plugin-react-plan-reviews.md) describe the original proposal. Code review and pilot acceptance are separate checks.

## Implementation and limits

The browser builder accepts the generated HTML mount, local TypeScript, TSX and plain CSS. Use a static module graph and non-executable manifest sources. The builder follows imports and re-exports from the mount’s sibling `main.tsx`. A declared `exec: false` helper can import `bun:sqlite` when only the Bun page server uses it. An import from the UI, even through a shared module, subjects that helper to the browser import rules. Use `import type` for shared types. The entire declared payload still goes through review. The four starters share inventory components. Only the selected template declares modal and floating routes, actions and settings. The two larger examples are [Stock Dashboard](../examples/stock-dashboard-react/) and [Floating Voice](../examples/floating-voice-react/). Install them separately from the originals because their command, file and mention surfaces overlap. Stock keeps the example server's in-memory stock list and its durable notes database. Simulation in Floating Voice requires no live account.

The platform supplies one copy of React per frame. The compiler verifies a content digest covering the production libraries, JSX runtime, notices, SDK sources, style sheet, compiler source and Bun 1.5.0. The image stage uses the matching [frozen lock](../images/opencode/react-runtime/bun.lock). The platform stages a generated schema module from the reviewed manifest. The descriptor hook supports tables with one primary key. For composite keys, filtered queries or remote data use the typed bridge or page server. No installed files, permissions or package-manager actions are inferred from TSX.

The manifest still declares the `react-v1` SDK. New builds use the `react-v3.json` compiler catalog, which covers dependency selection and the original compiler. Receipts pinned to `react-v2.json` and `react-v1.json` keep the previous input rules. Both images retain Bun 1.4.5 outside PATH for v1 builds. Bun 1.5.0 runs v2 and v3. Recovery selects the compiler by the stored digest and verifies the rebuilt HTML, server and revision. Ship both images together. Future compiler, toolchain or SDK changes require a new catalog entry and retention of older compilers. Do not update a published digest in place. Host permissions and consent remain authoritative. The SDK exposes capability-checked helpers for the existing bridge. It grants no access to vault data, private ports or host React. Inline renderers retain their own contract.

For local React installs use a council-approved snapshot. The desktop compiler builds the HTML there and verifies its runtime. The server uses the reviewed checkout and the verified document. Legacy checkout behavior is unchanged. Marketplace installs and private pack snapshots use the frozen server. Content-addressed filenames keep the previous pair usable through an interrupted upgrade. The applied JSON and frozen pack metadata carry the receipt. No database migration is required.

## Verification

Use Bun 1.5.0 and the root frozen lock. Run each suite in its own process. The [workflow](../.github/workflows/plugin-react.yml) runs the core checks. For real Chrome checks set NODE_PATH to the directory containing Playwright and CHROMIUM_EXECUTABLE_PATH to Chrome. Run from the repository root.

```sh
bun install --frozen-lockfile
bun run typecheck
bun scripts/typecheck-plugin-react.ts
for target in packages/plugin-kit packages/plugin-server packages/plugin-build \
  scripts/plugin-react-cli.test.ts scripts/plugin-react-score.test.ts \
  scripts/ob-plugin.test.ts scripts/ob-plugin-dev.test.ts scripts/plugin-dev.test.ts scripts/plugin-dev-shell.test.ts \
  apps/control/src/{plugin-react,plugin-artifact,plugin-pages,plugin-frame-bridge,pack-plugins,desk-frames}.test.ts \
  apps/web/src/{plugin-react,plugin-tabs,plugin-tabs.media,plugin-floating,desktop/frame,desktop/peer}.render.test.tsx \
  apps/marketplace/src/lib/security.test.ts
do
  bun test "$target" || exit 1
done
node scripts/verify-plugin-react.cjs
node scripts/verify-desktop.cjs
node scripts/verify-plugin-media.cjs
node scripts/bench-plugin-react.cjs
```

The cost benchmark uses isolated Chrome contexts with intercepted requests, one or three independent pages, and synthetic empty inventory. It measures navigation through the first enabled action, including all copies, for 20 cold launches per configuration. Heap is the final sample after 30 seconds per copy. This measures isolated UI overhead. Keep actual dashboard, accessibility, multi-window and device checks in the release process.

### Local browser measurements

On 2026-12-22, Chrome 154.0.8037.97 and the original React builder ran 160 cold launches with the checked-in pilots. Each cell below gives the original and React values, in that order. All differences were within the [browser budgets](plugin-react-plan.md#6-decide-whether-agents-should-default-to-react).

| Pilot | Copies | HTML bytes | Gzip bytes | Median ms to action | Idle JS bytes per copy |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock | 1 | 19,885 / 193,322 | 6,675 / 62,256 | 42 / 62 | 2,241,736 / 2,957,328 |
| Stock | 3 | 19,885 / 193,322 | 6,675 / 62,256 | 69 / 110 | 2,241,961 / 2,956,445 |
| Voice | 1 | 9,598 / 186,516 | 3,666 / 59,407 | 44 / 63 | 2,085,160 / 2,643,892 |
| Voice | 3 | 9,598 / 186,516 | 3,666 / 59,407 | 68 / 88 | 2,085,160 / 2,643,869 |

The simulator checks six app entries in the real frame. Secondary route checks use the same compiled bundles and a test bridge for modal, floating and thread events. They cover keyboard submission, denied and unavailable modals, widget controls, note isolation and the Voice transcript. Live installation and the paired authoring experiment remain pending.

## Agent experiment and promotion decision

The project selected the React default ahead of the paired experiment. The following procedure remains a quality check. Use a dedicated test account and clean image with the candidate tools installed. Keep live users, production credentials and billable voice out of the experiment. For each task below, run five independent pairs with fresh sessions and the same model, effort, fixture data and review policy. Alternate which arm runs first. Give the agent its assigned starter and matching guide only. Use `ob-plugin new NAME --template plain` for baseline, `react-full` for Stock and `react-floating` for Voice. Hide the reference examples and the other arm's output. Record model, image and source revision in the experiment report.

**Stock prompt.** “Create an inventory dashboard with filtering, live quantities and CSV exchange. Give me summary cards, chat mentions and Home and dock shortcuts. Let me keep notes per conversation beside chat, retain drafts on switches and ask for a rewrite with confirmation. Include English and French, keyboard support and a safe tour.”

Score ten checks independently. Check add and remove, filter and recovery, live second copy, CSV preview and sharing, summary, mentions, shortcuts, isolated notes, confirmed rewrite and bilingual keyboard tour.

**Voice prompt.** “Create a floating voice widget with an app fallback. Let me play a sample, interrupt it, review the transcript and optionally approve a live session after seeing cost and duration. Handle denial and cleanup. Include English and French, keyboard support and a safe tour.”

Score eight checks independently. Check orb expand and collapse, simulation, interruption, transcript, inline fallback, price and consent, denial and cleanup, and bilingual keyboard tour. Use a simulated provider for live-session tests.

A blinded reviewer scores both arms with the same journeys. Record all attempts, including timeouts. A pass requires all journeys without human repair. Count failed first-submission checks, repair turns, active minutes excluding council waits, and nonblank added plus removed frontend lines against the starter. Mark any permission, isolation, accessibility or data-loss regression. Use the [predefined penalties and limits](plugin-react-plan.md#6-decide-whether-agents-should-default-to-react). Save 20 anonymized rows in a JSON array. Each row has `pilot` (stock-dashboard or floating-voice), `pair` (1–5), `react`, `pass`, `minutes`, `lines`, `errors`, `repairs` and `regression`. Run `bun scripts/plugin-react-score.ts results.json`. Record any incomplete or failing matrix as outstanding evidence.

## Staging and rollback

1. Ship marketplace readers and review validation with the new plugin-kit contract. Build control, dashboard and desktop together. Verify a matching digest before offering templates. Run the approved local workflow in staging, refresh and restart, then test a marketplace release and both a private and marketplace Team Pack on an active recipient and one that wakes later.
2. Test mismatched runtimes, interrupted upgrade, changed snapshots and backup restoration. Check one Classic FAB with its app closed, denied permissions, keyboard traversal, two Desktop copies, paused recovery and the original non-React apps. Record any failed check and assess whether to revert the authoring default. Use the separate creator council and test ladder for each plugin revision.
3. For rollback restore the plain scaffold default and update the selection guide first. Keep compatible readers and builders for installed pins. Block deployment to a host lacking a required runtime. Restore the last compatible version without deleting data or changing pins.
