import { describe, expect, test } from "bun:test"
import { parseBlocks, safeImageUrl, safeUrl, tokenizeInline } from "./markdown"

const PNG_PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

describe("safeUrl", () => {
  test("allows https, relative, anchor, and root-relative urls", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a")
    expect(safeUrl("http://example.com")).toBe("http://example.com")
    expect(safeUrl("/plugins/foo")).toBe("/plugins/foo")
    expect(safeUrl("#section")).toBe("#section")
    expect(safeUrl("./docs")).toBe("./docs")
    expect(safeUrl("../up")).toBe("../up")
  })

  test("rejects javascript:, data:, vbscript:, and unknown schemes", () => {
    expect(safeUrl("javascript:alert(1)")).toBeNull()
    expect(safeUrl("JAVASCRIPT:x")).toBeNull()
    expect(safeUrl("data:text/html;base64,AAAA")).toBeNull()
    expect(safeUrl("vbscript:msgbox")).toBeNull()
    expect(safeUrl("file:///etc/passwd")).toBeNull()
    expect(safeUrl("ftp://host/x")).toBeNull()
    expect(safeUrl("")).toBeNull()
  })
})

describe("tokenizeInline", () => {
  test("parses code, bold, italic, and links", () => {
    const tokens = tokenizeInline("a `x` **b** *c* [t](https://e.com) end")
    expect(tokens.map((token) => token.kind)).toEqual([
      "text",
      "code",
      "text",
      "strong",
      "text",
      "em",
      "text",
      "link",
      "text",
    ])
  })

  test("renders unsafe link targets as plain label text", () => {
    const tokens = tokenizeInline("[click](javascript:alert(1))")
    expect(tokens).toHaveLength(1)
    expect(tokens[0]?.kind).toBe("text")
    expect((tokens[0] as { text: string }).text).toBe("click")
  })

  test("autolinks bare https urls only", () => {
    const tokens = tokenizeInline("see https://example.com/x now")
    const link = tokens.find((token) => token.kind === "link")
    expect(link).toEqual({
      kind: "link",
      text: "https://example.com/x",
      url: "https://example.com/x",
    })
  })

  test("keeps formatting inside code spans literal", () => {
    const tokens = tokenizeInline("`**not bold**`")
    expect(tokens).toHaveLength(1)
    expect(tokens[0]?.kind).toBe("code")
  })
})

describe("safeImageUrl", () => {
  test("allows strict base64 image data uris", () => {
    expect(safeImageUrl(`data:image/png;base64,${PNG_PIXEL}`)).toBe(
      `data:image/png;base64,${PNG_PIXEL}`,
    )
    expect(safeImageUrl("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe(
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
    )
    expect(safeImageUrl("data:image/gif;base64,R0lGODlhAQ==")).toBe(
      "data:image/gif;base64,R0lGODlhAQ==",
    )
    expect(safeImageUrl("data:image/webp;base64,UklGRg==")).toBe(
      "data:image/webp;base64,UklGRg==",
    )
  })

  test("rejects svg, non-image data uris, url-encoded and whitespace payloads", () => {
    expect(safeImageUrl("data:image/svg+xml;base64,PHN2Zy8+")).toBeNull()
    expect(safeImageUrl("data:image/svg+xml,%3Csvg/%3E")).toBeNull()
    expect(safeImageUrl("data:text/html;base64,AAAA")).toBeNull()
    expect(safeImageUrl("data:image/png;base64,AA AA")).toBeNull()
    expect(safeImageUrl("data:image/png;base64,AAAA;charset=x")).toBeNull()
    expect(safeImageUrl("javascript:alert(1)")).toBeNull()
    expect(safeImageUrl("https://example.com/x.png")).toBeNull()
  })

  test("rejects oversized payloads", () => {
    const huge = `data:image/png;base64,${"A".repeat(400_001)}`
    expect(safeImageUrl(huge)).toBeNull()
  })
})

describe("image tokens", () => {
  test("a base64 data-URI image becomes an image token", () => {
    const tokens = tokenizeInline(
      `before ![shot](data:image/png;base64,${PNG_PIXEL}) after`,
    )
    expect(tokens.map((token) => token.kind)).toEqual(["text", "image", "text"])
    const image = tokens[1] as { alt: string; url: string }
    expect(image.alt).toBe("shot")
    expect(image.url).toBe(`data:image/png;base64,${PNG_PIXEL}`)
  })

  test("a remote image keeps the no-remote-loads policy: plain link", () => {
    const tokens = tokenizeInline("![logo](https://example.com/logo.png)")
    expect(tokens.map((token) => token.kind)).toEqual(["link"])
    expect(tokens[0]).toEqual({
      kind: "link",
      text: "logo",
      url: "https://example.com/logo.png",
    })
  })

  test("an unsafe image target degrades to its label text", () => {
    const tokens = tokenizeInline("![x](data:image/svg+xml;base64,PHN2Zy8+)")
    expect(tokens).toHaveLength(1)
    expect(tokens[0]?.kind).toBe("text")
    expect((tokens[0] as { text: string }).text).toBe("x")
  })

  test("empty-alt images still tokenize", () => {
    const tokens = tokenizeInline(`![](data:image/png;base64,${PNG_PIXEL})`)
    expect(tokens).toHaveLength(1)
    expect(tokens[0]?.kind).toBe("image")
  })
})

describe("parseBlocks", () => {
  test("parses headings, paragraphs, lists, quote, code, and hr", () => {
    const blocks = parseBlocks(
      [
        "# Title",
        "",
        "Para one",
        "wrapped line",
        "",
        "- a",
        "- b",
        "",
        "1. one",
        "2. two",
        "",
        "> quoted",
        "",
        "```sh",
        "ob-plugin install x",
        "```",
        "",
        "---",
      ].join("\n"),
    )
    expect(blocks).toEqual([
      { kind: "h", level: 1, text: "Title" },
      { kind: "p", lines: ["Para one", "wrapped line"] },
      { kind: "ul", items: ["a", "b"] },
      { kind: "ol", items: ["one", "two"] },
      { kind: "quote", lines: ["quoted"] },
      { kind: "code", text: "ob-plugin install x", lang: "sh" },
      { kind: "hr" },
    ])
  })

  test("image syntax degrades to a plain paragraph (no remote loads)", () => {
    const blocks = parseBlocks("![logo](https://example.com/logo.png)")
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.kind).toBe("p")
  })

  test("base64 data-URI images stay paragraphs too", () => {
    const blocks = parseBlocks(`![shot](data:image/png;base64,${PNG_PIXEL})`)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.kind).toBe("p")
  })

  test("raw HTML lines stay inert text inside paragraphs", () => {
    const blocks = parseBlocks("<script>alert(1)</script> plain")
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.kind).toBe("p")
  })

  test("handles CRLF and empty input", () => {
    expect(parseBlocks("a\r\nb")).toEqual([{ kind: "p", lines: ["a", "b"] }])
    expect(parseBlocks("")).toEqual([])
  })
})
