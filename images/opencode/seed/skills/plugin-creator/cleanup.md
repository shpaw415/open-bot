# Cleanup

After all reviewers approve and the installed checks and stress tests pass, complete Cleanup before handing over a local plugin or publishing a dev or stable release.

1. **Check the plugin.** Remove mock data, fake responses, demo seeds and sample records from normal startup, UI, tools and API output. Use real results or an honest empty, setup or error state. Keep isolated test fixtures, documentation examples and temporary guided tour simulations.
2. **Check the revision.** If you edited the checkout, stop here. Get fresh approval through [review](review.md), repeat the [test ladder](testing.md) including reinstall and stress tests, then run Cleanup again. Never patch an installed copy.
3. **Remove test leftovers.** Follow the [data-safety rule](testing.md#the-data-safety-rule-non-negotiable) for disposable test directories. On an installed plugin, use its normal controls to remove only unchanged records or files you can trace to this run by exact ID or path. Never reset storage, clear a table or delete user data. Leave anything uncertain untouched and report it.
4. **Verify.** Reload the installed plugin or rerun its read-only command. Check that test records are gone and stay gone, real data is intact and a fresh isolated run shows no fake results. Confirm `ob-plugin council check DIR` still passes. Report any unresolved cleanup before claiming the plugin is ready.
5. **Confirm the project before handoff.** Run `ob-plugin project DIR` for the checkout you built. On an older desktop, check the full path with `ob-project list`, use `ob-project add --path DIR` only if missing, then verify again. Preserve renamed projects and leave unrelated folders alone. If registration still fails, report the saved folder and the error separately from installation status. Never claim the project is listed without confirmation.

After cleanup rerun `ob-plugin verify ID --json` against all requested workflows. Leave a blocked or failing result visibly incomplete. Recheck the installed revision after any edit.
