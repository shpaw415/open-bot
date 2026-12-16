# Guided Tours / Visites guidées

Product decisions, 2026-12-14. Requirements, not a shipped API. One player serves Open-bot, installed plugins, organization onboarding and agent suggestions.

## First visit and replay (14–18, 32, 34–39)

On the final setup screen, Laya offers new users a short, optional introduction. Existing users receive a What's new invitation instead (44, 53). Keep setup and tour completion independent. End Discover Open-bot by pointing to **Help → Guided Tours**: show how to replay, resume, or choose an advanced topic. Give the agent this same path and a direct library action. Never chain advanced lessons automatically.

## Learning modes and help (45–52, 54)

Compatible tours offer three choices:

- **Show me** plays an automatic demonstration. A dedicated plugin simulation API supplies temporary example data, isolated from live records and discarded on exit.
- **Guide me** waits for Next or the user's action. Steps can override pacing: showcases advance after narration by default; tutorials wait. Muted showcases use a reading timer.
- **Let me explore** allows free navigation with contextual explanations.

A small Laya orb stays in the explanation card and animates with narration. Asking a question by text or voice pauses playback. Resume returns to the same step without repeating an action.

Search titles, descriptions and individual steps, opening the matching step directly. Outside tours, **What is this?** lets users select a registered control without activating it, see its purpose and usage, open related lessons or ask the agent.

Admins see anonymous aggregate completion rates and drop-off counts per step. Keep personal resume records private. Exclude pauses and questions from abandonment counts and suppress small groups that could identify individuals.

Provide a dedicated `ob-tour` CLI and agent skill: `list`, `search`, `targets`, `validate`, `create`, `offer` and `highlight`. Use the same permission-filtered catalog and validation as the dashboard. Explain how to find and replay advanced lessons.

Proposed six stops: Home → Chat (show a sample request) → Apps (what plugins add) → Automations (preview a recurring task) → Projects (where work lives) → Guided Tours (replay and explore). No installed plugin, existing conversation or paid generation required.

Include all topics. Proposed library grouping:

| Category | Independently launchable lessons |
| --- | --- |
| Getting started | Discover Open-bot; first conversation, attachments, model and effort |
| Agents | Personas, skills and customization; agent teams and councils |
| Workflows | Virtual desktop, browser and takeover; automations; projects, files, editor and previews |
| Creative tools | Media generation: images, video, audio and 3D |
| Plugins | Discovery, installation, settings and use; installed plugins grouped by name |
| Advanced | Advanced overview with chapters for MCP, sandbox threads and advanced configuration; plugin creation; memory and OpenViking; productivity (shortcuts, split screen, queues, mentions) |
| Administration | Team management and configuration for authorized users |
| Organization | Admin-authored onboarding and custom welcome tours |
| What's new | Release-specific Open-bot and plugin showcases |

Surface in-progress and completed tours across categories. Store progress in the Open-bot database by account, provider, tour ID and independent tour version. Use stable step IDs across languages and layouts. Save position on transition; after leaving, resume only from the library. Replay remains available after completion. Plugin upgrades alone do not reset progress. Preferences can disable automatic offers globally; manual launches remain available. Avoid duplicate offers across triggers.

## Player (1–13, 33, 37–43)

- Combine professional cards with animated hand-drawn circles, arrows, underlines, spotlight dimming, pulsing outlines and a demonstration cursor. Allow multiple targets and treatments per step. Keep highlights aligned while scrolling, resizing, switching panes or opening menus.
- Auto-position beside targets; use a bottom sheet on mobile, keeping the target reachable above it. Support both layouts from launch, including alternate mobile targets. Follow the active theme and global English/French selection. Include keyboard controls, Escape, screen-reader announcements, focus restoration and reduced motion.
- Support title, description, Markdown, images/screenshots, GIFs, video, icons, illustrations, copyable code and action buttons. Optional narration uses configured Open-bot TTS, then browser speech synthesis; text remains usable without audio. Stop obsolete audio on step changes, pause or exit.
- Each step chooses Next, timer or interaction; allow normal interaction or restrict to highlighted controls plus player controls. Support click, field filled, page ready, item created and agent reply finished. Match the intended event and context, not an unrelated completion. Branch or skip based on permissions, configuration, device and available features.
- Navigate automatically or guide the user's own navigation. Support pages, tabs/subtabs, menus, drawers, dialogs, plugin apps and internal routes, split screens, conversations, scroll regions and collapsed groups. Respect dirty-form guards. Wait briefly for targets, skip missing optional steps, offer Retry/Skip on required ones. Never treat a skipped action as performed.
- Previous follows the actual branch. Include Next, Skip step, End, Pause/Resume, Restart, progress/count and a selectable table of contents. Pause suspends timers and event advancement. Cancel restores the starting page by default; completion destination is configurable. Navigation never undoes real user work.
- Distinguish demonstration from live practice visibly. Simulate with sample data and presentation-only effects; never submit, install, schedule or invoke a model to simulate an action. Real practice waits for the user's action. Do not replay writes on Previous, Retry or Resume.

