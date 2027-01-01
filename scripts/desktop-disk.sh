#!/usr/bin/env bash
# Host-only. Run while control and the affected user's containers are offline.
# No command replaces a volume, unmounts a disk, or deletes an existing file.
set -euo pipefail
umask 077
export LC_ALL=C
fail() { echo "$*" >&2; exit 1; }
usage() {
  echo "Usage: desktop-disk.sh create USER_ID WHOLE_GiB | copy USER_ID | attach USER_ID | check USER_ID" >&2
  exit 2
}
[[ $# -ge 2 ]] || usage
action=$1
owner=$2
[[ "$owner" =~ ^[a-zA-Z0-9_-]{1,128}$ ]] || usage
key=${owner//[^a-zA-Z0-9]/}
key=${key:0:32}
[[ -n "$key" ]] || usage
base=/var/lib/open-bot/disks
disk=$base/$key
image=$disk.img
roles=(home local viking x11)
case "$action" in
  create) [[ $# -eq 3 && "$3" =~ ^[1-9][0-9]{0,6}$ && "$3" -le 1000000 ]] || usage ;;
  attach|check|copy) [[ $# -eq 2 ]] || usage ;;
  *) usage ;;
esac
[[ $EUID == 0 ]] || fail "Run on the Linux Docker host as root."
# This utility must operate on the same local filesystem as the engine.
export DOCKER_HOST=unix:///var/run/docker.sock
unset DOCKER_CONTEXT
for dir in /var/lib/open-bot "$base"; do
  [[ -e $dir ]] || mkdir -m 700 "$dir"
  [[ -d $dir && ! -L $dir && $(stat -c %u "$dir") == 0 ]] || fail "Unsafe directory $dir"
  perms=$(stat -c %a "$dir")
  (( (8#$perms & 022) == 0 )) || fail "Unsafe permissions on $dir"
done
exec 9>"$base/.provision.lock"
flock -n 9 || fail "Another disk operation is running."
if [[ $action == create ]]; then
  [[ ! -e $disk && ! -L $disk && ! -e $image && ! -L $image ]] || fail "Disk path already exists."
  bytes=$(($3 * 1024**3))
  available=$(df -B1 --output=avail "$base" | tail -1)
  (( available > bytes + 1024**3 )) || fail "Insufficient free space. Leave at least one GiB for the host."
  mkdir -m 700 "$disk"
  (set -C; : > "$image")
  fallocate -l "$bytes" "$image"
  mkfs.ext4 -q -m 0 -E nodiscard -F "$image"
  mount -o loop,nodev,nosuid "$image" "$disk"
  printf '%s\n' "$owner" > "$disk/.open-bot-owner"
  for role in "${roles[@]}"; do mkdir -m 755 "$disk/$role"; done
  echo "Created $disk. Configure its boot mount before starting Docker."
  echo "$image $disk ext4 loop,nodev,nosuid 0 0"
  exit 0
fi

[[ ! -L $disk && $(findmnt -M "$disk" -n -o FSTYPE,FSROOT) =~ ^ext4[[:space:]]+/$ ]] || fail "Expected a mounted ext4 root at $disk."
[[ -f $disk/.open-bot-owner && ! -L $disk/.open-bot-owner && $(cat "$disk/.open-bot-owner") == "$owner" ]] || fail "Disk owner mismatch."
for role in "${roles[@]}"; do
  [[ -d $disk/$role && ! -L $disk/$role && $(stat -c %d "$disk/$role") == "$(stat -c %d "$disk")" ]] || fail "Invalid $role directory."
done
if [[ $action == check ]]; then
  df -h "$disk"
  du -shx "$disk"/{home,local,viking,x11}
  exit 0
fi

running=$(docker ps --format '{{.Names}}')
if grep -Eq "^(open-bot|ob-(oc|pc|vk)-$key)$" <<< "$running"; then
  fail "Stop control and all desktop containers before migration."
fi
volumes=$(docker volume ls -q)
if [[ $action == copy ]]; then
  # Copy only ordinary, stopped Docker local volumes. Never follow symlinks
  # in user content, copy across filesystems, or merge into an existing tree.
  for role in home local viking; do
    volume=ob-$role-$key
    grep -Fxq "$volume" <<< "$volumes" || continue
    [[ $(docker volume inspect --format '{{.Driver}} {{len .Options}}' "$volume") == 'local 0' ]] || fail "Expected an ordinary volume for $volume."
    writers=$(docker ps --filter "volume=$volume" -q)
    [[ -z $writers ]] || fail "Volume still in use."
    src=$(docker volume inspect --format '{{.Mountpoint}}' "$volume")
    [[ $src == /*/volumes/"$volume"/_data && -d $src && ! -L $src ]] || fail "Unexpected source."
    dst=$disk/$role
    first=$(find "$dst" -mindepth 1 -maxdepth 1 -print -quit)
    [[ -z $first ]] || fail "Destination must be empty."
    rsync -aHAXx --numeric-ids --no-devices "$src/" "$dst/"
    diff=$(rsync -aHAXxnc --numeric-ids --no-devices --itemize-changes "$src/" "$dst/")
    [[ -z $diff ]] || fail "Copy verification failed for $volume."
    echo "Verified $volume"
  done
  sync -f "$disk"
  echo "Source volumes unchanged. Check backups and follow the offline cutover guide."
  exit 0
fi

# Verify every name before registering any of them. A retry after an
# interruption can only reuse an identical binding for this owner.
for role in "${roles[@]}"; do
  volume=ob-$role-$key
  if grep -Fxq "$volume" <<< "$volumes"; then
    details=$(docker volume inspect --format '{{.Driver}} {{index .Labels "open-bot-disk"}} {{.Options.type}} {{.Options.o}} {{.Options.device}} {{len .Options}}' "$volume")
    [[ $details == "local $owner none bind $disk/$role 3" ]] || fail "Volume $volume is already in use. See the offline cutover guide."
  fi
done
for role in "${roles[@]}"; do
  docker volume create --driver local --label "open-bot-disk=$owner" \
    --opt type=none --opt o=bind --opt "device=$disk/$role" "ob-$role-$key"
done
