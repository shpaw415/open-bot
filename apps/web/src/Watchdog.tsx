import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Collapse from "@shpaw415/mui-lite/Collapse"
import Select from "@shpaw415/mui-lite/Select"
import Switch from "@shpaw415/mui-lite/Switch"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useState } from "react"
import { api, isTeamLockedError } from "./api"
import { ConfigSection } from "./ConfigSection"
import { Chip } from "./chip"
import { useEventStream } from "./hooks"
import { SecurityIcon } from "./icons"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "./InventoryPicker"
import { CatalogFields, providerRequirements } from "./ProviderFields"
import {
  type ProviderFieldKey,
  type PublicCatalogSpec,
  specForId,
} from "./provider-catalog"
import Stack from "./stack"
import { useTeamMode } from "./team"
import { useDirtyFlag } from "./dirty-form"

type Severity = "info" | "low" | "medium" | "high"

type Finding = {
  id: string
  sessionId: string | null
  source: "prompt" | "response" | "tool_input" | "tool_output"
  category: string
  severity: Severity
  title: string
  excerpt: string
  rules: string[]
  verdict: { label: string; reason: string; model: string } | null
  action: "none" | "alerted" | "stopped"
  status: "new" | "reviewed" | "dismissed"
  hits: number
  createdAt: number
  lastSeenAt: number
}

type WatchdogState = {
  providers: PublicCatalogSpec[]
  config: {
    enabled: boolean
    stopOnHigh: boolean
    provider: string
    accountId: string
    model: string
    baseUrl: string
    hasKey: boolean
    keySource: "setup" | "vault" | null
  }
  findings: Finding[]
  unread: number
}

const SEVERITY_COLOR: Record<
  Severity,
  "primary" | "warning" | "error" | "success" | undefined
> = {
  info: undefined,
  low: "primary",
  medium: "warning",
  high: "error",
}

const SOURCE_LABELS: Record<Finding["source"], string> = {
  prompt: "prompt",
  response: "response",
  tool_input: "tool input",
  tool_output: "tool output",
}

