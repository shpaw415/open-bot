type Row = { name: string; qty: number }

export function inventoryFile(items: Row[]) {
  const lines = items.map(({ name, qty }) => {
    const text = /^\s*[=+@-]/.test(name) ? `'${name}` : name
    return `"${text.replaceAll('"', '""')}",${qty}`
  })
  return {
    name: "inventory.csv",
    mime: "text/csv",
    bytes: new TextEncoder().encode(["name,qty", ...lines].join("\r\n")).buffer,
  }
}

// Deliberately small inventory dialect: one item per line, no partial imports.
export function inventoryRows(file: {
  name: string
  bytes: ArrayBuffer
}): Row[] {
  if (!/\.csv$/i.test(file.name) || file.bytes.byteLength > 1024 * 1024)
    throw new Error("Expected a small CSV")
  const [header, ...lines] = new TextDecoder("utf-8", { fatal: true })
    .decode(file.bytes)
    .trimEnd()
    .split(/\r?\n/, 502)
  if (header?.toLowerCase() !== "name,qty" || lines.length > 500)
    throw new Error("Expected up to 500 inventory rows")
  return lines.map((line) => {
    const match = /^(?:"((?:[^"]|"")*)"|([^",]+)),(\d+)$/.exec(line)
    const name = (match?.[1]?.replaceAll('""', '"') ?? match?.[2])?.trim()
    const qty = Number(match?.[3])
    if (!name || !Number.isSafeInteger(qty))
      throw new Error("Invalid stock row")
    return { name, qty }
  })
}
