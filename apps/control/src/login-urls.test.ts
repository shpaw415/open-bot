import { describe, expect, test } from "bun:test"
import {
  createLoginUrlScanner,
  desktopLoginLinks,
  extractUrls,
  isLocalUrl,
  parseLocalCallbackUrl,
  stripAnsi,
} from "./login-urls"

describe("login urls", () => {
  test("strips ANSI control sequences but keeps newlines", () => {
    expect(stripAnsi("\x1b[1;32mhttps://a.dev\x1b[0m")).toBe("https://a.dev")
    expect(stripAnsi("\x1b]0;title\x07https://a.dev")).toBe("https://a.dev")
    expect(stripAnsi("\x1b(Bhttps://a.dev")).toBe("https://a.dev")
    expect(stripAnsi("a\r\nb")).toBe("a\nb")
  })

  test("extracts urls and trims trailing punctuation", () => {
    expect(
      extractUrls("open https://auth.openai.com/oauth/authorize?x=1 now"),
    ).toEqual(["https://auth.openai.com/oauth/authorize?x=1"])
    expect(extractUrls("see https://opencode.ai/docs.")).toEqual([
      "https://opencode.ai/docs",
    ])
    expect(extractUrls("wrapped (https://a.dev/x)")).toEqual([
      "https://a.dev/x",
    ])
    expect(extractUrls("balanced https://a.dev/x(y) stays")).toEqual([
      "https://a.dev/x(y)",
    ])
    expect(extractUrls("no url here")).toEqual([])
  })

  test("scanner reassembles urls split across chunks and dedupes", () => {
    const scanner = createLoginUrlScanner()
    expect(scanner.push("go to https://auth.exa")).toEqual([])
    expect(scanner.push("mple.com/oauth/authorize?x=1 ok")).toEqual([
      "https://auth.example.com/oauth/authorize?x=1",
    ])
    expect(
      scanner.push("repeat https://auth.example.com/oauth/authorize?x=1"),
    ).toEqual([])
    expect(scanner.urls()).toEqual([
      "https://auth.example.com/oauth/authorize?x=1",
    ])
  })

  test("scanner forgets only links that have left both the output window and the displayed list", () => {
    const scanner = createLoginUrlScanner()
    const links = Array.from({ length: 7 }, (_, i) => `https://a.dev/${i}`)
    expect(scanner.push(`${links.join(" ")} `)).toEqual(links)
    expect(scanner.flush()).toEqual([])
    expect(scanner.urls()).toEqual(links.slice(-5))
    expect(scanner.push(" ".repeat(8100))).toEqual([])
    expect(scanner.push(`${links[6]} ${links[0]} ${links[0]} `)).toEqual([
      links[0],
    ])
    expect(scanner.urls()).toEqual([...links.slice(-4), links[0]])
  })

  test("scanner survives multi-byte chars split across chunks", () => {
    const scanner = createLoginUrlScanner()
    const text = "é https://a.dev/x é"
    const bytes = new TextEncoder().encode(text)
    scanner.push(bytes.slice(0, 2))
    expect(scanner.push(bytes.slice(2))).toContain("https://a.dev/x")
  })

  test("flush emits a url sitting at the buffer edge", () => {
    const scanner = createLoginUrlScanner()
    expect(
      scanner.push("open https://auth.openai.com/oauth/authorize?x=1"),
    ).toEqual([])
    expect(scanner.flush()).toEqual([
      "https://auth.openai.com/oauth/authorize?x=1",
    ])
    expect(scanner.flush()).toEqual([])
  })

  test("isLocalUrl flags the redirect targets we should not open", () => {
    expect(isLocalUrl("http://localhost:1455/auth/callback")).toBe(true)
    expect(isLocalUrl("http://127.0.0.1:19876/mcp/oauth/callback")).toBe(true)
    expect(isLocalUrl("https://auth.openai.com/oauth/authorize")).toBe(false)
    expect(isLocalUrl("not a url")).toBe(false)
  })

  test("desktop sign-in keeps loopback redirects on the CLI host for any issuer", () => {
    for (const target of [
      "http://localhost:1456/auth/callback",
      "http://127.0.0.1:38493/callback",
      "http://[::1]:8080",
    ]) {
      const link =
        "https://accounts.example.org/oauth?response_type=token&redirect_uri=" +
        encodeURIComponent(target)
      const desktop = desktopLoginLinks([link])
      expect(desktop[link]).toMatch(/^[a-f0-9]{64}$/)
      expect(desktopLoginLinks([`${link}&state=other`])[link]).toBeUndefined()
    }
    const claude = "https://claude.ai/oauth/authorize?opaque"
    expect(
      desktopLoginLinks([claude], undefined, "claude-code")[claude],
    ).toBeTruthy()
    expect(
      desktopLoginLinks(
        [
          claude +
            "&redirect_uri=https://platform.claude.com/oauth/code/callback",
        ],
        undefined,
        "claude-code",
      ),
    ).toEqual({})
    const opaque = "https://example.org/login"
    expect(desktopLoginLinks([opaque], "External Browser")[opaque]).toBeTruthy()
    expect(
      desktopLoginLinks([
        "https://github.com/login/device",
        "https://auth.openai.com/codex/device",
        "https://example.org/auth?redirect_uri=http://localhost.example.org",
        "https://example.org/auth?redirect_uri=https://example.org/callback",
        "https://localhost:1234/auth",
        "not a url",
      ]),
    ).toEqual({})
  })

  test("parseLocalCallbackUrl accepts and normalizes loopback callbacks", () => {
    const ok = parseLocalCallbackUrl(
      "http://localhost:1455/auth/callback?code=abc&state=xyz#frag",
    )
    expect(ok).toEqual({
      ok: true,
      url: "http://127.0.0.1:1455/auth/callback?code=abc&state=xyz",
    })
    expect(
      parseLocalCallbackUrl("http://127.0.0.1:19876/mcp/oauth/callback?code=1"),
    ).toEqual({
      ok: true,
      url: "http://127.0.0.1:19876/mcp/oauth/callback?code=1",
    })
  })

  test("parseLocalCallbackUrl rejects everything else", () => {
    for (const bad of [
      undefined,
      "",
      "   ",
      "not a url",
      "https://auth.openai.com/cb?code=1",
      "http://localhost/auth/callback?code=1",
      "http://localhost:1455/auth/callback",
      "x".repeat(2100),
    ]) {
      expect(parseLocalCallbackUrl(bad).ok).toBe(false)
    }
    expect(
      parseLocalCallbackUrl("http://localhost:1455/cb?error=access_denied").ok,
    ).toBe(true)
  })
})
