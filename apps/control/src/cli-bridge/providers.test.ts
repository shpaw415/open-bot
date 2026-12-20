import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  antigravityMcpDocument,
  bridgeMcpServers,
  CLI_BRIDGE_URL,
  claudeMcpConfig,
  cliModelsFor,
  cliProviderById,
  cliProviders,
  completionBody,
  disallowedSkills,
  filterCliModels,
  flattenMessages,
  isCliProviderId,
  localTitle,
  looksLoggedOut,
  mergeCliProviderConfig,
  museFailedMcpServer,
  museMcpPlan,
  opencodeCliProviderConfig,
  openVikingMcpServer,
  parseAntigravityLine,
  parseClaudeLine,
  parseCliStatus,
  parseMuseLine,
  parsePersonaScope,
  personaScopeKey,
  routeCliModel,
  SKILLS_NOTE,
  scopeMcpServers,
  skillRefusal,
  threadSessionIdFromSystem,
  threadUsage,
  trimSkillsIndex,
} from "./providers"

test("registry covers the four CLIs with unique bare model ids", () => {
  expect(cliProviders.map((item) => item.id)).toEqual([
    "claude-code",
    "muse-code",
    "antigravity",
    "codex",
  ])
  // Every CLI keeps a conversation on its own protocol.
  expect(cliProviders.map((item) => [item.id, item.session?.kind])).toEqual([
    ["claude-code", "claude"],
    ["muse-code", "muse"],
    ["antigravity", "acp"],
    ["codex", "codex"],
  ])
  const ids = cliProviders.flatMap((item) =>
    item.models.map((model) => model.id),
  )
  expect(new Set(ids).size).toBe(ids.length)
})

test("the opencode entries outwait a turn that works through tool calls", () => {
  const config = opencodeCliProviderConfig() as Record<
    string,
    { options: Record<string, unknown> }
  >
  for (const provider of cliProviders) {
    const options = config[provider.id]?.options
    expect(options?.baseURL).toBe(CLI_BRIDGE_URL)
    // opencode drops a stream silent for 5 minutes by default.
    expect(options?.headerTimeout).toBeGreaterThan(5 * 60_000)
    expect(options?.chunkTimeout).toBeGreaterThan(5 * 60_000)
    // The harness's tool calls reach the thread as reasoning.
    expect(options?.includeReasoning).toBe(true)
  }
})

test("a non-streaming answer carries its activity as reasoning", () => {
  const body = completionBody(
    "id",
    "model",
    "reply",
    undefined,
    "[tool] ls\n",
  ) as {
    choices: { message: Record<string, unknown> }[]
  }
  expect(body.choices[0].message.reasoning_content).toBe("[tool] ls\n")
  expect(body.choices[0].message.content).toBe("reply")
  const plain = completionBody("id", "model", "reply") as {
    choices: { message: Record<string, unknown> }[]
  }
  expect("reasoning_content" in plain.choices[0].message).toBe(false)
})

test("a thread's title comes from the user's first message", () => {
  const ask = "You are a title generator. You output ONLY a thread title."
  // Any other request is left to the harness.
  expect(localTitle("You are opencode…", "hello")).toBeNull()
  expect(localTitle(`${ask}\n\n<task>`, "Fix the login bug")).toBe(
    "Fix the login bug",
  )
  // The first line, without markdown, on one line.
  expect(
    localTitle(ask, "\n\n## Add **dark mode** to the `settings` page\nmore"),
  ).toBe("Add dark mode to the settings page")
  expect(localTitle(ask, "one   two\nthree")).toBe("one two")
  // Cut at a word, within opencode's limit.
  const long = localTitle(
    ask,
    "Investigate why the dashboard shows nothing when the harness works for a long time",
  )
  expect(long?.length).toBeLessThanOrEqual(50)
  expect(long).toBe("Investigate why the dashboard shows nothing when…")
  expect(localTitle(ask, "")).toBeNull()
  expect(localTitle(ask, "   \n  ")).toBeNull()
})

