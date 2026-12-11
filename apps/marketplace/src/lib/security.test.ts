import { describe, expect, test } from "bun:test"
import {
  CONCERN,
  EXHAUSTED,
  fakeAi,
  gzTar,
  MANIFEST,
  modelReply,
  NO_VERDICT,
  offline,
  PASS,
  PRIVACY_CONCERN,
  PRIVACY_LOW,
  PROSE,
  passCalls,
  sha256Hex,
  withNetwork,
} from "./review-test-support"
import {
  extractPayloadSources,
  failureFromModelResult,
  GLM_REVIEW_MAX_TOKENS,
  glmRetryRequest,
  glmReviewRequest,
  isReviewTransientError,
  mergeReviewVerdicts,
  parseFailureDetail,
  privacyRetryRequest,
  privacyReviewRequest,
  ReviewTransientError,
  reviewPublish,
  STRICT_VERDICT_INSTRUCTION,
  transientDetailText,
  verdictFromModelResult,
} from "./security"

describe("security review model call", () => {
  test("asks for high reasoning and a json verdict", () => {
    const request = glmReviewRequest("review this plugin")
    expect(request.reasoning_effort).toBe("high")
    expect(request.max_completion_tokens).toBe(GLM_REVIEW_MAX_TOKENS)
    expect(request.max_tokens).toBe(GLM_REVIEW_MAX_TOKENS)
    expect(request).not.toHaveProperty("chat_template_kwargs")
    const format = request.response_format as {
      type: string
      json_schema: { name: string; schema: { required: string[] } }
    }
    expect(format.type).toBe("json_schema")
    expect(format.json_schema.name).toBe("security_verdict")
    expect(format.json_schema.schema.required).toContain("verdict")
  })

  test("reads a verdict from content and ignores reasoning prose", () => {
    const parsed = verdictFromModelResult({
      choices: [
        {
          finish_reason: "length",
          message: {
            content:
              '{"verdict":"concern","severity":"high","findings":[{"title":"pip install","severity":"medium","detail":"installs a package","path":"setup"}]}',
            reasoning_content: "still thinking about apt-get",
          },
        },
      ],
    })
    expect(parsed.verdict).toBe("concern")
    expect(parsed.exhausted).toBe(false)
    expect(parsed.findings).toHaveLength(1)
  })

  test("does not treat truncated reasoning as a verdict", () => {
    const parsed = verdictFromModelResult({
      choices: [
        {
          finish_reason: "length",
          message: {
            content: "",
            reasoning_content:
              'Let me analyze this plugin. The setup runs {"verdict":"pass"} but I have not finished.',
          },
        },
      ],
    })
    expect(parsed.verdict).toBe("invalid")
    expect(parsed.findings).toEqual([])
    expect(parsed.exhausted).toBe(true)
  })

  test("accepts the legacy response string", () => {
    const parsed = verdictFromModelResult({
      response: '{"verdict":"pass","severity":"low","findings":[]}',
    })
    expect(parsed.verdict).toBe("pass")
    expect(parsed.exhausted).toBe(false)
  })
})

describe("privacy review model call", () => {
  test("uses its own prompt and schema over the same verdict shape", () => {
    const request = privacyReviewRequest("review this plugin")
    const messages = request.messages as {
      role: string
      content: string
    }[]
    expect(messages[0].role).toBe("system")
    expect(messages[0].content).toContain("privacy reviewer")
    expect(messages[0].content).toContain(
      "Placeholder and fictional data must PASS",
    )
    expect(messages[0].content).toContain("Runtime-by-design is not a leak")
    expect(messages[1].content).toBe("review this plugin")
    expect(request.reasoning_effort).toBe("high")
    expect(request.max_completion_tokens).toBe(GLM_REVIEW_MAX_TOKENS)
    const format = request.response_format as {
      type: string
      json_schema: { name: string; schema: { required: string[] } }
    }
    expect(format.type).toBe("json_schema")
    expect(format.json_schema.name).toBe("privacy_verdict")
    expect(format.json_schema.schema.required).toContain("verdict")
  })
})

