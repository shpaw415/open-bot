import {
  useBridge,
  useDraft,
  useLanguage,
  useThread,
  useWindowState,
} from "@open-bot/plugin-react"
import { Button, Form, Page } from "@open-bot/plugin-ui"
import { useEffect, useRef, useState } from "react"
import { strings } from "./strings"

type Note = { id: string; body: string }

export function Notes() {
  const thread = useThread()
  const id = thread?.id ?? ""
  const draft = useDraft(id, { body: "" })
  const t = strings[useLanguage()]
  return (
    <Page title={thread?.title ?? t.threadNone}>
      {id && <Editor key={id} id={id} draft={draft} />}
    </Page>
  )
}

function Editor({
  id,
  draft,
}: {
  id: string
  draft: ReturnType<typeof useDraft<"body">>
}) {
  const host = useBridge()
  const t = strings[useLanguage()]
  const visible = useWindowState()?.visible !== false
  const db = host?.db
  const [notes, setNotes] = useState<Note[]>([])
  const [notice, notify] = useState<string>("")
  const [pending, setPending] = useState(false)
  const submitted = useRef("")
  const current = useRef(draft)
  current.current = draft
  useEffect(() => {
    if (!host || !visible || !db) return
    let seq = 0
    async function refresh() {
      const request = ++seq
      try {
        const rows = await db!.all<Note>(
          "SELECT id,body FROM notes WHERE thread_id = ? ORDER BY updated_at DESC,id",
          [id],
        )
        if (request === seq) setNotes(rows)
      } catch {
        if (request === seq) notify(t.offline)
      }
    }
    const off = db.onChange({ tables: ["notes"] }, refresh)
    const input = host.onInput((event) => {
      if (event.threadId !== id || event.kind === "resource") return
      const text = event.kind === "card" ? event.data.note : event.text
      if (typeof text !== "string" || !text.trim()) {
        notify(t.invalid)
        return
      }
      const { value, edit } = current.current
      edit({
        body:
          !value.body ||
          (event.kind === "card" && value.body === submitted.current)
            ? text
            : value.body + "\n" + text,
      })
      submitted.current = ""
      notify("")
    })
    void refresh()
    return () => {
      seq++
      off()
      input()
    }
  }, [id, host, visible, db, t])
  const body = draft.value.body
  if (!db) return <output>{t.offline}</output>
  const ask = async () => {
    if (!host || pending) return
    const prompt = t.task + "\n" + body
    if (prompt.length > 8000) {
      notify(t.tooLong)
      return
    }
    setPending(true)
    try {
      await host.agent.request(prompt, { resultType: "stock-note" })
      submitted.current = body
      notify(t.sent)
    } catch (e) {
      notify(
        (e as { code?: string }).code === "cancelled" ? t.cancelled : t.check,
      )
    } finally {
      setPending(false)
    }
  }
  return (
    <>
      <Form
        onSubmit={async (event) => {
          event.preventDefault()
          if (pending || !body.trim() || host.context.thread?.id !== id) return
          setPending(true)
          try {
            await db.run(
              "INSERT INTO notes (id,thread_id,body,updated_at) VALUES (?,?,?,?)",
              [crypto.randomUUID(), id, body.trim(), Date.now()],
            )
            draft.resetIfUnchanged()
            notify("")
          } catch {
            notify(t.failed)
          } finally {
            setPending(false)
          }
        }}
      >
        <textarea
          aria-label="Note"
          value={body}
          onChange={(e) => draft.edit({ body: e.target.value })}
        />
        <Button type="submit" disabled={pending || !body.trim()}>
          {t.add}
        </Button>
        {host.supports("agent.request") && (
          <Button disabled={pending || !body.trim()} onClick={() => void ask()}>
            {t.ask}
          </Button>
        )}
      </Form>
      <output>{notice}</output>
      {notes.map((n) => (
        <article key={n.id}>
          {n.body}{" "}
          <Button
            onClick={() =>
              void db
                .run("DELETE FROM notes WHERE id=? AND thread_id=?", [n.id, id])
                .catch(() => notify(t.failed))
            }
          >
            {t.remove}
          </Button>
        </article>
      ))}
    </>
  )
}
