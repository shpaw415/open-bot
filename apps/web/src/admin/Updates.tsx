import { useDashboardText } from "../dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import { LinearProgress } from "@shpaw415/mui-lite/Progress"
import { useEffect, useId, useState } from "react"
import { api } from "../api"

const path = "/api/admin/updates"
type Status = {
  current: string
  starting: boolean
  latest?: string
  available: boolean
  offline: boolean
  checked: number
  supported: boolean
  verifiedAsset: boolean
  job: null | {
    step: number
    target: string
    state: "running" | "failed" | "done" | "warning"
  }
}

export function Updates() {
  const { tr } = useDashboardText()
  const phases = [
    tr("Downloading and verifying the release"),
    tr("Building the control plane"),
    tr("Building desktop images"),
    tr("Restarting the control plane"),
    tr("Refreshing desktops"),
  ]
  const warningId = useId()
  const [retry, setRetry] = useState(0)
  const [unknown, setUnknown] = useState(false)
  const [data, setData] = useState<Status>()
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const job = data?.job
  const running = job?.state === "running"
  useEffect(() => {
    if (busy || confirm) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      if (!live) return
      let delay = 30000
      try {
        const next = await api<Status>(
          retry ? `${path}?status=${retry}` : path,
          {
            signal: AbortSignal.timeout(12000),
          },
        )
        if (!live) return
        if (!next.current) throw Error()
        if (next.starting) {
          setData(next)
          setError("")
          timer = setTimeout(poll, 1500)
          return
        }
        if (unknown) {
          setUnknown(false)
          setNotice(
            next.job?.state === "running" || next.current === data?.latest
              ? ""
              : tr("No active installation found. Check Docker and the host Compose configuration before retrying."),
          )
        } else if (next.job?.state === "running") setNotice("")
        setData(next)
        setError("")
        if (next.job?.state === "running") delay = 2000
      } catch {
        if (!live) return
        setError(
          running
            ? tr("Reconnecting to the control plane…")
            : tr("Unable to read update status. Retrying automatically."),
        )
        delay = 4000
      }
      timer = setTimeout(poll, delay)
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [busy, confirm, running, retry, unknown, data?.latest])
  const [notice, setNotice] = useState("")
  async function act(install: boolean) {
    setBusy(true)
    setNotice("")
    try {
      if (install) {
        await api(path, {
          method: "POST",
          signal: AbortSignal.timeout(18000),
          headers: { "x-open-bot-update": "confirm" },
          body: JSON.stringify({ target: data?.latest }),
        })
        if (data?.latest)
          setData({
            ...data,
            job: { state: "running", target: data.latest, step: 1 },
          })
      } else
        setData(
          await api<Status>(`${path}?refresh=1`, {
            signal: AbortSignal.timeout(12000),
          }),
        )
    } catch (e) {
      if (install) setUnknown(true)
      else
        setNotice(e instanceof Error ? e.message : tr("Check update status again."))
    } finally {
      setConfirm(false)
      setBusy(false)
    }
  }
  const ready =
    data?.available &&
    !data.offline &&
    data.supported &&
    data.verifiedAsset &&
    !error
  return (
    <section className="ob-release" aria-label={tr("Open-bot updates")}>
      <div aria-live="polite">
        <small>
          {tr("Open-bot · Stable channel")}{data && tr(" · Installed v{0}", data.current)}
        </small>
        <h2>
          {data?.starting
            ? tr("Starting installation…")
            : running
              ? tr("Installing v{0}", job.target)
              : busy
                ? confirm
                  ? tr("Starting update…")
                  : tr("Checking GitHub…")
                : error
                  ? tr("Status unavailable")
                  : !data
                    ? tr("Checking for updates…")
                    : data.offline
                      ? tr("Couldn’t reach GitHub")
                      : !data.latest
                        ? tr("No stable release published yet")
                        : data.available
                          ? tr("Open-bot v{0} is available", data.latest)
                          : tr("Open-bot is up to date")}
        </h2>
      </div>
      {running && (
        <strong aria-live="polite">
          {tr("Step ")}{job.step}{tr(" of 5 · ")}{phases[job.step - 1]}
        </strong>
      )}
      {(running || data?.starting || busy || unknown || (!data && !error)) && (
        <LinearProgress
          aria-label={running ? phases[job.step - 1] : tr("Checking update status")}
          variant="indeterminate"
        />
      )}
      {running && (
        <ol className="ob-release-steps">
          {phases.map((phase, i) => (
            <li
              key={phase}
              aria-current={job.step === i + 1 ? "step" : undefined}
            >
              <span>{i + 1 < job.step ? "✓" : i + 1}</span>
              {phase}
            </li>
          ))}
        </ol>
      )}
      {running && (
        <p>
          {tr("The dashboard reconnects automatically after restart. You can leave this page and return to follow progress.")}
        </p>
      )}
      {error && <output>{error}</output>}
      {unknown && (
        <Alert severity="warning">
          {tr("Installation outcome unknown — checking status…")}
        </Alert>
      )}
      {(error || unknown) && (
        <Button variant="outlined" onClick={() => setRetry((n) => n + 1)}>
          {tr("Check status")}
        </Button>
      )}
      {notice && !running && <Alert severity="error">{notice}</Alert>}
      {job?.state === "failed" && (
        <Alert severity="error">
          {tr("Update to v")}{job.target}{tr(" stopped at step ")}{job.step}:{" "}
          {phases[job.step - 1]}{tr(". Check host disk space, Docker and network access before retrying.")}
        </Alert>
      )}
      {job?.state === "warning" && (
        <Alert severity="warning">
          v{job.target}{tr(" installed. Restart affected desktops from the dashboard.")}
        </Alert>
      )}
      {job?.state === "done" && job.target === data?.current && (
        <Alert severity="success">
          {tr("Update complete. ")}<a href={window.location.href}>{tr("Reload dashboard")}</a>
        </Alert>
      )}
      {data && !data.starting && !running && !unknown && !error && (
        <>
          {confirm ? (
            <Alert severity="warning">
              <span id={warningId} role="alert">
                {tr("Save work first. Installing v{0} briefly disconnects everyone and refreshes idle desktops. Busy desktops are skipped.", data.latest)}
              </span>
            </Alert>
          ) : (
            data.available &&
            !data.offline && (
              <p>
                {!data.supported
                  ? tr("Install from the host using Docker Compose.")
                  : !data.verifiedAsset
                    ? tr("Release archive or checksum missing. Check again later.")
                    : tr("Review the changes before updating this instance.")}
              </p>
            )
          )}
          {data.latest && (
            <div className="ob-release-row">
              <a
                href={`https://github.com/shpaw415/open-bot/releases/tag/v${data.latest}`}
                target="_blank"
                rel="noreferrer"
              >
                {tr("Release notes for v")}{data.latest} ↗
              </a>
              {ready && (
                <div className="ob-release-row">
                  {confirm && (
                    <Button
                      variant="outlined"
                      disabled={busy}
                      onClick={() => setConfirm(false)}
                    >
                      {tr("Cancel")}
                    </Button>
                  )}
                  <Button
                    key="update"
                    aria-describedby={confirm ? warningId : undefined}
                    variant="contained"
                    disabled={busy}
                    onClick={() => (confirm ? act(true) : setConfirm(true))}
                  >
                    {confirm
                      ? tr("Install and restart")
                      : tr("Update to v{0}", data.latest)}
                  </Button>
                </div>
              )}
            </div>
          )}
          {!confirm && (
            <footer className="ob-release-row">
              <small>
                {data.offline ? tr("Last attempt") : tr("Last checked")} ·{" "}
                {new Date(data.checked).toLocaleString(tr.locale)}
              </small>
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => act(false)}
              >
                {tr("Check for updates")}
              </Button>
            </footer>
          )}
        </>
      )}
    </section>
  )
}
