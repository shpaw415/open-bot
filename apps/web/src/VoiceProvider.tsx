import Alert from "@shpaw415/mui-lite/Alert"
import Button from "@shpaw415/mui-lite/Button"
import Divider from "@shpaw415/mui-lite/Divider"
import Select from "@shpaw415/mui-lite/Select"
import Typography from "@shpaw415/mui-lite/Typography"
import { useEffect, useRef, useState } from "react"
import { voiceLanguages } from "../../../packages/ai/src/voice-languages"
import { tourTarget } from '../../../packages/plugin-kit/src/tour-map'
import { api } from "./api"
import { ConfigSection } from "./ConfigSection"
import { credentialsChanged, draftInventory, InventoryPicker, useInventory } from "./InventoryPicker"
import { MicIcon } from "./icons"
import { MediaEndpoint } from "./MediaEndpoint"
import { type Editor, ProviderEditor, useProviderDraft } from "./ProviderEditor"
import { useCredentialLock } from "./ProviderFields"
import Stack from "./stack"
import TextField from "./TextField"
import { VaultOverrideCheckbox } from "./vault-lock"
import {
  defaultVoiceFor,
  hasField,
  modelFor,
  specFor,
  type VoiceKind,
  type VoiceSpec,
  withInventorySpeech,
  voiceModelOptions,
  voicesFor,
} from "./voice-catalog"

type SideState = {
  provider: string
  // The provider as loaded/saved — a blank key only keeps the saved one
  // while the selected provider is still this one.
  savedProvider: string
  accountId: string
  apiKey: string
  model: string
  voice: string
  voiceCustom: boolean
  hasKey: boolean
  keySource: "setup" | "vault" | null
}

const emptySide: SideState = {
  provider: "",
  savedProvider: "",
  accountId: "",
  apiKey: "",
  model: "",
  voice: "",
  voiceCustom: false,
  hasKey: false,
  keySource: null,
}

const CUSTOM_VOICE = "__custom__"

type VoiceAvailability = { ready?: boolean; override?: { model?: string } | null }
type VoiceForm = {
  providers: VoiceSpec[]
  stt: VoiceAvailability & {
    provider: string
    accountId: string
    model: string
    hasKey: boolean
    keySource?: "setup" | "vault" | null
  }
  tts: VoiceAvailability & {
    provider: string
    accountId: string
    model: string
    voice: string
    hasKey: boolean
    keySource?: "setup" | "vault" | null
  }
  language: string
  sttLanguage?: string
  ttsLanguage?: string
}

// Keep the current voice when the newly selected model still offers it,
// otherwise fall back to that model's default (the server does the same).
function voiceForModel(
  spec: VoiceSpec | undefined,
  modelId: string,
  current: string,
): string {
  const voices = voicesFor(spec, modelId)
  if (!voices) return ""
  if (
    current &&
    (voices.allowCustom || voices.options.some((voice) => voice.id === current))
  ) {
    return current
  }
  return defaultVoiceFor(spec, modelId)
}

// A selected provider cannot be saved until everything it requires is
// present (a saved or vault key counts for the secret).
function missingRequired(
  state: SideState,
  spec: VoiceSpec | undefined,
  inventory: ReturnType<typeof useInventory>,
): string[] {
  if (!spec) return state.provider ? ["Supported provider"] : []
  const missing: string[] = []
  if (
    spec.models.length > 0 &&
    (!modelFor(spec, state.model) ||
      inventory.models.some((m) => m.id === state.model && m.unsupported))
  ) {
    missing.push("Supported model")
  }
  for (const field of spec.fields) {
    if (!field.required) continue
    if (
      field.key === "accountId" &&
      !state.accountId.trim() &&
      !(inventory.hasAccountId && state.keySource === "vault")
    )
      missing.push(field.label)
    if (
      field.key === "apiKey" &&
      state.apiKey.trim() === "" &&
      !(state.hasKey && state.provider === state.savedProvider) &&
      state.keySource !== "vault"
    ) {
      missing.push(field.label)
    }
  }
  return missing
}

