import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Paper from "@shpaw415/mui-lite/Paper"
import Skeleton from "@shpaw415/mui-lite/Skeleton"
import Table, {
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
} from "@shpaw415/mui-lite/Table"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import { Chip } from "../chip"
import { useElementWidth } from "../hooks"
import { ContentCopyIcon, PersonAddIcon, SearchIcon } from "../icons"
import { normalizeSearchText } from "../search"
import Stack from "../stack"
import { formatTokenCount } from "../team"
import { tokensFor, type UsageDay } from "../usage-charts"
import type { AdminUser, DayWindow, Invite } from "./types"

function formatAgo(ts: number | null) {
  if (!ts) return "—"
  const minutes = Math.round((Date.now() - ts) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

const impact = {
  enable: [
    "Enable account",
    "Allows this account to sign in again with its existing role.",
  ],
  disable: [
    "Disable account",
    "Signs this user out, stops their desktop and blocks sign-in until you enable the account again.",
  ],
  promote: [
    "Make admin",
    "Grants permission to manage all accounts, team settings and data, including deleting other accounts.",
  ],
  demote: [
    "Remove admin access",
    "Changes this account to a regular user. They will lose access to administration and become subject to user quotas.",
  ],
  "reset-password": [
    "Force password reset",
    "Signs this user out. Their current password still opens the password change screen. They must choose a new password to continue.",
  ],
  reset: [
    "Reset desktop",
    "Deletes the desktop, workspace files, chat history, installed packages, browser logins, memory and plugin databases. The account and its keys are kept. The next start creates a fresh desktop.",
  ],
  delete: [
    "Delete account",
    "Permanently deletes this account, its desktop and volumes, sandboxes, media, vault, plugin databases, sessions and usage history. This cannot be undone.",
  ],
  revoke: [
    "Revoke invite",
    "This code will no longer work for registration. You’ll need to create a new invite to replace it.",
  ],
} as const
type AccountAction = Exclude<keyof typeof impact, "revoke">
type Pending =
  | { user: AdminUser; action: AccountAction | null }
  | { invite: Invite; action: "revoke" }

const toolbar = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 8,
} as const
const selectStyle = {
  maxWidth: "100%",
  minHeight: 36,
  borderRadius: 8,
  color: "inherit",
  background: "var(--ob-surface)",
  border: "1px solid var(--ob-border)",
  padding: 6,
}

function Search({
  label,
  value,
  change,
}: {
  label: string
  value: string
  change: (value: string) => void
}) {
  return (
    <div className="ob-filter-field" style={{ flexGrow: 1, minWidth: 0 }}>
      <SearchIcon />
      <input
        type="search"
        aria-label={label}
        placeholder={label}
        autoComplete="off"
        value={value}
        onChange={(e) => change(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value) {
            e.preventDefault()
            e.stopPropagation()
            change("")
          }
        }}
      />
    </div>
  )
}

function statusOf(row: AdminUser) {
  return row.disabled
    ? "Disabled"
    : row.mustChangePassword
      ? "Password reset required"
      : "Active"
}

