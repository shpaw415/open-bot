# Desktop disk limits

Use **Admin → Team → Host storage** in either Personal or Team mode. Save the default and the policy together. In **Per-user limits**, a positive disk size overrides the default. Blank or zero inherits it. A zero effective limit leaves the account uncapped, including in Block. Desktop limits apply to administrators too. To cap just one person, leave the default at zero and set only their override.

| Policy | Behavior |
| --- | --- |
| Monitor (default) | Hardware shows an estimate against the configured size, or host filesystem size if uncapped. |
| Warn | Also sends live Hardware notices to the owner and enabled admins at 85% and 100%. Writes continue. |
| Block | Adds a fixed-size private filesystem for every capped account. New allocations fail at capacity, including terminal, agent and upload writes. |

The sampler checks running desktops roughly every 30 seconds. Admin alerts identify the affected desktop owner and link to Team settings. Owner alerts open Hardware. Notices rearm below 75% and reset on controller restart. Offline users can check Hardware when they return. Failed probes show cached or unavailable readings. No policy deletes files to satisfy a limit.

Monitor and Warn estimate the desktop writable layer, home and local tools, excluding the Team project tree. Block measures allocations on a dedicated ext4 disk including home, local tools, personal OpenViking, X11 sockets and filesystem overhead. Hardware shows usable capacity separately from the configured size. Inode exhaustion can also prevent new files. Limits use whole GiB (1,073,741,824 bytes per displayed GB). Team projects, shared memory, sandbox and Worker storage, plugins' control-side databases, media, host logs, images and backups have separate storage. Plan host capacity for those too.

## Enable Block on a single Linux Docker host

Ship matching control, dashboard and operator sources and rebuild the OpenCode image before enabling Block. No DB migration is needed. Existing settings start in Monitor. Use a local controller database on storage supporting Linux flock and the standard rootful Docker engine. Registered fleets and remote storage drivers are unsupported. The host needs Bash, util-linux, coreutils, e2fsprogs, rsync, Docker and loop devices. Reserve space for the complete image plus system and backup headroom. Use local, fully allocated storage and avoid thin provisioning or automatic discard of backing files.

1. In Monitor or Warn, record the full **Desktop ID** and the desired size for every affected account. Check the existing volume inventory, actual data size and room for desktop startup. Include administrators when setting a positive host default. Take and verify a recoverable backup including the control database and desktop volumes. Preserve any required changes in the old container's writable system layer separately.
2. Arrange downtime. Stop control, recycle jobs and every writer, including the affected OpenCode, computer and personal OpenViking containers. Keep users and automatic starts out through cutover. Confirm the local Docker context and that no other process can mount, remove, start or change this storage during the procedure.
3. As root on the Docker host, create a fresh disk. Replace the example values. The utility refuses to overwrite existing paths. It prints the boot mount line. For an existing account, run the copy step and check that every expected source reports verified. A new account with no volumes can skip copy.

```sh
owner='full-desktop-id'
size=20
key=$(printf '%s' "$owner" | LC_ALL=C tr -cd 'a-zA-Z0-9' | cut -c1-32)
disk="/var/lib/open-bot/disks/$key"
scripts/desktop-disk.sh create "$owner" "$size"
scripts/desktop-disk.sh copy "$owner"
scripts/desktop-disk.sh check "$owner"
```

4. Configure the printed mount in the host's boot configuration. Require the mount before Docker and control start, for example with a systemd `RequiresMountsFor=` dependency. Verify the boot order and mounted device. A manually provisioned disk must also be a dedicated ext4 filesystem root on an exact-size block device mounted at the same path. Use a root-owned mount root and a root-owned regular file `.open-bot-owner` containing the full ID and one newline. Create real directories `home`, `local`, `viking` and `x11` on it. Keep the underlying mount point empty.
5. Check the source inventory against the backup and the verified copy. Copy preserves numeric ownership, ACLs, hard links and extended attributes. X11 sockets are transient. If a source is missing, the copy fails or the destination fills, **stop before releasing the originals**. Resolve the cause with a fresh destination. Never merge a partial copy. Retain independent, verified backups for rollback.
6. After verification and approval for the destructive cutover, remove only the stopped containers `ob-oc-$key`, `ob-pc-$key`, `ob-vk-$key` and release their original Docker volume names `ob-home-$key`, `ob-local-$key`, `ob-viking-$key`, `ob-x11-$key`. Removing ordinary Docker volumes deletes the source data. Never prune the host. The script will refuse conflicting names. Run the following on the offline host.

