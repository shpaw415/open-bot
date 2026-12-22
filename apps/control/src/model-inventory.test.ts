import { afterEach, expect, test } from "bun:test";
import { fetchInventory, type InventoryRequest } from "./model-inventory";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

function replies(...pages: unknown[]) {
  const requests: Request[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push(new Request(url, init));
    if (!pages.length) throw Error("unexpected request");
    const page = pages.shift();
    return page instanceof Response ? page : Response.json(page);
  }) as typeof fetch;
  return requests;
}

function inventory(
  kind: InventoryRequest["kind"],
  provider: string,
  baseUrl?: string,
) {
  return fetchInventory(
    { kind, provider, apiKey: "private-token", accountId: "acct", baseUrl },
    new AbortController().signal,
  );
}

const image = {
  name: "@cf/new/paint",
  task: { name: "Text-to-Image" },
  beta: true,
};
const chat = { name: "@cf/new/chat", task: "Text Generation" };

test("Workers count-only pagination reads through the terminal page; STT stays closed", async () => {
  const page = (page: number, result: unknown[]) => ({
    success: true,
    result,
    result_info: { page, per_page: 1, count: result.length },
  });
  const calls = replies(
    page(1, [chat]),
    page(2, [
      {
        name: "@cf/deepgram/nova-3",
        task: { name: "Automatic Speech Recognition" },
      },
    ]),
    page(3, []),
  );
  expect(await inventory("stt", "cloudflare-stt")).toEqual([
    { id: "@cf/deepgram/nova-3" },
  ]);
  expect(calls).toHaveLength(3);
  replies(page(1, [chat]), page(2, [chat]));
  await expect(inventory("stt", "cloudflare-stt")).rejects.toThrow();
});

test("saved Clef endpoint is an exact account-bound hint, never the GET destination", async () => {
  const base = "https://api.cloudflare.com/client/v4/accounts/acct/ai";
  const endpoint = `${base}/run/@cf/cloudflare/clef`;
  const calls = replies(
    cf([
      { name: "@cf/cloudflare/clef-2", task: "Decision" },
      { name: "@cf/cloudflare/clef-omni", task: "Decision" },
    ]),
  );
  for (const bad of [
    endpoint + "?key=x",
    endpoint.replace("/acct/", "/other/"),
    endpoint + "/../other",
  ])
    expect(await inventory("system1", "cloudflare-clef", bad)).toBeNull();
  expect(
    await inventory("system1", "cloudflare-clef", endpoint + "-2"),
  ).toEqual([{ id: "clef-2" }, { id: "clef-omni" }]);
  expect(calls.map((r) => r.url.split("?")[0])).toEqual([
    `${base}/models/search`,
  ]);
});

test("typed xAI lists retain aliases, flag image-only input and separate speech", async () => {
  const calls = replies(
    {
      models: [
        {
          id: "grok-imagine-video-1.5",
          aliases: ["grok-imagine-video"],
          input_modalities: ["text", "image"],
        },
        { id: "grok-imagine-video-edit", input_modalities: ["image"] },
      ],
    },
    { models: [{ id: "grok-imagine-image", input_modalities: ["text"] }] },
    { models: [{ id: "grok-3-mini", aliases: ["grok-3-mini"] }] },
    { data: [{ id: "grok-voice-transcribe-2.0" }] },
  );
  expect(await inventory("video", "xai")).toEqual([
    { id: "grok-imagine-video" },
    { id: "grok-imagine-video-1.5" },
    { id: "grok-imagine-video-edit", unsupported: true },
  ]);
  expect(await inventory("image", "xai")).toEqual([
    { id: "grok-imagine-image" },
  ]);
  expect(await inventory("watchdog", "xai")).toEqual([{ id: "grok-3-mini" }]);
  expect(await inventory("stt", "xai-stt")).toEqual([
    { id: "grok-voice-transcribe-2.0" },
  ]);
  expect(calls.map((r) => r.url)).toEqual(
    [
      "video-generation-models",
      "image-generation-models",
      "language-models",
      "models",
    ].map((p) => `https://api.x.ai/v1/${p}`),
  );
});

