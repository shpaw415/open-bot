import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  PLUGIN_ACTION_CONTEXTS,
  PLUGIN_DB_COLUMNS_MAX,
  PLUGIN_DB_INDEXES_MAX,
  PLUGIN_DB_NAME_PATTERN,
  PLUGIN_DB_TABLES_MAX,
  PLUGIN_DB_TYPES,
} from "./database"
import {
  AGENT_NAME_PATTERN,
  APP_EXTENSION_PATTERN,
  COMMAND_PATTERN,
  FILE_NAME_PATTERN,
  GITHUB_REPO_PATTERN,
  MCP_NAME_PATTERN,
  PAGE_START_TIMEOUT_DEFAULT_SECONDS,
  PAGE_START_TIMEOUT_MAX_SECONDS,
  PAGE_START_TIMEOUT_MIN_SECONDS,
  PLUGIN_ACTION_WIDTH_MAX,
  PLUGIN_ACTION_WIDTH_MIN,
  PLUGIN_CONFIG_TYPES,
  PLUGIN_HOOK_EVENTS,
  PLUGIN_ID_PATTERN,
  PLUGIN_PRICING_MODELS,
  PLUGIN_VERSION_PATTERN,
  PLUGIN_API_VERSION_PATTERN,
  PRICE_MAX_CENTS,
  PRICE_MIN_CENTS,
  REVIEW_PAYLOAD_FILE_CHARS,
  REVIEW_PAYLOAD_TOTAL_CHARS,
  REVIEW_TAR_PATH_MAX,
  SLUG_PATTERN,
  TAB_EXTENSIONS_MAX,
  TAB_ICON_MAX_LENGTH,
  TOOL_GLOB_PATTERN,
} from "./manifest"
import { EXTENSION_PATTERN } from "./shell"
import { unknownManifestFields } from "./unknown-fields"
import { vendoredEntryError } from "./vendored-npm"

type Schema = Record<string, any>