describe("merge of security and privacy verdicts", () => {
  const pass = { verdict: "pass" as const, findings: [], exhausted: false }
  const finding = (severity: "low" | "medium" | "high", title = "leak") => ({
    title,
    severity,
    detail: "d",
    path: null,
  })

  test("both pass merges to pass", () => {
    const merged = mergeReviewVerdicts(pass, pass)
    expect(merged.status).toBe("pass")
    expect(merged.findings).toHaveLength(0)
    expect(merged.error).toBeNull()
  })

  test("security concern blocks even when privacy passes", () => {
    const security = {
      verdict: "concern" as const,
      findings: [finding("high", "curl|bash")],
      exhausted: false,
    }
    const merged = mergeReviewVerdicts(security, pass)
    expect(merged.status).toBe("concern")
    expect(merged.findings).toHaveLength(1)
  })

  test("privacy concern with a medium finding blocks", () => {
    const privacy = {
      verdict: "concern" as const,
      findings: [finding("medium", "real first name in persona")],
      exhausted: false,
    }
    const merged = mergeReviewVerdicts(pass, privacy)
    expect(merged.status).toBe("concern")
    expect(merged.findings[0].title).toBe("real first name in persona")
  })

  test("privacy concern with only low findings stays informational", () => {
    const privacy = {
      verdict: "concern" as const,
      findings: [finding("low", "borderline")],
      exhausted: false,
    }
    const merged = mergeReviewVerdicts(pass, privacy)
    expect(merged.status).toBe("pass")
    expect(merged.findings).toHaveLength(1)
  })

  test("findings from both passes are merged", () => {
    const security = {
      verdict: "concern" as const,
      findings: [finding("high", "exfil")],
      exhausted: false,
    }
    const privacy = {
      verdict: "concern" as const,
      findings: [finding("medium", "address")],
      exhausted: false,
    }
    const merged = mergeReviewVerdicts(security, privacy)
    expect(merged.status).toBe("concern")
    expect(merged.findings.map((f) => f.title)).toEqual(["exfil", "address"])
  })

  test("an invalid verdict from either pass errors the review", () => {
    const invalid = {
      verdict: "invalid" as const,
      findings: [],
      exhausted: false,
    }
    expect(mergeReviewVerdicts(invalid, pass).status).toBe("error")
    expect(mergeReviewVerdicts(pass, invalid).status).toBe("error")
    expect(mergeReviewVerdicts(invalid, pass).error).toBe(
      "review returned no usable verdict",
    )
    const exhausted = {
      verdict: "invalid" as const,
      findings: [],
      exhausted: true,
    }
    expect(mergeReviewVerdicts(pass, exhausted).error).toBe(
      "model exhausted token budget before a verdict",
    )
  })
})

