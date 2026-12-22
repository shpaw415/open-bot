<div align="center">

<img src="assets/hero.webp" alt="The open-bot robot at its workstation" width="100%">

# open-bot

**The WordPress of the AI workstation.**

open-bot is a self-hosted AI assistant with its own Linux desktop. Ask it to
use a website, work with files or run a task on a schedule. Watch its screen
from your browser, take over when you need to, then hand it back.

[Quick start](#quick-start) · [Why open-bot?](#why-open-bot) · [Plugins](#plugins) · [Documentation](https://docs.open-bot.app) · [Marketplace](https://market.open-bot.app)

</div>

## From a conversation to a weekly report

<p align="center">
  <img src="assets/demos/workflow-loop.svg" alt="Three-step loop: ask in chat, save the corrected rule as a reusable skill, and wake the desktop on a schedule" width="900">
</p>

Put two dated price lists in `~/workspace/supplier-lists/` on the bot's desktop and ask:

> Compare the two CSVs in `~/workspace/supplier-lists/` by product code. Show
> me which prices went up by more than 5% and give me a CSV with the old price,
> new price and percentage change.

Review the report. If the first pass compares a case of 12
with a case of 24, explain the rule once:

> Compare the price per unit. Flag anything with a missing pack size for me
> to check. Save the corrected procedure as a skill called `price-check`.

Now you can drop each new list into the same folder and schedule the comparison:

> Every Monday at 13:00 UTC, use `price-check` on the two newest dated CSVs in
> `~/workspace/supplier-lists/`. Post the report even if nothing changed.

The **skill** holds the instructions. The **automation** wakes the desktop and
runs them, even when your browser is closed. Open the job's thread from
**Automations** to see past reports or ask about a specific price change.

<p align="center">
  <img src="assets/screenshots/desktop.webp" alt="Linux desktop with a browser and terminal, alongside the mobile app launcher and a plugin dashboard" width="900">
</p>

## Quick start

Run the quick installer on your **Docker host** (`amd64` or `arm64`, 2+ CPU
cores, 4+ GB RAM recommended, ~6–8 GB free disk for the first image build).
You'll need Git and a running Docker daemon with Compose v2 (Docker Engine on
Linux, or Docker Desktop with Linux containers on macOS and Windows); the
installer checks for [Bun](https://bun.sh) and installs it automatically if
missing, clones `open-bot` into `~/open-bot`, and launches the setup wizard.

**Linux / macOS:**

```sh
curl -fsSL https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.sh | bash
```

**Windows (PowerShell):**

```powershell
irm https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.ps1 | iex
```

Prefer to clone and run manually?

```sh
git clone https://github.com/shpaw415/open-bot.git
cd open-bot
bun run setup
```

- **Local quick start (default):** press Enter once to accept
  `http://127.0.0.1:8787` (or the next free local port if `8787` is taken) and
  start immediately — no extra prompts. The wizard builds the images (~3–8
  minutes on first run), waits for the dashboard to respond, and prints your
  generated `admin@localhost` password.
- **Custom / HTTPS server:** choose option `2` (or re-run
  `bun run setup -- --custom` anytime) to set a reverse-proxy **Public URL**
  (e.g. `https://bot.example.com`, which enables Secure-only cookies
  automatically), connect a plugin marketplace, add a GitHub token, or edit
  advanced options. For HTTPS behind a reverse proxy, forward to
  `http://127.0.0.1:8787`, preserve `Host`, set `X-Forwarded-Proto: https`, and
  enable WebSockets.

<details>
<summary><strong>Zero-prompt install, installer flags, wizard settings, and manual startup</strong></summary>

Inspect [scripts/install.sh](scripts/install.sh) or
[scripts/install.ps1](scripts/install.ps1) before running. For a completely
zero-prompt local install:

```sh
# Linux / macOS
curl -fsSL https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.sh | OPEN_BOT_QUICK=1 bash
```

```powershell
# Windows (PowerShell)
$env:OPEN_BOT_QUICK="1"; irm https://raw.githubusercontent.com/shpaw415/open-bot/main/scripts/install.ps1 | iex
```

Supported environment variables (and direct script flags):

- `OPEN_BOT_DIR` (`--dir` / `-Dir`): custom install folder (default `~/open-bot`)
- `OPEN_BOT_QUICK=1` (`--quick` / `-Quick`): zero-prompt local start (also honored by `bun run setup`)
- `OPEN_BOT_NO_SETUP=1` (`--no-setup` / `-NoSetup`): clone and check prerequisites only
- `OPEN_BOT_NO_BUN_INSTALL=1` (`--no-bun-install` / `-NoBunInstall`): fail instead of installing Bun

In **Custom** mode (`bun run setup -- --custom`), the wizard walks through
every setting `deploy/compose.yml` consumes with opt-in sections:

- **Address:** publish IPv4 address (default `127.0.0.1`; `0.0.0.0` or a LAN
  IP for remote access), port (`8787`), and optional `OPEN_BOT_PUBLIC_URL`
  (the HTTPS origin users open).
- **Marketplace (opt-in):** URL and instance token for the plugin catalogue,
  security reviews, and paid installs (local plugin installs work without it).
- **GitHub (opt-in):** token for desktop agents' `gh`/`git` identity, and the
  `owner/repo` plugin issues file to.
- **Advanced (opt-in):** optional **Pages origin** serving plugin app-tab
  frames, JSON prompts for plugin desktop runtimes and reviewed sign-in form
  adapters, and **Secure-only session cookies** (`COOKIE_SECURE`, derived
  automatically from the Public URL).

Re-running `bun run setup` is safe: you can keep your saved settings in one
step or edit them (type `-` to clear a saved value), and hand-added
`deploy/.env` lines survive.

If you decline the wizard's bring-up prompt in Custom mode (after it has
written `deploy/.env` and `config/ai.ts`), start the stack manually from the
repository root:

