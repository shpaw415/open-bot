# Individual first login (2026-12-16)

New invite registrations and the bootstrap administrator enter setup after required credential changes. Existing accounts can reopen `/setup` from Config. The original administrator can resume an unfinished legacy installation. Progress, skips, voice mode and guide are account-specific (`setup_state:<userId>`); no schema migration is needed.

Choose a personality, then French or English, then preview the two named voices before starting the welcome. The selected identity and language guide ordinary dashboard conversations and tour questions. An explicit specialist persona takes precedence. Live speech depends on provider configuration. The voice step indicates the matching xAI voice.

The optional name and six optional answers stay in the current wizard until explicitly saved to personal OpenViking at the Memory step. A model test may also use the nickname. Refreshing loses unsaved answers. `PUT /api/setup/profile` writes the signed-in user's `memories/preferences/open-bot-setup.md`, replacing that single document on subsequent saves. The user can review, retry or proceed without saving. The suggestions screen uses local answers to rank shortcuts. The final screen offers the selected shortcut, guided tours, or chat/exploration.

Team members inherit shared services. Only admins see the instance language and team-mode steps. The new recordings and their caption data are packaged from `auditions/first-login/`; existing cues come from `apps/web/public/narration/`. Run `bun scripts/verify-setup-narration.ts` for the bilingual browser walk-through. Deploy the control plane and web bundle together.

## Historical design — « Laya » (2026-12-14, superseded)

A guided, cinematic first setup for a freshly created open-bot instance. One full-screen
experience: black stage, the chatbox orb breathing in the center over slow wavy dot clouds,
Laya welcoming the user by voice, then three questions sliding in — chat provider, voice
mode, OpenViking. The admin leaves with a working instance and Laya has a face.

## Where it hooks in

- Gate in `App.tsx` right after the login gate (`if (!me) return <Login/>`): when
  `me.setup.required && me.role === "admin"`, render `Setup.tsx` full-bleed instead of the
  shell. Everything else (members, team mode, cron, plugins) is untouched.
- URL screen `/setup` (`view: "setup"` in `routes.ts`); reopenable later from
  Config → Services IA (« Relancer la configuration ») and via `?setup=1` on `/`.
- State lives in `app_settings` via `db.getSetting/setSetting` (`setup_state` JSON:
  `{completedAt, voiceMode: "laya"|"browser"|"off", skipped[], layaSessionId}`) — **no DB
  migration**. `GET /api/me` carries `setup: {required, voiceMode}`; `GET /api/setup`
  returns the full state.

## Existing-instance backfill (never surprise anyone)

First read of `setup_state` when the key is absent: if the instance already has ≥1 working
chat provider (non-empty `connectedModels`) → silently mark `completedAt` (flag only, no
wizard ever shown). Only genuinely brand-new instances see the wizard. Team mode: wizard is
admin-only; when `team_config` already carries a chat provider, step 1 prefills and shows
« déjà configuré par l'équipe ».

## The experience, screen by screen

0. **Welcome stage** — pure black. Dot clouds drift in the background (3 layers, parallax
   wave). The orb (a `LayaOrb` variant of `AgentOrb`, ~160px, indigo→violet) breathes with a
   traveling sine wave — the working animation, silent. Caption: « Bienvenue » + a single
   button **« Commencer »**. Browsers refuse autoplay without a gesture: the click starts
   the audio. On click: calm chime + the pre-baked welcome voice plays, subtitle line by
   line (Laya's words are always subtitled — voice is a layer, never the only channel).
   Laya's welcome script (verbatim request):
   > "Hello master, today is a great day, we will now configure the open-bot experience
   > with me… Hello, my name is Laya, I am your assistant for that great journey before
   > us! Let's start!"
   Plus a polished FR twin (default language is `fr`); wording locked with the user before
   the audio is generated.
1. **Chat provider (the anchor step)** — Laya explains why first: everything after this
   (her help included) runs on this model. Fancy slide+fade question card:
   « Quelle IA veux-tu utiliser pour discuter avec moi ? ». Provider pills from the same
   catalogs the Providers/Keys pages use (API-key providers + OAuth/CLI subscriptions).
   - API-key path: key field **in a form input, never spoken or typed into the chat**
     (STT of a key is error-prone and the chat is a model conversation).
   - OAuth/CLI path (OpenAI OAuth, Claude Code, Antigravity…): Laya opens the Providers
     login terminal flow (existing `spawnCliLogin` TTY) in a slide-in panel; the human
     completes the sign-in, Laya polls `GET /api/models` and announces when a model
     appears — her lines switch from the pre-baked asset to **live TTS** here.
   - « Passer » exists but warns: without a model, Laya goes silent for the rest
     (she becomes text-only) and steps 2–3 lose their assisted mode.
2. **Voice mode** — three choices: **Voix Laya** (TTS+STT providers configured via the
   provider-aware voice catalog, reusing `GET/PUT /api/voice`), **Voix du navigateur**
   (`speechSynthesis` + `SpeechRecognition`, zero config, Chrome-first), **Texte seulement**
   (opt-out). Choice stored in `setup_state.voiceMode` and mirrored to the voice config;
   Config → Voix remains the later editor. All wizard input accepts mic hold-to-speak →
   `POST /api/stt` (or browser STT in browser-voice mode).
3. **OpenViking (assisted)** — the wizard form embeds the Viking fields (VikingModels
   shape) beside a Laya chat panel. Laya's session is a hidden `worker:setup-laya` thread
   created lazily by the control plane; her system prompt scopes her to setup topics,
   short spoken-style replies, and read-only diagnostics (she may `curl` an endpoint from
   the desktop to prove reachability, read `/api/viking` state — she never writes
   provider config; every write goes through the form's session-auth `PUT /api/viking`,
   clicked by the admin). Team-mode hosts skip this step (overlay owns it) with a note.

Finale: confetti-free — the orb settles to `idle`, one last Laya line (« C'est prêt, maître.
Je veille. »), then fades into the normal dashboard. `POST /api/setup/complete` stamps
`completedAt` and emits nothing else.

### Optional cards (locked with the user: full scope, all skippable)

After the three core steps, skippable bonus cards reuse the existing forms unchanged:

4. **Langue** — `PUT /api/language` (fr/en); Laya's lines switch with it.
5. **Mode d'application** — personal vs team (Admin page decision surfaced early; team
   mode points at the shared-keyset import instead of per-user keys).
