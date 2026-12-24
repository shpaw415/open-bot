#!/bin/sh
# OpenCode 1.19.6 is the tested desktop and sandbox version. The upstream
# installer switched to 2.x, which uses a different plugin SDK.
set -eu
arch=$(dpkg --print-architecture)
case "$arch" in
  amd64) oc_pkg=opencode-linux-x64; oc_sha=378f7ba827c63e61390e35b9b26336c56b202bfe71a531cd10b488da771321ff ;;
  arm64) oc_pkg=opencode-linux-arm64; oc_sha=a5931cbf47a2ddd72b966e2e46b7752902026f54d088736337a524ee198232e3 ;;
  *) echo "unsupported architecture: $arch" >&2; exit 1 ;;
esac
archive=$(mktemp)
trap 'rm -f "$archive"' EXIT
curl -fsSL -o "$archive" "https://registry.npmjs.org/${oc_pkg}/-/${oc_pkg}-1.19.6.tgz"
echo "$oc_sha  $archive" | sha256sum -c -
mkdir -p /opt/opencode
tar -xzf "$archive" -C /opt/opencode --strip-components=1
chmod -R a+rX /opt/opencode
ln -sf /opt/opencode/bin/opencode /usr/local/bin/opencode
test "$(opencode --version)" = "1.19.6"