```sh
bun install
bun run images
docker pull ghcr.io/volcengine/openviking:latest
docker compose --env-file deploy/.env -f deploy/compose.yml up --build -d
```

</details>

<details>
<summary><strong>Reverse-proxy recipes (Caddy &amp; Nginx)</strong></summary>

Set **Public URL** to `https://bot.example.com` in `bun run setup -- --custom`
(so Secure-only cookies are enabled automatically), keep `PUBLISH_HOST=127.0.0.1`
and `PUBLISH_PORT=8787`, then use one of these configs:

**Caddy** (automatic TLS + WebSockets + `Host`/`X-Forwarded-Proto` out of the box):

```caddyfile
bot.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

**Nginx:**

```nginx
server {
    listen 443 ssl http2;
    server_name bot.example.com;

    # ssl_certificate / ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;
    }
}
```

</details>

### First sign-in and setup

1. **Sign in as `admin@localhost`.** On an empty database, the server generates
   a random password. When the setup wizard brings the stack up, it reads this
   password from the startup logs and prints it — sign in with what it shows
   and change the password at first login. If you started the stack manually,
   find the generated password with:

   ```sh
   # Linux / macOS
   docker logs open-bot 2>&1 | grep "bootstrap admin"
   ```

   ```powershell
   # Windows (PowerShell)
   docker logs open-bot 2>&1 | Select-String "bootstrap admin"
   ```

2. **Set up memory** in `/config/memory`. Choose an embedding model for search
   and a vision-language model for OpenViking. See the
   [Cloudflare Workers AI walkthrough](docs/openviking-setup.md) for one configuration.
3. **Connect a chat provider** in `/config/providers`, then open a thread and
   pick a model. To try the desktop, ask: *“Open the Bun website in your
   browser and send me a screenshot.”*

## Why open-bot?

Most AI tools make you choose between a chat box, a brittle scraper, or a
cloud-hosted workflow canvas. open-bot gives each user a **stateful Linux
workstation** you host yourself:

| Approach | Stateful browser &amp; desktop | Live human takeover (2FA / sign-in) | Self-hosted data &amp; model choice | Plugins ship agent tools + user UI |
| --- | --- | --- | --- | --- |
| **open-bot** | Yes (per-user Linux container + volumes) | Yes (watch &amp; take control via noVNC) | Yes (Docker host, any provider) | Yes (`open-bot.plugin.json`) |
| Coding-only CLI agents | Terminal &amp; repo only | No | Varies | No dashboard UI |
| Cloud browser agents | Ephemeral cloud sessions | Limited | Hosted by vendor | No |
| Workflow builders (n8n / Zapier) | API nodes only | No | Partial | Separate UI required |

## Inside the workstation

| Feature | What you can do |
| --- | --- |
| [Thread screens](https://docs.open-bot.app/docs/desktop) | Watch the browser or a native Linux app alongside chat. Take control to sign in, then let the assistant continue on the same screen. |
| [Projects and previews](https://docs.open-bot.app/docs/thread-preview) | Mention a project with `@projects`, inspect files in the editor or open a live web preview beside the conversation. |
| [Memory](https://docs.open-bot.app/docs/openviking) | Keep preferences, project references, learned experiences and custom skills available across conversations. |
| Models and personas | Choose a model per thread. Give each persona its own instructions and select the skills and MCP servers it can use. |
| [Councils](https://docs.open-bot.app/docs/councils) | Split a job among agents with different roles and models. Follow each transcript live while the coordinating assistant gathers the results. |
| [Voice](https://docs.open-bot.app/docs/voice) and [media](https://docs.open-bot.app/docs/media-vault) | Dictate a request, listen to a reply or use configured providers to create images, videos and 3D models. Revisit them in the thread's album. |
| Guided tours and companion | Learn the workspace and installed plugins with interactive walkthroughs (**Help → Guided Tours**) and an optional live voice companion. |
| [Team mode](https://docs.open-bot.app/docs/team) | Manage shared model settings, usage quotas and desktop resource limits while each person keeps their own files and memory. |
| [Sandbox threads](https://docs.open-bot.app/docs/sandbox) | Run a task in a disposable container with a chosen set of tools, network access and time limits. Export the files you want to keep. |
| Account security and vault | Protect sign-in with opt-in two-factor authentication (TOTP authenticator codes, WebAuthn passkeys and recovery codes) and keep API/Git credentials in the protected secret vault (`ob-secret`). |

## Teach Mode

<p align="center">
  <img src="assets/demos/desktop-takeover.webp" alt="Real open-bot workspace: thread screen beside chat, taking control for 2FA sign-in with the agent paused, and drafting a reusable skill with {{folder}} inputs in Teach Mode" width="900">
</p>

Use the timer button **Turn into automation** below an assistant reply, or
open the thread's desktop, take control and select **Teach**. Capture up to
eight steps as screenshots manually or after clicks, and explain your choices
in notes or with **Narrate**. Screenshots include everything visible on the desktop.
Recording voice sends audio to your configured transcription provider. Review
the text and remove sensitive images before selecting **Draft workflow**.

Edit the steps, mark inputs like `{{folder}}`, then try **Simulate** with a
second example. Drafts and simulations use a native OpenCode model with tools
disabled; images require vision support. You can also write the steps manually.

- **Save as new skill** keeps a reusable template in Skills. **Assist** starts
  a live conversation with the filled-in instructions.
- **Supervised** requests approval before each scheduled run. **Autonomous**
  starts without that approval. Schedules use UTC and keep a separate copy of
  the filled-in procedure. Edit or pause it in **Automations**.
- **Export as a plugin** downloads a validated manifest with the skill and an
  optional thread event trigger. Review it for personal details before sharing.

## Plugins

A skill tells the assistant how to do a job. A plugin can give it new tools
and give **you** an interface for the same job. For example, the
[Stock Dashboard](examples/stock-dashboard) lets you edit inventory in **Apps**,
mention an item in chat and open a **Notes** panel that follows the current
conversation. Notes sync across tabs through the plugin's SQLite database.

Plugins can also add skills, personas, scheduled jobs, webhooks and MCP tools.
Browse the [marketplace](https://market.open-bot.app) or ask the built-in
**Open-bot Plugin Creator** to build a private plugin. Local installs work
without publishing. Marketplace releases go through automated security and
privacy reviews.

<p align="center">
  <img src="assets/demos/plugin-dashboard.webp" alt="Real open-bot Applications view running the Stock Dashboard example plugin: the Stock inventory app tab and the native Summary stat card and table tab" width="900">
</p>

<details>
<summary><strong>Build a plugin: manifest and local install</strong></summary>

Each plugin has an [open-bot.plugin.json](examples/stock-dashboard/open-bot.plugin.json)
manifest. This smaller example shows how a dashboard card reads `count` from
a Bun server at `server/server.ts`. The server supplies the data; open-bot
renders the card and refreshes it every ten seconds.

```jsonc
{
  "id": "stock-summary",
  "name": "Stock Summary",
  "version": "1.0.0",
  "description": "Show the current stock count in Apps.",
  "author": "you",
  "repo": "you/open-bot-stock-summary",
  "category": "utilities",
  "files": [{ "name": "server.ts", "source": "server/server.ts" }],
  "dashboard": { "pages": { "entry": "server.ts" },
    "tabs": [{
      "id": "summary",
      "title": "Summary",
      "kind": "page",
      "dataUrl": "/api/summary",
      "pollSeconds": 10,
      "cards": [{ "kind": "stat", "label": "Items in stock", "value": "$.count" }]
    }]
  }
}
```

To try the **complete example**, run these commands in a terminal **inside
the bot's desktop**, from a checkout of this repository there:

```sh
ob-plugin validate examples/stock-dashboard
ob-plugin install --path examples/stock-dashboard
```

Open **Apps → Stock Dashboard**, add an item in **Stock**, then check **Summary**.
Two app tabs in split view can also exchange data with user approval. See
[the plugin guide](https://docs.open-bot.app/docs/plugins) for intent discovery,
supported formats and examples.

To start your own plugin, run `ob-plugin new my-plugin`. It creates
`~/plugins-create/my-plugin` with a React dashboard and a starter manifest for plugin API 1.5.0.
For plain TypeScript use `ob-plugin new my-plugin --template plain`.

[Plugin guide](https://docs.open-bot.app/docs/plugins) · [CLI reference](https://docs.open-bot.app/docs/ob-plugin) · [Publishing](https://docs.open-bot.app/docs/marketplace)

</details>

## How it works

The browser connects to a Bun control plane that serves the dashboard, stores
accounts and schedules in SQLite, and starts each user's containers through
the host Docker socket.

<p align="center">
  <img src="assets/architecture.svg" alt="The control plane connects the dashboard to each user's desktop and OpenViking memory on one Docker host" width="800">
</p>

Each user gets a Linux desktop running OpenCode, a noVNC service for screen
access and an OpenViking memory service. **Threads have separate screens but
share that user's filesystem.** Docker volumes keep the workspace, browser
profiles and memory across restarts.

You host the workstation and choose the models. If you connect a cloud
provider, it processes the requests sent to it, including any files or
context included in those requests.

[Architecture](https://docs.open-bot.app/docs/architecture) · [Configuration](https://docs.open-bot.app/docs/configuration) · [Security watchdog](https://docs.open-bot.app/docs/watchdog) · [Security policy](SECURITY.md)

## Updating

From the repository on the Docker host:

```sh
git pull --ff-only
bun install
bun run update
```

The updater rebuilds the images, brings up the control plane and restarts
idle desktops. It keeps the volumes and skips busy desktops by default. A
control plane that is running and healthy on the built image and
configuration is kept, and so is a desktop already on the built images and
created by the running control plane, so a repeated update with nothing
changed costs seconds. Restart skipped desktops once their work finishes to
pick up the new image, or pass `bun run update -- --force` to recreate the
control plane and restart busy desktops as well. Use
`bun run update -- --pull-viking` to refresh OpenViking; a desktop whose
viking sidecar would then change is restarted.

### Versioned updates

After installing v0.1.0 or later from the host, open **Admin → Updates**.
The control plane checks GitHub's latest stable release on demand (cached
for one hour). Review the notes, save work and confirm the restart. Only
admins can start an update. The standard Docker Compose installation with
settings in `deploy/.env` is required. Keep the host deployment directory
in place and don't run host builds during an update.

`open-bot-update` runs independently of the dashboard. It checks the archive
against GitHub's SHA-256 digest, builds locally and replaces the control
plane using the existing Compose project and volumes. Follow the stages in
Admin or use `docker logs -f open-bot-update` while it runs. A failed health
check triggers an attempt to restore the previous control image, not the
database or desktop images. Back up before updating. The host source tree
doesn't change: sync it to the installed tag before rebuilding manually.

## Development

Requires [Bun](https://bun.sh) and Docker (for integration/container workflows):

```sh
bun install
bun run dev          # build dashboard + start control plane in watch mode
bun run dev:web      # Vite dev server for the dashboard UI
bun run dev:doc      # local documentation site (apps/doc)
bun test             # run unit & integration tests
bun run typecheck    # typecheck all workspace apps and packages
bun run check        # Biome lint & format check (--write)
bun run gen:agents   # regenerate seed AGENTS.md skills index
```

## Maintainers

Bump the root `package.json` version on `main` to publish `vX.Y.Z` with
`open-bot.tar.gz`. Add `release-notes/vX.Y.Z.md` or let GitHub generate notes.
Hyphenated versions are prereleases. Run **Open-bot release** manually on
`main` to retry; published versions are skipped.
