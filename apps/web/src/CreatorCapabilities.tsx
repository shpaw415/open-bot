import { type ReactNode, useEffect, useId, useMemo, useState } from "react"
import {
  type DraftFacts,
  type DraftLink,
  type DraftView,
  type EffectKey,
  effectKeys,
  featureKeys,
  type PermissionKey,
  permissionKeys,
  type Receiver,
} from "../../../packages/plugin-kit/src/creator-capabilities"
import {
  formatSpecSummary,
  type IntentFormatSpec,
} from "../../../packages/plugin-kit/src/intents"
import AccessibleDialog, {
  DialogActions,
  DialogContent,
  DialogTitle,
} from "./AccessibleDialog"
import {
  effects,
  features,
  formats,
  permissions,
  verbs,
} from "./creator-labels"
import {
  type CreatorContext,
  useDraftHistory,
  useDraftLinks,
  useDraftView,
  useInstalledEvidence,
} from "./creator-state"
import { useDashboardText } from "./dashboard-language"
import {
  AppsIcon,
  ChevronDownIcon,
  DownloadIcon,
  ExtensionIcon,
  RefreshIcon,
  SecurityIcon,
} from "./icons"
import { useInstalledReceivers } from "./plugin-intents"
import "./creator-capabilities.css"

type Language = 0 | 1
type Access = PermissionKey | EffectKey
const accessLabels = { ...permissions, ...effects }

function receiverKey(r: Receiver) {
  const signature = (a: IntentFormatSpec[]) =>
    a.map((s) => [s.format, [...(s.mimeTypes ?? [])].sort()].join(":")).sort()
  return JSON.stringify([r.intent, signature(r.accepts), signature(r.produces)])
}

function intentChanges(before: DraftFacts | null, after: DraftFacts) {
  if (
    !before ||
    before.plugin !== after.plugin ||
    before.partial ||
    after.partial
  )
    return []
  const diff = (side: "incoming" | "outgoing") =>
    (Object.keys(verbs) as Receiver["intent"][]).flatMap((intent) => {
      const value = (f: DraftFacts) =>
        side === "incoming"
          ? f.incoming
              .filter((r) => r.intent === intent)
              .map(receiverKey)
              .sort()
              .join("|")
          : f.outgoing.includes(intent)
      const prior = value(before),
        next = value(after)
      if (prior === next) return []
      const action = !prior ? "add" : !next ? "remove" : "change"
      return [{ side, intent, action } as const]
    })
  return [...diff("incoming"), ...diff("outgoing")]
}

function changes(before: DraftFacts | null, after: DraftFacts) {
  if (!before || before.plugin !== after.plugin) return []
  const prior = { ...before.access, ...before.effects }
  const now = { ...after.access, ...after.effects }
  const result: { key: Access; action: "add" | "remove" | "change" }[] = []
  for (const key of [...permissionKeys, ...effectKeys]) {
    if (
      prior[key] === now[key] &&
      before.revisions[key] === after.revisions[key]
    )
      continue
    result.push({
      key,
      action: !prior[key] ? "add" : !now[key] ? "remove" : "change",
    })
  }
  return result
}

function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="ob-cap-row">
      <span>{label}</span>
      <span>{children}</span>
    </div>
  )
}

function Receivers({ rows, l }: { rows: Receiver[]; l: Language }) {
  rows = [...new Map(rows.map((r) => [receiverKey(r), r])).values()]
  const group = [...new Set(rows.map((r) => r.intent))]
  const human = (specs: IntentFormatSpec[]) =>
    [...new Set(specs.map((s) => formats[s.format][l]))].join(", ")
  return (
    <>
      {group.map((intent) => {
        const matches = rows.filter((r) => r.intent === intent)
        const input = human(matches.flatMap((r) => r.accepts))
        const output = human(matches.flatMap((r) => r.produces))
        return (
          <Row key={intent} label={verbs[intent][l]}>
            {input}
            {output && (
              <>
                {input ? " → " : l ? "Renvoie " : "Returns "}
                {output}
              </>
            )}
          </Row>
        )
      })}
      {rows.length > 0 && (
        <details className="ob-cap-tech">
          <summary>{l ? "Noms techniques" : "Technical names"}</summary>
          {rows.map((r) => (
            <Row key={receiverKey(r)} label={<code>{r.intent}</code>}>
              <code>
                {r.accepts.length > 0 && formatSpecSummary(r.accepts)}
                {r.produces.length > 0 && ` → ${formatSpecSummary(r.produces)}`}
              </code>
            </Row>
          ))}
        </details>
      )}
    </>
  )
}

