---
name: gen-3d
description: Generate artistic or visual 3D models (meshes, figurines, props) from text or images, retexture, rig, animate, convert and prepare prints with the gen-3d CLI using the configured provider; use gpio-3d for functional 3D-printable parts. Reads the OpenBot config page to dispatch Meshy AI, Tripo AI, Replicate, or fal.ai. Triggers - gen-3d, 3d, 3d model, mesh, glb, text-to-3d, meshy, tripo, figurine, statue, prop.
---

# gen-3d — open-bot 3D model generation

`gen-3d` reads the provider configured on the config page from
`~/.config/open-bot/model3d.json` (`{provider, model}`) and its credentials
from `~/.config/open-bot/model3d-auth.json` (mode 600). One command works for
every provider — never call provider APIs directly and never read the auth
file.

Personal plugin selection takes precedence even without local configuration.
Plugin generation returns a self-contained GLB synchronously, with no job ID.
Status, download, resume and Tripo commands are for built-ins only. Don't
retry plugin failures elsewhere.

## Usage

```sh
gen-3d "a stylized ceramic owl figurine, smooth glaze" -o /home/agent/workspace/owl.glb
```

- `-o path` saves there; without it the file lands in `/home/agent/workspace`
  as `gen-3d-<timestamp>.glb`.
- Generation takes 1-6 minutes depending on the provider; the command polls
  and prints `saved <path>` when done.
- The output is a mesh file (`.glb` unless `-o` says otherwise). Embed it in
  the final message as `![short description](/home/agent/workspace/owl.glb)` —
  the chat renders an interactive 3D viewer (orbit, pan, zoom). The viewer
  shows shape and color, not print-readiness; the workspace file explorer
  still serves the raw file.
- On failure it prints the provider's error on stderr — surface it verbatim.
- Each built-in plain-prompt submission is journaled to `~/.open-bot/gen-3d-jobs.json` the moment
  the provider accepts it, so an interrupted generation is never paid twice:
  `gen-3d status` lists submitted jobs, `gen-3d status ID` shows one (and
  live-refreshes a running one), `gen-3d resume ID` keeps polling and
  downloads when it finishes, and `gen-3d download ID [-o out.glb]` re-fetches
  the file of a succeeded job.
- If it prints "no 3d model provider configured — build the part with gpio-3d
  instead", fall back to the `gpio-3d` skill: design the part as a build
  recipe and write printable `.stl` + `.glb` files procedurally.

## Meshy workflows

Use `gen-3d meshy --help` for operation names and `gen-3d meshy catalog` for the managed field list. These commands use the paired Open-bot AI suite. If the user selected their own Meshy provider, append `--direct` to each command instead. A configured plugin or another provider takes priority. Never retry failed generation on another account.

Managed creation defaults to a quote. Review the maximum with the user before spending credits. Pass the agreed `--max-credits N` to create one task. Record its ID. Reuse `--request-id ID` for duplicate detection on managed submissions. Personal Meshy calls with `--direct` spend Meshy credits immediately and use Meshy's own pricing. Never use a personal key to avoid a managed limit.

```sh
gen-3d meshy text-to-3d --input '{"prompt":"a glazed ceramic owl","enable_pbr":true}' --quote
gen-3d meshy text-to-3d --input '{"prompt":"a glazed ceramic owl","enable_pbr":true}' --max-credits 150 -o /home/agent/workspace/owl.glb
gen-3d meshy image-to-3d --input '{"image_url":"@owl.png","enable_pbr":true}' --quote
gen-3d meshy multi-image-to-3d --input '{"image_urls":["@front.png","@back.png"]}' --quote
gen-3d meshy retexture --input '{"input_task_id":"TASK_ID","texture_model":"meshy-7","texture_prompt":"dark bronze"}' --quote
gen-3d meshy library --input '{"search":"walk"}'
gen-3d meshy rigging --input '{"input_task_id":"TASK_ID","skeleton_template":"mixamo"}' --quote
gen-3d meshy animations --input '{"rig_task_id":"RIG_ID","action_id":28}' --quote
gen-3d meshy print/analyze --input '{"input_task_id":"TASK_ID"}' --quote
gen-3d meshy convert --input '{"input_task_id":"TASK_ID","target_formats":["stl"]}' --quote
gen-3d meshy list
gen-3d meshy status TASK_ID
gen-3d meshy resume TASK_ID -o owl.glb
gen-3d meshy download TASK_ID --asset model_urls.stl -o owl.stl
```

Replace placeholders with real IDs. For a separate refinement, use text-to-3d with mode preview, followed by mode refine with preview_task_id, or retexture an existing model. The single-call textured path is preferred. Use `--input @request.json` for complex parameters. Prefix authorized local files with @ in URL fields. Managed requests accept at most 16 MiB of JSON including encoded files. No remote input URLs. Only send files the user selected for processing.

Without -o the command returns after submission. With -o it waits up to 15 minutes. Resume by task ID after interruption. For Creative Lab on a personal key, pass the original operation with `--operation` on status, resume and download. Status masks signed links. Pick an output by its dot path, such as `model_urls.glb`, `image_urls.0`, `rigged_character_glb_url`, `animation_glb_url` or `motion_url`. Save before expiration. The download limit is 100 MiB and the inline viewer limit is 50 MiB. For print analysis, read the report before describing a part as printable.

## Tripo rigging and animation

With the `tripo` provider configured, `gen-3d tripo <args>` runs the desktop's
`tripo` CLI with the vaulted key injected as `TRIPO_API_KEY` — rig, animate,
and retarget reuse the gen-3d configuration with no separate login and
nothing printed:

```sh
gen-3d tripo --help
gen-3d tripo rig --help
```

It exits with the CLI's code and streams its output. If the CLI is missing,
install it first; if auth fails, the key on the config page is the one to
fix.

## Fallback to gpio-3d

When no 3D provider is configured, or the provider fails with an error the
user cannot fix right away (quota, auth, job failure), use the `gpio-3d`
skill instead: it builds watertight printable parts from recipe ops (boxes,
cylinders, revolves, text engraving) without any provider. Tell the user
which path you took in one sentence.

## Providers and model formats

| Provider   | Model format             | Examples                                   |
|------------|--------------------------|--------------------------------------------|
| `meshy`    | Meshy ai_model           | `meshy-7.5`, `latest`                       |
| `tripo`    | provider default (model is ignored) | `latest`                        |
| `replicate`| `owner/name`             | `firtoz/trellis`                           |
| `fal`      | `fal-ai/...` queue model | `fal-ai/tripo/v2.5/text-to-3d`             |

The active provider and model come from the config page; do not invent model
IDs for a different provider than the one configured.

## Provider quirks

- `meshy` uses Meshy 7.5 by default. A plain prompt produces an untextured GLB. Use the Meshy workflows above for textures and editing.
- `tripo` runs a text_to_model task; the model field is informational — the
  provider's current engine is used.
- `replicate` models vary in what they accept; `gen-3d` sends only `prompt`,
  waits up to ~10 minutes, and downloads the single output file.
- `fal` runs through the queue API; `gen-3d` polls the status url and accepts
  `model_mesh`, `model_urls.glb`, `mesh_url`, or `model_url` outputs.

## Security

- Never print, copy, or edit `~/.config/open-bot/model3d-auth.json`.
- Credentials are installed by the control plane; there is no login command.
- If generation fails with an auth error, tell the user to update the key on
  the config page.