function loadedSide(
  providers: VoiceSpec[],
  kind: VoiceKind,
  side: VoiceForm["stt"] | VoiceForm["tts"] | undefined,
): SideState {
  const provider = side?.provider ?? ""
  const spec = specFor(providers, kind, provider)
  const model = side?.model || spec?.defaultModel || ""
  const voice =
    side && "voice" in side && typeof side.voice === "string" ? side.voice : ""
  const voices = spec ? voicesFor(spec, model) : undefined
  return {
    ...emptySide,
    provider,
    savedProvider: provider,
    accountId: side?.accountId ?? "",
    model,
    voice,
    voiceCustom: Boolean(
      voices?.allowCustom &&
        voice &&
        !voices.options.some((item) => item.id === voice),
    ),
    hasKey: Boolean(side?.hasKey),
    keySource: side?.keySource ?? null,
  }
}

export function VoiceProvider({suggestedVoice}: {suggestedVoice?:string} = {}) {
  return (
    <ProviderEditor<VoiceForm> path="/api/voice" title="Voice">
      {(editor) => <VoiceDraft {...editor} suggestedVoice={suggestedVoice} />}
    </ProviderEditor>
  )
}

function useVoiceInventory(
  kind: VoiceKind,
  draft: SideState,
  enabled: boolean,
  savedAccount?: string,
) {
  const inventory = draftInventory(
    useInventory("personal", kind, draft.provider, enabled),
    enabled && credentialsChanged(
      { accountId: draft.accountId, apiKey: draft.apiKey },
      { accountId: draft.provider === draft.savedProvider ? savedAccount : "" },
    ),
  )
  const fallback =
    !enabled ||
    inventory.status === "loading" ||
    (inventory.status === "failed" && inventory.source === "none")
  const state: SideState = fallback
    ? draft
    : {
        ...draft,
        hasKey: inventory.source === "saved",
        keySource:
          inventory.source === "saved"
            ? "setup"
            : inventory.source === "vault"
              ? "vault"
              : null,
      }
  const vault = useCredentialLock(
    draft.provider,
    enabled && (!!inventory.hasVaultKey || state.keySource === "vault"),
  )
  return { state, inventory, vault }
}

