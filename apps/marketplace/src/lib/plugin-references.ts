import { PLUGIN_ID_PATTERN, type PluginManifest } from "@open-bot/plugin-kit"
import jsTokens from "js-tokens"

// Only flag literal destinations on Open Bot surfaces. The Creator's source
// review covers indirect targets, CLI aliases and required vs optional use.
// No evaluation of submitted code. Bound lookahead on malformed input.
function* topLevel(tokens: string[], start: number, end: string) {
  let depth = 0
  for (let i = start; i < Math.min(tokens.length, start + 256); i++) {
    const token = tokens[i] ?? ""
    if (!depth && token === end) break
    if (!depth) yield i
    if (["{", "(", "["].includes(token)) depth++
    if (["}", ")", "]"].includes(token)) {
      if (!depth) break
      depth--
    }
  }
}

function literal(value?: string) {
  return value?.match(
    /^(['"`])([A-Za-z0-9][A-Za-z0-9-]{1,62}(?::[A-Za-z0-9_-]+)?)\1$/,
  )?.[2]
}

// Read only complete, top-level literal properties of an options object.
// Nested payloads and expressions belong to the source review.
function* properties(tokens: string[], arg: number) {
  if (tokens[arg] !== "{") return
  for (const j of topLevel(tokens, arg + 1, "}")) {
    if (tokens[j + 1] !== ":" || ![",", "}"].includes(tokens[j + 3] ?? ""))
      continue
    const value = literal(tokens[j + 2])
    if (value) yield { key: literal(tokens[j]) ?? tokens[j], value }
  }
}

function* appTargets(text: string, jsx: boolean) {
  if (
    !text.includes("apps") &&
    !text.includes("Dashboard") &&
    !text.includes("open-bot-dashboard") &&
    !text.includes("ob-plugin-")
  )
    return
  const tokens: string[] = []
  for (const token of jsTokens(text, { jsx })) {
    if (
      token.type === "WhiteSpace" ||
      token.type === "LineTerminatorSequence" ||
      token.type.endsWith("Comment")
    )
      continue
    tokens.push(token.value)
  }
  for (const [i, token] of tokens.entries()) {
    if (token === "Bun" && tokens[i + 1] === "." && tokens[i + 3] === "(") {
      const method = tokens[i + 2]
      if (
        method === "which" ||
        ((method === "spawn" || method === "spawnSync") &&
          tokens[i + 4] === "[")
      ) {
        const index = i + (method === "which" ? 4 : 5)
        const command = tokens[index]?.match(
          /^(['"`])(?:\/usr\/local\/bin\/)?(ob-plugin-[a-z0-9_.-]+)\1$/,
        )?.[2]
        if (command && [",", ")", "]"].includes(tokens[index + 1] ?? ""))
          yield { command }
      }
    }
    if (
      token === "<" &&
      ["open-bot-dashboard", "PluginDashboard"].includes(tokens[i + 1] ?? "")
    ) {
      for (const j of topLevel(tokens, i + 2, ">")) {
        if (tokens[j] !== "plugin" || tokens[j + 1] !== "=") continue
        if (tokens[j + 2] === "{" && tokens[j + 4] === "}")
          yield literal(tokens[j + 3])
        else yield literal(tokens[j + 2])
      }
      continue
    }
    if (
      token === "createElement" &&
      tokens[i + 1] === "(" &&
      (literal(tokens[i + 2]) === "open-bot-dashboard" ||
        tokens[i + 2] === "PluginDashboard") &&
      tokens[i + 3] === ","
    ) {
      for (const { key, value } of properties(tokens, i + 4))
        if (key === "plugin") yield value
      continue
    }
    if (token !== "apps" || ![".", "?."].includes(tokens[i + 1] ?? "")) continue
    const method = tokens[i + 2]
    if (!["open", "embed", "render", "request"].includes(method ?? "")) continue
    let arg = i + 3
    if (tokens[arg] === "?.") arg++
    if (tokens[arg++] !== "(") continue
    if (method === "render") {
      // render(container, options) has an extra first argument.
      for (const j of topLevel(tokens, arg, ")")) {
        if (tokens[j] === ",") {
          arg = j + 1
          break
        }
      }
    }
    for (const { key, value } of properties(tokens, arg)) {
      if (method !== "request" && key === "pluginId") yield value
      // For strict intents, target is an app ID. For open it is a pane.
      if (
        key === (method === "request" ? "target" : "app") &&
        value.includes(":")
      )
        yield value.split(":")[0]
    }
  }
}

function* htmlTargets(text: string) {
  const tags = /<!--|<script\b|<open-bot-dashboard\b/gi
  const scriptEnd = /<\/script\s*>/gi
  for (;;) {
    const match = tags.exec(text)
    if (!match) return
    if (match[0] === "<!--") {
      const end = text.indexOf("-->", tags.lastIndex)
      if (end < 0) return
      tags.lastIndex = end + 3
      continue
    }
    const end = text.indexOf(">", tags.lastIndex)
    if (end < 0) return
    if (match[0].toLowerCase() === "<script") {
      scriptEnd.lastIndex = end + 1
      const close = scriptEnd.exec(text)
      if (!close) return
      yield* appTargets(text.slice(end + 1, close.index), false)
      tags.lastIndex = scriptEnd.lastIndex
    } else {
      const plugin = text
        .slice(tags.lastIndex, end)
        .match(/\splugin\s*=\s*(?:["']([^"']+)["']|([^\s"'=<>]+))/i)
      yield plugin?.[1] ?? plugin?.[2]
      tags.lastIndex = end + 1
    }
  }
}

function* shellCommands(text: string) {
  // Match direct commands, not arbitrary paths in strings or documentation.
  for (const line of text.split("\n")) {
    const command =
      /^[ \t]*(?:(?:exec|command -v)[ \t]+)?(?:\/usr\/local\/bin\/)?(ob-plugin-[a-z0-9_.-]+)(?=[ \t;|&]|$)/.exec(
        line,
      )
    if (command?.[1]) yield { command: command[1] }
  }
}

function targetsFor(path: string, text: string, shell: boolean) {
  if (/\.html?$/i.test(path)) return htmlTargets(text)
  if (/^#!.*\bbun\b/.test(text) || /\.[cm]?[jt]sx?$/i.test(path))
    return appTargets(text, /x$/i.test(path))
  return shell ? shellCommands(text) : []
}

export function undeclaredPlugin(
  manifest: PluginManifest,
  path: string,
  text: string,
  shell: boolean,
) {
  const targets = targetsFor(path, text, shell)
  let providers: string[] | undefined
  for (const id of targets) {
    if (typeof id === "object") {
      const { command } = id
      if (
        !/^ob-plugin-[a-z0-9][a-z0-9-]{1,62}-[a-z0-9][a-z0-9_.-]{0,98}$/.test(
          command,
        )
      )
        continue
      // Both plugin IDs and tool names can contain dashes. Require a
      // declared prefix without guessing where an ambiguous ID ends.
      providers ??= [
        manifest.id,
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.optionalDependencies ?? {}),
      ]
      if (
        !providers.some((provider) =>
          command.startsWith(`ob-plugin-${provider}-`),
        )
      )
        return `the provider of ${command}`
      continue
    }
    if (
      id &&
      PLUGIN_ID_PATTERN.test(id) &&
      id !== manifest.id &&
      !Object.hasOwn(manifest.dependencies ?? {}, id) &&
      !Object.hasOwn(manifest.optionalDependencies ?? {}, id)
    )
      return id
  }
}
