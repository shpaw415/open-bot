// Copy into either app. Only the selected threshold crosses the bridge.
const schema = "inventory.low-stock"

function limit(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new Error("Expected a whole number of units from 0 to 10000")
  }
  return value
}

export function lowStockRequest(maxUnits: number) {
  return {
    intent: "data.open",
    payload: {
      format: "data/json",
      data: { value: { schema, version: 1, maxUnits: limit(maxUnits) } },
    },
  } as const
}

export const lowStockSpec = {
  accepts: ["data/json"],
  description: "Preview inventory.low-stock v1 without saving",
} as const

// The host checks the envelope. Validate every field of the JSON value before use.
export async function previewLowStock(value: unknown, show: (maxUnits: number) => void | Promise<void>) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a low-stock preset")
  }
  const fields = value as Record<string, unknown>
  const keys = Object.keys(fields)
  if (
    keys.length !== 3 ||
    !keys.includes("schema") || fields.schema !== schema ||
    !keys.includes("version") || fields.version !== 1 ||
    !keys.includes("maxUnits")
  ) {
    throw new Error("Unsupported low-stock preset")
  }

  await show(limit(fields.maxUnits))
  return { ok: true, summary: "Opened low-stock preview" } as const
}