// Regex literals keep an escaped "/" in .source (\/) while JSON stores it raw.
const source = (pattern: string) => pattern.replace(/\\\//g, "/")

const schema = JSON.parse(
  readFileSync(
    join(import.meta.dir, "../schema/open-bot.plugin.schema.json"),
    "utf8",
  ),
) as Schema

// The schema is the authoring surface (editors + the desktop agent). It must
// not drift from the authoritative validator constants in manifest.ts.
describe("plugin schema", () => {
  const top = schema.properties

  test("mirrors the validator patterns", () => {
    expect(top.id.pattern).toBe(PLUGIN_ID_PATTERN.source)
    expect(top.version.pattern).toBe(PLUGIN_VERSION_PATTERN.source)
    expect(top.compatibility.required).toEqual(["minApiVersion"])
    expect(top.compatibility.additionalProperties).toBe(false)
    expect(top.compatibility.properties.minApiVersion.pattern).toBe(PLUGIN_API_VERSION_PATTERN.source)
    expect(top.compatibility.properties.maxApiVersion.pattern).toBe(PLUGIN_API_VERSION_PATTERN.source)
    expect(new RegExp(top.version.pattern).test("beta-1")).toBe(true)
    expect(new RegExp(top.version.pattern).test("1.2.3-beta.1")).toBe(true)
    expect(new RegExp(top.version.pattern).test("1.0")).toBe(false)
    expect(source(top.repo.pattern)).toBe(source(GITHUB_REPO_PATTERN.source))
    const slug = SLUG_PATTERN.source
    expect(top.permissions.properties.vaultRead.items.pattern).toBe(slug)
    expect(top.skills.items.properties.name.pattern).toBe(slug)
    expect(top.personas.items.properties.skills.items.pattern).toBe(slug)
    expect(top.personas.items.properties.skills.maxItems).toBe(64)
    expect(top.personas.items.properties.mcp.items.pattern).toBe(
      MCP_NAME_PATTERN.source,
    )
    expect(top.personas.items.properties.mcp.maxItems).toBe(16)
    expect(top.tools.items.properties.name.pattern).toBe(slug)
    expect(top.configs.items.properties.key.pattern).toBe(slug)
    expect(top.dashboard.properties.tabs.items.properties.id.pattern).toBe(slug)
    expect(
      top.dashboard.properties.tabs.items.properties.extensions.maxItems,
    ).toBe(TAB_EXTENSIONS_MAX)
    expect(
      source(
        top.dashboard.properties.tabs.items.properties.extensions.items.pattern,
      ),
    ).toBe(source(APP_EXTENSION_PATTERN.source))
    expect(
      top.dashboard.properties.mentions.items.properties.section.pattern,
    ).toBe(slug)
    expect(top.textbox.properties.renderers.items.properties.type.pattern).toBe(
      slug,
    )
    expect(top.textbox.properties.buttons.items.properties.id.pattern).toBe(
      slug,
    )
    expect(top.files.items.properties.name.pattern).toBe(
      FILE_NAME_PATTERN.source,
    )
    expect(top.dashboard.properties.pages.properties.entry.pattern).toBe(
      FILE_NAME_PATTERN.source,
    )
    expect(top.dashboard.properties.pages.properties.public.type).toBe(
      "boolean",
    )
    // The page-server lifecycle knobs mirror the validator: a boolean and the
    // cold-start budget's integer window.
    const pages = top.dashboard.properties.pages.properties
    expect(pages.alwaysOn.type).toBe("boolean")
    expect(pages.startTimeoutSeconds.type).toBe("integer")
    expect(pages.startTimeoutSeconds.minimum).toBe(
      PAGE_START_TIMEOUT_MIN_SECONDS,
    )
    expect(pages.startTimeoutSeconds.maximum).toBe(
      PAGE_START_TIMEOUT_MAX_SECONDS,
    )
    expect(pages.startTimeoutSeconds.description).toContain(
      `Default ${PAGE_START_TIMEOUT_DEFAULT_SECONDS}`,
    )
    expect(
      source(top.textbox.properties.commands.items.properties.command.pattern),
    ).toBe(source(COMMAND_PATTERN.source))
    const agentNames = top.opencode.properties.agents.propertyNames
    expect(agentNames.pattern).toBe(AGENT_NAME_PATTERN.source)
    expect(agentNames.not.enum).toEqual([
      "build",
      "plan",
      "general",
      "title",
      "namer",
    ])
    expect(
      top.opencode.properties.agentTools.additionalProperties.propertyNames
        .pattern,
    ).toBe(TOOL_GLOB_PATTERN.source)
    // Split-pane actions and the synced database mirror the validator.
    const actions = top.dashboard.properties.actions.items.properties
    expect(actions.id.pattern).toBe(slug)
    expect(actions.context.items.enum).toEqual([...PLUGIN_ACTION_CONTEXTS])
    expect(actions.width.minimum).toBe(PLUGIN_ACTION_WIDTH_MIN)
    expect(actions.width.maximum).toBe(PLUGIN_ACTION_WIDTH_MAX)
    const database = top.dashboard.properties.database.properties.tables.items
    expect(database.properties.name.pattern).toBe(PLUGIN_DB_NAME_PATTERN.source)
    expect(database.properties.columns.items.properties.name.pattern).toBe(
      PLUGIN_DB_NAME_PATTERN.source,
    )
    expect(database.properties.columns.items.properties.type.enum).toEqual([
      ...PLUGIN_DB_TYPES,
    ])
  })

  test("mirrors the validator limits", () => {
    expect(top.name.maxLength).toBe(64)
    expect(top.description.maxLength).toBe(500)
    expect(top.author.maxLength).toBe(64)
    expect(top.category.maxLength).toBe(32)
    expect(top.tags.maxItems).toBe(8)
    expect(top.pricing.properties.model.enum).toEqual(PLUGIN_PRICING_MODELS)
    expect(top.pricing.properties.amount.minimum).toBe(PRICE_MIN_CENTS)
    expect(top.pricing.properties.amount.maximum).toBe(PRICE_MAX_CENTS)
    expect(top.skills.items.properties.description.maxLength).toBe(1024)
    expect(top.skills.items.properties.body.maxLength).toBe(65536)
    expect(top.skills.items.properties.group.maxLength).toBe(48)
    expect(top.personas.items.properties.instruction.maxLength).toBe(2000)
    expect(top.personas.items.properties.skills.maxItems).toBe(64)
    expect(top.cron.items.properties.message.maxLength).toBe(8000)
    expect(top.cron.items.properties.run.enum).toEqual([
      "prompt",
      "script",
      "both",
      "auto",
    ])
    expect(top.cron.items.properties.script.maxLength).toBe(16000)
    expect(top.cron.items.required).toEqual(["name"])
    expect(top.cron.items.oneOf).toEqual([
      { required: ["everySeconds"] },
      { required: ["cronExpr"] },
    ])
    expect(top.cron.items.properties.everySeconds.minimum).toBe(60)
    expect(top.cron.items.properties.everySeconds.maximum).toBe(31536000)
    expect(top.tools.items.properties.content.maxLength).toBe(65536)
    expect(top.files.maxItems).toBe(128)
    expect(top.configs.maxItems).toBe(64)
    expect(top.configs.items.properties.type.enum).toEqual(PLUGIN_CONFIG_TYPES)
    expect(top.configs.items.properties.options.maxItems).toBe(16)
    expect(top.configs.items.properties.options.items.maxLength).toBe(100)
    expect(top.hooks.maxItems).toBe(8)
    expect(top.hooks.items.properties.event.enum).toEqual(PLUGIN_HOOK_EVENTS)
    expect(top.hooks.items.properties.message.maxLength).toBe(2000)
    expect(
      top.dashboard.properties.tabs.items.properties.dataUrl.maxLength,
    ).toBe(200)
    expect(top.dashboard.properties.tabs.items.properties.icon.maxLength).toBe(
      TAB_ICON_MAX_LENGTH,
    )
    expect(
      top.dashboard.properties.tabs.items.properties.pollSeconds.minimum,
    ).toBe(5)
    expect(
      top.dashboard.properties.tabs.items.properties.pollSeconds.maximum,
    ).toBe(3600)
    expect(top.dashboard.properties.mentions.maxItems).toBe(4)
    expect(
      top.dashboard.properties.mentions.items.properties.label.maxLength,
    ).toBe(32)
    expect(
      top.dashboard.properties.mentions.items.properties.path.maxLength,
    ).toBe(200)
    expect(top.dashboard.properties.actions.maxItems).toBe(8)
    expect(
      top.dashboard.properties.actions.items.properties.label.maxLength,
    ).toBe(48)
    expect(
      top.dashboard.properties.actions.items.properties.icon.maxLength,
    ).toBe(TAB_ICON_MAX_LENGTH)
    expect(top.dashboard.properties.database.properties.tables.maxItems).toBe(
      PLUGIN_DB_TABLES_MAX,
    )
    expect(
      top.dashboard.properties.database.properties.tables.items.properties
        .columns.maxItems,
    ).toBe(PLUGIN_DB_COLUMNS_MAX)
    expect(
      top.dashboard.properties.database.properties.tables.items.properties
        .indexes.maxItems,
    ).toBe(PLUGIN_DB_INDEXES_MAX)
    expect(top.setup.properties.commands.maxItems).toBe(16)
    expect(top.setup.properties.commands.items.maxLength).toBe(500)
    expect(
      top.textbox.properties.commands.items.properties.template.maxLength,
    ).toBe(2000)
    expect(top.opencode.properties.agentsMd.maxLength).toBe(4000)
    expect(schema.required).toEqual([
      "id",
      "name",
      "version",
      "description",
      "author",
      "repo",
      "category",
    ])
  })

  test("rejects unknown top-level keys", () => {
    expect(schema.additionalProperties).toBe(false)
    expect(top.$schema).toBeDefined()
  })

  test("every object the schema closes is enforced by the validator", () => {
    // A value shaped like the schema, with one stray key in every object of
    // it. The validator must report exactly as many stray keys as the schema
    // closes objects (per place an object sits), so a section added to the
    // schema later is enforced without a list to keep in step.
    const defs = (schema.$defs ?? {}) as Schema
    type Node = {
      $ref?: string
      properties?: Schema
      items?: Node
      additionalProperties?: unknown
    }
    const deref = (node: Node): Node =>
      node.$ref ? (defs[node.$ref.replace("#/$defs/", "")] as Node) : node
    const placeholder = (node: Node): unknown => {
      const current = deref(node)
      if (current.properties) {
        return Object.fromEntries(
          Object.entries(current.properties).map(([key, child]) => [
            key,
            placeholder(child as Node),
          ]),
        )
      }
      return current.items ? [placeholder(current.items)] : null
    }
    const closed = (node: Node): number => {
      const current = deref(node)
      const inside = current.properties
        ? Object.values(current.properties)
        : current.items
          ? [current.items]
          : []
      return (
        (current.additionalProperties === false ? 1 : 0) +
        inside
          .map((child) => closed(child as Node))
          .reduce((sum, count) => sum + count, 0)
      )
    }
    const manifest = placeholder(schema as Node)
    let objects = 0
    const stray = (value: unknown) => {
      if (Array.isArray(value)) {
        for (const item of value) stray(item)
      } else if (value && typeof value === "object") {
        objects++
        for (const child of Object.values(value)) stray(child)
        ;(value as Record<string, unknown>).zzUnknown = 1
      }
    }
    stray(manifest)

    // Unfiltered: a key the schema defines that came back as unknown would
    // be a false positive, so every report must be the stray key itself.
    const reported = unknownManifestFields(manifest)
    expect(objects).toBeGreaterThanOrEqual(23)
    expect(closed(schema as Node)).toBe(objects)
    expect(reported).toHaveLength(objects)
    expect(reported.every((field) => field.key === "zzUnknown")).toBe(true)
    // The top level and the deepest closed card are both among them.
    const paths = reported.map((field) => field.path)
    expect(paths).toContain("zzUnknown")
    expect(paths).toContain("textbox.renderers[0].spec[0].zzUnknown")
  })

  test("the schema stays inside the keywords the walker reads", () => {
    // The pin above shares the walker's blind spot by construction: both
    // read the same subset of JSON Schema. This walks every keyword the
    // schema could close an object with and asserts that subset is all it
    // needs — a closure written through allOf/if/then, a `$ref` with
    // siblings, or `unevaluatedProperties` would pass the pin and be missed
    // by the validator.
    const defs = (schema.$defs ?? {}) as Schema
    const reachable = new Set<Schema>()
    const closedNodes: Schema[] = []
    const throughWalker = (node: Schema): void => {
      if (!node || typeof node !== "object" || reachable.has(node)) return
      reachable.add(node)
      if (node.$ref) throughWalker(defs[node.$ref.replace("#/$defs/", "")])
      for (const child of Object.values(node.properties ?? {}) as Schema[])
        throughWalker(child)
      if (node.items) throughWalker(node.items)
      if (
        node.additionalProperties &&
        typeof node.additionalProperties === "object"
      )
        throughWalker(node.additionalProperties as Schema)
    }
    throughWalker(schema)
    for (const def of Object.values(defs)) throughWalker(def)

    const visit = (node: Schema, where: string): void => {
      if (!node || typeof node !== "object") return
      if (node.$ref) {
        expect(node.$ref, where).toMatch(/^#\/\$defs\/[\w-]+$/)
        expect(
          defs[node.$ref.replace("#/$defs/", "")],
          `${node.$ref} at ${where}`,
        ).toBeTruthy()
        // A validator reads the keywords beside a `$ref`; the walker does not.
        expect(
          Object.keys(node).filter((key) => key !== "$ref"),
          `keywords beside ${node.$ref} at ${where}`,
        ).toEqual([])
      }
      if (node.additionalProperties === false) closedNodes.push(node)
      for (const [key, child] of Object.entries(node.properties ?? {}) as [
        string,
        Schema,
      ][])
        visit(child, `${where}.${key}`)
      if (node.items) visit(node.items, `${where}[]`)
      if (
        node.additionalProperties &&
        typeof node.additionalProperties === "object"
      )
        visit(node.additionalProperties as Schema, `${where}{key}`)
      for (const keyword of ["allOf", "anyOf", "oneOf"])
        for (const [index, child] of (node[keyword] ?? []).entries())
          visit(child, `${where}|${keyword}[${index}]`)
      for (const keyword of ["if", "then", "else", "not"])
        if (node[keyword]) visit(node[keyword], `${where}|${keyword}`)
      // Keywords that could close an object or make a key known without
      // the walker seeing it. (`propertyNames` only constrains the names of
      // a free map — the validator checks those itself.)
      for (const keyword of [
        "unevaluatedProperties",
        "patternProperties",
        "prefixItems",
        "dependentSchemas",
      ])
        expect(node[keyword], `${keyword} at ${where}`).toBeUndefined()
    }
    visit(schema, "<root>")
    for (const [name, def] of Object.entries(defs))
      visit(def, `#/$defs/${name}`)

    expect(closedNodes.length).toBeGreaterThanOrEqual(23)
    for (const node of closedNodes) {
      // Reached the way the walker reaches nodes, and closed on a node that
      // itself names its properties (not through a composed keyword).
      expect(reachable.has(node)).toBe(true)
      expect(
        node.properties,
        "a closed object with no named properties",
      ).toBeTruthy()
    }
  })

  test("files[] docs tell the review-caps and exec truth", () => {
    // The schema is author-facing documentation: the exec flag must not claim
    // a default the installers don't implement, and the source description
    // must state the security-review window instead of a storage limit.
    const sourceDesc = (
      top.files.items.properties.source.description as string
    ).replace(/,/g, "")
    expect(sourceDesc).toContain(String(REVIEW_PAYLOAD_FILE_CHARS))
    expect(sourceDesc).toContain(String(REVIEW_PAYLOAD_TOTAL_CHARS))
    expect(sourceDesc).toContain(String(REVIEW_TAR_PATH_MAX))
    expect(sourceDesc).not.toContain("10 MB")
    expect(top.files.items.properties.exec.description).toContain("executable")
    // Both installers treat an omitted exec as executable
    // (`exec !== false`, then chmod 755 — plugin-artifact.ts, plugins-apply.ts
    // and docker.ts's syncPluginFiles): the schema must not claim another
    // default. It said false here while its own description said true.
    expect(top.files.items.properties.exec.default).toBe(true)
    expect(top.tools.items.properties.exec.default).toBe(true)
  })

  test("a vendored entry is a plain payload in the schema too: exec is required false, and CONFIG.md never declares one", () => {
    // An omitted exec is executable (the test above), so a vendored entry
    // that omits it says nothing true: the schema requires the flag, false.
    // The config guide is reviewed whatever its bytes say, and never
    // declares a vendored file.
    const item = top.files.items
    expect(item.if).toEqual({ required: ["vendored"] })
    expect(item.then).toEqual({
      required: ["exec"],
      properties: {
        exec: { const: false },
        source: { not: { const: "CONFIG.md" } },
      },
    })
    expect(item.properties.vendored.additionalProperties).toBe(false)
    // The validator says the same of what one entry shows, and more: the
    // page server and the dashboard UI entry are refused there alone —
    // which file they are is not visible from the entry.
    const declaration = {
      name: "katex",
      version: "0.19.1",
      path: "dist/katex.mjs",
    }
    expect(
      vendoredEntryError(
        {
          name: "katex",
          source: "vendor/katex.mjs",
          exec: undefined,
          vendored: declaration,
        },
        {},
      ),
    ).toContain("exec: false")
    expect(
      vendoredEntryError(
        {
          name: "config",
          source: "CONFIG.md",
          exec: false,
          vendored: declaration,
        },
        {},
      ),
    ).toContain('"CONFIG.md"')
    expect(
      vendoredEntryError(
        {
          name: "server.ts",
          source: "server/server.ts",
          exec: false,
          vendored: declaration,
        },
        { dashboard: { pages: { entry: "server.ts" } } },
      ),
    ).toContain('"server.ts"')
  })
})

test("Worker fields, routes and limits mirror the static SDK contract", async () => {
  const kit = await import("./worker")
  const props = schema.properties.worker.properties
  const defs = schema.$defs
  expect(props.entry.pattern).toBe(kit.WORKER_ENTRY.source)
  expect(props.triggers.items.properties.path.pattern).toBe(
    source(kit.WORKER_PATH.source),
  )
  expect(defs.workerInterface.pattern).toBe(kit.WORKER_INTERFACE.source)
  expect(defs.workerBinding.pattern).toBe(kit.WORKER_BINDING.source)
  expect(defs.workerName.pattern).toBe(kit.WORKER_NAME.source)
  expect(defs.workerShape.maxProperties).toBe(kit.WORKER_FIELDS_MAX)
  for (const list of [
    props.imports,
    props.exports,
    props.triggers,
    props.imports.items.properties.methods,
    props.exports.items.properties.methods,
  ]) {
    expect(list.minItems).toBe(1)
    expect(list.maxItems).toBe(kit.WORKER_ITEMS_MAX)
  }
  expect(
    schema.allOf[0].then.properties.compatibility.properties.minApiVersion
      .const,
  ).toBe(kit.WORKER_API_VERSION)
})
