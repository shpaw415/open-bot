import { retiredModel } from "./model-lifecycle";
import { matchSpeechSchema, type SpeechProfile } from "./voice-profile";
import { voiceModelSpec, voiceProviderForKind } from "./voice-catalog";
import {
  videoModelLooksLikeImage,
  videoModelMatchesProvider,
} from "./video-providers";

export type InventoryRequest = {
  kind:
    | "image"
    | "video"
    | "model3d"
    | "system1"
    | "watchdog"
    | "stt"
    | "tts"
    | "embedding"
    | "vlm";
  provider: string;
  apiKey: string;
  accountId?: string | null;
  baseUrl?: string | null;
};

export type Model = {
  retired?: boolean;
  retiresAt?: number;
  speech?: SpeechProfile;
  checkedAt?: number;
  maxChars?: number;
  pendingSchema?: boolean;
  id: string;
  name?: string;
  deprecated?: boolean;
  preview?: boolean;
  dimensions?: number;
  unsupported?: boolean;
};
type Row = Record<string, unknown>;
type Source = { base: string; path: string; headers: Record<string, string> };

// Match the pair, not a vault slug: in particular xai-gateway has a Cloudflare key.
function source({
  kind,
  provider,
  accountId,
  apiKey,
}: InventoryRequest): Source | null {
  const bearer = (base: string, path = "/models") => ({
    base,
    path,
    headers: { authorization: `Bearer ${apiKey}` },
  });
  switch (`${kind}:${provider}`) {
    case "image:xai-gateway":
    case "video:xai-gateway": {
      if (!accountId || !/^[a-zA-Z0-9_-]{1,64}$/.test(accountId))
        throw Error("Invalid Cloudflare account");
      return bearer(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai`,
        "/models?author=xai&page=1&per_page=50",
      );
    }
    case "image:cloudflare-workers-ai":
    case "embedding:cloudflare-workers-ai":
    case "vlm:cloudflare-workers-ai":
    case "watchdog:workers-ai":
    case "system1:cloudflare-clef":
    case "stt:cloudflare-stt":
    case "tts:cloudflare-tts": {
      if (!accountId || !/^[a-zA-Z0-9_-]{1,64}$/.test(accountId))
        throw Error("Invalid Cloudflare account");
      const ai = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai`;
      return bearer(
        ai,
        "/models/search?page=1&per_page=50&include_deprecated=true",
      );
    }
    case "image:openai":
    case "video:openai":
    case "embedding:openai":
    case "watchdog:openai":
    case "vlm:openai":
    case "stt:openai-stt":
    case "tts:openai-tts":
      return bearer("https://api.openai.com/v1");
    case "image:xai":
      return bearer("https://api.x.ai/v1", "/image-generation-models");
    case "video:xai":
      return bearer("https://api.x.ai/v1", "/video-generation-models");
    case "watchdog:xai":
    case "vlm:xai":
      return bearer("https://api.x.ai/v1", "/language-models");
    case "stt:xai-stt":
      return bearer("https://api.x.ai/v1");
    case "stt:groq-stt":
    case "vlm:groq":
      return bearer("https://api.groq.com/openai/v1");
    case "image:google":
    case "video:google":
    case "vlm:google":
    case "embedding:gemini":
      return {
        base: "https://generativelanguage.googleapis.com/v1beta",
        path: "/models?pageSize=100",
        headers: { "x-goog-api-key": apiKey },
      };
    case "embedding:cohere":
      return bearer(
        "https://api.cohere.com",
        "/v1/models?endpoint=embed&page_size=100",
      );
    case "embedding:jina":
      return { base: "https://api.jina.ai/v1", path: "/models", headers: {} };
    case "vlm:anthropic":
      return {
        base: "https://api.anthropic.com/v1",
        path: "/models?limit=100",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      };
    case "vlm:openrouter":
      return bearer("https://openrouter.ai/api/v1");
    case "vlm:mistral":
      return bearer("https://api.mistral.ai/v1");
    case "vlm:zai":
    case "vlm:zhipuai":
      return bearer("https://api.z.ai/api/paas/v4");
    case "vlm:kimi":
    case "vlm:moonshot":
      return bearer("https://api.moonshot.ai/v1");
    case "vlm:togetherai":
      return bearer("https://api.together.xyz/v1");
    case "vlm:deepseek":
      return bearer("https://api.deepseek.com/v1");
    case "image:replicate":
    case "video:replicate":
      return bearer(
        "https://api.replicate.com/v1",
        `/collections/text-to-${kind}`,
      );
    case "video:fal":
    case "model3d:fal":
      return {
        base: "https://api.fal.ai/v1",
        path: `/models?category=text-to-${kind === "video" ? "video" : "3d"}&limit=50`,
        headers: {}, // Public catalog; the queue key stays local.
      };
    default:
      return null;
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid or incomplete model inventory");
}

function object(value: unknown): Row {
  check(value && typeof value === "object" && !Array.isArray(value));
  return value as Row;
}

function text(value: unknown): string {
  check(typeof value === "string" && value.trim());
  return value;
}

function intField(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const n =
    typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : value;
  check(typeof n === "number" && Number.isSafeInteger(n) && n >= 0);
  return n;
}

async function readPage(
  url: URL,
  headers: Source["headers"],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const res = await fetch(url.href, { headers, signal, redirect: "error" });
  const limit = 2 * 1024 * 1024;
  if (
    res.status !== 200 ||
    res.redirected ||
    Number(res.headers.get("content-length")) > limit
  ) {
    void res.body?.cancel().catch(() => {});
    throw Error(`Model inventory refused (${res.status})`);
  }
  check(res.body);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0,
    body = "";
  for await (const chunk of res.body) {
    signal.throwIfAborted();
    size += chunk.byteLength;
    check(size <= limit);
    try {
      body += decoder.decode(chunk, { stream: true });
    } catch {
      throw Error("Invalid model inventory JSON");
    }
  }
  signal.throwIfAborted();
  try {
    const value = JSON.parse(body + decoder.decode());
    if (Array.isArray(value) && url.hostname === "api.together.xyz")
      return object({ data: value });
    return object(value);
  } catch {
    throw Error("Invalid model inventory JSON");
  }
}

const dimensions = new Map<string, number>([
  ["text-embedding-3-small", 1536],
  ["text-embedding-3-large", 3072],
  ["text-embedding-ada-002", 1536],
  ["gemini-embedding-001", 3072],
  ["gemini-embedding-2", 3072],
  ["jina-embeddings-v3", 1024],
  ["jina-embeddings-v4", 2048],
  ["embed-english-v3.0", 1024],
  ["embed-multilingual-v3.0", 1024],
  ["text-embedding-004", 768],
  ["@cf/qwen/qwen3-embedding-0.6b", 1024],
  ["@cf/baai/bge-m3", 1024],
  ["@cf/baai/bge-small-en-v1.5", 384],
  ["@cf/baai/bge-base-en-v1.5", 768],
  ["@cf/baai/bge-large-en-v1.5", 1024],
  ["@cf/google/embeddinggemma-2", 768],
]);

function workersModel(kind: InventoryRequest["kind"], row: Row, model: Model) {
  const clef = /^@cf\/cloudflare\/clef(?:-[a-z0-9._-]+)?$/.test(model.id);
  if (kind === "system1") {
    if (!clef) return false;
    model.id = model.id.slice("@cf/cloudflare/".length);
    return true;
  }
  if (clef || model.id.startsWith("@cf/cloudflare/clairic")) return false;
  const rawTask =
    typeof row.task === "string"
      ? row.task
      : row.task && typeof row.task === "object" && !Array.isArray(row.task)
        ? (row.task as Row).name
        : "";
  if (typeof rawTask !== "string" || !rawTask.trim()) return false;
  const task = rawTask.toLowerCase().replace(/[\s_\p{Pd}]/gu, "");
  switch (kind) {
    case "image":
      return task === "texttoimage";
    case "stt":
      return [
        "automaticspeechrecognition",
        "speechrecognition",
        "speechtotext",
        "asr",
      ].includes(task);
    case "tts":
      return task === "texttospeech";
    case "embedding":
      if (/rerank/i.test(model.id)) return false;
      return /^(?:text|multimodal)?embeddings?$/.test(task);
    case "watchdog":
      return task === "textgeneration";
    case "vlm":
      if (
        model.id === "@cf/google/gemma-4-26b-a4b-it" &&
        task === "textgeneration"
      )
        return true;
      if (task === "imagetotext" || task === "visualquestionanswering")
        return true;
      if (task === "visionlanguage" || task === "visionlanguagemodel")
        return true;
      if (task !== "textgeneration") return false;
      // Workers lists multimodal chat under Text Generation too.
      if (
        !/vision|multimodal|image input|[-/]vl[-\d]|mistral-small-3\.1|llama-4/i.test(
          `${model.id} ${row.description} ${JSON.stringify(row.properties)} ${JSON.stringify(row.tags)}`,
        )
      )
        model.unsupported = true;
      return true;
    default:
      return false;
  }
}

function matches({ provider, kind }: InventoryRequest, row: Row, model: Model) {
  const { id } = model;
  if (provider === "xai-gateway") {
    const family =
      kind === "image"
        ? /^grok-(?:imagine-)?image(?:-|$)/
        : /^grok-imagine-video(?:-|$)/;
    if (!family.test(id)) return false;
    if (row.modality !== "text-to-" + kind) model.unsupported = true;
    return true;
  }
  if (id.startsWith("@")) return workersModel(kind, row, model);
  if (provider === "replicate") {
    // gen-image/video POST to the official unversioned predictions endpoint.
    if (row.is_official !== true) model.unsupported = true;
    return true;
  }
  if (provider === "fal") {
    const category = text(object(row.metadata).category);
    return category === (kind === "video" ? "text-to-video" : "text-to-3d");
  }
  if (provider === "google" || provider === "gemini") {
    const methods = row.supportedGenerationMethods;
    check(methods === undefined || Array.isArray(methods));
    const needs = (method: string) => {
      if (methods && !methods.includes(method)) model.unsupported = true;
      return true;
    };
    if (kind === "embedding")
      return (
        methods?.includes("embedContent") ||
        (/embed/.test(id) && needs("embedContent"))
      );
    if (kind === "video")
      return /^veo-/.test(id) && needs("predictLongRunning");
    if (kind === "image")
      return /^imagen-/.test(id)
        ? needs("predict")
        : /^(?:gemini-.*image|nano-banana(?:-|$))/.test(id) &&
            needs("generateContent");
    return (
      /^gemini-/.test(id) &&
      !/image|audio|tts|embed|live|robotics/.test(id) &&
      needs("generateContent")
    );
  }
  if (kind === "stt") return /whisper|transcrib|(?:^|-)stt(?:-|$)/i.test(id);
  if (kind === "tts") return /(?:^|-)tts(?:-|$)/i.test(id);
  if (provider === "xai" && row.input_modalities !== undefined) {
    check(Array.isArray(row.input_modalities));
    if (!row.input_modalities.includes(kind === "vlm" ? "image" : "text"))
      model.unsupported = true;
  }
  if (kind === "image")
    return provider === "xai"
      ? /^grok-(?:imagine-)?image|^grok-2-image/.test(id)
      : /^(?:gpt-image-|dall-e-|chatgpt-image-)/.test(id);
  if (kind === "video") return videoModelMatchesProvider(provider, id);
  if (kind === "embedding") {
    if (provider === "cohere")
      return (
        row.endpoints === undefined ||
        (Array.isArray(row.endpoints) && row.endpoints.includes("embed"))
      );
    if (provider === "jina")
      return /^jina-(?:(?:code-)?embeddings?|clip)-/.test(id);
    return /^text-embedding-/.test(id);
  }
  if (provider === "openai") {
    if (
      !/^(?:gpt-\d|chatgpt-|o[134])/.test(id) ||
      /audio|realtime|image|tts|transcrib|instruct/.test(id)
    )
      return false;
    // watchdog-daemon sends max_tokens and temperature:0.
    if (
      /codex|deep-research|^o1|^gpt-5.*-pro/.test(id) ||
      (kind === "watchdog" && !/^gpt-[34]/.test(id)) ||
      (kind === "vlm" &&
        /^(?:gpt-3|o3-mini|gpt-4(?:$|-(?:32k|\d|turbo-preview)))/.test(id))
    )
      model.unsupported = true;
    return true;
  }
  if (provider === "xai") {
    if (
      !/^grok-/.test(id) ||
      /imagine|image|voice|audio|transcrib|embed|video/.test(id)
    )
      return false;
    if (
      kind === "vlm" &&
      !row.input_modalities &&
      !/vision|^grok-[4-9]/.test(id)
    )
      model.unsupported = true;
    return true;
  }
  if (provider === "anthropic") return /^claude-/.test(id);
  if (provider === "openrouter") {
    const arch = object(row.architecture);
    check(
      Array.isArray(arch.input_modalities) &&
        Array.isArray(arch.output_modalities),
    );
    return (
      arch.input_modalities.includes("image") &&
      arch.output_modalities.includes("text")
    );
  }
  if (provider === "mistral") return object(row.capabilities).vision === true;
  return /vision|pixtral|llama-4|[-/]vl[-\d]|glm-\d[.\d]*v|kimi-k2\.5/i.test(
    id,
  );
}

function parse(
  input: InventoryRequest,
  row: Row,
  workers: boolean,
): Model | null {
  const { kind, provider } = input;
  const google = provider === "google" || provider === "gemini";
  const meta = provider === "fal" ? object(row.metadata) : row;
  let id =
    provider === "xai-gateway"
      ? text(row.model_id).slice(4)
      : google
        ? text(row.name).replace(/^models\//, "")
        : workers || provider === "cohere"
          ? text(row.name)
          : provider === "replicate"
            ? `${text(row.owner)}/${text(row.name)}`
            : text(provider === "fal" ? row.endpoint_id : row.id);
  if (provider === "jina") id = id.replace(/^jina-ai\//, "");
  if (google) check(/^[\w.-]+$/.test(id));
  if (provider === "replicate") check(/^[\w-]+\/[\w-]+$/.test(id));
  if (provider === "fal")
    check(/^[\w~-][\w.~-]*(?:\/[\w~-][\w.~-]*)+$/.test(id));
  check(
    id.length <= 256 &&
      /^[\w@~][\w@.:+~/-]*$/.test(id) &&
      !id.includes("..") &&
      !id.split("/").some((part) => !part || part === "."),
  );
  check(workers === id.startsWith("@"));
  const model: Model = { id };
  if (workers && retiredModel(id)) {
    model.unsupported = true;
    model.retired = true;
  }
  if (!matches(input, row, model)) return null;
  const name =
    meta.display_name ?? meta.displayName ?? (google ? undefined : meta.name);
  if (typeof name === "string" && name !== id) model.name = name.slice(0, 160);
  const date = (value: unknown) => {
    if (
      typeof value === "string" &&
      /^\d{4}-\d{2}-\d{2}(?:T.*Z)?$/.test(value)
    ) {
      const at = Date.parse(value);
      if (Number.isFinite(at) && at > 0) model.retiresAt = at;
    }
  };
  date(meta.deprecation_date ?? row.retires_at);
  if (workers && Array.isArray(row.properties)) {
    for (const property of row.properties) {
      if (!property || typeof property !== "object" || Array.isArray(property))
        continue;
      const { property_id, value } = property as Row;
      if (!value || value === "false") continue;
      if (property_id === "deprecation_date") date(value);
      if (property_id === "deprecated" || property_id === "deprecation_date")
        model.deprecated = true;
      if (property_id === "beta" || property_id === "preview")
        model.preview = true;
      if (
        kind === "embedding" &&
        property_id === "dimensions" &&
        /^[1-9]\d{0,5}$/.test(String(value))
      )
        model.dimensions = Number(value);
    }
  }
  if (
    meta.deprecated ||
    meta.deprecation_date ||
    meta.status === "deprecated" ||
    row.retires_at
  )
    model.deprecated = true;
  if (
    meta.preview ||
    meta.beta ||
    meta.experimental ||
    /(?:^|[-/])(preview|beta|exp|experimental)\b/i.test(id)
  )
    model.preview = true;
  if (meta.active === false || meta.status === "disabled" || meta.unsupported)
    model.unsupported = true;
  if (kind === "embedding") {
    const n =
      row.dimensions ??
      row.dimension ??
      row.embedding_dimension ??
      model.dimensions ??
      dimensions.get(id);
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0)
      model.dimensions = n;
  }
  if (kind === "stt" || kind === "tts") {
    const spec = voiceProviderForKind(provider, kind);
    if (!spec || !voiceModelSpec(spec, id)) model.unsupported = true;
  }
  if (
    kind === "video" &&
    (videoModelLooksLikeImage(id) || !videoModelMatchesProvider(provider, id))
  )
    model.unsupported = true;
  return model;
}

// Concurrent projections of the same credential and destination share only
// in-flight pages. Raw provider payloads never enter the durable cache.
export type PagePool = Map<string, Promise<Row>>;
export async function fetchInventory(
  input: InventoryRequest,
  signal: AbortSignal,
  shared?: {
    pool: PagePool;
    scope: string;
    previous?: readonly Model[];
    checkCurrent?: () => void;
  },
): Promise<Model[] | null> {
  const api = source(input);
  const base = input.baseUrl?.trim().replace(/\/$/, "");
  if (!api) return null;
  check(input.apiKey.trim());
  const url = new URL(api.base + api.path);
  const cloudflare = url.hostname === "api.cloudflare.com";
  const workers = cloudflare && input.provider !== "xai-gateway";
  const clefPrefix = `${api.base}/run/@cf/cloudflare/`;
  const savedClef =
    input.provider === "cloudflare-clef" &&
    base?.startsWith(clefPrefix) &&
    /^clef(?:-[a-z0-9._-]+)?$/.test(base.slice(clefPrefix.length));
  if (
    base &&
    base !== api.base &&
    !savedClef &&
    !(workers && base === `${api.base}/v1`)
  )
    return null;
  const { provider } = input;
  const models = new Map<string, Model>();
  const disabled = new Set<string>();
  async function complete() {
    const { kind } = input;
    if (workers && (kind === "stt" || kind === "tts")) {
      const previous = new Map(shared?.previous?.map((m) => [m.id, m]));
      const pending: Model[] = [];
      const now = Date.now();
      for (const model of models.values()) {
        const builtIn =
          shared && kind === "tts" && model.id.startsWith("@cf/deepgram/aura-");
        if (
          disabled.has(model.id) ||
          (!builtIn && !model.unsupported) ||
          model.retired ||
          !/^@cf\/[a-z0-9_-]+\/[a-z0-9._-]+$/i.test(model.id)
        )
          continue;
        const old = previous.get(model.id);
        if (
          old?.checkedAt &&
          now >= old.checkedAt &&
          now - old.checkedAt < 86_400_000
        ) {
          model.checkedAt = old.checkedAt;
          if (old.maxChars) model.maxChars = old.maxChars;
          if (old.speech) {
            model.speech = old.speech;
            delete model.unsupported;
          }
          if (old.pendingSchema) model.pendingSchema = true;
          if (now - old.checkedAt < 900_000) continue;
        } else if (model.unsupported) model.pendingSchema = true;
        pending.push(model);
      }
      // Oldest first so a large catalog cannot starve new models. Schema
      // availability is independent of the permission to list models.
      pending.sort((a, b) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0));
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
      for (const model of pending.slice(0, 12)) {
        if (deadline.aborted) break;
        shared?.checkCurrent?.();
        const endpoint = new URL(api!.base + "/models/schema");
        endpoint.searchParams.set("model", model.id);
        try {
          const schema = await readPage(endpoint, api!.headers, deadline);
          if (schema.success !== true || !schema.result) {
            model.checkedAt = now;
            continue;
          }
          if (!model.unsupported && !model.speech) {
            const fields = object(
              object(object(schema.result).input).properties,
            );
            const field = object(fields.text);
            const limit = field.maxLength;
            if (
              field.type === "string" &&
              typeof limit === "number" &&
              Number.isSafeInteger(limit) &&
              limit > 0
            )
              model.maxChars = Math.min(2000, limit);
            model.checkedAt = now;
            continue;
          }
          const speech = matchSpeechSchema(kind, model.id, schema);
          model.checkedAt = now;
          delete model.pendingSchema;
          if (speech) {
            model.speech = speech;
            delete model.unsupported;
          } else {
            delete model.speech;
            model.unsupported = true;
          }
        } catch (error) {
          signal.throwIfAborted();
          if (!model.checkedAt) model.checkedAt = now;
          if (error instanceof Error && /\((401|403|429)\)/.test(error.message))
            break;
        }
      }
    }
    return [...models.values()];
  }
  const cursors = new Set<string>();
  const workersIds = new Set<string>();
  let count = 0,
    total: number | undefined,
    pages: number | undefined;
  for (let page = 1; page <= 20; page++) {
    shared?.checkCurrent?.();
    const pageKey = shared?.scope + ":" + url.href;
    let pending = shared?.pool.get(pageKey);
    if (!pending) {
      pending = readPage(url, api.headers, signal).finally(() =>
        shared?.pool.delete(pageKey),
      );
      shared?.pool.set(pageKey, pending);
    }
    const body = await pending;
    signal.throwIfAborted();
    check(
      !body.error &&
        !body.partial &&
        !body.truncated &&
        !body.next &&
        !(body.links && object(body.links).next) &&
        body.success !== false,
    );
    const rows = cloudflare
      ? body.result
      : provider === "xai"
        ? (body.models ?? body.data)
        : ["google", "gemini", "cohere", "fal", "replicate"].includes(provider)
          ? body.models
          : body.data;
    check(Array.isArray(rows));
    check(
      rows.length > 0 ||
        (cloudflare && page > 1 && total === undefined && pages === undefined),
    );
    count += rows.length;
    check(count <= 5000);
    for (const row of rows) {
      if (cloudflare) {
        const id = text(workers ? object(row).name : object(row).model_id);
        check(!workersIds.has(id));
        workersIds.add(id);
        if (!workers && !/^xai\/[a-zA-Z0-9._-]+$/.test(id)) continue;
      }
      const item = object(row);
      if (
        (provider === "xai" || provider === "xai-stt") &&
        item.aliases != null
      ) {
        check(Array.isArray(item.aliases) && item.aliases.length <= 100);
        for (const alias of item.aliases) {
          const candidate = parse(input, { ...item, id: alias }, workers);
          if (candidate && !models.has(candidate.id))
            models.set(candidate.id, candidate);
        }
      }
      const model = parse(input, item, workers);
      if (
        model &&
        (item.active === false ||
          item.status === "disabled" ||
          item.unsupported)
      )
        disabled.add(model.id);
      if (model) models.set(model.id, model);
      check(models.size <= 5000);
    }
    if (cloudflare) {
      check(
        body.success === true &&
          !(Array.isArray(body.errors) && body.errors.length),
      );
      const info = object(body.result_info);
      const infoPage = intField(info.page);
      const infoCount = intField(info.count);
      const infoTotal = intField(info.total_count);
      const infoPages = intField(info.total_pages);
      check(infoPage === undefined || infoPage === page);
      check(infoCount === undefined || infoCount === rows.length);
      if (infoTotal !== undefined) {
        check(infoTotal >= count);
        check(total === undefined || total === infoTotal);
        total = infoTotal;
      }
      if (infoPages !== undefined) {
        check(infoPages >= page);
        check(pages === undefined || pages === infoPages);
        pages = infoPages;
      }
      if (infoTotal === undefined && infoPages === undefined) {
        // The SDK's V4PagePaginationArray also permits count-only pages.
        // Probe through the empty terminator even if the server caps per_page.
        check(
          total === undefined &&
            pages === undefined &&
            infoPage === page &&
            infoCount === rows.length,
        );
        if (!rows.length) return complete();
      }
      if (pages !== undefined && total !== undefined)
        check((page === pages) === (count === total));
      if (page === pages || count === total) return complete();
      url.searchParams.set("page", String(page + 1));
      continue;
    }
    let cursor: unknown,
      param = "";
    if (provider === "anthropic" || provider === "fal") {
      check(typeof body.has_more === "boolean");
      param = provider === "fal" ? "cursor" : "after_id";
      if (body.has_more)
        cursor = text(provider === "fal" ? body.next_cursor : body.last_id);
    } else if (provider === "google" || provider === "gemini") {
      param = "pageToken";
      cursor = body.nextPageToken;
    } else if (provider === "cohere") {
      param = "page_token";
      cursor = body.next_page_token;
    } else
      check(
        !body.has_more &&
          !body.next_cursor &&
          !body.next_page_token &&
          !body.nextPageToken,
      );
    if (cursor == null || cursor === "") {
      check(
        !body.has_more &&
          !body.next_cursor &&
          !body.next_page_token &&
          !body.nextPageToken,
      );
      check(body.total_count === undefined || count === body.total_count);
      return [...models.values()];
    }
    const token = text(cursor);
    check(token.length <= 2048 && !cursors.has(token));
    cursors.add(token);
    url.searchParams.set(param, token);
  }
  throw Error("Incomplete model inventory: page limit");
}