test("Google native methods distinguish Imagen, Gemini image, Veo and Viking gemini", async () => {
  const list = {
    models: [
      ["imagen-4.0-generate-001", "predict"],
      ["gemini-2.5-flash-image", "generateContent"],
      ["gemini-2.5-flash", "generateContent"],
      ["veo-3.0-fast-generate-001", "predictLongRunning"],
      ["gemini-embedding-001", "embedContent"],
    ].map(([name, method]) => ({
      name: `models/${name}`,
      supportedGenerationMethods: [method],
    })),
  };
  replies(list, list, list);
  expect(await inventory("image", "google")).toEqual([
    { id: "imagen-4.0-generate-001" },
    { id: "gemini-2.5-flash-image" },
  ]);
  expect(await inventory("video", "google")).toEqual([
    { id: "veo-3.0-fast-generate-001" },
  ]);
  expect(await inventory("embedding", "gemini")).toEqual([
    { id: "gemini-embedding-001", dimensions: 3072 },
  ]);
});

test("public Jina and fal discovery sends no credentials and keeps opaque cursor data on origin", async () => {
  const metadata = {
    category: "text-to-video",
    model_url: "https://other.invalid",
  };
  const cursor = "https://other.invalid/?x=1&category=edit";
  const calls = replies(
    {
      data: [
        { id: "jina-ai/jina-embeddings-v3" },
        { id: "jina-ai/jina-reranker-v3" },
      ],
    },
    {
      models: [{ endpoint_id: "fal-ai/veo3", metadata }],
      has_more: true,
      next_cursor: cursor,
    },
    {
      models: [
        { endpoint_id: "fal-ai/kling-video/v2/master/text-to-video", metadata },
      ],
      has_more: false,
      next_cursor: null,
    },
  );
  expect(await inventory("embedding", "jina")).toEqual([
    { id: "jina-embeddings-v3", dimensions: 1024 },
  ]);
  expect(await inventory("video", "fal")).toEqual([
    { id: "fal-ai/veo3" },
    { id: "fal-ai/kling-video/v2/master/text-to-video" },
  ]);
  for (const r of calls) expect(r.headers.has("authorization")).toBe(false);
  const url = new URL(calls[2]!.url);
  expect(url.origin).toBe("https://api.fal.ai");
  expect(url.searchParams.get("category")).toBe("text-to-video");
  expect(url.searchParams.get("cursor")).toBe(cursor);
  replies({
    models: [{ endpoint_id: "fal-ai/../video", metadata }],
    has_more: false,
  });
  await expect(inventory("video", "fal")).rejects.toThrow();
});

test("Replicate uses collection slugs, not returned links or version-only models", async () => {
  const calls = replies({
    models: [
      {
        owner: "google",
        name: "veo-3-fast",
        is_official: true,
        url: "https://other.invalid",
      },
      { owner: "someone", name: "veo", is_official: false },
    ],
  });
  expect(await inventory("video", "replicate")).toEqual([
    { id: "google/veo-3-fast", name: "veo-3-fast" },
    { id: "someone/veo", name: "veo", unsupported: true },
  ]);
  expect(calls.map((r) => r.url)).toEqual([
    "https://api.replicate.com/v1/collections/text-to-video",
  ]);
});
function cf(result: unknown[], page = 1, total_pages = 1) {
  return { success: true, result, result_info: { page, total_pages } };
}

test("Workers AI walks unfiltered pages and discovers unfamiliar models by task", async () => {
  const calls = replies(cf([chat], 1, 2), cf([image], 2, 2));
  expect(await inventory("image", "cloudflare-workers-ai")).toEqual([
    { id: image.name, preview: true },
  ]);
  expect(calls.map((r) => new URL(r.url).searchParams.get("page"))).toEqual([
    "1",
    "2",
  ]);
  for (const r of calls) {
    expect(r.url.split("?")[0]).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/models/search",
    );
    expect(r.headers.get("authorization")).toBe("Bearer private-token");
    expect(r.redirect).toBe("error");
  }
});

