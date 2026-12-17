import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const dockerfile = readFileSync(join(import.meta.dir, "Dockerfile"), "utf8")

// As the shell reads it: line continuations joined.
const joined = dockerfile.replace(/\\\n\s*/g, " ")

type Pin = {
  version: string
  arches: Record<string, { pkg: string; sha: string }>
}

// The pinned-opencode RUN block: per-arch case arms carrying the npm
// platform package and its sha256, one interpolated tarball URL, and the
// SDK install deriving its version from `opencode --version`.
export function parseOpencodePin(text: string): Pin | null {
  const version = text.match(/\/-\/\$\{oc_pkg\}-(\d+\.\d+\.\d+)\.tgz/)?.[1]
  if (!version) return null
  const arches: Pin["arches"] = {}
  for (const m of text.matchAll(
    /(amd64|arm64)\) oc_pkg=opencode-linux-(x64|arm64); oc_sha=([0-9a-f]{64})/g,
  )) {
    const [, arch, platform, sha] = m
    if (arch === "amd64" && platform !== "x64") return null
    if (arch === "arm64" && platform !== "arm64") return null
    arches[arch] = { pkg: `opencode-linux-${platform}`, sha }
  }
  if (!("amd64" in arches) || !("arm64" in arches)) return null
  return { version, arches }
}

export function sdkPluginScope(text: string): string | null {
  return text.match(/"@([\w-]+)\/plugin@\$version"/)?.[1] ?? null
}

// The SDK scope must follow the pinned major: opencode 2.x renamed the
// plugin package (@opencode/plugin) and @opencode-ai/plugin froze at
// 1.19.6 — a pin moving majors without the rename is exactly the ETARGET
// build break this file pins.
export function expectedSdkScope(version: string): string {
  return Number(version.split(".")[0]) >= 2 ? "opencode" : "opencode-ai"
}

describe("dockerfile opencode pin", () => {
  test("pins an exact version for both architectures", () => {
    const pin = parseOpencodePin(joined)
    expect(pin).not.toBeNull()
    expect(pin!.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pin!.arches.amd64.sha).toMatch(/^[0-9a-f]{64}$/)
    expect(pin!.arches.arm64.sha).toMatch(/^[0-9a-f]{64}$/)
    expect(pin!.arches.amd64.sha).not.toBe(pin!.arches.arm64.sha)
    expect(joined).toContain(`sha256sum -c -`)
    expect(joined).not.toContain("OPEN_BOT_OPENCODE_ALLOW_UNPINNED")
  })

  test("no unpinned installer remains", () => {
    expect(joined).not.toContain("https://opencode.ai/install | bash")
    expect(joined).not.toContain("https://opencode.ai/v2/install | bash")
  })

  test("the SDK package follows the pinned major", () => {
    const pin = parseOpencodePin(joined)
    expect(pin).not.toBeNull()
    const scope = sdkPluginScope(joined)
    expect(scope).toBe(expectedSdkScope(pin!.version))
    expect(joined).toContain(`"@${scope}/plugin@$version"`)
  })

  test("the pre-fix shape parses as no pin", () => {
    const old = `
RUN curl -fsSL https://opencode.ai/install | bash \\
    && cp -a /root/.opencode /opt/opencode \\
    && ln -sf /opt/opencode/bin/opencode /usr/local/bin/opencode
RUN version="$(opencode --version)" && test -n "$version" \\
    && npm install --prefix /opt/open-bot/plugin-deps --save-exact "@opencode-ai/plugin@$version"
`
    expect(parseOpencodePin(old)).toBeNull()
    expect(sdkPluginScope(old)).toBe("opencode-ai")
  })

  test("a 2.x pin without the SDK rename is flagged", () => {
    const future = `
RUN arch=$(dpkg --print-architecture) \\
    && case "$arch" in \\
         amd64) oc_pkg=opencode-linux-x64; oc_sha=${"a".repeat(64)} ;; \\
         arm64) oc_pkg=opencode-linux-arm64; oc_sha=${"b".repeat(64)} ;; \\
       esac \\
    && curl -fsSL -o /tmp/opencode.tgz "https://registry.npmjs.org/\${oc_pkg}/-/\${oc_pkg}-2.6.3.tgz"
RUN version="$(opencode --version)" && test -n "$version" \\
    && npm install --prefix /opt/open-bot/plugin-deps --save-exact "@opencode-ai/plugin@$version"
`
    const pin = parseOpencodePin(future)
    expect(pin).not.toBeNull()
    expect(pin!.version).toBe("2.6.3")
    expect(sdkPluginScope(future)).not.toBe(expectedSdkScope(pin!.version))
    expect(expectedSdkScope(pin!.version)).toBe("opencode")
  })

  test("arm64 case arm carries the arm64 package", () => {
    expect(joined).toContain("arm64) oc_pkg=opencode-linux-arm64;")
    expect(joined).toContain("amd64) oc_pkg=opencode-linux-x64;")
  })
})
