# RenderHaus

**You built the product. Now show it off.**

Turn a screen recording into a launch video you can keep editing. Let your coding agent make the first cut, then open the same project in a browser to change a caption, move the camera or swap a shot. The filmmaking suite is included.

[Download the 1.2.0a public beta](https://github.com/ExtraHighEffort-Labs/RenderHaus/releases/download/v1.2.0a/RenderHaus-1.2.0a.zip) · [Release notes and checksums](https://github.com/ExtraHighEffort-Labs/RenderHaus/releases/tag/v1.2.0a) · [Product Studio guide](docs/product-studio.md)

## Make a first cut

1. Open **Product Studio** and choose **Walkthrough**. Import a short recording of one feature using sample data.
2. Under **Motion**, plan a camera move. Check that the result stays in view long enough to read. Adjust a keyframe or change the hold.
3. Frame the vertical and landscape versions separately. Review each for private information before you export. You can also export subtitles and an interactive HTML demo.

Local editing and rendering are free. You can start without accounts or API keys. Optional generators for video, images, speech and sound may send content to external providers and incur charges. Keep paid actions off until you review the quote.

## Run it on your machine

Use Node.js 24 LTS and npm. Install FFmpeg and ffprobe on your PATH with the subtitles, drawtext, sidechaincompress and ebur128 filters. For automated website recording you also need Chrome or Edge.

Extract the [source ZIP](https://github.com/ExtraHighEffort-Labs/RenderHaus/releases/download/v1.2.0a/RenderHaus-1.2.0a.zip). Open a terminal in the folder containing `package.json` and run

```sh
npm ci
npm run studio
```

Open [Product Studio](http://127.0.0.1:4310/studio) or the [filmmaking dashboard](http://127.0.0.1:4310/). Use `npm start` on subsequent launches. Keep the terminal open while rendering.

The studio listens on loopback by default. Keep the local `data/` folder private and back it up before updates. Read the [self-hosting guide](docs/DEPLOY.md) before changing the bind address. [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Run from Claude Code (MCP)

After the build, use your agent's local MCP settings to register `node` with the absolute path to `dist/mcp/index.js` as its argument. The local server shares the editor's data folder. Only connect agents you trust with the project. For Claude Code, replace the example path in this command.

```sh
claude mcp add h3-studio --scope user -- node "/path/to/RenderHaus/dist/mcp/index.js"
```

Try this after importing a sample clip.

> Use RenderHaus to make a 15-second demo of the feature in my clip. Show the result for three seconds. Prepare a vertical cut and a wide cut, then show me frame previews before exporting. Use local assets only. Skip paid services and publishing.

See the [MCP workflow](docs/product-studio.md) for recording, direction, revisions and delivery. The build also produces a separate client in `dist/mcp-client/h3-studio-mcp.mjs` for an existing private studio.

The tool set is 58 tools:

| Tool | What it does |
|---|---|
| `production_catalog` | List productions, brand kits, reusable scenes and media |
| `production_import` | Pin an image, video, audio file or completed take |
| `production_record` | Record a fresh browser workflow with timed actions or open a desktop capture request |
| `production_compose` | Build a launch, walkthrough or feature cut, or adapt kept episode takes |
| `production_document` | Read and save editable revisions of productions, kits and components |
| `production_focus` | Find interaction regions in a clip |
| `production_camera` | Inspect, plan, apply and edit independent camera paths for each output format |
| `production_direct` | Follow changed results and spoken phrases, generate visual emphasis and apply a production style |
| `production_audio` | Quote and submit narration or sound effects |
| `production_attach` | Add audio and synchronize captions |
| `production_export` | Render requested formats and an optional GitHub Pages archive |
| `production_status` | Check an export and download its files |
| `studio_status` | key presence (masked), caps, spend and cost per kept asset |
| `provider_models` | BYOK provider matrix, key presence, capabilities and rate cards across all 6 providers |
| `h3_generate` | raw text / first-last-frame / reference video generation; non-blocking |
| `h3_recast` | recast source footage with ordered photos and/or locked look images (four images total); shot-split and stitched |
| `h3_estimate` | free quote for generate/recast/upscale (`quote_id` binds a submit) |
| `h3_upscale_2k` | one 768P→2K regeneration with the documented eligibility/refusal rules |
| `h3_list_presets` | the 28 versioned DoP camera templates across 6 categories |
| `h3_dop_presets` | list DoP optical rig options or save/delete custom DoP setups ($0) |
| `h3_compile_preset` | free local compile of a template + DoP optics shot into prompt/roles/hash |
| `h3_estimate_preset` | free template quote with a 5-minute quote id |
| `h3_generate_preset` | paid template submit; needs a fresh `quote_id` + `idempotency_key` |
| `studio_elements` | manage Universal `@Elements` Vault (locations, props, style & HEX palettes) |
| `img_estimate` | free quote for storyboard keyframes or character turnaround/expression sheets |
| `img_generate` | paid keyframe or character turnaround/expression sheet generation |
| `video_generate_model` | estimate or submit multi-provider video & lipsync (`fal.ai`, `OpenAI`, `Google`) |
| `el_list_voices` | account voices (premade + cloned + generated + professional), cached, plus character presets |
| `h3_list_character_looks` | character timeline: draft/locked/archived, default, ordered refs, validation, voice inheritance |
| `el_generate_voice` | ElevenLabs TTS job; optional `look_revision_id` voice inheritance |
| `el_estimate` | free voice quote: raw characters × captured model-specific list price; optional separate plan estimate |
| `job_status` | status, cost evidence, outputs and recent events |
| `job_wait` | long-poll up to 240 s |
| `job_download` | save a finished take under `<dir>/<job_id>/` |
| `list_jobs` | recent jobs across all providers |
| `job_lineage` | ancestors/descendants, frozen versions, cost evidence, one current keeper |
| `take_verdict` | keep / kill / clear a take |
| `job_select_delivery` | switch a finished video take between `h3` and `voice` soundtracks locally ($0) |
| `take_frames` | look at a finished video take: 2–12 frames from first to last, returned as images (free, local) |
| `spend_summary` | read-only full-history analytics with intersected filters |
| `desk_shows` | list, create, update or delete multi-project Shows (`news`, `cinema`, `ad`, `music_video`, `general`) |
| `desk_export_contact_sheet` | local selected-kept contact sheet + provenance manifest |
| `desk_create_episode`, `desk_update_episode` | create or update an episode |
| `desk_add_slot`, `desk_update_slot`, `desk_move_slot`, `desk_remove_slot` | author and arrange episode slots |
| `desk_episode` | list episodes or read one episode's slots and takes |
| `desk_take_captions` | get, save or reset captions for a take |
| `desk_take_trim` | get, set or clear non-destructive in/out trim points for a slot take |
| `desk_export_captions` | download SRT or VTT from the latest rough cut |
| `desk_rough_cut_plan` | preview kept takes, missing slots and the show package |
| `desk_render_rough_cut` | render an episode locally, with levelled sound and optional source credits, intro, outro and music |
| `desk_rough_cut_status` | check and download a rough cut and manifest |
| `desk_export_episode` | export and download kept assets and manifest |
| `desk_show_package` | get, set or clear the show intro, outro and music bed |
| `desk_run_slot` | run a TokensAt10 slot; `step=estimate` is the free Run quote (voice quote + 15 s provisional video) |

`preset` in the voice tools still means a voice character. `h3_list_presets` and the `*_preset` video tools are camera direction only.

Every submit tool is non-blocking. It returns `job_id`, `status` and the estimate, and the worker carries on in the background. Jobs live in SQLite with leases, so a job started from Claude Code keeps progressing in the dashboard after the MCP session ends, and the reverse.

## Filmmaking reference

### Camera templates (motion presets)

Eight original, functional camera IDs, all catalog version 1. These are studio names, not claims of equivalence to any third-party preset catalog.

| ID | Name | Defaults / requirement |
|---|---|---|
| `locked-presenter` | Held presenter | 10 s, 768P, 9:16; one locked look |
| `gentle-approach` | Gentle approach | 10 s, 768P, 9:16; one locked look |
| `context-reveal` | Context reveal | 10 s, 768P, 9:16; one locked look |
| `field-observer` | Field observer | 10 s, 768P, 9:16; one locked look |
| `upward-emphasis` | Upward emphasis | 10 s, 768P, 9:16; one locked look |
| `desk-topview` | Desk overview | 8 s, 768P, 9:16; a look is optional (text-only without one) |
| `prop-attention` | Prop to presenter | 10 s, 768P, 9:16; one locked look plus nonempty `foreground` |
| `quarter-arc` | Partial circle | 10 s, 768P, 9:16; one locked look |

- Exactly one template per shot; the raw Generate form remains available as Custom prompt.
- Duration is 4–15 s or `auto` (match the voice); every concrete aspect is supported except `adaptive` for templates. `preview_first` creates 768P and can finish eligible takes at 2K; `direct_2k` creates at 2K.
- A look's whole ordered 1–9 image set is used. The studio recommends 3–5 images as guidance, but never silently samples or drops references.
- `auto` waits for the voice and resolves `max(4, ceil(audioDuration - 0.001))`. While the voice is still running, the quote/reservation uses the 15 s worst case. Audio over 15 s, or a chosen duration shorter than the actual audio, blocks the video instead of cutting speech.
- Camera direction is a request, not a guarantee. Review the take; Keep/Kill/Reroll remain operator decisions.

### Character looks and voice

- A character has versioned looks. A draft can add/remove/reorder images, rename the look, edit notes and validate. **Lock** copies the final bytes, hashes and order and makes that revision immutable.
- Editing a locked look offers **Create draft from this look**, producing a new revision (fork). It never unlocks or overwrites history.
- One active default look per character; selecting a new default affects future forms only. Archived looks disappear from new selectors but stay readable for historical jobs and exports; bytes are never cascade-deleted.
- Legacy characters migrate to a visible "Default — migrated" draft. Missing legacy files stay visible with an explicit repair message.
- Voice config is stored by **resolved model** (`stability` and `similarity_boost` only). A look voice inherits the character default; missing model settings inherit the character, and explicit `null` means provider default. The script, voice id and effective settings are frozen on the job, so later character/look edits cannot change a queued render.

### Generate and Episode: compile, quote, submit

- **Free, local:** `h3_compile_preset` / the Generate preview compiles the template + locked look + fields/script/audio into the exact prompt, media roles, resolved duration and manifest hash. No upload, provider call or key is needed.
- **Free quote:** `h3_estimate_preset` (or `desk_run_slot` with `step=estimate`) returns the full rate lines and a short-lived quote id (5 minutes). A quote is not a reservation.
- **Paid submit:** explicit, with the fresh `quote_id` and an `idempotency_key`. The server rechecks the quote and request; if either is stale it returns `409 QUOTE_STALE` with a fresh quote and waits for a new explicit submit. The same key with the same request returns the existing job; a different body conflicts.
- Video, Recast and Voice show the next missing input or connection beside a disabled Generate action, with a shortcut where available. Their prices are labelled estimates; reroll and 2K confirmations show the current quote's lines and estimated total.
- Episode paid actions show a confirmation with the server quote lines and the combined voice and video estimate when both are requested. A pending voice uses the provisional 15 s video maximum; estimates are not final charges. Produce controls explain their current blocker and offer a direct next step when available.
- Episode Run takes a frozen slot/character/template/voice snapshot at admission. Editing the slot or character while the voice renders does not change the queued video. A waiting video shows its frozen script and planned voice job, and resolves the exact duration before any MiniMax call.
- Motion compile/estimates are local and keyless. Voice planning may read/cache the account voice/model list, but the quote itself performs no paid generation or TTS. Paid submits need both provider keys and pass the budget guard.

#### Batch production

In an episode, select ready slots and choose **Review batch**. Each slot receives the same free Run estimate as a single-slot review. The review shows voice and video estimates, provisional video exposure, and the remaining MiniMax and ElevenLabs budget headroom. Enter a USD cap covering the maximum exposure before choosing **Queue batch**; estimates are not final charges. Slots are admitted one at a time through the ordinary budget guard, so a batch can have partial results. A changed or expired quote needs a new review, and an unknown submission is never automatically retried: check **Settings → Budget & rates**. The latest batch and its job links remain available after a reload.

### Usage and accounting

Usage reads the whole database, not a capped job list. The same filter set drives the screen and the CSV, so an export contains the same full-history rows and basis fields.

- **Confirmed** spend is provider usage-priced (MiniMax) or the captured list-price calculation (ElevenLabs). Killed spend is derived live from the current verdict; it is not a stored "wasted" total.
- **Pending estimate**, **reserved exposure** and **unknown exposure** stay separate from confirmed spend. A missing outcome is never displayed as settled and never turned into a fabricated $0.
- **Raw input characters** and **reported provider credits** are distinct columns. Provider `credits` / `character_count_change_from` / `character_count_change_to` are consumption evidence, not dollars.
- **Legacy** ledger rows are readable as a labeled `legacy_unverified` baseline. Their amounts are not repriced and their units are never inferred to be raw characters.
- **CSV** exports the same filtered full-history rows, including basis and evidence fields. Filters intersect.

### Unresolved submissions and manual closure

Settings → Budget & rates mounts the operator recovery panel for a job whose provider outcome is unknown or only partly settled.

- **Verify** is read-only against the provider: one bounded check, no new generation/TTS request and no automatic retry. It can attach an already-accepted task and resume polling/download only when identity is provable. A new MiniMax task ID cannot prove original content and intentionally stays unresolved.
- **Manual zero** is an operator-only dashboard action with a required reason and provider billing reference. It appends an immutable audit record and closes only the unresolved monetary remainder. Known confirmed charges stay in the ledger.
- Manual zero is **not a provider refund** and **not proof that the provider never ran**. For ElevenLabs, raw submitted characters stay held even when a plan invoice/refund is $0. Failed/cancelled status is not a refund claim.
- There is no MCP zero/reconcile/cap-reset tool. A dashboard operator may close an MCP-origin job; the job's source stays visible for audit.

### Library review, lineage and reuse

The Library is always server-side paged, with the full history, filters and the take drawer:

- Filters for template + version, character/look, episode/slot, provider, status, verdict and text. Selections persist in URL query parameters. Each card has a Details button; its take link can be bookmarked. If loading more or refreshing fails, previous results remain visible with a retry.
- Stable cursor order `(created_at DESC, id DESC)`, 50 rows by default, bounded to 100.
- **Compare 2–4** finished video jobs with one shared play/pause/seek, a single audible "Listen" track (all others muted), and last-frame hold on shorter clips. Failed/missing-output takes are disabled with a reason; audio-only takes use the normal Voice player.
- Take review notes and tags are saved locally, searchable in Library, and do not change verdicts or costs. Compare shows changed frozen inputs and a word-level prompt diff.
- **Lineage** shows original → reroll(s) → regeneration, including branches and missing ancestors. Cycles are a validation error.
- **One keeper per slot / lineage family.** Keeping a final supersedes its own preview; replacing a slot keeper clears the prior kept verdict, and old takes/spend remain. Unrelated families are untouched.
- **Reuse setup** loads an editable form from the frozen template/look/input snapshot with no provider call and no reuse of the original submit key. **Reroll** re-runs the same saved prompt/media/settings at a new current quote. To move to newer settings you explicitly pick another template or locked look in the form; the estimate and inspector refresh against that choice — there is no separate diff action.

### Local delivery and exports

- **Selected delivery** rebuilds an H3-native or frozen-voice soundtrack variant entirely from verified managed raw segments and the saved recipe. It makes no provider call, opens no job/reservation and adds no charge; earlier variants are never overwritten. Selecting a variant is atomic, and the episode export uses the selected variant when present.
- **Contact sheet** from Episode includes only current kept video jobs in slot order, one frame at `min(actual duration / 2, 2 s)` per take. Thumbnails fit equal 240×426 cells without distortion, four columns on `#111111`, labelled with slot, job id and verdict.
- A contact sheet writes `contact-sheet.png` plus a JSON provenance manifest under `data/exports/<episodeId>/<exportId>/`. The manifest records exact job ids, template/look versions, prompt/asset hashes, citations, dimensions and cost basis. Missing or tampered outputs block the export instead of producing a blank sheet.
- **Kept-assets export** is versioned under the same episode/export root with schema `h3-studio.episode-kept-assets.v1`, keeps slot order and filenames, and never deletes an earlier export. Both exports return safe `/files` URLs and never accept a caller-supplied output path.
- **Rough cut** plays verified current deliverables in slot order in the browser, or renders a local H.264/AAC video and provenance manifest in a new versioned export. Choose whether missing slots block, are skipped, or become silent slates, and choose a canvas aspect and fit or fill scaling. Rendering runs in the background without a provider call or charge; a server restart interrupts its status, but completed renders remain available from the rough-cuts history endpoint. Repeated requests for the same episode return the active task (202); requests for another episode return 409 busy until it finishes. Hash mismatches always block the render.
- **Finishing a rough cut.** Sound is levelled by default: every segment is measured and brought to −14 LUFS. When that gain would push the true peak past −2 dBTP, a 4×-oversampled limiter takes off up to 6 dB of peak; a clip that would need more (usually one whose loudness comes from a few short bursts) lands under the target rather than being crushed. Turn levelling off to keep each take's own level. The rough-cut plan marks kept takes with no audible sound (`silent`), so a take that should speak can be switched to its frozen voice first. **Source credits** show each slot's frozen citation for the slot's first 4 seconds, at the top of the frame by default (clear of a presenter's mouth) or as a lower third above the captions (ffmpeg needs drawtext). The **show package** is one intro, one outro and one music bed shared by every episode. Intro and outro are videos of 0.5–30 s, uploaded or taken from a finished take; music is audio of 1 s–30 min. Each is copied into the managed asset store when chosen and verified by hash before a render uses it. The intro and outro are fitted to the episode canvas; the music loops under the slots only, at −28 LUFS, with a short fade at each end. Captions move past the intro. The manifest records each segment's measured loudness, gain and limiting, each credit and its position, and the show files' hashes.
- **Captions** estimate timing from the take's frozen script and verified voice audio, and label it estimated until edited. In Assemble, adjust times and text, split or merge cues, save, or reset to the estimate. A notice identifies H3-native soundtracks, whose speech may not match voice timing. Rough-cut exports include episode and available per-slot SRT and WebVTT files, with optional caption burn-in when ffmpeg has the subtitles filter. Save edits before rendering; missing frozen voice evidence prevents estimation. No new voice request is made.
- Main takes created before output hashes were recorded cannot be verified and are blocked from these exports. If the take has a verified selected delivery variant, that variant can still be exported. The studio does not treat a newly calculated hash of an old file as proof of its original contents.

## License

RenderHaus is licensed under [AGPL-3.0-only](LICENSE).