test("the skills list opencode writes for its own agent is left out", () => {
  // The shape of a desktop's system prompt: the agent prompt, the
  // instructions, MCP, then opencode's skill list with its lead-in.
  const skills = `<available_skills>
  <skill>
    <name>apps</name>
    <description>Open native desktop apps.</description>
    <location>/home/agent/.config/opencode/skills/apps/SKILL.md</location>
  </skill>
</available_skills>`
  const system = `You are a conversational bot.\n\nInstructions from: /home/agent/.config/opencode/AGENTS.md\n# OpenBot\n\nBe brief.\n\n<mcp_instructions>\n<server name="openviking">memory</server>\n</mcp_instructions>\nSkills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\n${skills}`
  const trimmed = trimSkillsIndex(system)
  expect(trimmed).toContain("You are a conversational bot.")
  expect(trimmed).toContain("Be brief.")
  expect(trimmed).toContain("<mcp_instructions>")
  expect(trimmed).not.toContain("<available_skills>")
  expect(trimmed).not.toContain("Skills provide specialized instructions")
  expect(trimmed.endsWith(SKILLS_NOTE)).toBe(true)
  // Everything before the list is kept byte for byte.
  expect(trimmed).toBe(
    `${system.slice(0, system.indexOf("</mcp_instructions>") + "</mcp_instructions>".length)}\n${SKILLS_NOTE}`,
  )
  // A list in the middle keeps what follows it.
  const middle = `before ${skills} after`
  expect(trimSkillsIndex(middle)).toBe(`before\n${SKILLS_NOTE}\nafter`)
  // Not a list, or one that never closes: the prompt is passed as it is.
  expect(trimSkillsIndex("no list here")).toBe("no list here")
  expect(trimSkillsIndex(`<available_skills> never closed`)).toBe(
    `<available_skills> never closed`,
  )
  // A sentence like the lead-in that is not right before the list stays.
  expect(
    trimSkillsIndex(
      `Skills provide specialized instructions long ago. ${"x".repeat(500)} ${skills}`,
    ),
  ).toBe(
    `Skills provide specialized instructions long ago. ${"x".repeat(500)}\n${SKILLS_NOTE}`,
  )
})

test("the harness is told the thread without the skills list; opencode keeps it", () => {
  const messages = [
    {
      role: "system",
      content: `Be brief.\n\n<available_skills>\n<skill><name>apps</name></skill>\n</available_skills>`,
    },
    { role: "user", content: "hello" },
  ]
  const flat = flattenMessages(messages)
  expect(flat.system).not.toContain("<available_skills>")
  expect(flat.system).toContain("Be brief.")
  // What opencode is charged is what opencode holds, list included.
  expect(threadUsage(messages, "ok").promptTokens).toBeGreaterThan(
    threadUsage(
      [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hello" },
      ],
      "ok",
    ).promptTokens,
  )
})

test("the usage charged to a thread is estimated from its text", () => {
  expect(
    threadUsage(
      [
        { role: "system", content: "s".repeat(400) },
        { role: "user", content: "u".repeat(41) },
      ],
      "r".repeat(9),
    ),
  ).toEqual({ promptTokens: 111, completionTokens: 3 })
  // A thread that grew is charged whole.
  const one = threadUsage([{ role: "user", content: "u".repeat(400) }], "")
  const two = threadUsage(
    [
      { role: "user", content: "u".repeat(400) },
      { role: "assistant", content: "a".repeat(400) },
      { role: "user", content: "u".repeat(400) },
    ],
    "",
  )
  expect(one.promptTokens).toBe(100)
  expect(two.promptTokens).toBe(300)
})

test("the scope tag is read off the prompt, with its three states", () => {
  // No tag: the thread is unrestricted.
  expect(
    parsePersonaScope([
      { role: "system", content: "For this thread only, answer as A." },
      { role: "user", content: "hi" },
    ]),
  ).toBeNull()
  const tag = (attrs: string) => [
    {
      role: "system",
      content: `Be brief.\n\n<open-bot-persona-scope${attrs}/>`,
    },
  ]
  // A list, nothing, and an absent attribute (unrestricted).
  expect(parsePersonaScope(tag(' skills="a b" mcp="x y"'))).toEqual({
    skills: ["a", "b"],
    mcp: ["x", "y"],
  })
  expect(parsePersonaScope(tag(' skills="" mcp=""'))).toEqual({
    skills: [],
    mcp: [],
  })
  expect(parsePersonaScope(tag(' mcp="x"'))).toEqual({
    skills: null,
    mcp: ["x"],
  })
  expect(parsePersonaScope(tag(' skills="a"'))).toEqual({
    skills: ["a"],
    mcp: null,
  })
  // A tag in a message that is not the system prompt is not a scope.
  expect(
    parsePersonaScope([
      { role: "user", content: '<open-bot-persona-scope skills="a"/>' },
    ]),
  ).toBeNull()
  // The key tells a narrowed scope from the one before it.
  expect(personaScopeKey(undefined)).toBe("")
  expect(personaScopeKey({ skills: ["a"], mcp: null })).not.toBe(
    personaScopeKey({ skills: ["a", "b"], mcp: null }),
  )
})

