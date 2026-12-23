import { afterEach, expect, test } from "bun:test"
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { refreshWorkersLimits } from "./workers-ai-limits"

const provider = "cloudflare-workers-ai"
const id = "@cf/example/one"
const another = "@cf/example/two"
const homes: string[] = []
afterEach(() => {
  for (const path of homes.splice(0))
    rmSync(path, { recursive: true, force: true })
})

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "workers-ai-limits-"))
  homes.push(home)
  const dir = home + "/.config/opencode"
  mkdirSync(home + "/.cache/opencode", { recursive: true })
  mkdirSync(dir, { recursive: true })
  const path = dir + "/opencode.json"
  const marker = dir + "/.workers-ai-limits"
  const catalog = (models: object) => JSON.stringify({ [provider]: { models } })
  const save = (models: object) =>
    writeFileSync(
      path,
      JSON.stringify({
        model: provider + "/" + id,
        provider: {
          ...JSON.parse(catalog(models)),
          custom: { models: { test: {} } },
        },
      }),
    )
  return {
    marker,
    save,
    cache(models: object) {
      writeFileSync(home + "/.cache/opencode/models.json", catalog(models))
    },
    read: () => JSON.parse(readFileSync(path, "utf8")),
    refresh: () => refreshWorkersLimits(home),
  }
}

const row = { id, name: "Example", limit: { context: 32768, output: 32768 } }

test("limits migrate the legacy copy, follow metadata and prune only owned rows", () => {
  const f = fixture()
  f.save({ [id]: { ...row, limit: { context: 32768, output: 20480 } } })
  writeFileSync(f.marker, "")
  f.cache({ [id]: row })
  expect(f.refresh()).toBe(true)
  expect(f.read().provider[provider].models[id]).toEqual({
    limit: { context: 32768, output: 20480 },
  })
  f.cache({
    [id]: { ...row, limit: { context: 8192, output: 8192 } },
    [another]: { ...row, id: another },
  })
  expect(f.refresh()).toBe(true)
  const updated = f.read()
  expect(updated.provider[provider].models[id]).toEqual({
    limit: { context: 8192, output: 4096 },
  })
  expect(updated.provider[provider].models[another].limit.output).toBe(20480)
  expect(f.refresh()).toBe(true)
  expect(f.read()).toEqual(updated)
  f.cache({
    [another]: { ...row, id: another, limit: { context: 32768, output: 2048 } },
  })
  expect(f.refresh()).toBe(true)
  expect(f.read().provider[provider].models).toEqual({})
  expect(f.read().model).toBe(provider + "/" + id)
  expect(f.read().provider.custom).toEqual({ models: { test: {} } })
})

test("missing or malformed data cannot remove overrides, hand edits relinquish ownership", () => {
  const f = fixture()
  const custom = { name: "User", options: { keep: true } }
  f.save({ [another]: custom })
  expect(f.refresh()).toBe(false)
  f.cache({ [id]: row, [another]: { ...row, id: another } })
  expect(f.refresh()).toBe(true)
  const settings = f.read()
  expect(settings.provider[provider].models[another]).toEqual(custom)
  f.cache({ [another]: row })
  expect(f.refresh()).toBe(false)
  expect(f.read()).toEqual(settings)
  f.save({
    [id]: { ...custom, ...settings.provider[provider].models[id] },
    [another]: custom,
  })
  const edited = f.read()
  f.cache({ [another]: { ...row, id: another } })
  expect(f.refresh()).toBe(true)
  expect(f.read()).toEqual(edited)
})
