# Site domains and private access

The operator enables standalone hosting on a separate registrable domain with wildcard DNS, trusted TLS proxy and secure dashboard cookies. The owner manages access under **Config → Public access & webhooks → Hosting → Sites**.

## Custom domains

Have the owner claim a hostname under **Custom domains**. Publish the exact TXT challenge at `_open-bot.<hostname>` and a visible CNAME to the displayed platform hostname. Keep both records. Wildcards, IPs, overlapping claims and flattened CNAMEs fail. The operator configures TLS and exports the current public leaf as `<hostname>.pem`. Private keys stay at the proxy.

Choose **Verify domain** after DNS propagation. A pending claim expires in 24 hours. For renewal failures check certificate dates, hostname and the exported file. For suspension check proof, CNAME and resolver health. A verified alias uses the same promoted revision and audience. Verification alone never publishes a site.

## Viewers

For either audience, the owner can add up to 32 existing accounts by email under **Private viewers**. Only the owner and granted viewers with a valid site session can use member routes, even on a public site. Access covers future live revisions and verified aliases. Previews stay owner-only. No email is sent. Review grants before returning a public site to private. Earlier downloads cannot be recalled.

Use **Shared with me** or share the hostname and the dashboard's `/api/hosting/visit` link. The latter avoids a desktop wake. Viewers authenticate themselves and confirm the exact destination. Never handle login codes. Site sessions last up to 30 minutes and apply only to one host. On a public site use **Open as a member** for restricted routes. End a session at `/_ob/logout` on that origin or remove the viewer grant to revoke access.