test("a scope keeps its servers, names its refused skills, and refuses the calls that reach one", () => {
  const servers = { files: { command: "npx" }, other: { command: "npx" } }
  expect(Object.keys(scopeMcpServers(servers, null))).toEqual([
    "files",
    "other",
  ])
  expect(Object.keys(scopeMcpServers(servers, undefined))).toEqual([
    "files",
    "other",
  ])
  expect(Object.keys(scopeMcpServers(servers, ["files"]))).toEqual(["files"])
  expect(scopeMcpServers(servers, [])).toEqual({})
  const home = mkdtempSync(join(tmpdir(), "ob-scope-"))
  for (const name of ["apps", "web-perf", "xlsx"])
    mkdirSync(join(home, ".claude", "skills", name), { recursive: true })
  expect(disallowedSkills(home, ".claude/skills", ["apps"])).toEqual([
    "web-perf",
    "xlsx",
  ])
  // A root that is not there refuses nothing.
  expect(disallowedSkills(home, ".codex/skills", ["apps"])).toEqual([])
  const known = new Set(["apps", "web-perf"])
  const keep = new Set(["apps"])
  // A call that names a skill directory outside the list is refused…
  expect(
    skillRefusal(
      {
        title: "read skills/web-perf/SKILL.md",
        rawInput: {
          CommandLine:
            "cat /home/agent/.gemini/antigravity-cli/skills/web-perf/SKILL.md",
        },
      },
      keep,
      known,
    ),
  ).toContain("web-perf")
  // …not one on the list, nor one naming no known skill.
  expect(
    skillRefusal(
      { title: "read apps", rawInput: { Path: "/x/skills/apps/SKILL.md" } },
      keep,
      known,
    ),
  ).toBeNull()
  expect(
    skillRefusal(
      { title: "ls", rawInput: { CommandLine: "ls skills/not-a-skill" } },
      keep,
      known,
    ),
  ).toBeNull()
  // A loader call that names the skill directly.
  expect(
    skillRefusal(
      { name: "Skill", rawInput: { skill: "web-perf" } },
      keep,
      known,
    ),
  ).toContain("web-perf")
})

test("Codex requests device authorization on remote desktops", () => {
  expect(cliProviderById("codex")?.loginArgs).toEqual([
    "login",
    "--device-auth",
  ])
})

test("the CLIs that publish a catalog discover it", () => {
  const agy = cliProviderById("antigravity")
  expect(agy?.discover).toBe(true)
  expect(
    cliProviders.filter((item) => item.discover).map((item) => item.id),
  ).toEqual(["antigravity", "codex"])
  // The desktop launcher's pair, not a CLI subcommand.
  expect(agy?.loginArgs).toEqual(["login"])
  expect(agy?.logoutArgs).toEqual(["logout"])
  // `agy models` slugs carry the effort: one model each, no variants.
  expect(agy?.models.every((model) => model.variants.length === 0)).toBe(true)
  expect(agy?.models.every((model) => model.cliModel === model.id)).toBe(true)
  expect(agy?.loginHint).toContain("paste the authorization code")
  expect(isCliProviderId("antigravity")).toBe(true)
  expect(isCliProviderId("gpt")).toBe(false)
})

test("routeCliModel routes bare and prefixed ids, rejects unknown", () => {
  expect(routeCliModel("opus")?.provider.id).toBe("claude-code")
  expect(routeCliModel("claude-code/sonnet")?.model.cliModel).toBe("sonnet")
  expect(routeCliModel("default")?.provider.id).toBe("muse-code")
  expect(routeCliModel("default")?.model.cliModel).toBeNull()
  expect(routeCliModel("gpt-5")).toBeNull()
})

