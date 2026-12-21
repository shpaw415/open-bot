# Diagnose hosting problems

Have the owner choose **Hosting → Sites → Refresh sites → Hosting metrics**. Use counters and sanitized failure summaries. Never collect visitor data, credentials or request bodies.

| Symptom | Check |
| --- | --- |
| No hosting panel or site unavailable | Confirm operator enablement, the dedicated domain, current TLS leaf, proxy and [DNS verification](access.md). Check the live revision and audience. |
| Assets load, API unavailable | Confirm the isolated runtime is active and the exact build, digest and audience are approved. Verify method, literal path and membership. An owner preview serves assets only. |
| HTTP 503 or live retry | Compare Worker quota refusals, dispatch attempts, cold starts and queue time. Per approved site allow 120 calls and six cold starts per fixed minute across HTTP, rooms and aliases. Warm calls may still work. If site refusals stay at zero, ask the operator to check account and control capacity shared with other sites and plugins. Wait before retrying. |
| Site traffic refused | Check the shared 1,200 requests and 128 MiB per minute per site. The live gateway permits eight connections per member per site, 16 per site and 32 overall. |
| Slow after idle | A fresh command may restart Supabase. Pings and replay do not. Mean static processing time excludes public network latency. Restarting the gateway clears its traffic counters. |
| Storage or promotion failure | Inspect storage, retained builds and compatibility with existing notes and room state. Never edit SQLite directly. Have the operator preserve the database, free space elsewhere and use a compatible static maintenance build if needed. |

Restored hosting starts paused. Verify the retained digest, renew domain proofs and obtain fresh viewer grants, sessions, binding approvals and audience confirmation before [reopening](release.md). For plugin alerts, group draining and reauthorization see [incident handoff](manage.md).

Production rollout is on hold. Refer release requests to the [operator checks](/docs/worker-runtime#limited-rollout-and-release-decision). A local pass or 24-hour report never grants access. On a stop decision, have the operator close ingress and verify revocation before retrying.
