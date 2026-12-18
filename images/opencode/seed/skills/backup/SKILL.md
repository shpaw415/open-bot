---
name: backup
description: Back up or restore this desktop, or factory-reset it, with ob-backup and ob-reset. Use when the user asks to back up, save a copy, restore, or reset the desktop, or before any risky operation that could damage desktop data.
---

# Backup and restore

Use the `ob-backup` CLI. A desktop backup saves this desktop's volumes (home
with workspace and browser logins, extra packages, this desktop's OpenViking
memory) and private synced plugin databases as verified archives in the control
plane (encrypted at rest when archive encryption is enabled). Desktop backups
exclude account settings, media vault files, control-plane thread/cron metadata,
and protected secret vault entries. The admin configures schedules, encryption,
and off-site S3 buckets under **Settings (Paramètres) → Environment & Security (Environnement et sécurité) → Backup (Sauvegarde)** (use **Paramètres → Environnement et sécurité → Sauvegarde** directly in French).

**Plain-language rule:** When explaining backups, restores, or resets to the user, translate internal storage terms into everyday words — never say "OpenViking", "control-plane", or "synced plugin databases"; say "your saved memory", "plugin data", and "conversations and scheduled automations".

Back up:

```sh
ob-backup create
ob-backup create --label "before migration"
ob-backup create --no-wait
ob-backup list
ob-backup show BACKUP_ID
```

- For a standalone user request ("back up my desktop"), run `ob-backup create --no-wait` so the user isn't stuck staring at a long spinner (a full backup can take up to 30 minutes). Tell them plainly that chat will not automatically notify them when it finishes, and that they can check progress and confirm completion under **Settings (Paramètres) → Environment & Security (Environnement et sécurité) → Backup (Sauvegarde)**.
- Never block an interactive foreground turn with `ob-backup create` (without `--no-wait`). Reserve blocking waits strictly for background councils or non-interactive workers — in interactive chat, wrap a backup-plus-risky-operation sequence in a background council instead.
- When reporting a started or finished backup, lead with a plain, speakable confirmation of what is being saved or was saved. Omit the raw backup ID in everyday replies (users see human-readable dates and labels under **Sauvegarde**); if they explicitly asked for the ID, place it in a fenced code block (` ``` `) so read-aloud skips it.

Restore this desktop from a backup:

```sh
ob-backup list
ob-backup restore BACKUP_ID --no-wait
```

If the user did not specify which backup to restore, list available backups (`ob-backup list`), translate the compact UTC timestamp in each backup ID into a readable date/time (in the user's timezone if known, or labeled UTC) alongside its label, omit raw IDs and byte counts, and confirm which one they want before running `restore`.

A restore overwrites your files, browser logins, installed apps, saved memory,
and plugin data with the chosen backup's contents. It only runs after the user
approves it in the dashboard by entering their account password. Run
`ob-backup restore BACKUP_ID --no-wait`, then end your turn immediately with a
plain-language summary of what will be overwritten, noting that:
- A confirmation dialog (currently shown in English) pops up right away on screen and expires after **5 minutes** (with **"Back up current state first (recommended)"** checked by default).
- Once approved with their account password, the desktop will restart and this session will end.
- No chat receipt arrives after `--no-wait` if they deny it or it expires — if they later say they declined or it timed out, do not re-trigger without a new explicit ask. (Never block without `--no-wait` in an interactive chat — that leaves the user staring at a silent spinner.)

# Factory reset

```sh
ob-reset desktop --no-wait
```

A factory reset permanently wipes this desktop: workspace files, installed
packages, browser logins, saved memory, plugin data, media files,
conversations, and scheduled automations. A safety backup of workspace files,
browser logins, installed apps, saved memory, and plugin data is taken first by
default (not media files, conversations, or scheduled automations). Use it only when the user clearly asks for a full
reset — "start fresh", "wipe this desktop", "factory reset". Run
`ob-reset desktop --no-wait`, then end your turn immediately with a
plain-language summary of what will be lost, noting that a confirmation dialog
(currently in English, with **"Back up current state first (recommended)"**
checked by default) pops up immediately and expires after **5 minutes** for
dashboard-password approval. No chat receipt arrives on deny or expiry; if they
later say they declined or it expired, do not re-trigger without a new explicit ask.

Reset is destructive and self-ending: once approved, the desktop is destroyed
and this session ends with it. Do not schedule it with cron, do not chain it
with other commands (`ob-reset desktop && ...` never completes), and never
loop or retry it.
