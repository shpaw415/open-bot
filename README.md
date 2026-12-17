<div align="center">

<img src="assets/hero.webp" alt="The open-bot robot at its workstation" width="100%">

# open-bot

**The WordPress of the AI workstation.**

open-bot is a self-hosted AI assistant with its own Linux desktop. Ask it to
use a website, work with files or run a task on a schedule. Watch its screen
from your browser, take over when you need to, then hand it back.

[Quick start](#quick-start) · [Plugins](#plugins) · [Documentation](https://docs.open-bot.app) · [Marketplace](https://market.open-bot.app)

</div>

## From a conversation to a weekly report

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

## Teach Mode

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

## Quick start

Run these commands in an interactive terminal on the **Docker host**. You'll
need Git, [Bun](https://bun.sh), a running Docker daemon and Docker Compose v2.

```sh
git clone https://github.com/shpaw415/open-bot.git
cd open-bot
bun run setup
```

The wizard asks for the publish host and port, then a public URL — the https
origin users open (your domain or reverse-proxy host), written as
`OPEN_BOT_PUBLIC_URL` in `deploy/.env`. Choose `127.0.0.1` as the host and
`8787` as the port; leave the public URL empty for a local trial. It then asks
for every service setting compose consumes: the plugin **marketplace URL and
instance token** (the catalogue, security reviews, and paid installs ride
them — type `-` on both prompts to run without the marketplace), a **GitHub
token** for the desktop agents' gh/git identity, the **GitHub repo** plugin
issues file to, the **Pages origin** serving app-tab frames, two **advanced
JSON prompts** (plugin desktop runtimes and sign-in form adapters; Enter
skips both), and whether session cookies are **Secure-only** (derived from
the public URL: on for https, off for a plain-HTTP trial). It ends with a
review, then a connect tutorial. Values are re-offered on a re-run and
hand-added `deploy/.env` lines survive. Let the wizard write `deploy/.env`,
then answer **no** to the install and start prompt so you can configure
sign-in before the first launch.

### Choose how you'll connect

Append the setting for **one** of these setups to `deploy/.env`:

- **Local trial on this computer:** add `COOKIE_SECURE=0` and open
  `http://127.0.0.1:8787` after startup. Keep this HTTP setup bound to loopback.
- **HTTPS through a reverse proxy:** enter your dashboard origin (e.g.
  `https://bot.example.com`) at the wizard's public URL prompt. Have the proxy
  forward to `http://127.0.0.1:8787`, preserve `Host`, set
  `X-Forwarded-Proto: https` and support WebSockets. Open the HTTPS address
  after startup.

### Start the services and sign in

```sh
bun install
bun run images
docker pull ghcr.io/volcengine/openviking:latest
docker compose --env-file deploy/.env -f deploy/compose.yml up --build -d
docker logs --follow open-bot
```

1. **Sign in as `admin@localhost`.** On an empty database, the server generates
   a random password. When the setup wizard brings the stack up it reads this
   password from the startup logs and prints it — sign in with what it shows
   and change the password at the first login. If you started the services
   yourself, find the `open-bot bootstrap admin` line with
   `docker logs open-bot 2>&1 | grep "bootstrap admin"`, then press `Ctrl+C`
   to stop following the logs.
2. **Set up memory** in `/config/memory`. Choose an embedding model for search
   and a vision-language model for OpenViking. See the
   [Cloudflare Workers AI walkthrough](docs/openviking-setup.md) for one configuration.
3. **Connect a chat provider** in `/config/providers`, then open a thread and
   pick a model. To try the desktop, ask: *“Open the Bun website in your
   browser and send me a screenshot.”*

## Inside the workstation

| Feature | What you can do |
| --- | --- |
| [Thread screens](https://docs.open-bot.app/docs/desktop) | Watch the browser or a native Linux app alongside chat. Take control to sign in, then let the assistant continue on the same screen. |
| [Projects and previews](https://docs.open-bot.app/docs/thread-preview) | Mention a project with `@projects`, inspect files in the editor or open a live web preview beside the conversation. |
| [Memory](https://docs.open-bot.app/docs/openviking) | Keep preferences, project references and custom skills available across conversations. |
| Models and personas | Choose a model per thread. Give each persona its own instructions and select the skills and MCP servers it can use. |
| [Councils](https://docs.open-bot.app/docs/councils) | Split a job among agents with different roles and models. Follow each transcript live while the coordinating assistant gathers the results. |
| [Voice](https://docs.open-bot.app/docs/voice) and [media](https://docs.open-bot.app/docs/media-vault) | Dictate a request, listen to a reply or use configured providers to create images, videos and 3D models. Revisit them in the thread's album. |
| [Team mode](https://docs.open-bot.app/docs/team) | Manage shared model settings, usage quotas and desktop resource limits while each person keeps their own files and memory. |
| [Sandbox threads](https://docs.open-bot.app/docs/sandbox) | Run a task in a disposable container with a chosen set of tools, network access and time limits. Export the files you want to keep. |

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
To start your own plugin, run `ob-plugin new my-plugin`. It creates
`~/plugins-create/my-plugin` with a starter manifest and schema.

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

[Architecture](https://docs.open-bot.app/docs/architecture) · [Configuration](https://docs.open-bot.app/docs/configuration) · [Security watchdog](https://docs.open-bot.app/docs/watchdog)

## Updating

From the repository on the Docker host:

```sh
git pull --ff-only
bun install
bun run update
```

The updater rebuilds the images, brings up the control plane and restarts
idle desktops. It keeps the volumes and skips busy desktops by default.
Restart skipped desktops once their work finishes to pick up the new image.
Use `bun run update -- --pull-viking` to refresh OpenViking as well.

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

Maintainers: bump the root `package.json` version on `main` to publish
`vX.Y.Z` with `open-bot.tar.gz`. Add `release-notes/vX.Y.Z.md` or let GitHub
generate notes. Hyphenated versions are prereleases. Run **Open-bot release**
manually on main to retry; published versions are skipped.