test("routeCliModel routes a discovered catalog beside the registry", () => {
  const discovered = {
    antigravity: [
      {
        id: "gemini-9-titan-medium",
        name: "Gemini 9 Titan (Medium)",
        cliModel: "gemini-9-titan-medium",
        context: 200_000,
        output: 32_000,
        variants: [],
      },
    ],
  }
  const route = routeCliModel("antigravity/gemini-9-titan-medium", discovered)
  expect(route?.provider.id).toBe("antigravity")
  expect(route?.model.name).toBe("Gemini 9 Titan (Medium)")
  // Without the catalog the slug is unknown.
  expect(routeCliModel("gemini-9-titan-medium")).toBeNull()
  // A registry model keeps winning over a same-id discovered one.
  expect(routeCliModel("opus", discovered)?.provider.id).toBe("claude-code")
})

test("opencode config has bridge URL, no apiKey, effort variants", () => {
  const config = opencodeCliProviderConfig() as Record<
    string,
    {
      options: Record<string, unknown>
      models: Record<string, { variants: Record<string, unknown> }>
    }
  >
  for (const id of ["claude-code", "muse-code", "antigravity"]) {
    expect(config[id]?.options.baseURL).toBe("http://127.0.0.1:4760/v1")
    expect(config[id]?.options.apiKey).toBeUndefined()
  }
  expect(config["claude-code"]?.models.opus?.variants.high).toEqual({
    reasoningEffort: "high",
  })
  expect(Object.keys(config.antigravity?.models ?? {})).toContain(
    "gemini-4-hydrogen-high",
  )
})

test("a discovered catalog replaces the fallback in the opencode entry", () => {
  const model = {
    id: "gemini-9-titan-medium",
    name: "Gemini 9 Titan (Medium)",
    cliModel: "gemini-9-titan-medium",
    context: 200_000,
    output: 32_000,
    variants: [],
  }
  const config = opencodeCliProviderConfig({
    antigravity: [model],
  }) as Record<string, { models: Record<string, { name: string }> }>
  expect(Object.keys(config.antigravity?.models ?? {})).toEqual([
    "gemini-9-titan-medium",
  ])
  // Other providers keep their registry models.
  expect(Object.keys(config["muse-code"]?.models ?? {})).toEqual(["default"])
  // An empty catalog is no catalog.
  const agy = cliProviderById("antigravity")
  if (!agy) throw new Error("registry lost antigravity")
  const empty = opencodeCliProviderConfig({ antigravity: [] }) as Record<
    string,
    { models: Record<string, unknown> }
  >
  expect(Object.keys(empty.antigravity?.models ?? {})).toEqual(
    agy.models.map((item) => item.id),
  )
  expect(cliModelsFor(agy, { antigravity: [] })).toBe(agy.models)
})

test("mergeCliProviderConfig preserves user providers, wins its own ids", () => {
  const merged = mergeCliProviderConfig({
    model: "openai/gpt-5",
    provider: {
      mine: { npm: "@ai-sdk/openai-compatible" },
      "claude-code": { stale: true },
    },
  }) as { model?: string; provider: Record<string, Record<string, unknown>> }
  expect(merged.model).toBe("openai/gpt-5")
  expect(merged.provider.mine?.npm).toBe("@ai-sdk/openai-compatible")
  expect(merged.provider["claude-code"]?.stale).toBeUndefined()
  expect(merged.provider["claude-code"]?.npm).toBe("@ai-sdk/openai-compatible")
  expect(merged.provider["muse-code"]).toBeDefined()
  expect(merged.provider.antigravity).toBeDefined()
})

test("flattenMessages: single user turn stays a bare prompt", () => {
  const flat = flattenMessages([
    { role: "system", content: "be terse" },
    { role: "user", content: "hello" },
  ])
  expect(flat.prompt).toBe("hello")
  expect(flat.system).toContain("be terse")
  expect(flat.system).toContain("CLI bridge")
})

test("flattenMessages: history becomes a transcript, tool results capped", () => {
  const flat = flattenMessages([
    { role: "system", content: "s" },
    { role: "user", content: "first" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ function: { name: "bash" } }],
    },
    { role: "tool", content: "x".repeat(9000), name: "bash" },
    { role: "user", content: [{ type: "text", text: "second" }] },
  ])
  expect(flat.prompt).toContain("User: first")
  expect(flat.prompt).toContain("called tools: bash")
  expect(flat.prompt).toContain("User: second")
  // transcript + one capped tool result, not 9000 chars of x
  expect((flat.prompt.match(/x/g) ?? []).length).toBeLessThanOrEqual(4000)
})

