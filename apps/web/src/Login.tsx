import { useDashboardText } from "./dashboard-language"
import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import Typography from "@shpaw415/mui-lite/Typography"
import { type RefObject, useEffect, useState } from "react"
import AgentOrb from "./AgentOrb"
import TextField from "./TextField"
import "./login.css"
import { ApiHttpError, api, type Me } from "./api"
import { DarkModeIcon, LightModeIcon } from "./icons"
import { OpenBotMark } from "./OpenBotMark"
import Stack from "./stack"
import { Tip } from "./Tip"
import { useThemeMode } from "./theme"
import { browserSupportsWebAuthn, startPasskeyAuthentication } from "./webauthn"

function ThemeToggle() {
  const { tr } = useDashboardText()
  const { mode, toggle } = useThemeMode()
  return (
    <Stack direction="row" justifyContent="flex-end" sx={{ mb: -1 }}>
      <Tip title={mode === "dark" ? tr("Light mode") : tr("Dark mode")}>
        <IconButton
          size="small"
          aria-label={
            mode === "dark" ? tr("Switch to light mode") : tr("Switch to dark mode")
          }
          onClick={toggle}
        >
          {mode === "dark" ? <LightModeIcon /> : <DarkModeIcon />}
        </IconButton>
      </Tip>
    </Stack>
  )
}

// Keep the traveler at the same React position while the forms, second
// factor and finally the setup wizard replace one another in the first slot.
export function LoginFrame({ children, phase, language, traveler, onCenter }: {
  children: React.ReactNode
  phase: "form" | "dashboard" | "centering" | "setup"
  language?: string
  traveler: RefObject<HTMLDivElement | null>
  onCenter: () => void
}) {
  const { tr } = useDashboardText()
  const arriving = phase === "dashboard" || phase === "centering"
  const setup = phase === "setup"
  return (
    <main
      className={setup ? "ob-setup-frame" : arriving ? "ob-login ob-login-arriving" : "ob-login"}
      data-phase={phase}
      inert={arriving}
    >
      {children}
      <aside className={setup ? undefined : "ob-login-welcome"}>
        <div className={setup ? undefined : "ob-login-stage"}>
        {!setup && <div className="ob-login-orbit" aria-hidden="true">
          <svg aria-hidden="true" viewBox="-220 -220 440 440" fill="none" stroke="currentColor">
            <circle r="200" opacity=".23" />
            <circle r="188" pathLength="180" strokeDasharray=".17 .83" strokeWidth="6" opacity=".48" />
            <circle r="162" opacity=".32" />
            <g className="ob-login-dial">
              <circle r="175" pathLength="100" strokeDasharray="17 2 3 20 6 2" strokeWidth="2" />
              <circle r="200" pathLength="100" strokeDasharray="7 43" strokeWidth="3" />
              <circle cy="-200" r="4" fill="white" />
              <circle cy="200" r="4" fill="white" />
            </g>
            <path d="M0 -218 5 -208H-5Z M0 218 5 208H-5Z M-218 0h28 M218 0h-28" />
          </svg>
        </div>}
        <div
          ref={traveler}
          className={setup ? "laya-traveler" : "ob-login-traveler"}
          aria-hidden="true"
          onAnimationEnd={(event) => {
            if (phase === "centering" && event.animationName === "ob-login-center") onCenter()
          }}
        >
          <AgentOrb state="working" size={320} />
        </div>
        {!setup && <p aria-hidden={arriving}>{tr("Bienvenue ")}<span>{tr("dans votre espace de travail")}</span></p>}
          {phase === "dashboard" && (
            <output className="ob-login-hello">
              {language === "en" ? "Glad you’re here!" : "Heureux de vous retrouver !"}
            </output>
          )}
        </div>
      </aside>
    </main>
  )
}

function SignInLayout({ children, action }: {
  children: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="ob-login-entry" data-ob-ui-protected="true">
      <div className="ob-login-dust" aria-hidden="true">
        {Array.from({ length: 48 }, (_, i) => {
          const left = `${(i * 37 + 9) % 101}%`
          return <i key={left} style={{
            left,
            top: `${(i * i * 13 + 17) % 103}%`,
            animationDelay: `${-i * 1.7}s`,
          }} />
        })}
      </div>
      <div className="ob-login-panel">
        <header>
          <OpenBotMark size={28} />
          <strong>open-bot</strong>
          {action}
          <ThemeToggle />
        </header>
        {children}
      </div>
    </div>
  )
}