test("Workers maps Clef selectors, dimensions and multimodal eligibility separately", async () => {
  const list = cf([
    chat,
    { name: "@cf/cloudflare/clef-flash", task: "Text Generation" },
    {
      name: "@cf/new/embed",
      task: "Text Embeddings",
      properties: [{ property_id: "dimensions", value: "512" }],
    },
    { name: "@cf/new/reader", task: "Image-to-Text" },
  ]);
  replies(list, list, list, list);
  expect(await inventory("system1", "cloudflare-clef")).toEqual([
    { id: "clef-flash" },
  ]);
  expect(await inventory("watchdog", "workers-ai")).toEqual([
    { id: chat.name },
  ]);
  expect(await inventory("embedding", "cloudflare-workers-ai")).toEqual([
    { id: "@cf/new/embed", dimensions: 512 },
  ]);
  expect(await inventory("vlm", "cloudflare-workers-ai")).toEqual([
    { id: chat.name, unsupported: true },
    { id: "@cf/new/reader" },
  ]);
});

test("unknown voice models remain visible but cannot be selected", async () => {
  const calls = replies(
    cf([
      { name: "@cf/new/speech", task: "Text to Speech" },
      { name: "@cf/deepgram/aura-1", task: "Text-to-Speech" },
    ]),
    new Response(null, { status: 404 }),
    {
      data: [
        { id: "whisper-large-v3" },
        { id: "whisper-new" },
        { id: "llama" },
      ],
    },
    {
      data: [
        { id: "tts-1" },
        { id: "gpt-4o-mini-transcribe" },
        { id: "tts-3" },
      ],
    },
  );
  expect(await inventory("tts", "cloudflare-tts")).toEqual([
    {
      id: "@cf/new/speech",
      unsupported: true,
      pendingSchema: true,
      checkedAt: expect.any(Number),
    },
    { id: "@cf/deepgram/aura-1" },
  ]);
  expect(await inventory("stt", "groq-stt")).toEqual([
    { id: "whisper-large-v3" },
    { id: "whisper-new", unsupported: true },
  ]);
  expect(await inventory("tts", "openai-tts")).toEqual([
    { id: "tts-1" },
    { id: "tts-3", unsupported: true },
  ]);
  expect(calls[2]?.url).toBe("https://api.groq.com/openai/v1/models");
});

test("OpenAI legacy text-only snapshots are not available as vision models", async () => {
  replies({
    data: [
      "gpt-4",
      "gpt-4-0613",
      "gpt-4-32k",
      "gpt-4-turbo-preview",
      "gpt-4-turbo",
      "gpt-4o",
      "gpt-4.1",
    ].map((id) => ({ id })),
  });
  const models = await inventory("vlm", "openai");
  expect(models?.filter((m) => !m.unsupported).map((m) => m.id)).toEqual([
    "gpt-4-turbo",
    "gpt-4o",
    "gpt-4.1",
  ]);
});

test("OpenAI and xAI separate media from chat and embedding", async () => {
  const list = {
    data: [
      "grok-imagine-image",
      "grok-imagine-video",
      "text-embedding-3-large",
      "gpt-4o",
      "gpt-image-2",
      "sora-2",
      "o3",
    ].map((id) => ({ id })),
  };
  replies(list, list, list, list, list);
  expect(await inventory("image", "xai")).toEqual([
    { id: "grok-imagine-image" },
  ]);
  expect(await inventory("video", "xai")).toEqual([
    { id: "grok-imagine-video" },
  ]);
  expect(await inventory("image", "openai")).toEqual([{ id: "gpt-image-2" }]);
  expect(
    await inventory("embedding", "openai", "https://api.openai.com/v1/"),
  ).toEqual([{ id: "text-embedding-3-large", dimensions: 3072 }]);
  expect(await inventory("watchdog", "openai")).toEqual([
    { id: "gpt-4o" },
    { id: "o3", unsupported: true },
  ]);
});

