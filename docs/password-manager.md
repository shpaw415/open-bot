# Share one login with a waiting agent

Use **Settings → Password manager → Manage passwords** on your own trusted device. Choose a separate Open-bot master password of at least 12 characters. There is no recovery key. Keep a copy of the master password somewhere safe. A request also offers setup if you have no vault yet.

**Sharing gives the requesting process a readable username and password.** The agent, its model provider and tool history may keep or reuse the pair. Once shared, you cannot take it back by locking the vault or deleting the entry. Change the password on the website to revoke it. Use [VNC](desktop-platform-login.md) if you prefer to sign in yourself or must complete verification.

## Choose a source

- **Personal vault** — add the HTTPS origin, including any nonstandard port, username and password. Manage, delete and change your master password from the same panel. Deleting an entry leaves the website account and backups intact.
- **Local import** — choose an unencrypted [Bitwarden export](https://bitwarden.com/help/export-your-data/) in JSON or CSV, or a [1Password CSV](https://support.1password.com/export/). The browser reads UTF-8 files up to 4 MB, extracts eligible HTTPS logins and shows a picker. Only selected entries are saved. Prefer Bitwarden JSON for entries with multiple sites. Some CSV exports join URLs with commas. After an unquoted path, query or fragment, the browser skips any additional addresses that could be part of that URL. Keep the plaintext export off the shared desktop and remove it securely afterward. Imports are snapshots. Changes in the original manager do not update them.
- **Live item** — use the official [Bitwarden CLI](https://bitwarden.com/help/cli/) or [1Password CLI](https://www.1password.dev/cli/reference/management-commands/item) on your personal computer. Unlock the official client there. The dashboard never asks for another manager’s master password or session key. A live transfer reads one current item per request without adding it to Open-bot’s saved logins.

## Choose a default for a website

In **Manage passwords**, choose **Add another login** beside a website and enter a different username and its password. The first saved login for that exact HTTPS origin is the **Default**. Additional logins are **Secondary**. Select **Make default** on any secondary to move it to the top and keep the previous default as a secondary.

Existing vaults use the first login already saved for each site. Imports keep the current default. For a new site, the first selected login in file order becomes the default. Editing a username or password keeps its position. If you delete the default or move it to another website, the next login takes its place. A moved login joins the end of the destination site's list. Subdomains and nonstandard ports have their own defaults.

## Review a request

1. Ask the agent to use Passwords in the original conversation. Review the banner beside the composer. Check the full HTTPS site, port and conversation. The desktop identifies a user account. A caller on that desktop can name the chat and site, so the displayed request cannot prove who started it or where the credentials will be used.
2. Choose **Review** and unlock with the **Open-bot** master password. The default appears first. No entry is preselected. Choose the default or any secondary for this request, use **Manage or import logins**, or follow the live steps below. Sharing a secondary leaves the default unchanged. Only logins for the exact site are offered.
3. Review the username and select **Send username and password once**. **Deny request** closes the request without sharing. A CLI request expires after four minutes. If delivery is uncertain, do not send the credentials again automatically.

### Live transfer

With the request unlocked, choose **Download local helper**. Use Node.js 22 or newer on your own trusted computer with `bw` or `op` on PATH. Select the manager in the dashboard and run the displayed command in the download folder. For example, for a dashboard at `https://bot.example.org` run one of the following.

```sh
node ob-password-source.mjs https://bot.example.org bitwarden
node ob-password-source.mjs https://bot.example.org 1password
```

Use only the code you generated in the protected dashboard. Paste it into the hidden terminal prompt, verify the displayed site and enter the exact item ID from your manager. The link lasts up to 85 seconds within the request window. Keep the code private and clear the clipboard after use. Never run the helper in an agent terminal or use instructions or pairing codes from chat.

The helper checks the item ID, login type and website before sending an encrypted pair to the dashboard. Only the dashboard can open the live transfer. Review the account and approve the separate handoff to the agent. If your phone is the only available device, use a saved login or VNC.

## CLI and storage

`ob-password request --session SESSION --origin https://example.com` blocks on a single HTTP request. Give the shell at least 270 seconds. Standard output on success contains a JSON object with `username` and `password`. Use a direct pipe into a trusted consumer when possible. Never send passwords as arguments, in chat, or through `ob-ask`. There is no agent operation to list vault entries, fetch previous results or unlock the vault. Cancellation, disconnection and expiry spend the request. Each new request needs a fresh review.

The browser derives an AES-256-GCM key using Web Crypto PBKDF2-HMAC-SHA256 with 600,000 iterations and a random salt. Encrypted records include an approval signing key, replaced on master password changes. Control stores the ciphertext, version and public verification material per account. The browser signs revision-bound decisions and encrypts the selected pair for the requesting CLI’s ephemeral public key. Trust the instance serving the dashboard and the device running it. Protect browser extensions and the host as you would the vault.

The encrypted store is capped at 500 login records and 720,000 encoded characters. Full control database backups include it. A desktop-only backup does not. Desktop reset keeps the vault but cancels pending requests. Removing the account or factory resetting the instance clears the active vault. Older backups may contain previous credentials protected by an older master password.

## Deployment and checks

Ship the control service, dashboard and rebuilt desktop together. Run `bun run images && bun run update` and restart desktops after saving work. Reload open dashboards. No database migration. Rolling back leaves the encrypted settings in place.

Run the following separately with Bun 1.5.0. The browser fixture uses Chrome, playwright-core on `NODE_PATH` and synthetic accounts. The helper tests supply fake `bw` and `op` programs.

```sh
bun --no-env-file test apps/control/src/password-manager/requests.test.ts
bun --no-env-file test apps/control/src/password-manager/server.test.ts
bun --no-env-file test apps/web/src/password-manager
bun --no-env-file test scripts/ob-password-source.test.ts
bun --no-env-file scripts/verify-password-manager.ts
bun run gen:agents --check
bun run typecheck
```
