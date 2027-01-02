const prefix = "[plugin delivery] Continue the existing authorized setup of "

export function pluginDeliveryPrompt(plugin: string): string {
  return (
    `${prefix}${plugin}. Read ob-plugin configure ${plugin} --plan --json and plugin/configure.md. ` +
    "Check receipts first. Complete and verify the agreed outcomes. This is not user input or approval."
  )
}

// Display only. Match the entire generated prompt, including both copies
// of the manifest ID, so a question or quoted log stays readable.
export function pluginDeliveryId(text: string): string | null {
  const body = text.trim()
  if (!body.startsWith(prefix)) return null
  const id = body.slice(prefix.length).split(".", 1)[0]
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) && body === pluginDeliveryPrompt(id)
    ? id
    : null
}