```sh
scripts/desktop-disk.sh attach "$owner"
scripts/desktop-disk.sh check "$owner"
```

7. Repeat for every capped account. Start only control under maintenance access. Without waking affected desktops, select **Block**, save, then verify a desktop launch, known files and Hardware capacity before reopening access. The controller rejects a missing, wrong-owner, mismatched or unverified disk. It checks affected desktops before changing hard limits and checks again on launch. Stop any active writers and remove stale auto-restarting containers offline before retrying. New capped accounts need provisioned storage before first startup.

Block requires amd64 or arm64 Docker hosts that allow unprivileged user namespaces. The OpenCode container uses a [pinned Docker seccomp profile](../apps/control/src/desktop-seccomp/README.md) for Chrome’s namespace sandbox. Verify browser startup on the target host before rollout. Chrome will refuse to start if the host forbids the required namespaces. Tools that need `SYS_ADMIN`, including `ob-sandbox` and dependent plugin authoring checks, can return `confinement_unverified`. Keep those checks enabled.

Capped personal containers have read-only system files, bounded temporary memory and logs, and no Docker auto-restart. Start through control so it can verify the mounts again. System package installation and restoration in the running desktop are unavailable. Build required system dependencies into the image. Home and local tools remain persistent.

## Recovery, resizing and rollback

- At capacity, free space by removing selected expendable files. Reads and deletion still work at the filesystem level. A full desktop might be unable to boot or save changes. Stop the affected containers and control, verify the mount with `check`, then inspect the home as the desktop user from a disposable shell. Use the deployed image name and the verified key above. Avoid user-supplied startup scripts. Preserve the user's work and obtain approval before deleting files.

```sh
docker run --rm -it --network none --read-only --user agent --cap-drop ALL \
  --security-opt no-new-privileges --entrypoint /bin/sh \
  --mount "type=bind,src=$disk/home,dst=/home/agent" \
  open-bot-opencode:local
```

- For a size change, stop writers, verify a fresh backup and retain the old disk offline. Prepare an exact-size replacement at the approved mount path and copy the old private directories offline with numeric ownership, permissions and checksums preserved. Check the owner marker, boot mount and attachments. Save the matching limit while the desktop is stopped. If verification fails, restore the original mount and settings before restarting.
- Switching to Monitor or Warn never resizes or removes an attached disk. It continues to constrain the mounted data. To return to ordinary storage, stop affected desktops, change policy, then stop control. Remove stopped containers and only the managed volume registrations, retain the mounted source, and restore verified data to fresh ordinary local volumes under the same names. Verify each copy before detaching the old disk or downgrading control. Managed storage blocks account deletion, desktop reset, factory reset and in-place desktop restore until this migration is complete.
- After restoring a control database, reconcile the saved policy, IDs and volumes offline before allowing desktops to run. Control rejects incompatible running containers on startup. Keep the backed-up database, mount definitions and volume data together.

## Verification

Run each suite separately with Bun 1.5.0. The opt-in integration test runs the three installed images without networking or real credentials, using temporary volumes. Use a disposable Docker host.

```sh
bun --no-env-file test apps/control/src/disk-policy.test.ts
bun --no-env-file test apps/control/src/reset.test.ts
bun --no-env-file test apps/control/src/web-push.test.ts
bun --no-env-file test scripts/screen-heal.test.ts
bun --no-env-file test apps/control/src/stats.test.ts
bun --no-env-file test apps/web/src/team-admin.render.test.tsx
bun --no-env-file test apps/web/src/dashboard-language.render.test.tsx
bun --no-env-file test apps/web/src/notices.test.ts
TEST_DESKTOP_DISK=1 bun --no-env-file test apps/control/src/disk-docker.test.ts
```

On a disposable Linux VM, exercise the full copy and attachment sequence with a synthetic user and sentinel file. Verify conflicting names, a different owner, a changed size and a missing mount are rejected. Fill only the test filesystem. Verify that all four private mounts reject growth and a separate Team volume still accepts writes. Reopen the private volume in a fresh container and read the sentinel. Free the test allocation and verify a new write and an updated Hardware reading.
