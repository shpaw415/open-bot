# Linux desktop cold starts

On the test host, creating a desktop and opening a session took **17.34 s** with the updated image, down from **30.06 s**. Waking a sleeping desktop on its existing volumes changed much less, from **8.90 s to 8.59 s**. These are medians from two control-plane pairs with shared OpenViking already running.

## What runs before a session

[Control](../apps/control/src/desktop-wake.ts) resolves the user's providers and project mounts. [Desktop startup](../apps/control/src/docker.ts) prepares the network and volumes, starts or connects to OpenViking, waits for OpenCode health, synchronizes credentials and waits for the computer's VNC page. Waking a sleeping desktop recreates its containers. The home and local tools volumes survive. The dashboard, per-thread browser allocation, first model response and background plugin setup have separate lifecycles.

Docker copies the image's `/usr/local` tree into a new volume. The [entrypoint](../images/opencode/entrypoint.sh) then checks the tree against `/opt/image-usr-local` on every boot. This repairs modified files even when size and modification time match and preserves extra user-installed tools. The cost scales with the size of image tools.

The [desktop image](../images/opencode/Dockerfile) installs Claude Code and Codex under `/opt/claude-code` and `/opt/codex`. Only their command links go into `/usr/local/bin`. Docker and the startup checks can skip both packages, and the image no longer stores a second copy in the snapshot. Muse still needs a writable launcher directory in the home volume to update itself.

Each CLI must pass a version check as `agent` before the build publishes its link. These checks use temporary homes because even a version query can create locks and helper links under `~/.codex`. A failed check removes the partial package so that a link left on an existing volume cannot invoke it.

## Measurements on 24 December 2026

The two images use the same checkout at `a5319caf` with only the desktop Dockerfile changed for the second build. Both have Bun 1.5.0, Node 26.10.0, OpenCode 1.19.6, Claude Code 2.1.358, Codex 0.180.0, Antigravity 1.6.4 and Muse 1.5.5-R11585.1. The entrypoint, SDK lockfile, Claude and Codex commands, Muse binary and Antigravity executable matched byte for byte.

| Docker image ID prefix | Tools tree | Restore snapshot | Local image size |
| --- | ---: | ---: | ---: |
| Original `d0cbebf9ffca` | 1,099 MiB | 1,099 MiB | 9.18 GB |
| Updated `a818daf0a6e9` | 371 MiB | 371 MiB | 8.07 GB |

The tools tree is the amount Docker seeds into a new volume. The snapshot stays in the image. Use `du -sb` for apparent tree sizes and Docker's image inspection for the reported image size. Shared layers affect how much host space a particular upgrade uses.

### Control-plane creation and wake

Control ran on the Linux amd64 Docker host. Both trials used the same computer (`c69f9191b67b`) and shared OpenViking (`fb4cd789fd33`) images, a fresh account per image, and the same account's volumes after sleep. Each trial reached VNC readiness, created a session, and reported both CLIs installed and signed out. Times are cumulative milliseconds from the start of each wake, shown as **original / updated**.

| Pair | First image | Fresh ready | Fresh session | Ready after sleep | Session after sleep |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 | Original | 27363 / 16047 | 27392 / 16078 | 8871 / 8716 | 8899 / 8746 |
| 2 | Updated | 32708 / 18568 | 32736 / 18600 | 8857 / 8400 | 8891 / 8431 |

This small sample supports a benefit for fresh creation. Treat the 0.31 s change after sleep as preliminary. Startup still has to seed a writable Muse installation on a fresh home, prepare CLI catalogs and start OpenCode. Disk load and the user's provider configuration affect those steps.

### Offline OpenCode

On the same host, the updated image reached a fresh authenticated session sooner in four of five pairs. Median time fell from 27.274 s to 14.645 s (46%). Restarting the same container saved 224 ms at the median.

The table gives **original / updated** times in milliseconds. Each column starts at the beginning of its phase. The order alternated after one unscored warm-up per image. Both comparisons used the final images after the host reboot. Earlier profiling runs used a different build or overlapped image builds and are excluded.