export function SetCredentials({
  me,
  onSaved,
}: {
  me: Me
  onSaved: (me: Me) => void
}) {
  const { tr } = useDashboardText()
  const [email, setEmail] = useState(me.email)
  const [password, setPassword] = useState("")
  const [confirm, setConfirm] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  async function submit() {
    setError("")
    if (password !== confirm) {
      setError(tr("passwords do not match"))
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
        caught instanceof Error ? caught.message : tr("could not save credentials"),
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <SignInLayout>
      <form
        data-ob-ui-protected="true"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Stack spacing={2}>
          <Stack spacing={0.5}>
            <Typography variant="h5" component="h1">
              {tr("Définir la connexion")}
            </Typography>
            <Typography variant="body2" color="textSecondary">
              {tr("Choisissez l’adresse courriel et le mot de passe à conserver pour votre compte.")}
            </Typography>
          </Stack>
          {error ? <Alert severity="error">{error}</Alert> : null}
          <TextField
            label={tr("Courriel")}
            value={email}
            type="email"
            name="email"
            autoComplete="email"
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
          <TextField
            label={tr("Mot de passe")}
            type="password"
            name="password"
            autoComplete="new-password"
            value={password}
            onChange={(event) => setPassword(event.currentTarget.value)}
          />
          <TextField
            label={tr("Confirmer le mot de passe")}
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
            {busy ? tr("Enregistrement…") : tr("Enregistrer")}
          </Button>
        </Stack>
      </form>
    </SignInLayout>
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
  const { tr } = useDashboardText()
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
        onBack(tr("La vérification a expiré — reconnectez-vous."))
        return
      }
      setError(
        caught instanceof Error ? caught.message : tr("vérification impossible"),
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
    <SignInLayout>
      <form
        data-ob-ui-protected="true"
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
          <Stack spacing={0.5}>
            <Typography variant="h5" component="h1">
              {tr("Vérification en deux étapes")}
            </Typography>
            <Typography variant="body2" color="textSecondary">
              {tr("Entrez le code à six chiffres de votre application d’authentification, ou un code de récupération.")}
              {canPasskey ? tr(" Vous pouvez aussi utiliser votre passkey.") : ""}
            </Typography>
          </Stack>
          {error ? (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          ) : null}
          <TextField
            label={tr("Code de vérification")}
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
            {busy ? tr("Un instant…") : tr("Vérifier")}
          </Button>
          {canPasskey ? (
            <Button
              variant="outlined"
              disabled={busy}
              onClick={() => void signInWithPasskey()}
            >
              {tr("Utiliser une passkey")}
            </Button>
          ) : null}
          <Button variant="text" disabled={busy} onClick={() => onBack("")}>
            {tr("Retour à la connexion")}
          </Button>
        </Stack>
      </form>
    </SignInLayout>
  )
}

export function Login({ onLogin }: { onLogin: (me: Me) => void }) {
  const { tr } = useDashboardText()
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
        caught instanceof Error ? caught.message : tr("connexion impossible"),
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
    <SignInLayout
      action={
        <button
          className="ob-login-mode"
          type="button"
          disabled={busy}
          onClick={() => {
            setMode(mode === "login" ? "register" : "login")
            setError("")
          }}
        >
          {mode === "login" ? tr("Créer un compte") : tr("Se connecter")}
        </button>
      }
    >
      <form
        aria-label={mode === "login" ? tr("Se connecter") : tr("Créer un compte")}
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <Stack spacing={1.5}>
          {error ? (
            <Alert severity="error" role="alert">
              {error}
            </Alert>
          ) : null}
          {insecure ? (
            <Alert severity="error" role="alert">
              {tr("Origine non sécurisée — ce tableau de bord utilise des cookies de session « Secure », donc la connexion ne peut pas tenir ici.")}
              {insecure.canonicalOrigin ? (
                <>
                  {" "}
                  {tr("Ouvrez-le plutôt à")}{" "}
                  <a href={insecure.canonicalOrigin}>
                    {insecure.canonicalOrigin}
                  </a>
                  .
                </>
              ) : (
                tr(" Ouvrez-le en https.")
              )}
            </Alert>
          ) : null}
          <TextField
            label={tr("Courriel")}
            value={email}
            type="email"
            name="email"
            autoComplete="email"
            disabled={insecure !== null}
            onChange={(event) => setEmail(event.currentTarget.value)}
          />
          <TextField
            label={tr("Mot de passe")}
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
              label={tr("Code d’invitation")}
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
              ? tr("Un instant…")
              : mode === "login"
                ? tr("Se connecter")
                : tr("Créer le compte")}
          </Button>
          {mode === "login" ? (
            <Typography variant="caption" color="textSecondary">
              {tr("Mot de passe oublié? Contactez votre administrateur.")}
            </Typography>
          ) : (
            <Typography variant="caption" color="textSecondary">
              {tr("Demandez un code d’invitation à l’administrateur de votre instance.")}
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
              {tr("Première installation (administrateur)")}
            </summary>
            <Typography variant="caption" color="textSecondary" component="div">
              {tr("Sur l’hôte Docker, exécutez ")}<code>docker exec -it open-bot bun scripts/admin-bootstrap.ts</code>{" "}
              {tr("dans un terminal privé. Connectez-vous avec admin@localhost et le mot de passe à usage unique sous 15 minutes, puis changez-le.")}
            </Typography>
          </details>
        </Stack>
      </form>
    </SignInLayout>
  )
}
