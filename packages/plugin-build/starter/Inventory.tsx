import {
  useBridge,
  useDatabase,
  useDraft,
  useLanguage,
  useThread,
} from "@open-bot/plugin-react"
import { Button, DataTable, Field, Form, Stat } from "@open-bot/plugin-ui"
import { useEffect, useState } from "react"
import { features, products } from "./model"

const messages = {
  en: {
    name: "Product",
    qty: "Quantity",
    add: "Add product",
    remove: "Remove",
    total: "Products",
    offline: "Database unavailable",
    error: "Could not complete the action.",
  },
  fr: {
    name: "Produit",
    qty: "Quantité",
    add: "Ajouter",
    remove: "Supprimer",
    total: "Produits",
    offline: "Base de données indisponible",
    error: "Impossible de terminer l’action.",
  },
}
export function Inventory({
  inline,
  dialog,
  onSave,
  onAdd,
  preview,
}: {
  preview: boolean
  inline: boolean
  dialog: boolean
  onSave: () => Promise<void>
  onAdd: () => void
}) {
  const host = useBridge()
  const stock = useDatabase(products)
  const t = messages[useLanguage()]
  const thread = useThread()
  const draft = useDraft(
    thread?.id ?? "app",
    { name: "", qty: "1" },
    { checkpoint: !thread && !dialog },
  )
  const { name, qty } = draft.value
  const [saved, setSaved] = useState(false)
  const [failed, setFailed] = useState(false)
  const total = stock.rows?.length
  useEffect(() => {
    if (
      features.full &&
      !dialog &&
      total !== undefined &&
      host?.supports("window.status")
    )
      void host.window
        .status("inventory", t.total + " · " + total)
        .catch(() => {})
  }, [host, total, t, dialog])
  return (
    <>
      {!dialog && <Stat label={t.total} value={total ?? "—"} />}
      {stock.unavailable && <output>{t.offline}</output>}
      {failed && <p role="alert">{t.error}</p>}
      {saved && <output>{t.add} ✓</output>}
      {inline ? (
        <Form
          onSubmit={async (event) => {
            event.preventDefault()
            if (preview || saved) return
            setFailed(false)
            if (
              !name.trim() ||
              !(await stock.create({
                id: crypto.randomUUID(),
                name: name.trim(),
                qty: Number(qty),
              }))
            ) {
              setFailed(true)
              return
            }
            if (!draft.resetIfUnchanged()) return
            if (dialog) setSaved(true)
            await onSave()
          }}
        >
          <Field
            label={t.name}
            required
            value={preview ? "Café" : name}
            disabled={stock.pending || preview || saved}
            onChange={(e) => draft.edit({ name: e.target.value, qty })}
          />
          <Field
            label={t.qty}
            required
            type="number"
            min="0"
            value={preview ? "2" : qty}
            disabled={stock.pending || preview || saved}
            onChange={(e) => draft.edit({ name, qty: e.target.value })}
          />
          <Button
            type="submit"
            data-ob-tour="add"
            disabled={
              preview ||
              saved ||
              !stock.writable ||
              stock.pending ||
              !name.trim()
            }
          >
            {t.add}
          </Button>
        </Form>
      ) : (
        <Button data-ob-tour="add" onClick={onAdd}>
          {t.add}
        </Button>
      )}
      {!dialog && (
        <DataTable
          data-ob-tour="products"
          source={stock}
          columns={["name", "qty"]}
          labels={t}
          rowKey="id"
          renderActions={(row) => (
            <Button
              disabled={preview || !stock.writable || stock.pending}
              onClick={() => void stock.remove(row.id)}
            >
              {t.remove} {row.name}
            </Button>
          )}
        />
      )}
    </>
  )
}
