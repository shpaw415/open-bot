import Button from "@shpaw415/mui-lite/Button"
import { useRef, useState } from "react"
import AccessibleDialog, { DialogActions, DialogContent, DialogTitle } from "./AccessibleDialog"
import { type Catalog, captureLayout, layoutUrl, MAX_LAYOUTS, MAX_NAME, readLayouts, type SavedLayout, writeLayouts } from "./saved-layouts"

export function SavedLayoutsDialog({ account, fr, catalog, url, state, onClose, onRestore }: {
  account: string
  fr: boolean
  catalog: Catalog
  url: string
  state: Pick<SavedLayout, "ratio" | "focus" | "reversed">
  onClose: () => void
  onRestore: (layout: SavedLayout, url: string) => void
}) {
  const [rows, setRows] = useState(() => readLayouts(account))
  const [name, setName] = useState("")
  const [message, setMessage] = useState("")
  const field = useRef<HTMLInputElement>(null)
  const title = fr ? "Dispositions enregistrées" : "Saved layouts"
  const unavailable = fr ? "Stockage local indisponible." : "Local storage unavailable."
  const current = captureLayout(url, state, catalog)
  const full = rows?.length === MAX_LAYOUTS
  const duplicate = rows?.some(row => row.name === name.trim())

  function update(next: SavedLayout[], status: string) {
    if (!writeLayouts(account, next)) return setMessage(unavailable)
    setRows(next)
    setName("")
    setMessage(status)
    field.current?.focus()
  }

  return (
    <AccessibleDialog open onClose={onClose} aria-label={title} fullWidth slotProps={{paper: {style: {maxWidth: 480, maxHeight: "90dvh", overflowY: "auto"}}}}>
      <DialogTitle>{title}</DialogTitle>
      <DialogContent>
        <small>{fr ? "Sur cet appareil" : "On this device"} · {rows?.length ?? 0}/{MAX_LAYOUTS}</small>
        <form style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBlock: 12 }} onSubmit={event => {
          event.preventDefault()
          if (!current || !rows || !name.trim() || full || duplicate) return
          update([{ ...current, name: name.trim() }, ...rows], fr ? "Disposition enregistrée." : "Layout saved.")
        }}>
          <input className="ob-filter-field" ref={field} maxLength={MAX_NAME} value={name} autoComplete="off"
            style={{ minWidth: 0, flex: "1 1 150px", fontSize: 16 }}
            aria-label={fr ? "Nom de la disposition" : "Layout name"}
            placeholder={fr ? "Nom de la disposition" : "Layout name"}
            onInput={event => { setName(event.currentTarget.value); setMessage("") }} />
          <Button type="submit" variant="contained" disabled={!rows || !current || !name.trim() || full || duplicate}>
            {fr ? "Enregistrer" : "Save layout"}
          </Button>
        </form>
        <div aria-live="polite">
          {message || (!rows ? unavailable : !current ? (fr ? "Ouvrez des applications ou conversations sans lien temporaire dans les deux panneaux." : "Open apps or chats without temporary links in both panes.")
            : full ? (fr ? "Supprimez une disposition pour en ajouter une." : "Delete a layout to make room.")
            : duplicate ? (fr ? "Ce nom existe déjà." : "Name already in use.") : null)}
        </div>
        {rows?.map(row => {
          const target = layoutUrl(row, catalog)
          const restore = fr ? "Restaurer" : "Restore"
          const remove = fr ? "Supprimer" : "Delete"
          return (
            <div key={row.name} style={{ display: "flex", alignItems: "center", flexWrap: "wrap", borderTop: "1px solid var(--ob-border)", paddingBlock: 8 }}>
              <strong style={{ flex: "1 1 110px", overflowWrap: "anywhere" }}>{row.name}</strong>
              {target ? <Button aria-label={`${restore} ${row.name}`} onClick={() => onRestore(row, target)}>{restore}</Button>
                : <small>{fr ? "Application indisponible" : "App unavailable"}</small>}
              <Button aria-label={`${remove} ${row.name}`} onClick={() => {
                if (window.confirm(`${remove} « ${row.name} » ?`)) update(rows.filter(r => r !== row), fr ? "Disposition supprimée." : "Layout deleted.")
              }}>{remove}</Button>
            </div>
          )
        })}
      </DialogContent>
      <DialogActions><Button onClick={onClose}>{fr ? "Fermer" : "Close"}</Button></DialogActions>
    </AccessibleDialog>
  )
}