| Pair | First image | Docker create | Fresh health | Fresh session | Restart health | Restart session |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1 | Original | 13636 / 5911 | 27203 / 18956 | 27274 / 19014 | 7038 / 6975 | 7094 / 7029 |
| 2 | Updated | 11448 / 7202 | 37842 / 14594 | 37898 / 14645 | 6773 / 6567 | 6827 / 6627 |
| 3 | Original | 37455 / 1460 | 61021 / 13221 | 61084 / 13412 | 6875 / 6657 | 6931 / 6707 |
| 4 | Updated | 5661 / 7427 | 12844 / 19982 | 12897 / 20034 | 7012 / 6699 | 7063 / 6761 |
| 5 | Original | 12816 / 5476 | 27168 / 12356 | 27220 / 12407 | 6777 / 6474 | 6832 / 6523 |
| **Median** | | **12816 / 5911** | **27203 / 14594** | **27274 / 14645** | **6875 / 6657** | **6931 / 6707** |

The decision rule required four fresh-session wins, a median within-pair saving of at least 300 ms, and no median restart slowdown above the larger of 500 ms and 5%. The median within-pair saving was 14.813 s. Disk load varied substantially. Pair 3 included a 37.455 s Docker create, and pair 4 favored the original by 7.137 s. All ten scored runs succeeded. Treat the percentage as a result on this host.

## Reproducing the comparison

Use a Linux Docker host with Bun 1.5.0, jq and local computer and OpenViking images. Build from the repository root. Record both image IDs and confirm the optional tools are present at the same versions, including the Muse seed. Run after builds finish, without flushing the host cache or using live accounts.

```sh
bun --no-env-file install --frozen-lockfile
image=$(docker build --quiet -f images/opencode/Dockerfile .)
docker run --rm --pull never --network none -u agent -e HOME=/home/agent \
  --entrypoint /bin/sh "$image" -ec '
    test ! -e "$HOME/.codex"
    bun --version
    opencode --version
    claude --version
    codex --version
    cat /opt/muse-seed/.muse-version
    /opt/antigravity/agy --version
    du -sb /usr/local /opt/image-usr-local
  '
OPENCODE_IMAGE="$image" bash scripts/bench-desktop-boot.sh
TEST_DESKTOP_IMAGE="$image" bun --no-env-file scripts/bench-worker-desktop.ts --desktop
```

- The [offline benchmark](../scripts/bench-desktop-boot.sh) starts timing before Docker creates the container and its anonymous volumes. Fresh health and session times include creation. Restart timing starts after stopping the same container. It polls authenticated health every 100 ms and verifies that an authenticated session was created. The desktop has two CPUs, 4 GiB and no external network.
- The [control benchmark](../scripts/bench-worker-desktop.ts) uses an internal Docker network, a disposable account and database, local model fixtures and an already healthy shared OpenViking. It times `wakeDesktop` through computer readiness, then creates a session through control's helper. It stops the desktop, requires a new container on wake, and verifies the image ID, volume names and signed-out CLI availability in both phases. This standalone process excludes the full server's background hooks. The Worker pilot stays off.

This comparison excludes cold private memory, signed-in catalog discovery, Cloudflare's first provider refresh, user-specific restore work, large histories and image downloads. Host disk contention can dominate these timings. Compare paired runs on the same system.

## Verification and rollout

The volume checks covered 12 disposable boots with external networking disabled.

1. Boot the original image, add a custom command and a workspace file, break the Claude link and remove the Codex link. Boot the updated image twice on those volumes, then roll back. Both launchers worked on each boot, and the custom files and legacy npm trees survived.
2. For each CLI separately, simulate a missing installation by omitting its target and snapshot link in the disposable container before running the entrypoint. Start with a fresh volume, then alternate working, missing and working images on that volume. The status probe reported the missing command accurately, its sibling stayed usable, and both recovered. Run the commands as `agent` and check `/opt/open-bot/cli-status.sh` after each boot.

```sh
TEST_SANDBOX_IMAGE="$image" bun --no-env-file test --timeout 60000 images/opencode
TEST_CODEX_OFFLINE=1 bun --no-env-file test --timeout 60000 apps/control/src/cli-bridge
TEST_DESKTOP_IMAGE="$image" bun --no-env-file scripts/verify-plugin-cli-reviews.ts
bun --no-env-file run typecheck
```

Before rolling out the rebuilt desktop image, check both CLI versions and the [offline real-CLI review](cli-harness-parity.md#verification-and-deployment). A failed optional installation still permits a build. The prior image's `/opt` disappears on replacement. A leftover link to an absent target is unavailable until a working build restores it. A working independently installed command can still resolve. Verify inventory before replacing a working release.

Recreate desktops with the new image during normal updates. Existing volumes keep their legacy npm directories, so old installations recover no disk space automatically. Leave those files and personal tools in place. To roll back, select the previous verified image and recreate the containers with the same volumes. Its startup restores its own commands. No database migration or change to control, the dashboard or Worker images is needed.