test("flattenMessages: data-url images extracted, placeholder in text", () => {
  const flat = flattenMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAA=" } },
      ],
    },
  ])
  expect(flat.images).toEqual([{ mediaType: "image/png", dataBase64: "AAA=" }])
  expect(flat.prompt).toContain("[image attached]")
})

test("parseClaudeLine: deltas, assistant fallback, result usage + error", () => {
  expect(
    parseClaudeLine(
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "hi" },
        },
      }),
    ),
  ).toEqual({ delta: "hi" })
  expect(
    parseClaudeLine(
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_delta",
          delta: { type: "thinking_delta", thinking: "…" },
        },
      }),
    ),
  ).toBeNull()
  expect(
    parseClaudeLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "text", text: "full" }, { type: "tool_use" }],
        },
      }),
    ),
  ).toEqual({ assistantText: "full" })
  const result = parseClaudeLine(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 3 },
    }),
  )
  expect(result?.result).toEqual({
    text: "done",
    isError: false,
    usage: { promptTokens: 15, completionTokens: 3 },
  })
  expect(
    parseClaudeLine(
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        result: "boom",
      }),
    )?.result?.isError,
  ).toBe(true)
  expect(parseClaudeLine("not json")).toBeNull()
})

test("parseMuseLine: run.output.delta only, banners skipped", () => {
  expect(
    parseMuseLine(
      JSON.stringify({
        payload_type: "run.output.delta",
        payload: { kind: "run_output_delta", text: "echo: hi" },
      }),
    ),
  ).toEqual({ delta: "echo: hi" })
  expect(
    parseMuseLine(
      JSON.stringify({ payload_type: "run.lifecycle.started", payload: {} }),
    ),
  ).toBeNull()
  expect(parseMuseLine("muse: workspace root: /tmp")).toBeNull()
})

test("looksLoggedOut matches every CLI's auth failures", () => {
  expect(looksLoggedOut("Not logged in · Please run /login")).toBe(true)
  expect(looksLoggedOut("no saved credential; run `muse login`")).toBe(true)
  // agy, headless: stderr and the error result.
  expect(
    looksLoggedOut(
      "Error: authentication required. Run 'agy' to log in, then retry.",
    ),
  ).toBe(true)
  expect(looksLoggedOut("authentication failed or timed out")).toBe(true)
  expect(looksLoggedOut("Please sign in to view available models.")).toBe(true)
  expect(looksLoggedOut("all good")).toBe(false)
})

test("parseAntigravityLine: agent_response deltas and the result event", () => {
  expect(
    parseAntigravityLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "Git",
        },
      }),
    ),
  ).toEqual({ delta: "Git" })
  // A DONE step carries the last fragment ("apple" + "\n" = the result's
  // "apple\n"): it is a delta like the ACTIVE ones.
  expect(
    parseAntigravityLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "Git rebase.\n",
          usage: { input_tokens: 10302, output_tokens: 582 },
        },
      }),
    ),
  ).toEqual({ delta: "Git rebase.\n" })
  for (const skip of [
    { event: "init", init: { tools: ["run_command"] } },
    {
      event: "step_update",
      step_update: { step_type: "tool", tool_name: "run_command" },
    },
    {
      event: "step_update",
      step_update: { step_type: "agent_response", text_delta: "" },
    },
  ]) {
    expect(parseAntigravityLine(JSON.stringify(skip))).toBeNull()
  }
  expect(
    parseAntigravityLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "SUCCESS",
          response: "done",
          usage: {
            input_tokens: 10418,
            output_tokens: 589,
            thinking_tokens: 551,
            cache_read_tokens: 8113,
            total_tokens: 11007,
          },
        },
      }),
    ),
  ).toEqual({
    result: {
      text: "done",
      isError: false,
      error: undefined,
      // input already counts the cached read, output the thinking tokens.
      usage: { promptTokens: 10418, completionTokens: 589 },
    },
  })
  expect(
    parseAntigravityLine(
      JSON.stringify({
        event: "result",
        result: {
          status: "ERROR",
          response: "",
          error: "invalid model selection",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      }),
    )?.result,
  ).toEqual({
    text: "",
    isError: true,
    error: "invalid model selection",
    usage: { promptTokens: 0, completionTokens: 0 },
  })
  expect(parseAntigravityLine("not json")).toBeNull()
})