function Installed({
  ctx,
  id,
  view,
  clear,
  l,
}: {
  ctx: CreatorContext
  id: string
  view: DraftView
  clear: () => void
  l: Language
}) {
  const item = useInstalledEvidence(ctx, id, view, clear)
  const live = useInstalledReceivers(ctx.account, item ?? null, ctx.desktop)
  if (item === null) return null
  return (
    <section>
      <h3>
        <ExtensionIcon />
        {l ? "Copie installée" : "Installed copy"}
        {item && (
          <small>
            v{item.version} ·{" "}
            {item.enabled
              ? l
                ? "Activée"
                : "Enabled"
              : l
                ? "Désactivée"
                : "Disabled"}
          </small>
        )}
      </h3>
      {!item ? (
        <p>{l ? "Autorisations inconnues" : "Authorizations unknown"}</p>
      ) : (
        <>
          {live.length > 0 ? (
            <>
              <p>
                {l
                  ? "Enregistrées dans l’application ouverte"
                  : "Registered in the open app"}
              </p>
              <Receivers rows={live} l={l} />
            </>
          ) : (
            <p>
              {l
                ? "Aucun gestionnaire visible ici."
                : "No live handlers visible here."}
            </p>
          )}
          {item.providers.map((p) => (
            <Row
              key={p.name}
              label={
                <>
                  {l ? "Fournisseur" : "Provider"} · <bdi>{p.name}</bdi>
                </>
              }
            >
              {p.active ? (l ? "Actif" : "Active") : l ? "Inactif" : "Inactive"}
            </Row>
          ))}
          {item.services.map((p) => (
            <Row
              key={p.name}
              label={
                <>
                  Service · <bdi>{p.name}</bdi>
                </>
              }
            >
              {p.active ? (l ? "Actif" : "Active") : l ? "Inactif" : "Inactive"}
            </Row>
          ))}
        </>
      )}
    </section>
  )
}

function rule(key: Access, l: Language) {
  if (key === "voice") return l ? "À chaque session" : "Asks every session"
  if (
    key === "providerAccounts.switch" ||
    key === "chat.insertDraft" ||
    key === "shareCard" ||
    key === "shareText"
  )
    return l ? "À confirmer" : "Requires confirmation"
  if (key.startsWith("ai.") || key === "providers" || key === "imports")
    return l ? "Autorisation distincte" : "Separate approval"
  if (key === "desktopShare")
    return l ? "Onglet autorisé" : "Authorized tab only"
  if (key === "uiControl.act")
    return l
      ? "Confirmation pour les actions externes"
      : "Confirm external actions"
  return l ? "Demandé" : "Requested"
}

function IntentList({ f, l }: { f: DraftFacts; l: Language }) {
  return (
    <>
      <Receivers rows={f.incoming} l={l} />
      {f.outgoing.length > 0 && (
        <Row
          label={l ? "Demande à d’autres applications" : "Asks other apps to"}
        >
          {f.outgoing.map((k) => verbs[k][l]).join(", ")}
        </Row>
      )}
    </>
  )
}

