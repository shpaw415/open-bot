# Package a static website

Use `examples/field-notes/` for the smallest site. For a mock that only needs to run in the thread, use [preview](../preview/SKILL.md). Static hosting needs control, DNS and a TLS proxy. It runs without Supabase or the author's desktop.

In a fresh project directory put this `open-bot.app.json` beside a `public/` folder containing the built files and an `index.html`. Build the frontend before packaging. Control runs no build commands.

```json
{"version":1,"name":"field-notes","assets":"./public","spaFallback":false}
```

Use a lowercase slug up to 63 characters, starting with a letter or digit. Use letters, digits and hyphens. Enable SPA fallback only for extensionless HTML navigations. Missing scripts and reserved prefixes such as `/api`, `/desktop`, `/ws` and `/_ob` stay closed. Bundle dependencies locally. External APIs, external scripts, framing and service workers are blocked.

Inspect assets for credentials and private data. From the project root use GNU tar with a fresh output path.

```sh
tar --format=ustar -cf build.tar open-bot.app.json public
tar -tvf build.tar
```

Check the inventory before [release](release.md). Keep the archive uncompressed, at most 10 MiB and 512 entries. Allow 4 KiB for the manifest, 256 files, 2 MiB per file and 8 MiB of assets. Use ASCII paths within 255 characters and 16 segments. Exclude links, dotfiles, case collisions, server source, credentials and source maps. Deliver the archive to the owner. A packaged archive has no public URL yet.
