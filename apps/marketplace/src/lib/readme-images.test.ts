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

  test("never sends githubToken to external URLs, rejects http:// and image/svg+xml, and cancels oversized/non-ok streams", async () => {
    const seen: { url: string; auth: string | null; redirect?: RequestRedirect }[] = []
    let canceledOverflow = false
    let canceledNonOk = false
    let canceledSvg = false
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      seen.push({
        url,
        auth: headers.get("authorization"),
        redirect: init?.redirect,
      })
      if (url.endsWith("/docs/repo.png")) {
        return imageResponse(ONE_PIXEL_PNG)
      }
      if (url === "https://attacker.example/steal.png") {
        return imageResponse(ONE_PIXEL_PNG)
      }
      if (url === "https://attacker.example/fake.png") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(ONE_PIXEL_PNG)
            controller.close()
          },
          cancel() {
            canceledSvg = true
          },
        })
        return new Response(body, {
          status: 200,
          headers: { "content-type": "image/svg+xml" },
        })
      }
      if (url === "https://attacker.example/chunked-bomb.png") {
        let pulls = 0
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1
            controller.enqueue(new Uint8Array(60_000).fill(0x41))
            if (pulls >= 10) controller.close()
          },
          cancel() {
            canceledOverflow = true
          },
        })
        return new Response(body, {
          status: 200,
          headers: { "content-type": "image/png" },
        })
      }
      if (url === "https://attacker.example/404.png") {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]))
            controller.close()
          },
          cancel() {
            canceledNonOk = true
          },
        })
        return new Response(body, { status: 404 })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const readme = [
      "![repo](docs/repo.png)",
      "![ext](https://attacker.example/steal.png)",
      "![http](http://attacker.example/plaintext.png)",
      "![svg](https://attacker.example/fake.png)",
      "![bomb](https://attacker.example/chunked-bomb.png)",
      "![missing](https://attacker.example/404.png)",
    ].join("\n")

    const out = await inlineReadmeImages(readme, {
      repo: "acme/widget",
      tag: "v1.0.0",
      githubToken: "secret-gh-token",
      fetchImpl,
    })

    // Repo-relative fetch gets Authorization + redirect: manual; external URLs get NO Authorization
    const repoCall = seen.find((s) => s.url.includes("raw.githubusercontent.com"))
    expect(repoCall).toEqual({
      url: "https://raw.githubusercontent.com/acme/widget/v1.0.0/docs/repo.png",
      auth: "Bearer secret-gh-token",
      redirect: "manual",
    })
    const extCalls = seen.filter((s) => s.url.startsWith("https://attacker.example/"))
    expect(extCalls.length).toBe(4)
    for (const c of extCalls) {
      expect(c.auth).toBeNull()
    }
    // Plaintext http:// was never fetched
    expect(seen.some((s) => s.url.startsWith("http://"))).toBe(false)
    // Oversized chunked stream, SVG-as-PNG, and 404 response bodies were all cancelled
    expect(canceledOverflow).toBe(true)
    expect(canceledSvg).toBe(true)
    expect(canceledNonOk).toBe(true)
    expect(out).toContain(`![repo](data:image/png;base64,${PNG_PIXEL})`)
    expect(out).toContain(`![ext](data:image/png;base64,${PNG_PIXEL})`)
    expect(out).toContain("![http](http://attacker.example/plaintext.png)")
    expect(out).toContain("![svg](https://attacker.example/fake.png)")
    expect(out).toContain("![bomb](https://attacker.example/chunked-bomb.png)")
  })

  test("deduplicates repeated failing URLs and enforces a hard attempt ceiling across distinct failing URLs", async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    // 50 repeats of the same failing URL -> fetched only once
    const repeated = Array.from(
      { length: 50 },
      (_, i) => `![img${i}](https://broken.example/missing.png)`,
    ).join(" ")
    await inlineReadmeImages(repeated, {
      repo: "acme/widget",
      tag: "v1.0.0",
      fetchImpl,
    })
    expect(calls).toBe(1)

    // 50 distinct failing URLs -> strictly bounded by MAX_IMAGE_ATTEMPTS (15)
    calls = 0
    const distinct = Array.from(
      { length: 50 },
      (_, i) => `![img${i}](https://broken.example/missing-${i}.png)`,
    ).join(" ")
    await inlineReadmeImages(distinct, {
      repo: "acme/widget",
      tag: "v1.0.0",
      fetchImpl,
    })
    expect(calls).toBe(15)
  })

  test("stays linear-time (<500ms) on 200 KB ReDoS markdown inputs in inlineReadmeImages and stripInlineImages", async () => {
    const fetchImpl = fetchServing(new Map())
    const t0 = performance.now()
    const openBrackets = "![".repeat(100_000)
    expect(
      await inlineReadmeImages(openBrackets, {
        repo: "acme/widget",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(openBrackets)
    const nestedParens = "![a]((x)".repeat(25_000)
    expect(
      await inlineReadmeImages(nestedParens, {
        repo: "acme/widget",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(nestedParens)
    expect(stripInlineImages(openBrackets + "data:image/")).toBe(
      openBrackets + "data:image/",
    )
    const unclosedData = "![a](data:image/".repeat(12_000)
    expect(stripInlineImages(unclosedData)).toBe(unclosedData)
    // 12,500 fenced code blocks + 12,500 image refs must stay O(n log n), not O(n^2)
    const manyFences =
      "```\n```\n".repeat(12_500) + "![a](x)\n".repeat(12_500)
    expect(
      await inlineReadmeImages(manyFences, {
        repo: "acme/widget",
        tag: "v1.0.0",
        fetchImpl,
      }),
    ).toBe(manyFences)
    expect(performance.now() - t0).toBeLessThan(500)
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