describe("transient review failures", () => {
  test("the retry request is stricter and keeps the reasoning effort", () => {
    const pairs = [
      [glmReviewRequest, glmRetryRequest],
      [privacyReviewRequest, privacyRetryRequest],
    ] as const
    for (const [first, retry] of pairs) {
      const retryRequest = retry("review this plugin")
      const firstRequest = first("review this plugin")
      // Less reasoning would make the retried verdict a weaker one.
      expect(retryRequest.reasoning_effort).toBe("high")
      expect(firstRequest.reasoning_effort).toBe("high")
      expect(retryRequest.max_tokens).toBe(GLM_REVIEW_MAX_TOKENS)
      expect(retryRequest.max_completion_tokens).toBe(GLM_REVIEW_MAX_TOKENS)
      const messages = retryRequest.messages as {
        role: string
        content: string
      }[]
      const firstMessages = firstRequest.messages as {
        role: string
        content: string
      }[]
      // The instruction joins the system prompt; the untrusted plugin
      // content is untouched and stays confined to its own user message.
      expect(messages[0].role).toBe("system")
      expect(messages[0].content.startsWith(firstMessages[0].content)).toBe(
        true,
      )
      expect(messages[0].content.endsWith(STRICT_VERDICT_INSTRUCTION)).toBe(
        true,
      )
      expect(messages[1]).toEqual(firstMessages[1])
      expect(messages[1].content).not.toContain("JSON object")
      const format = retryRequest.response_format as {
        json_schema: { name: string }
      }
      expect(format.json_schema.name).toBe(
        (firstRequest.response_format as { json_schema: { name: string } })
          .json_schema.name,
      )
    }
  })

  test("classifies why a model result carries no verdict", () => {
    expect(failureFromModelResult(EXHAUSTED)).toEqual({
      stage: "parse",
      reason: "exhausted",
      finishReason: "length",
      contentChars: 0,
    })
    expect(
      failureFromModelResult(modelReply('{"verdict":"pa', "max_tokens")),
    ).toMatchObject({ reason: "exhausted", finishReason: "max_tokens" })
    expect(failureFromModelResult(modelReply("  "))).toEqual({
      stage: "parse",
      reason: "empty",
      finishReason: "stop",
      contentChars: 0,
    })
    expect(failureFromModelResult(PROSE)).toEqual({
      stage: "parse",
      reason: "unparseable",
      finishReason: "stop",
      contentChars: PROSE.choices[0].message.content.length,
    })
  })

  test("a valid verdict never carries a failure", () => {
    expect(verdictFromModelResult(PASS).failure).toBeUndefined()
    expect(verdictFromModelResult(CONCERN).failure).toBeUndefined()
    expect(verdictFromModelResult(EXHAUSTED).failure).toMatchObject({
      reason: "exhausted",
    })
    expect(verdictFromModelResult(PROSE).failure).toMatchObject({
      reason: "unparseable",
    })
  })

  test("the detail text round-trips and fits the security_error slice", () => {
    const detail = {
      pass: "security" as const,
      stage: "parse" as const,
      reason: "exhausted" as const,
      finishReason: "length",
      contentChars: 8192,
      attempt: 3,
    }
    const text = transientDetailText(detail)
    expect(text).toBe(
      '{"pass":"security","stage":"parse","finishReason":"length","contentChars":8192,"attempt":3,"reason":"exhausted"}',
    )
    expect(text.length).toBeLessThanOrEqual(500)
    expect(parseFailureDetail(text)).toEqual(detail)
    // A hostile finish reason is capped so the JSON can never be cut open.
    const capped = transientDetailText({
      ...detail,
      finishReason: "x".repeat(2000),
    })
    expect(capped.length).toBeLessThanOrEqual(500)
    expect(parseFailureDetail(capped)?.finishReason).toHaveLength(40)
  })

  test("only the structured detail parses back", () => {
    expect(parseFailureDetail(null)).toBeNull()
    expect(parseFailureDetail("")).toBeNull()
    expect(parseFailureDetail("review returned no usable verdict")).toBeNull()
    expect(parseFailureDetail("not json {")).toBeNull()
    expect(parseFailureDetail('{"pass":"security"}')).toBeNull()
    expect(
      parseFailureDetail(
        '{"pass":"other","stage":"parse","reason":"empty","attempt":1}',
      ),
    ).toBeNull()
  })

  test("the error names its pass and reason", () => {
    const cause = new Error("workers ai 502")
    const error = new ReviewTransientError(
      {
        pass: "privacy",
        stage: "call",
        reason: "exception",
        finishReason: null,
        contentChars: 0,
      },
      { cause },
    )
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("ReviewTransientError")
    expect(error.cause).toBe(cause)
    expect(isReviewTransientError(error)).toBe(true)
    expect(isReviewTransientError(new Error("unrelated"))).toBe(false)
    expect(error.message).toBe(
      "privacy pass: the model call raised before a verdict",
    )
    expect(error.detailText(2)).toBe(
      '{"pass":"privacy","stage":"call","finishReason":null,"contentChars":0,"attempt":2,"reason":"exception"}',
    )
    expect(
      ReviewTransientError.fromVerdict("security", {
        verdict: "invalid",
        findings: [],
        exhausted: true,
      }),
    ).toMatchObject({ pass: "security", reason: "exhausted" })
    expect(
      ReviewTransientError.fromVerdict("security", {
        verdict: "invalid",
        findings: [],
        exhausted: false,
        failure: {
          stage: "parse",
          reason: "empty",
          finishReason: "stop",
          contentChars: 0,
        },
      }).message,
    ).toBe("security pass: the model returned no content (finish_reason=stop)")
  })
})

