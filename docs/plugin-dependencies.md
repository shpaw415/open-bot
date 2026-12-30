# Plugin dependencies and recovery

One account runs one version of each plugin. A dependency asks Open Bot to keep a compatible plugin enabled. Access to APIs, files, secrets and databases still requires its own authorization. See [versioned plugin services](plugin-services.md) to support several interface generations in one release.

## Declare dependencies

Add these fields to the plugin manifest.

```json
{
  "compatibility": { "minApiVersion": "1.3.0" },
  "dependencies": {
    "customers": "^2.1.0",
    "accounting": "1.4.2",
    "pdf-generator": ">=1.2.0 <3.0.0"
  },
  "optionalDependencies": { "email-sender": "^1.0.0" }
}
```

Each map accepts up to 32 different plugin IDs. Use stable numeric triples. An exact release matches only itself. A caret permits upgrades up to the next major version, or the next minor for `^0.Y.Z`. For `^0.0.Z`, only that patch matches. A bounded range includes its lower bound and excludes its upper bound. The two maps cannot overlap. Optional dependencies are reported when absent or incompatible and never cause an automatic installation.

## Publish a plugin with dependencies

Before creating a dev or stable release, check which other plugins supply commands, skills, fixed app targets, embedded dashboards and data. Include every such provider in the manifest. Use `optionalDependencies` only when the plugin works without that integration. A generic file chooser, an npm package or an interface that can be implemented by different providers does not by itself require a plugin ID.

Run `ob-plugin info ID` for each provider in either map. Look for an approved listing and a matching stable version with `pass` under `review.versions`. An older release may satisfy the range. Local installs, dev tags, prereleases and unreviewed versions do not qualify. Publish the provider first if necessary. Fixing a declaration requires fresh source review and tests.

The marketplace checks both maps before taking quota or queuing a review. A mismatch returns HTTP 409 with `dependency_unavailable`, the ID and the requested range. The final verdict checks again in case a provider was withdrawn. Static review can flag direct app calls, dashboard slots and plugin commands in the source it reads. The Creator must also trace indirect calls, aliases and payloads outside the marketplace inspection window. Optional dependencies remain optional for installation.

## Review a change

In Plugins, start an install or update. Review the proposed releases, permissions, setup commands and any consumers that would be outside their declared range. Choose a compatible release, update the consumers first or explicitly accept the listed incompatibilities. Dismiss the proposal to leave the installation untouched.

The equivalent CLI workflow is shown below. Replace `DIGEST` with the value returned by the preview and use `--override` only after explicit acceptance of the listed risks.

```sh
ob-plugin install invoicing --preview
ob-plugin install invoicing --approve-plan DIGEST
ob-plugin dependencies invoicing
ob-plugin dependents accounting
ob-plugin update accounting --version 2.0.0 --preview
ob-plugin update accounting --version 2.0.0 --approve-plan DIGEST --override
ob-plugin check
ob-plugin history accounting
ob-plugin rollback accounting POINT --preview
ob-plugin rollback accounting POINT --approve-plan DIGEST
```

`check` and `doctor --dependencies` return nonzero for required edges outside the declared contract, including accepted overrides. An override records an exception for the current pair of revisions. Changing either side requires a fresh check. It cannot authorize a missing, disabled or failed provider, circular requirements, a license bypass or a managed change. Enable or repair a disabled or failed provider separately.

Control prefers the installed version, then tries approved stable versions newest first, backtracking across shared dependencies. Search stops at 64 selected plugins, 64 catalog reads or 256 search steps. The installation queue checks the account's revisions again before applying the reviewed graph in dependency order. Installing through a stack preflights selected members. Resolve missing dependencies and updates that require separate review in Plugins first.

The dashboard and CLI use `POST /api/plugins/install`. A preview or a change requiring consent returns `dependency_plan` with a digest. Re-submit the original target with `confirm: true`, `dependencyDigest` and, only for accepted conflicts, `override: true`. A changed plan needs fresh approval. Follow the existing operation receipt if the response is interrupted. `GET /api/plugins/dependencies` returns locks, pinned IDs and history without setting values. Background updates pause for required relationships and rolled-back versions.

## Recovery limits

Under Installed, open **Dependencies and history** and review the desired recovery point. Personal stable marketplace upgrades retain up to 64 points per account. Control saves release and artifact identities, dependency locks and non-secret settings. Recovery checks the currently approved release and license again, verifies the manifest and artifact against the stored hashes, and uses the verified artifact cache or fetches matching bytes. A withdrawn or changed release can prevent recovery. A rollback requests previously locked direct dependencies and pins the restored plugin against background updates. An explicit replacement clears that pin.

Recovery is best effort. A failed plan attempts to restore earlier releases together where the manifests have no setup, database, page server, background jobs or other sensitive lifecycle work. Pending page startup is inconclusive. Review the receipt for changes still installed. Open Bot attempts to disable newly added low-risk plugins in reverse order. It leaves their installations in place because uninstall deletes their databases. Database contents, secrets, arbitrary commands and external effects are outside version recovery. Back up state before accepting an irreversible change. For local plugins restore the source and reinstall a reviewed checkout. Keep mutable development tags out of recovery workflows.

Team Packs use their published history for rollback. Only an administrator can publish exceptions between two stable marketplace pins. In the pack editor select the exact provider version under the consumer's compatibility exceptions. A consumer pin can carry `dependencyOverrides` such as `{"accounting":"2.0.0"}`. The exception only applies while that provider version is also managed. Removing access always takes precedence over dependency checks.

## Rollout

Ship control and dashboard together, deploy marketplace validation, and refresh the desktop image for the CLI and seed guides. Check existing plugins that declare a maximum host API below 1.3.0. Account locks and recovery metadata live in `app_settings` and are cleared on desktop or account deletion. No schema migration is needed.
