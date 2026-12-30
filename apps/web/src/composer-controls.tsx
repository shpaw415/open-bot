import { useDashboardText } from "./dashboard-language"
import Box from "@shpaw415/mui-lite/Box"
import Button from "@shpaw415/mui-lite/Button"
import IconButton from "@shpaw415/mui-lite/IconButton"
import {
  List,
  ListItem,
  ListItemButton,
  ListItemText,
} from "@shpaw415/mui-lite/List"
import Menu from "@shpaw415/mui-lite/Menu"
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react"
import { useBackLayer } from "./back-nav"
import { effortLabel, effortOptions } from "./chat-controls"
import { ChevronDownIcon, StarBorderIcon, StarIcon } from "./icons"
import {
  type ChatModel,
  FAVORITES_EVENT,
  modelKey,
  modelTitle,
  retiredChatRef,
  readFavorites,
  sortModels,
  toggleFavorite,
  writeFavorites,
} from "./model-favorites"
import TextField from "./TextField"

export type PickerModel = ChatModel & { variants?: string[] }

function useModelFavorites(userId: string) {
  const [ids, setIds] = useState(() => readFavorites(localStorage, userId))
  useEffect(() => {
    const sync = () => setIds(readFavorites(localStorage, userId))
    sync()
    window.addEventListener(FAVORITES_EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      window.removeEventListener(FAVORITES_EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [userId])
  const toggle = (id: string) => {
    writeFavorites(
      localStorage,
      userId,
      toggleFavorite(readFavorites(localStorage, userId), id),
    )
    window.dispatchEvent(new Event(FAVORITES_EVENT))
  }
  return { ids, toggle }
}

/** Move focus between the menu rows with the arrow keys; Enter/Tab stay native. */
function menuKeyNav(close: () => void) {
  return (event: React.KeyboardEvent) => {
    const rows = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        "[data-ob-menu-item]:not(:disabled)",
      ),
    )
    if (!rows.length) return
    const active = document.activeElement as HTMLButtonElement | null
    const at = rows.indexOf(active as HTMLButtonElement)
    if (event.key === "ArrowDown") {
      event.preventDefault()
      rows[(at + 1 + rows.length) % rows.length]?.focus()
    } else if (event.key === "ArrowUp") {
      event.preventDefault()
      rows[(at - 1 + rows.length) % rows.length]?.focus()
    } else if (event.key === "Escape") {
      event.preventDefault()
      close()
    }
  }
}

/**
 * The two chat controls that write real settings: the model picker and the
 * thinking-effort picker. Both persist through the same server routes the
 * Config page uses (PUT /api/model, PUT /api/thinking) — the parent owns the
 * save flow, this component only presents honest state and menus that open
 * above the composer.
 */
export function ComposerPickers({
  mobile,
  models,
  model,
  onModel,
  effort,
  effortSaving,
  onEffort,
  userId,
  disabled,
  modelButtonId,
}: {
  mobile: boolean
  models: PickerModel[]
  model: string
  onModel: (value: string) => void
  /** Saved effort for the current model; "" means model default. */
  effort: string
  effortSaving: boolean
  onEffort: (value: string) => void
  userId: string
  disabled?: boolean
  modelButtonId?: string
}) {
  const { tr } = useDashboardText()
  const { ids, toggle } = useModelFavorites(userId)
  const [modelOpen, setModelOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  const [query, setQuery] = useState("")
  const modelBtnRef = useRef<HTMLButtonElement | null>(null)
  const effortBtnRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)

  const variants = useMemo(
    () => models.find((item) => modelKey(item) === model)?.variants ?? [],
    [models, model],
  )
  const selected = models.find((item) => modelKey(item) === model)
  const retired = retiredChatRef(model)
  const modelLabel = retired
    ? tr("Retired · {0} · Choose another model", model)
    : selected ? modelTitle(selected) : model || "Model"
  const modelName = selected?.name || selected?.modelID || model.split("/").pop() || "Modèle"

  // Filter off the critical path: the input stays live, the model list
  // recomputes at a lower priority so a long catalog can never block typing.
  const deferredQuery = useDeferredValue(query)
  const filtered = useMemo(() => {
    const ordered = sortModels(models, ids)
    const needle = deferredQuery.trim().toLowerCase()
    if (!needle) return ordered
    return ordered.filter((item) =>
      `${modelTitle(item)} ${modelKey(item)}`.toLowerCase().includes(needle),
    )
  }, [models, ids, deferredQuery])

  useEffect(() => {
    if (!modelOpen) return
    setQuery("")
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [modelOpen])

  const closeModel = () => {
    setModelOpen(false)
    modelBtnRef.current?.focus()
  }
  const closeEffort = () => {
    setEffortOpen(false)
    effortBtnRef.current?.focus()
  }
  useBackLayer(modelOpen, closeModel, { name: "menu" })
  useBackLayer(effortOpen, closeEffort, { name: "menu" })

  const pickModel = (id: string) => {
    setModelOpen(false)
    onModel(id)
  }

  const options = effortOptions(variants, effort)
  const noVariants = models.length > 0 && variants.length === 0 && !effort

  return (
    <>
      <Button
        id={modelButtonId}
        data-ob-tour={modelButtonId === 'ob-composer-model' ? 'chat.model' : undefined}
        ref={modelBtnRef}
        size="small"
        variant="outlined"
        aria-haspopup="menu"
        aria-expanded={modelOpen}
        disabled={disabled}
        onClick={() => setModelOpen(true)}
        endIcon={<ChevronDownIcon width={16} height={16} />}
        className="ob-composer-picker"
        title={modelLabel}
        aria-label={tr("Modèle : {0}", modelLabel)}
        sx={{
          maxWidth: mobile ? 150 : 220,
          minWidth: 0,
          px: 1,
          "& .MUI_Button_endIcon": { ml: 0.25 },
        }}
      >
        <Box Element="span" className="ob-composer-picker-label">
          {retired ? tr("Modèle retiré") : selected?.deprecated ? tr("Obsolète · {0}", modelName) : modelName}
        </Box>
      </Button>
      <Menu
        open={modelOpen}
        anchorEl={modelBtnRef}
        placement="top"
        onClose={closeModel}
        // mui-lite checks the menu itself for wheel overflow, not a nested list.
        sx={{
          width: "min(360px, 92vw)",
          maxHeight: "min(396px, 60dvh)",
          overflowY: "auto",
          overscrollBehavior: "contain",
          scrollPaddingTop: 76,
        }}
      >
        <Box
          data-ob-menu-root=""
          sx={{ flexShrink: 0 }}
          onKeyDown={(event) => {
            if (
              event.key === "ArrowDown" &&
              document.activeElement === searchRef.current
            ) {
              event.preventDefault()
              event.currentTarget
                .querySelector<HTMLButtonElement>("[data-ob-menu-item]")
                ?.focus()
              return
            }
            menuKeyNav(closeModel)(event)
          }}
        >
          <Box
            sx={{
              p: 1,
              position: "sticky",
              top: 0,
              zIndex: 1,
              backgroundColor: "var(--ob-surface)",
            }}
          >
            <TextField
              label={tr.label("chat.models")}
              value={query}
              ref={searchRef}
              onChange={(event) => setQuery(event.currentTarget.value)}
              sx={{ width: "100%" }}
            />
          </Box>
          <List dense disablePadding sx={{ py: 0.5, isolation: "isolate" }}>
            {filtered.map((item) => {
              const id = modelKey(item)
              const favorite = ids.includes(id)
              return (
                // One row, two separate targets: the row selects the model,
                // the trailing button toggles the favorite — no interactive
                // control nested inside another (keyboard targets stay
                // distinct and the list markup stays valid ul > li).
                <ListItem key={id} dense disablePadding>
                  <ListItemButton
                    data-ob-menu-item=""
                    selected={id === model}
                    onClick={() => pickModel(id)}
                    title={modelTitle(item)}
                    sx={{ flex: 1, minWidth: 0, borderRadius: 1 }}
                  >
                    <ListItemText
                      primary={
                        <span className="ob-composer-model-name">
                          {modelTitle(item)}
                        </span>
                      }
                    />
                  </ListItemButton>
                  <IconButton
                    size="small"
                    data-ob-menu-item=""
                    aria-label={
                      favorite
                        ? tr("Unfavorite {0}", modelTitle(item))
                        : tr("Favorite {0}", modelTitle(item))
                    }
                    aria-pressed={favorite}
                    onClick={() => toggle(id)}
                    sx={{
                      flexShrink: 0,
                      mr: 0.5,
                      color: favorite ? "primary.main" : "text.secondary",
                    }}
                  >
                    {favorite ? (
                      <StarIcon width={16} height={16} />
                    ) : (
                      <StarBorderIcon width={16} height={16} />
                    )}
                  </IconButton>
                </ListItem>
              )
            })}
            {filtered.length === 0 ? (
              <ListItemButton disabled>
                <ListItemText primary={tr.label("chat.noModel")} />
              </ListItemButton>
            ) : null}
          </List>
        </Box>
      </Menu>

      <Button
        ref={effortBtnRef}
        data-ob-tour={modelButtonId === 'ob-composer-model' ? 'chat.effort' : undefined}
        size="small"
        variant={effort ? "outlined" : "text"}
        aria-haspopup="menu"
        aria-expanded={effortOpen}
        disabled={disabled || effortSaving || noVariants}
        onClick={() => setEffortOpen(true)}
        endIcon={<ChevronDownIcon width={16} height={16} />}
        className="ob-composer-picker"
        title={
          noVariants
            ? tr("Indisponible pour ce modèle")
            : tr("Réflexion — s’applique à votre prochain message dans toutes les conversations")
        }
        aria-label={tr("Réflexion : {0}", noVariants ? (tr.fr ? "défaut" : "default") : effort ? effortLabel(effort, tr.fr) : (tr.fr ? "défaut" : "default"))}
        sx={{
          maxWidth: mobile ? 130 : 190,
          minWidth: 0,
          px: 1,
          "& .MUI_Button_endIcon": { ml: 0.25 },
        }}
      >
        <Box Element="span" className="ob-composer-picker-label">
          {mobile && <span className="ob-effort-caption">{tr("Réflexion")}</span>}
          {mobile ? (noVariants || !effort ? 'Auto' : effortLabel(effort, tr.fr)) : noVariants
            ? tr("Réflexion : défaut")
            : tr("Réflexion : {0}", effort ? effortLabel(effort, tr.fr).toLowerCase() : (tr.fr ? "défaut" : "default"))}
        </Box>
      </Button>
      <Menu
        open={effortOpen}
        anchorEl={effortBtnRef}
        placement="top"
        onClose={closeEffort}
        sx={{ width: "min(300px, 92vw)" }}
      >
        <Box sx={{ py: 0.5 }} onKeyDown={menuKeyNav(closeEffort)}>
          {options.map((value) => (
            <ListItemButton
              key={value || "default"}
              data-ob-menu-item=""
              selected={value === effort}
              onClick={() => {
                setEffortOpen(false)
                onEffort(value)
              }}
            >
              <ListItemText
                primary={value === "" ? tr("Défaut du modèle") : effortLabel(value, tr.fr)}
                secondary={
                  value === ""
                    ? tr("Laisser le modèle décider")
                    : value === effort
                      ? tr("Actuel")
                      : undefined
                }
              />
            </ListItemButton>
          ))}
          {noVariants ? (
            <ListItemButton disabled>
              <ListItemText primary={tr("Indisponible pour ce modèle")} />
            </ListItemButton>
          ) : null}
          <Box Element="p" className="ob-composer-menu-note">
            {tr("S’applique à votre prochain message dans toutes les conversations.")}
          </Box>
        </Box>
      </Menu>
    </>
  )
}
