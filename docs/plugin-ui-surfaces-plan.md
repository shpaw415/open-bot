# Plugin actions across the Open-bot dashboard

Implementation proposal · 2026-12-23 · checkout `e86fff85` · plugin API 1.5.0 baseline

## Implementation review · 2026-12-23

The [API 1.7.0 guide](plugin-dashboard-actions.md) describes the implemented contract and rollout. Independent subagents reviewed each phase and rescored the changes after fixes.

| Phase | Scores out of 10 | What changed after review |
| --- | --- | --- |
| 0. Inventory | 8 → 9.5 → 10 | Expanded route and slot classification and checked existing sharing restrictions. |
| 1. Contracts | 8.5 → 10 | Covered marketplace disclosure, simulator handles, pack installs and updates. |
| 2. Host and navigation | 6 → 9 → 10 | Serialized reviews, isolated replies and rejected stale account and conversation access. |
| 3. Voice | 7.5 → 9 → 10 | Rechecked streaming authority and handled late microphone grants and revocation. |
| 4. Remaining surfaces | 7 → 9 → 10 | Fixed project path handling, arrival checks, pin ordering and media size limits. |
| 5. Release integration | 8.5 → 10 | Improved Voice Tools capability checks, Stop and Cancel handling and speech payload assertions. |

The targeted run passed 703 tests across 41 suites with no skips. Workspace type checks, the documentation build, the desktop seed image build and the dashboard, Desktop and media browser checks passed. Chrome exercised English and French, keyboard navigation and a narrow viewport with simulated devices and speech services. The scores cover the local implementation. Live provider, physical mobile and screen reader checks remain for staging. No production deployment was performed.

## Integration with main

Plugin API 1.6.0 shipped appearance presets while this work was in progress. Dashboard actions require 1.7.0. The integration on `8e6dfd32` keeps the new Appearance and Workers settings pages outside the allowed destinations and coordinates microphone tests through the shared recorder. With Bun 1.5.0, 756 tests passed across 49 focused suites. The docs build and all three browser checks passed.

## Original proposal

**First deliver a Voice Tools plugin that can open Chat beside itself, dictate into the current draft and read a chosen reply.** A user should be able to do this without giving the requesting app access to the conversation. The configured speech provider still processes the recording or selected text. Then extend the same command and navigation system across the dashboard. All new names below are proposals.

## What already works

- [Shell slots](../packages/plugin-kit/src/shell.ts) and [command resolution](../apps/web/src/plugin-commands.ts) cover search, shortcuts, thread menus, chat tools, message and selection actions, Home, tray, dock and floating actions. [Share with an app](../apps/web/src/plugin-handoff.tsx) reviews message, selection or card data before one-time delivery. Preserve this path. A native Read action needs no text handoff.
- [Classic UI control](../apps/web/src/ui-control/guardrails.ts) permits Home, Apps, Media, Help and own pages, with confirmation for external mutations. Chat inspection requires message read access. Chat mutations are blocked even with `uiControl: "act"`. [Desktop](desktop-mode.md) has its own window and document protocol. Keep the existing restrictions.
- [Workspace](../apps/web/src/Workspace.tsx) owns composer recording, draft updates, per-message playback and a saved automatic reading preference. [Provider selection](../apps/control/src/voice-service.ts), [plugin live calls](../examples/floating-voice/CONFIG.md), app media capture and message middleware each have different contracts. None grants control of the native buttons.
- [App navigation and handoffs](../apps/doc/src/pages/docs/plugins.mdx) already cover own routes, app launches, file handling and reviewed exchanges. Reuse those APIs. Keep React and arbitrary HTML in sandboxed frames. Coordinate styling with the separate theme proposal.

## Surface inventory and intended limits

Each row needs an owner, an allowed entry point and a negative test. Existing behaviors remain available under their current rules. New operations are individually gated. A destination lets the user visit a page. It grants no right to inspect or operate it.

