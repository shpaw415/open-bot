# Automate the review handoff

Use this after the [review and validation steps](checks.md) on a running authoring desktop. Confirm a Worker-only checkout and set `DIR` to its absolute path. Run once per plugin. The owner controls all deployment mutations. Never automate dashboard consent, call owner endpoints or use a desktop install as a shortcut.

This shell block checks the frozen report against a closed council and prints a short handoff. Keep shell tracing off. Treat any error or empty output as a stop.

```sh
(
  set -eu
  : "${DIR:?Set DIR to the reviewed Worker checkout}"
  council=$(ob-plugin council show "$DIR" --json)
  review=$(printf '%s\n' "$council" | jq -ce '
    select(.found == true and .open == false and .approvedAt and .councilId)
    | {councilId, revision}')
  unset council
  ob-plugin council check "$DIR" >/dev/null
  report=$(ob-plugin test "$DIR")
  printf '%s\n' "$report" | jq -e --argjson review "$review" '
    select(.ok == true and .mode == "worker" and .execution == "static"
      and .deployment == "disabled" and .revision == $review.revision
      and (.revision | test("^[a-f0-9]{64}$")))
    | {pluginId, revision, councilId: $review.councilId, requiresOwnerGrant,
       protocol: .descriptor.socket.protocol, deployment}'
)
```

Compare the full descriptor from [checks](checks.md) to the agreed contract. For a pair, include both revisions, method, table and intended placement. For rooms, include version, methods, alarm choice and socket protocol. Keep raw council reports, credentials and payloads out of the handoff.

A revision identifies reviewed files. The staged digest also covers the runtime and image. Have the owner compare both in [deployment management](manage.md). Stop on changes and repeat review for edited files. After owner confirmation, use `ob-plugin status ID` for installed status. Report static approval, activation and live verification separately.
