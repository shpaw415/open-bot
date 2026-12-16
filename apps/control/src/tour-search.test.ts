import { expect, test } from "bun:test"
import { dashboardMap } from "../../../packages/plugin-kit/src/tour-map"
import { searchTargets } from "./tour-search"

const rows = Array.from(dashboardMap, ([id, control]) => ({
  ...control,
  id,
}))

for (const [query, expected] of [
  ["weekly schedule", "job.cron"],
  ["set a weekly reminder", "job.cron"],
  ["schedule a task every Monday", "job.cron"],
  ["rappel hebdomadaire", "job.cron"],
  ["créer une nouvelle compétence", "skill.new"],
  ["joindre un fichier", "chat.attach"],
  ["how do I turn on two factor authentication", "account.totp"],
  ["récurrence hebdomadaire", "job.cron"],
  ["schedule a recurring task", "job.new"],
  ["planifier une tâche récurrente", "job.new"],
  ["how can i schedule a one time reminder", "job.once"],
  ["one-time reminder", "job.once"],
  ["once", "job.once"],
  ["une fois", "job.once"],
  ["how do I send a message?", "chat.write"],
  ["envoyer un message", "chat.write"],
  ["Comment puis-je écrire un message ?", "chat.write"],
  ["attach a file", "chat.attach"],
  ["PIECE JOINTE", "chat.attach"],
  ["changer de modèle", "chat.default.model"],
  ["how do I change my voice", "voice.speaker"],
  ["comment changer ma voix ?", "voice.speaker"],
  ["change my password", "account.password"],
  ["comment changer mon mot de passe ?", "account.password"],
  ["speech to text", "voice.stt"],
  ["text to speech", "voice.tts"],
  ["reconnaissance vocale", "voice.stt"],
  ["speech language", "voice.language"],
  ["split screen", "split"],
  ["écran partagé", "split"],
  ["rechercher une competence", "skill.search"],
  ["installed plugins", "plugins.installed"],
  ["santé de la mémoire", "memory.health"],
  ["add an MCP server", "mcp.new"],
]) {
  test(`${query} → ${expected} first`, () => {
    expect(searchTargets(rows, query)[0]?.id).toBe(expected)
  })
}

for (const query of [
  "open terminal",
  "ouvrir le terminal",
  "delete my account",
  "envoyer un message sur WhatsApp",
  "how do I change",
  "comment puis-je",
  "week",
  "   ???",
]) {
  test(`no false positives for ${query}`, () => {
    expect(searchTargets(rows, query)).toEqual([])
  })
}

test("search respects the available catalog without guessing from verbs", () => {
  const limited = rows.filter(
    (row) => row.id !== "account.password" && row.id !== "voice.speaker",
  )
  expect(searchTargets(limited, "how do I change my voice")[0]?.id).toBe(
    "voice.tts",
  )
  expect(searchTargets(limited, "change my password")).toEqual([])
  expect(searchTargets(limited, "changer mon mot de passe")).toEqual([])
  expect(searchTargets(rows, "once").map((row) => row.id)).toEqual(["job.once"])
})

test("scoped plugin IDs and keywords return only supplied original rows", () => {
  const plugin = {
    id: "plugin.stock-dashboard.stock.quantity",
    page: "/stock-dashboard:inventory",
    target: "stock.quantity",
    purpose: "Set the quantity on hand",
    behavior: "Enter a number",
    keywords: ["quantité"],
    action: "input" as const,
    risk: "none" as const,
  }
  expect(searchTargets(rows, plugin.id)).toEqual([])
  expect(searchTargets([plugin], ` ${plugin.id} `)[0]).toBe(plugin)
  expect(searchTargets([plugin], "quantite")[0]?.target).toBe("stock.quantity")
})

test("tied matches retain input order up to the catalog limit", () => {
  const ties = Array.from({ length: 15 }, (_, i) => ({
    ...rows[0],
    id: `item.${15 - i}`,
    keywords: ["inventory"],
  }))
  const first = ties.slice(0, 12)
  expect(searchTargets(ties, "inventory")).toEqual(first)
})