| Surface | Integration to ship | Boundary or fallback |
| --- | --- | --- |
| Sidebar, mobile navigation, app header, global search, keyboard | Resolve existing commands in a user-pinned navigation section, page overflow and command palette. Add proposed `nav.item` and `page.actions` slots scoped to supported pages. | Keep native destinations first, preserve shortcut conflict resolution and hide stale pins. No replacement of Home or system controls. |
| Home, Apps, workspace bar, status tray, notifications | Reuse `home.widget`, launcher, `workspace.dock`, `status.tray`, notices, progress and command links. Add navigation commands to compatible slots. | Revalidate on click, keep counters quiet, respect notification preferences. No automatic launches from updates. |
| Chat list, folders, search, thread header | Keep `thread.contextMenu`, `chat.toolbar`, panel actions and badges. Add `chat.header.actions` and a host picker to open or switch conversations. | Current binding or user choice only. No arbitrary IDs, listing, rename, move, delete or bulk operations. |
| Composer, mentions, slash menu, queue | Add `chat.composer.actions` for dictation, read mode and reviewed draft insertion. Retain mention and slash resolution, attachments and existing agent draft review. | No reading draft text, sending, changing model or persona, altering queued turns or stopping agent work through this API. |
| Message bubbles, selection, code, cards and attachments | Keep `message.actions` and `selection.actions` for sharing. Add `chat.message.controls` for host-rendered native commands in the action row or overflow. Keep card actions, [inline renderers](chat-renderers.md), copy and Open with. | No arbitrary injected footer, transcript subscription, hidden reasoning, prompt actions or code execution. Renderers retain per-thread language and revision grants. |
| Chat side panels, previews, screen sharing, council and agent dialogs | Reuse panel context, sizing, badges, thread image grants and file viewers. Permit opening the plugin's own panel. | Native viewers, screen control, council decisions, [agent dialogs](agent-dialogs.md), approvals and sign-in remain user-operated. |
| Projects, shared projects, IDE, explorer and file viewers | Open Projects, then a user-selected accessible project or file. Offer existing Open with and Send to in file menus. | Recheck membership and dirty editors. Navigation never delivers paths or bytes. Sharing still requires its own review. No terminal or editor automation. |
| Media, albums, lightbox and downloads | Open Media or a host-picked album/item. Expose viewer handoff through existing resource commands. | No background enumeration, download, generation, upload or deletion authority. |
| Automations, jobs, reports | Open Automations or a host-chosen job for inspection. Reports use the settings policy below. | No running, editing, scheduling, disabling or deleting jobs. Keep unsaved job prompts. |
| Help, tours and onboarding | Open Help. Preserve existing tour offers, targets and simulation boundaries. | Refuse during active tours and setup. Never answer onboarding prompts. |
| Settings, plugin configuration, Team and Admin | Offer an attributed link to an approved leaf, initially Voice and Language only. Reuse own-plugin settings entry. Classify every other [config tab](../apps/web/src/routes.ts) explicitly as unavailable in v1, including Reports. | Apply actual route visibility, account mode, operator flags and [protected routes](../packages/nav-dom/src/routes.ts). Never read or edit settings. No admin, grants, credentials, provider setup, security, billing, backup, reset or team management. |
| Own app pages, other apps, embedded views | Keep `pane.navigate`, `window.open`, `apps.open`, typed intents, managed embeds and resource pickers. Allow pinning an own command. | Cross-app data requires the existing exchange. Nested frames inherit no parent authority. Preserve pending plugin routes and missing-app recovery. |
| Split panes, mobile sheets, drawers, dialogs, FABs and floating widgets | Reuse shell layout, window controls, back layers and declared modals. Make new commands reachable by touch and keyboard. | No closing unrelated overlays or forced replacement. Retain Classic-only surfaces where unsupported. |
| Desktop Mode, taskbar, windows and Linux Desktop | Reuse window controls and an explicit Chat-window request on `/desk`. Use a reviewed switch to Classic for supported pages without a Desktop equivalent. | Never drive the window manager via DOM control. No VNC input, switching modes silently, background focus stealing or restoration of grants. |
| Appearance, localization and accessibility | Existing palettes, public tokens and theme events apply to contributions. Host owns labels for native actions, icons, focus, visible attribution and EN/FR copy. | No global CSS, custom script in the shell, icon-only inaccessible controls or impersonation of consent. |

