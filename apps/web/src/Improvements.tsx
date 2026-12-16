import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { TablePagination } from "@shpaw415/mui-lite/Pagination"
import Paper from "@shpaw415/mui-lite/Paper"
import Table, {
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
} from "@shpaw415/mui-lite/Table"
import Typography from "@shpaw415/mui-lite/Typography"
import { useDeferredValue, useEffect, useId, useMemo, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import { api } from "./api"
import { useElementWidth } from "./hooks"
import { normalizeSearchText } from "./search"
import Stack from "./stack"
import TextField from "./TextField"

type ReportStatus = "open" | "done" | "wontfix"
type Filter = ReportStatus | "all"
const labels = { open: "Open", done: "Done", wontfix: "Won't fix", all: "All" }
type Report = {
  id: string
  email: string | null
  sessionId: string | null
  kind: string
  surface: string
  title: string
  detail: string
  hits: number
  status: ReportStatus
  note: string | null
  lastSeenAt: number
  plugin: string | null
  routedTo: "github" | "marketplace" | null
  issueUrl: string | null
  externalId: string | null
}

function formatAgo(ts: number) {
  const minutes = Math.round((Date.now() - ts) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

export function Improvements() {
  const [ref, width] = useElementWidth<HTMLDivElement>()
  const compact = width < 720
  const [query, setQuery] = useState("")
  const search = useDeferredValue(normalizeSearchText(query.trim()))
  const [mostHits, setMostHits] = useState(false)
  const [revision, setRevision] = useState(0)
  const [saveError, setSaveError] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(true)
  const [status, setStatus] = useState<Filter>("open")
  const [rows, setRows] = useState<Report[]>([])
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState<10 | 25 | 50 | 100>(10)
  const [selected, setSelected] = useState<Report | null>(null)
  const titleId = useId()
  const [note, setNote] = useState("")
  const [busy, setBusy] = useState(false)

  function refresh() {
    setError("")
    setLoading(true)
    setRevision((n) => n + 1)
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: revision explicitly reloads the same status after a save or retry.
  useEffect(() => {
    let current = true
    void api<{ improvements: Report[] }>(
      `/api/admin/improvements?status=${status}`,
    )
      .then(({ improvements }) => {
        if (!Array.isArray(improvements)) throw new Error("Unexpected response")
        if (current) setRows(improvements)
      })
      .catch((caught) => {
        if (current)
          setError(
            `Could not load reports. ${caught instanceof Error ? caught.message : ""}`,
          )
      })
      .finally(() => {
        if (current) setLoading(false)
      })
    return () => {
      current = false
    }
  }, [status, revision])

  async function setReportStatus(next: ReportStatus) {
    if (!selected || busy) return
    setBusy(true)
    setSaveError("")
    try {
      await api(`/api/admin/improvements/${encodeURIComponent(selected.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: next, note }),
      })
      setSelected(null)
      refresh()
    } catch (caught) {
      setSaveError(
        `Could not confirm the update. ${caught instanceof Error ? caught.message : ""}`,
      )
    } finally {
      setBusy(false)
    }
  }

  const matches = useMemo(() => {
    const filtered = rows.filter(
      (row) =>
        !search ||
        normalizeSearchText(
          [
            row.title,
            row.kind,
            row.surface,
            row.email,
            row.plugin,
            row.note,
            row.id,
            row.externalId,
            row.sessionId,
            row.detail,
          ].join(" "),
        ).includes(search),
    )
    return mostHits ? filtered.sort((a, b) => b.hits - a.hits) : filtered
  }, [rows, search, mostHits])
  const currentPage = Math.min(
    page,
    Math.max(0, Math.ceil(matches.length / rowsPerPage) - 1),
  )
  const visible = matches.slice(
    currentPage * rowsPerPage,
    (currentPage + 1) * rowsPerPage,
  )

  return (
    <Paper
      variant="outlined"
      sx={{ p: 1.5, minWidth: 0, overflowWrap: "anywhere" }}
    >
      <div ref={ref}>
        <Typography variant="subtitle1" component="h1">
          Product reports
        </Typography>
        <Typography variant="caption" color="textSecondary">
          Open a report to review details, add a note or change its status.
        </Typography>
        <Stack
          direction="row"
          spacing={1}
          sx={{ flexWrap: "wrap", rowGap: 1, my: 1 }}
        >
          {(["open", "done", "wontfix", "all"] as const).map((value) => (
            <Button
              key={value}
              aria-pressed={status === value}
              size="small"
              variant={status === value ? "contained" : "outlined"}
              onClick={() => {
                if (status === value) return
                setStatus(value)
                refresh()
                setPage(0)
              }}
            >
              {labels[value]}
            </Button>
          ))}
          <Button
            size="small"
            variant="text"
            disabled={loading}
            onClick={refresh}
          >
            {error ? "Retry" : "Refresh"}
          </Button>
        </Stack>
        <Stack
          direction="row"
          spacing={1}
          sx={{ flexWrap: "wrap", alignItems: "center", mb: 1 }}
        >
          <label
            className="ob-filter-field"
            style={{ flex: "1 1 220px", minWidth: 0 }}
          >
            <input
              type="search"
              autoComplete="off"
              aria-label="Search reports"
              placeholder="Search reports, users or plugins"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value)
                setPage(0)
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setQuery("")
                  setPage(0)
                }
              }}
            />
          </label>
          <Button
            size="small"
            variant={mostHits ? "contained" : "outlined"}
            aria-pressed={mostHits}
            onClick={() => {
              setMostHits(!mostHits)
              setPage(0)
            }}
          >
            Most hits first
          </Button>
          {query && (
            <Button
              size="small"
              variant="text"
              onClick={() => {
                setQuery("")
                setPage(0)
              }}
            >
              Clear search
            </Button>
          )}
        </Stack>
        {error ? (
          <Alert severity="error">{error}</Alert>
        ) : loading ? (
          <output>Loading reports…</output>
        ) : !matches.length ? (
          <output>
            {search
              ? "No matching reports. Try another search or status."
              : "No reports for this status."}
          </output>
        ) : (
          <>
            <output>
              {matches.length} of {rows.length} reports
            </output>
            <TableContainer sx={{ overflowX: "auto" }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Report</TableCell>
                    {!compact && <TableCell>Kind / surface</TableCell>}
                    <TableCell align="right">Hits</TableCell>
                    {!compact && <TableCell>User</TableCell>}
                    {!compact && <TableCell>Last seen</TableCell>}
                  </TableRow>
                </TableHead>
                <TableBody>
                  {visible.map((row) => (
                    <TableRow key={row.id} hover>
                      <TableCell sx={{ whiteSpace: "normal" }}>
                        <button
                          type="button"
                          aria-haspopup="dialog"
                          style={{
                            textAlign: "left",
                            color: "inherit",
                            background: "none",
                            border: 0,
                            padding: "6px 0",
                            font: "inherit",
                            fontWeight: 600,
                            cursor: "pointer",
                            textDecoration: "underline",
                            textUnderlineOffset: 3,
                            overflowWrap: "anywhere",
                          }}
                          onClick={() => {
                            setSaveError("")
                            setSelected(row)
                            setNote(row.note ?? "")
                          }}
                        >
                          {row.title}
                        </button>
                        <div>
                          {[
                            labels[row.status],
                            row.plugin,
                            compact && row.kind,
                            compact && row.surface,
                            compact && row.email,
                            compact && formatAgo(row.lastSeenAt),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </TableCell>
                      {!compact && (
                        <TableCell>
                          {row.kind} · {row.surface}
                        </TableCell>
                      )}
                      <TableCell align="right">{row.hits}</TableCell>
                      {!compact && <TableCell>{row.email ?? "—"}</TableCell>}
                      {!compact && (
                        <TableCell>{formatAgo(row.lastSeenAt)}</TableCell>
                      )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
            <div style={{ overflowX: "auto" }}>
              <TablePagination
                count={matches.length}
                page={currentPage}
                rowsPerPage={rowsPerPage}
                onPageChange={(_event, next) => setPage(next)}
                onRowsPerPageChange={(next) => {
                  setRowsPerPage(next)
                  setPage(0)
                }}
              />
            </div>
          </>
        )}
      </div>
      <AccessibleDialog
        open={Boolean(selected)}
        suspendEscape={busy}
        onClose={() => {
          if (!busy) setSelected(null)
        }}
        aria-labelledby={titleId}
      >
        <DialogTitle id={titleId}>
          <span style={{ overflowWrap: "anywhere" }}>{selected?.title}</span>
        </DialogTitle>
        <DialogContent sx={{ overflowWrap: "anywhere" }}>
          {selected && (
            <Typography variant="body2">
              {labels[selected.status]} · {selected.email ?? "Unknown user"} ·{" "}
              {new Date(selected.lastSeenAt).toLocaleString()}
            </Typography>
          )}
          <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", mb: 1 }}>
            {selected?.detail}
          </Typography>
          <Typography variant="caption" color="textSecondary">
            {selected?.kind} · {selected?.surface} · {selected?.hits} hits
            {selected?.sessionId ? ` · ${selected.sessionId}` : ""}
            {selected?.plugin ? ` · plugin ${selected.plugin}` : ""}
            {selected?.issueUrl ? (
              <>
                {" · "}
                <a
                  href={selected.issueUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => event.stopPropagation()}
                >
                  {selected.routedTo === "github"
                    ? `GitHub issue${selected.externalId ? ` #${selected.externalId}` : ""}`
                    : "Marketplace issue"}
                </a>
              </>
            ) : null}
          </Typography>
          <TextField
            label="Note"
            disabled={busy}
            value={note}
            multiline
            rows={3}
            onChange={(event) => setNote(event.currentTarget.value)}
            sx={{ mt: 1 }}
          />
        </DialogContent>
        <DialogActions sx={{ flexWrap: "wrap" }}>
          {saveError && (
            <Alert
              severity="error"
              sx={{ width: "100%", overflowWrap: "anywhere" }}
            >
              {saveError}
            </Alert>
          )}
          <Button
            disabled={busy}
            variant="text"
            onClick={() => setSelected(null)}
          >
            Close
          </Button>
          {selected && note !== (selected.note ?? "") && (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void setReportStatus(selected.status)}
            >
              Save note
            </Button>
          )}
          {selected?.status !== "open" ? (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void setReportStatus("open")}
            >
              Reopen
            </Button>
          ) : null}
          {selected?.status !== "wontfix" && (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void setReportStatus("wontfix")}
            >
              Won't fix
            </Button>
          )}
          {selected?.status !== "done" && (
            <Button
              variant="contained"
              disabled={busy}
              onClick={() => void setReportStatus("done")}
            >
              Done
            </Button>
          )}
        </DialogActions>
      </AccessibleDialog>
    </Paper>
  )
}
