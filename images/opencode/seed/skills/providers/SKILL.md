---
name: providers
description: Use ob-config to switch Open-bot chat or speech providers and models, choose a TTS voice, set separate STT and TTS languages, or test microphone transcription and playback. Request missing provider keys privately.
---

# Open-bot chat and speech settings

Use these commands in an ordinary foreground chat. Replace `SESSION` with the current conversation ID from the system instructions. You can list options without changing anything.

**One approval at a time.** For a change or test, explain what the owner is approving, point to the private card, end the turn and wait for the receipt. If the user asks to switch a model and test it, wait for a successful switch before filing the test. If they request both tests, wait for the first result before filing the second. Stop on refusal, expiry or an uncertain result.

## Connect a provider

For website sign-in, load `desktop` and use Open-Bot's connection modal. Match the product, such as ChatGPT (`openai`), OpenAI Platform (`openai-platform`), Claude (`anthropic`), Claude Console (`claude-console`) or Z.ai Chat (`zai`). A website session grants no access to a provider API. Never request API keys, change models or manage subscriptions as part of website sign-in.

Run `ob-secret providers` to check available targets and configured keys. For a missing or replacement key, load `secret` and use its `provider.store` flow. Prefer service-specific voice keys for speech. Explain desktop and agent access before saving a reusable API key. Never ask for keys in chat, paste them into commands, or operate the owner's card. A speech model request can collect missing credentials on the same card.

## Select a chat provider and model

Run `ob-thread models` and select an exact connected pair. If a key is missing, connect the provider first, wait for the receipt and list models again. If the catalog is still refreshing, wait for it to become available before filing.

```sh
ob-config set-model chat PROVIDER/MODEL --session SESSION
```

By default the switch applies to the next turn in this conversation. Add `--default` only for an explicit account default change. This leaves existing thread pins in place. Explain which provider may receive conversation history, point to **Switch this chat** or **Set chat default** and end the turn. No credential is needed on this card. Wait for the receipt before claiming success. Use `ob-thread model` for managed worker threads.

## Select a speech provider and model

For an exact speech model, list the requested service and use one listed pair in the current ordinary chat. Keep the full model path including any slashes. Run only the commands for the requested service.

```sh
ob-config models stt
ob-config set-model stt openai-stt/gpt-4o-transcribe --session SESSION

ob-config models tts
ob-config set-model tts openai-tts/tts-1-hd --session SESSION
```

Explain that this changes transcription or playback across the account. A provider switch replaces that service’s settings. A compatible speaker stays selected on the same provider. The other service and language stay unchanged. Point to **Set speech model** and end the turn. Wait for the receipt before any second change. The private card reuses matching credentials and collects missing fields directly. Never pass keys or account IDs on the command line. Team administrators manage shared providers. Use plugin settings for plugin-managed services. For a provider without selectable models, such as xAI playback, use its voice target in `ob-secret providers` when connecting it.

## Select a playback voice

Run `ob-config voices` to list speaker IDs for the active TTS provider and model. Wait for any requested provider or model change to finish first. Use `ob-config set-voice VOICE_ID --session SESSION` with a listed ID. When `allowCustom` is true, use `ob-config set-voice --custom --session SESSION` for a private voice ID. Only the owner enters the ID, directly on the card. Never ask for it in chat. A null `current` hides a custom selection.

Explain that the choice applies to the owner across conversations, including in Team mode. Point to **Set playback voice** and end the turn. A voice choice keeps the current provider, model and credentials. If playback is managed by a plugin, use its settings.

## Select transcription and playback languages

Run `ob-config languages stt` for transcription or `ob-config languages tts` for playback. Use one listed code for the requested service, for example `ob-config set-language stt fr --session SESSION` or `ob-config set-language tts en --session SESSION`. Each changes only the owner’s preference for that service, including in Team mode. The `auto` code selects detection for STT or the provider default for TTS. A playback model can limit TTS choices independently of transcription.

Omit the service only when asked to set both languages together. Point to **Set speech language** and end the turn. Wait for the receipt before requesting another change. No credentials are needed. Only change a model when requested.

## Test transcription and playback

Use the active settings. Mention possible provider charges before the owner starts the test.

- “Check my microphone” or “Test dictation” → `ob-config test stt --session SESSION`. The owner selects **Record and test** to send three seconds of microphone audio for transcription.
- “Let me hear the voice” or “Test playback” → `ob-config test tts --session SESSION`. The owner selects **Generate sample**, then presses play to hear a fixed phrase.

Report the receipt without claiming accuracy or playback quality. Only the submitting tab receives the transcript or audio. If needed, `ob-secret status REQUEST_ID` shows the result. Never poll or automatically retry.