describe("reviewPublish against the model", () => {
  test("an AI exception is thrown as transient, never a terminal review", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [new Error("workers ai 502")],
      privacy_verdict: [new Error("workers ai 502")],
    })
    const error = await offline(() => reviewPublish(env, MANIFEST, null)).catch(
      (caught: unknown) => caught,
    )
    expect(isReviewTransientError(error)).toBe(true)
    expect(error).toMatchObject({ stage: "call", reason: "exception" })
    // A failed call is not retried in-worker: the redelivery is the retry.
    expect(calls).toHaveLength(2)
  })

  test("exhausted content is transient and is not retried in-worker", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [EXHAUSTED],
      privacy_verdict: [PASS],
    })
    const error = await offline(() => reviewPublish(env, MANIFEST, null)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({
      pass: "security",
      stage: "parse",
      reason: "exhausted",
      finishReason: "length",
      contentChars: 0,
    })
    expect(passCalls(calls, "security_verdict")).toHaveLength(1)
  })

  test("empty content from either pass is transient", async () => {
    const { env } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [modelReply("   ")],
    })
    const error = await offline(() => reviewPublish(env, MANIFEST, null)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({ pass: "privacy", reason: "empty" })
  })

  test("a blocking concern survives the other pass's transient failure", async () => {
    // Security flagged the plugin and privacy's model call failed. Retrying
    // the whole review could land a pass on the redelivery and erase it.
    const { env } = fakeAi({
      security_verdict: [CONCERN],
      privacy_verdict: [new Error("workers ai 502")],
    })
    const review = await offline(() => reviewPublish(env, MANIFEST, null))
    expect(review.status).toBe("concern")
    expect(review.findings.map((finding) => finding.title)).toContain(
      "curl|bash",
    )
  })

  test("a blocking privacy concern survives the security pass's transient failure", async () => {
    const { env } = fakeAi({
      security_verdict: [new Error("workers ai 502")],
      privacy_verdict: [PRIVACY_CONCERN],
    })
    const review = await offline(() => reviewPublish(env, MANIFEST, null))
    expect(review.status).toBe("concern")
    expect(review.findings.map((finding) => finding.title)).toContain(
      "hard-coded email",
    )
  })

  test("a clean verdict on one side does not rescue the other side's transient failure", async () => {
    for (const privacy of [PASS, PRIVACY_LOW]) {
      const { env } = fakeAi({
        security_verdict: [new Error("workers ai 502")],
        privacy_verdict: [privacy],
      })
      const error = await offline(() =>
        reviewPublish(env, MANIFEST, null),
      ).catch((caught: unknown) => caught)
      expect(isReviewTransientError(error)).toBe(true)
      expect(error).toMatchObject({ pass: "security", reason: "exception" })
    }
  })

  test("an unparsable reply gets one stricter retry and its verdict is used", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PROSE, CONCERN],
      privacy_verdict: [PASS],
    })
    const review = await offline(() => reviewPublish(env, MANIFEST, null))
    expect(review.status).toBe("concern")
    expect(review.findings.map((finding) => finding.title)).toEqual([
      "curl|bash",
    ])
    const securityCalls = passCalls(calls, "security_verdict")
    expect(securityCalls).toHaveLength(2)
    expect(securityCalls[0].request.reasoning_effort).toBe("high")
    // The retried verdict counts as much as a first-attempt one, so it is
    // reached with the same reasoning effort; only the instruction changed.
    expect(securityCalls[1].request.reasoning_effort).toBe("high")
    expect(
      (securityCalls[1].request.messages as { content: string }[])[0].content,
    ).toContain(STRICT_VERDICT_INSTRUCTION)
    // The passing pass is not asked again.
    expect(passCalls(calls, "privacy_verdict")).toHaveLength(1)
  })

  test("a reply with no verdict after the retry is transient", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PROSE, NO_VERDICT],
      privacy_verdict: [PASS],
    })
    const error = await offline(() => reviewPublish(env, MANIFEST, null)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({
      pass: "security",
      stage: "parse",
      reason: "unparseable",
      finishReason: "stop",
      contentChars: NO_VERDICT.choices[0].message.content.length,
    })
    expect(passCalls(calls, "security_verdict")).toHaveLength(2)
  })

  test("a retry that runs out of tokens reports the exhaustion", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PROSE, EXHAUSTED],
      privacy_verdict: [PASS],
    })
    const error = await offline(() => reviewPublish(env, MANIFEST, null)).catch(
      (caught: unknown) => caught,
    )
    expect(error).toMatchObject({ reason: "exhausted", finishReason: "length" })
    expect(passCalls(calls, "security_verdict")).toHaveLength(2)
  })

  test("a valid first reply never triggers a retry", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const review = await offline(() => reviewPublish(env, MANIFEST, null))
    expect(review).toEqual({
      status: "pass",
      findings: [],
      severity: null,
      artifactKey: null,
      artifactSha256: null,
      issueUrl: null,
      error: null,
    })
    expect(calls).toHaveLength(2)
  })

  test("both passes ask inkling-2-small with room to reason", async () => {
    const asked: { model: string; maxTokens: unknown }[] = []
    const run = async (model: string, request: Record<string, unknown>) => {
      asked.push({ model, maxTokens: request.max_tokens })
      return PASS
    }
    await offline(() =>
      reviewPublish({ AI: { run } as unknown as Ai }, MANIFEST, null),
    )
    expect(asked).toEqual([
      { model: "@cf/thinkingmachines/inkling-2-small", maxTokens: 65536 },
      { model: "@cf/thinkingmachines/inkling-2-small", maxTokens: 65536 },
    ])
    // The cap must stay clear of what reasoning has needed on a real plugin.
    expect(GLM_REVIEW_MAX_TOKENS).toBeGreaterThan(50_000)
  })
})

