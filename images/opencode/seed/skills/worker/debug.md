# Diagnose a plugin Worker

Start with the last successful step. On an already running desktop, `ob-plugin status ID` reads installed metadata. For sleeping desktops use the owner's dashboard observations. Avoid live requests, raw logs, request bodies, credentials and automatic retries.

| Symptom | Next check |
| --- | --- |
| Validation fails or reports a page | Check the manifest root, API 1.3.0, one non-executable file, matching entry and direct default function. Remove mixed desktop fields. Check CLI, schema and control versions together. |
| Approved checkout fails the handoff | Compare council and static revisions. Close the approved council. Re-review changed bytes. Never use an old receipt. |
| Static success but no URL | A checkout has no endpoint. Normal startup only probes readiness. Ask the owner to confirm isolated activation, placement and endpoint issuance. |
| Binding unavailable | Compare the [contracts](bindings.md), both active revisions and exact owner grant. After rotation, pause or rollback have the owner check placement and renew affected grants. |
| Conflict or missing acknowledgement | Have the owner inspect **View receipts** before deciding to resend. Keep the original event ID and body for uncertain delivery. A changed body under the same ID conflicts. See [retry rules](webhook.md). |
| 429, 503 or slow dispatch | Respect retry delays. Compare owner and controller limits, queue, cold starts and memory in [operations](production.md). A missing memory sample is unknown. |
| Counts stop or reset fails | Check room migration, membership, method, alarm permission and [socket version](socket.md). Reconnect from the last committed cursor. A v2 room remains unavailable on v1 rollback. |

For interrupted activation compare the operation ID, active digest and revision before [recovery](manage.md). Escalate repeated failures with time window, contract version, sanitized status and counts. For standalone sites use [hosting diagnostics](operations.md).