test("Google uses opaque pagination tokens, header auth and runtime method checks", async () => {
  const nextPageToken = "https://other.invalid/?a=b&key=bad";
  const calls = replies(
    { models: [{ name: "models/imagen-4" }], nextPageToken },
    {
      models: [
        {
          name: "models/veo-4-preview",
          displayName: "Veo",
          supportedGenerationMethods: ["predict"],
        },
      ],
    },
  );
  expect(await inventory("video", "google")).toEqual([
    { id: "veo-4-preview", name: "Veo", preview: true, unsupported: true },
  ]);
  const url = new URL(calls[1]!.url);
  expect(url.origin).toBe("https://generativelanguage.googleapis.com");
  expect(url.searchParams.get("pageToken")).toBe(nextPageToken);
  expect(url.searchParams.has("key")).toBe(false);
  expect(calls[1]!.headers.get("x-goog-api-key")).toBe("private-token");
});

test("fal limits generation to text inputs", async () => {
  replies({
    models: [
      { endpoint_id: "vendor/mesh", metadata: { category: "text-to-3d" } },
      { endpoint_id: "vendor/edit", metadata: { category: "image-to-3d" } },
    ],
    has_more: false,
  });
  expect(await inventory("model3d", "fal")).toEqual([{ id: "vendor/mesh" }]);
});