## Contract and execution

### 1. Declare exactly what is needed

Add an optional `permissions.dashboardActions` list and a separate `dashboard.nativeCommands[]` declaration. Use API 1.7.0. Appearance presets took 1.6.0 during integration. Keep existing command target validation and all eight slot meanings. Normalize native declarations into the command registry using a discriminated target. Resolve an ID against one kind only. Validate slot compatibility, duplicate IDs, scope, strict keys, caps and the required permission for each command. Reject global shortcuts for message-bound actions. Keep existing action, tab, modal and endpoint targets intact. Add a native branch to the registry even when the manifest has no ordinary commands. Require `compatibility.minApiVersion` at the new minor or higher for new fields and slots.

This proposed fragment belongs in a manifest with a page server, app tab and compatible minimum version.

```json
{
  "permissions": {
    "dashboardActions": ["open.chat", "chat.dictate", "chat.readMessage"]
  },
  "dashboard": {
    "nativeCommands": [
      { "id": "listen", "action": "chat.readMessage" },
      { "id": "dictate", "action": "chat.dictate" },
      { "id": "show-chat", "action": "open.chat" }
    ],
    "contributions": [
      { "slot": "chat.message.controls", "command": "listen" },
      { "slot": "chat.composer.actions", "command": "dictate" },
      { "slot": "nav.item", "command": "show-chat" }
    ]
  }
}
```

Define separate grants for each `open.<destination>`, `chat.dictate`, `chat.readMessage`, `chat.autoRead` and `chat.insertDraft`. Extend `needsMessageConsent` and permission summaries for additions or wider scopes. Cover local installs, automatic marketplace updates, [stacks](../apps/control/src/plugin-stack-install.ts), dependencies, Team Pack sync and recovery. A managed install can distribute a declaration but cannot consent to a member’s session. Show data recipients, provider usage and cost risk before approval. No implied grants from UI control, messages, microphone, provider, voice or theme access. Capability discovery is advisory. Check the installed declaration on every dispatch.

#### Route each command through an eligible entry point

| Entry point | Eligible native actions | Required context |
| --- | --- | --- |
| Navigation pins, search, shortcuts, Home, tray, dock and page actions | Open a declared destination | Live user activation in the host. Restrict page actions to named eligible pages. Suppress page contributions on settings, protected surfaces and unknown routes. |
| Chat toolbar, header or thread menu | Visit a chosen thread or request temporary auto-read for the active conversation | Live Chat selection for auto-read. A right-clicked inactive thread can only be opened. |
| Composer | Dictate into this draft | The mounted composer and current draft generation |
| Message controls | Read this reply | One eligible visible bubble in the emitting Chat instance |
| Notifications, server commands, synthetic events, background tasks and restored state | None through direct native dispatch | Existing app launches may present a fresh host action to the user. |

Do not give native controls a generic zero-argument `run` callback. Filter [search and bindings](../apps/web/src/plugin-commands.ts) and [notice and custom-event dispatch](../apps/web/src/App.tsx) as well as validating the action at execution. Check a trusted pointer or keyboard event inside the host, then mint a one-use invocation bound to its slot. A frame request always uses the separate reviewed path. Keep navigation pins optional, ordered per account, reversible and removable. Cap visible controls and put overflow in an accessible menu.

### 2. Give the frame a small typed API

Expose optional methods in [plugin-kit](../packages/plugin-kit/src/sdk.ts) and the [injected bridge](../apps/control/src/plugin-frame-bridge.ts). After `await openbot.system.info()`, check `openbot.supports` per method. A method may be absent or temporarily unavailable. The SDK returns bounded receipts and opaque operation handles. The host supplies all identities.

