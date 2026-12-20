# Team Packs — product decisions, 2026-12-15

Requirements, not a shipped feature. Team mode only. A pack is a centrally owned, versioned collection. Its published contents must survive the creator's account or desktop disappearing.

## Authoring and access

Create directly or add existing desktop items from their management screens. Transfer a selected personal persona to team ownership, including on the original desktop; preserve existing thread bindings. Support any mix of personas, plugins, standalone skills, MCP servers, scheduled automations, shared AGENTS.md instructions, guided tours, documents/knowledge resources and OpenViking project grants. Packs may depend on other packs. Reject circular dependencies.

Dashboard: admins and explicitly authorized creators can create packs. Members use them, editors also edit contents, managers additionally manage membership, and instance admins have all rights including deletion. Private by default; optionally show outsiders only name, description and Request access.

Agent: ship an `ob-pack` CLI and seed skill covering every management operation, including groups, policies, dependencies, all item types, access requests, credentials by reference, licensing, publishing, rollback, sync/retry and portable archives. Only agents on instance-admin desktops can mutate. All other desktop agents are read-only even for dashboard editors and managers. Enforce this distinction in the control plane. Scope reads to the caller's visibility and never return vault values.

## Distribution

Target individuals, reusable overlapping user groups, everyone (including future accounts), or OpenViking project members. Recompute on membership changes. Track every source of access, distinguishing independent project membership from pack-granted access so a grant cannot sustain its own assignment.

- Required: install automatically and lock. Recommended: install automatically but allow disabling/removal and remember opt-outs. Available: install on request from the team catalog.
- Preinstall applicable packs during desktop creation. On publication or assignment changes, reconcile running desktops immediately and sleeping desktops on wake. Support explicit admin sync. Do not interrupt active turns; refresh persona instructions and scopes on the next message in existing conversations.
- Save drafts with optional auto-publish. Record immutable published revisions, author, time, item differences, resolved versions and deployment outcomes. Restore a previous revision through a new publication. Do not restore old memberships or secrets through content rollback.
- Revoke managed access immediately on loss of the last grant. Disable rather than destructively uninstall; preserve personal data, independent ownership and other grants. The retired install is never switched back on or changed in place by a personal action; its owner may remove it, and a personal copy may then be installed. Do not merge by display name. Keep same-name personal personas distinct; badge managed items with the pack name. Allow admins to independently permit persona additions and personal duplicates. Preserve permitted additions across updates.

## Plugin lifecycle and portability