function VoiceDraft({ initial, shared, saved, cancel, suggestedVoice }: Editor<VoiceForm> & {suggestedVoice?:string}) {
  const providers = initial.providers ?? []
  const [sttDraft, setStt] = useState(() =>
    loadedSide(providers, "stt", initial.stt),
  )
  const [ttsDraft, setTts] = useState(() =>
    loadedSide(providers, "tts", initial.tts),
  )
  const [sttLanguage, setSttLanguage] = useState((initial.sttLanguage ?? initial.language) || "auto")
  const [ttsLanguage, setTtsLanguage] = useState((initial.ttsLanguage ?? initial.language) || "auto")
  const { error, busy, dirty, run } = useProviderDraft({
    sttDraft,
    ttsDraft,
    sttLanguage,
    ttsLanguage,
  })
  const sttBase = specFor(providers, "stt", sttDraft.provider)
  const ttsBase = specFor(providers, "tts", ttsDraft.provider)
  const {
    state: stt,
    inventory: sttInventory,
    vault: sttVault,
  } = useVoiceInventory("stt", sttDraft, !!sttBase && !shared, initial.stt?.accountId)
  const {
    state: tts,
    inventory: ttsInventory,
    vault: ttsVault,
  } = useVoiceInventory("tts", ttsDraft, !!ttsBase && !shared, initial.tts?.accountId)

  const sttSpec = withInventorySpeech(sttBase, sttInventory.models)
  const ttsSpec = withInventorySpeech(ttsBase, ttsInventory.models)
  const ttsProfile = modelFor(ttsSpec, tts.model)
  const mismatch = ttsProfile?.language && ttsLanguage !== "auto" &&
    ttsLanguage.toLowerCase().split("-")[0] !== ttsProfile.language

  function pickProvider(
    kind: VoiceKind,
    id: string,
    state: SideState,
    set: (next: SideState) => void,
  ) {
    if (state.provider === id) return
    if (id === state.savedProvider) {
      set(loadedSide(providers, kind, initial[kind]))
      return
    }
    const spec = specFor(providers, kind, id)
    set({
      ...emptySide,
      savedProvider: state.savedProvider,
      provider: id,
      model: spec?.defaultModel ?? "",
      voice: id === "xai-tts" && suggestedVoice ? suggestedVoice : spec ? defaultVoiceFor(spec, spec.defaultModel) : "",
      voiceCustom: false,
    })
  }

  function pickModel(
    kind: VoiceKind,
    id: string,
    state: SideState,
    set: (next: SideState) => void,
  ) {
    const spec = kind === "stt" ? sttSpec : ttsSpec
    const voices = voicesFor(spec, id)
    set({
      ...state,
      model: id,
      voice: voiceForModel(spec, id, state.voice),
      voiceCustom: Boolean(voices?.allowCustom && state.voiceCustom),
    })
  }

  async function save() {
    await api("/api/voice", {
      method: "PUT",
      body: JSON.stringify(
        shared
          ? { tts: { voice: tts.voice }, sttLanguage, ttsLanguage }
          : {
              stt: {
                provider: stt.provider,
                accountId: hasField(sttSpec, "accountId") ? stt.accountId : "",
                apiKey: sttVault.locked ? "" : stt.apiKey,
                model: sttSpec?.models.length ? stt.model : "",
              },
              tts: {
                provider: tts.provider,
                accountId: hasField(ttsSpec, "accountId") ? tts.accountId : "",
                apiKey: ttsVault.locked ? "" : tts.apiKey,
                model: ttsSpec?.models.length ? tts.model : "",
                voice: tts.voice,
              },
              sttLanguage,
              ttsLanguage,
            },
      ),
    })
    saved(shared ? "Saved your voice and languages." : "Saved voice settings.")
  }

  async function remove() {
    await api("/api/voice", { method: "DELETE" })
    saved("Removed voice settings.")
  }

  const mic = initial.stt?.ready ?? (shared ? stt.hasKey || !!stt.keySource : !!stt.provider)
  const playback = initial.tts?.ready ?? (shared ? tts.hasKey || !!tts.keySource : !!tts.provider)
  const status = mic || playback
    ? {
        label: [
          mic ? "STT" : null,
          playback ? "TTS" : null,
        ]
          .filter(Boolean)
          .join(" + "),
        color: "success" as const,
      }
    : { label: initial.stt?.override || initial.tts?.override ? "Unavailable" : "Not set" }
  function overrideNotice(kind: VoiceKind) {
    const override = initial[kind]?.override
    if (!override) return null
    return override.model ? (
      <Alert severity="info">
        {kind === "stt" ? "Microphone" : "Playback"} uses {override.model} from Config → Providers.
        {kind === "tts" ? " The voice is Alloy." : ""} Clear the override to use the provider below.
      </Alert>
    ) : (
      <Alert severity="warning">
        The selected {kind.toUpperCase()} model is unavailable. Change or clear it in Config → Providers.
      </Alert>
    )
  }
  const incomplete =
    mismatch || !shared &&
    (missingRequired(stt, sttSpec, sttInventory).length > 0 ||
      missingRequired(tts, ttsSpec, ttsInventory).length > 0)

  const sideProps = (
    kind: VoiceKind,
    state: SideState,
    set: (next: SideState) => void,
    spec: VoiceSpec | undefined,
    vault: ReturnType<typeof useCredentialLock>,
  ) => ({
    kind,
    inventory: kind === "stt" ? sttInventory : ttsInventory,
    providers,
    state,
    set: (next: SideState) => {
      const draft = kind === "stt" ? sttDraft : ttsDraft
      set({ ...next, hasKey: draft.hasKey, keySource: draft.keySource })
    },
    spec,
    vault,
    savedAccount: state.provider === state.savedProvider ? initial[kind]?.accountId ?? "" : "",
    shared,
    busy,
    onPickProvider: (id: string) => pickProvider(kind, id, state, set),
    onPickModel: (id: string) =>
      pickModel(kind, id, kind === "stt" ? sttDraft : ttsDraft, set),
  })

  return (
    <ConfigSection
      icon={<MicIcon />}
      title="Voice"
      description="Speech to text for the composer microphone and the voice that reads answers out loud in your browser. Pick a provider per side — only the fields, models and voices that provider takes are shown. Cloudflare and xAI reuse their vault key when no key is typed here."
      status={dirty ? { label: "Unsaved" } : status}
    >
      <div className="ob-provider-form">
        {error ? <Alert severity="error">{error}</Alert> : null}
        {shared ? (
          <Alert severity="info">
            Managed by your admin — the team's shared speech providers apply to
            everyone. Your voice and languages stay yours. Contact your admin to change a model.
          </Alert>
        ) : null}
        <Typography variant="subtitle2">Speech to text (microphone)</Typography>
        {overrideNotice("stt")}
        <VoiceSide
          {...sideProps("stt", stt, setStt, sttSpec, sttVault)}
        />
        <Divider />
        <Typography variant="subtitle2">Text to speech (read aloud)</Typography>
        {overrideNotice("tts")}
        <VoiceSide
          {...sideProps("tts", tts, setTts, ttsSpec, ttsVault)}
        />
        {tts.model === "@cf/myshell-ai/melotts" && (
          <Alert severity="warning">
            MeloTTS has retired. {shared ? "Ask your admin to replace it." : "Choose an Aura model and speaker for your language."}
          </Alert>
        )}
        {mismatch && (
          <Alert severity="warning">
            This voice speaks {ttsProfile?.language}. Choose a matching language or speech model.
          </Alert>
        )}
        <Stack {...tourTarget("voice.language")} spacing={2}>
          <Select
            name="stt-language"
            label="Transcription language"
            value={sttLanguage}
            disabled={busy}
            onSelect={setSttLanguage}
          >
            {voiceLanguages.map(([code, label]) => (
              <option key={code} value={code}>
                {code === "auto" ? "Detect automatically" : label}
              </option>
            ))}
          </Select>
          <Select
            name="tts-language"
            label="Playback language"
            value={ttsLanguage}
            disabled={busy}
            onSelect={setTtsLanguage}
          >
            {voiceLanguages.map(([code, label]) => (
              <option key={code} value={code}>
                {code === "auto" ? "Provider default" : label}
              </option>
            ))}
          </Select>
        </Stack>
        <Stack direction="row" spacing={1} flexWrap="wrap">
          <Button
            {...tourTarget('voice.save')}
            variant="contained"
            disabled={
              busy || incomplete || (!shared && !stt.provider && !tts.provider && !initial.stt?.override?.model)
            }
            onClick={() => void run(save)}
          >
            Save voice
          </Button>
          {dirty && (
            <Button disabled={busy} onClick={cancel}>
              Cancel
            </Button>
          )}
          {shared ? null : initial.stt?.provider || initial.tts?.provider ? (
            <Button
              variant="text"
              disabled={busy || dirty}
              onClick={() => {
                if (
                  window.confirm(
                    "Remove both speech providers and reset voice preferences?",
                  )
                )
                  void run(remove)
              }}
            >
              Remove
            </Button>
          ) : null}
        </Stack>
        {dirty ? (
          <small>Save or cancel changes before testing.</small>
        ) : (
          !busy && (
            <VoiceTests stt={mic} tts={playback} />
          )
        )}
      </div>
    </ConfigSection>
  )
}

