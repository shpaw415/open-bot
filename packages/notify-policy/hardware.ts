// Hardware notices can reach the same browser through Web Push and a
// dashboard event. Keep identity independent of the delivery path and locale.
export type HardwareNoticeProps = {
  admin?: unknown
  ownerId?: unknown
  owner?: unknown
  title?: unknown
  body?: unknown
  percent?: unknown
}

const french: Readonly<Record<string, string>> = {
  "hardware notice": "alerte matérielle",
  "Desktop disk limit reached": "Limite de disque du bureau atteinte",
  "Desktop disk nearly full": "Disque du bureau presque plein",
  "Free space on the private desktop disk. Writes fail when it fills.":
    "Libérez de l’espace sur le disque privé du bureau. Les écritures échouent lorsque le disque est plein.",
  "Free space on the desktop or ask an administrator to raise the disk reference. Writes are still allowed.":
    "Libérez de l’espace sur le bureau ou demandez à un administrateur de relever la limite indicative. Les écritures restent possibles.",
}

export function hardwareNotice(
  props: HardwareNoticeProps | undefined,
  lang: "en" | "fr",
) {
  const localize = (value: string) =>
    lang === "fr" && Object.hasOwn(french, value) ? french[value]! : value
  const heading =
    typeof props?.title === "string" && props.title.trim()
      ? props.title.trim().slice(0, 120)
      : "hardware notice"
  const body =
    typeof props?.body === "string" ? props.body.trim().slice(0, 500) : ""
  const admin = props?.admin === true
  const owner =
    admin && typeof props?.owner === "string"
      ? props.owner.trim().replace(/\s+/g, " ").slice(0, 254)
      : ""
  const ownerId =
    admin && typeof props?.ownerId === "string"
      ? props.ownerId.slice(0, 128)
      : owner
  const percent = Number(props?.percent)
  const pct = Number.isFinite(percent) ? Math.round(percent) : "x"
  const title = localize(heading) + (owner ? " · " + owner : "")
  return {
    title: pct === "x" ? title : `${title} (${pct}%)`,
    body: localize(body),
    dedupeKey:
      `hardware:${heading}:${pct}` + (admin ? ":admin:" + ownerId : ""),
    href: admin ? "/admin?tab=team" : "/config/hardware",
  }
}
