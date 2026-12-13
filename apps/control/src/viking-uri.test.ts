import { describe, expect, test } from "bun:test"
import type { VikingProjectRow } from "@open-bot/db"
import { projectAccessFromRole } from "./viking-projects"
import {
  COMPANY_ACCOUNT_ID,
  type GatewayPrincipal,
  parseVikingUri,
  rewritePayloadUris,
  rewriteUpstreamUriToVirtual,
  routeVikingUri,
} from "./viking-uri"

function makeProject(
  slug: string,
  overrides: Partial<VikingProjectRow> = {},
): VikingProjectRow {
  return {
    id: `id-${slug}`,
    slug,
    name: slug,
    description: "",
    visibility: "restricted",
    accountId: `proj_${slug}`,
    createdBy: "admin",
    createdAt: 1,
    updatedAt: 1,
    archivedAt: null,
    ...overrides,
  }
}

function makePrincipal(
  overrides: Partial<GatewayPrincipal> = {},
): GatewayPrincipal {
  const alpha = projectAccessFromRole(makeProject("alpha"), "editor")
  const beta = projectAccessFromRole(makeProject("beta"), "viewer")
  const gamma = projectAccessFromRole(makeProject("gamma"), "admin")
  const archived = projectAccessFromRole(
    makeProject("old", { archivedAt: 100 }),
    "admin",
  )
  return {
    userId: "user-alice",
    vikingUserId: "u_alice",
    isAdmin: false,
    canWriteCompany: false,
    projects: new Map([
      ["alpha", alpha],
      ["beta", beta],
      ["gamma", gamma],
      ["old", archived],
    ]),
    ...overrides,
  }
}

describe("parseVikingUri", () => {
  test("parses valid URIs and rejects traversal, encoding bypasses, and control chars", () => {
    expect(parseVikingUri("viking://")).toEqual({ uri: "viking://", parts: [] })
    expect(parseVikingUri("viking://resources/projects/alpha/doc.md")).toEqual({
      uri: "viking://resources/projects/alpha/doc.md",
      parts: ["resources", "projects", "alpha", "doc.md"],
    })
    expect(parseVikingUri("viking://resources/../_system")).toBeNull()
    expect(parseVikingUri("viking://resources/%2e%2e/secret")).toBeNull()
    expect(parseVikingUri("viking://resources/a\\b")).toBeNull()
    expect(parseVikingUri("viking://resources/C:/windows")).toBeNull()
    expect(parseVikingUri("viking://resources/bad\x00name")).toBeNull()
    expect(parseVikingUri("viking://resources/%70rojects/secret")).toBeNull()
    expect(parseVikingUri("http://example.com")).toBeNull()
  })
})

