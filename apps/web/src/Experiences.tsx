import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import Stack from "./stack"

type Row = {
  id: string
  status: string
  ok: number
  failed: number
  verified: number
  modified: number
  baseline?: number
  lastSteps?: number
  plugin?: string
  promoted?: string
}
type Catalog = {
  items: Row[]
  settings: Record<"enabled" | "consolidate" | "suggest", boolean>
  partial: boolean
  error?: string
}
type SkillList = {
  partial?: boolean
  skills: { name: string; plugin?: unknown; seed?: boolean; scope?: string }[]
}
const path = "/api/experiences"
const post = <T,>(body: object) =>
  api<T>(path, { method: "POST", body: JSON.stringify(body) })
const label = (id: string) =>
  id
    .replace(/^ob-/, "")
    .replace(/-[a-f0-9]{24}\.md$/, "")
    .replace(/\.md$/, "")
    .replace(/[-_]/g, " ")
const field = {
  width: "100%",
  padding: 10,
  border: "1px solid var(--ob-border)",
  borderRadius: 8,
  background: "transparent",
  color: "inherit",
  font: "inherit",
  boxSizing: "border-box" as const,
}
export function Experiences() {
  const { tr } = useDashboardText()
  const labels = {
    enabled: tr("Learn and recall with Open-Bot"),
    consolidate: tr("Group matching titles"),
    suggest: tr("Suggest promotion"),
  }
  const [data, setData] = useState<Catalog>()
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("")
  const [filter, setFilter] = useState(""),
    [legacy, setLegacy] = useState<string[]>()
  const [draft, setDraft] = useState<{
    id: string
    revision: string
    body: string
  }>()
  const [text, setText] = useState(""),
    [name, setName] = useState("")
  const reload = async () => setData(await api<Catalog>(path))
  async function run(job: () => Promise<void>) {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await job()
    } catch (e) {
      setError(e instanceof Error ? e.message : tr("Unable to load experiences."))
    } finally {
      setBusy(false)
    }
  }
  const row = data?.items.find((r) => r.id === draft?.id)
  const dirty = draft && draft.body !== text
  function change(action: string, extra: object = {}) {
    void run(async () => {
      await post({ action, id: draft?.id, revision: draft?.revision, ...extra })
      setDraft(undefined)
      await reload()
    })
  }
  async function promote() {
    if (!draft || !row) return
    const slug = name.trim()
    const catalog = await api<SkillList>("/api/skills")
    if (
      catalog.partial ||
      catalog.skills.some((s) => s.name.toLowerCase() === slug.toLowerCase())
    )
      throw Error(tr("Choose a new skill name with a complete catalog."))
    const current = await post<{ revision: string }>({
      action: "read",
      id: row.id,
    })
    if (current.revision !== draft.revision)
      throw Error(tr("Lesson changed. Refresh before promoting."))
    const receipt = await api<{ state: string }>("/api/skills", {
      method: "PUT",
      body: JSON.stringify({
        name: slug,
        createOnly: true,
        description: label(row.id),
        body: text,
      }),
    })
    setNotice(
      `${slug}: ${receipt.state === "accepted" ? tr("pending sync") : tr("saved")}.`,
    )
    await post({
      action: "promoted",
      id: row.id,
      revision: draft.revision,
      name: slug,
    })
    setDraft(undefined)
    await reload()
  }
  return (
    <ConfigSection
      title={tr("Experiences")}
      description={tr("Private lessons from past tasks. Review shortcuts and recovery steps before turning them into skills.")}
    >
      <Stack spacing={1.5}>
        <div>
          <Button
            {...tourTarget('memory.experiences')}
            disabled={busy || !!dirty}
            onClick={() =>
              run(async () => {
                setDraft(undefined)
                await reload()
              })
            }
          >
            {busy ? tr("Working…") : data ? tr("Refresh") : tr("View experiences")}
          </Button>
        </div>
        {error && <Alert severity="error">{error}</Alert>}
        {notice && <Alert severity="info">{notice}</Alert>}
        {data && (
          <>
            {data.error && <Alert severity="warning">{data.error}</Alert>}
            {data.partial && (
              <Alert severity="warning">{tr("Showing a partial library.")}</Alert>
            )}
            <Typography variant="body2">
              {data.items.length}{tr(" lessons ·")}{" "}
              {data.items.reduce((n, x) => n + x.ok, 0)}{tr(" successful reuses ·")}{" "}
              {data.items.filter((x) => x.status === "stale").length}{tr(" need review")}
            </Typography>
            {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
              <label key={k}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={data.settings[k]}
                  onChange={(e) => {
                    const value = e.target.checked
                    void run(async () => {
                      const settings = await post<Catalog["settings"]>({
                        action: "settings",
                        [k]: value,
                      })
                      setData({ ...data, settings })
                    })
                  }}
                />{" "}
                {labels[k]}
              </label>
            ))}
            <Typography variant="caption">
              {tr("These settings control the Open-Bot helper. OpenViking session capture runs independently.")}
            </Typography>
            {draft ? (
              <Stack spacing={1}>
                <strong style={{ overflowWrap: "anywhere" }}>
                  {row ? label(row.id) : tr("Copy from {0}", draft.id)}
                </strong>
                {!row && (
                  <Typography variant="body2">
                    {tr("Keep only the reusable lesson (up to 1,400 characters). The skill stays intact.")}
                  </Typography>
                )}
                <textarea
                  aria-label={tr("Lesson")}
                  style={field}
                  rows={8}
                  value={text}
                  disabled={busy}
                  onChange={(e) => setText(e.target.value)}
                />
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {row ? (
                    <>
                      <Button
                        disabled={busy || !dirty}
                        onClick={() => change("edit", { body: text })}
                      >
                        {tr("Save edit")}
                      </Button>
                      <Button
                        disabled={busy || dirty}
                        onClick={() =>
                          change(
                            row.status === "disabled" ? "enable" : "disable",
                          )
                        }
                      >
                        {row.status === "disabled" ? tr("Enable") : tr("Disable")}
                      </Button>
                      <Button
                        disabled={busy || dirty}
                        onClick={() => {
                          if (
                            window.confirm(
                              tr("Have you checked this lesson against the current environment?"),
                            )
                          )
                            change("verify")
                        }}
                      >
                        {tr("Mark checked")}
                      </Button>
                      <Button
                        color="error"
                        disabled={busy || dirty}
                        onClick={() => {
                          if (
                            window.confirm(
                              tr("Permanently delete {0} from OpenViking?", row.id),
                            )
                          )
                            change("delete", { confirm: row.id })
                        }}
                      >
                        {tr("Delete")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      disabled={busy || !text.trim() || text.length > 1400}
                      onClick={() =>
                        run(async () => {
                          const result = await post<{ duplicate?: boolean }>({
                            action: "import",
                            title: draft.id,
                            body: text,
                          })
                          setNotice(
                            result.duplicate
                              ? tr("Already in the library.")
                              : tr("Lesson copied."),
                          )
                          setDraft(undefined)
                          await reload()
                        })
                      }
                    >
                      {tr("Copy lesson")}
                    </Button>
                  )}
                  <Button disabled={busy} onClick={() => setDraft(undefined)}>
                    {dirty ? tr("Discard changes") : tr("Close")}
                  </Button>
                </div>
                {row && ["verified", "preferred"].includes(row.status) && (
                  <>
                    <input
                      style={field}
                      autoComplete="off"
                      placeholder={tr("New personal skill name")}
                      aria-label={tr("New personal skill name")}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                    />
                    <Button
                      disabled={busy || dirty || !name.trim()}
                      onClick={() => run(promote)}
                    >
                      {tr("Promote to personal skill")}
                    </Button>
                  </>
                )}
              </Stack>
            ) : (
              <>
                {!!data.items.length && (
                  <input
                    {...tourTarget('memory.filter')}
                    type="search"
                    autoComplete="off"
                    style={field}
                    aria-label={tr("Filter experiences")}
                    placeholder={tr("Filter by task or status")}
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  />
                )}
                <div style={{ maxHeight: 380, overflow: "auto" }}>
                  {data.items
                    .filter((x) =>
                      `${label(x.id)} ${x.status} ${x.plugin ?? ""}`
                        .toLowerCase()
                        .includes(filter.toLowerCase()),
                    )
                    .sort((a, b) => b.modified - a.modified)
                    .map((x) => (
                      <div
                        key={x.id}
                        style={{
                          paddingBlock: 8,
                          borderBottom: "1px solid var(--ob-border)",
                          overflowWrap: "anywhere",
                        }}
                      >
                        <Button
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const detail = await post<{
                                revision: string
                                body: string
                              }>({ action: "read", id: x.id })
                              setDraft({ ...detail, id: x.id })
                              setText(detail.body)
                              setName("")
                            })
                          }
                        >
                          {label(x.id)}
                        </Button>{" "}
                        · {x.status} {x.promoted ?? x.plugin}{" "}
                        {data.settings.suggest &&
                          x.status === "preferred" &&
                          tr(" · Consider promoting")}
                        <Typography variant="body2">
                          {x.ok}{tr(" successes · ")}{x.failed}{tr(" failures")}{" "}
                          {x.verified
                            ? tr("· Checked {0}", new Date(x.verified).toLocaleDateString(tr.locale))
                            : ""}{" "}
                          {x.baseline && x.lastSteps
                            ? tr("· {0} → {1} observed tool calls", x.baseline, x.lastSteps)
                            : ""}
                        </Typography>
                      </div>
                    ))}
                </div>
                <Button
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const list = await api<SkillList>(
                        "/api/skills?scope=personal",
                      )
                      setLegacy(
                        list.skills
                          .filter(
                            (s) =>
                              !s.plugin &&
                              !s.seed &&
                              (!s.scope || s.scope === "personal") &&
                              /^(shortcut|refine)-/.test(s.name),
                          )
                          .map((s) => s.name),
                      )
                      if (list.partial)
                        setNotice(
                          tr("Only part of the skill catalog is available."),
                        )
                    })
                  }
                >
                  {tr("Review legacy shortcuts")}
                </Button>
                {legacy?.length === 0 &&
                  tr("No shortcut- or refine- skills found.")}
                {legacy?.map((id) => (
                  <Button
                    key={id}
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        const { body } = await api<{ body: string }>(
                          `/api/skills?scope=personal&name=${encodeURIComponent(id)}`,
                        )
                        setDraft({ id, revision: "", body })
                        setText(body)
                      })
                    }
                  >
                    {id}
                  </Button>
                ))}
              </>
            )}
          </>
        )}
      </Stack>
    </ConfigSection>
  )
}