function formatAgo(ts: number) {
  const minutes = Math.round((Date.now() - ts) / 60_000)
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

function statusLabel(config: WatchdogState["config"]): {
  label: string
  color?: "success" | "warning" | "error"
} {
  if (!config.enabled) return { label: "Off" }
  if (!config.provider) return { label: "Rules only" }
  if (config.keySource === null) return { label: "No key", color: "warning" }
  return { label: "On", color: "success" }
}

type PolicyPatch = Partial<
  Pick<WatchdogState["config"], "enabled" | "stopOnHigh">
>

function WatchdogConfigSection({
  state,
  onChanged,
  onPolicy,
}: {
  state: WatchdogState
  onChanged: () => Promise<void>
  onPolicy: (patch: PolicyPatch) => void
}) {
  const config = state.config
  const [provider, setProvider] = useState(config.provider)
  const [accountId, setAccountId] = useState(config.accountId)
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState(config.model)
  const [override, setOverride] = useState(false)
  const [baseUrl, setBaseUrl] = useState(config.baseUrl)
  const [enabled, setEnabled] = useState(config.enabled)
  const [stopOnHigh, setStopOnHigh] = useState(config.stopOnHigh)
  const [error, setError] = useState("")
  const [saved, setSaved] = useState("")
  const [busy, setBusy] = useState(false)
  const team = useTeamMode()
  const shared = team.mode === "team"
  const togglesLocked = shared && team.lockWatchdog

  useEffect(() => {
    setProvider(config.provider)
    setAccountId(config.accountId)
    setModel(config.model)
    setOverride(false)
    setApiKey("")
    setBaseUrl(config.baseUrl)
  }, [
    config.provider,
    config.accountId,
    config.model,
    config.baseUrl,
    state.providers,
  ])

  const spec = specForId(state.providers, provider)
  const same = provider === config.provider
  const inventory = draftInventory(
    useInventory("personal", "watchdog", provider, !shared && !!spec),
    !shared && credentialsChanged({ accountId, apiKey, baseUrl },
      same ? { accountId: config.accountId, baseUrl: config.baseUrl } : {}),
  )
  const dirty = !shared && (!same || !!apiKey || model !== config.model || accountId !== config.accountId || baseUrl !== config.baseUrl)
  useDirtyFlag(dirty || busy)
  const { missing, vaultKey, supplied, stored } = providerRequirements(
    spec,
    { accountId, apiKey, baseUrl },
    model,
    inventory,
    same && !shared ? config : undefined,
  )
  if (spec && !model.trim() && !missing.includes("Model")) missing.push("Model")
  useEffect(() => {
    if (!busy) setSaved("")
  }, [provider, accountId, model, baseUrl, apiKey])

  function setField(key: ProviderFieldKey, value: string) {
    if (key !== "baseUrl") setOverride(true)
    if (key === "accountId") setAccountId(value)
    else if (key === "apiKey") setApiKey(value)
    else if (key === "baseUrl") setBaseUrl(value)
  }

  async function save(next?: PolicyPatch) {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api("/api/watchdog/config", {
        method: "PUT",
        body: JSON.stringify(
          next ??
            (shared
              ? { enabled, stopOnHigh }
              : { provider, accountId, apiKey, model, baseUrl }),
        ),
      })
      if (next) onPolicy(next)
      else {
        setApiKey("")
        await onChanged()
      }
      setSaved(next ? "Policy updated. Provider edits are saved separately." : "Saved. The desktop watchdog picks this up within a minute.")
    } catch (caught) {
      if (next?.enabled !== undefined) setEnabled(config.enabled)
      if (next?.stopOnHigh !== undefined) setStopOnHigh(config.stopOnHigh)
      setError(
        isTeamLockedError(caught)
          ? "Managed by your admin — the team's shared watchdog settings changed since this page loaded."
          : caught instanceof Error
            ? caught.message
            : "save failed",
      )
    } finally {
      setBusy(false)
    }
  }

  async function clearProvider() {
    setError("")
    setSaved("")
    setBusy(true)
    try {
      await api("/api/watchdog/config", { method: "DELETE" })
      await onChanged()
      setSaved("Provider cleared. Only local rules will run when enabled.")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "clear failed")
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfigSection
      icon={<SecurityIcon />}
      title="Watchdog policy"
      description="Monitors model exchanges inside your desktop for prompt injections, secret leaks, and dangerous commands. Rules run always; an LLM provider adds a second opinion. High-severity findings stop the running turn when the toggle below is on."
      status={statusLabel(config)}
    >
      <Stack spacing={1.5}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {shared ? (
          <Alert severity="info">
            Managed by your admin — the team's shared watchdog provider applies
            to everyone.
            {togglesLocked ? " The toggles below are locked too." : ""}
          </Alert>
        ) : null}
        <Stack
          direction="row"
          spacing={2}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
        >
          <Switch
            checked={enabled}
            disabled={busy || togglesLocked}
            onChange={(event) => {
              const next = event.currentTarget.checked
              setEnabled(next)
              void save({ enabled: next })
            }}
          />
          <Typography variant="body2">Watchdog enabled</Typography>
          <Switch
            checked={stopOnHigh}
            disabled={busy || togglesLocked}
            onChange={(event) => {
              const next = event.currentTarget.checked
              setStopOnHigh(next)
              void save({ stopOnHigh: next })
            }}
          />
          <Typography variant="body2">
            Stop the turn on high-severity findings
          </Typography>
        </Stack>
        <Select
          name="watchdog-provider"
          label="Verdict provider (optional)"
          value={provider}
          disabled={busy || shared}
          onSelect={(value: string) => {
            if (value === provider) return
            const restore = value === config.provider
            setProvider(value)
            const nextSpec = specForId(state.providers, value)
            setModel(restore ? config.model : (nextSpec?.defaultModel ?? ""))
            setAccountId(restore ? config.accountId : "")
            setBaseUrl(restore ? config.baseUrl : "")
            setApiKey("")
            setOverride(false)
          }}
        >
          {[
            <option key="none" value="">
              None — rules only
            </option>,
            ...state.providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            )),
          ]}
        </Select>
        {spec ? (
          <>
            <CatalogFields
              spec={spec}
              values={{ accountId, apiKey, baseUrl }}
              onChange={setField}
              disabled={busy || shared}
              lockField={(key) =>
                vaultKey &&
                !override &&
                (supplied(key) ||
                  (key === "accountId" && same && !!config.accountId))
              }
              onOverride={() => setOverride(true)}
              hasSavedSecret={stored}
            />
            <InventoryPicker
              key={provider}
              inventory={inventory}
              label="Model"
              options={spec.models}
              allowCustom={spec.allowCustomModel}
              value={model}
              disabled={busy || shared}
              placeholder="Model id served by the endpoint"
              onChange={setModel}
            />
            {!shared && missing.length > 0 && (
              <small>Required: {missing.join(", ")}</small>
            )}
            <Typography variant="caption" color="textSecondary">
              Only flagged snippets are sent to this provider, redacted first.
              Cloudflare Workers AI and xAI keys can come from the vault (Keys
              tab) instead.
            </Typography>
          </>
        ) : null}
        {shared ? null : (
          <Stack direction="row" spacing={1}>
            <Button
              variant="contained"
              disabled={
                busy ||
                (!shared && (missing.length > 0 || (!!provider && !spec)))
              }
              onClick={() => void save()}
            >
              Save watchdog settings
            </Button>
            {dirty && <Button disabled={busy} onClick={() => {
              setProvider(config.provider)
              setAccountId(config.accountId)
              setBaseUrl(config.baseUrl)
              setModel(config.model)
              setApiKey("")
              setOverride(false)
              setError("")
            }}>Cancel</Button>}
            {config.provider ? (
              <Button
                variant="text"
                color="error"
                disabled={busy || dirty}
                onClick={() => {
                  if (window.confirm("Remove the saved watchdog provider?")) void clearProvider()
                }}
              >
                Remove provider
              </Button>
            ) : null}
          </Stack>
        )}
      </Stack>
    </ConfigSection>
  )
}

