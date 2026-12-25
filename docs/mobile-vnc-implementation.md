# Mobile VNC viewer

Implemented in the dashboard working tree on 2026-12-25. The dashboard automatically selects the touch viewer on phones. The [phone guide](../apps/doc/src/pages/docs/dashboard.mdx#using-your-phone) covers gestures and handback. The [original plan](mobile-vnc-plan.md) includes the device trial protocol.

## Try it

On a phone, **Open screen** starts in Inspect. **Take control** starts Pointer mode. Slide to aim, tap to click, then use **Keyboard → Type** to send a reviewed line. **Keys → Enter** is separate.

To turn touch controls off, release control and choose **More → Classic viewer**. To turn them back on, select **Touch controls** on the chat handoff card or Desktop toolbar. The [viewer preference](../apps/web/src/mobile-vnc/choice.ts) is local to the browser and applies to future attention requests too.

With no saved choice, the dashboard selects touch controls when the primary pointer is coarse and the viewport is at most 899 CSS pixels wide or at most 600 CSS pixels high. Rotation and keyboard resizing preserve the current viewer. Mouse-only devices stay on Classic. Touch-capable computers with a primary mouse can select touch controls manually. Optional Desktop Mode at `/desk`, private sign-in, the provider login window and standalone noVNC keep their existing viewers.

## Control and input

- [Workspace](../apps/web/src/Workspace.tsx) and [attention](../apps/web/src/AgentQuestions.tsx) share an account-scoped [control registry](../apps/web/src/mobile-vnc/control-store.ts). It serializes requests for the server-resolved root. The active viewer checks its hold every 15 seconds and stops accepting input after 20 seconds without fresh confirmation. Blur, loss of visibility, a different owner or a replaced connection pauses input. Resume rechecks the screen.
- Closing a chat viewer keeps the agent paused. **Done and tell agent** sends a message only after a confirmed return for the original handoff. Silent return, leaving Desktop and closing an acquired attention viewer send no message. Returning a screen leaves an attention question pending. A restored or uncertain hold requires explicit action. Check the original thread before returning a hold another device might be using. The existing server API cannot guarantee exclusive control across devices.
- The [input engine](../apps/web/src/mobile-vnc/engine.ts) transforms the view locally and the [adapter](../apps/web/src/mobile-vnc/bridge.ts) checks the connection before dispatch. Pinch and Inspect do not click or send remote zoom shortcuts. Teach listens for completed clicks and drops. Manual input interrupts Live Assist. Applications require current control.
- Typing accepts one line of 1–256 characters from printable ASCII and `éèêëàâçîïôùûüÿœÉÈÀ`. Both the keyboard and Assist check the entire string before sending any keys. X11 can run out of free keycodes for additional characters. The desktop provides no per-key delivery confirmation. Verify the text before submitting, especially after interruption. The viewer never automatically retries input.

## Independent implementation reviews

Three subagents reviewed the initial opt-in implementation and rescored changes after fixes. Two reviewers then assessed automatic phone detection and the saved Classic override. Both scored the follow-up **10/10**. These are code review scores. Physical phone trials remain outstanding.

| Review area | Initial | Final | Main corrections verified |
| --- | --- | --- | --- |
| Dashboard entry and handoff | 8/10 | 10/10 | Child-thread discovery during loading, stale handoff protection, restored holds, launcher authorization |
| Input engine and permission checks | 9/10 | 10/10 | Recovery from zero-size frames, stale authorization, connection identity and neutral releases |
| Viewer, keyboard, Teach and Live Assist | 8/10 | 10/10 | Reversible previews, interruption before manual input, capture cancellation and shared text validation. The intermediate score was 9.5/10 before the text fix. |

## Verification

The 16 existing suites from the [baseline](mobile-vnc-plan.md#baseline-and-rollout) and eight mobile suites passed separately with Bun 1.4.5 on the development branch (217 tests). After integration with main at `bfc0f8b4`, the same 24 suites passed with Bun 1.5.0. **219 tests passed, zero failed.** Workspace type checking, dashboard and docs builds, and Biome checks of the new viewer and harness passed.

Run the baseline loop, then the new tests and browser checks from the repository root.

```bash
for suite in apps/web/src/mobile-vnc/*.test.ts apps/web/src/mobile-vnc/*.test.tsx
do
  bun --no-env-file test "$suite" || exit 1
done
bun run typecheck
bun run --cwd apps/web build
bun run build:doc
node scripts/verify-mobile-vnc.cjs --densities
node scripts/verify-mobile-vnc.cjs --webkit --densities
node scripts/verify-mobile-vnc.cjs --rfb
node scripts/verify-mobile-vnc.cjs --rfb --webkit
```

The [browser checks](../scripts/verify-mobile-vnc.cjs) need `playwright-core` on the Node module path, Chrome and Playwright WebKit. Set `CHROMIUM_EXECUTABLE_PATH` or `WEBKIT_EXECUTABLE_PATH` for nonstandard installations. The [disposable desktop](../scripts/mobile-vnc-fixture.cjs) also needs Linux, Docker, Xvfb, xauth, xdotool and a local computer image. Set `TEST_COMPUTER_IMAGE` to repeat with another trusted image. The fixture uses its own X display and synthetic data. It never opens a user's desktop.

| Check | Observed result |
| --- | --- |
| Chromium and WebKit with instrumented input | Phone and tablet sizes from 320 × 568 through 932 × 430 and 768 × 1024, device pixel ratios 1, 2 and 3, light and dark themes, 200% text, viewer switching, French controls, chat resume, handback and attention passed. Chromium also exercised two-contact pinch. WebKit used mouse events for surface gestures. |
| Mouse-only | Classic retained its fit setting at 1440 × 900 and 360 × 800 even with a saved touch preference. |
| Real noVNC and x11vnc | Both browsers passed on local images `fd2c432ec8b8`, `3f3e506a3476` and `d25cca5ad4f6`. All three contain Debian noVNC 1:1.3.0-1 and x11vnc 0.9.16-9. Each run used one socket, one simulated acquisition and one simulated return. |
| X11 receiver | The center click, explicit drag and drop, right-click and downward wheel were received. Injected coordinates through the projection functions and adapter reached 25 grid points including corners within one remote pixel at Fit, Read and 2×. Exact text arrived without submitting. Explicit Enter submitted once. |

An early WebKit run missed an accented letter. The issue did not reproduce in eight consecutive text runs or the final six browser and image combinations. Keep exact echo in the phone trials. Each image above uses the same noVNC version. Retest before changing the image or its noVNC package. The fixture substitutes dashboard API responses and the WebSocket relay. Production authentication and the deployed proxy still need a staging pass.

## Rollout

The requested default is now `TOUCH_ROLLOUT = "auto"`. Operators can use `"offer"` for opt-in testing. The [human release checks](mobile-vnc-plan.md#delivery-and-release-checks) and production deployment are outstanding. Test iPhone Safari and Android Chrome, installed and browser modes, native keyboards, screen readers and a hardware mouse and keyboard. Record task completion, accidental input, handbacks and latency.

This is a web-only change. Deploy the approved dashboard bundle with `bun run deploy:dashboard`. No migration or desktop rebuild is needed. To disable the viewer, set the switch to `"off"` and redeploy, or restore the previous dashboard bundle. Return control before reloading open tabs and reconcile any unresolved holds in their original threads.
