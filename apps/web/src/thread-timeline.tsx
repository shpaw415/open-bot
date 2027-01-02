import { useDashboardText } from "./dashboard-language"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import { memo, useState } from "react"
import {
  type CouncilReceiptInfo,
  type CouncilReceiptTone,
  parseCouncilReceipt,
} from "./council-receipt"
import {
  BoltIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  ErrorIcon,
  ExtensionIcon,
  WarningIcon,
} from "./icons"
import TextField from "./TextField"
import { THREADS_UI } from "./texts"
import { formatWorkDuration, type TurnWork, type WorkStep } from "./timeline"

export { type CouncilReceiptInfo, type CouncilReceiptTone, parseCouncilReceipt }

export function councilReceipt(text: string, lang: "en" | "fr" = "fr") {
  const parsed = parseCouncilReceipt(text, lang)
  if (!parsed) return null
  const icon =
    parsed.tone === "info" ? (
      <ExtensionIcon width={15} height={15} />
    ) : parsed.tone === "success" ? (
      <CheckCircleIcon width={15} height={15} />
    ) : parsed.tone === "danger" ? (
      <ErrorIcon width={15} height={15} />
    ) : (
      <WarningIcon width={15} height={15} />
    )
  return (
    <div
      className="ob-council-receipt"
      role="note"
      data-warning={parsed.tone === "warning" ? "true" : undefined}
      data-tone={parsed.tone}
    >
      {icon}
      <strong title={parsed.title}>{parsed.title}</strong>
      <span className="ob-council-receipt-sep" aria-hidden="true">
        ·
      </span>
      <span className="ob-council-receipt-label" title={parsed.label}>
        {parsed.label}
      </span>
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
  const { THREADS_UI } = useDashboardText()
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

function queueStrings(lang: "en" | "fr") {
  if (lang === "en") {
    return {
      queuedSection: (count: number) =>
        count === 1 ? "1 queued message" : `${count} queued messages`,
      queued: "Queued",
      editQueued: "Edit queued message",
      saveQueuedEdit: "Save",
      cancelEdit: "Cancel",
      forceSend: "Send now (interrupts current reply)",
      sendNow: "Send now",
      interruptAndSend: "Interrupt and send",
      removeQueued: "Remove from queue",
      queuedShowFewer: "Show fewer",
      queuedShowAll: (count: number) => `Show all ${count} queued messages`,
    }
  }
  return THREADS_UI
}

export function QueueDock({
  items,
  busyId,
  onSendNow,
  interrupting,
  onRemove,
  onSaveEdit,
  lang = "fr",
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
  lang?: "en" | "fr"
}) {
  const [showAll, setShowAll] = useState(false)
  const [editingId, setEditingId] = useState("")
  const [editText, setEditText] = useState("")
  const [editFiles, setEditFiles] = useState<ThreadQueueFileView[]>([])
  if (items.length === 0) return null
  const t = queueStrings(lang)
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
      aria-label={t.queuedSection(items.length)}
    >
      <ol className="ob-queue-list">
        {visible.map((item, position) => {
          const editing = editingId === item.id
          const receipt = !item.files.length && councilReceipt(item.text, lang)
          return (
            <li
              key={item.id}
              className="ob-queue-item"
              aria-label={`${t.queued} ${position + 1}/${items.length}`}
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
                      aria-label={t.editQueued}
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
                      {t.saveQueuedEdit}
                    </Button>
                    <Button size="small" variant="text" onClick={cancelEdit}>
                      {t.cancelEdit}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="small"
                      variant="text"
                      title={interrupting ? t.forceSend : t.sendNow}
                      disabled={busyId !== ""}
                      onClick={() => onSendNow(item.id)}
                      startIcon={<BoltIcon width={14} height={14} />}
                    >
                      {interrupting ? t.interruptAndSend : t.sendNow}
                    </Button>
                    {!receipt && (
                      <IconButton
                        size="small"
                        title={t.editQueued}
                        aria-label={t.editQueued}
                        disabled={busyId !== ""}
                        onClick={() => startEdit(item)}
                      >
                        <EditIcon width={15} height={15} />
                      </IconButton>
                    )}
                    <IconButton
                      size="small"
                      title={t.removeQueued}
                      aria-label={t.removeQueued}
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
            {showAll ? t.queuedShowFewer : t.queuedShowAll(items.length)}
          </Button>
        </div>
      ) : null}
    </section>
  )
}
