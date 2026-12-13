import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import {
  fetchThreadVikingProject,
  fetchUserVikingProjects,
  setThreadVikingProject,
  type UserVikingProject,
} from "./api"
import Stack from "./stack"

type Props = {
  sessionId: string
  subscribe: (fn: (event: { type?: string }) => void) => () => void
}

export function ThreadProjectPicker({ sessionId, subscribe }: Props) {
  const [shared, setShared] = useState(false)
  const [projects, setProjects] = useState<UserVikingProject[]>([])
  const [selected, setSelected] = useState("")
  const [selectedName, setSelectedName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const reqSeq = useRef(0)

  const loadProjects = useCallback(async () => {
    try {
      const body = await fetchUserVikingProjects()
      setShared(body.shared)
      setProjects(body.projects)
    } catch {
      setShared(false)
      setProjects([])
    }
  }, [])

  const loadBound = useCallback(async () => {
    const seq = ++reqSeq.current
    setError("")
    if (!sessionId) {
      setSelected("")
      setSelectedName("")
      return
    }
    try {
      const body = await fetchThreadVikingProject(sessionId)
      if (seq !== reqSeq.current) return
      setSelected(body.project?.slug ?? "")
      setSelectedName(body.project?.name ?? "")
    } catch {
      if (seq !== reqSeq.current) return
      setSelected("")
      setSelectedName("")
    }
  }, [sessionId])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  useEffect(() => {
    setSelected("")
    setSelectedName("")
    setError("")
    if (shared) void loadBound()
  }, [shared, loadBound])

  useEffect(() => {
    return subscribe((event) => {
      if (event.type === "team.changed") {
        void loadProjects()
        if (sessionId) void loadBound()
      } else if (event.type === "threads.changed" && shared && sessionId) {
        void loadBound()
      }
    })
  }, [subscribe, loadProjects, loadBound, sessionId, shared])

  const activeProjects = projects.filter((p) => !p.archived)
  const selectedProject = projects.find((p) => p.slug === selected) ?? null
  const showArchivedBound =
    Boolean(selected) && (!selectedProject || selectedProject.archived)

  if (!shared || !sessionId || (activeProjects.length === 0 && !selected)) {
    return null
  }

  return (
    <Stack
      direction="row"
      spacing={1}
      alignItems="center"
      flexWrap="wrap"
      sx={{
        px: 1.5,
        pb: 0.5,
        maxWidth: "var(--ob-chat-column)",
        mx: "auto",
        width: "100%",
      }}
    >
      <Typography variant="caption" color="textSecondary">
        Project memory
      </Typography>
      <Select
        name="thread-viking-project"
        label="Project memory"
        value={selected}
        disabled={busy}
        sx={{ width: 220 }}
        onSelect={(slug: string) => {
          const seq = ++reqSeq.current
          const targetSession = sessionId
          setBusy(true)
          setError("")
          void setThreadVikingProject(targetSession, slug || null)
            .then((res) => {
              if (seq !== reqSeq.current) return
              setSelected(res.project?.slug ?? "")
              setSelectedName(res.project?.name ?? "")
            })
            .catch((caught: unknown) => {
              if (seq !== reqSeq.current) return
              setError(
                caught instanceof Error
                  ? caught.message
                  : "Could not update project memory scope",
              )
            })
            .finally(() => {
              if (seq === reqSeq.current) setBusy(false)
            })
        }}
      >
        {[
          <option key="all" value="">
            All accessible projects
          </option>,
          ...(showArchivedBound
            ? [
                <option key={`archived:${selected}`} value={selected}>
                  {`${selectedProject?.name || selectedName || selected} (archived · read-only)`}
                </option>,
              ]
            : []),
          ...activeProjects.map((p) => (
            <option key={p.id} value={p.slug}>
              {`${p.name} (${p.canWrite ? p.role : "read-only"})`}
            </option>
          )),
        ]}
      </Select>
      {error ? (
        <Typography variant="caption" color="error">
          {error}
        </Typography>
      ) : null}
    </Stack>
  )
}
