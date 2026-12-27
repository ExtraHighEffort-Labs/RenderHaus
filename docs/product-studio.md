# You built the product. Now show it off.

Product Studio expands RenderHaus for developers, creators and indie founders. The editor, timeline data and renderer live in the open-source app. No cloud account or paid key is needed for local editing and export.

## Where to start

Open **Product Studio** at `/studio`. Choose a starting point and a brand kit. The Launch template makes a 30-second cut with a title, 24 seconds of product footage and a closing line. Walkthrough gives the whole cut to the demo. Feature uses a split view and a camera push. You can change every scene, including those created by an agent.

The original cinema workflow stays available. Video Studio directs shots and keyframes, Recast and Voice produce takes, and Episodes handles slots, keepers, trims and rough cuts. Start a production from an episode to copy its selected kept deliveries and trims in order. The episode stays intact. Use **From Library** to add an individual completed take.

| Area | Existing foundation | Product Studio adds |
| --- | --- | --- |
| Capture | Uploaded media, generated takes, hashed assets | Window, display or tab recording, scripted browser tours, pointer marks and local highlight detection |
| Motion | DoP prompts and storyboard keyframes | Timed camera and title tracks, editable templates, transitions, callouts, masks and animated mascots |
| Continuity | Shows, character looks and elements | Reusable kits and reusable scenes with independent snapshots |
| Audio | BYOK voice jobs, timestamps, captions and budget checks | Brand voice, fixed-duration effects, cue placement, mixing and editable production captions |
| Delivery | Episode assembly, selected delivery and rough cuts | Multiple aspect ratios from one revision, MP4, subtitles and a static Pages demo |
| Agents | Shared HTTP API, local and remote MCP transports | Twelve production tools using the editor’s own save, render and media paths |

## Edit a cut

