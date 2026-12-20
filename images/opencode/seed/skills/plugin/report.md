# Route a plugin problem

- **Using an installed plugin.** Follow the [improve skill](../improve/SKILL.md) and use `ob-improve add --plugin <id> ...`. Reports are deduplicated across instances, tracked in Reports and sent to the creator’s marketplace queue.
- **Developing or stress-testing a local checkout.** Use `ob-report` with the [report skill](../report/SKILL.md). Findings stay on this desktop and can be referenced as `@reports/<slug>`.
- **Explicit GitHub request.** `ob-plugin issue <id> "Title" "Details"` files directly on the plugin repository. It is rate-limited, not deduped. For a marketplace discussion use `ob-plugin comment <id> "..."` instead.

Do not include private data or credentials in a report.