async function recordSample(signal: AbortSignal, started: () => void) {
  if (
    !navigator.mediaDevices?.getUserMedia ||
    typeof MediaRecorder === "undefined"
  )
    throw new Error(
      "Microphone recording requires HTTPS and a supported browser.",
    )
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
  try {
    signal.throwIfAborted()
    const recorder = new MediaRecorder(stream)
    const chunks: Blob[] = []
    return await new Promise<Blob>((resolve, reject) => {
      function stop() {
        if (recorder.state !== "inactive") recorder.stop()
      }
      recorder.ondataavailable = (e) => chunks.push(e.data)
      recorder.start()
      started()
      const timer = setTimeout(stop, 3000)
      signal.addEventListener("abort", stop)
      function cleanup() {
        clearTimeout(timer)
        signal.removeEventListener("abort", stop)
      }
      recorder.onerror = () => {
        cleanup()
        reject(new Error("Recording failed."))
      }
      recorder.onstop = () => {
        cleanup()
        resolve(new Blob(chunks, { type: recorder.mimeType }))
      }
    })
  } finally {
    for (const track of stream.getTracks()) track.stop()
  }
}

async function readResponseError(response: Response, fallback: string) {
  const raw = ((await response.json().catch(() => null)) as { error?: unknown } | null)?.error
  const detail = typeof raw === "string" ? raw.trim() : ""
  return detail || fallback
}

