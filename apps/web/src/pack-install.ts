import type { InstalledPluginInfo } from "./plugin-ui"

export type PackInstallCopy = {
  // The chip on the row's status
  chip: { label: string; title: string; color: "secondary" | "warning" }
  // Why a control is not this account's to use; null leaves it as it is.
  switchTitle: string | null
  updateTitle: string | null
  removeTitle: string | null
}

// What the Plugins tab says about an install that came from a team pack, read
// off `GET /api/plugins/installed`. `managed`: a pack provides it now, and
// every change to it is the pack's to make. `packReleased`: the pack was
// removed; the install stays as it was left, is removed, and answers
// `plugin_retired` to anything else (apps/control/src/pack-state.ts).
export function packInstall(
  plugin: Pick<InstalledPluginInfo, "managed" | "packReleased">,
  fr: boolean,
): PackInstallCopy | null {
  if (plugin.managed)
    return fr
      ? {
          chip: {
            label: "Pack d’équipe",
            title:
              "Installée par un pack d’équipe : un administrateur de l’équipe la modifie, la met à jour ou la retire depuis le pack.",
            color: "secondary",
          },
          switchTitle: "Activée et désactivée par le pack d’équipe",
          updateTitle: "Seul un pack d’équipe met à jour cette extension",
          removeTitle: "Seul un pack d’équipe retire cette extension",
        }
      : {
          chip: {
            label: "Team pack",
            title:
              "Installed by a team pack: a team administrator updates, changes or removes it from the pack.",
            color: "secondary",
          },
          switchTitle: "Switched on and off by the team pack",
          updateTitle: "Only a team pack updates this plugin",
          removeTitle: "Only a team pack removes this plugin",
        }
  if (plugin.packReleased)
    return fr
      ? {
          chip: {
            label: "Pack retiré",
            title:
              "Son pack d’équipe ne la fournit plus à ce compte. Elle ne se modifie pas sur place : supprimez-la pour installer votre propre copie.",
            color: "warning",
          },
          switchTitle:
            "Cette extension vient d’un pack d’équipe retiré — supprimez-la pour installer votre propre copie",
          updateTitle:
            "Cette extension vient d’un pack d’équipe retiré — supprimez-la pour installer votre propre copie",
          removeTitle: null,
        }
      : {
          chip: {
            label: "Pack removed",
            title:
              "Its team pack no longer provides it to this account. It cannot be changed in place: remove it to install your own copy.",
            color: "warning",
          },
          switchTitle:
            "This plugin came from a removed team pack — remove it to install your own copy",
          updateTitle:
            "This plugin came from a removed team pack — remove it to install your own copy",
          removeTitle: null,
        }
  return null
}
