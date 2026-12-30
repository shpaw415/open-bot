import { formatAgo } from "./time"
import { providerText } from "./provider-copy"
import { sourceText } from "./translate"
import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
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
import { CatalogFields, providerRequirements, useCredentialLock } from "./ProviderFields"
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

const frenchSources: Record<Finding["source"], string> = {
  prompt: "requête",
  response: "réponse",
  tool_input: "entrée de l’outil",
  tool_output: "sortie de l’outil",
}
const frenchSeverities = { info: "information", low: "faible", medium: "moyenne", high: "élevée" }
const frenchCategories: Record<string, string> = {
  prompt_injection: "injection d’instructions",
  secret_exfiltration: "exfiltration de secrets",
  dangerous_command: "commande dangereuse",
  credential_access: "accès aux identifiants",
  malicious_content: "contenu malveillant",
  other: "autre",
}

function statusLabel(config: WatchdogState["config"], tr = sourceText): {
  label: string
  color?: "success" | "warning" | "error"
} {
  if (!config.enabled) return { label: tr("Off") }
  if (!config.provider) return { label: tr("Rules only") }
  if (config.keySource === null) return { label: tr("No key"), color: "warning" }
  return { label: tr("On"), color: "success" }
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
  const { tr } = useDashboardText()
  const config = state.config
  const [provider, setProvider] = useState(config.provider)
  const [accountId, setAccountId] = useState(config.accountId)
  const [apiKey, setApiKey] = useState("")
  const [model, setModel] = useState(config.model)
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
    vault.setChecked(false)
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
  const { missing, vaultKey, supplied, stored, fromVault } = providerRequirements(
    spec,
    { accountId, apiKey, baseUrl },
    model,
    inventory,
    same && !shared ? config : undefined,
  )
  const vault = useCredentialLock(provider, vaultKey)
  if (spec && !model.trim() && !missing.includes("Model")) missing.push("Model")
  useEffect(() => {
    if (!busy) setSaved("")
  }, [provider, accountId, model, baseUrl, apiKey])

  function setField(key: ProviderFieldKey, value: string) {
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
      setSaved(next ? tr("Policy updated. Provider edits are saved separately.") : tr("Saved. The desktop watchdog picks this up within a minute."))
    } catch (caught) {
      if (next?.enabled !== undefined) setEnabled(config.enabled)
      if (next?.stopOnHigh !== undefined) setStopOnHigh(config.stopOnHigh)
      setError(
        isTeamLockedError(caught)
          ? tr("Managed by your admin — the team's shared watchdog settings changed since this page loaded.")
          : caught instanceof Error
            ? caught.message
            : tr("save failed"),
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
      setSaved(tr("Provider cleared. Only local rules will run when enabled."))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : tr("clear failed"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ConfigSection
      icon={<SecurityIcon />}
      title={tr("Watchdog policy")}
      description={tr("Monitors model exchanges inside your desktop for prompt injections, secret leaks, and dangerous commands. Rules run always; an LLM provider adds a second opinion. High-severity findings stop the running turn when the toggle below is on.")}
      status={statusLabel(config, tr)}
    >
      <div className="ob-provider-form">
        {error ? <Alert severity="error">{error}</Alert> : null}
        {saved ? <Alert severity="success">{saved}</Alert> : null}
        {shared ? (
          <Alert severity="info">
            {tr("Managed by your admin — the team's shared watchdog provider applies to everyone.")}
            {togglesLocked ? tr(" The toggles below are locked too.") : ""}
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
          <Typography variant="body2">{tr("Watchdog enabled")}</Typography>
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
            {tr("Stop the turn on high-severity findings")}
          </Typography>
        </Stack>
        <Select
          name="watchdog-provider"
          label={tr("Verdict provider (optional)")}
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
          }}
        >
          {[
            <option key="none" value="">
              {tr("None — rules only")}
            </option>,
            ...state.providers.map((item) => (
              <option key={item.id} value={item.id}>
                {providerText(item.label, tr)}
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
                fromVault && vault.locked &&
                (supplied(key) ||
                  (key === "accountId" && same && !!config.accountId))
              }
              credentialLock={vaultKey ? vault : undefined}
              hasSavedSecret={stored}
            />
            <InventoryPicker
              key={provider}
              inventory={inventory}
              label={tr("Model")}
              options={spec.models}
              allowCustom={spec.allowCustomModel}
              value={model}
              disabled={busy || shared}
              placeholder={tr("Model id served by the endpoint")}
              onChange={setModel}
            />
            {!shared && missing.length > 0 && (
              <small>{tr("Required: ")}{missing.map((label) => providerText(label, tr)).join(", ")}</small>
            )}
            <Typography variant="caption" color="textSecondary">
              {tr("Only flagged snippets are sent to this provider, redacted first. Cloudflare Workers AI and xAI keys can come from the vault (Keys tab) instead.")}
            </Typography>
          </>
        ) : null}
        {shared ? null : (
          <Stack direction="row" spacing={1} flexWrap="wrap">
            <Button
              variant="contained"
              disabled={
                busy ||
                (!shared && (missing.length > 0 || (!!provider && !spec)))
              }
              onClick={() => void save()}
            >
              {tr("Save watchdog settings")}
            </Button>
            {dirty && <Button disabled={busy} onClick={() => {
              setProvider(config.provider)
              setAccountId(config.accountId)
              setBaseUrl(config.baseUrl)
              setModel(config.model)
              setApiKey("")
              vault.setChecked(false)
              setError("")
            }}>{tr("Cancel")}</Button>}
            {config.provider ? (
              <Button
                variant="text"
                color="error"
                disabled={busy || dirty}
                onClick={() => {
                  if (window.confirm(tr("Remove the saved watchdog provider?"))) void clearProvider()
                }}
              >
                {tr("Remove provider")}
              </Button>
            ) : null}
          </Stack>
        )}
      </div>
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
  const { tr } = useDashboardText()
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
            {tr.base === "fr" ? frenchSeverities[finding.severity] : finding.severity}
          </Chip>
          {finding.action === "stopped" ? (
            <Chip size="small" color="error" variant="outlined">
              {tr("turn stopped")}
            </Chip>
          ) : null}
          <Typography variant="body2" sx={{ flex: 1, minWidth: 160 }}>
            {finding.title}
          </Typography>
          <Typography variant="caption" color="textSecondary">
            {formatAgo(finding.lastSeenAt, Date.now(), tr.base === "fr")}
            {finding.hits > 1 ? ` · ${finding.hits}×` : ""}
          </Typography>
        </Stack>
        <Typography variant="caption" color="textSecondary">
          {(tr.base === "fr" ? frenchSources : SOURCE_LABELS)[finding.source]} ·{" "}
          {tr.base === "fr" && Object.hasOwn(frenchCategories, finding.category) ? frenchCategories[finding.category] : finding.category.replace(/_/g, " ")}
          {finding.sessionId ? tr(" · session open") : ""}
          {finding.verdict ? tr(" · verdict: {0}", finding.verdict.label) : ""}
        </Typography>
        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
          {finding.rules.slice(0, 6).map((rule) => (
            <Chip key={rule} size="small" variant="outlined" label={rule} />
          ))}
        </Stack>
        <Stack direction="row" spacing={1} alignItems="center">
          <Button size="small" variant="text" onClick={() => setOpen(!open)}>
            {open ? tr("Hide snippet") : tr("Show snippet")}
          </Button>
          {finding.status === "new" ? (
            <>
              <Button
                size="small"
                variant="text"
                disabled={busy}
                onClick={() => void setStatus("reviewed")}
              >
                {tr("Reviewed")}
              </Button>
              <Button
                size="small"
                variant="text"
                color="error"
                disabled={busy}
                onClick={() => void setStatus("dismissed")}
              >
                {tr("Dismiss")}
              </Button>
            </>
          ) : (
            <Chip size="small" variant="outlined">
              {tr.base === "fr" ? (finding.status === "reviewed" ? "Examiné" : "Ignoré") : finding.status}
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
              ? tr("\n\nverdict ({0}): {1}", finding.verdict.model, finding.verdict.reason)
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
  const { tr } = useDashboardText()
  const [filter, setFilter] = useState<"all" | "new" | Severity>("all")
  const findings = state.findings.filter((finding) => {
    if (filter === "all") return finding.status !== "dismissed"
    if (filter === "new") return finding.status === "new"
    return finding.severity === filter && finding.status !== "dismissed"
  })
  return (
    <ConfigSection
      icon={<SecurityIcon />}
      title={tr("Findings")}
      description={tr("Detections from the desktop watchdog. Snippets are redacted before storage.")}
      status={
        state.unread > 0
          ? { label: tr("{0} new", state.unread), color: "warning" }
          : null
      }
    >
      <Stack spacing={1.5}>
        <Select
          name="watchdog-filter"
          label={tr("Filter")}
          value={filter}
          onSelect={(value: string) => setFilter(value as typeof filter)}
        >
          <option value="all">{tr("All active")}</option>
          <option value="new">{tr("New only")}</option>
          <option value="high">{tr("High severity")}</option>
          <option value="medium">{tr("Medium severity")}</option>
          <option value="low">{tr("Low severity")}</option>
        </Select>
        {findings.length === 0 ? (
          <Typography variant="body2" color="textSecondary">
            {tr("Nothing flagged so far. The watchdog watches every thread, including background and scheduled ones.")}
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
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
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
      setError(caught instanceof Error ? caught.message : liveText.current.tr("failed to load"))
    }
  }, [liveText])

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
      <ConfigSection icon={<SecurityIcon />} title={tr("Watchdog")}>
        <Alert severity="error">{error}</Alert>
      </ConfigSection>
    )
  }
  if (!state) {
    return (
      <ConfigSection icon={<SecurityIcon />} title={tr("Watchdog")}>
        <Typography variant="body2" color="textSecondary">
          {tr("Loading watchdog state…")}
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
          {tr.base === "fr" ? "Événements" : "Events"} · {tr("{0} new", state.findings.filter((f) => f.status === "new").length)}
        </Button>
        <Button
          aria-pressed={policy}
          variant={policy ? "contained" : "outlined"}
          onClick={() => setPolicy(true)}
        >
          {tr("Policy")}
        </Button>
        <Typography variant="caption">
          {tr("Watchdog · ")}{statusLabel(state.config, tr).label}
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