export function VoiceTests({ stt, tts }: { stt: boolean; tts: boolean }) {
  const current = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState("")
  const [sample, setSample] = useState("")
  useEffect(() => () => current.current?.abort(), [])
  useEffect(
    () => () => {
      if (sample) URL.revokeObjectURL(sample)
    },
    [sample],
  )
  async function test(kind: VoiceKind) {
    if (current.current) return
    const controller = new AbortController()
    current.current = controller
    const { signal } = controller
    setBusy(true)
    setSample("")
    try {
      if (kind === "stt") {
        setMessage("Waiting for microphone permission…")
        const audio = await recordSample(signal, () =>
          setMessage("Recording for 3 seconds. Speak now…"),
        )
        signal.throwIfAborted()
        if (!audio.size) throw new Error("No audio recorded.")
        const form = new FormData()
        form.append(
          "audio",
          audio,
          `sample.${audio.type.includes("mp4") ? "mp4" : audio.type.includes("ogg") ? "ogg" : "webm"}`,
        )
        setMessage("Transcribing…")
        const response = await fetch("/api/stt", {
          method: "POST",
          body: form,
          signal,
        })
        if (!response.ok) {
          throw new Error(
            await readResponseError(
              response,
              `Transcription failed (${response.status}). Check your speech provider.`,
            ),
          )
        }
        const body = (await response.json()) as { text?: string }
        if (!signal.aborted)
          setMessage(
            body.text?.trim()
              ? `Transcript: ${body.text}`
              : "No speech detected. Try again.",
          )
      } else {
        setMessage("Generating voice sample…")
        const response = await fetch("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Hello, this is a voice test." }),
          signal,
        })
        if (!response.ok) {
          throw new Error(
            await readResponseError(
              response,
              `Speech generation failed (${response.status}). Check your speech provider.`,
            ),
          )
        }
        const audio = await response.blob()
        signal.throwIfAborted()
        if (!audio.size) throw new Error("No audio received.")
        setSample(URL.createObjectURL(audio))
        setMessage("Sample ready. Press play to listen.")
      }
    } catch (e) {
      if (!signal.aborted)
        setMessage(e instanceof Error ? e.message : "Test failed. Try again.")
    } finally {
      if (current.current === controller) {
        current.current = null
        setBusy(false)
      }
    }
  }
  if (!stt && !tts) return null
  return (
    <Stack spacing={1}>
      <small>
        Tests use the active configuration and may incur provider charges. The
        microphone test records and sends 3 seconds of audio for transcription.
        Playback sends “Hello, this is a voice test.”
      </small>
      <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
        {stt && (
          <Button disabled={busy} onClick={() => void test("stt")}>
            Test microphone
          </Button>
        )}
        {tts && (
          <Button disabled={busy} onClick={() => void test("tts")}>
            Test playback
          </Button>
        )}
        {busy && (
          <Button
            onClick={() => {
              current.current?.abort()
              current.current = null
              setBusy(false)
              setMessage("Test canceled.")
            }}
          >
            Cancel test
          </Button>
        )}
      </Stack>
      <output>{message}</output>
      {sample && (
        // biome-ignore lint/a11y/useMediaCaption: the full text of this fixed speech sample is displayed above
        <audio
          aria-label="Voice sample"
          controls
          src={sample}
          style={{ maxWidth: "100%" }}
          onError={() => setMessage("The browser could not play this sample.")}
        />
      )}
    </Stack>
  )
}

type VoiceSideProps = {
  inventory: ReturnType<typeof useInventory>
  kind: VoiceKind
  providers: VoiceSpec[]
  state: SideState
  set: (next: SideState) => void
  spec: VoiceSpec | undefined
  vault: ReturnType<typeof useCredentialLock>
  savedAccount: string
  shared: boolean
  onPickProvider: (id: string) => void
  onPickModel: (id: string) => void
  busy: boolean
}

