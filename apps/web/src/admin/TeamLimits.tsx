import { useDashboardText } from "../dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import { useState } from "react"
import {
  api,
  fetchTeamQuotas,
  saveTeamAdminConfig,
  saveTeamUserQuota,
  type TeamQuotaUser,
} from "../api"
import { useDirtyFlag } from "../dirty-form"
import Stack from "../stack"
import TextField from "../TextField"
import { parseMemoryInput } from "../team"
import { Actions, Panel, useLoad, useOperation } from "./TeamSections"

function whole(raw: string, label: string, fr: boolean) {
  const value = raw.trim()
  if (!value) return null
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error(fr ? `${label} doit être un nombre entier supérieur ou égal à 0.` : `${label} must be a whole number of 0 or more.`)
  return Number(value)
}
const decimal = /^(?:\d+\.?\d*|\.\d+)$/
function fields(row: TeamQuotaUser) {
  return {
    tokens: String(row.weeklyTokens ?? ""),
    ram: row.memoryMb === null ? "" : String(row.memoryMb / 1024),
    disk: String(row.diskGb ?? ""),
    cpu: String(row.cpuCores ?? ""),
  }
}
type Draft = ReturnType<typeof fields>
const defaultLabels = {
  tokens: "Weekly tokens",
  ram: "RAM (GB)",
  cpu: "CPU (cores)",
  disk: "Disk (GB)",
}
export function TeamLimits() {
  const { tr } = useDashboardText()
  const labels = tr.base === "fr" ? { tokens: "Jetons hebdomadaires", ram: "Mémoire (Go)", cpu: "Processeur (cœurs)", disk: "Disque (Go)" } : defaultLabels
  const { data, setData, fallback } = useLoad(fetchTeamQuotas)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [cap, setCap] = useState<string>()
  const [behavior, setBehavior] = useState<"block" | "warn">()
  const op = useOperation()
  const saved = String(data?.default ?? "")
  const changed =
    (cap ?? saved) !== saved || (behavior ?? data?.behavior) !== data?.behavior
  const dirty = changed || Object.keys(drafts).length > 0
  useDirtyFlag(dirty || op.busy)
  function clearDefault() {
    setCap(undefined)
    setBehavior(undefined)
    op.clear("default")
  }
  function clear(id: string) {
    setDrafts((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
    op.clear(id)
  }
  return (
    <Panel
      title={tr("Per-user limits")}
      hint={tr("Weekly tokens and desktop resources · Both modes")}
      dirty={dirty}
    >
      {!data ? (
        fallback
      ) : (
        <>
          <strong>{tr("Weekly token policy")}</strong>
          <span>
            {tr("Resets Monday at 00:00 UTC. Admins are exempt. A blank default or 0 means unlimited. The action at the cap applies to all non-admins, including those with overrides.")}
          </span>
          <Stack direction="row" flexWrap="wrap" spacing={1}>
            <TextField
              label={tr("Default weekly tokens")}
              data-ob-tour="team.quota"
              value={cap ?? saved}
              disabled={op.busy}
              placeholder={tr("Unlimited")}
              onChange={(e) => {
                setCap(e.currentTarget.value)
                op.clear("default")
              }}
            />
            <Select
              name="team-quota-behavior"
              label={tr("At the cap")}
              value={behavior ?? data.behavior}
              disabled={op.busy}
              sx={{ width: "min(100%, 200px)" }}
              onSelect={(v) => {
                setBehavior(v as "block" | "warn")
                op.clear("default")
              }}
            >
              <option value="block">{tr("Block sending")}</option>
              <option value="warn">{tr("Warn only")}</option>
            </Select>
          </Stack>
          <Actions
            label={tr("Save default")}
            busy={op.busy}
            dirty={changed}
            cancel={clearDefault}
            save={() =>
              op.run("default", async () => {
                const { config } = await saveTeamAdminConfig({
                  quotaDefaultTokens: whole(cap ?? saved, tr("Tokens"), tr.base === "fr"),
                  quotaBehavior: behavior ?? data.behavior,
                })
                setData({
                  ...data,
                  default: config.quotaDefaultTokens,
                  behavior: config.quotaBehavior,
                })
                clearDefault()
                return tr.base === "fr" ? "Politique hebdomadaire de jetons enregistrée." : "Weekly token policy saved."
              })
            }
          />
          {op.feedback("default")}
          <strong>{tr("Individual overrides")}</strong>
          <span>
            {tr(
              "Blank values inherit defaults. Zero means unlimited tokens or the host disk default. Set disk policy in Host storage. RAM (0.5–64 GB) and CPU (0.5–",
            )}
            {data.hostCores ?? tr("host maximum")}
            {tr(
              " cores) apply live. Lowering RAM can interrupt a running desktop.",
            )}
          </span>
          <div>
            <Button
              disabled={dirty || op.busy}
              onClick={() =>
                void op.run("refresh", async () => {
                  setData(await fetchTeamQuotas())
                  return tr.base === "fr" ? "Utilisation et limites actualisées." : "Usage and limits refreshed."
                })
              }
            >
              {tr("Refresh usage and limits")}
            </Button>
          </div>
          {op.feedback("refresh")}
          {!data.users.length && <span>{tr("No users yet.")}</span>}
          {data.users.map((row) => {
            const id = row.userId,
              original = fields(row),
              draft = drafts[id] ?? original
            const effective = row.weeklyTokens ?? data.default
            return (
              <Panel
                key={id}
                nested
                title={row.email}
                hint={tr("{0} tokens used · {1}", row.used.toLocaleString(tr.locale), effective ? (tr.base === "fr" ? `limite de ${effective.toLocaleString(tr.locale)}` : `${effective.toLocaleString(tr.locale)} cap`) : tr("Unlimited"))}
                dirty={!!drafts[id]}
              >
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns:
                      "repeat(auto-fit,minmax(min(100%, 155px),1fr))",
                    gap: 12,
                  }}
                >
                  {(["tokens", "ram", "cpu", "disk"] as const).map((field) => (
                    <TextField
                      key={field}
                      label={labels[field]}
                      value={draft[field]}
                      disabled={op.busy}
                      placeholder={
                        field === "ram"
                          ? tr("4 (default)")
                          : field === "cpu"
                            ? tr("2 (default)")
                            : tr("Host default")
                      }
                      sx={{ minWidth: 0, width: "100%" }}
                      onChange={(e) => {
                        const next = {
                          ...draft,
                          [field]: e.currentTarget.value,
                        }
                        op.clear(id)
                        if (JSON.stringify(next) === JSON.stringify(original))
                          clear(id)
                        else setDrafts({ ...drafts, [id]: next })
                      }}
                    />
                  ))}
                </div>
                <small>
                  {tr("Desktop ID")} <code>{id}</code>
                </small>
                <Actions
                  label={tr("Save limits")}
                  busy={op.busy}
                  dirty={!!drafts[id]}
                  cancel={() => clear(id)}
                  save={() =>
                    op.run(id, async () => {
                      const ram = parseMemoryInput(draft.ram)
                      if (
                        !ram.ok ||
                        (draft.ram.trim() &&
                          (!decimal.test(draft.ram.trim()) ||
                            Number(draft.ram) < 0.5 ||
                            Number(draft.ram) > 64))
                      )
                        throw new Error(
                          tr("Enter 0.5–64 GB of RAM or leave blank."),
                        )
                      const cpu = draft.cpu.trim() ? Number(draft.cpu) : null
                      if (
                        cpu !== null &&
                        (!decimal.test(draft.cpu.trim()) ||
                          !Number.isFinite(cpu) ||
                          cpu < 0.5 ||
                          (data.hostCores !== null && cpu > data.hostCores))
                      )
                        throw new Error(
                          tr("Enter 0.5 to {0} CPU cores or leave blank.", data.hostCores ?? (tr.base === "fr" ? "le maximum de l’hôte" : "the host maximum")),
                        )
                      const result = await saveTeamUserQuota(
                        id,
                        whole(draft.tokens, tr("Tokens"), tr.base === "fr"),
                        {
                          ...(draft.ram !== original.ram
                            ? { memoryMb: ram.value }
                            : {}),
                          ...(draft.disk !== original.disk
                            ? { diskGb: whole(draft.disk, tr("Disk"), tr.base === "fr") }
                            : {}),
                          ...(draft.cpu !== original.cpu
                            ? { cpuCores: cpu }
                            : {}),
                        },
                      )
                      setData({
                        ...data,
                        users: data.users.map((user) =>
                          user.userId === id ? { ...user, ...result } : user,
                        ),
                      })
                      clear(id)
                      return result.memoryApplied === false ||
                        result.cpuApplied === false
                        ? tr("Limits saved. Pending resource changes apply when this desktop starts.")
                        : tr("Limits saved.")
                    })
                  }
                />
                {op.feedback(id)}
              </Panel>
            )
          })}
        </>
      )}
    </Panel>
  )
}

