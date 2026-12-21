import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import CheckBox from "@shpaw415/mui-lite/CheckBox"
import FormControlLabel from "@shpaw415/mui-lite/FormControlLabel"
import Paper from "@shpaw415/mui-lite/Paper"
import Typography from "@shpaw415/mui-lite/Typography"
import { type ReactNode, useEffect, useState } from "react"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "../AccessibleDialog"
import {
  api,
  disconnectTeamOpenAiOauth,
  fetchTeamAdmin,
  importTeamAdmin,
  saveTeamAdminConfig,
  saveTeamAdminKey,
  syncTeamOpencodeAuth,
} from "../api"
import { useDirtyFlag } from "../dirty-form"
import Stack from "../stack"
import TextField from "../TextField"
import {
  isTeamSecretField,
  overlayDraft,
  overlayPatch,
  resetTeamModeCache,
  TEAM_OVERLAY_SECTIONS,
  teamKeysPayload,
} from "../team"
import { VoiceTests } from "../VoiceProvider"
import { TeamChatFields } from "./TeamChatFields"
import { TeamLimits, TeamStorage } from "./TeamLimits"
import { TeamProjects } from "./TeamProjects"
import { TeamProviderFields } from "./TeamProviderFields"
import { Actions, Panel, useLoad, useOperation } from "./TeamSections"
import { TeamSharedViking } from "./TeamSharedViking"
import { TeamVikingFields } from "./TeamVikingFields"
import { TeamVoiceFields } from "./TeamVoiceFields"

type Props = {
  children?: ReactNode
  adminBusy: boolean
  onFactoryReset: (body: {
    confirm: string
    password: string
    backup: boolean
  }) => Promise<void>
}

type Receipt = {
  applying: boolean
  applied: number
  unchanged: number
  pending: number
  failed: number
  sharedFailed: boolean
  interrupted?: boolean
}
type ApplyBody = { receipt?: Receipt | null }
const loadTeam = fetchTeamAdmin as () => Promise<
  Awaited<ReturnType<typeof fetchTeamAdmin>> & ApplyBody
>