6. **Médias (image/vidéo/3D)** — the provider-aware `MediaProviderForm` catalogs in wizard
   styling; each kind independently skippable.
7. **Clés du coffre** — merged Keys-tab catalog (custom provider keys + plugin slugs), so
   the instance leaves the wizard fully provisioned.

Each card remembers its skip in `setup_state.skipped[]`; reopening the wizard later
(Config button) lands on the first incomplete step, not stage 0.

## Motion & sound rules

- All animation respects `prefers-reduced-motion` (repo convention): dot clouds static,
  wave cut, transitions become fades ≤120ms.
- Slide+fade entrance for question cards: translateY(24px)→0 + opacity, 320ms
  cubic-bezier(.22,1,.36,1), one card at a time; answer → card exits, next slides in.
- Audio only ever starts from a user gesture (autoplay policy). Volume calm; mute toggle
  pinned top-right; subtitles always shown.
- Background dot clouds: 3 fixed layers, `radial-gradient` dot tiles under a radial
  mask, independent slow `translate`/`opacity` keyframes (30–60s loops) — GPU-cheap,
  no canvas.

## Laya voice pipeline

- The very first words can't depend on a configured TTS (chicken-and-egg): ship a
  **pre-baked welcome audio** (`apps/web/public/laya/welcome-{fr,en}.mp3`, generated once
  with the chosen voice) for stage 0 only. Everything after is live `POST /api/tts` with
  the configured voice (provider-aware catalog), or the browser voice fallback.
- STT before any voice config: browser `SpeechRecognition` when available, otherwise the
  composer is text (never a dead mic button — it hides instead).

## API surface (control, `apps/control/src/setup.ts`)

- `GET /api/setup` — full state (session-cookie; also folded into `/api/me` as
  `setup.required`).
- `PUT /api/setup/state` — partial updates (`voiceMode`, `skipped[]`) during the flow.
- `POST /api/setup/laya` — `{text}` prompt → Laya's reply via the hidden
  `worker:setup-laya` session (`createSession` + `prompt_async` path reused from cron);
  lazily created, deleted with the instance reset. Agent-token free: the wizard is
  cookie-only, the desktop agent never drives setup.
- `POST /api/setup/complete` — stamps the flag.
- Writes to providers/voice/viking reuse the **existing** session routes verbatim
  (`PUT /api/keys`, `PUT /api/voice`, `PUT /api/viking`, `/api/providers/*` login) — the
  wizard is a front door, not a parallel config surface.

## Tests

- Control: `setup.test.ts` (state machine, backfill silent-complete on a configured
  instance, admin-only gating, laya session lifecycle through the real listener, complete
  stamp, team-mode prefills/skips).
- Web: `setup-wizard.render.test.tsx` (stage sequence, slide/fade classes, opt-out
  persistence, key-field-never-in-chat invariant, reduced-motion, mute, subtitling,
  `?setup=1` reopen), gating in the shell test.
- Optional: `scripts/verify-setup-wizard.ts` headless-Chrome pass over a dev instance.

## Verification during the build (what the user asked to see)

Mock first (this spec's companion HTML), then on the dev instance: per-step screenshots
via the preview tab, plus one full-flow screen recording (start → welcome audio → provider
→ voice → Viking → finale) delivered in the final reply. Audio in screenshots is implied
by the subtitle lines; the recording carries the real chime + voice.

## Rollout

Control + web → `bun run update`. No DB migration, no desktop image change, no seed
change — existing desktops are untouched; only fresh instances meet Laya. Ship order:
mock approval → audio asset generation (voice locked with the user) → implementation →
screenshots/video → deploy.

## Locked decisions (2026-12-14)

1. **Pre-baked welcome audio** — mp3 assets shipped with the web build; no TTS dependency
   at first launch.
2. **Polished + translated script** — Laya's lines are lightly polished and fully
   translated (fr/en, keyed off the instance language); the requested wording's meaning
   and spirit are preserved.
3. **Full wizard scope** — the three core steps plus skippable bonus cards: language,
   application mode, media providers, vault keys.
4. **Relaunchable, never imposed** — auto-appears only to the admin of a genuinely new
   provider-less instance; any admin can relaunch it later from Config → Services IA
   (« Relancer la configuration ») or `?setup=1`, landing on the first incomplete step.
