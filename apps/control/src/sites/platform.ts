import { getDomain } from "tldts"

function boundary(host: string) {
  const domain = getDomain(host, { allowPrivateDomains: true })
  if (!domain) throw Error("Expected a dedicated site domain")
  return domain
}

// Reserve all configured sign-in origins, even for temporarily disabled
// adapters. Avoid importing the desktop authentication transport at startup.
export function signInHosts(json?: string): string[] {
  const sites: unknown = JSON.parse(json || "[]")
  if (!Array.isArray(sites)) throw Error("Invalid sign-in sites")
  return sites.map((site) => new URL(site.origin).hostname)
}

export function validatePlatform(
  domain: string,
  dashboard: string,
  pages?: string,
  signIns: string[] = [],
) {
  const origin = new URL(dashboard)
  if (
    origin.origin !== dashboard ||
    origin.protocol !== "https:" ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) ||
    domain.length > 214 ||
    [
      origin.hostname,
      ...signIns,
      ...(pages ? [new URL(pages).hostname] : []),
    ].some((host) => boundary(host) === boundary(domain))
  )
    throw Error(
      "Use a dedicated hosting domain separate from dashboard, sign-in and plugin origins",
    )
}