test("static, mismatched and custom sources never send credentials", async () => {
  const calls = replies();
  expect(
    await inventory("image", "xai-gateway", "https://api.x.ai/v1"),
  ).toBeNull();
  expect(await inventory("tts", "xai-tts")).toBeNull();
  expect(await inventory("stt", "openai")).toBeNull();
  expect(
    await inventory(
      "embedding",
      "openai",
      "https://api.openai.com@evil.invalid/v1",
    ),
  ).toBeNull();
  await expect(
    fetchInventory(
      {
        kind: "image",
        provider: "cloudflare-workers-ai",
        accountId: "../other",
        apiKey: "key",
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  await expect(
    fetchInventory(
      { kind: "image", provider: "openai", apiKey: "key" },
      AbortSignal.abort(),
    ),
  ).rejects.toThrow();
  expect(calls).toHaveLength(0);
});

test("Workers accepts numeric string pagination and ignores unrelated rows with missing task or bad properties", async () => {
  replies(
    {
      success: true,
      result: [
        { name: "@cf/experimental/no-task", task: null },
        { name: "@cf/experimental/empty-task", task: { name: "" } },
      ],
      result_info: { page: "1", per_page: "2", count: "2", total_pages: "2" },
    },
    {
      success: true,
      result: [
        {
          name: "@cf/openai/whisper-large-v3-turbo",
          task: { name: "Automatic Speech Recognition" },
          properties: [null, "bad", { property_id: "beta", value: "false" }],
        },
      ],
      result_info: { page: "2", per_page: "2", count: "1", total_pages: "2" },
    },
  );
  expect(await inventory("stt", "cloudflare-stt")).toEqual([
    { id: "@cf/openai/whisper-large-v3-turbo" },
  ]);
  for (const badInfo of [
    { page: "", count: "1", total_count: "1" },
    { page: "-1", count: "1", total_count: "1" },
    { page: "1.5", count: "1", total_count: "1" },
    { page: "abc", count: "1", total_count: "1" },
    { page: null, count: "1", total_count: "1" },
    { page: "2", count: "1", total_count: "1" },
    { page: "1", count: "1", total_count: "99999999999999999999" },
  ]) {
    replies({
      success: true,
      result: [chat],
      result_info: badInfo,
    });
    await expect(inventory("stt", "cloudflare-stt")).rejects.toThrow();
  }
  replies(new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }));
  await expect(inventory("stt", "cloudflare-stt")).rejects.toThrow(
    "Invalid model inventory JSON",
  );
});

test("no partial returns on missing, inconsistent or failed Workers pages", async () => {
  for (const last of [
    cf([image], 2, 2),
    cf([chat], 1, 2),
    cf([], 2, 2),
    { success: true, result: [chat] },
    new Response(null, { status: 503 }),
  ]) {
    replies(cf([image], 1, 2), last);
    await expect(inventory("image", "cloudflare-workers-ai")).rejects.toThrow();
  }
});

test("rejects pagination cycles, unhandled continuation, redirects and excessive bodies", async () => {
  const page = { models: [{ name: "models/imagen-4" }], nextPageToken: "same" };
  const calls = replies(page, page);
  await expect(inventory("image", "google")).rejects.toThrow();
  expect(calls).toHaveLength(2);
  for (const bad of [
    { data: [{ id: "gpt-image-1" }], has_more: true },
    { data: [{}] },
    Response.redirect("https://other.invalid"),
    new Response("{"),
    { data: [{ id: "gpt-image-1" }], padding: "x".repeat(2100000) },
  ]) {
    replies(bad);
    await expect(inventory("image", "openai")).rejects.toThrow();
  }
});

test("Gateway discovers prompt-compatible xAI routes on Cloudflare only", async () => {
  const list = cf([
    {
      model_id: "xai/grok-imagine-video-2",
      modality: "text-to-video",
      name: "Grok 2",
    },
    { model_id: "xai/grok-imagine-video-3", modality: "image-to-video" },
    { model_id: "xai/grok-imagine-image-3", modality: "text-to-image" },
    { model_id: "other/grok-imagine-video", modality: "text-to-video" },
  ]);
  const calls = replies(list, list);
  expect(await inventory("video", "xai-gateway")).toEqual([
    { id: "grok-imagine-video-2", name: "Grok 2" },
    { id: "grok-imagine-video-3", unsupported: true },
  ]);
  expect(await inventory("image", "xai-gateway")).toEqual([
    { id: "grok-imagine-image-3" },
  ]);
  for (const call of calls) {
    expect(call.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/ai/models?author=xai&page=1&per_page=50",
    );
    expect(call.headers.get("authorization")).toBe("Bearer private-token");
  }
});

test("published retirements override discovery, and dates remain advisory", async () => {
  const calls = replies(
    cf([
      { name: "@cf/myshell-ai/melotts", task: "Text-to-Speech" },
      {
        name: "@cf/deepgram/aura-1",
        task: "Text-to-Speech",
        properties: [{ property_id: "deprecation_date", value: "2027-02-01" }],
      },
      { name: "@cf/new/disabled", task: "Text-to-Speech", active: false },
    ]),
  );
  expect(await inventory("tts", "cloudflare-tts")).toEqual([
    { id: "@cf/myshell-ai/melotts", unsupported: true, retired: true },
    {
      id: "@cf/deepgram/aura-1",
      deprecated: true,
      retiresAt: Date.parse("2027-02-01"),
    },
    { id: "@cf/new/disabled", unsupported: true },
  ]);
  expect(calls).toHaveLength(1);
});

test("unavailable schemas cannot hide built-ins or starve later models", async () => {
  const list = cf([
    { name: "@cf/deepgram/aura-1", task: "Text-to-Speech" },
    ...Array.from({ length: 14 }, (_, i) => ({
      name: "@cf/new/voice-" + i,
      task: "Text-to-Speech",
    })),
  ]);
  const calls = replies(
    list,
    ...Array.from({ length: 12 }, () => new Response(null, { status: 404 })),
    list,
    new Response(null, { status: 403 }),
  );
  const request = {
    kind: "tts" as const,
    provider: "cloudflare-tts",
    apiKey: "test",
    accountId: "acct",
  };
  const shared = { pool: new Map(), scope: "fixture" };
  const first = await fetchInventory(
    request,
    new AbortController().signal,
    shared,
  );
  expect(first?.[0]?.unsupported).toBeUndefined();
  const second = await fetchInventory(request, new AbortController().signal, {
    ...shared,
    previous: first!,
  });
  expect(new URL(calls.at(-1)!.url).searchParams.get("model")).toBe(
    "@cf/new/voice-11",
  );
  expect(second?.[0]?.unsupported).toBeUndefined();
});
