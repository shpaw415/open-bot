# Stage and release a site

Prepare a [static archive](static.md) or an isolated [dynamic build](api.md). Distinguish packaging, staging and publication in the handoff. Only the owner can choose the audience and promote.

1. In **Config → Public access & webhooks → Hosting → Sites**, the owner creates a site or selects its stable ID. Upload the uncompressed archive. Match the filenames, sizes, SHA-256 hashes and digest to the reviewed build. **Private preview** is owner-only and serves only assets. API-only builds have no preview.
2. A dynamic build additionally needs the isolated operator to approve the exact owner, site, revision, digest and audience. Review the private source hash, routes and binding disclosures. Approval lasts for that pilot instance. Never submit dynamic code to normal hosting.
3. Review the [viewer list and aliases](access.md). Confirm **Promote** with the intended revision and audience. Check the live URL signed out and as an authorized viewer. On stale confirmation refresh and compare again. To undo, choose a retained compatible build, verify audience and confirm **Roll back**.
4. Draft previews expire after 24 hours. Repeating an identical upload reuses the unexpired draft without extending its life. A failed upload leaves the current site live. Deletion removes every revision.

## Optional owner CI upload

The owner can create a site-specific upload token under **Upload token and deletion**. Keep it in a private CI secret file outside the project. Run this from an Open Bot repository checkout in CI.

```sh
bun scripts/ob-site.ts upload "$DASHBOARD_HTTPS_ORIGIN" "$SITE_ID" build.tar < "$TOKEN_FILE"
```

This repository script sends a raw `application/x-tar` body with bearer authorization to `POST /api/hosting/sites/{id}/upload` and refuses redirects. The token only stages revisions. Listing, preview, access changes, publication and deletion require the owner's session. Rotation invalidates the old token immediately. Never ask for credentials or substitute a desktop token.
