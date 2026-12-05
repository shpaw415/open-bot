import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  activeDialog,
  newDialogRecord,
  observeDialog,
  readDialogRecord,
  writeDialogRecord,
} from "./page-dialogs"

test("dialog records persist only safe metadata and bind to target plus browser epoch", () => {
  const dir = mkdtempSync(join(tmpdir(), "ob-dialog-"))
  const binding = { targetId: "target", browserEpoch: "epoch" }
  try {
    const initial = newDialogRecord(binding)
    const opened = observeDialog(
      initial,
      {
        method: "Page.javascriptDialogOpening",
        params: {
          type: "prompt",
          hasBrowserHandler: true,
          message: "SYNTHETIC-SECRET",
          defaultPrompt: "SYNTHETIC-SECRET",
        },
      },
      10,
    )
    if (!opened) throw new Error("opening event was not recognized")
    writeDialogRecord(dir, opened)
    expect(readFileSync(join(dir, "dialog-target.json"), "utf8")).not.toContain(
      "SYNTHETIC-SECRET",
    )
    expect(readDialogRecord(dir, binding)).toMatchObject({
      state: "open",
      dialog: { type: "prompt" },
    })
    expect(
      readDialogRecord(dir, { ...binding, browserEpoch: "replacement" }),
    ).toBeNull()
    expect(readDialogRecord(dir, { ...binding, targetId: "other" })).toBeNull()
    // No TTL: a long-standing modal remains open until evidence says otherwise.
    expect(activeDialog(initial, readDialogRecord(dir, binding))).toMatchObject(
      { type: "prompt" },
    )
    const closed = observeDialog(
      opened,
      {
        method: "Page.javascriptDialogClosed",
        params: { userInput: "SYNTHETIC-SECRET", result: true },
      },
      20,
    )
    if (!closed) throw new Error("closing event was not recognized")
    writeDialogRecord(dir, closed)
    expect(activeDialog(initial, readDialogRecord(dir, binding))).toBeNull()
    expect(readFileSync(join(dir, "dialog-target.json"), "utf8")).not.toContain(
      "SYNTHETIC-SECRET",
    )
    const reattached = newDialogRecord(binding, opened)
    expect(reattached.state).toBe("unknown")
    expect(reattached.dialog?.type).toBe("prompt")
    expect(activeDialog(initial, reattached)).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