function FindingCard({
  finding,
  onChanged,
}: {
  finding: Finding
  onChanged: () => void
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  async function setStatus(status: Finding["status"]) {
    setBusy(true)
    try {
      await api(`/api/watchdog/findings/${encodeURIComponent(finding.id)}`, {
        method: "POST",
        body: JSON.stringify({ status }),
      })
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Box sx={{ p: 1.25, border: 1, borderColor: "divider", borderRadius: 2 }}>
      <Stack spacing={0.75}>
        <Stack
          direction="row"
          spacing={1}
          alignItems="center"
          flexWrap="wrap"
          useFlexGap
        >
          <Chip size="small" color={SEVERITY_COLOR[finding.severity]}>
            {finding.severity}
          </Chip>
          {finding.action === "stopped" ? (
            <Chip size="small" color="error" variant="outlined">
              turn stopped
            </Chip>
          ) : null}
          <Typography variant="body2" sx={{ flex: 1, minWidth: 160 }}>
            {finding.title}
          </Typography>
          <Typography variant="caption" color="textSecondary">
            {formatAgo(finding.lastSeenAt)}
            {finding.hits > 1 ? ` · ${finding.hits}×` : ""}
          </Typography>
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {SOURCE_LABELS[finding.source]} ·{" "}
          {finding.category.replace(/_/g, " ")}
          {finding.sessionId ? " · session open" : ""}
          {finding.verdict ? ` · verdict: ${finding.verdict.label}` : ""}
        </Typography>
        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
          {finding.rules.slice(0, 6).map((rule) => (
            <Chip key={rule} size="small" variant="outlined" label={rule} />
          ))}
        </Stack>
        <Stack direction="row" spacing={1} alignItems="center">
          <Button size="small" variant="text" onClick={() => setOpen(!open)}>
            {open ? "Hide snippet" : "Show snippet"}
          </Button>
          {finding.status === "new" ? (
            <>
              <Button
                size="small"
                variant="text"
                disabled={busy}
                onClick={() => void setStatus("reviewed")}
              >
                Reviewed
              </Button>
              <Button
                size="small"
                variant="text"
                color="error"
                disabled={busy}
                onClick={() => void setStatus("dismissed")}
              >
                Dismiss
              </Button>
            </>
          ) : (
            <Chip size="small" variant="outlined">
              {finding.status}
            </Chip>
          )}
        </Stack>
        <Collapse in={open}>
          <pre
            style={{
              margin: 0,
              padding: 8,
              borderRadius: 8,
              background: "rgba(127,127,127,0.12)",
              fontSize: 12,
              whiteSpace: "pre-wrap",
              wordBreak: "break-word",
              maxHeight: 240,
              overflow: "auto",
            }}
          >
            {finding.excerpt}
            {finding.verdict?.reason
              ? `\n\nverdict (${finding.verdict.model}): ${finding.verdict.reason}`
              : ""}
          </pre>
        </Collapse>
      </Stack>
    </Box>
  )
}

function FindingsSection({
  state,
  onChanged,
}: {
  state: WatchdogState
  onChanged: () => void
}) {
  const [filter, setFilter] = useState<"all" | "new" | Severity>("all")
  const findings = state.findings.filter((finding) => {
    if (filter === "all") return finding.status !== "dismissed"
    if (filter === "new") return finding.status === "new"
    return finding.severity === filter && finding.status !== "dismissed"
  })
  return (
    <ConfigSection
      icon={<SecurityIcon />}
      title="Findings"
      description="Detections from the desktop watchdog. Snippets are redacted before storage."
      status={
        state.unread > 0
          ? { label: `${state.unread} new`, color: "warning" }
          : null
      }
    >
      <Stack spacing={1.5}>
        <Select
          name="watchdog-filter"
          label="Filter"
          value={filter}
          onSelect={(value: string) => setFilter(value as typeof filter)}
        >
          <option value="all">All active</option>
          <option value="new">New only</option>
          <option value="high">High severity</option>
          <option value="medium">Medium severity</option>
          <option value="low">Low severity</option>
        </Select>
        {findings.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            Nothing flagged so far. The watchdog watches every thread, including
            background and scheduled ones.
          </Typography>
        ) : (
          findings.map((finding) => (
            <FindingCard
              key={finding.id}
              finding={finding}
              onChanged={onChanged}
            />
          ))
        )}
      </Stack>
    </ConfigSection>
  )
}

export function Watchdog() {
  const [policy, setPolicy] = useState(false)
  const [state, setState] = useState<WatchdogState | null>(null)
  const [error, setError] = useState("")
  const { subscribe } = useEventStream(true)

  const load = useCallback(async (eventsOnly = false) => {
    try {
      const body = await api<WatchdogState>("/api/watchdog")
      // A live finding must not reset an unsaved policy draft.
      setState((previous) =>
        eventsOnly && previous
          ? { ...previous, findings: body.findings }
          : body,
      )
      setError("")
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "failed to load")
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "security.notice") void load(true)
    })
  }, [subscribe, load])

  if (error && !state) {
    return (
      <ConfigSection icon={<SecurityIcon />} title="Watchdog">
        <Alert severity="error">{error}</Alert>
      </ConfigSection>
    )
  }
  if (!state) {
    return (
      <ConfigSection icon={<SecurityIcon />} title="Watchdog">
        <Typography variant="body2" color="textSecondary">
          Loading watchdog state…
        </Typography>
      </ConfigSection>
    )
  }
  return (
    <>
      <Stack
        direction="row"
        alignItems="center"
        sx={{ gap: 1, flexWrap: "wrap" }}
      >
        <Button
          aria-pressed={!policy}
          variant={policy ? "outlined" : "contained"}
          onClick={() => setPolicy(false)}
        >
          Events · {state.findings.filter((f) => f.status === "new").length} new
        </Button>
        <Button
          aria-pressed={policy}
          variant={policy ? "contained" : "outlined"}
          onClick={() => setPolicy(true)}
        >
          Policy
        </Button>
        <Typography variant="caption">
          Watchdog · {statusLabel(state.config).label}
        </Typography>
      </Stack>
      {error && <Alert severity="error">{error}</Alert>}
      <div hidden={policy}>
        <FindingsSection state={state} onChanged={() => void load(true)} />
      </div>
      <div hidden={!policy}>
        <WatchdogConfigSection
          state={state}
          onChanged={() => load()}
          onPolicy={(patch) =>
            setState(
              (prev) =>
                prev && {
                  ...prev,
                  config: { ...prev.config, ...patch },
                },
            )
          }
        />
      </div>
    </>
  )
}
