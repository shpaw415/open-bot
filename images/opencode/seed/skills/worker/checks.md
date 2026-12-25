# Check a Worker plugin without running it

Read the checkout on a running desktop. Confirm `open-bot.plugin.json` has a top-level `worker` and matches the [Worker shape](create.md). A website archive has a separate [release workflow](release.md). Ordinary desktop plugins can execute code during doctor checks.

1. Inspect source and JSON. Follow the [review council](../plugin-creator/review.md) for this exact revision. Include the directive and any required dashboard review. Repeat review after edits. Never use the offline execution exception for Workers.
2. On the updated authoring desktop, run these checks with `DIR` set to the checkout. Stop on failure.

```sh
ob-plugin validate "$DIR" &&
  ob-plugin doctor "$DIR" &&
  ob-plugin council check "$DIR" &&
  ob-plugin test "$DIR"
```

3. Require `ok: true`, `mode: "worker"`, `execution: "static"` and `deployment: "disabled"`. Compare the reported revision, descriptor and `requiresOwnerGrant` with the directive. Check the consumer and provider separately. Inspect `descriptor.objects` for rooms and `descriptor.socket` for live rooms.
4. Report the revision, `councilId` from `ob-plugin council show "$DIR" --json`, outstanding grants and the [owner handoff](manage.md). Static success checks declarations and parses the frozen module. It cannot prove handler behavior, service compatibility or live availability.

Use the [handoff script](automation.md) to match review and report revisions. For a refusal see [diagnostics](debug.md).

An unverified result needs a working control connection. If Worker authoring is unknown, check the desktop CLI, schema and control versions together. Keep API 1.3.0 on the Worker manifest. Never bypass rejection by downgrading the version. Skip `ob-plugin council test`, dev preview, install, packs and marketplace publishing for Workers.

Marketplace Worker distribution is disabled. A review grants no access. For archive checks, point the operator to [offline release inspection](/docs/worker-runtime#marketplace-distribution). Never install third-party code as a local pilot to bypass review.
