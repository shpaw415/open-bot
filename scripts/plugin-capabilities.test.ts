import { afterEach, expect, spyOn, test } from "bun:test"
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import services from "../examples/inference-services/open-bot.plugin.json"
import stock from "../examples/stock-dashboard-react/open-bot.plugin.json"
import { parseInspection } from "../packages/plugin-kit/src/creator-capabilities"
import {
  parsePluginManifest,
  pluginPermissionSummary,
} from "../packages/plugin-kit/src/manifest"
import { describeDraft, inspectCheckout } from "./plugin-capabilities"
import { inspectIntents } from "./plugin-capability-intents"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})
function project() {
  const root = mkdtempSync(join(tmpdir(), "capability-test-"))
  roots.push(root)
  const dir = join(root, "stock")
  mkdirSync(join(dir, "server"), { recursive: true })
  const manifest = join(dir, "open-bot.plugin.json")
  writeFileSync(manifest, JSON.stringify(stock))
  for (const f of stock.files) writeFileSync(join(dir, f.source), "")
  return {
    root,
    dir,
    manifest,
    main: join(dir, "server/main.tsx"),
    read: () => inspectCheckout(root, "stock"),
  }
}
test("all five verbs, directed requests and the shared preset without running the checkout", () => {
  const { read, main, dir } = project()
  writeFileSync(
    join(dir, "server/csv.ts"),
    readFileSync(
      join(
        import.meta.dir,
        "../images/opencode/seed/skills/intent/low-stock.ts",
      ),
    ),
  )
  writeFileSync(
    main,
    `
    import {lowStockSpec as preset,lowStockRequest} from "./csv"
    throw Error("must not run")
    ob.apps.handle("data.open",preset,handler)
    ob.apps.handle("data.import",{accepts:["text/csv","data/table"],description:"private fixture"},handler)
    ob.apps.handle("data.edit",{accepts:["text/plain"]},handler)
    ob.apps.handle("data.convert",{accepts:["text/plain"],produces:["text/html"]},handler)
    ob.apps.handle("data.pick",{produces:[{format:"file/ref",mimeTypes:["image/*"]}]},handler)
    ob.apps.request({intent:"data.import",payload:makePayload()})
    ob.apps.request(lowStockRequest(3))
  `,
  )
  const report = read()
  const raw = JSON.stringify(report)
  expect(raw).not.toContain("private fixture")
  expect(raw).not.toContain("must not run")
  expect(raw).not.toContain("server/")
  expect(parseInspection(raw)).toEqual(report)
  expect(report.facts?.incoming).toHaveLength(5)
  expect(report.facts?.incoming[0]?.accepts).toEqual([{ format: "data/json" }])
  expect(report.facts?.incoming[2]?.produces).toEqual([
    { format: "text/plain" },
  ])
  expect(report.facts?.incoming[4]?.produces[0]?.mimeTypes).toEqual(["image/*"])
  expect(report.facts?.outgoing).toEqual(["data.import"])
  expect(report.facts?.partial).toBe(true)
})
test("the React resolver excludes default executables and never falls back when its chosen source is skipped", () => {
  const { dir, main, manifest, read } = project()
  const file = { name: "csv.tsx", source: "server/csv.tsx" }
  const module = join(dir, file.source)
  writeFileSync(
    main,
    'import {preset} from "./csv"; ob.apps.handle("data.import",preset,fn)',
  )
  writeFileSync(
    join(dir, "server/csv.ts"),
    'export const preset={accepts:["text/csv"]}',
  )
  writeFileSync(module, 'export const preset={accepts:["data/json"]}')
  writeFileSync(
    manifest,
    JSON.stringify({ ...stock, files: [...stock.files, file] }),
  )
  expect(read().facts?.incoming[0]?.accepts).toEqual([{ format: "text/csv" }])
  writeFileSync(
    manifest,
    JSON.stringify({
      ...stock,
      files: [...stock.files, { ...file, exec: false }],
    }),
  )
  expect(read().facts?.incoming[0]?.accepts).toEqual([{ format: "data/json" }])
  writeFileSync(module, " ".repeat(512 * 1024 + 1))
  const skipped = read()
  expect(skipped.facts?.partial).toBe(true)
  expect(skipped.facts?.incoming).toEqual([])
  rmSync(module)
  expect(read().facts?.incoming).toEqual([])
})
test("competing spec imports follow the React builder and remain partial without a known resolver", () => {
  const scan = (path: string, react = true) =>
    inspectIntents(
      new Map([
        [
          "ui/main.tsx",
          `import {preset} from "${path}"; ob.apps.handle("data.import",preset,fn)`,
        ],
        ["ui/spec.ts", 'export const preset={accepts:["text/csv"]}'],
        ["ui/spec.tsx", 'export const preset={accepts:["data/json"]}'],
        ["ui/spec/index.tsx", 'export const preset={accepts:["data/table"]}'],
      ]),
      react,
    )
  expect(scan("./spec").incoming[0]?.accepts).toEqual([{ format: "data/json" }])
  expect(scan("./spec.js").incoming[0]?.accepts).toEqual([
    { format: "text/csv" },
  ])
  expect(scan("./spec/").incoming[0]?.accepts).toEqual([
    { format: "data/table" },
  ])
  expect(scan("./spec", false)).toEqual({
    incoming: [],
    outgoing: [],
    partial: true,
  })
})

