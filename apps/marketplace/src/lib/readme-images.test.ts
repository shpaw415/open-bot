import { describe, expect, test } from "bun:test"
import { inlineReadmeImages, stripInlineImages } from "./readme-images"

const PNG_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

const ONE_PIXEL_PNG = Uint8Array.from(atob(PNG_PIXEL), (char) =>
  char.charCodeAt(0),
)

function imageResponse(bytes: Uint8Array, contentType = "image/png") {
  const copy = bytes.slice()
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": contentType }),
    arrayBuffer: async () => copy.buffer,
  } as unknown as Response
}

function fetchServing(
  urls: Map<string, { body: Uint8Array; type?: string }>,
): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    const entry = urls.get(url)
    if (!entry) return new Response("not found", { status: 404 })
    return imageResponse(entry.body, entry.type ?? "image/png")
  }) as typeof fetch
}

describe("inlineReadmeImages", () => {
  test("inlines a repo-relative image from the tag into a data uri", async () => {
    const fetchImpl = fetchServing(
      new Map([
        [
          "https://raw.githubusercontent.com/acme/widget/v1.2.0/docs/shot.png",
          { body: ONE_PIXEL_PNG },
        ],
      ]),
    )
    const result = await inlineReadmeImages(
      "# Widget\n\n![shot](./docs/shot.png)\n",
      { repo: "acme/widget", tag: "v1.2.0", fetchImpl },
    )
    expect(result).toBe(
      `# Widget\n\n![shot](data:image/png;base64,${PNG_PIXEL})\n`,
    )
  })

  test("inlines an absolute https image url", async () => {
    const fetchImpl = fetchServing(
      new Map([["https://cdn.example.com/pic.png", { body: ONE_PIXEL_PNG }]]),
    )
    const result = await inlineReadmeImages(
      "![pic](https://cdn.example.com/pic.png)",
      { repo: "acme/widget", tag: "v1.0.0", fetchImpl },
    )
    expect(result).toBe(`![pic](data:image/png;base64,${PNG_PIXEL})`)
  })

  test("reuses one fetch for repeated urls", async () => {
    let hits = 0
    const fetchImpl = (async (_input: RequestInfo | URL) => {
      hits += 1
      return imageResponse(ONE_PIXEL_PNG)
    }) as typeof fetch
    const result = await inlineReadmeImages(
      "![a](docs/x.png) ![b](docs/x.png)",
      { repo: "acme/widget", tag: "v1.0.0", fetchImpl },
    )
    expect(hits).toBe(1)
    expect(result).toBe(
      `![a](data:image/png;base64,${PNG_PIXEL}) ![b](data:image/png;base64,${PNG_PIXEL})`,
    )
  })

  test("leaves svg references alone", async () => {
    const fetchImpl = fetchServing(new Map())
    const readme = "![logo](docs/logo.svg)"
    expect(
      await inlineReadmeImages(readme, {
        repo: "a/b",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(readme)
  })

  test("leaves a failed fetch as a plain reference", async () => {
    const readme = "![gone](docs/missing.png)"
    expect(
      await inlineReadmeImages(readme, {
        repo: "a/b",
        tag: "v1.0.0",
        fetchImpl: fetchServing(new Map()),
      }),
    ).toBe(readme)
  })

  test("leaves an image past the per-image byte cap as a reference", async () => {
    const big = new Uint8Array(150_001).fill(0x41)
    const fetchImpl = fetchServing(
      new Map([
        ["https://raw.githubusercontent.com/a/b/v1.0.0/big.png", { body: big }],
      ]),
    )
    const readme = "![big](big.png)"
    expect(
      await inlineReadmeImages(readme, {
        repo: "a/b",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(readme)
  })

  test("stops at the total byte budget", async () => {
    const chunk = new Uint8Array(140_000).fill(0x41)
    const urls = new Map(
      ["a", "b", "c", "d"].map((name) => [
        `https://raw.githubusercontent.com/a/b/v1.0.0/${name}.png`,
        { body: chunk },
      ]),
    )
    const fetchImpl = fetchServing(urls)
    const result = await inlineReadmeImages(
      "![a](a.png) ![b](b.png) ![c](c.png) ![d](d.png)",
      { repo: "a/b", tag: "v1.0.0", fetchImpl },
    )
    expect(result).toContain("![a](data:image/png;base64,")
    expect(result).toContain("![c](data:image/png;base64,")
    expect(result).toContain("![d](d.png)")
  })

  test("never rewrites image syntax inside fenced code blocks", async () => {
    const fetchImpl = fetchServing(
      new Map([
        [
          "https://raw.githubusercontent.com/a/b/v1.0.0/shot.png",
          { body: ONE_PIXEL_PNG },
        ],
      ]),
    )
    const readme = [
      "![shot](shot.png)",
      "",
      "```md",
      "![sample](shot.png)",
      "```",
    ].join("\n")
    const result = await inlineReadmeImages(readme, {
      repo: "a/b",
      tag: "v1.0.0",
      fetchImpl,
    })
    expect(result).toContain(`![shot](data:image/png;base64,${PNG_PIXEL})`)
    expect(result).toContain("![sample](shot.png)")
  })

  test("keeps existing data uris untouched", async () => {
    const fetchImpl = fetchServing(new Map())
    const readme = `![x](data:image/png;base64,${PNG_PIXEL})`
    expect(
      await inlineReadmeImages(readme, {
        repo: "a/b",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(readme)
  })

  test("rejects escaping and scheme-like relative targets", async () => {
    const fetchImpl = fetchServing(new Map())
    const readme =
      "![a](../escape.png) ![b](javascript:alert(1)) ![c](docs/x.png)"
    expect(
      await inlineReadmeImages(readme, {
        repo: "a/b",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(readme)
  })
})

describe("stripInlineImages", () => {
  test("replaces data uris with a placeholder for review prompts", () => {
    const readme = `before ![shot](data:image/png;base64,${PNG_PIXEL}) after`
    expect(stripInlineImages(readme)).toBe(
      "before ![shot](base64 image omitted) after",
    )
  })

  test("keeps plain references", () => {
    expect(stripInlineImages("![a](docs/x.png)")).toBe("![a](docs/x.png)")
  })
})