Support approved marketplace releases, private plugins and versioned snapshots of local plugins. Pin by default or follow approved stable releases per plugin. Reuse identical installations, track personal ownership and all pack references, and surface incompatible versions to admins. Users cannot change managed versions. An administrator moves a marketplace pin to another approved release from the pack (`ob-pack update`, or the pack's contents on the dashboard); the publication reaches every recipient at their sync, and an install the pack adopted from a personal one follows it and stays the person's. A frozen snapshot is refreshed from the administrator's desktop, never from the marketplace. Admins review permissions; required approved installs need no member confirmation. Keep marketplace review and licensing requirements. Add organization licensing for premium distribution; an individual purchase is not an organization license.

Set each configuration field to enforced, overridable default or personal. Select personal or explicit team-vault references per credential. Never take the creator's personal credentials. Export/import portable archives without secrets, user data, assignments or licenses. Resolve destination projects, vault bindings and marketplace entitlements before activation.

## Dashboard and acceptance

Admin → Groups and Team Packs (overview, contents, members/groups, configuration, sync, revisions). Config → Team Packs for members. Show target/applied revisions, last sync, pending wake, failures and actionable reasons; retry one or all failures. Send quiet change summaries to the notification center.

Verify with a new member, an awake member, a sleeping member and an outsider. Publish twice while asleep; apply the latest revision once on wake. Retry after interruption without duplicating jobs or installs. Remove overlapping grants one at a time; verify final disable preserves data. Check dashboard editor writes versus non-admin CLI refusal, rollback after access loss, and import into a second instance without carrying access across.

## Shared plugin databases (40)

Choose the database scope for each managed plugin independently of who receives the plugin. Show the effective data source on the dashboard and through `ob-pack`.

| Scope | Who sees the same records | Example |
| --- | --- | --- |
| Personal (default) | One account | Private notes |
| Group | Authorized plugin users in the selected group | Accounting ledger |
| Pack | Authorized users of the selected pack | Project tracker |
| Organization | Authorized plugin users across the organization | Inventory |

The control plane resolves the current binding for dashboard and page-server operations. Check access on every operation, including sync. Use stable scope and plugin identities across revisions. Keep each database's operation log, cursors and notifications separate. Isolate browser caches by account and binding. When multiple groups apply, require an explicit binding rather than combining datasets. Changing scope must never implicitly publish private rows.

On revocation stop serving shared data immediately, close the affected mirror and clear its cache on the next contact. Already downloaded copies cannot be recalled. A member leaving, uninstalling or resetting a desktop cannot delete the shared database. Rolling back a pack changes its definition, never rewinds business records. Verify schema compatibility before staged releases and rollbacks.

Acceptance: two Accounting members see each other's ledger edits after sync. A Sales member with the same plugin sees a separate ledger. Remove one Accounting member while their app is open: further reads, writes and sync are denied after their last grant ends, the other member retains the records, and both retain their personal databases. Repeat across reconnect and a pack rollback.

Pack-level shared SQLite databases (`resources.databases`) extend this model for cross-plugin and agent/CLI synchronization with live metadata-only change listeners (`ob-db`, `window.openbot.packDb`, `ctx.packDb`, and `/events` SSE streams). See [pack-shared-databases.md](pack-shared-databases.md).

## Organization licensing (31–33)

Marketplace organizations own purchases, have administrators and can register multiple instances, including replacement installations. Authors explicitly opt in to organization distribution and choose unlimited, per-seat or tiered pricing. A premium listing without organization pricing cannot be distributed via a pack. Validate the destination organization's entitlement and capacity before distribution. Registering an instance for billing alone grants no access to business records.

## Publishing and deployment (34–35, 42–45)

- Configure publishing rights per pack. By default editors draft and managers or instance admins publish. Introducing executable content, additional plugin permissions, shared credentials or project grants requires instance-admin authorization, including on automatic updates.
- Show the full dependency tree and effective audience before publishing. Restricted dependencies require independent access or explicit admin authorization for inheritance at link time. Block unresolved access rather than silently expanding membership.
- Higher admin-defined priority wins for compatible defaults. Report incompatible enforced settings, ambiguous database bindings and plugin versions before applying changes. Instance-wide Team locks take precedence.
- Allow direct deployment or trial on a selected test group. Other members stay on the previous revision until promotion of the tested revision. Show results before promotion and support rollback.
- By default, report a failed required install, allow desktop access and retry automatically. A pack marked essential blocks first access until successful provisioning.
- Make agent confirmations configurable by impact. Routine edits can proceed directly. By default present the impact of broad deployments, access changes and destructive operations via `ob-ask confirm`. Apply confirmation only to the reviewed change and audience. Recheck authorization before acting.

## Managed resources and defaults (36–39, 41)

- Schedule each automation per member or once per organization. The latter uses a designated execution account and configurable result recipients. Adding members must not multiply organization runs.
- Choose searchable central OpenViking knowledge, synchronized managed files under `~/workspace/Team/`, or independent editable template copies per resource. Project grants are viewer by default or editor, never project administrator. Preserve independent grants.
- Prefer a central proxy for compatible shared credentials. Direct delivery is an explicit per-credential option labeled as exposing the value to the authorized desktop. Never silently fall back to direct delivery.
- Apply enforced, overridable default or personal policies to new-chat persona, model and reasoning effort, shortcuts and favorites, home widgets, thread folders, bookmarks, language and voice. A member's preference must not change another desktop's settings.

## Organization activity (46)

Provide admin search, filters and CSV export. Record time, actor, human/agent/system origin, affected target and outcome for pack edits, membership and permissions, publishing and rollback, plugin installation and removal, shared credential configuration, synchronization failures and recoveries, imports and exports. Exclude secret values and plugin database contents.
