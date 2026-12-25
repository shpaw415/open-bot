import { test, expect } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { refreshBridgeModels } from "./refresh-models"
import { CLI_BRIDGE_URL } from "./providers"

test("only successful managed discoveries replace models, preserving concurrent edits", async () => {
  const home = mkdtempSync(`${tmpdir()}/catalog-`)
  try {
    const path = `${home}/.config/opencode/opencode.json`
    const managed = {
      options: { baseURL: CLI_BRIDGE_URL },
      models: { old: {} },
    }
    const config = {
      provider: {
        codex: managed,
        antigravity: managed,
        "muse-code": { options: {} },
      },
      other: true,
    }
    await Bun.write(path, JSON.stringify(config))
    const found = {
      codex: [
        {
          id: "new",
          name: "New",
          cliModel: "new",
          variants: ["high"],
          context: 100,
          output: 10,
        },
      ],
    }
    const ids = Object.keys(config.provider)
    await refreshBridgeModels(home, ids, async (selected) => {
      expect(selected.sort()).toEqual(["antigravity", "codex"])
      return found
    })
    const updated = await Bun.file(path).json()
    expect(
      updated.provider.codex.models.new.variants.high.reasoningEffort,
    ).toBe("high")
    expect(
      updated.provider.codex.models["ob-review-v1-codex-new"].tool_call,
    ).toBe(true)
    expect(updated.provider.antigravity).toEqual(managed)
    expect(updated.other).toBe(true)
    await Bun.write(path, JSON.stringify(config))
    await refreshBridgeModels(home, ids, async () => {
      await Bun.write(path, "{}")
      return found
    })
    expect(await Bun.file(path).text()).toBe("{}")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
