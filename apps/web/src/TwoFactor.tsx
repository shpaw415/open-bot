import { useDashboardText, useDashboardTextRef } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import Typography from "@shpaw415/mui-lite/Typography"
import { useCallback, useEffect, useRef, useState } from "react"
import { renderSVG } from "uqr"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { useDirtyFlag } from "./dirty-form"
import { KeyIcon, LockIcon, LockResetIcon } from "./icons"
import Stack from "./stack"
import TextField from "./TextField"
import { browserSupportsWebAuthn, startPasskeyRegistration } from "./webauthn"

type PasskeyRow = {
  id: string
  name: string
  transports: string[]
  backedUp: boolean
  createdAt: number
  lastUsedAt: number | null
}

type Status = {
  enabled: boolean
  totpEnabled: boolean
  totpPending: boolean
  recoveryCodesRemaining: number
  passkeys: PasskeyRow[]
}

type Setup = { secret: string; otpauthUri: string }

function errorText(caught: unknown, fallback: string): string {
  return caught instanceof Error ? caught.message : fallback
}

export function RecoveryCodes({
  codes,
  onDone,
}: {
  codes: string[]
  onDone: () => void
}) {
  const { tr } = useDashboardText()
  const [copied, setCopied] = useState<boolean | null>(null)
  const [saved, setSaved] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  useDirtyFlag(true)
  useEffect(() => heading.current?.focus(), [])
  return (
    <Stack spacing={1}>
      <h3 ref={heading} tabIndex={-1}>
        {tr("Enregistrez vos codes de récupération")}
      </h3>
      <Alert severity="warning">
        {tr("Ces codes ne seront affichés qu’une seule fois. Conservez-les en lieu sûr, hors de cet appareil. Après votre mot de passe, chaque code peut remplacer une seule fois l’application ou la clé d’accès.")}
      </Alert>
      <Box
        Element="pre"
        sx={{
          m: 0,
          p: 1.5,
          border: "1px solid",
          borderColor: "divider",
          borderRadius: 1,
          fontFamily: "monospace",
          fontSize: 14,
          lineHeight: 1.7,
        }}
      >
        {codes.join("\n")}
      </Box>
      {copied === false ? (
        <Alert severity="error">
          {tr("Copie impossible. Sélectionnez les codes et copiez-les manuellement.")}
        </Alert>
      ) : null}
      <label>
        <input
          type="checkbox"
          checked={saved}
          onChange={(event) => setSaved(event.currentTarget.checked)}
        />{" "}
        {tr("J’ai conservé mes codes en lieu sûr.")}
      </label>
      <Stack direction="row" spacing={1} flexWrap="wrap">
        <Button
          size="small"
          variant="outlined"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(codes.join("\n"))
              setCopied(true)
            } catch {
              setCopied(false)
            }
          }}
        >
          {copied ? tr("Copiés") : tr("Copier les codes")}
        </Button>
        <Button
          size="small"
          variant="contained"
          disabled={!saved}
          onClick={onDone}
        >
          {tr("Masquer et terminer")}
        </Button>
      </Stack>
    </Stack>
  )
}

function PasswordField({
  value,
  onChange,
}: {
  value: string
  onChange: (value: string) => void
}) {
  const { tr } = useDashboardText()
  return (
    <TextField
      label={tr("Mot de passe actuel")}
      type="password"
      name="current-password"
      autoComplete="current-password"
      value={value}
      onChange={(event) => onChange(event.currentTarget.value)}
    />
  )
}

