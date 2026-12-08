#!/bin/sh
# ob-pages-logs — read-only Cloudflare Pages diagnostics: a project's
# deployments, one deployment's build settings + BUILD LOG, and the documented
# one-liner for LIVE Functions logs. GET-only against the Cloudflare API:
# it never deploys, and never prints the credential it uses.
set -eu
exec bun /opt/open-bot/ob-pages-logs.ts "$@"