test("discovery, comments, computed handlers, broken syntax and invalid formats never count as receivers", () => {
  const shadow = inspectIntents(
    new Map([
      ["preset.ts", 'export const spec={accepts:["text/csv"]}'],
      [
        "main.ts",
        'import {spec} from "./preset"; function register(spec){ob.apps.handle("data.import",spec,fn)}',
      ],
    ]),
  )
  expect(shadow).toEqual({ incoming: [], outgoing: [], partial: true })
  const scan = (text: string) => inspectIntents(new Map([["x.ts", text]]))
  expect(
    scan(
      'const intent="data.pick"; const req={intent,returns:dynamic}; ob.apps.request(req)',
    ),
  ).toEqual({
    incoming: [],
    outgoing: ["data.pick"],
    partial: false,
  })
  expect(
    scan(`// ob.apps.handle("data.open",{accepts:["data/table"]},fn)
    ob.apps.listIntents({intent:"data.pick"})
    ob.apps.request({intent:"data.convert",payload:body,returns:output})`),
  ).toEqual({ incoming: [], outgoing: ["data.convert"], partial: false })
  for (const text of [
    "const = !",
    'ob.apps.request("data.open")',
    'const verb="data.open"; ob.apps.request(verb)',
    'ob.apps.request({intent:"data.import",input:legacy})',
    'ob.apps.request({intent:"data.import"})',
    "ob.apps.handle(kind,spec,fn)",
    'const spec={accepts:["text/plain"]};function register(spec){ob.apps.handle("data.open",spec,handler)}',
    'const spec={accepts:["text/plain"]};{const spec=build();ob.apps.handle("data.open",spec,fn)}',
    'ob.apps["handle"]("data.import",{accepts:["text/csv"]},fn)',
    'ob.apps.handle("data.import",{accepts:["abc"]},fn)',
    'const a=b; const b=a; ob.apps.handle("data.open",a,fn)',
  ]) {
    expect(scan(text)).toEqual({ incoming: [], outgoing: [], partial: true })
  }
})
test("a parent replaced between an imported preset and its caller invalidates the whole scan", () => {
  const { dir, read } = project()
  const old = 'export const preset={accepts:["text/csv"]}'
  const source = join(dir, "server"),
    replacement = join(dir, "new")
  writeFileSync(join(source, "csv.ts"), old)
  cpSync(source, replacement, { recursive: true })
  writeFileSync(
    join(replacement, "csv.ts"),
    'export const preset={accepts:["text/plain"]}',
  )
  writeFileSync(
    join(replacement, "main.tsx"),
    'import {preset} from "./csv";ob.apps.handle("data.open",preset,handler)',
  )
  expect(read().facts?.incoming).toEqual([])
  // Swap deterministically after reading the old preset through its fd.
  const decode = TextDecoder.prototype.decode
  let swapped = false
  const hook = spyOn(TextDecoder.prototype, "decode").mockImplementation(
    function (this: TextDecoder, ...args) {
      const text = decode.apply(this, args)
      if (text === old && !swapped) {
        renameSync(source, join(dir, "old"))
        renameSync(replacement, source)
        swapped = true
      }
      return text
    },
  )
  try {
    expect(read).toThrow()
    expect(swapped).toBe(true)
  } finally {
    hook.mockRestore()
  }
  expect(read().facts?.incoming[0]?.accepts).toEqual([{ format: "text/plain" }])
})

