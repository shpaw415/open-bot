import type { Db } from "@open-bot/db"

export type DesktopStage = "queued" | "provisioning" | "prepared"

export type DesktopProgress = {
  db: Db
  read: (
    owner: string,
    generation: string,
  ) => {
    stage: DesktopStage
    validForMs: number
  } | null
}
