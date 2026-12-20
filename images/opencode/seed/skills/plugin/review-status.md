# Check marketplace review

Run `ob-plugin review NAME --version X` for the exact version. Publishing waits up to eight minutes. Two passes run, security and privacy. During a transient failure the CLI says `retrying` while the marketplace retries automatically.

Read the review exit code. 0 is `pass` or `unreviewed`, 1 means `concern` or a final `error`, and 3 still in flight. For exit 3, check again later with the same review command. Never republish to poll.

- On `pass`, [install the approved version](install.md) if requested. Reinstalling `--version beta-1` picks up the new dev release and re-runs setup.
- On `unreviewed`, follow the [human-only flow](audit.md).
- Address a `concern` through the [creator workflow](../plugin-creator/SKILL.md). For a final `error`, fix the cause before [republishing](../plugin-creator/publish.md).