test("bounded reads never follow linked sources or checkouts, or reuse a replaced directory", () => {
  const { read, root, dir, manifest, main } = project()
  writeFileSync(
    join(dir, "server/server.ts"),
    'server.apps.handle("data.open",{accepts:["data/json"]},fn)',
  )
  const a = read()
  expect(a.facts?.partial).toBe(false)
  expect(a.facts?.features.handlers).toBe(2)
  expect(a.facts?.incoming).toEqual([])
  writeFileSync(main, "x".repeat(512 * 1024 + 1))
  expect(read().facts?.partial).toBe(true)
  rmSync(main)
  symlinkSync(manifest, main)
  expect(read().facts?.partial).toBe(true)
  writeFileSync(manifest, "{")
  expect(read().facts).toBeNull()
  writeFileSync(manifest, "x".repeat(1024 * 1024 + 1))
  expect(read().facts).toBeNull()
  expect(() => inspectCheckout(root, "stock", true)).toThrow()
  expect(() => inspectCheckout(root, "../stock")).toThrow()
  renameSync(dir, `${dir}-old`)
  symlinkSync(`${dir}-old`, dir)
  expect(read).toThrow()
  rmSync(dir)
  mkdirSync(dir)
  expect(read().generation).not.toBe(a.generation)
  expect(read().facts).toBeNull()
  expect(() => inspectCheckout(root, "stock", true)).toThrow()
  writeFileSync(manifest, "{}")
  expect(inspectCheckout(root, "stock", true).generation).not.toBe(a.generation)
  rmSync(manifest)
  symlinkSync(`${dir}-old/open-bot.plugin.json`, manifest)
  expect(read().facts).toBeNull()
  expect(() => inspectCheckout(root, "stock", true)).toThrow()
})
test("a provider-only plugin shows its effects without scanning unrelated source", () => {
  const { read, manifest, main } = project()
  writeFileSync(manifest, JSON.stringify(services))
  writeFileSync(main, 'ob.apps.handle("data.import",{accepts:["text/csv"]},fn)')
  const report = read()
  expect(report.facts?.effects.providers).toBe(services.providers.length)
  expect(report.facts?.incoming).toEqual([])
  expect(report.facts?.partial).toBe(false)
  expect(JSON.stringify(report)).not.toContain("api.example.com")
  expect(JSON.stringify(report)).not.toContain("example-image")
})
test("permission scopes, access changes and setup counts are projected without values", () => {
  const tools = (build: Record<string, boolean>) => {
    const result = parsePluginManifest(
      JSON.stringify({ ...stock, opencode: { agentTools: { build } } }),
      "author",
    )
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    return describeDraft(result.manifest)
  }
  const restricted = tools({ bash: false, read: true }),
    allowed = tools({ bash: true, read: true })
  expect(restricted.effects.agentTools).toBe(allowed.effects.agentTools)
  expect(restricted.revisions.agentTools).not.toBe(allowed.revisions.agentTools)
  expect(restricted.revisions.agentTools).toBe(
    tools({ read: true, bash: false }).revisions.agentTools,
  )
  const hook = (h: object) => {
    const parsed = parsePluginManifest(
      JSON.stringify({ ...stock, hooks: [h] }),
      "author",
    )
    if (!parsed.ok) throw Error(JSON.stringify(parsed.issues))
    return describeDraft(parsed.manifest).revisions.hooks
  }
  const event = "session.idle",
    message = "private hook"
  expect(hook({ event, message })).toBe(hook({ message, event }))
  expect(hook({ event, message })).not.toBe(
    hook({ event, message: "another hook" }),
  )
  const parse = (vault: string) => {
    const result = parsePluginManifest(
      JSON.stringify({
        ...stock,
        compatibility: { minApiVersion: "1.13.0" },
        permissions: {
          voice: true,
          projects: ["read", "edit"],
          vaultRead: [vault],
        },
        setup: { commands: ["echo private-value"] },
      }),
      "author",
    )
    if (!result.ok) throw Error(JSON.stringify(result.issues))
    expect(pluginPermissionSummary(result.manifest).join(" ")).toContain(
      "Renames personal projects",
    )
    return describeDraft(result.manifest)
  }
  const a = parse("private-one"),
    b = parse("private-two")
  expect(a.access).toEqual({
    voice: 1,
    "projects.read": 1,
    "projects.edit": 1,
    vaultRead: 1,
  })
  expect(a.access).toEqual(b.access)
  expect(a.revisions.vaultRead).not.toBe(b.revisions.vaultRead)
  expect(a.effects.setup).toBe(1)
  expect(JSON.stringify(a)).not.toContain("private-")
  const invalid = (extra: object) =>
    parseInspection(
      JSON.stringify({ generation: "a".repeat(64), facts: { ...a, ...extra } }),
    )
  expect(invalid({ access: { "unsafe grant": 1 } })).toBeNull()
  expect(
    invalid({
      incoming: [{ intent: "data.open", accepts: ["x"], produces: [] }],
    }),
  ).toBeNull()
})