| Proposed call | What happens |
| --- | --- |
| `openbot.navigation.open({destination: "chat", target: "beside"})` | Request the host's destination chooser and normal navigation. Other targets are `current` and destination-specific host choices. |
| `openbot.chat.stt.start()`, `.stop(handle)`, `.cancel(handle)` | Review one take, finish into the bound draft or discard. Return no audio or transcript. |
| `openbot.chat.tts.speak({target: "latestReply"})`, `.stop(handle)` | Resolve and freeze one completed reply before confirmation. The user can instead pick a message through the host. |
| `openbot.chat.tts.setAutoRead(true)` | Request a visible lease for future completed replies in this conversation. Passing false ends only the caller's lease. |
| `openbot.chat.composer.insert({text})` | Preview bounded plain text and append once to the current draft after review. No submit or draft readback. |

A native slot click binds the live message or composer directly and invokes the same host handler without launching an app or sending it data. A frame has no arbitrary message ID lookup. Use an active thread action panel or an explicit host attachment to one visible Chat instance. A standalone app can request attachment through the Chat picker. The chooser can offer a distinct “Connect Voice Tools to this conversation” step after arrival. Merely opening Chat grants no binding. Keep the attachment in host memory. Do not create a [thread panel URL](../apps/web/src/plugin-panel.ts), set thread headers or populate `openbot.context.thread` for an attachment. Panels already granted thread context retain their existing metadata access. Bind to a specific browser tab, logical pane or window, thread generation and document. Never choose a thread by most recent global activity.

### 3. Authorize once per operation

- Implement one host dispatcher shared by [Classic frames](../apps/web/src/plugin-tabs.tsx), [Desktop transport](../apps/web/src/desktop/use-desktop-frame.ts) and native command clicks. Keep `openbot.ui` separate. The new path never synthesizes DOM events. Accept only enabled first-party shell invocations or authenticated live app documents with an allowed action, installation, revision, account and scope. Reject hidden, detached, passive, nested, suspended or stale issuers.
- Frame requests show a protected host confirmation naming the plugin, action, destination or selected content, effects and any cost. A trusted click on a fully labeled native command can itself authorize simple navigation or one playback. Always confirm microphone capture, auto-read, inserting text, switching context and handing data off. Never take a frame's word for a user gesture. Guard against stacked prompts, active tours, Take control, protected overlays and dirty state.
- Recheck before effects and after asynchronous work. Invalidate on account, selection generation, installation, role, route, document or lease changes. Use one pending review per dashboard, bounded request rates, expiry, single-use IDs and replay rejection. Proposed defaults are a 60-second review, a ten-minute auto-read lease with visible expiry, a 4,000-character insert limit and the existing microphone duration cap. Require a new user action for renewal. Denial and timeout end the request. Stop and cancel remain available during throttling. Clear pending work on revocation and never replay on resume.
- Distinguish refused, accepted, completed and indeterminate outcomes. Examples include `unsupported`, `denied`, `busy`, `stale_context`, `dirty_form`, `unavailable` and `timeout`. Return only caller-owned status. If navigation retires the caller, record completion in the host and send no later reply to its successor. Keep logs free of text, audio, URLs, file paths, tokens and thread IDs.

## Navigation implementation