export function PeopleTab({
  meId,
  users,
  invites,
  daily,
  usageReady = true,
  invitesUnavailable = false,
  days,
  loading,
  busy,
  selectedId,
  onSelect,
  onAct,
  onCreateInvite,
  onCopyInvite,
  onResetDesktop,
}: {
  meId: string
  users: AdminUser[]
  invites: Invite[]
  daily: UsageDay[]
  usageReady?: boolean
  invitesUnavailable?: boolean
  days: DayWindow
  loading: boolean
  busy: boolean
  selectedId: string | null
  onSelect: (id: string) => void
  onAct: (path: string, init?: RequestInit) => Promise<void>
  onCreateInvite: () => Promise<void>
  onCopyInvite: (code: string) => void
  onResetDesktop: (user: AdminUser, backup: boolean) => Promise<void>
}) {
  const [pane, width] = useElementWidth<HTMLDivElement>()
  const compact = width < 820
  const [query, setQuery] = useState("")
  const [role, setRole] = useState("")
  const [status, setStatus] = useState("")
  const [inviteQuery, setInviteQuery] = useState("")
  const [requestedPage, setPage] = useState(0)
  const [size, setSize] = useState(10)
  const [pending, setPending] = useState<Pending | null>(null)
  const [backup, setBackup] = useState(true)
  const search = normalizeSearchText(query.trim())
  const filtered = users.filter(
    (row) =>
      (!role || role === row.role) &&
      (!status || status === statusOf(row)) &&
      [row.email, row.id, row.desktop].some((text) =>
        normalizeSearchText(text).includes(search),
      ),
  )
  const pages = Math.ceil(filtered.length / size)
  const page = Math.min(requestedPage, Math.max(0, pages - 1))
  const visible = filtered.slice(page * size, (page + 1) * size)
  const unused = invites.filter((row) => row.usedAt === null)
  const codeSearch = normalizeSearchText(inviteQuery.trim())
  const matches = unused.filter((row) =>
    [row.code, row.email ?? ""].some((text) =>
      normalizeSearchText(text).includes(codeSearch),
    ),
  )
  const locked = busy || loading
  const user = pending && "user" in pending ? pending.user : null
  const current = users.find((row) => row.id === user?.id)
  const stale =
    pending?.action === "revoke"
      ? !unused.some(
          (row) =>
            row.code === pending.invite.code &&
            row.createdAt === pending.invite.createdAt &&
            row.email === pending.invite.email,
        )
      : user &&
        (!current ||
          current.email !== user.email ||
          current.disabled !== user.disabled ||
          current.role !== user.role ||
          current.mustChangePassword !== user.mustChangePassword ||
          current.createdAt !== user.createdAt)
  const actions: AccountAction[] = user
    ? [
        user.disabled ? "enable" : "disable",
        user.role === "admin" ? "demote" : "promote",
        "reset-password",
        "reset",
        "delete",
      ]
    : []
  const self = user?.id === meId
  function blocked(action: AccountAction) {
    return (
      self &&
      (action === "disable" || action === "delete" || action === "demote")
    )
  }
  function confirm() {
    if (!pending?.action || locked || stale) return
    setPending(null)
    if (pending.action === "revoke")
      return void onAct(
        `/api/admin/invites/${encodeURIComponent(pending.invite.code)}`,
        { method: "DELETE" },
      )
    const { action, user } = pending
    if (blocked(action)) return
    const path = `/api/admin/users/${encodeURIComponent(user.id)}`
    if (action === "reset") return void onResetDesktop(user, backup)
    if (action === "delete") return void onAct(path, { method: "DELETE" })
    if (action === "promote" || action === "demote")
      return void onAct(path, {
        method: "PATCH",
        body: JSON.stringify({ role: action === "promote" ? "admin" : "user" }),
      })
    void onAct(`${path}/${action}`, { method: "POST" })
  }
  const title = pending?.action ? impact[pending.action][0] : "Account actions"
  const rows = visible.map((row) => {
    const stats = tokensFor(daily, row.id)
    const selected = row.id === selectedId
    const email = (
      <Button
        size="small"
        variant={selected ? "outlined" : "text"}
        aria-label={`Select ${row.email} for Usage`}
        aria-pressed={selected}
        sx={{
          maxWidth: "100%",
          minWidth: 0,
          whiteSpace: "normal",
          textTransform: "none",
          textAlign: "left",
        }}
        onClick={() => onSelect(row.id)}
      >
        <span style={{ overflowWrap: "anywhere" }}>
          {row.email}
          {row.id === meId ? " (you)" : ""}
        </span>
      </Button>
    )
    const manage = (
      <Button
        size="small"
        variant="outlined"
        aria-label={`Actions for ${row.email}`}
        aria-haspopup="dialog"
        disabled={locked}
        onClick={() => setPending({ user: row, action: null })}
      >
        Actions
      </Button>
    )
    const state = (
      <Chip
        size="small"
        color={
          row.disabled
            ? undefined
            : row.mustChangePassword
              ? "warning"
              : "success"
        }
      >
        {statusOf(row)}
      </Chip>
    )
    const tokens = formatTokenCount(stats.total)
    if (compact)
      return (
        <Paper key={row.id} variant="outlined" sx={{ p: 1.5, minWidth: 0 }}>
          <div style={{ ...toolbar, justifyContent: "space-between" }}>
            {email}
            {manage}
          </div>
          <div style={toolbar}>
            {row.role}
            {state}
          </div>
          <Typography variant="body2" color="textSecondary">
            Desktop: {row.desktop} · Last active: {formatAgo(row.lastActiveAt)}
          </Typography>
          <Typography variant="body2">
            {usageReady
              ? `${tokens} tokens · ${stats.calls} calls`
              : "Usage unavailable"}
          </Typography>
        </Paper>
      )
    return (
      <TableRow key={row.id} selected={selected}>
        <TableCell sx={{ maxWidth: 280 }}>{email}</TableCell>
        <TableCell>{row.role}</TableCell>
        <TableCell>{state}</TableCell>
        <TableCell>{row.desktop}</TableCell>
        <TableCell>{formatAgo(row.lastActiveAt)}</TableCell>
        <TableCell align="right">{usageReady ? tokens : "—"}</TableCell>
        <TableCell align="right">{usageReady ? stats.calls : "—"}</TableCell>
        <TableCell>{manage}</TableCell>
      </TableRow>
    )
  })
  return (
    <>
      <div
        ref={pane}
        style={{
          minWidth: 0,
          display: "grid",
          gridTemplateColumns: "minmax(0,1fr)",
          gap: 10,
        }}
      >
        <div style={toolbar}>
          <Search
            label="Search by email, ID or desktop"
            value={query}
            change={(v) => {
              setQuery(v)
              setPage(0)
            }}
          />
          <select
            aria-label="Filter by role"
            style={selectStyle}
            value={role}
            onChange={(e) => {
              setRole(e.currentTarget.value)
              setPage(0)
            }}
          >
            <option value="">All roles</option>
            <option value="admin">Admin</option>
            <option value="user">User</option>
          </select>
          <select
            aria-label="Filter by status"
            style={selectStyle}
            value={status}
            onChange={(e) => {
              setStatus(e.currentTarget.value)
              setPage(0)
            }}
          >
            <option value="">All statuses</option>
            {["Active", "Disabled", "Password reset required"].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          {query || role || status ? (
            <Button
              size="small"
              onClick={() => {
                setQuery("")
                setRole("")
                setStatus("")
                setPage(0)
              }}
            >
              Clear filters
            </Button>
          ) : null}
        </div>
        {loading && !users.length ? (
          <Skeleton height={48} />
        ) : (
          <>
            <Typography variant="body2" color="textSecondary">
              <output>
                {filtered.length} of {users.length} accounts
              </output>{" "}
              · Last {days} days. Select an email to highlight it in Usage.
            </Typography>
            {!rows.length ? (
              <Typography>
                {users.length
                  ? "No accounts match these filters."
                  : "No accounts."}
              </Typography>
            ) : compact ? (
              rows
            ) : (
              <Paper variant="outlined">
                <TableContainer sx={{ overflowX: "auto" }}>
                  <Table size="small" stickyHeader aria-label="Accounts">
                    <TableHead>
                      <TableRow>
                        {[
                          "Email",
                          "Role",
                          "Status",
                          "Desktop",
                          "Last active",
                          "Tokens",
                          "Calls",
                          "Actions",
                        ].map((label) => (
                          <TableCell
                            key={label}
                            align={
                              label === "Tokens" || label === "Calls"
                                ? "right"
                                : "left"
                            }
                          >
                            {label}
                          </TableCell>
                        ))}
                      </TableRow>
                    </TableHead>
                    <TableBody>{rows}</TableBody>
                  </Table>
                </TableContainer>
              </Paper>
            )}
            {filtered.length > 10 ? (
              <div style={toolbar}>
                <select
                  style={selectStyle}
                  aria-label="Accounts per page"
                  value={size}
                  onChange={(e) => {
                    setSize(Number(e.currentTarget.value))
                    setPage(0)
                  }}
                >
                  {[10, 25, 50, 100].map((n) => (
                    <option key={n} value={n}>
                      {n} per page
                    </option>
                  ))}
                </select>
                <Button
                  size="small"
                  disabled={!page}
                  onClick={() => setPage(page - 1)}
                >
                  Previous
                </Button>
                <output>
                  {page + 1} / {pages}
                </output>
                <Button
                  size="small"
                  disabled={page + 1 >= pages}
                  onClick={() => setPage(page + 1)}
                >
                  Next
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
      <Paper variant="outlined" sx={{ p: 1.5, minWidth: 0 }}>
        <Stack spacing={1}>
          <div style={{ ...toolbar, justifyContent: "space-between" }}>
            <Typography variant="subtitle1">
              Unused invites{" "}
              {!loading && !invitesUnavailable && (
                <output>
                  ({matches.length} of {unused.length})
                </output>
              )}
            </Typography>
            <Button
              size="small"
              variant="outlined"
              startIcon={<PersonAddIcon />}
              disabled={locked}
              onClick={() => {
                setInviteQuery("")
                void onCreateInvite()
              }}
            >
              Create invite
            </Button>
          </div>
          {unused.length || inviteQuery ? (
            <Search
              label="Search invites by code or email"
              value={inviteQuery}
              change={setInviteQuery}
            />
          ) : null}
          {loading && !unused.length ? (
            <Skeleton height={32} />
          ) : !matches.length ? (
            <Typography variant="body2">
              {invitesUnavailable
                ? "Invitation list unavailable."
                : unused.length
                  ? "No matching invites."
                  : "No unused invites."}
            </Typography>
          ) : (
            matches.map((row) => (
              <div key={row.code} style={toolbar}>
                <div
                  style={{
                    minWidth: 0,
                    flex: "1 1 220px",
                    overflowWrap: "anywhere",
                  }}
                >
                  <code>{row.code}</code>
                  <Typography variant="body2" color="textSecondary">
                    {row.email || "Any email"} · Created{" "}
                    {formatAgo(row.createdAt)}
                  </Typography>
                </div>
                <Button
                  size="small"
                  startIcon={<ContentCopyIcon />}
                  aria-label={`Copy invite ${row.code}`}
                  onClick={() => onCopyInvite(row.code)}
                >
                  Copy
                </Button>
                <Button
                  size="small"
                  color="error"
                  disabled={locked}
                  aria-label={`Revoke invite ${row.code}`}
                  onClick={() => setPending({ invite: row, action: "revoke" })}
                >
                  Revoke
                </Button>
              </div>
            ))
          )}
        </Stack>
      </Paper>
      <AccessibleDialog
        open={!!pending}
        onClose={() => setPending(null)}
        aria-label={`${title}: ${user?.email ?? (pending?.action === "revoke" ? pending.invite.code : "")}`}
      >
        <DialogTitle>{title}</DialogTitle>
        <DialogContent>
          <Stack spacing={1} sx={{ overflowWrap: "anywhere" }}>
            {user ? (
              <div>
                <strong>
                  {user.email}
                  {self ? " (you)" : ""}
                </strong>
                <Typography variant="body2">
                  {user.role} · {statusOf(user)} · ID: {user.id}
                </Typography>
              </div>
            ) : pending?.action === "revoke" ? (
              <div>
                <code>{pending.invite.code}</code> ·{" "}
                {pending.invite.email || "Any email"}
              </div>
            ) : null}
            {stale ? (
              <div role="alert">
                This record changed or is no longer available. Close and review
                the latest list.
              </div>
            ) : pending?.action ? (
              <>
                <div aria-live="polite">{impact[pending.action][1]}</div>
                {pending.action === "reset" ? (
                  <>
                    <FormControlLabel
                      control={
                        <CheckBox
                          checked={backup}
                          onChange={(e) => setBackup(e.currentTarget.checked)}
                        />
                      }
                      label="Back up the desktop first (recommended)"
                    />
                    {backup && (
                      <div>
                        Saves desktop volumes and private synced plugin
                        databases; media vault files and control-plane
                        thread/cron metadata are excluded.
                      </div>
                    )}
                    {!backup && (
                      <div role="alert">No new backup will be created.</div>
                    )}
                  </>
                ) : null}
              </>
            ) : user ? (
              <>
                {self && (
                  <Typography variant="body2">
                    You can’t disable, demote or delete your own account.
                  </Typography>
                )}
                {actions.map((action) => (
                  <Button
                    key={action}
                    variant="outlined"
                    color={
                      action === "delete" || action === "reset"
                        ? "error"
                        : "primary"
                    }
                    disabled={locked || blocked(action)}
                    onClick={() => {
                      setBackup(true)
                      setPending({ user, action })
                    }}
                  >
                    {impact[action][0]}
                  </Button>
                ))}
              </>
            ) : null}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ flexWrap: "wrap" }}>
          <Button variant="text" onClick={() => setPending(null)}>
            Cancel
          </Button>
          {pending?.action && !stale ? (
            <Button
              variant="contained"
              color={pending.action === "enable" ? "primary" : "error"}
              disabled={locked}
              onClick={confirm}
            >
              {title}
            </Button>
          ) : null}
        </DialogActions>
      </AccessibleDialog>
    </>
  )
}
