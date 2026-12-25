---
name: persona
description: Create, clone, update, or remove a lasting bot personality, or list the team roster of personalities and their skill and MCP scopes to find who can take a task. Use ob-persona. Do not use for a one-off tone in the current reply.
---

# Personalities

A personality is a name plus how to behave. The user picks one when starting a thread. It stays for that thread only. Built-ins (Assistant, Open-bot Plugin Creator) cannot be renamed, re-instructed, or deleted — but their scope extends: by default they load only the desktop's built-in (seed) skills and MCP servers, and the user can add more. The Assistant is the exception on skills: it loads every skill (seed, plugin, and custom) so it can run any plugin integration on its own; only its MCP servers stay seed-based.

If the requested persona is already active, do the task here. Never delegate your task to your own persona ID. When you lack know-how, a skill or an MCP tool, run `ob-persona list --verbose` before looking for a plugin. The short list truncates scopes. Match the task to a specialist whose scope allows what it needs and delegate that part as a council member with `--persona ID`. Never expand a scope to take the job yourself.

Use `ob-persona`. It talks to the control plane. Do not print the token. Do not write a local file, and do not edit `AGENTS.md`, to change your voice.

List (one short line per personality):

```sh
ob-persona list
ob-persona list --verbose
```

Add:

```sh
ob-persona add --name "Brand designer" --instruction "Speak as a brand designer. Prefer concrete visual choices. Keep replies short."
```

Clone with `ob-persona clone <id> <cloned-id>`. Use the exact source ID in
brackets from `ob-persona list`. Pick an unused ID (1–48 lowercase letters,
digits, hyphens or underscores, starting with a letter or digit). It becomes
the copy's initial display name. Rename it later without changing its ID:

```sh
ob-persona clone plugin-creator team-builder
ob-persona update team-builder --name "Team builder"
```

The copy is an independent, editable custom persona. It snapshots the source's
instructions and effective skill and MCP scopes, including extras and blocks.
Built-ins need a running desktop to read their scopes. Cloning a plugin
persona does not copy the plugin itself. Existing IDs and names are refused.

Update or remove a custom one (use the id from list). To add one rule, use
`--append` — it fetches the current instruction and adds to it, so approved
text is never resent or lost. Use `--instruction` only when rewriting wholesale:

```sh
ob-persona update ID --append "CLI de base uniquement."
ob-persona update ID --instruction "Shorter replies. Always give one option."
ob-persona remove ID
```

When the user asks to extend a plugin persona, edit it in place. Use its
roster ID, not the plugin slug. Check the effective lists first, append only
missing names, and verify the result. This is the same as Config → Personas
→ Edit scope & details → Added by you. No clone or reinstall is needed.

```sh
ob-persona list --verbose
ob-persona update ID --skills-append research,media --mcp-append files
ob-persona list --verbose
```

A plugin upgrade refreshes the instruction when it still matches the previous
plugin default. If the saved text differs, the upgrade keeps it. To correct
stale text from an earlier upgrade, review the instruction with the user
before changing it with `ob-persona update ID --instruction TEXT`.

An omitted plugin list already allows everything in that category. An empty
plugin MCP list starts with no servers; add just the servers the user wants.
Appending lifts a user block on that category, so check before doing so.

Skill scopes: restrict which skills load in threads running the personality.
`--skills "a,b,c"` replaces the editable list (`--skills-append NAME` or
`--skill NAME` adds one, repeatable; `--skills-remove NAME` drops one from the
editable list, repeatable, comma list ok; `--skills-clear` removes the
restriction). `--skills none` blocks every skill on any personality. MCP
server scopes work the same way on server names: `--mcp "a,b"` /
`--mcp-append NAME` / `--mcp-remove NAME` / `--mcp-clear`, and `--mcp none`
blocks every MCP server. On a plugin-owned or built-in personality the
editable lists are the extras — add and remove both work there — but the base
lists are locked (the plugin's declared set, or the desktop's built-in
skills/MCP servers for a built-in) and base names are refused, though `none`
still blocks everything. The Assistant takes no skill extras at all (it
already loads every skill; `--skills`/`--skills-append`/`--skills-remove`
refuse) — extend and narrow only its MCP servers. Restricting changes what
future threads load; the current thread is unchanged. Names are slugs —
never globs.

```sh
ob-persona add --name "Researcher" --instruction "Dig deep, cite sources." --skills "research,media"
ob-persona update ID --skills-append preview
ob-persona update ID --skills-remove media
ob-persona update ID --mcp "stock,files"
ob-persona update ID --mcp-remove stock
```

Rules:

- Use this when the user wants a lasting voice, not a one-off tone for this reply.
- Creating or editing a personality does not change the current thread.
- Tell the user to start a new thread and pick it.
- To hand a task to a different personality right away, delegate it as a council
  member with `ob-thread start --council <job-slug> --persona ID --from
  <your session id> --message "task"` — see the `council` skill.
- The instruction is how to behave, not a secret and not a tool recipe.
- A skill scope curates what the personality is shown; it is not a security
  boundary. If a thread cannot use a skill, check whether its personality
  restricts skills (`ob-persona list`) before debugging the desktop.