function DraftDetails({
  facts: f,
  delta,
  intentDelta,
  previous,
  l,
}: {
  facts: DraftFacts
  delta: ReturnType<typeof changes>
  intentDelta: ReturnType<typeof intentChanges>
  previous?: Pick<DraftView, "checked" | "facts"> | null
  l: Language
}) {
  const count = new Set(f.incoming.map((r) => r.intent)).size
  const scopes = permissionKeys.filter((k) => f.access[k])
  const extras = effectKeys.filter((k) => f.effects[k])
  const list = featureKeys.filter((k) => f.features[k])
  const actions = {
    add: l ? "Ajout" : "Added",
    remove: l ? "Retrait" : "Removed",
    change: l ? "Modification" : "Changed",
  }
  return (
    <>
      {(delta.length > 0 || intentDelta.length > 0) && (
        <div className="ob-cap-changes">
          {delta.map((d) => (
            <Row key={d.key} label={actions[d.action]}>
              {accessLabels[d.key][l]}
            </Row>
          ))}
          {intentDelta.map((d) => (
            <Row key={d.side + d.intent} label={actions[d.action]}>
              {d.side === "incoming"
                ? l
                  ? "Réception"
                  : "Receives"
                : l
                  ? "Demande"
                  : "Requests"}{" "}
              · {verbs[d.intent][l]}
            </Row>
          ))}
        </div>
      )}
      <section>
        <h3>
          <DownloadIcon />
          {l ? "Intentions reçues" : "Incoming intents"} <b>{count || "–"}</b>
          <small>{l ? "Dans le code" : "Found in code"}</small>
        </h3>
        {f.partial && (
          <p className="ob-cap-alert">
            {l
              ? "Résultat partiel. Certaines déclarations sont dynamiques ou illisibles."
              : "Partial results. Some declarations are dynamic or unreadable."}
          </p>
        )}
        {!count && !f.partial && (
          <p>
            {l
              ? "Aucun gestionnaire direct trouvé."
              : "No direct handlers found."}
          </p>
        )}
        <IntentList f={f} l={l} />
        {f.partial &&
          previous &&
          !!(
            previous.facts.incoming.length || previous.facts.outgoing.length
          ) && (
            <div className="ob-cap-history">
              <h4>
                {l
                  ? "Dernière analyse complète des intentions"
                  : "Last complete intent scan"}{" "}
                ·{" "}
                {new Date(previous.checked).toLocaleTimeString(l ? "fr" : "en")}
              </h4>
              <IntentList f={previous.facts} l={l} />
            </div>
          )}
        <p>
          {l
            ? "Les intentions actives peuvent varier dans l’application ouverte."
            : "The open app may register different intents."}
        </p>
      </section>
      <section>
        <h3>
          <SecurityIcon />
          {l ? "Accès et autorisations" : "Access & approvals"}{" "}
          <b>{scopes.length}</b>
        </h3>
        {!scopes.length && (
          <p>
            {l
              ? "Aucune permission explicite demandée."
              : "No explicit permissions requested."}
          </p>
        )}
        {scopes.map((k) => (
          <Row
            key={k}
            label={
              <>
                {permissions[k][l]}
                {(f.access[k] ?? 0) > 1 && ` × ${f.access[k]}`}
              </>
            }
          >
            {rule(k, l)}
          </Row>
        ))}
        {scopes.some((k) =>
          ["chat.dictate", "chat.autoRead", "chat.readMessage"].includes(k),
        ) && (
          <p>
            {l
              ? "Le service vocal peut recevoir l’audio ou le texte et facturer son utilisation."
              : "Your speech provider may process audio or text and charge for usage."}
          </p>
        )}
        {extras.length > 0 && (
          <>
            <h4>{l ? "Autres effets déclarés" : "Other declared effects"}</h4>
            {extras.map((k) => (
              <Row key={k} label={effects[k][l]}>
                {["imports", "providers", "shareCard", "shareText"].includes(k)
                  ? rule(k, l)
                  : f.effects[k]}
              </Row>
            ))}
          </>
        )}
      </section>
      {list.length > 0 && (
        <details className="ob-cap-features">
          <summary>
            <AppsIcon />
            {l ? "Fonctions et configuration" : "Features & setup"}
            <ChevronDownIcon />
          </summary>
          {list.map((k) => (
            <Row key={k} label={features[k][l]}>
              {f.features[k]}
            </Row>
          ))}
        </details>
      )}
    </>
  )
}

