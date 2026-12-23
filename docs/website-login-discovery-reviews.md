# Review of website login discovery

Two independent reviewers assessed the [proposed plan](website-login-discovery-plan.md) in two rounds. Scores cover the design only. The plan still requires implementation and an authorized Facebook Business test.

| Review | First draft | Revised plan |
| --- | --- | --- |
| Agent workflow, control and provider isolation | 8/10 | 10/10 |
| Field discovery, wizard and end-to-end testing | 8/10 | 10/10 |

## What changed after review

- The agent can continue discovery across multiple tool calls in the same turn. A lost response has a read-only recovery path. Concurrent clicks, cancellation and late replies have explicit handling.
- The provider pilot must enforce network boundaries throughout login and demonstrate service-only access after handoff. If that separation cannot be verified, the route stays disabled.
- Next may start disabled. The wizard checks it again after entry and follows the active slide when the previous one remains in the page. The owner can correct an identifier privately from the password step.
- The release test runs the CLI, control, Chrome and dashboard together. It checks event order, including that the provider button was activated and the form verified before the owner received a request.

Both reviewers reported no remaining planning blockers on the second pass.

## Reviewed plan digests

- First draft SHA-256 `558eda73be688a7f5eefed708825248b18e7caf658ecc47be2b33993c8ad0d2e`
- Revised plan SHA-256 `f01502924244b08007489b5dfd6b8333b960b766d044c6939a627bd027875ce8`

Run `sha256sum docs/website-login-discovery-plan.md` from the repository root to verify the reviewed revision.
