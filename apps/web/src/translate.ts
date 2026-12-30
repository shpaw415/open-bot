import {
  type DashboardLanguage,
  type DashboardMessageKey,
  dashboardMessages,
} from "../../../packages/plugin-kit/src/dashboard-languages"
import { english, french } from "./translations"

export type Message = keyof typeof english | keyof typeof french

/** Only source literals are looked up. Never interpret arguments as messages. */
export function translator(base?: string, pack?: DashboardLanguage | null) {
  const fr = base !== "en"
  const catalog: Readonly<Record<string, string>> = !base
    ? {}
    : fr
      ? french
      : english
  function tr(key: Message, ...values: unknown[]): string {
    const text = Object.hasOwn(catalog, key) ? catalog[key] : key
    return values.length
      ? text.replace(/\{(\d+)\}/g, (_, n) => String(values[n]))
      : text
  }
  function label(key: DashboardMessageKey): string {
    const messages = pack?.messages
    return (
      (messages && Object.hasOwn(messages, key) && messages[key]) ||
      dashboardMessages[key][fr ? 0 : 1]
    )
  }
  return Object.assign(tr, {
    base,
    fr,
    label,
    locale: pack?.code ?? (fr ? "fr-CA" : "en-CA"),
  })
}

export type Translate = ReturnType<typeof translator>
// Standalone pure formatters keep their original default when no UI is mounted.
export const sourceText = translator()