1. Add a typed destination table beside [routes](../apps/web/src/routes.ts). The initial set is Home, Apps, Help, Chat, Projects, Media, Automations, Voice settings and Language settings. Separate per-destination rights from picker variants. The shell resolves thread, project, file, album, item and job identities from its own picker. Authorize on selection and commit. No caller URL, arbitrary search, redirects, external sites, hash, nested split, history index or force flag.
2. Construct canonical URLs with existing helpers, then round-trip through the loaded route parser. Verify the exact intended view, tab, selection and pane, including plugin path collisions, legacy aliases and missing destinations. Keep existing guardrails on generic UI control. A typed Chat visit does not unlock Chat clicks. A settings visit leaves all content private.
3. Use [App navigation](../apps/web/src/App.tsx), [split state](../apps/web/src/split.ts), [dirty guards](../apps/web/src/nav-guard.ts) and [back layers](../apps/web/src/back-nav.ts). Preserve the other pane, logical identity after swapping, scroll and focus. Confirm replacing a busy pane. Deduplicate same-screen requests. Back closes the top layer first. Forward and reload restore screens without repeating operations. Never expose arbitrary history traversal to plugins.
4. On small screens offer a single-pane transition with explicit return when a split cannot fit. In Desktop Mode focus or create Chat only after user approval, bind the chosen copy through the private channel and obey window limits. Explain unsupported layouts before any mode switch. Preserve dirty windows and caller checkpoints. When only one surface can stay visible, cancel the frame attachment and offer a fresh native command on Chat. Do not carry pending approval or audio authority through a switch. If focusing Chat hides the caller, use the same fallback. A missing host capability yields a user-directed fallback.
5. Report arrival only after the requested page is ready and the intended selection is verified. Handle loading, redirects, deleted targets, denied discard, offline state and a user navigating elsewhere while waiting. Do not expose unrelated route changes, history contents or protected page state.

## Voice and composer implementation