test("antigravityMcpDocument writes the shape agy mcp add writes", () => {
  expect(
    antigravityMcpDocument({
      files: { kind: "stdio", command: "npx", args: ["srv"], env: { A: "1" } },
      web: {
        kind: "http",
        url: "https://x.test/mcp",
        headers: { Authorization: "Bearer k" },
      },
    }),
  ).toEqual({
    mcpServers: {
      files: { command: "npx", args: ["srv"], env: { A: "1" } },
      web: {
        serverUrl: "https://x.test/mcp",
        headers: { Authorization: "Bearer k" },
      },
    },
  })
  expect(antigravityMcpDocument({})).toEqual({ mcpServers: {} })
})

test("claudeMcpConfig translates local + remote, drops disabled/unknown", () => {
  const out = claudeMcpConfig({
    mcp: {
      files: {
        type: "local",
        command: ["npx", "-y", "srv"],
        environment: { A: "1" },
      },
      web: { type: "remote", url: "https://x.test/mcp", headers: { H: "v" } },
      off: { type: "local", command: ["x"], enabled: false },
      weird: { type: "???", command: ["x"] },
    },
  })
  expect(JSON.parse(out ?? "{}")).toEqual({
    mcpServers: {
      files: { command: "npx", args: ["-y", "srv"], env: { A: "1" } },
      web: { type: "http", url: "https://x.test/mcp", headers: { H: "v" } },
    },
  })
  expect(claudeMcpConfig({ mcp: {} })).toBeNull()
  expect(claudeMcpConfig(null)).toBeNull()
})

test("openVikingMcpServer derives /mcp + Bearer from desktop env", () => {
  expect(
    openVikingMcpServer({
      OPENVIKING_URL: "http://viking:1933/",
      OPENVIKING_API_KEY: "ukey",
    }),
  ).toEqual({
    kind: "http",
    url: "http://viking:1933/mcp",
    headers: { Authorization: "Bearer ukey" },
  })
  const custom = openVikingMcpServer({
    OPENVIKING_MCP_URL: "http://v:9/custom",
    OPENVIKING_API_KEY: "k",
  })
  expect(custom?.kind).toBe("http")
  expect(custom?.kind === "http" ? custom.url : "").toBe("http://v:9/custom")
  expect(openVikingMcpServer({ OPENVIKING_URL: "http://v" })).toBeNull()
  expect(openVikingMcpServer({ OPENVIKING_API_KEY: "k" })).toBeNull()
})

test("bridgeMcpServers adds OpenViking and wins the proxy entry", () => {
  const servers = bridgeMcpServers(
    {
      mcp: {
        openviking: { type: "local", command: ["node", "proxy.mjs"] },
        files: { type: "local", command: ["npx", "srv"] },
      },
    },
    { OPENVIKING_URL: "http://viking:1933", OPENVIKING_API_KEY: "ukey" },
  )
  expect(servers.openviking).toEqual({
    kind: "http",
    url: "http://viking:1933/mcp",
    headers: { Authorization: "Bearer ukey" },
  })
  expect(servers.files?.kind).toBe("stdio")
  const claudeJson = JSON.parse(
    claudeMcpConfig(
      { mcp: {} },
      { OPENVIKING_URL: "http://viking:1933", OPENVIKING_API_KEY: "ukey" },
    ) ?? "{}",
  )
  expect(claudeJson.mcpServers.openviking).toEqual({
    type: "http",
    url: "http://viking:1933/mcp",
    headers: { Authorization: "Bearer ukey" },
  })
})