export function TeamTab(props: Props) {
  const { data, setData, fallback } = useLoad(loadTeam)
  const receipt = data?.receipt
  const attention = !!(
    receipt?.pending ||
    receipt?.failed ||
    receipt?.sharedFailed ||
    receipt?.interrupted
  )
  const [unreachable, setUnreachable] = useState(false)
  useEffect(() => {
    setUnreachable(false)
    if (!receipt?.applying) return
    let stopped = false
    let timer = setTimeout(poll, 2000)
    async function poll() {
      try {
        const result = await api<ApplyBody>("/api/admin/team/apply")
        if (stopped) return
        if (!result.receipt) throw new Error()
        setData((prev) =>
          prev && prev.receipt === receipt ? { ...prev, ...result } : prev,
        )
      } catch {
        if (!stopped) {
          setUnreachable(true)
          timer = setTimeout(poll, 5000)
        }
      }
    }
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [receipt, setData])
  const op = useOperation()
  const [keys, setKeys] = useState<Record<string, Record<string, string>>>({})
  const [edits, setEdits] = useState<Record<string, Record<string, string>>>({})
  const [revision, setRevision] = useState<Record<string, number>>({})
  const [validity, setValidity] = useState<
    Record<string, Record<string, boolean>>
  >({})
  const [confirm, setConfirm] = useState<
    "mode" | "import" | "disconnect" | "sync" | null
  >(null)
  const [locks, setLocks] = useState<{
    lockModelPicker: boolean
    lockWatchdog: boolean
  } | null>(null)
  const [sharedVikingDirty, setSharedVikingDirty] = useState(false)
  const config = data?.config
  const saved = overlayDraft(config?.providers ?? {})
  const dirtyKeys = Object.values(keys).some((fields) =>
    Object.values(fields).some(Boolean),
  )
  const dirtyProviders = Object.values(edits).some(
    (fields) => Object.keys(fields).length > 0,
  )
  const dirtyLocks =
    !!locks &&
    (locks.lockModelPicker !== config?.lockModelPicker ||
      locks.lockWatchdog !== config?.lockWatchdog)
  const dirty = dirtyKeys || dirtyProviders || dirtyLocks || sharedVikingDirty
  useDirtyFlag(dirty || op.busy)
  const busy = op.busy || props.adminBusy
  const team = config?.mode === "team"
  const next = team ? "Personal" : "Team"
  function clearProvider(id: string) {
    setEdits((prev) => ({ ...prev, [id]: {} }))
    setRevision((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }))
  }
  function accept() {
    if (!data || !confirm || busy) return
    setConfirm(null)
    void op.run(
      confirm === "sync" || confirm === "disconnect" ? "auth" : "mode",
      async () => {
        if (confirm === "sync" || confirm === "disconnect") {
          const result =
            confirm === "sync"
              ? await syncTeamOpencodeAuth()
              : await disconnectTeamOpenAiOauth()
          const counts = "opencodeAuth" in result ? result.opencodeAuth : result
          setData({
            ...data,
            receipt: (result as ApplyBody).receipt,
            openaiOauth: result.openaiOauth ?? data.openaiOauth,
            opencodeAuth:
              "opencodeAuth" in result
                ? result.opencodeAuth
                : data.opencodeAuth,
          })
          return {
            warning:
              counts.failed > 0 || !!(result as ApplyBody).receipt?.pending,
            message:
              confirm === "sync"
                ? "Provider snapshot saved. See desktop results above."
                : "Shared OpenAI OAuth disconnected. See desktop results above.",
          }
        }
        const body =
          confirm === "import"
            ? await importTeamAdmin()
            : await saveTeamAdminConfig({ mode: team ? "personal" : "team" })
        setData({ ...data, ...body })
        resetTeamModeCache()
        setLocks(null)
        if (confirm === "import")
          setRevision(
            Object.fromEntries(
              TEAM_OVERLAY_SECTIONS.map(({ section }) => [
                section,
                (revision[section] ?? 0) + 1,
              ]),
            ),
          )
        if (
          "providerAuthImported" in body &&
          body.providerAuthImported === false
        )
          return {
            warning: true,
            message:
              "Team mode is on. Desktop provider logins could not be imported. Check your logins and select Synchronize providers.",
          }
        return confirm === "import"
          ? "Imported your settings. Team mode saved."
          : `${next} mode saved.`
      },
    )
  }
  const auth = data?.opencodeAuth
  const oauth = data?.openaiOauth
  const captured = Math.max(auth?.capturedAt ?? 0, oauth?.capturedAt ?? 0)
  const action = {
    mode: `Switch to ${next}`,
    import: "Import and enable Team mode",
    sync: "Synchronize providers",
    disconnect: "Disconnect OpenAI OAuth",
  }
  return (
    <Stack spacing={1.5} sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
      {config && (
        <TeamProjects
          compact
          busy={busy}
          sharedActive={team && Boolean(config.sharedViking?.enabled)}
        />
      )}
      {props.children}
      {data && config ? (
        <>
          {receipt && (
            <Alert severity={attention || unreachable ? "warning" : "info"}>
              <div aria-live="polite">
                {unreachable
                  ? "Apply status unavailable. Checking again…"
                  : receipt.applying
                    ? "Saved. Applying desktop changes…"
                    : receipt.interrupted
                      ? "Desktop apply interrupted."
                      : `Last desktop apply: ${receipt.applied} applied, ${receipt.unchanged} unchanged, ${receipt.pending} pending, ${receipt.failed} failed.`}
                {receipt.sharedFailed && " Shared OpenViking sync failed."}
                {receipt.pending > 0 &&
                  " Retry after desktops wake or finish active work. Sleeping desktops stay asleep."}
              </div>
              {!receipt.applying && attention && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    op.run("apply", async () => {
                      const result = await api<ApplyBody>(
                        "/api/admin/team/apply",
                        { method: "POST" },
                      )
                      setData((prev) => (prev ? { ...prev, ...result } : prev))
                      return "Retried saved settings."
                    })
                  }
                >
                  Retry apply
                </Button>
              )}
            </Alert>
          )}
          {op.feedback("apply")}
          <Paper variant="outlined" sx={{ p: 1.5 }}>
            <Stack spacing={1}>
              <Typography variant="subtitle1">
                Application mode · {team ? "Team" : "Personal"}
              </Typography>
              <Typography variant="body2">
                {team
                  ? "Everyone uses the shared keys and provider settings below. Personal keys are kept but ignored."
                  : "Everyone uses their own keys and providers. You can prepare shared settings before switching to Team mode."}
              </Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap">
                <Button
                  variant="outlined"
                  disabled={busy || dirty}
                  onClick={() => setConfirm("mode")}
                  data-ob-tour="team.mode"
                >
                  {action.mode}
                </Button>
                <Button
                  disabled={busy || dirty}
                  onClick={() => setConfirm("import")}
                >
                  Import my keys and settings
                </Button>
              </Stack>
              {dirty && (
                <Alert severity="info">
                  Save or cancel unsaved shared settings before switching modes
                  or importing.
                </Alert>
              )}
              {op.feedback("mode")}
            </Stack>
          </Paper>
          <Panel
            title="Shared keys"
            hint={`${data.keys.filter((k) => k.hasKey).length} saved · Team mode only`}
            dirty={dirtyKeys}
          >
            <Typography variant="body2">
              Blank fields keep their saved values. Plugin keys stay personal.
            </Typography>
            {!data.catalog.length && (
              <Alert severity="info">No built-in keys available.</Alert>
            )}
            {data.catalog.map((entry) => {
              const id = entry.id,
                scope = `key:${id}`,
                values = keys[id] ?? {}
              const changed = Object.values(values).some(Boolean)
              function clear() {
                setKeys((prev) => ({ ...prev, [id]: {} }))
              }
              return (
                <Panel
                  nested
                  key={id}
                  title={entry.label}
                  hint={
                    data.keys.some((k) => k.slug === id && k.hasKey)
                      ? "Key saved"
                      : "Not set"
                  }
                  dirty={changed}
                >
                  <Typography variant="body2">
                    {entry.description}{" "}
                    {entry.usedBy.length
                      ? `Used by ${entry.usedBy.join(", ")}.`
                      : ""}
                  </Typography>
                  <div className="ob-provider-form">
                    {entry.fields.map((field) => (
                      <TextField
                        key={field.id}
                        disabled={busy}
                        label={field.label}
                        placeholder={field.placeholder}
                        type={
                          (field.secret ?? isTeamSecretField(field.id))
                            ? "password"
                            : "text"
                        }
                        value={values[field.id] ?? ""}
                        onChange={(e) => {
                          const value = e.currentTarget.value
                          op.clear(scope)
                          setKeys((prev) => ({
                            ...prev,
                            [id]: { ...prev[id], [field.id]: value },
                          }))
                        }}
                      />
                    ))}
                  </div>
                  <Actions
                    label={`Save ${entry.label} key`}
                    busy={busy}
                    dirty={changed}
                    cancel={() => {
                      clear()
                      op.clear(scope)
                    }}
                    save={() =>
                      op.run(scope, async () => {
                        if (!Object.values(values).some((v) => v.trim()))
                          throw new Error("Enter at least one non-blank value.")
                        const result = await saveTeamAdminKey(
                          teamKeysPayload(id, entry.fields, values),
                        )
                        setData((prev) =>
                          prev ? { ...prev, ...result } : prev,
                        )
                        clear()
                        return `Shared ${entry.label} key saved.`
                      })
                    }
                  />
                  {(data.keys.some((k) => k.slug === id && k.hasKey) ||
                    auth?.providers.includes(id)) && (
                    <Button
                      disabled={busy || changed}
                      onClick={() => {
                        if (
                          !window.confirm(
                            `Remove all shared ${entry.label} key fields and its synchronized API key? Personal keys are kept.`,
                          )
                        )
                          return
                        void op.run(scope, async () => {
                          const result = await api<
                            ApplyBody &
                              Pick<typeof data, "keys" | "opencodeAuth">
                          >("/api/admin/team/keys", {
                            method: "DELETE",
                            body: JSON.stringify({ slug: id }),
                          })
                          setData((prev) =>
                            prev ? { ...prev, ...result } : prev,
                          )
                          return `Shared ${entry.label} key removed.`
                        })
                      }}
                    >
                      Remove shared {entry.label} key
                    </Button>
                  )}
                  {op.feedback(scope)}
                </Panel>
              )
            })}
          </Panel>
          <Panel
            title="OpenCode providers"
            hint={`${auth?.providers.length ?? 0} API providers · ${oauth?.connected ? "OpenAI OAuth connected" : "No shared OpenAI OAuth"}`}
          >
            <Typography variant="body2">
              Team desktops share your OpenCode API providers and centrally
              managed OpenAI login. Other OAuth and CLI logins stay on each
              desktop. Admin provider sign-ins and sign-outs also refresh
              sharing.
            </Typography>
            {auth?.providers.length ? (
              <strong>{auth.providers.join(", ")}</strong>
            ) : null}
            {captured > 0 && (
              <small>Captured {new Date(captured).toLocaleString()}</small>
            )}
            <Stack direction="row" spacing={1} flexWrap="wrap">
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => setConfirm("sync")}
              >
                Synchronize
              </Button>
              {oauth?.connected && (
                <Button
                  color="error"
                  disabled={busy}
                  onClick={() => setConfirm("disconnect")}
                >
                  Disconnect OpenAI OAuth
                </Button>
              )}
            </Stack>
            {op.feedback("auth")}
          </Panel>
          <Panel
            title="Shared provider settings"
            hint="Models, credentials and locks · Team mode only"
            dirty={dirtyProviders || dirtyLocks}
          >
            <Typography variant="body2">
              Save each section separately. Blank secrets keep credentials only
              for the same provider. Switching or removing a provider clears its
              credentials on save. Shared vault keys are kept.
            </Typography>
            {(["lockModelPicker", "lockWatchdog"] as const).map((field) => (
              <FormControlLabel
                key={field}
                label={
                  field === "lockModelPicker"
                    ? "Require the shared chat model for non-admins"
                    : "Lock watchdog controls for non-admins"
                }
                control={
                  <CheckBox
                    disabled={busy}
                    checked={(locks ?? config)[field]}
                    onChange={(e) => {
                      op.clear("locks")
                      setLocks({
                        lockModelPicker: config.lockModelPicker,
                        lockWatchdog: config.lockWatchdog,
                        ...locks,
                        [field]: e.currentTarget.checked,
                      })
                    }}
                  />
                }
              />
            ))}
            <Actions
              label="Save locks"
              busy={busy}
              dirty={dirtyLocks}
              cancel={() => {
                setLocks(null)
                op.clear("locks")
              }}
              save={() =>
                op.run("locks", async () => {
                  if (!locks) throw new Error("No changes.")
                  setData({ ...data, ...(await saveTeamAdminConfig(locks)) })
                  resetTeamModeCache()
                  setLocks(null)
                  return "Team locks saved."
                })
              }
            />
            {op.feedback("locks")}
            {TEAM_OVERLAY_SECTIONS.map(
              ({ section: id, title, description }) => {
                const markers = data.secrets?.[id],
                  changes = edits[id] ?? {},
                  values = { ...saved[id], ...changes }
                const changed = Object.keys(changes).length > 0
                function onChange(field: string, value: string) {
                  if (busy) return
                  op.clear(id)
                  setEdits((prev) => {
                    const fields = { ...prev[id], [field]: value }
                    if (value === (saved[id]?.[field] ?? ""))
                      delete fields[field]
                    return { ...prev, [id]: fields }
                  })
                }
                const invalid = Object.values(validity[id] ?? {}).includes(
                  false,
                )
                function onValidity(part: string, valid: boolean) {
                  if (validity[id]?.[part] === valid) return
                  setValidity((prev) => ({
                    ...prev,
                    [id]: { ...prev[id], [part]: valid },
                  }))
                }
                const props = {
                  values,
                  onChange,
                  secrets: markers?.fields,
                  onValidity,
                }
                const provider = [
                  saved[id]?.provider,
                  saved[id]?.embedProvider,
                  saved[id]?.sttProvider,
                  saved[id]?.ttsProvider,
                ]
                  .filter(Boolean)
                  .join(" / ")
                return (
                  <Panel
                    nested
                    key={id}
                    title={title}
                    hint={[
                      provider || "Not set",
                      markers?.hasKey && "Key stored",
                      markers?.hasGatewayToken && "Token stored",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    dirty={changed}
                  >
                    <Typography variant="body2">{description}</Typography>
                    <div
                      key={revision[id] ?? 0}
                      inert={busy}
                      style={{ minWidth: 0 }}
                    >
                      {id === "chat" ? (
                        <TeamChatFields {...props} />
                      ) : id === "voice" ? (
                        <TeamVoiceFields
                          {...props}
                          providers={data.voiceProviders ?? []}
                        />
                      ) : id === "viking" ? (
                        <TeamVikingFields
                          {...props}
                          keys={data.keys}
                          embedProviders={data.vikingEmbedProviders ?? []}
                          supportedVlmProviders={data.vikingVlmProviders ?? []}
                        />
                      ) : (
                        <TeamProviderFields
                          {...props}
                          section={id}
                          providers={data.providerCatalogs?.[id] ?? []}
                        />
                      )}
                    </div>
                    <Actions
                      label={`Save ${title}`}
                      busy={busy}
                      dirty={changed && !invalid}
                      cancel={() => {
                        clearProvider(id)
                        op.clear(id)
                      }}
                      save={() =>
                        op.run(id, async () => {
                          // Changing a provider resets its row server-side. Include
                          // even replacements equal to the previous provider's values.
                          const patch = { ...changes }
                          if (
                            id !== "chat" &&
                            ("provider" in changes ||
                              "embedProvider" in changes)
                          ) {
                            Object.assign(patch, values)
                          } else if (id === "voice") {
                            for (const side of ["stt", "tts"]) {
                              if (!(`${side}Provider` in changes)) continue
                              for (const [field, value] of Object.entries(
                                values,
                              ))
                                if (field.startsWith(side)) patch[field] = value
                            }
                          }
                          const providers = overlayPatch({ [id]: patch })
                          if (!Object.keys(providers[id] ?? {}).length)
                            throw new Error(
                              "Enter a non-blank value or cancel the edit.",
                            )
                          const updated = await saveTeamAdminConfig({
                            providers,
                          })
                          setData((prev) =>
                            prev ? { ...prev, ...updated } : prev,
                          )
                          clearProvider(id)
                          if (updated.sharedVikingError) {
                            return {
                              warning: true,
                              message: `${title} settings saved, but syncing Shared OpenViking failed: ${updated.sharedVikingError}`,
                            }
                          }
                          if (
                            updated.applying ||
                            updated.sharedVikingApplying
                          ) {
                            return `${title} settings saved. Applying container changes in the background…`
                          }
                          return `${title} settings saved.`
                        })
                      }
                    />
                    {invalid && changed && (
                      <Button
                        disabled={busy}
                        onClick={() => {
                          clearProvider(id)
                          op.clear(id)
                        }}
                      >
                        Cancel
                      </Button>
                    )}
                    {op.feedback(id)}
                    {id === "voice" &&
                      !busy &&
                      (() => {
                        const sttReady =
                          Boolean(saved.voice?.sttProvider) &&
                          validity.voice?.stt !== false
                        const ttsReady =
                          Boolean(saved.voice?.ttsProvider) &&
                          validity.voice?.tts !== false
                        if (changed) {
                          return team &&
                            (saved.voice?.sttProvider ||
                              saved.voice?.ttsProvider) ? (
                            <small>
                              Save or cancel changes before testing.
                            </small>
                          ) : null
                        }
                        if (!sttReady && !ttsReady) return null
                        return team ? (
                          <VoiceTests stt={sttReady} tts={ttsReady} />
                        ) : (
                          <small>
                            Saved for Team mode. Switch to Team mode above to
                            activate and test these shared providers.
                          </small>
                        )
                      })()}
                    {id === "viking" &&
                      data.sharedVikingStatus?.embeddingMismatch &&
                      !data.sharedVikingStatus.rebuild?.rebuilding && (
                        <Alert severity="warning">
                          Shared memory index built with{" "}
                          <code>
                            {data.sharedVikingStatus.embeddingMismatch.existing
                              .model || "unknown"}
                          </code>{" "}
                          (
                          {
                            data.sharedVikingStatus.embeddingMismatch.existing
                              .dimension
                          }{" "}
                          dim), configured{" "}
                          <code>
                            {
                              data.sharedVikingStatus.embeddingMismatch.expected
                                .model
                            }
                          </code>{" "}
                          (
                          {
                            data.sharedVikingStatus.embeddingMismatch.expected
                              .dimension
                          }{" "}
                          dim). Open{" "}
                          <strong>Shared OpenViking (Company memory)</strong>{" "}
                          below and click <strong>Rebuild memory index</strong>.
                        </Alert>
                      )}
                    {id === "viking" && data.sharedVikingStatus?.applying && (
                      <Alert severity="info">
                        {data.sharedVikingStatus.rebuild?.rebuilding
                          ? `Rebuilding shared memory index (${data.sharedVikingStatus.rebuild.phase})…`
                          : data.sharedVikingStatus.phase === "restarting"
                            ? "Restarting ob-vk-team in the background…"
                            : "Applying OpenViking container changes in the background…"}
                      </Alert>
                    )}
                    {id === "viking" &&
                      !data.sharedVikingStatus?.applying &&
                      data.sharedVikingStatus?.lastError && (
                        <Alert severity="error">
                          Shared OpenViking sync failed:{" "}
                          {data.sharedVikingStatus.lastError}
                        </Alert>
                      )}
                  </Panel>
                )
              },
            )}
          </Panel>
          <TeamSharedViking
            data={data}
            busy={busy}
            onDirtyChange={setSharedVikingDirty}
            onUpdated={(patch) =>
              setData((prev) => (prev ? { ...prev, ...patch } : prev))
            }
          />
        </>
      ) : (
        fallback
      )}
      <TeamLimits />
      <TeamStorage />
      <Reset {...props} adminBusy={busy} />
      {confirm && (
        <AccessibleDialog open onClose={() => setConfirm(null)}>
          <DialogTitle>{action[confirm]}?</DialogTitle>
          <DialogContent>
            {confirm === "import"
              ? "This immediately enables Team mode for everyone. Your built-in keys and provider settings overwrite matching shared values. OpenCode API providers and your OpenAI login may also be shared if your desktop is available. Your personal keys are kept."
              : confirm === "sync"
                ? "Replace the shared API provider list from your desktop and capture your OpenAI login if available. This affects everyone in Team mode."
                : confirm === "disconnect"
                  ? "Everyone using the shared OpenAI login will lose access through it. You may need to sign in again."
                  : team
                    ? "Everyone returns to their personal keys and providers. Shared settings are kept for later."
                    : "All users will use the saved shared keys and providers. Missing credentials can interrupt service. Personal keys are kept but ignored."}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirm(null)}>Cancel</Button>
            <Button
              variant="contained"
              color={confirm === "disconnect" ? "error" : "primary"}
              disabled={busy}
              onClick={accept}
            >
              {action[confirm]}
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Stack>
  )
}

