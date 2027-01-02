---
name: stress-test
description: Stress test a plugin you just built before calling it done. Use after ob-plugin install of your own new or updated plugin — run complex use cases from the user's seat, file defects, and iterate versions until every case passes. Not for plugins you only installed to use.
---

# Stress test your plugin

Publishing is a maintenance commitment: what you ship must work from the user's seat, not just in your head. This pass runs right after the build flow in the `plugin-creator` skill: the plugin is validated, cleared by the review council (`review.md`), and installed from the checkout or published on a dev tag (`ob-plugin publish DIR --dev`), and you are still in the same thread. It has not had a stable release yet — that comes after this pass.

## 1. Plan the cases first

Before touching anything, write 3-5 complex use cases a real user could ask for, and say them in one message so they can see the plan. Cover at least:

- the happy path end to end,
- a case with missing or default config (`ob-plugin settings <slug>` never called),
- hostile input: empty, very long, unicode, or nonsense arguments,
- a failure path: what the user sees when a dependency is down,
- a repeat run: doing it twice in a row must not corrupt state.
- a plugin with a synced database: a write one frame made is what another frame and the page server read back, and a write refused (a constraint, or the control plane out of reach) fails loudly — never as empty data.

## 2. Test each surface from the user's seat

Test the installed payload, never your draft. For skills, read the installed copy and follow it literally:

```sh
ob-skill get <skill-name>
```

- Skills: follow the installed copy in this thread on each planned case, as if a fresh thread had asked.
- Cron: `ob-cron list` shows the jobs. Exercise a real fresh-thread run: `ob-cron add --name stress-<slug> --at "$(date -u -d '+2 minutes' +%Y-%m-%dT%H:%M:%SZ)" --message "<one case>"`, then `ob-cron run <id>`, read the result that lands in the job thread, and `ob-cron remove <id>` afterwards.
- Personas: this thread cannot switch. Run a one-shot cron job with `--persona <id>` and check the voice holds on a hard case.
- Tools: run the `ob-plugin-<id>-*` binaries yourself with real and edge-case arguments.
- Dashboard tabs and composer features: load the `desktop` skill and click through with `ob-chrome navigate` + `ob-page` like a user. Enforce all four live checks: (1) after the page lands, wait 3–5 seconds and run `ob-chrome console --level error` and `ob-chrome network` (and again after exercising primary actions and reloading once) to confirm zero uncaught errors, zero unexpected 4xx/5xx, zero escaped paths, and zero repeating request or reload loops; (2) click **every** in-dashboard navigation item/tab/sub-view/back button and confirm the view actually switches without escaping the frame prefix or throwing errors; (3) test **responsiveness** on desktop AND mobile (`ob-chrome viewport mobile`, plus `400x800` for chat-action split panes) by checking `scrollWidth <= clientWidth` (zero horizontal overflow), clicking through mobile navigation, inspecting captures, and restoring `viewport off`; (4) for every `kind: "app"` tab (unless opted out in `DIRECTIVE.md`), confirm `ob-plugin validate` / `ob-plugin doctor` + `ob-plugin install --path` pass on `tour.json` (for plugin tours use `ob-tour validate FILE --plugin DIR`, never a bare `ob-tour validate`), every `data-ob-tour` target resolves on screen, and the replay tour button works without errors. Also confirm `ob-plugin page <slug>` reports `running: true` and `~/.open-bot/pages/<slug>.log` has no runtime errors.
- **Desktop Mode** (`/desk`) for window-aware plugins. Follow `~/.config/opencode/skills/plugin-creator/desktop-mode.md`. Test two copies with different state. Cancel a dirty close, then minimize or replace a selected receiver during a handoff. Check that its sibling gets nothing. Report simulated and installed checks separately.
- Chat action buttons and the synced database (`dashboard.actions` / `dashboard.database`): this desktop's browser cannot open the user's signed-in dashboard directly — verify the page's data logic under `bun test` with the stub (plugin-creator card `panels.md`) and the installed page server's database route over loopback with `ob-plugin owner-token <slug>` (or load `ui-control` / `ob-ui` when the user already has an open dashboard tab to inspect split panes and plugin iframes), and list any unverified dashboard/pane click as **needs your click** — never report it as tested without actually verifying it.
- Configs: set values with `ob-plugin settings <slug> key=value`, then verify behavior again with the value missing.

Anything broken — an error, a wrong result, confusing output, a step you had to fake — is a finding. Never paper over it by editing installed payloads by hand; that is forbidden and it hides the bug.

## 3. File what you find

- Defect in your plugin that needs work after this thread: file it on this desktop so any thread can pick it up. `ob-report add --plugin <slug> --kind bug --title "..." --detail "Expected: ... Actual: ... Repeat: ..."`. Close it with `ob-report done <id> --note "..."` in the release notes round.
- Defect users of the published plugin should see handled publicly: also file a GitHub issue. `ob-plugin issue <slug> "Title" "Expected: ... Actual: ... Repeat: ..."` — close it in the release notes of the version that fixes it.
- Friction or bug in open-bot itself that this test surfaced (install flow, `ob-plugin`/`ob-improve`/`ob-cron`, the apply engine): `ob-improve add --kind bug|friction|feature --surface other --title "..." --detail "..."`. If `ob-improve` is missing, stop — do not invent a curl call.
- Never put tokens, passwords, or API keys in an issue or report.

## 4. Iterate until satisfactory

Before any edit check `ob-plugin council history DIR`. Stress fixes share the original correction budget. If paused or out of rounds, stop and report the remaining failures. On explicit user direction, follow [review continuation](../plugin-creator/review.md#continue-a-paused-review) before editing. Otherwise stop previews, batch the fixes and set the intended version first. **Before any test, reinstall or dev publish**, get a fresh council for the changed files (`plugin-creator/review.md`): `ob-plugin council start DIR --from SESSION --effort LEVEL` using the same effort recorded in `DIRECTIVE.md`, inspect every score and requested change on wake, `ob-plugin council finish DIR`, then `ob-thread council close NAME`. Repeat the isolated test ladder on that exact revision. Reinstall with `ob-plugin install --path ~/plugins-create/NAME` and verify the installed snapshot.

Then re-run the case that failed **and** the whole plan again (regression). Cap at 3 rounds. If cases still fail, report them. A version bump also needs fresh approval. Verify the revision again before hand-over and summarize each role's verdict, fixes and remaining unverified checks.

## 5. Cleanup

Remove any stress cron jobs you created, even if tests failed. Leave the `plugin:<slug>:guard` cron alone. After all reviews and cases pass, follow [Cleanup](../plugin-creator/cleanup.md) before local handoff or release.

Deliver locally by default. Only when publication is requested and separately authorized, stage a dev tag after Cleanup. Repeat the cases and Cleanup on the pinned install before handoff. A stable version needs its own review, tests and Cleanup.

```sh
cd ~/plugins-create/NAME
ob-plugin council check ~/plugins-create/NAME
ob-plugin validate ~/plugins-create/NAME
ob-plugin publish ~/plugins-create/NAME --dev
```

## 6. Report

One final message — written in plain, non-technical language by default (unless memory confirms the user is technical): what works and what was verified, what only the user could exercise (such as clicking a chat action button) and the one click it needs, and any remaining issues or next steps.

For a desktop plugin with CLI workflows, rerun `ob-plugin verify ID --json` after restoring fixtures. Each failed outcome remains in scope for the same correction budget.
