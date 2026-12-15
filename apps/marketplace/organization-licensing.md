# Organization licensing and control integration

Apply D1 migration `0011_organizations.sql` before using these routes. On a premium manifest, keep the individual `pricing.model: "one-time"` and `pricing.amount`. Add one of these `pricing.organization` values (integer USD cents):

```json
{ "model": "unlimited", "amount": 49900 }
```
```json
{ "model": "per-seat", "amount": 499 }
```
```json
{ "model": "tiered", "tiers": [{"seats": 5, "amount": 1999}, {"seats": 20, "amount": 5999}] }
```

Tiers are fixed bundles in increasing seat order. Finite purchases add seats. Only paid, non-refunded organization orders count. Both the current listing and requested release must opt in and pass review. A personal license, gift or plugin authorship cannot authorize pack distribution.

## Account (marketplace session)

`GET /api/organizations` lists the caller's administered organizations, administrators, registrations, licenses and recent orders. `?summary` returns only caller ID and organizations. `POST /api/organizations` takes JSON `{action:"create",name}` or `{organizationId,action,...}` with `addAdmin`/`removeAdmin` (`userId`), `register` (`name,keyId`), `replace` (`previousKeyId,keyId`) or `unregister` (`keyId`). Choose a separate active key belonging to the registering administrator for each installation in Account → Organizations. Replacement transfers allocations; disconnect releases them. Removing an admin is separate from disconnecting installations.

`POST /api/plugins/:id/checkout` with `{organizationId,seats,amountCents}` checks the displayed total against the approved offer. Use null seats for unlimited. An empty request body buys an individual license. Stripe confirmation, not the redirect, activates capacity. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `charge.refunded`.

## Control (server to server)

Use `Authorization: Bearer <instance marketplace account API key>` from `app_settings.marketplace_api_key` for every call below. Never substitute a member key, shared marketplace token or session. One key identifies one installation. Keep it out of archives and client responses. Registration concerns billing only and confers no access to business records.

For premium plugins serialize changes per instance/plugin. Pin the destination organization and exact reviewed version, including for cached releases, imports, sync and rollback:

1. `GET /api/plugins/:id/entitlement?organizationId=ORG&version=VERSION` reads `{organizationId,pluginId,version,capacity,used,allocated,licensed}`. `capacity:null` means unlimited. `used` covers all active registrations. `allocated` is local. The organization can be discovered by omitting `organizationId` on this read.
2. Before distribution, `POST` to the same URL with JSON `{"seats":3}`. This atomically replaces this installation's count of distinct authorized users across all packs for that plugin (1–1,000,000), even for unlimited licenses. Users on separate installations consume separate seats. Send no member data. Require HTTP success, matching IDs/version, `licensed:true` and the requested allocation. On an ambiguous write read back before proceeding. On failure restore the previous count if needed. After removal shrink the count; zero releases it entirely.
3. Fetch `GET /api/plugins/:id/artifact?organizationId=ORG&version=VERSION` and verify the reviewed digest. Always include the organization ID; the ordinary artifact and `/license` paths are personal. Reconcile on membership changes and recheck before activating; the marketplace cannot enforce local membership itself.

Fail closed on missing or malformed receipts, 401 (invalid key), 402 (license/capacity), 403 (registration, review or opt-in), 404 (missing plugin/artifact), 409 (allocation changed) or transport failure. A read may return 200 with `licensed:false` before allocation or if a refund reduces capacity below usage.
