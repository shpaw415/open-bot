---
name: stack
description: Create, validate, publish, and install OpenBot plugin stacks — curated packs of published Marketplace plugins with a workflow-wide guided tour using ob-stack.
---

## What a Plugin Stack is

A **Plugin Stack** bundles 1–20 already-published Marketplace plugins for a specific workflow, with optional non-secret config presets, a Markdown `workflowGuide`, an optional `/apps` home-screen folder (`layoutFolder`), and 0–6 cross-plugin **Guided Tours** that walk the user through how the plugins work together.

Unlike Team Packs (`ob-pack`, Team mode admin-only governance), Plugin Stacks work in both Personal and Team modes, contain zero executable code or secrets, and can be exported as portable JSON or published directly to the Marketplace.

## Creating a Plugin Stack with the user

1. **Clarify the workflow and plugins**:
   - Search existing Marketplace plugins with `ob-plugin search QUERY` or check installed ones with `ob-plugin list`.
   - Confirm the stack name, description, and exact list of Marketplace plugins (including any `optional: true` add-ons, optional stable semver pins, and each plugin's `role` in the workflow). Never silently add plugins or embed secrets in `defaultSettings`.
2. **Discover tour targets across the stack's plugins**:
   - Run `ob-stack tour-targets PLUGIN_A PLUGIN_B ...` to inspect every member plugin's app pages (`/<pluginId>:<tabId>`) and declared `dashboard.tourTargets`.
   - Author a cohesive workflow tour (`trigger: "install"` for the primary walkthrough) mixing non-admin host pages (`/apps`, `/chat`, `/automations`, `/projects`, `/config/plugins`) with the member plugins' app pages and declared targets. Whole-page stops (`target: "page"` or omitted) work even on plugins that do not declare granular `tourTargets`. Never invent CSS selectors, callbacks, or `/admin` steps.
3. **Validate and save**:
   - Write the JSON manifest (`schemaVersion: 1`, `id`, `name`, `version`, `description`, `author`, `category`, `tags`, `plugins[]`, optional `workflowGuide`, `layoutFolder`, `tours[]`).
   - Run `ob-stack validate FILE` — this checks schema, Marketplace approval status, non-secret `defaultSettings`, and every tour step against the real plugin manifests.
   - Save with `ob-stack create FILE` (or `ob-stack update ID FILE`).
4. **Optional Marketplace publishing**:
   - Only publish when the user asks: `ob-stack publish ID [--notes "Initial release"]`.

## Installing a Plugin Stack safely

1. Run `ob-stack preview ID [--source market|local]` first to resolve every member plugin, aggregated permissions, setup commands, paid/unreviewed callouts, and the `stackReviewDigest`.
2. **Never bypass consent**:
   - Present the plugin list, aggregated permissions, any paid plugins, and any setup commands to the user via `ob-ask confirm` before installing.
   - If the preview shows any `unreviewed` oversized plugin, do **not** attempt to install it from the CLI (it is human-only); direct the user to **Plugins → Stacks** in the Dashboard to review and confirm it manually.
3. After explicit user approval, install using the reviewed digest:
   ```sh
   ob-stack install ID --digest "$DIGEST" [--source market|local] [--exclude optional-plugin] --yes
   ```
   Do not blindly replay an ambiguous install; inspect `ob-stack install-status OP_ID` first.
4. Once installed, if the stack includes a workflow tour, offer it directly with `ob-tour offer stack.<stackId>.<tourId>` (on its own line, outside code) and tell the user about any pending plugin settings (`ob-plugin guide <id>`).

## Removing a stack

- `ob-stack remove ID` removes stack tracking and its workflow tour while keeping all installed plugins.
- `ob-stack remove ID --with-plugins` also uninstalls plugins that were installed *solely* by this stack (pre-existing, shared, and Team Pack managed plugins are always preserved). Confirm before passing `--with-plugins`.
