import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { memo, useState } from "react"
import {
  BoltIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
} from "./icons"
import TextField from "./TextField"
import { THREADS_UI } from "./texts"
import { formatWorkDuration, type TurnWork, type WorkStep } from "./timeline"

// Automatic council prompts use the user role. Match the generated wording
// as well as the header so a mention or quoted example stays readable.
export function councilReceipt(text: string, lang: "en" | "fr" = "fr") {
  const body = text
    .trimStart()
    .replace(
      /^(?:\[(?:late wake|stale snapshot)\] This wake was emitted at [^\n]+\n\n){1,2}/,
      "",
    )
  const match =
    /^\[council: ([a-z0-9-]+)\] All (\d+) members? finished their work\./.exec(
      body,
    )
  if (
    !match ||
    !/This is an automatic wake-up, not a user reply|Automatic plugin review wake, not a user reply/.test(
      body,
    )
  )
    return null
  const [, name, count] = match
  const warning = text.includes("[stale snapshot]")
    ? lang === "en"
      ? "Membership changed"
      : "Composition modifiée"
    : body.includes("Possibly stopped mid-work")
      ? lang === "en"
        ? "Results to review"
        : "Résultats à vérifier"
      : null
  const doneLabel =
    lang === "en"
      ? count === "1"
        ? "1 member finished"
        : `${count} members finished`
      : count === "1"
        ? "1 membre a terminé"
        : `${count} membres ont terminé`
  return (
    <div
      className="ob-council-receipt"
      data-warning={warning ? "true" : undefined}
    >
      {warning ? (
        <b aria-hidden="true">!</b>
      ) : (
        <CheckCircleIcon width={15} height={15} />
      )}
      <strong title={name}>{name}</strong>
      <span>· {warning ?? doneLabel}</span>
    </div>
  )
}

// Presentational rows of the derived thread timeline (see timeline.ts):
// the per-turn work summary line and the persisted queue dock that sits
// at the end of the log, above the composer, T3-style — dashed and
// unfilled so a not-yet-sent message never reads as a sent one.

export type ThreadQueueFileView = {
  id: string
  name: string
  mime: string
  url: string
}

export type ThreadQueueItemView = {
  id: string
  sessionId: string
  text: string
  files: ThreadQueueFileView[]
  createdAt: number
}

export function currentWorkStep(work: TurnWork): WorkStep | null {
  if (!work.running || work.steps.length === 0) return null
  for (let i = work.steps.length - 1; i >= 0; i--) {
    const step = work.steps[i]
    if (step && (step.status === "running" || step.status === "pending")) {
      return step
    }
  }
  return work.steps[work.steps.length - 1] ?? null
}

