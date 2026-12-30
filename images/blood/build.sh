#!/bin/sh
# Build locally. Only the image ID goes on stdout.
set -eu
cd "$(dirname "$0")"
case "$(uname -m)" in
  x86_64) arch=x64; sum=b76e4b5da23b403b74a3a136e06e3176807b5d4831d4e7bfdf13dd14611872f1 ;;
  aarch64|arm64) arch=arm64; sum=48fb0c20b17100129dea68b82b2d8386b2489e265f3cf96464283a2903ea6984 ;;
  *) echo "Unsupported architecture" >&2; exit 1 ;;
esac
d=$(mktemp -d)
trap 'rm -rf "$d"' EXIT
cp Dockerfile render "$d/"
cd "$d"
curl -fsSL "https://registry.npmjs.org/@context-dot-dev/blood-browser-linux-$arch/-/blood-browser-linux-$arch-0.1.12.tgz" -o browser.tgz
curl -fsSL https://deb.debian.org/debian/pool/main/f/fonts-liberation2/fonts-liberation2_2.1.5-1_all.deb -o fonts.deb
printf '%s  browser.tgz\n%s  fonts.deb\n' "$sum" 35ffaa54f117e633e89a5da89af235a073b34dbe582726fbf6989568f7fd9bda | sha256sum -c - >&2
tar xzf browser.tgz
docker build --network none --iidfile id . >&2
cat id
