import type { AuthTier } from "./auth"

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "ALL"

const VALID_METHODS = new Set<HttpMethod>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "ALL",
])

const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export type CompiledRoute<H> = {
  key: string
  method: HttpMethod
  pattern: string
  auth: AuthTier
  handler: H
  segments: readonly string[]
  isStatic: boolean
}

export type RouteMatch<H> = {
  route: CompiledRoute<H>
  params: Record<string, string>
}

export function normalizeRoutePath(raw: string): string {
  const trimmed = raw.trim()
  if (
    !trimmed.startsWith("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error(
      `Invalid route path: "${raw}" (must start with "/" without query/fragment)`,
    )
  }
  if (trimmed.includes("//") || trimmed.includes("\\")) {
    throw new Error(`Invalid route path: "${raw}"`)
  }
  if (trimmed.length > 1 && trimmed.endsWith("/")) {
    return trimmed.slice(0, -1)
  }
  return trimmed
}

export function parseRouteKey(key: string): {
  method: HttpMethod
  pattern: string
} {
  const trimmed = key.trim()
  if (trimmed.startsWith("/")) {
    return { method: "GET", pattern: normalizeRoutePath(trimmed) }
  }
  const space = trimmed.indexOf(" ")
  if (space <= 0) {
    throw new Error(
      `Invalid route key "${key}": expected "/path" or "METHOD /path"`,
    )
  }
  const method = trimmed.slice(0, space).toUpperCase() as HttpMethod
  if (!VALID_METHODS.has(method)) {
    throw new Error(`Unsupported HTTP method "${method}" in route "${key}"`)
  }
  const pattern = normalizeRoutePath(trimmed.slice(space + 1))
  return { method, pattern }
}

export function compileRoute<H>(
  key: string,
  auth: AuthTier,
  handler: H,
): CompiledRoute<H> {
  const { method, pattern } = parseRouteKey(key)
  const rawSegments = pattern === "/" ? [] : pattern.slice(1).split("/")
  const paramNames = new Set<string>()
  let isStatic = true
  for (const seg of rawSegments) {
    if (seg.startsWith(":")) {
      const name = seg.slice(1)
      if (!PARAM_NAME.test(name)) {
        throw new Error(`Invalid route parameter "${seg}" in "${key}"`)
      }
      if (paramNames.has(name)) {
        throw new Error(`Duplicate route parameter "${name}" in "${key}"`)
      }
      paramNames.add(name)
      isStatic = false
    } else if (seg.includes(":")) {
      throw new Error(`Invalid route segment "${seg}" in "${key}"`)
    }
  }
  return {
    key,
    method,
    pattern,
    auth,
    handler,
    segments: rawSegments,
    isStatic,
  }
}

export function matchPathSegments(
  routeSegments: readonly string[],
  pathname: string,
):
  | { ok: true; params: Record<string, string> }
  | { ok: false; badEncoding?: true } {
  const normalized =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname
  const actual = normalized === "/" ? [] : normalized.slice(1).split("/")
  if (actual.length !== routeSegments.length) return { ok: false }
  const params: Record<string, string> = {}
  for (let i = 0; i < routeSegments.length; i++) {
    const expected = routeSegments[i]
    const value = actual[i]
    if (expected === undefined || value === undefined) return { ok: false }
    if (expected.startsWith(":")) {
      try {
        params[expected.slice(1)] = decodeURIComponent(value)
      } catch {
        return { ok: false, badEncoding: true }
      }
    } else if (expected !== value) {
      return { ok: false }
    }
  }
  return { ok: true, params }
}

export function routeSignature(
  method: HttpMethod,
  segments: readonly string[],
): string {
  const shape = segments.map((s) => (s.startsWith(":") ? ":*" : s)).join("/")
  return `${method} /${shape}`
}

export function matchRoutes<H>(
  routes: readonly CompiledRoute<H>[],
  method: string,
  pathname: string,
):
  | { kind: "matched"; match: RouteMatch<H> }
  | {
      kind: "method_not_allowed"
      allowed: HttpMethod[]
      matchingRoutes: CompiledRoute<H>[]
    }
  | { kind: "bad_encoding" }
  | { kind: "not_found" } {
  const upper = method.toUpperCase()
  const pathMatches: CompiledRoute<H>[] = []
  let staticExact: RouteMatch<H> | null = null
  let staticHeadGet: RouteMatch<H> | null = null
  let staticAll: RouteMatch<H> | null = null
  let dynamicExact: RouteMatch<H> | null = null
  let dynamicHeadGet: RouteMatch<H> | null = null
  let dynamicAll: RouteMatch<H> | null = null

  for (const route of routes) {
    const res = matchPathSegments(route.segments, pathname)
    if (!res.ok) {
      if (res.badEncoding) return { kind: "bad_encoding" }
      continue
    }
    pathMatches.push(route)
    const isExactMethod = route.method === upper
    const isHeadGet = upper === "HEAD" && route.method === "GET"
    const isAllMethod = route.method === "ALL"
    if (!isExactMethod && !isHeadGet && !isAllMethod) continue
    if (route.isStatic) {
      if (isExactMethod && !staticExact) {
        staticExact = { route, params: res.params }
      } else if (isHeadGet && !staticHeadGet) {
        staticHeadGet = { route, params: res.params }
      } else if (isAllMethod && !staticAll) {
        staticAll = { route, params: res.params }
      }
    } else {
      if (isExactMethod && !dynamicExact) {
        dynamicExact = { route, params: res.params }
      } else if (isHeadGet && !dynamicHeadGet) {
        dynamicHeadGet = { route, params: res.params }
      } else if (isAllMethod && !dynamicAll) {
        dynamicAll = { route, params: res.params }
      }
    }
  }

  const chosen =
    staticExact ??
    staticHeadGet ??
    staticAll ??
    dynamicExact ??
    dynamicHeadGet ??
    dynamicAll
  if (chosen) return { kind: "matched", match: chosen }
  if (pathMatches.length > 0) {
    const allowed = new Set<HttpMethod>()
    for (const r of pathMatches) {
      if (r.method === "ALL") {
        allowed.add("GET")
        allowed.add("POST")
        allowed.add("PUT")
        allowed.add("PATCH")
        allowed.add("DELETE")
        allowed.add("HEAD")
      } else {
        allowed.add(r.method)
        if (r.method === "GET") allowed.add("HEAD")
      }
    }
    return {
      kind: "method_not_allowed",
      allowed: [...allowed],
      matchingRoutes: pathMatches,
    }
  }
  return { kind: "not_found" }
}