export function TwoFactor() {
  const liveText = useDashboardTextRef()
  const { tr } = useDashboardText()
  const [status, setStatus] = useState<Status | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  // Regeneration invalidates the previous codes before the response arrives.
  useDirtyFlag(busy)
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null)

  // TOTP card state
  const [totpPassword, setTotpPassword] = useState("")
  const [setup, setSetup] = useState<Setup | null>(null)
  const [confirmCode, setConfirmCode] = useState("")
  const [disableCode, setDisableCode] = useState("")

  // Passkey card state
  const [passkeyPassword, setPasskeyPassword] = useState("")
  const [passkeyName, setPasskeyName] = useState("")
  const [deleteArmId, setDeleteArmId] = useState<string | null>(null)

  // Recovery card state
  const [recoveryPassword, setRecoveryPassword] = useState("")

  const load = useCallback(async () => {
    try {
      setStatus(await api<Status>("/api/auth/2fa"))
    } catch (caught) {
      setError(
        errorText(caught, liveText.current.tr("état de la double authentification illisible")),
      )
    }
  }, [liveText])

  useEffect(() => {
    void load()
  }, [load])

  async function run(action: () => Promise<void>) {
    setError("")
    setBusy(true)
    try {
      await action()
    } catch (caught) {
      setError(errorText(caught, tr("opération impossible")))
    } finally {
      setBusy(false)
    }
  }

  async function beginTotpSetup() {
    await run(async () => {
      setSetup(
        await api<Setup>("/api/auth/2fa/totp/setup", {
          method: "POST",
          body: JSON.stringify({ password: totpPassword }),
        }),
      )
      setTotpPassword("")
    })
  }

  async function confirmTotp() {
    await run(async () => {
      const result = await api<{ recoveryCodes: string[] }>(
        "/api/auth/2fa/totp/confirm",
        { method: "POST", body: JSON.stringify({ code: confirmCode }) },
      )
      setSetup(null)
      setConfirmCode("")
      setRecoveryCodes(result.recoveryCodes)
      await load()
    })
  }

  async function disableTotp() {
    await run(async () => {
      await api("/api/auth/2fa/totp/disable", {
        method: "POST",
        body: JSON.stringify({ password: totpPassword, code: disableCode }),
      })
      setTotpPassword("")
      setDisableCode("")
      setSetup(null)
      await load()
    })
  }

  async function addPasskey() {
    await run(async () => {
      const { options } = await api<{ options: never }>(
        "/api/auth/2fa/passkey/register/options",
        {
          method: "POST",
          body: JSON.stringify({ password: passkeyPassword }),
        },
      )
      const credential = await startPasskeyRegistration(
        options as Parameters<typeof startPasskeyRegistration>[0],
      )
      const result = await api<{ recoveryCodes?: string[] }>(
        "/api/auth/2fa/passkey/register/verify",
        {
          method: "POST",
          body: JSON.stringify({ name: passkeyName, credential }),
        },
      )
      setPasskeyPassword("")
      setPasskeyName("")
      if (result.recoveryCodes) setRecoveryCodes(result.recoveryCodes)
      await load()
    })
  }

  async function deletePasskey(id: string) {
    await run(async () => {
      await api(`/api/auth/2fa/passkeys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        body: JSON.stringify({ password: passkeyPassword }),
      })
      setPasskeyPassword("")
      setDeleteArmId(null)
      await load()
    })
  }

  async function regenerateRecovery() {
    await run(async () => {
      const result = await api<{ recoveryCodes: string[] }>(
        "/api/auth/2fa/recovery/regenerate",
        {
          method: "POST",
          body: JSON.stringify({ password: recoveryPassword }),
        },
      )
      setRecoveryPassword("")
      setRecoveryCodes(result.recoveryCodes)
      await load()
    })
  }

  if (recoveryCodes) {
    return (
      <RecoveryCodes
        codes={recoveryCodes}
        onDone={() => setRecoveryCodes(null)}
      />
    )
  }

  if (!status) {
    return (
      <Stack spacing={2}>
        {error ? <Alert severity="error">{error}</Alert> : null}
        <Typography variant="body2" color="textSecondary">
          {tr("Chargement…")}
        </Typography>
      </Stack>
    )
  }

  return (
    <Stack spacing={2} data-ob-ui-protected="true">
      {error ? (
        <Alert severity="error" role="alert">
          {error}
        </Alert>
      ) : null}

      <ConfigSection
        icon={<LockIcon />}
        title={<span {...tourTarget('account.totp')}>{tr("Application d’authentification")}</span>}
        description={tr("Un code à six chiffres qui change toutes les 30 secondes (application d’authentification ou gestionnaire de mots de passe), demandé après le mot de passe.")}
        status={
          status.totpEnabled
            ? { label: tr("Activé"), color: "success" }
            : { label: tr("Désactivé") }
        }
      >
        <Stack spacing={1.5} sx={{ mt: 1 }}>
          {status.totpEnabled ? (
            <>
              <Typography variant="body2">
                {tr("Pour désactiver, confirmez avec le mot de passe et un code actuel (ou un code de récupération).")}
              </Typography>
              <PasswordField value={totpPassword} onChange={setTotpPassword} />
              <TextField
                label={tr("Code actuel")}
                name="one-time-code"
                autoComplete="one-time-code"
                value={disableCode}
                onChange={(event) => setDisableCode(event.currentTarget.value)}
              />
              <Box>
                <Button
                  color="error"
                  variant="outlined"
                  disabled={busy || !totpPassword || !disableCode}
                  onClick={() => void disableTotp()}
                >
                  {tr("Désactiver l’application d’authentification")}
                </Button>
              </Box>
            </>
          ) : setup ? (
            <>
              <Typography variant="body2">
                {tr("Scannez ce code QR avec votre application, ou saisissez la clé manuellement, puis entrez le code à six chiffres affiché pour terminer. La confirmation remplace tous les anciens codes de récupération. Enregistrez les nouveaux dès leur affichage.")}
              </Typography>
              {/* uqr renders a self-contained SVG; an <img> data URI keeps
                  it inert (no scripting) without inline HTML. */}
              <Box
                Element="img"
                alt={tr("Code QR de configuration")}
                width={220}
                height={220}
                src={`data:image/svg+xml;utf8,${encodeURIComponent(
                  renderSVG(setup.otpauthUri, { pixelSize: 6, border: 2 }),
                )}`}
                sx={{ bgcolor: "white", p: 1, borderRadius: 1 }}
              />
              <Typography
                variant="body2"
                sx={{ fontFamily: "monospace", wordBreak: "break-all" }}
              >
                {setup.secret}
              </Typography>
              <TextField
                label={tr("Code à six chiffres")}
                name="one-time-code"
                autoComplete="one-time-code"
                inputMode="numeric"
                value={confirmCode}
                onChange={(event) => setConfirmCode(event.currentTarget.value)}
              />
              <Stack direction="row" spacing={1}>
                <Button
                  variant="contained"
                  disabled={busy || confirmCode.trim().length < 6}
                  onClick={() => void confirmTotp()}
                >
                  {tr("Confirmer et activer")}
                </Button>
                <Button
                  variant="text"
                  disabled={busy}
                  onClick={() => {
                    setSetup(null)
                    setConfirmCode("")
                  }}
                >
                  {tr("Annuler")}
                </Button>
              </Stack>
            </>
          ) : (
            <>
              {status.totpPending ? (
                <Alert severity="warning">
                  {tr("Une configuration commencée plus tôt n’a jamais été confirmée. Reprendre génère une nouvelle clé.")}
                </Alert>
              ) : null}
              <PasswordField value={totpPassword} onChange={setTotpPassword} />
              <Box>
                <Button
                  variant="contained"
                  disabled={busy || !totpPassword}
                  onClick={() => void beginTotpSetup()}
                >
                  {status.totpPending
                    ? tr("Reprendre la configuration")
                    : tr("Activer l’application d’authentification")}
                </Button>
              </Box>
            </>
          )}
        </Stack>
      </ConfigSection>

      <ConfigSection
        icon={<KeyIcon />}
        title={<span {...tourTarget('account.passkeys')}>{tr("Clés d’accès (passkeys)")}</span>}
        description={tr("Une clé de sécurité ou la biométrie de cet appareil, demandée après le mot de passe. Une passkey est liée au nom d’hôte de cette adresse : ajoutez-en une par adresse utilisée pour ouvrir ce tableau de bord.")}
        status={
          status.passkeys.length > 0
            ? {
                label: tr("{0} clé{1}", status.passkeys.length, status.passkeys.length > 1 ? "s" : ""),
                color: "success",
              }
            : { label: tr("Aucune") }
        }
      >
        <Stack spacing={1.5} sx={{ mt: 1 }}>
          {status.passkeys.map((passkey) => (
            <Stack
              key={passkey.id}
              direction="row"
              spacing={1}
              alignItems="center"
              sx={{ justifyContent: "space-between" }}
            >
              <Stack spacing={0}>
                <Typography variant="body2">{passkey.name}</Typography>
                <Typography variant="caption" color="textSecondary">
                  {tr("Ajoutée le ")}{new Date(passkey.createdAt).toLocaleDateString(tr.locale)}
                  {passkey.lastUsedAt
                    ? tr(" · dernière utilisation le {0}", new Date(passkey.lastUsedAt).toLocaleDateString(tr.locale))
                    : tr(" · jamais utilisée")}
                  {passkey.backedUp ? tr(" · synchronisée") : ""}
                </Typography>
              </Stack>
              {deleteArmId === passkey.id ? (
                <Button
                  size="small"
                  color="error"
                  variant="contained"
                  disabled={busy || !passkeyPassword}
                  onClick={() => void deletePasskey(passkey.id)}
                >
                  {tr("Confirmer la suppression")}
                </Button>
              ) : (
                <Button
                  size="small"
                  color="error"
                  variant="outlined"
                  disabled={busy}
                  onClick={() => setDeleteArmId(passkey.id)}
                >
                  {tr("Supprimer")}
                </Button>
              )}
            </Stack>
          ))}
          {browserSupportsWebAuthn() ? (
            <>
              <TextField
                label={tr("Nom de la nouvelle clé")}
                name="passkey-name"
                placeholder={tr("Ex. : téléphone, clé de sécurité")}
                value={passkeyName}
                onChange={(event) => setPasskeyName(event.currentTarget.value)}
              />
              <PasswordField
                value={passkeyPassword}
                onChange={setPasskeyPassword}
              />
              <Box>
                <Button
                  variant="contained"
                  disabled={busy || !passkeyPassword}
                  onClick={() => void addPasskey()}
                >
                  {tr("Ajouter une passkey")}
                </Button>
              </Box>
            </>
          ) : (
            <Alert severity="warning">
              {tr("Ce navigateur ne prend pas en charge les passkeys (WebAuthn exige aussi une origine https ou localhost).")}
            </Alert>
          )}
        </Stack>
      </ConfigSection>

      <ConfigSection
        icon={<LockResetIcon />}
        title={<span {...tourTarget('account.recovery')}>{tr("Codes de récupération")}</span>}
        description={tr("Dix codes à usage unique remplacent le second facteur en cas de perte. Si vous perdez tous vos moyens de connexion et vos codes, vous ne pourrez plus accéder au compte.")}
        status={{
          label: status.enabled
            ? tr.fr ? `${status.recoveryCodesRemaining} restant${status.recoveryCodesRemaining > 1 ? "s" : ""}` : `${status.recoveryCodesRemaining} remaining`
            : "—",
          color:
            status.enabled && status.recoveryCodesRemaining === 0
              ? "error"
              : undefined,
        }}
      >
        <Stack spacing={1.5} sx={{ mt: 1 }}>
          {status.enabled ? (
            <>
              {status.recoveryCodesRemaining === 0 ? (
                <Alert severity="error">
                  {tr("Tous les codes de récupération ont été utilisés. Sans vos clés, il n’existe aucun autre moyen de rentrer — régénérez un jeu de codes maintenant.")}
                </Alert>
              ) : null}
              <Alert severity="warning">
                {tr("Régénérer les codes invalide immédiatement tous les anciens. Les nouveaux ne seront affichés qu’une seule fois.")}
              </Alert>
              <PasswordField
                value={recoveryPassword}
                onChange={setRecoveryPassword}
              />
              <Box>
                <Button
                  variant="outlined"
                  disabled={busy || !recoveryPassword}
                  onClick={() => void regenerateRecovery()}
                >
                  {tr("Régénérer les codes de récupération")}
                </Button>
              </Box>
            </>
          ) : (
            <Typography variant="body2" color="textSecondary">
              {tr("Les codes de récupération sont créés automatiquement à l’activation du premier second facteur.")}
            </Typography>
          )}
        </Stack>
      </ConfigSection>
    </Stack>
  )
}