describe("routeVikingUri", () => {
  const principal = makePrincipal()

  test("routes virtual roots for read and denies mutations", () => {
    expect(routeVikingUri("viking://", "read", principal)).toEqual({
      kind: "virtual_root",
    })
    expect(routeVikingUri("viking://", "write", principal).kind).toBe("denied")
    expect(routeVikingUri("viking://resources", "read", principal)).toEqual({
      kind: "virtual_resources_root",
    })
    expect(routeVikingUri("viking://resources", "write", principal).kind).toBe(
      "denied",
    )
    expect(
      routeVikingUri("viking://resources/projects", "read", principal),
    ).toEqual({ kind: "virtual_projects_root" })
    expect(
      routeVikingUri("viking://resources/projects", "write", principal).kind,
    ).toBe("denied")
  })

  test("isolates personal spaces strictly per employee", () => {
    expect(
      routeVikingUri("viking://~/memories/pref.md", "write", principal),
    ).toEqual({
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: "viking://user/u_alice/memories/pref.md",
      projectSlug: null,
    })
    expect(
      routeVikingUri("viking://user/memories/a.md", "read", principal),
    ).toEqual({
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: "viking://user/u_alice/memories/a.md",
      projectSlug: null,
    })
    const other = routeVikingUri(
      "viking://user/u_bob/memories/secret.md",
      "read",
      principal,
    )
    expect(other).toMatchObject({ kind: "denied", status: 403 })
  })

  test("enforces company write policy on company resources and shared skills", () => {
    expect(
      routeVikingUri(
        "viking://resources/company/handbook.md",
        "read",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: "viking://resources/company/handbook.md",
      projectSlug: null,
    })
    expect(
      routeVikingUri(
        "viking://resources/company/handbook.md",
        "write",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 403 })
    expect(
      routeVikingUri(
        "viking://agent/skills/deploy/SKILL.md",
        "write",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 403 })

    const writer = makePrincipal({ canWriteCompany: true })
    expect(
      routeVikingUri("viking://resources/company/handbook.md", "write", writer),
    ).toEqual({
      kind: "direct",
      accountId: COMPANY_ACCOUNT_ID,
      upstreamUri: "viking://resources/company/handbook.md",
      projectSlug: null,
    })
  })

  test("enforces project membership, roles, archive read-only, and root delete protection", () => {
    expect(
      routeVikingUri(
        "viking://resources/projects/secret/doc.md",
        "read",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 404 })

    expect(
      routeVikingUri(
        "viking://resources/projects/beta/spec.md",
        "read",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: "proj_beta",
      upstreamUri: "viking://resources/spec.md",
      projectSlug: "beta",
    })
    expect(
      routeVikingUri(
        "viking://resources/projects/beta/spec.md",
        "write",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 403 })

    expect(
      routeVikingUri(
        "viking://resources/projects/alpha/spec.md",
        "write",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: "proj_alpha",
      upstreamUri: "viking://resources/spec.md",
      projectSlug: "alpha",
    })
    expect(
      routeVikingUri(
        "viking://resources/projects/alpha/spec.md",
        "delete",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 403 })

    expect(
      routeVikingUri(
        "viking://resources/projects/gamma/spec.md",
        "delete",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: "proj_gamma",
      upstreamUri: "viking://resources/spec.md",
      projectSlug: "gamma",
    })
    expect(
      routeVikingUri(
        "viking://resources/Projects/alpha/doc.md",
        "read",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 400 })

    expect(
      routeVikingUri(
        "viking://resources/projects/alpha/skills/deploy/SKILL.md",
        "write",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: "proj_alpha",
      upstreamUri: "viking://agent/skills/deploy/SKILL.md",
      projectSlug: "alpha",
    })
    expect(
      routeVikingUri("viking://resources/projects/gamma", "delete", principal),
    ).toMatchObject({ kind: "denied", status: 403 })

    expect(
      routeVikingUri(
        "viking://resources/projects/old/doc.md",
        "read",
        principal,
      ),
    ).toEqual({
      kind: "direct",
      accountId: "proj_old",
      upstreamUri: "viking://resources/doc.md",
      projectSlug: "old",
    })
    expect(
      routeVikingUri(
        "viking://resources/projects/old/doc.md",
        "write",
        principal,
      ),
    ).toMatchObject({ kind: "denied", status: 403 })
  })

  test("blocks internal namespaces (_system, upload, temp)", () => {
    expect(
      routeVikingUri("viking://_system/setting.json", "read", principal),
    ).toMatchObject({
      kind: "denied",
      status: 403,
    })
    expect(
      routeVikingUri("viking://upload/foo", "read", principal),
    ).toMatchObject({
      kind: "denied",
      status: 403,
    })
    expect(
      routeVikingUri("viking://temp/foo", "read", principal),
    ).toMatchObject({
      kind: "denied",
      status: 403,
    })
  })
})

describe("URI rewriting", () => {
  test("rewrites upstream project URIs back into virtual project paths", () => {
    expect(
      rewriteUpstreamUriToVirtual("viking://resources/docs/a.md", "alpha"),
    ).toBe("viking://resources/projects/alpha/docs/a.md")
    expect(rewriteUpstreamUriToVirtual("viking://resources", "alpha")).toBe(
      "viking://resources/projects/alpha",
    )
    expect(
      rewriteUpstreamUriToVirtual("viking://resources/docs/a.md", null),
    ).toBe("viking://resources/docs/a.md")
    expect(
      rewriteUpstreamUriToVirtual(
        "viking://agent/skills/deploy/SKILL.md",
        "alpha",
      ),
    ).toBe("viking://resources/projects/alpha/skills/deploy/SKILL.md")
    expect(
      rewritePayloadUris(
        {
          status: "ok",
          result: {
            resources: [
              {
                uri: "viking://resources/arch.md",
                abstract: "viking://resources/other.md prose untouched",
                score: 0.9,
              },
            ],
          },
        },
        "alpha",
      ),
    ).toEqual({
      status: "ok",
      result: {
        resources: [
          {
            uri: "viking://resources/projects/alpha/arch.md",
            abstract: "viking://resources/other.md prose untouched",
            score: 0.9,
          },
        ],
      },
    })
  })
})