Extract a per-Chat controller from [recording](../apps/web/src/Workspace.tsx#L2289) and [playback](../apps/web/src/Workspace.tsx#L4996). Register and dispose it with the Chat instance. Native UI and plugin requests share availability rules, provider selection, visible playback state and Stop controls.

- **Provider approval** must cover the effective recipient, model, destination, account or Team scope, plugin revision where applicable, data category and possible cost. Have control resolve [selected services](../apps/control/src/plugin-providers.ts) and built-in or managed configuration before review. Bind a short-lived opaque authorization to that snapshot, the caller and operation. Keep it in the shell. Revalidate in [control](../apps/control/src/server.ts) before accepting streaming audio, batch transcription including fallback, and each speech request. Check the same binding again before playback or draft insertion. Reject provider changes and stale grants without silent rerouting. Preserve ordinary native request behavior. A plugin that separately supplies the selected speech service may receive that input in its provider role. Only the requesting frame gets a status-only receipt.
- **Dictation** starts from a protected user gesture, with browser permission and a visible timer. Use existing duration limits, streaming and batch fallback. Track requesting, recording, transcribing and terminal states. Stop finalizes once. Cancel discards. Stop during pending permission cancels and stops late tracks. Prevent competing native recording, live voice and plugin capture using a shared host coordinator. Deny on conflict. Never silently interrupt another owner.
- **Draft safety** binds the take to one draft generation. If text changed while recording, offer a fresh review to append or discard. Never overwrite edits, append to another draft or submit automatically. Reject stale results after send, thread switch, unmount, disable or account change. Clean up tracks, sockets, timers, requests and object URLs even after cancellation or error.
- **Playback** uses the visible, completed assistant text and existing speakable-text conversion. The [bubble projection](../apps/web/src/chat-view.ts#L1290) can merge bursts or project job output as an assistant. Carry ordered source IDs, original roles, completion and content versions through projection. Freeze the eligible visible text and these identities on selection. Recheck at dispatch and playback. Skip mixed roles, job projections, partial or unidentified replies, protected prompts and hidden parts. If a burst grows during review, require a fresh selection. Handle provider failure, audio autoplay refusal and a user pressing Stop. A plugin handle cannot interrupt native playback or a different caller.
- **Automatic reading** starts at a completion watermark after approval. Deduplicate manual, native and plugin playback requests in flight by thread generation and source IDs. Record completed source IDs so re-grouping bubbles or overlapping auto-read paths cannot repeat speech. Keep deliberate manual replay available. Speak each new eligible reply once. Do not replay history, change the saved global preference or double-play when native auto-read is active. End on manual stop, revoked authority, hiding the source, navigation, thread change or expiry. Keep the user's own preference intact.
- **End-to-end example** opens Chat beside Voice Tools, selects a thread, requests one take, appends the transcript and lets the user send. The user can invoke Read on the reply or authorize auto-read for this thread. The requesting frame receives status only through this contract. Existing message grants and reviewed sharing remain independent.

## Delivery and acceptance

| Stage | Work and release gate |
| --- | --- |
| 0. Baseline | Inventory all route variants, config tabs, commands, slots, SDK methods, feature flags and Classic, mobile, Desktop and simulator capabilities. Add exhaustive classification tests that fail on new unclassified routes and slots. Exercise the existing sharing and blocked Chat action tests first. |
| 1. Contracts | Update [manifest validation](../packages/plugin-kit/src/manifest.ts), shell types, SDK, schema, strict field lists, compatibility checks, install consent and marketplace review together. Reject undeclared and overbroad requests, preserve old manifest bytes and test local, pack, update and rollback paths. Add simulator fixtures. |
| 2. Host and navigation | Wire the dispatcher, confirmations and lifecycle. Start with Home, Help and Chat in Classic, including split and mobile. Prove denial, cancellation, dirty forms, Back and restoration. Gate unsupported clients individually. |
| 3. Voice pilot | Implement the three example commands and frame methods for single-take STT and single-message TTS. Ship an opt-in Voice Tools example with simulated providers. Add draft insertion and temporary auto-read after Stop, deduplication and revocation pass. |
| 4. Remaining surfaces | Implement the rest of the inventory, page actions, pins, resource pickers and Desktop parity. Test with two copies of a plugin, minimized windows, lost ports, small screens and the switch to Classic. Document permanent exclusions. |
| 5. Release | Publish author docs, schema, CLI checks, simulator, examples, marketplace disclosures and desktop creator guidance. Enable per-capability only after the integrated checks pass. |

Run suites separately with Bun 1.5.0. Extend plugin-kit manifest, shell, SDK and schema tests, control frame-bridge and permission tests, marketplace review and pack tests, web command, handoff, route, split, back, UI-control, voice, Desktop and frame tests, then plugin-dev and CLI checks. Run workspace type checks and the docs build. Use the existing [media loopback](../scripts/verify-plugin-media.cjs) and [Desktop verifier](../scripts/verify-desktop.cjs) plus a new browser scenario for the full example.

The independent plan review identified four cases to make release gates.

| Regression scenario | Required assertion |
| --- | --- |
| Provider or model changes after consent, during streaming or before fallback | Cancel the operation. Zero bytes go to a newly selected destination. Require fresh review. |
| Native-only manifest, search, shortcut, custom event, notice, forged click | Correct commands appear even without ordinary commands. No off-context request reaches voice, draft or navigation handlers. |
| A reply merges, a cron projection appears or auto-read overlaps manual playback | No mixed or stale text is spoken. At most one automatic playback per eligible source. |
| Mobile navigation, Desktop focus transition, pane replacement or lost frame | Retire the old attachment. No callback to the successor and no new thread metadata. Native controls still work from a fresh gesture. |

Require positive and refused cases for every operation. Include a forged frame, A → B → A thread switch, duplicate request, browser denial, late microphone grant, failed stream fallback, stale TTS fetch, replay on reload, uninstall during review, two copies racing, wrong role and hidden content. Test keyboard, touch, screen readers, French and English, narrow layouts and real microphone permission on supported mobile browsers. Simulated runs must not spend credits.

Deploy marketplace readers and reviewer first, then control, dashboard, plugin-kit, CLI, schema and rebuilt desktop seed together. Keep new methods disabled until the matching host and bridge negotiate them. Keep the published React runtime immutable. Plan for no migration by using existing manifest storage, local pin preferences and ephemeral grants. Verify storage compatibility before rollout. To roll back, disable new actions, cancel grants and active media, remove new commands from resolution and retain old readers until incompatible plugins are paused or downgraded. No release, deployment or permission change is part of this plan.
