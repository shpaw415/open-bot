import { type ReactNode, useMemo, useState } from "react"
import { type OpenUIWidget, parseOpenUI } from "./openui"

function Checklist({ title, items }: { title: string; items: string[] }) {
  const [checked, setChecked] = useState(() => items.map(() => false))
  const count = checked.filter(Boolean).length
  return (
    <fieldset>
      <legend>{title}</legend>
      <div className="ob-openui-progress">
        <progress aria-label={title} max={items.length} value={count} />
        <span aria-live="polite">
          {count} / {items.length}
        </span>
      </div>
      {items.map((item, i) => (
        <label key={`${i}:${item}`}>
          <input
            type="checkbox"
            checked={checked[i]}
            onChange={() =>
              setChecked((values) => values.map((v, j) => (j === i ? !v : v)))
            }
          />
          <span>{item}</span>
        </label>
      ))}
    </fieldset>
  )
}

function Widget({ widget }: { widget: OpenUIWidget }) {
  switch (widget.typeName) {
    case "Checklist":
      return <Checklist {...widget.props} />
    case "Card":
      return (
        <>
          <strong>{widget.props.title}</strong>
          <p>{widget.props.text}</p>
        </>
      )
    case "Table": {
      const { title, columns, rows } = widget.props
      return (
        <table>
          <caption>{title}</caption>
          <thead>
            <tr>
              {columns.map((name, i) => (
                <th key={`${i}:${name}`} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: immutable rows within one source block
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={`${j}:${columns[j]}`}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )
    }
    case "BarChart": {
      const { title, labels, values } = widget.props
      const max = Math.max(...values) || 1
      return (
        <figure>
          <figcaption>{title}</figcaption>
          <dl>
            {labels.map((label, i) => (
              <div key={`${i}:${label}`}>
                <dt>{label}</dt>
                <dd>
                  <span
                    aria-hidden="true"
                    style={{ width: `${(values[i] / max) * 100}%` }}
                  />
                  {values[i]}
                </dd>
              </div>
            ))}
          </dl>
        </figure>
      )
    }
  }
}

export default function OpenUIBlock({
  source,
  fr,
  children,
}: {
  source: string
  fr: boolean
  children: ReactNode
}) {
  const widgets = useMemo(() => parseOpenUI(source), [source])
  if (!widgets) return children
  return (
    <div className="ob-openui" data-ob-ui-protected="true">
      <div className="ob-openui-body">
        {widgets.map(({ id, widget }) => (
          <div key={id}>
            <Widget widget={widget} />
          </div>
        ))}
      </div>
      <details>
        <summary>
          {fr ? "Code source" : "Source"}
          <span>OpenUI · {fr ? "Aperçu local" : "Local preview"}</span>
        </summary>
        {children}
      </details>
    </div>
  )
}
