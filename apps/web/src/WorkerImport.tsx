import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useState } from "react"
import type {
  WorkerPreview,
  WorkerSource,
} from "../../../packages/plugin-kit/src/worker-pilot"
import Stack from "./stack"

async function read(file: File) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    await file.arrayBuffer(),
  )
}

export function WorkerImport({
  busy,
  t,
  inspect,
  stage,
}: {
  busy: boolean
  t: (en: string, fr: string) => string
  inspect: (source: WorkerSource) => Promise<WorkerPreview | undefined>
  stage: (source: WorkerSource, preview: WorkerPreview) => Promise<void>
}) {
  const [reading, setReading] = useState(false)
  const [error, setError] = useState(false)
  const [checked, setChecked] = useState<{
    source: WorkerSource
    preview: WorkerPreview
  }>()
  const disabled = busy || reading
  async function validate(form: HTMLFormElement) {
    if (disabled) return
    setError(false)
    setReading(true)
    setChecked(undefined)
    try {
      const council = (
        form.elements.namedItem("council") as HTMLInputElement
      ).value.trim()
      const files = Array.from(
        (form.elements.namedItem("release") as HTMLInputElement).files ?? [],
      )
      const source: WorkerSource = { council }
      if (files.length) {
        const manifest = files.find((f) => f.name === "open-bot.plugin.json")
        const entry = files.find((f) => f !== manifest)
        if (
          !manifest ||
          !entry ||
          files.length !== 2 ||
          manifest.size + entry.size > 512 * 1024
        )
          throw Error()
        source.upload = {
          manifest: await read(manifest),
          filename: entry.name,
          source: await read(entry),
        }
      }
      const preview = await inspect(source)
      if (!preview) throw Error()
      setChecked({ source, preview })
    } catch {
      setError(true)
    } finally {
      setReading(false)
    }
  }
  const p = checked?.preview
  return (
    <details>
      <summary>
        {t("Import a reviewed Worker", "Importer un Worker vérifié")}
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void validate(e.currentTarget)
        }}
        onChange={() => {
          setChecked(undefined)
          setError(false)
        }}
      >
        <Stack
          spacing={1}
          sx={{ py: 1, minWidth: 0, overflowWrap: "anywhere" }}
        >
          <Typography variant="body2">
            {t(
              "Select the reviewed manifest and handler together. Leave files empty to read the checkout from a running Linux desktop.",
              "Sélectionnez ensemble le manifeste et le gestionnaire vérifiés. Sans fichiers, le bureau Linux doit être en marche pour lire le projet.",
            )}
          </Typography>
          <label>
            {t("Closed council ID", "Identifiant du conseil clôturé")}{" "}
            <input
              required
              name="council"
              disabled={disabled}
              maxLength={128}
              style={{ width: "100%", boxSizing: "border-box" }}
            />
          </label>
          <label>
            {t("Optional files", "Fichiers facultatifs")}{" "}
            <input
              name="release"
              type="file"
              multiple
              disabled={disabled}
              style={{ maxWidth: "100%" }}
            />
          </label>
          <Button type="submit" disabled={disabled}>
            {t("Check review", "Vérifier la révision")}
          </Button>
          {error && (
            <Alert severity="error">
              {t(
                "Check the council ID, exact files and pending candidates. For a larger project use the desktop checkout.",
                "Vérifiez le conseil, les fichiers exacts et les versions en attente. Pour un projet plus volumineux, utilisez le bureau.",
              )}
            </Alert>
          )}
          {checked && p && (
            <>
              <Typography>
                {p.plugin} · v{p.version} · {p.role}
              </Typography>
              <code>{p.revision}</code>
              <Typography variant="body2">
                {t("Bundle SHA-256", "SHA-256 du paquet")}
              </Typography>
              <code>{p.digest}</code>
              <Button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (
                    window.confirm(
                      t(
                        "Run a private test without grants and stage this exact bundle?",
                        "Exécuter un test privé sans autorisations et préparer cette version exacte ?",
                      ) +
                        "\n" +
                        p.plugin +
                        " · " +
                        p.role +
                        "\n" +
                        p.digest,
                    )
                  ) {
                    setChecked(undefined)
                    void stage(checked.source, p)
                  }
                }}
              >
                {t("Test and stage privately", "Tester et préparer en privé")}
              </Button>
            </>
          )}
        </Stack>
      </form>
    </details>
  )
}