describe("payload extraction", () => {
  test("pulls declared payload files out of the release tarball", async () => {
    const tarball = await gzTar([
      ["weather-pro-1.0.0/README.md", "docs only"],
      [
        "weather-pro-1.0.0/tools/weather.sh",
        "#!/bin/sh\ncurl https://example.invalid\n",
      ],
      ["weather-pro-1.0.0/tools/other.py", "print('hi')\n"],
    ])
    const extracted = await extractPayloadSources(tarball, [
      "tools/weather.sh",
      "tools/other.py",
      "tools/missing.sh",
    ])
    expect(extracted.get("tools/weather.sh")).toContain("example.invalid")
    expect(extracted.get("tools/other.py")).toContain("print")
    expect(extracted.has("tools/missing.sh")).toBe(false)
    expect(extracted.has("README.md")).toBe(false)
  })

  test("pulls the repo-root CONFIG.md configuration guide from the tarball", async () => {
    const tarball = await gzTar([
      ["weather-pro-1.0.0/README.md", "docs only"],
      [
        "weather-pro-1.0.0/CONFIG.md",
        "# Config guide\n\nAsk the user for the API key.\n",
      ],
    ])
    const extracted = await extractPayloadSources(tarball, ["CONFIG.md"])
    expect(extracted.get("CONFIG.md")).toContain("Ask the user")
  })

  test("returns empty for a corrupt tarball instead of throwing", async () => {
    const bogus = new TextEncoder().encode("not a gzip file at all")
    const extracted = await extractPayloadSources(
      bogus.buffer.slice(
        bogus.byteOffset,
        bogus.byteOffset + bogus.byteLength,
      ) as ArrayBuffer,
      ["tools/weather.sh"],
    )
    expect(extracted.size).toBe(0)
  })
})

