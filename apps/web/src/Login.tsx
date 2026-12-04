import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Paper from "@shpaw415/mui-lite/Paper"
import Tabs, { Tab } from "@shpaw415/mui-lite/Tabs"
import TextField from "@shpaw415/mui-lite/TextField"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useState } from "react"
import { ApiHttpError, api, type Me } from "./api"
import { DarkModeIcon, LightModeIcon, LoginIcon, PersonAddIcon } from "./icons"
import Stack from "./stack"
import { Tip } from "./Tip"
import { useThemeMode } from "./theme"
import { browserSupportsWebAuthn, startPasskeyAuthentication } from "./webauthn"

function ThemeToggle() {
  const { mode, toggle } = useThemeMode()
  return (
    <Stack direction="row" justifyContent="flex-end" sx={{ mb: -1 }}>
      <Tip title={mode === "dark" ? "Light mode" : "Dark mode"}>
        <IconButton
          size="small"
          aria-label={
            mode === "dark" ? "Switch to light mode" : "Switch to dark mode"
          }
          onClick={toggle}
        >
          {mode === "dark" ? <LightModeIcon /> : <DarkModeIcon />}
        </IconButton>
      </Tip>
    </Stack>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return (
    <Stack
      alignItems="center"
      justifyContent="center"
      sx={{ minHeight: "100dvh", overflow: "auto", p: 2 }}
    >
      <Paper
        elevation={2}
        sx={{ p: 3, width: "100%", maxWidth: 400, my: "auto" }}
      >
        {children}
      </Paper>
    </Stack>
  )
}

export function SetCredentials({
  me,
  onSaved,
}: {
  me: Me
  onSaved: (me: Me) => void
}) {
  const [email, setEmail] = useState(me.email)
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit() {
    setError("")
    if (password !== confirm) {
      setError("passwords do not match")
      return
    }
    setBusy(true)
    try {
      onSaved(
        await api<Me>("/api/auth/credentials", {
          method: "POST",
          body: JSON.stringify({ email, password }),
        }),
      )
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "could not save credentials",
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Centered>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Stack spacing={2}>
          <ThemeToggle />
          <Stack spacing={0.5}>
            <Typography variant="h5" component="h1">
              Définir la connexion
            </Typography>
            <Typography variant="body2" color="textSecondary">
              Le mot de passe par défaut est encore actif. Choisissez le
              courriel et le mot de passe à conserver.
            </Typography>
          </Stack>
          {error ? <Alert severity="error">{error}</Alert> : null}
          <TextField
            label="Courriel"
            value={email}
            type="email"
            name="email"
            autoComplete="email"
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
          <TextField
            label="Mot de passe"
            type="password"
            name="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
          <TextField
            label="Confirmer le mot de passe"
            type="password"
            name="confirm-password"
            autoComplete="new-password"
            value={confirm}
            onChange={(event) => setConfirm(event.currentTarget.value)}
          />
          <Button
            variant="contained"
            type="submit"
            disabled={busy || !email || !password}
          >
            {busy ? "Enregistrement…" : "Enregistrer"}
          </Button>
        </Stack>
      </form>
    </Centered>
  )
}

type TwoFactorPending = {
  twoFactorRequired: true
  challenge: string
  methods: ("totp" | "passkey")[]
}

function isPending(value: Me | TwoFactorPending): value is TwoFactorPending {
  return (value as TwoFactorPending).twoFactorRequired === true
}

/**
 * Second step of sign-in: the password already checked out and the server
 * holds a 5-minute pending challenge instead of a session. The code field
 * accepts a 6-digit authenticator code or a recovery code; passkey users
 * can answer with their key instead.
 */
function SecondFactorStep({
  pending,
  onLogin,
  onBack,
}: {
  pending: TwoFactorPending
  onLogin: (me: Me) => void
  onBack: (message: string) => void
}) {
  const [code, setCode] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const canPasskey =
    pending.methods.includes("passkey") && browserSupportsWebAuthn()

  async function attempt(action: () => Promise<Me>) {
    setError("")
    setBusy(true)
    try {
      onLogin(await action())
    } catch (caught) {
      if (
        caught instanceof ApiHttpError &&
        caught.body.reason === "challenge_expired"
      ) {
        onBack("La vérification a expiré — reconnectez-vous.")
        return
      }
      setError(
        caught instanceof Error ? caught.message : "vérification impossible",
      )
    } finally {
      setBusy(false)
    }
  }

  async function signInWithPasskey() {
    await attempt(async () => {
      const { options } = await api<{ options: never }>(
        "/api/auth/2fa/passkey/options",
        {
          method: "POST",
          body: JSON.stringify({ challenge: pending.challenge }),
        },
      )
      const credential = await startPasskeyAuthentication(
        options as Parameters<typeof startPasskeyAuthentication>[0],
      )
      return api<Me>("/api/auth/2fa/passkey/verify", {
        method: "POST",
        body: JSON.stringify({ challenge: pending.challenge, credential }),
      })
    })
  }

  return (
    <Centered>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void attempt(() =>
            api<Me>("/api/auth/2fa/verify", {
              method: "POST",
              body: JSON.stringify({ challenge: pending.challenge, code }),
            }),
          )
        }}
      >
        <Stack spacing={2}>
          <ThemeToggle />
          <Stack spacing={0.5}>
            <Typography variant="h5" component="h1">
              Vérification en deux étapes
            </Typography>
            <Typography variant="body2" color="textSecondary">
              Entrez le code à six chiffres de votre application
              d’authentification, ou un code de récupération.
              {canPasskey ? " Vous pouvez aussi utiliser votre passkey." : ""}
            </Typography>
          </Stack>
          {error ? (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          ) : null}
          <TextField
            label="Code de vérification"
            name="one-time-code"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(event) => setCode(event.currentTarget.value)}
          />
          <Button
            variant="contained"
            type="submit"
            disabled={busy || !code.trim()}
          >
            {busy ? "Un instant…" : "Vérifier"}
          </Button>
          {canPasskey ? (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void signInWithPasskey()}
            >
              Utiliser une passkey
            </Button>
          ) : null}
          <Button variant="text" disabled={busy} onClick={() => onBack("")}>
            Retour à la connexion
          </Button>
        </Stack>
      </form>
    </Centered>
  )
}