export const WorkLine = memo(function WorkLine({
  work,
  lang = "fr",
}: {
  work: TurnWork
  lang?: "en" | "fr"
}) {
  const [open, setOpen] = useState(false)
  const duration = formatWorkDuration(work.durationMs)
  const currentStep = currentWorkStep(work)
  const currentTitle =
    currentStep && currentStep.title && currentStep.title !== currentStep.tool
      ? currentStep.title
      : ""
  const label =
    lang === "en"
      ? work.running
        ? `Working · ${work.steps.length} ${work.steps.length === 1 ? "step" : "steps"}`
        : duration
          ? `Worked ${duration} · ${work.steps.length} ${work.steps.length === 1 ? "step" : "steps"}`
          : `Worked · ${work.steps.length} ${work.steps.length === 1 ? "step" : "steps"}`
      : work.running
        ? THREADS_UI.workingSteps(work.steps.length)
        : THREADS_UI.workedFor(duration, work.steps.length)
  return (
    <div className="ob-work">
      {currentStep ? (
        <div
          className="ob-work-current"
          role="status"
          title={
            currentTitle
              ? `${currentStep.tool} · ${currentTitle}`
              : currentStep.tool
          }
        >
          <span className="ob-work-dot" />
          <span className="ob-work-tool">{currentStep.tool}</span>
          {currentTitle ? (
            <span className="ob-work-title">{currentTitle}</span>
          ) : null}
        </div>
      ) : null}
      <button
        type="button"
        className="ob-work-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? (
          <ChevronDownIcon width={14} height={14} />
        ) : (
          <ChevronRightIcon width={14} height={14} />
        )}
        {!currentStep && work.running ? <span className="ob-work-dot" /> : null}
        <span>{label}</span>
      </button>
      {open ? (
        <ol className="ob-work-steps">
          {work.steps.map((step, index) => (
            <li key={`${index}-${step.tool}-${step.title}`}>
              <span className="ob-work-tool">{step.tool}</span>
              <span className="ob-work-title">{step.title}</span>
              {step.status && step.status !== "completed" ? (
                <span className="ob-work-status">{step.status}</span>
              ) : null}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
})

const QUEUE_VISIBLE_ROWS = 3

export function QueueDock({
  items,
  busyId,
  onSendNow,
  interrupting,
  onRemove,
  onSaveEdit,
}: {
  items: ThreadQueueItemView[]
  busyId: string
  onSendNow: (id: string) => void
  interrupting?: boolean
  onRemove: (id: string) => void
  onSaveEdit: (
    item: ThreadQueueItemView,
    text: string,
    files: ThreadQueueFileView[],
  ) => Promise<boolean>
}) {
  const [showAll, setShowAll] = useState(false)
  const [editingId, setEditingId] = useState("")
  const [editText, setEditText] = useState("")
  const [editFiles, setEditFiles] = useState<ThreadQueueFileView[]>([])
  if (items.length === 0) return null
  const collapsible = items.length > QUEUE_VISIBLE_ROWS
  const visible =
    collapsible && !showAll ? items.slice(0, QUEUE_VISIBLE_ROWS - 1) : items

  const startEdit = (item: ThreadQueueItemView) => {
    setEditingId(item.id)
    setEditText(item.text)
    setEditFiles(item.files)
    setShowAll(true)
  }
  const cancelEdit = () => {
    setEditingId("")
    setEditText("")
    setEditFiles([])
  }
  const saveEdit = async (item: ThreadQueueItemView) => {
    if (await onSaveEdit(item, editText, editFiles)) cancelEdit()
  }

  return (
    <section
      className="ob-queue"
      aria-label={THREADS_UI.queuedSection(items.length)}
    >
      <ol className="ob-queue-list">
        {visible.map((item, position) => {
          const editing = editingId === item.id
          const receipt = !item.files.length && councilReceipt(item.text)
          return (
            <li
              key={item.id}
              className="ob-queue-item"
              aria-label={`${THREADS_UI.queued} ${position + 1}/${items.length}`}
            >
              <div
                className={`ob-queue-card${editing ? " ob-queue-card-editing" : ""}`}
              >
                {editing ? (
                  <>
                    <TextField
                      multiline
                      value={editText}
                      sx={{ width: "100%" }}
                      aria-label={THREADS_UI.editQueued}
                      onChange={(event) =>
                        setEditText(event.currentTarget.value)
                      }
                    />
                    {editFiles.length > 0 ? (
                      <span className="ob-queue-files">
                        {editFiles.map((file) => (
                          <span key={file.id} className="ob-queue-file">
                            {file.name}
                            <IconButton
                              size="small"
                              aria-label={file.name}
                              onClick={() =>
                                setEditFiles((prev) =>
                                  prev.filter((row) => row.id !== file.id),
                                )
                              }
                            >
                              <CloseIcon width={12} height={12} />
                            </IconButton>
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </>
                ) : (
                  <>
                    {item.files.length > 0 ? (
                      <span className="ob-queue-files">
                        {item.files.map((file) =>
                          file.mime.startsWith("image/") &&
                          file.url.startsWith("data:image/") ? (
                            <img
                              key={file.id}
                              className="ob-queue-thumb"
                              src={file.url}
                              alt={file.name}
                            />
                          ) : (
                            <span key={file.id} className="ob-queue-file">
                              {file.name}
                            </span>
                          ),
                        )}
                      </span>
                    ) : null}
                    {receipt ||
                      (item.text.trim() ? (
                        <p className="ob-queue-text">{item.text}</p>
                      ) : null)}
                  </>
                )}
              </div>
              <div className="ob-queue-actions">
                {editing ? (
                  <>
                    <Button
                      size="small"
                      variant="text"
                      disabled={
                        busyId !== "" ||
                        (!editText.trim() && editFiles.length === 0)
                      }
                      onClick={() => void saveEdit(item)}
                    >
                      {THREADS_UI.saveQueuedEdit}
                    </Button>
                    <Button size="small" variant="text" onClick={cancelEdit}>
                      {THREADS_UI.cancelEdit}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="small"
                      variant="text"
                      title={interrupting ? THREADS_UI.forceSend : THREADS_UI.sendNow}
                      disabled={busyId !== ""}
                      onClick={() => onSendNow(item.id)}
                      startIcon={<BoltIcon width={14} height={14} />}
                    >
                      {interrupting ? "Interrompre et envoyer" : THREADS_UI.sendNow}
                    </Button>
                    {!receipt && (
                      <IconButton
                        size="small"
                        title={THREADS_UI.editQueued}
                        aria-label={THREADS_UI.editQueued}
                        disabled={busyId !== ""}
                        onClick={() => startEdit(item)}
                      >
                        <EditIcon width={15} height={15} />
                      </IconButton>
                    )}
                    <IconButton
                      size="small"
                      title={THREADS_UI.removeQueued}
                      aria-label={THREADS_UI.removeQueued}
                      disabled={busyId !== ""}
                      onClick={() => onRemove(item.id)}
                    >
                      <CloseIcon width={15} height={15} />
                    </IconButton>
                  </>
                )}
              </div>
            </li>
          )
        })}
      </ol>
      {collapsible ? (
        <div className="ob-queue-more">
          <Button
            size="small"
            variant="text"
            aria-expanded={showAll}
            onClick={() => setShowAll((value) => !value)}
            endIcon={
              <ChevronDownIcon
                width={14}
                height={14}
                className={showAll ? "ob-queue-chevron-up" : undefined}
              />
            }
          >
            {showAll
              ? THREADS_UI.queuedShowFewer
              : THREADS_UI.queuedShowAll(items.length)}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
