const generated = /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/([\w-]+)\/ai\/run\/@cf\/cloudflare\/clef(?:-[\w.-]+)?\/?$/

export function clefUrl(account: string, model: string) {
  if (!/^[\w-]+$/.test(account.trim())) return ""
  const id = /^clef(?:-[\w.-]+)?$/.test(model.trim()) ? model.trim() : "clef"
  return `https://api.cloudflare.com/client/v4/accounts/${account.trim()}/ai/run/@cf/cloudflare/${id}`
}

export function followsClef(provider: string, endpoint = "") {
  return provider === "cloudflare-clef" && (!endpoint || generated.test(endpoint))
}

export function clefAccount(endpoint = "") {
  return generated.exec(endpoint)?.[1] ?? ""
}

export function automaticEndpoint(id: string, endpoint = "") {
  return followsClef(id, endpoint) || (id === "cloudflare-jev" && (!endpoint ||
    /^https:\/\/gateway\.ai\.cloudflare\.com\/v1\/[\w-]+\/[\w-]+\/custom-[\w-]+\/v1\/systemone\/?$/.test(endpoint)))
}
