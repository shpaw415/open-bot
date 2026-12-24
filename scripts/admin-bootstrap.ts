#!/usr/bin/env bun
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  bootstrapEmail,
  issueBootstrap,
} from "../apps/control/src/admin-bootstrap"
import { dataDir } from "../apps/control/src/env"
import { openDatabase } from "../packages/db/src"

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(
    "Use a private interactive terminal to request the initial password.",
  )
  process.exit(1)
}
const path = join(dataDir, "open-bot.sqlite")
if (!existsSync(path)) {
  console.error(
    "Start the control plane before requesting the initial password.",
  )
  process.exit(1)
}
const db = openDatabase(path)
try {
  const password = issueBootstrap(db)
  if (password) {
    process.stdout.write(
      `Sign in as ${bootstrapEmail} within 15 minutes. This password works once.\n${password}\n`,
    )
  } else {
    console.error("Initial sign-in unavailable. Use your existing account.")
    process.exitCode = 1
  }
} finally {
  db.close()
}