1. Choose **Record screen** on HTTPS or localhost. Pick a tab, window or display in the browser chooser. Audio availability depends on the chosen surface. Stop sharing to finish. The recording uploads to this studio. Keep the editor open during recording. Each recording runs up to two minutes and each upload can be up to 200 MiB. Use **Import media** for MP4, WebM, MOV, MKV, M4V, PNG, JPEG, WebP, MP3, WAV, AAC, M4A, FLAC or Ogg.
2. Choose a scene, then choose its source. Replacing footage resets its trim in point. A short replacement holds its last frame. Existing masks, cues, camera frames and following scenes remain editable. Review timing, alignment and masks after any source change. Exports reuse verified, unchanged video segments from the private `scene-cache` directory and rebuild the mix. Changing timing, branding or burned captions can invalidate additional scenes.
3. Use **Motion** to detect localized changes in footage. The detector samples four grayscale frames per second, ignores large cuts and proposes editable focus marks. These are visual estimates. Scripted browser actions carry measured positions and times. For an external app, pause and click on the preview to add a click or enter coordinates directly. Add labels to make callouts and chapter links.
4. Frame and mask coordinates run from 0 to 1 on the source. Keyframes override automatic following. Add a frame at each end of a move, then adjust pan, zoom, opacity, headline position and easing. Drag across the paused source to cover an area. Masks follow the source through every camera move. Use **cover** for confidential content. Blur only obscures detail. Originals and earlier revisions stay in the private workspace. Review the exported file before publishing.
5. In **Brand**, choose a palette, typeface, logo, mascot, motion style, easing, voice, stability, similarity and click or transition sounds. Use a still mascot or a looping video. The mascot track stays silent. Import assets before selecting them. Saving a kit makes it available to other cuts. Reapply the kit to update an earlier project. **Save reusable scene** keeps a complete visual component including its media references.
6. In **Audio**, enter the script and review the quote before submitting. Sound effects use the [ElevenLabs fixed-duration endpoint](https://elevenlabs.io/docs/api-reference/text-to-sound-effects/convert) and a captured [API list price](https://elevenlabs.io/pricing/api) of $0.12 per minute. A sound effect checks the monthly ElevenLabs dollar ceiling against the provider’s total spend and outstanding reservations. Speech uses the existing character cap. Dry run simulates both locally. A timed voice take uses character alignment when available. Without it, a script and measured duration yield estimated captions. There is no automatic transcription of arbitrary imported speech.
7. Choose kit sounds for automatic placement, or add a sound at the playhead. The final mix lowers the footage, background and effects under speech, then limits peaks. The editor approximates the mix. Lengthen the timeline if narration would be cut off. Durations are in seconds and captions use the full production clock.
8. **Save** records a new revision. The editor can load an earlier revision as a draft. A conflicting save leaves the current document intact. Reopen the latest revision or use **Save copy**. Save before navigating away.

## Direct a demonstration

Open **Motion → Automatic camera**. Choose a preset, then **Plan camera**. The list shows grouped interactions, reading holds and any shot too short for the requested hold. Select a time to check the source at that point. Apply the plan to the draft, play it back, then edit the keys or choose **Undo camera**. **Save** creates a revision. To use the same settings on later productions, choose **Use as kit default** and save the kit under **Brand**.

| Preset | Intensity | Lead | Hold | Shutter |
| --- | --- | --- | --- | --- |
| steady | 36% | 1.05 s | 2 s | 28% |
| guided | 65% | 0.8 s | 1.35 s | 34% |
| brisk | 90% | 0.56 s | 0.85 s | 42% |

Lead adjusts the time allowed for a move. Hold reserves time to read after an action. Neighboring clicks can share one view. A fast sequence may require a wider shot to keep all the controls visible. Zero intensity locks a contained overview. Shutter is the fraction of a frame exposed during export. A zero shutter disables temporal sampling. The editor previews framing without the export blur.

New window recordings with interaction evidence and new briefs with marks get independent YouTube and TikTok tracks. Older productions keep their framing. Use the format picker to direct one cut or choose both layouts together. Each uses its own recording, trim, aspect ratio and visible area. Replan after moving an interaction or replacing footage. Check privacy masks independently.

**Detect screen changes** analyzes the local recording at four samples per second, including retimed source frames. Click bounds, pointer stops and timed highlights also guide framing. The detector estimates where the screen changed and can miss very brief events or follow unrelated animation. Disable detection or add a focus mark for more control. Desktop sharing provides pointer positions only on supporting browsers. It never reports native click events from another app.

The director supports one visible screen in a static rectangular clip, with optional translation. Animated screen transforms, multiple screens and shots with a protected boundary retain their authored cameras. A screen-space graphic can cover the intended subject. Review the actual composition before export.

### Camera control over MCP

For a new website walkthrough, include `"direct":{"name":"Feature tour","formats":["youtube","tiktok"],"settings":{"preset":"guided"}}` in `production_record`. The result includes the saved production ID, revision, editor URL and plans. With `capture:"lossless"`, RenderHaus maps the 60 fps paint strip back to elapsed time. The response includes `timedMarks` in elapsed seconds and the original `marks` in strip seconds. For a live capture passed to `production_compose`, put settings in `brief.camera` or pass `false` to keep the old follow behavior.

For an existing scene, call `production_camera` with the production ID, zero-based scene index and desired formats.

```json
{
  "action": "plan",
  "id": "<production id>",
  "sceneIndex": 0,
  "formats": ["youtube", "tiktok"],
  "analyze": true,
  "settings": { "preset": "guided", "intensity": 0.6, "lead": 0.9, "hold": 1.6, "shutter": 0.32 }
}
```

- `inspect` reads the stored tracks and interaction evidence. `plan` returns proposed keys, group times, regions, notes and the formats needing replacement. Neither writes a revision.
- Repeat the request using `apply` with the reviewed `revision`. Include `replace:true` to replace existing framing. Adjust a preset or pass partial settings to refine the plan. For one format, optional `targets` replace interaction evidence on apply. Each target has scene-relative `at`, normalized `x` and `y`, and optional `kind`, `label`, `hold` and normalized `region` in left, top, width, height order.
- To edit a single track, call `edit` for one format with the latest revision and the full key list from `inspect`. Simple tracks use `frames` with `at`, `x`, `y`, `zoom` and `ease`. Precision compositions use `camera` tuples of seconds, scale, left, top and easing. The easing belongs to the arriving key. Changes leave the other format and all earlier revisions intact.

## Follow an action through to its result

In **Motion → Direct from results and narration**, choose whether to follow spoken words, add visual emphasis, apply the kit or insert its character. **Plan direction** reviews a draft without saving it. **Replace selected tracks** applies that draft. Use **Undo** or **Redo** in the header for recent edits. **Save** creates a new revision. Load an earlier revision as a draft to recover after reopening.

For a web recording, the agent can opt in to reading specific, public output elements on either side of an action. This works with buttons, menus and the `slide` action for horizontal range inputs. Only select demo data that is safe to include in the editable project, including its history. The recorder stores up to 100 characters per watched result. The optional `publicDiagnostics` flag includes a short sample of page text on a selector failure. Leave that off when recording private content.

```json
{
  "action": "slide",
  "selector": "#quantity",
  "value": 12,
  "label": "Quantity",
  "waitMs": 600,
  "observe": [
    { "selector": "#total", "label": "New total", "phrase": "new total", "priority": 1 }
  ]
}
```

The recorder returns normalized control bounds, elapsed drag endpoints and changed outputs. Set `direct` to create the editable production. When assembling a different timeline, preserve the action time and the result time in scene seconds. Choose distinct targets for independently recorded layouts. For imported clips the local pixel detector supplies change estimates. It cannot infer the business meaning of a number. Use **Interaction evidence** to identify a region, set a preferred hold, give it a spoken phrase or choose an explicit emphasis type.

With a narration attached, use `production_direct` to inspect or plan one scene. It reads the saved caption words, maps them to the scene clock, matches phrases without punctuation or case, and prefers the nearest matching phrase. Without word alignment it estimates from caption duration. Without a transcript it follows interactions. Results wait for the corresponding screen change. Another action can invalidate a stale result. Physical click times stay fixed. A named transition phrase times the end of a reveal at the start of that phrase, subject to the start of the scene.

Inside **Motion**, expand **Match interactions to words** to set a phrase, result priority, reading time and preferred effect for each event. Review the timed cue list for each layout before applying. **Keep my camera keys** (`preserveCamera: true`) lets you regenerate the other tracks around an authored camera. The plan still reports a suggested camera for comparison and returns the retained track in `preserved`. Check the framing at each cue when keeping manual keys.

```json
{
  "action": "plan",
  "id": "<production id>",
  "sceneIndex": 0,
  "formats": ["youtube", "tiktok"],
  "style": true,
  "narration": true,
  "emphasis": true,
  "sound": true,
  "transitionPhrase": "watch this"
}
```

Use `apply` with the reviewed revision and `replace:true` for existing tracks. One call saves both layouts in one revision. The first selected layout supplies timing for the shared sound track. Use `inspect` for current keys, accents and transitions. To undo a saved change, `restore` with the current `revision`, earlier `restoreRevision` and `replace:true` copies the **entire production** into a new revision. The previous revisions remain readable. Use `production_document` to edit individual tracks or fields.

**Brand → Production style** saves caption typography, colors, transition timing, an emphasis preference, character entrance and result sound with the kit. For a vector character, supply a motion composition with no recorded shots or external media. Its viewport defines the drawing bounds. Insertion copies the rig into regular editable layers and channels. Use **Motion** to adjust generated cues or mark an accent manual so replanning preserves it. Each source-space cue supports a time interval, region, easing and scale. Available treatments are highlight, spotlight, underline, arrow, callout and number. Numeric counters also support prefix, suffix and decimal places. Automatic placement skips conflicting manual accents and masked regions. Review masks before export.

## Deliver to social platforms and GitHub Pages

The preview picker switches framing, type layout and spacing. Use the per-format controls in **Scene** to override a crop, zoom, headline or type size. Use contain to preserve the whole interface, or cover to fill the available frame. Verify destinations independently before sharing.

| Preset | Frame |
| --- | --- |
| YouTube | 1920 × 1080 |
| TikTok, Instagram Reels and YouTube Shorts | 1080 × 1920 |
| Instagram feed | 1080 × 1350 |
| X | 1600 × 900 |
| Square | 1080 × 1080 |

**Save & export** renders the selected revision as H.264 with AAC at 30 or 60 fps. Captions also ship as SRT and VTT. Select **GitHub Pages demo** for a ZIP containing a static player, chapter navigation, labeled interactions, the first selected MP4 and optional captions. Unpack the ZIP into a Pages publishing folder. Relative paths support project subdirectories. No server, tracking scripts or external media are required. The ZIP excludes raw footage and project metadata. Keep the private studio data directory backed up for editing.

## Precise motion and sound

- **Brand** accepts licensed TTF, OTF, WOFF and WOFF2 fonts under 5 MiB. Files live in the workspace database. Each font has a content-derived family name so different versions can coexist. Select the font on the kit or on individual text layers. The preview uses browser font metrics. Final rendering uses Skia.
- **Scene → Adjust this format** can replace the recording and trim independently for each format. For a multi-shot track, select the format, then use **Motion → Create motion tracks**. This switches that format to an explicit shot list and layer stack. Configure each required output before exporting.
- **Recorded shots** map scene-local seconds to exact source frame numbers. A second key at the same time creates a jump. Use an original import for high-resolution screen captures. A browser proxy is made separately and the original is used for rendering. The camera interpolates logarithmic scale and projected top-left position to preserve the zoom pivot.
- **Motion** has camera, pointer, layer, scalar animation, subtitle and full document controls. A numeric property can be a constant or a link written as `[channel, multiplier, offset]`. Scalar keys use `[seconds, value, easing]`. Vector layers can be parented, clipped, retimed, transformed and animated without embedding executable code. **Source** edits the complete active composition as validated JSON. Apply before saving.
- **Audio** supports editable mono sources on a stereo timeline with placement, trims, fades, speed, low-pass filtering, peak or RMS leveling, pan, looping, voice leveling, ducking and limiting. The mix replaces simple audio when enabled. Its preview uses the same local mixer as export. Subtitle words can have individual start and end times and an emphasis flag. Hide a caption on screen while retaining it in the subtitle files.
- **Export** sets the project's native frame rate and the shutter angle for motion compositions. Frame proofs can be requested through MCP with `reviewFrames`, an array of up to 60 frame indices starting at zero. The compositor samples time inside the shutter interval, including during retiming and cursor animation. A proxy preview omits this extra sampling.

The MCP document schema describes `fps`, `shutter` (fraction of a frame), `mix` and `scenes[].variants[format].composition`. Use `production_import` with `original: true` for a native recording or with a font filename for a typeface. Use `production_document` to save the composition, then `production_export` and `production_status` as usual. The complete schema and interpolation rules are in `src/shared/motion.ts`.

Use **Motion → Layers → Add rolling counter** for mechanical number wheels. Edit the count in **Channels**. The `digits` property pads small values with zeros. A channel can count up or down, and the higher wheels advance as the units roll over.

For word highlighting, choose **Motion → Subtitles → marker** and set the maximum line width for this composition. Attaching aligned speech supplies editable word times and omits square-bracket delivery instructions from the visible captions. The original script stays intact. Check word times after splitting or moving a voice clip.

## Agent recipe

Both MCP transports use the same tool names. Run `npm ci` and `npm run build`, then follow [MCP setup](../README.md#run-from-claude-code-mcp). Use the current bundled client when working remotely. For automated web recording install Chrome or Edge and FFmpeg on the MCP client machine. Set `RENDERHAUS_BROWSER` to the executable if it is outside the common install locations. The client runs a fresh temporary profile and uploads the recording. Only use an authorized test app and publishable demo data. Selectors must identify visible elements. The recorder does not launch arbitrary executables or reuse a signed-in browser.

1. Call `production_catalog` and choose the existing kit. Use `production_import` to bring in additional files. For a desktop application, create the cut first and call `production_record` with `desktopProductionId` and zero-based `sceneIndex`. Open its link to select the window and save. Reload with `production_document`. Window sharing requires the operator's browser consent.
2. For a website, use `production_record` with the app URL and actions. An example for a local fixture follows.

   The default `live` capture keeps elapsed time. Set `capture` to `lossless` when you need to zoom into small controls or retime a walkthrough. RenderHaus records Chrome paint updates and settled action frames in a lossless RGB video. The 60 fps source strip omits idle time. Each pair in `frameMap` maps elapsed seconds to a source frame. For an exact hold, repeat a checkpoint's frame number at both ends of the hold in a shot's `frames`. Use `density` from 1 to 3 for extra pixels, up to 12 megapixels per frame. Enter the CSS width and height as the composition viewport. Keep each recording under 1,800 frames, 320 MiB of input PNGs and 200 MiB encoded.

   Use `ready` to wait for a visible selector before recording. Set `sameOrigin` for a self-contained demo. The recorder limits page requests to that origin and inline data. Use an isolated workspace with synthetic data. Never supply login secrets. The `select` action accepts a native option value in `text`. The `frame` action centers a target without clicking it. On any action, `watch` accepts a list of CSS selectors. Each checkpoint returns the corresponding viewport rectangles in CSS pixels as `[left, top, width, height]`, with null for offscreen or missing controls.

```json
{
  "url": "http://127.0.0.1:3000",
  "actions": [
    { "action": "click", "selector": "#knowledge", "label": "Open Project Knowledge", "waitMs": 1600 },
    { "action": "type", "selector": "#search", "text": "Design notes", "label": "Find a reference", "waitMs": 2000 }
  ]
}
```

3. Pass a `brief` to `production_compose` with `name`, `feature`, `kitId`, `script`, `template: "launch"`, `seconds: 30`, `source` set to the returned media ID, and the recorded `marks`. Keep marks within the footage scene. Use a longer duration or the walkthrough template for longer takes. Short takes hold on the last frame with editable focus moves. Record enough activity for the full tour when possible.
4. Read or edit with `production_document`. Send the full edited `production` with its `id` and current `revision`. Update just the relevant scene's source to replace an outdated segment. `production_focus` suggests marks for existing footage. Kit and component documents use the same save lifecycle.
5. Call `production_audio` with `id`, `revision` and `step: "estimate"`. For sound design add an `effect` object containing `text` and `seconds`. After spend approval, repeat with `step: "submit"`, the matching `quoteId` and a unique `idempotencyKey`. Use `job_wait` and then `production_attach` with the completed `jobId` and target `narration`, `bed`, `clickSound` or `revealSound`. Use the returned revision for subsequent edits.
6. Send the final `id`, `revision`, `formats: ["youtube","tiktok"]` and `pages: true` to `production_export`. Poll `production_status` with the returned `exportId`. Supply a local `directory` once to download the completed files into a new subdirectory. The saved production stays available at its editor link.

For a caption review before encoding video, read a saved production with `production_document` and `includeSubtitles: true`. The response includes `subtitles.srt` and `subtitles.vtt` with the exporter's timestamps and escaping.

## Limits

A production has up to 50 scenes and ten minutes of running time, with 0.5–120 seconds per scene. One workspace renders one production at a time. Keep the studio process running during export. After an interrupted render, the stale status expires in 15 minutes. Build and test with the same Node and FFmpeg prerequisites as the main studio. The opt-in `test/production-browser.mjs` exercises the bundled client and web editor on synthetic data in an isolated browser.
