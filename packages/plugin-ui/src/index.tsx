import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  type ReactNode,
  useContext,
} from "react"

const strings = {
  en: {
    offline: "Data unavailable.",
    empty: "No items yet.",
    loading: "Loading…",
    error: "Unable to load or save data.",
    retry: "Retry",
  },
  fr: {
    offline: "Données indisponibles.",
    empty: "Aucun élément.",
    loading: "Chargement…",
    error: "Chargement ou enregistrement impossible.",
    retry: "Réessayer",
  },
}
const Language = createContext<"en" | "fr">("en")
export function App({
  children,
  language = "en",
  theme,
}: {
  children: ReactNode
  language?: "en" | "fr"
  theme?: {
    mode: "light" | "dark" | null
    tokens: Partial<Record<string, string>>
  }
}) {
  const style = Object.fromEntries(
    Object.entries(theme?.tokens ?? {}).map(([k, v]) => ["--ob-" + k, v]),
  ) as CSSProperties
  return (
    <Language.Provider value={language}>
      <div
        className="ob-app"
        lang={language}
        data-mode={theme?.mode}
        style={style}
      >
        {children}
      </div>
    </Language.Provider>
  )
}
export function Stack(props: ComponentProps<"div">) {
  return <div {...props} className={"ob-stack " + (props.className ?? "")} />
}
export function Page({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <main className="ob-stack">
      <h1>{title}</h1>
      {children}
    </main>
  )
}
export function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="ob-stat">
      {label} <strong>{value}</strong>
    </div>
  )
}
export function Button(props: ComponentProps<"button">) {
  return <button type="button" {...props} />
}
export function Field({
  label,
  ...props
}: ComponentProps<"input"> & { label: string }) {
  return (
    <label>
      {label}
      <input {...props} />
    </label>
  )
}
export function Form(props: ComponentProps<"form">) {
  return <form className="ob-stack" {...props} />
}
export function ModalContent(props: ComponentProps<"section">) {
  return <section className="ob-stack" {...props} />
}
export function DataTable<Row extends object>({
  source,
  columns,
  labels,
  renderActions,
  rowKey,
  ...props
}: {
  source: {
    unavailable?: boolean
    rows?: readonly Row[]
    error?: unknown
    refresh: () => void
  }
  columns: readonly (keyof Row & string)[]
  labels?: Partial<Record<keyof Row, string>>
  rowKey?: keyof Row
  renderActions?: (row: Row) => ReactNode
} & ComponentProps<"div">) {
  const t = strings[useContext(Language)]
  return (
    <div {...props} className="ob-table">
      {source.unavailable ? (
        <output>{t.offline}</output>
      ) : source.error != null ? (
        <div role="alert">
          {t.error} <Button onClick={() => source.refresh()}>{t.retry}</Button>
        </div>
      ) : !source.rows?.length ? (
        <output>{source.rows ? t.empty : t.loading}</output>
      ) : (
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th scope="col" key={c}>
                  {labels?.[c] ?? c}
                </th>
              ))}
              {renderActions && <th />}
            </tr>
          </thead>
          <tbody>
            {source.rows.map((row, i) => (
              <tr key={rowKey ? String(row[rowKey]) : i}>
                {columns.map((c) => (
                  <td key={c}>{String(row[c] ?? "")}</td>
                ))}
                {renderActions && <td>{renderActions(row)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}