## Plugins and agents (19–33)

- Support multiple JSON tours per plugin referenced by `dashboard.tours` and a `window.openbot.tours` API with optional callbacks. Offer at install, first app open, first feature use, update, manual Help or agent suggestion. Automatic triggers invite; accepting starts the tour.
- Use stable `data-ob-tour` names on the dashboard. CSS selectors are local to the owning plugin document only. The dashboard owns navigation and approved integration targets (e.g. that plugin's settings, chat action or mention). A tour can move between shell and embedded app without losing its controls or position.
- Proposed callback model: JSON references named handlers registered inside the plugin frame. Keep functions there. Bind bridge messages to the current frame, pane, run and step; ignore stale replies after reload or cancellation. Send target geometry and completion signals, never field contents. Reacquire targets after navigation. Treat missing callbacks like unavailable targets.
- Plugin Creator generates a tour by default for graphical plugins. Marketplace shows an included-tour badge and lesson list. Keep manifest schema, validator, packaged JSON, local installs, creator guidance and a working reference plugin in sync.
- When both paths are available for a how-to request, chat asks once in the user's language: **Show me how** or **Do it for me**. Wait for the choice before guiding or acting. Honor an explicit preference directly. Guidance leaves the task to the user; execution uses the relevant task skill and its usual approvals for this request only.
- `ob-ask help-mode --session SESSION --title 'Task title' --lang en` (or `fr`) shows two direct choices and Cancel. The server supplies both labels. The answer resumes the original conversation once; cancelling ends the request. For other languages, use a translated `ob-ask choice`.
- For guidance, give manual steps and offer an existing tour first, a personalized walkthrough when needed, or a temporary single annotation for a location question. Only explicitly requested continuations return an outcome to the originating conversation.
- Admins can author organization tours with JSON or agent help initially. Visual editing and automatic navigation recording are deferred.

## Future plugin showcase: the floating voice assistant

Once floating widgets and custom modals are available, bring back the voice agent the user chose during onboarding. The first tap should feel like meeting the same guide again. Match the guide’s voice, language, personality and phrasing in the greeting, sample reply and transcript. Use a simulated exchange with sample data, no microphone required.

1. Start with an unfinished chat draft. Point out the floating orb: even at button size, the plugin draws and animates it with its own HTML, CSS and JavaScript.
2. Invite the user to tap the orb. It turns into a waveform, shows a thinking animation, then pulses as the plugin backend streams a sample reply.
3. Open the transcript in the plugin’s custom modal. Close it and return to the same draft, ready to keep typing.

## Acceptance scenarios

1. A new user declines the welcome offer, later starts from Help, pauses on desktop and resumes on mobile in French. Another account sees independent progress.
2. A user with team restrictions completes the introductory path without inaccessible controls. The final stop opens the categorized library and Advanced is independently replayable.
3. A plugin tour crosses into a scrolled frame, waits for a callback, opens its own settings and returns. A late callback from the previous page cannot advance the new step.
4. Previewing an automation creates no job. Live practice advances on confirmed creation; retrying a missing target does not create another job.
5. A muted or unavailable voice provider never blocks progress. Cancellation during narration or navigation leaves no audio, timers, highlights or input restrictions behind.
6. A normal Show me action produces no follow-up prompt. A tour requesting continuation delivers one outcome only to its originating thread.