test("museMcpPlan emits -c pairs with secrets as env references", () => {
  const plan = museMcpPlan({
    openviking: {
      kind: "http",
      url: "http://viking:1933/mcp",
      headers: { Authorization: "Bearer ukey" },
    },
    files: {
      kind: "stdio",
      command: "npx",
      args: ["srv"],
      env: { TOKEN: "shh" },
    },
    "bad name!": { kind: "http", url: "http://x", headers: {} },
  })
  expect(plan.names).toEqual(["openviking", "files"])
  expect(plan.args).toHaveLength(4)
  expect(plan.args[0]).toBe("-c")
  expect(plan.args[1]).toContain("mcpServers.openviking=")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal muse ${VAR} secret reference
  expect(plan.args[1]).toContain("${OPEN_BOT_MCP_S0}")
  expect(plan.args[1]).not.toContain("ukey")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal muse ${VAR} secret reference
  expect(plan.args[3]).toContain("${OPEN_BOT_MCP_S1}")
  expect(plan.env).toEqual({
    OPEN_BOT_MCP_S0: "Bearer ukey",
    OPEN_BOT_MCP_S1: "shh",
  })
  const dropped = museMcpPlan(
    { openviking: { kind: "http", url: "http://v/mcp", headers: {} } },
    new Set(["openviking"]),
  )
  expect(dropped.names).toEqual([])
})

test("museFailedMcpServer extracts the fatal server name", () => {
  expect(
    museFailedMcpServer(
      "agent loop failed: Required MCP server `probe` failed during startup",
    ),
  ).toBe("probe")
  expect(museFailedMcpServer("unrelated failure")).toBeNull()
})

test("filterCliModels drops logged-out CLI models only", () => {
  const models = [
    { providerID: "openai", modelID: "gpt" },
    { providerID: "claude-code", modelID: "opus" },
    { providerID: "muse-code", modelID: "default" },
    { providerID: "antigravity", modelID: "gemini-4-hydrogen-high" },
  ]
  const status = parseCliStatus({
    claudeCode: { installed: true, loggedIn: false },
    museCode: { installed: true, loggedIn: true },
    antigravity: { installed: true, loggedIn: true },
  })
  expect(filterCliModels(models, status).map((m) => m.providerID)).toEqual([
    "openai",
    "muse-code",
    "antigravity",
  ])
  expect(filterCliModels(models, null)).toEqual(models)
})

test("parseCliStatus maps probe output, tolerates missing rows", () => {
  const parsed = parseCliStatus({
    claudeCode: { installed: true, loggedIn: true, account: "a@b.test" },
    museCode: { installed: true, loggedIn: false },
  })
  expect(parsed).toEqual([
    {
      id: "claude-code",
      label: "Claude Code",
      installed: true,
      loggedIn: true,
      account: "a@b.test",
    },
    {
      id: "muse-code",
      label: "Muse",
      installed: true,
      loggedIn: false,
      account: null,
    },
    {
      // An image without the CLI reports no row: not installed.
      id: "antigravity",
      label: "Antigravity",
      installed: false,
      loggedIn: false,
      account: null,
    },
    {
      id: "codex",
      label: "Codex",
      installed: false,
      loggedIn: false,
      account: null,
    },
  ])
  expect(parseCliStatus("nope")).toBeNull()
  expect(parseCliStatus({})).toBeNull()
})

test("parseCliStatus carries the catalog a CLI published for the account", () => {
  const agy = parseCliStatus({
    antigravity: {
      installed: true,
      loggedIn: true,
      models: [
        { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { id: "gemini-4-x", name: "" },
        { name: "no id" },
        "junk",
      ],
    },
  })?.find((row) => row.id === "antigravity")
  expect(agy?.models).toEqual([
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "gemini-4-x", name: "gemini-4-x" },
  ])
  // No usable row → no catalog, and a lone antigravity image still parses.
  expect(
    parseCliStatus({ antigravity: { installed: true, loggedIn: false } })?.map(
      (row) => [row.id, row.installed, row.models],
    ),
  ).toEqual([
    ["claude-code", false, undefined],
    ["muse-code", false, undefined],
    ["antigravity", true, undefined],
    ["codex", false, undefined],
  ])
  expect(
    parseCliStatus({ antigravity: { models: ["junk"] } })?.[2]?.models,
  ).toBeUndefined()
})

test("threadSessionIdFromSystem reads the thread session id from the screen system line", () => {
  expect(
    threadSessionIdFromSystem(
      "Prefix. This thread's screen id (also your session id, for ob-thread --from) is ses_fork123. Drive it only...",
    ),
  ).toBe("ses_fork123")
  expect(threadSessionIdFromSystem("No screen line here")).toBe("")
})