// One STT or TTS side: the provider select, then exactly the credential
// fields, model select and voice select the chosen provider defines.
function VoiceSide({
  inventory,
  kind,
  providers,
  state,
  set,
  spec,
  vault: { locked, checked, setChecked },
  savedAccount,
  shared,
  onPickProvider,
  onPickModel,
  busy,
}: VoiceSideProps) {
  const voices = kind === "tts" ? voicesFor(spec, state.model) : undefined
  const keyKept = state.hasKey && state.provider === state.savedProvider
  const missing = missingRequired(state, spec, inventory)
  const vaultAccount = state.keySource === "vault" && (inventory.hasAccountId || !!savedAccount)
  const accountLocked = locked && vaultAccount
  return (
    <>
      <Select
        {...(kind === 'stt' ? tourTarget('voice.stt') : tourTarget('voice.tts'))}
        name={`${kind}-provider`}
        label={`${kind.toUpperCase()} provider`}
        value={state.provider}
        disabled={providers.length === 0 || shared || busy}
        onSelect={onPickProvider}
      >
        {[
          <option key="none" value="">
            Not set
          </option>,
          ...providers
            .filter((item) => item.kind === kind)
            .map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            )),
        ]}
      </Select>
      {!shared && missing.length > 0 && (
        <small role="status">Required: {missing.join(", ")}</small>
      )}
      {spec ? (
        <>
          {spec.fields.map((field) =>
            field.key === "accountId" ? (
              <div key={field.key} data-ob-ui-protected="true">
                <TextField
                  label={
                    accountLocked ? `${field.label} (from vault)` : field.label
                  }
                  value={state.accountId}
                  placeholder={field.placeholder}
                  helpText={field.hint}
                  disabled={accountLocked || shared || busy}
                  onChange={(event) => {
                    set({ ...state, accountId: event.currentTarget.value })
                  }}
                />
              </div>
            ) : (
              <Stack
                key={field.key}
                spacing={0.5}
                data-ob-ui-protected="true"
              >
                <TextField
                  label={
                    locked
                      ? keyKept ? "Using a saved override" : "Using the vault key"
                      : keyKept
                        ? `${field.label} (blank keeps the saved key)`
                        : field.label
                  }
                  type="password"
                  value={locked ? "" : state.apiKey}
                  placeholder={locked ? "••••••••" : field.placeholder}
                  disabled={locked || shared || busy || inventory.status === "loading"}
                  sx={{ flex: 1 }}
                  onChange={(event) => {
                    set({ ...state, apiKey: event.currentTarget.value })
                  }}
                />
                {(locked || checked) && !shared ? (
                  <VaultOverrideCheckbox
                    label={`Override ${kind.toUpperCase()} key`}
                    checked={checked}
                    disabled={busy}
                    onChange={(next) => {
                      setChecked(next)
                      if (!next) set({
                        ...state,
                        apiKey: "",
                        accountId: vaultAccount ? savedAccount : state.accountId,
                      })
                    }}
                  />
                ) : null}
              </Stack>
            ),
          )}
          {spec.models.length > 0 ? (
            <InventoryPicker
              key={spec.id}
              inventory={{
                ...inventory,
                models: inventory.models.map((m) =>
                  modelFor(spec, m.id) ? m : { ...m, unsupported: true },
                ),
              }}
              options={voiceModelOptions(spec)}
              allowCustom={false}
              label={`${kind.toUpperCase()} model`}
              value={state.model}
              disabled={shared || busy}
              onChange={onPickModel}
            />
          ) : null}
          <MediaEndpoint provider={spec.id} model={state.model} accountId={state.accountId} vaulted={inventory.hasAccountId} />
          {voices ? (
            <>
              <Select
                {...tourTarget('voice.speaker')}
                name={`${kind}-voice`}
                label="Voice"
                disabled={busy}
                value={state.voiceCustom ? CUSTOM_VOICE : state.voice}
                onSelect={(id) => {
                  if (id === CUSTOM_VOICE) {
                    set({ ...state, voiceCustom: true })
                  } else {
                    set({ ...state, voice: id, voiceCustom: false })
                  }
                }}
              >
                {[
                  ...voices.options.map((voice) => (
                    <option key={voice.id} value={voice.id}>
                      {voice.label}
                    </option>
                  )),
                  ...(voices.allowCustom
                    ? [
                        <option key={CUSTOM_VOICE} value={CUSTOM_VOICE}>
                          Custom voice ID…
                        </option>,
                      ]
                    : []),
                ]}
              </Select>
              {voices.allowCustom && state.voiceCustom ? (
                <TextField
                  label="Custom voice ID"
                  disabled={busy}
                  value={state.voice}
                  placeholder="Cloned voice id"
                  onChange={(event) => {
                    set({ ...state, voice: event.currentTarget.value })
                  }}
                />
              ) : null}
            </>
          ) : null}
        </>
      ) : null}
    </>
  )
}