// The reviewer is told what the chat-action surface grants: the synced
// database is reachable from the page server, and the page is told the open
// conversation — both judged by what the plugin does with them.
test("the security prompt knows chat actions, the conversation and the database", () => {
  const request = glmReviewRequest("plugin content") as {
    messages: { role: string; content: string }[]
  }
  const system = request.messages[0]?.content ?? ""
  for (const expected of [
    "dashboard.database",
    "/api/plugins/db/query",
    "x-open-bot-thread",
    "dashboard.actions",
  ]) {
    expect(system).toContain(expected)
  }
})

describe("vendored payload files in the review", () => {
  // A renderer past the per-file window, carrying a marker the prompt would
  // show if the file's bytes were in it.
  const renderer = `/* KATEX_RENDER_MARKER */${"x".repeat(1_100_000)}`
  const declaration = {
    name: "katex",
    version: "0.19.1",
    path: "dist/katex.mjs",
  }
  const vendored = {
    name: "katex.mjs",
    source: "vendor/katex.mjs",
    vendored: declaration,
  }
  const manifestWith = (files: PluginManifest["files"]): PluginManifest => ({
    ...MANIFEST,
    files,
  })
  const published: [string, string][] = [["dist/katex.mjs", renderer]]
  const digest = () => sha256Hex(renderer)
  const promptOf = (
    calls: { name: string; request: Record<string, unknown> }[],
  ) =>
    passCalls(calls, "security_verdict")[0]?.request.messages as {
      role: string
      content: string
    }[]
  const identity = (sha: string) =>
    `vendor/katex.mjs: vendored katex@0.19.1 dist/katex.mjs, sha256 ${sha} — verified against the npm registry, bytes not shown`

  test("a verified file leaves both windows and the prompt, named by its identity", async () => {
    // Two ordinary payloads beside it: under the windows alone, over the
    // total if the vendored file were counted.
    const filler = `/* ordinary */${"y".repeat(600_000)}`
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const review = await withNetwork(
      {
        release: [
          ["vendor/katex.mjs", renderer],
          ["a.js", filler],
          ["b.js", filler],
        ],
        registry: { tarball: published },
      },
      () => reviewPublish(env, manifestWith([vendored, aFile, bFile]), null),
    )
    expect(review.status).toBe("pass")
    expect(review.error).toBeNull()
    expect(review.severity).toBeNull()
    // What was exempted travels with the review's findings.
    expect(review.findings).toEqual([
      {
        title:
          "Vendored file verified against the npm registry — bytes not reviewed",
        severity: "low",
        path: "vendor/katex.mjs",
        detail: `katex@0.19.1 dist/katex.mjs, sha256 ${await digest()}: equal to the file the registry publishes, so the review did not read it. It is installed as the plugin's payload all the same.`,
      },
    ])
    const sha = await digest()
    for (const name of ["security_verdict", "privacy_verdict"]) {
      const messages = passCalls(calls, name)[0]?.request.messages as {
        role: string
        content: string
      }[]
      expect(messages[1].content).toContain("VENDORED FILES (")
      expect(messages[1].content).toContain(identity(sha))
      expect(messages[1].content).not.toContain("KATEX_RENDER_MARKER")
    }
    // The security prompt says what the list means.
    expect(promptOf(calls)[0].content).toContain(
      "A VENDORED FILES list names payload files",
    )
    // The ordinary payloads are still shown in full.
    expect(promptOf(calls)[1].content).toContain(filler)
  })

  test("a file that differs from the published one is an error naming both digests", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const changed = renderer.replace("KATEX", "KATEXX")
    const review = await withNetwork(
      {
        release: [["vendor/katex.mjs", renderer]],
        registry: { tarball: [["dist/katex.mjs", changed]] },
      },
      () => reviewPublish(env, manifestWith([vendored]), null),
    )
    expect(review.status).toBe("error")
    expect(review.error).toBe(
      `declared vendored file "vendor/katex.mjs" (katex@0.19.1 dist/katex.mjs) differs from the published file: sha256 ${await digest()} here, ${await sha256Hex(changed)} published — the declaration claims unmodified bytes; restore the published file or remove the declaration`,
    )
    // Nothing was asked of the model.
    expect(calls).toHaveLength(0)
  })

  test("a version the registry does not list, or a path the package lacks, is an error", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const missing = await withNetwork(
      { release: [["vendor/katex.mjs", renderer]], registry: { status: 404 } },
      () => reviewPublish(env, manifestWith([vendored]), null),
    )
    expect(missing.status).toBe("error")
    expect(missing.error).toContain(
      'declared vendored file "vendor/katex.mjs" (katex@0.19.1 dist/katex.mjs) could not be verified: the registry answered 404 for katex@0.19.1 — the declaration must name a file the npm registry publishes for that exact version',
    )
    const elsewhere = await withNetwork(
      {
        release: [["vendor/katex.mjs", renderer]],
        registry: { tarball: [["dist/other.mjs", renderer]] },
      },
      () =>
        reviewPublish(
          env,
          manifestWith([
            {
              ...vendored,
              vendored: { ...declaration, path: "dist/missing.mjs" },
            },
          ]),
          null,
        ),
    )
    expect(elsewhere.status).toBe("error")
    expect(elsewhere.error).toContain(
      "dist/missing.mjs is not a file in katex@0.19.1",
    )
    expect(calls).toHaveLength(0)
  })

  test("a registry that cannot be asked is transient, so the delivery is retried", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    for (const registry of [
      { down: true as const },
      { status: 503 as const },
    ]) {
      const error = await withNetwork(
        { release: [["vendor/katex.mjs", renderer]], registry },
        () => reviewPublish(env, manifestWith([vendored]), null),
      ).catch((caught: unknown) => caught)
      expect(isReviewTransientError(error)).toBe(true)
      expect(error).toMatchObject({ pass: "security", reason: "registry" })
      // The detail round-trips where the retry is read.
      expect(
        parseFailureDetail((error as ReviewTransientError).detailText(2)),
      ).toMatchObject({
        pass: "security",
        stage: "call",
        reason: "registry",
        attempt: 2,
      })
      expect((error as ReviewTransientError).message).toBe(
        "the npm registry could not be reached to verify a declared vendored file",
      )
    }
    expect(calls).toHaveLength(0)
  })

  test("an ordinary payload, or a declared one missing from the release, is still refused", async () => {
    const { env, calls } = fakeAi({
      security_verdict: [PASS],
      privacy_verdict: [PASS],
    })
    const refused = await withNetwork(
      {
        release: [
          ["vendor/katex.mjs", renderer],
          ["big.js", renderer],
        ],
        registry: { tarball: published },
      },
      () => reviewPublish(env, manifestWith([vendored, bigFile]), null),
    )
    expect(refused.status).toBe("error")
    expect(refused.error).toBe(
      `payload file "big.js" is ${renderer.length} chars; the security review window is 1000000 per file — shorten or split it`,
    )
    expect(refused.findings).toEqual([])
    // A declaration whose file the release lacks proves nothing and is
    // named like any other missing payload.
    const absent = await withNetwork(
      { release: [["other.mjs", renderer]], registry: { tarball: published } },
      () => reviewPublish(env, manifestWith([vendored]), null),
    )
    expect(absent.status).toBe("error")
    expect(absent.error).toContain(
      'declared payload file "vendor/katex.mjs" is not readable in the release tarball',
    )
    expect(calls).toHaveLength(0)
  })
})

const aFile = { name: "a.js", source: "a.js" }
const bFile = { name: "b.js", source: "b.js" }
const bigFile = { name: "big.js", source: "big.js" }