function DraftButton({
  ctx,
  drafts,
  link,
  select,
  visible,
  open,
  setOpen,
}: {
  ctx: CreatorContext
  drafts: DraftLink[]
  link: DraftLink
  select: (id: string) => void
  visible: boolean
  open: boolean
  setOpen: (v: boolean) => void
}) {
  const { tr } = useDashboardText()
  const l = tr.fr ? 1 : 0
  const title = useId()
  const { view, state, refresh, clear } = useDraftView(ctx, link, visible)
  const { prior, acknowledge } = useDraftHistory(drafts, link.id, view, state)
  const facts = view?.facts
  const ready = state === "ready" && !!view
  const delta = facts ? changes(prior?.access ?? null, facts) : []
  const count = facts ? new Set(facts.incoming.map((r) => r.intent)).size : 0
  const access = facts ? Object.keys(facts.access).length : 0
  const intents = count
    ? l
      ? `${count} intention${count > 1 ? "s" : ""}`
      : `${count} intent${count === 1 ? "" : "s"} found`
    : l
      ? "Aucun gestionnaire direct"
      : "No direct handlers found"
  const counts = `${intents} · ${access} permission${access === 1 || (l && !access) ? "" : "s"}`
  const status =
    state === "relink"
      ? l
        ? "À reconnecter"
        : "Link unavailable"
      : state === "loading"
        ? l
          ? "Actualisation…"
          : "Refreshing…"
        : state === "broken"
          ? l
            ? "Brouillon incomplet"
            : "Incomplete draft"
          : !ready
            ? l
              ? "Indisponible"
              : "Unavailable"
            : delta.length
              ? l
                ? "Accès modifié"
                : "Access changed"
              : facts?.partial
                ? l
                  ? "Résultat partiel"
                  : "Partial results"
                : counts
  const close = () => {
    acknowledge()
    setOpen(false)
  }
  const identity =
    drafts.length > 1
      ? l
        ? `${drafts.length} brouillons`
        : `${drafts.length} drafts`
      : `${link.slug} · ${l ? "Brouillon" : "Draft"}`
  return (
    <>
      <button
        type="button"
        className="ob-cap-trigger"
        data-ob-ui-protected="true"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true)
          refresh()
        }}
      >
        <ExtensionIcon />
        <bdi>{identity}</bdi>
        <strong>{l ? "Capacités" : "Capabilities"}</strong>
        <span
          className={
            delta.length && ready
              ? "ob-cap-alert"
              : !ready || facts?.partial
                ? ""
                : "ob-cap-counts"
          }
        >
          {status}
        </span>
        <ChevronDownIcon />
      </button>
      <AccessibleDialog
        open={open}
        onClose={close}
        uiProtected
        aria-labelledby={title}
        slotProps={{
          paper: {
            style: {
              width: "520px",
              maxWidth: "calc(100vw - 20px)",
              maxHeight: "calc(100dvh - 24px)",
              margin: 0,
              overflowWrap: "anywhere",
              background: "var(--ob-surface)",
              color: "var(--ob-text)",
            },
          },
        }}
      >
        <DialogTitle id={title}>
          {l ? "Capacités" : "Capabilities"} ·{" "}
          <bdi>{facts?.plugin ?? link.slug}</bdi>
        </DialogTitle>
        <DialogContent>
          <div className="ob-cap-sheet">
            {drafts.length > 1 && (
              <label>
                {l ? "Brouillon" : "Draft"}{" "}
                <select
                  value={link.id}
                  onChange={(e) => select(e.target.value)}
                >
                  {drafts.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.slug}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <output className="ob-cap-note">
              {ready ? (l ? "Brouillon" : "Draft") : status}
              {ready && !!delta.length && ` · ${status}`}
              {view &&
                " · " +
                  (ready
                    ? l
                      ? "Vérifié à "
                      : "Checked "
                    : l
                      ? "Dernière lecture à "
                      : "Last read ") +
                  new Date(view.checked).toLocaleTimeString(tr.locale)}
            </output>
            {state === "relink" && (
              <p>
                {l
                  ? "Reliez le projet depuis la discussion de création."
                  : "Reconnect the project from the creation chat."}
              </p>
            )}
            {facts && (
              <DraftDetails
                facts={facts}
                delta={ready ? delta : []}
                intentDelta={
                  ready ? intentChanges(prior?.intents ?? null, facts) : []
                }
                previous={prior?.complete}
                l={l}
              />
            )}
            {open && ready && (
              <Installed
                ctx={ctx}
                id={link.id}
                view={view}
                clear={clear}
                l={l}
              />
            )}
          </div>
        </DialogContent>
        <DialogActions>
          <button
            className="ob-cap-action"
            type="button"
            disabled={!ctx.live || state === "loading"}
            onClick={refresh}
          >
            <RefreshIcon />
            {l ? "Actualiser" : "Refresh"}
          </button>
          <button className="ob-cap-action" type="button" onClick={close}>
            {l ? "Fermer" : "Close"}
          </button>
        </DialogActions>
      </AccessibleDialog>
    </>
  )
}

export function CreatorCapabilities({
  account,
  session,
  live,
  reconnects,
  subscribe,
  desktop,
}: CreatorContext) {
  // Unrelated workspace renders must not restart inspection. Reconnection
  // always gets a fresh context, even when React batches the offline state.
  const ctx = useMemo(
    () => ({ account, session, live, reconnects, subscribe, desktop }),
    [account, session, live, reconnects, subscribe, desktop],
  )
  const { drafts, visible } = useDraftLinks(ctx)
  const [chosen, select] = useState("")
  const [open, setOpen] = useState(false)
  const link = drafts.find((d) => d.id === chosen) ?? drafts[0]
  useEffect(() => {
    if (chosen && chosen !== link?.id) setOpen(false)
    select(link?.id ?? "")
  }, [link?.id, chosen])
  if (!link) return null
  return (
    <DraftButton
      ctx={ctx}
      drafts={drafts}
      link={link}
      select={select}
      open={open && chosen === link.id}
      setOpen={setOpen}
      visible={visible}
    />
  )
}