export function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const [mode, setMode] = useState<"login" | "register">("login")
  // Empty by default: the pre-filled admin/bootstrap credentials read like
  // server setup instructions and blocked password managers.
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [code, setCode] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<TwoFactorPending | null>(null)
  // On an origin where the Secure session cookie cannot stick, credential
  // entry is a dead end — block it before submit instead of after (#105).
  const [insecure, setInsecure] = useState<{
    canonicalOrigin: string | null
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch("/api/auth/config")
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          config: {
            secureOrigin?: boolean
            canonicalOrigin?: string | null
          } | null,
        ) => {
          if (!cancelled && config && config.secureOrigin === false)
            setInsecure({ canonicalOrigin: config.canonicalOrigin ?? null })
        },
      )
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  async function submit() {
    setError("")
    setBusy(true)
    try {
      const result =
        mode === "login"
          ? await api<Me | TwoFactorPending>("/api/auth/login", {
              method: "POST",
              body: JSON.stringify({ email, password }),
            })
          : await api<Me>("/api/auth/register", {
              method: "POST",
              body: JSON.stringify({ email, password, code }),
            })
      if (isPending(result)) {
        setPassword("")
        setPending(result)
        return
      }
      onLogin(result)
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "connexion impossible",
      )
    } finally {
      setBusy(false)
    }
  }

  if (pending) {
    return (
      <SecondFactorStep
        pending={pending}
        onLogin={onLogin}
        onBack={(message) => {
          setPending(null)
          setError(message)
        }}
      />
    )
  }

  return (
    <Centered>
      {/* A real form: Enter submits, password managers fill correctly. */}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Stack spacing={2}>
          <ThemeToggle />
          <Stack spacing={0.5}>
            <img
              src="/logo.png"
              alt=""
              width={58}
              height={58}
              style={{
                marginLeft: "auto",
                marginRight: "auto",
                scale: 2.3,
              }}
            />
            <Typography variant="h5" component="h1">
              open-bot
            </Typography>
            <Typography variant="body2" color="textSecondary">
              Votre assistant pour déléguer des tâches : conversations,
              fichiers, applications et automatisations.
            </Typography>
          </Stack>
          <Tabs
            value={mode}
            onChange={(_event, value) => {
              setMode(String(value) as "login" | "register")
              setError("")
            }}
          >
            <Tab label="Connexion" value="login" icon={<LoginIcon />} />
            <Tab
              label="Créer un compte"
              value="register"
              icon={<PersonAddIcon />}
            />
          </Tabs>
          {error ? (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          ) : null}
          {insecure ? (
            <Alert severity="error" role="alert">
              Origine non sécurisée — ce tableau de bord utilise des cookies de
              session « Secure », donc la connexion ne peut pas tenir ici.
              {insecure.canonicalOrigin ? (
                <>
                  {" "}
                  Ouvrez-le plutôt à{" "}
                  <a href={insecure.canonicalOrigin}>
                    {insecure.canonicalOrigin}
                  </a>
                  .
                </>
              ) : (
                " Ouvrez-le en https."
              )}
            </Alert>
          ) : null}
          <TextField
            label="Courriel"
            value={email}
            type="email"
            name="email"
            autoComplete="email"
            disabled={insecure !== null}
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
          <TextField
            label="Mot de passe"
            value={password}
            type="password"
            name="password"
            autoComplete={
              mode === "login" ? "current-password" : "new-password"
            }
            disabled={insecure !== null}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
          {mode === "register" ? (
            <TextField
              label="Code d’invitation"
              value={code}
              name="invitation"
              onChange={(event) => setCode(event.currentTarget.value)}
            />
          ) : null}
          <Button
            variant="contained"
            type="submit"
            disabled={busy || insecure !== null || !email || !password}
          >
            {busy
              ? "Un instant…"
              : mode === "login"
                ? "Se connecter"
                : "Créer le compte"}
          </Button>
          {mode === "login" ? (
            <Typography variant="caption" color="textSecondary">
              Mot de passe oublié? Contactez l’administrateur de votre instance
              Open-bot.
            </Typography>
          ) : (
            <Typography variant="caption" color="textSecondary">
              Demandez un code d’invitation à l’administrateur de votre
              instance.
            </Typography>
          )}
          <details>
            <summary
              style={{
                cursor: "pointer",
                fontSize: 12,
                color: "var(--ob-muted, #888)",
              }}
            >
              Première installation (administrateur)
            </summary>
            <Typography variant="caption" color="textSecondary" component="div">
              Le compte administrateur initial est admin@localhost; son mot de
              passe figure dans le journal du plan de contrôle et doit être
              changé à la première connexion.
            </Typography>
          </details>
        </Stack>
      </form>
    </Centered>
  )
}