function Reset({ adminBusy, onFactoryReset }: Props) {
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState("")
  const [password, setPassword] = useState("")
  const [backup, setBackup] = useState(true)
  const op = useOperation()
  const busy = adminBusy || op.busy
  function close() {
    setPassword("")
    setConfirm("")
    setBackup(true)
    setOpen(false)
  }
  const consequences =
    "This permanently deletes every desktop, sandbox, shared project volume, all users, control and plugin databases, protected secret vault entries, chat snapshots and the media vault. Existing backups remain. The control service restarts with a new default admin."
  return (
    <Paper variant="outlined" sx={{ p: 1.5, borderColor: "error.main" }}>
      <details>
        <summary style={{ cursor: "pointer" }}>
          <strong>Danger zone · Factory reset</strong>
        </summary>
        <Stack spacing={1} sx={{ mt: 1 }}>
          <Typography variant="body2">{consequences}</Typography>
          <div>
            <Button
              color="error"
              variant="outlined"
              disabled={busy}
              onClick={() => {
                op.clear("reset")
                setOpen(true)
              }}
            >
              Factory reset open-bot
            </Button>
          </div>
          {!open && op.feedback("reset")}
        </Stack>
      </details>
      {open && (
        <AccessibleDialog
          open
          onClose={() => {
            if (!busy) close()
          }}
        >
          <DialogTitle>Factory reset open-bot?</DialogTitle>
          <DialogContent>
            <Stack spacing={1}>
              <Typography variant="body2">
                {consequences} This cannot be undone.
              </Typography>
              <FormControlLabel
                label="Back up desktops and the control database first"
                control={
                  <CheckBox
                    checked={backup}
                    disabled={busy}
                    onChange={(e) => setBackup(e.currentTarget.checked)}
                  />
                }
              />
              <Alert severity="warning">
                {backup
                  ? "If backup creation fails, the reset stops. The full backup includes desktops, synced plugin databases, shared OpenViking, shared projects, media, and the control database; protected secret vault entries and host .env files are excluded."
                  : "No new backup will be created."}
              </Alert>
              <TextField
                label='Type "RESET" to confirm'
                value={confirm}
                disabled={busy}
                onChange={(e) => setConfirm(e.currentTarget.value)}
              />
              <TextField
                type="password"
                autoComplete="current-password"
                label="Your password"
                value={password}
                disabled={busy}
                onChange={(e) => setPassword(e.currentTarget.value)}
              />
              {op.feedback("reset")}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="contained"
              color="error"
              disabled={busy || confirm !== "RESET" || !password}
              onClick={() =>
                void op.run("reset", async () => {
                  setPassword("")
                  await onFactoryReset({ confirm, password, backup })
                  close()
                  return "Factory reset requested. Completion is not yet confirmed."
                })
              }
            >
              Factory reset
            </Button>
          </DialogActions>
        </AccessibleDialog>
      )}
    </Paper>
  )
}
