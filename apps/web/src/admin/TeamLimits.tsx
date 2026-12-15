import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Select from "@shpaw415/mui-lite/Select"
import TextField from "@shpaw415/mui-lite/TextField"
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
import { parseMemoryInput } from "../team"
import { Actions, Panel, useLoad, useOperation } from "./TeamSections"

function whole(raw: string, label: string) {
  const value = raw.trim()
  if (!value) return null
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error(`${label} must be a whole number of 0 or more.`)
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
const labels = {
  tokens: "Weekly tokens",
  ram: "RAM (GB)",
  cpu: "CPU (cores)",
  disk: "Disk (GB)",
}
export function TeamLimits() {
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
      title="Per-user limits"
      hint="Weekly tokens and desktop resources · Both modes"
      dirty={dirty}
    >
      {!data ? (
        fallback
      ) : (
        <>
          <strong>Weekly token policy</strong>
          <span>
            Resets Monday at 00:00 UTC. Admins are exempt. A blank default or 0
            means unlimited. The action at the cap applies to all non-admins,
            including those with overrides.
          </span>
          <Stack direction="row" flexWrap="wrap" spacing={1}>
            <TextField
              label="Default weekly tokens"
              data-ob-tour="team.quota"
              value={cap ?? saved}
              disabled={op.busy}
              placeholder="Unlimited"
              onChange={(e) => {
                setCap(e.currentTarget.value)
                op.clear("default")
              }}
            />
            <Select
              name="team-quota-behavior"
              label="At the cap"
              value={behavior ?? data.behavior}
              disabled={op.busy}
              sx={{ width: "min(100%, 200px)" }}
              onSelect={(v) => {
                setBehavior(v as "block" | "warn")
                op.clear("default")
              }}
            >
              <option value="block">Block sending</option>
              <option value="warn">Warn only</option>
            </Select>
          </Stack>
          <Actions
            label="Save default"
            busy={op.busy}
            dirty={changed}
            cancel={clearDefault}
            save={() =>
              op.run("default", async () => {
                const { config } = await saveTeamAdminConfig({
                  quotaDefaultTokens: whole(cap ?? saved, "Tokens"),
                  quotaBehavior: behavior ?? data.behavior,
                })
                setData({
                  ...data,
                  default: config.quotaDefaultTokens,
                  behavior: config.quotaBehavior,
                })
                clearDefault()
                return "Weekly token policy saved."
              })
            }
          />
          {op.feedback("default")}
          <strong>Individual overrides</strong>
          <span>
            Blank values inherit defaults. Use 0 for unlimited tokens or full
            disk. Disk changes only the Hardware display. RAM (0.5–64 GB) and
            CPU (0.5–{data.hostCores ?? "host maximum"} cores) apply live.
            Lowering RAM can interrupt a running desktop.
          </span>
          <div>
            <Button
              disabled={dirty || op.busy}
              onClick={() =>
                void op.run("refresh", async () => {
                  setData(await fetchTeamQuotas())
                  return "Usage and limits refreshed."
                })
              }
            >
              Refresh usage and limits
            </Button>
          </div>
          {op.feedback("refresh")}
          {!data.users.length && <span>No users yet.</span>}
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
                hint={`${row.used.toLocaleString()} tokens used · ${effective ? `${effective.toLocaleString()} cap` : "Unlimited"}`}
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
                          ? "4 (default)"
                          : field === "cpu"
                            ? "2 (default)"
                            : "Host default"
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
                <Actions
                  label="Save limits"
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
                          "Enter 0.5–64 GB of RAM or leave blank.",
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
                          `Enter 0.5 to ${data.hostCores ?? "the host maximum"} CPU cores or leave blank.`,
                        )
                      const result = await saveTeamUserQuota(
                        id,
                        whole(draft.tokens, "Tokens"),
                        {
                          ...(draft.ram !== original.ram
                            ? { memoryMb: ram.value }
                            : {}),
                          ...(draft.disk !== original.disk
                            ? { diskGb: whole(draft.disk, "Disk") }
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
                        ? "Limits saved. Pending resource changes apply when this desktop starts."
                        : "Limits saved."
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

type Settings = {
  mediaSnapshotCapMb: number
  mediaSnapshotUsedBytes: number
  mediaVaultCapMb: number
  mediaVaultUsedBytes: number
  desktopDiskMaxGb: number
}
const loadStorage = () => api<Settings>("/api/admin/settings")
const caps = {
  mediaSnapshotCapMb: "Chat snapshots",
  mediaVaultCapMb: "Media vault",
  desktopDiskMaxGb: "Desktop disk max",
}
type Cap = keyof typeof caps
export function TeamStorage() {
  const { data, setData, fallback } = useLoad(loadStorage)
  const [drafts, setDrafts] = useState<Partial<Record<Cap, string>>>({})
  const [confirm, setConfirm] = useState<Cap>()
  const op = useOperation()
  const dirty = Object.keys(drafts).length > 0
  useDirtyFlag(dirty || op.busy)
  function clear(id: Cap) {
    const next = { ...drafts }
    delete next[id]
    setDrafts(next)
    setConfirm(undefined)
    op.clear(id)
  }
  return (
    <Panel
      title="Host storage"
      hint="Snapshots, media vault and disk display · Both modes"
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
                    ? `${(used / 1024 ** 2).toFixed(1)} MB used of ${saved} GB`
                    : data[id]
                      ? `${saved} GB`
                      : "Full disk"}
                </strong>
                <span>
                  {media
                    ? `${id === "mediaSnapshotCapMb" ? "Copies of media in messages last until thread deletion or pruning." : "Album copies survive thread deletion."} 0–100 GB across all users, rounded to MB. Zero disables and clears this store.`
                    : "Hardware display only, unless overridden per user. 0 shows full disk. No files are deleted."}
                </span>
                <TextField
                  label={`${caps[id]} (GB)`}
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
                {confirm === id && (
                  <Alert severity="warning">
                    {limit === 0
                      ? `Disable and permanently clear ${caps[id]} for all users?`
                      : `Reducing ${caps[id]} to ${limit} MB may permanently delete older items for all users.`}
                  </Alert>
                )}
                <Actions
                  busy={op.busy}
                  dirty={value !== saved}
                  label={
                    confirm === id
                      ? limit === 0
                        ? "Disable and clear"
                        : "Confirm reduction"
                      : `Save ${caps[id]}`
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
                            "Enter 0 to disable, or 0.001–100 GB.",
                          )
                      } else if (
                        whole(value, "Disk") === null ||
                        limit > 1_000_000
                      )
                        throw new Error("Enter 0–1,000,000 whole GB.")
                      setConfirm(undefined)
                      setData(
                        await api<Settings>("/api/admin/settings", {
                          method: "PUT",
                          body: JSON.stringify({ [id]: limit }),
                        }),
                      )
                      clear(id)
                      return `${caps[id]} saved.`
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