type DiskPolicy = "monitor" | "warn" | "block"
type Settings = {
  desktopDiskPolicy: DiskPolicy
  mediaSnapshotCapMb: number
  mediaSnapshotUsedBytes: number
  mediaVaultCapMb: number
  mediaVaultUsedBytes: number
  desktopDiskMaxGb: number
}
const loadStorage = () => api<Settings>("/api/admin/settings")
const defaultCaps = {
  mediaSnapshotCapMb: "Chat snapshots",
  mediaVaultCapMb: "Media vault",
  desktopDiskMaxGb: "Desktop disk max",
}
type Cap = keyof typeof defaultCaps
export function TeamStorage() {
  const { tr } = useDashboardText()
  const caps = tr.base === "fr" ? { mediaSnapshotCapMb: "Instantanés des conversations", mediaVaultCapMb: "Coffre multimédia", desktopDiskMaxGb: "Disque maximal du bureau" } : defaultCaps
  const { data, setData, fallback } = useLoad(loadStorage)
  const [drafts, setDrafts] = useState<Partial<Record<Cap, string>>>({})
  const [confirm, setConfirm] = useState<Cap>()
  const [policy, setPolicy] = useState<DiskPolicy>()
  const current = data?.desktopDiskPolicy ?? "monitor"
  const selected = policy ?? current
  const policyChanged = selected !== current
  const op = useOperation()
  const dirty = policyChanged || Object.keys(drafts).length > 0
  useDirtyFlag(dirty || op.busy)
  function clear(id: Cap) {
    const next = { ...drafts }
    delete next[id]
    if (id === "desktopDiskMaxGb") setPolicy(undefined)
    setDrafts(next)
    setConfirm(undefined)
    op.clear(id)
  }
  return (
    <Panel
      title={tr("Host storage")}
      hint={tr("Snapshots, media vault and disk policy · Both modes")}
      dirty={dirty}
    >
      {data
        ? (Object.keys(caps) as Cap[]).map((id) => {
            const media = id !== "desktopDiskMaxGb",
              unit = media ? 1024 : 1
            const saved = String(data[id] / unit),
              value = drafts[id] ?? saved
            const used =
              id === "mediaSnapshotCapMb"
                ? data.mediaSnapshotUsedBytes
                : data.mediaVaultUsedBytes
            const limit = Math.round(Number(value) * unit)
            const reducing = media && limit < data[id]
            return (
              <Stack key={id} spacing={1}>
                <strong>
                  {caps[id]} ·{" "}
                  {media
                    ? tr("{0} MB used of {1} GB", (used / 1024 ** 2).toFixed(1), saved)
                    : data[id]
                      ? tr("{0} GB", saved)
                      : tr("No default limit")}
                </strong>
                <span>
                  {media
                    ? tr(
                        "{0} 0–100 GB across all users, rounded to MB. Zero disables and clears this store.",
                        id === "mediaSnapshotCapMb"
                          ? tr(
                              "Copies of media in messages last until thread deletion or pruning.",
                            )
                          : tr("Album copies survive thread deletion."),
                      )
                    : tr(
                        "A positive per-user limit overrides this default. Zero leaves desktops without an override uncapped.",
                      )}
                </span>
                <TextField
                  label={tr("{0} (GB)", caps[id])}
                  sx={{ width: "min(100%, 240px)" }}
                  disabled={op.busy}
                  value={value}
                  onChange={(e) => {
                    op.clear(id)
                    setConfirm(undefined)
                    const text = e.currentTarget.value
                    if (text === saved) clear(id)
                    else setDrafts({ ...drafts, [id]: text })
                  }}
                />
                {!media && (
                  <>
                    <Select
                      name="desktop-disk-policy"
                      label={tr("Disk policy")}
                      value={selected}
                      disabled={op.busy}
                      sx={{ width: "min(100%, 240px)" }}
                      onSelect={(value) => {
                        setPolicy(value as DiskPolicy)
                        op.clear(id)
                      }}
                    >
                      <option value="monitor">{tr("Monitor")}</option>
                      <option value="warn">{tr("Warn")}</option>
                      <option value="block">{tr("Block")}</option>
                    </Select>
                    <span>
                      {selected === "monitor"
                        ? tr("Show usage in Hardware without sending alerts.")
                        : tr(
                            "Notify the owner and admins at 85% and 100% of each desktop limit.",
                          )}
                    </span>
                    {(selected === "block" || current === "block") && (
                      <Alert severity="warning">
                        {tr(
                          "Block requires a private disk of the exact size for each capped desktop. Stop affected desktops and prepare storage on the Docker host before saving. System files become read-only. Changing policy never resizes a disk.",
                        )}{" "}
                        <code>scripts/desktop-disk.sh</code>
                      </Alert>
                    )}
                  </>
                )}
                {confirm === id && (
                  <Alert severity="warning">
                    {limit === 0
                      ? tr("Disable and permanently clear {0} for all users?", caps[id])
                      : tr("Reducing {0} to {1} MB may permanently delete older items for all users.", caps[id], limit)}
                  </Alert>
                )}
                <Actions
                  busy={op.busy}
                  dirty={value !== saved || (!media && policyChanged)}
                  label={
                    confirm === id
                      ? limit === 0
                        ? tr("Disable and clear")
                        : tr("Confirm reduction")
                      : media
                        ? tr("Save {0}", caps[id])
                        : tr("Save disk settings")
                  }
                  cancel={() => clear(id)}
                  save={() => {
                    if (
                      reducing &&
                      confirm !== id &&
                      decimal.test(value.trim()) &&
                      (limit > 0 || Number(value) === 0)
                    ) {
                      setConfirm(id)
                      return
                    }
                    void op.run(id, async () => {
                      if (media) {
                        if (
                          !decimal.test(value.trim()) ||
                          Number(value) > 100 ||
                          (limit === 0 && !/^0*\.?0*$/.test(value.trim()))
                        )
                          throw new Error(
                            tr("Enter 0 to disable, or 0.001–100 GB."),
                          )
                      } else if (
                        whole(value, tr("Disk"), tr.base === "fr") === null ||
                        limit > 1_000_000
                      )
                        throw new Error(tr("Enter 0–1,000,000 whole GB."))
                      setConfirm(undefined)
                      setData(
                        await api<Settings>("/api/admin/settings", {
                          method: "PUT",
                          body: JSON.stringify({
                            ...(value !== saved ? { [id]: limit } : {}),
                            ...(!media && policyChanged
                              ? { desktopDiskPolicy: selected }
                              : {}),
                          }),
                        }),
                      )
                      clear(id)
                      return tr.base === "fr" ? `Réglage enregistré pour ${caps[id]}.` : `${caps[id]} saved.`
                    })
                  }}
                />
                {op.feedback(id)}
              </Stack>
            )
          })
        : fallback}
    </Panel>
  )
}
