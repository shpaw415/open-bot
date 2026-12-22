import type { DbValue } from "@open-bot/plugin-kit/sdk"
import { useCallback, useEffect, useRef, useState } from "react"
import { useBridge, useCapabilities, useWindowState } from "./index"
import { schema } from "./schema"

export interface Table<Row> {
  name: string
  columns: readonly (keyof Row & string)[]
  key: keyof Row & string
}
function quote(name: string) {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))
    throw new Error("Invalid SQL identifier")
  return '"' + name + '"'
}

/** Pass a stable module-level descriptor generated from dashboard.database. */
export function useDatabase<Row extends Record<string, DbValue>>(
  table: Table<Row>,
) {
  const declaration = schema[table.name]
  if (
    !declaration ||
    declaration.keys.length !== 1 ||
    declaration.keys[0] !== table.key ||
    table.columns.length !== declaration.columns.length ||
    !declaration.columns.every((c) =>
      table.columns.includes(c as keyof Row & string),
    )
  )
    throw Error(
      "Table descriptor does not match dashboard.database: " + table.name,
    )
  const host = useBridge()
  const { status } = useCapabilities()
  const visible = useWindowState()?.visible !== false
  const db = host?.supports("db.all") ? host.db : undefined
  const [rows, setRows] = useState<Row[]>()
  const [error, setError] = useState<unknown>()
  const [pending, setPending] = useState(false)
  const writing = useRef(false)
  const seq = useRef(0)
  const name = quote(table.name)
  const cols = table.columns.map(quote).join(",")
  const refresh = useCallback(async () => {
    if (!db || !visible) return
    const request = ++seq.current
    try {
      const result = await db.all<Row>(`SELECT ${cols} FROM ${name}`)
      if (request === seq.current) {
        setRows(result)
        setError(undefined)
      }
    } catch (e) {
      if (request === seq.current) setError(e)
    }
  }, [db, visible, name, cols])
  // biome-ignore lint/correctness/useExhaustiveDependencies: clear cached rows on a descriptor or bridge switch
  useEffect(() => {
    setRows(undefined)
    setError(undefined)
  }, [db, name, cols])
  useEffect(() => {
    if (!db || !visible) return
    const off = host?.supports("db.onChange")
      ? db.onChange({ tables: [table.name] }, refresh)
      : undefined
    void refresh()
    return () => {
      ++seq.current
      off?.()
    }
  }, [host, db, visible, table.name, refresh])
  const mounted = useRef(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: writes belong to one table and bridge
  useEffect(() => {
    setPending(false)
    writing.current = false
    return () => {
      mounted.current++
    }
  }, [db, name])
  async function write(sql: string, values: DbValue[]) {
    if (!db || !host?.supports("db.run") || !visible || writing.current)
      return false
    writing.current = true
    const current = mounted.current
    const lastRead = seq.current
    setPending(true)
    try {
      await db.run(sql, values)
      if (mounted.current !== current) return false
      if (seq.current === lastRead) await refresh()
      return mounted.current === current
    } catch (e) {
      if (mounted.current === current) setError(e)
      return false
    } finally {
      if (mounted.current === current) {
        writing.current = false
        setPending(false)
      }
    }
  }
  const key = quote(table.key)
  if (!table.columns.includes(table.key)) throw new Error("Missing table key")
  const fields = table.columns.filter((c) => c !== table.key)
  return {
    rows,
    error,
    pending,
    refresh,
    unavailable: !db && status !== "pending",
    writable: !!db && visible && !!host?.supports("db.run"),
    create: (row: Row) =>
      write(
        `INSERT INTO ${name} (${cols}) VALUES (${table.columns.map(() => "?").join(",")})`,
        table.columns.map((c) => row[c]!),
      ),
    update: (row: Row) =>
      !fields.length
        ? Promise.resolve(false)
        : write(
            `UPDATE ${name} SET ${fields.map((c) => quote(c) + "=?").join(",")} WHERE ${key}=?`,
            [...fields.map((c) => row[c]!), row[table.key]!],
          ),
    remove: (id: Row[typeof table.key]) =>
      write(`DELETE FROM ${name} WHERE ${key}=?`, [id]),
  }
}
