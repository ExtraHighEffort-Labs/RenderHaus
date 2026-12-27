# MiniMax-H3 API: research notes for a TypeScript client

Scope: base video model `MiniMax-H3` only. The premium variant is excluded and its identifiers are not recorded in this file.
Retrieved 2026-10-20 via WebFetch/WebSearch only. No API calls were made.

**Retrieval caveats**
- The WebFetch tool caps quotations at 125 characters and, on several pages, returned a model-written summary instead of page text. Field names, enums, limits, paths and URLs were cross-checked against the OpenAPI document (`/docs/api-reference/video/generation/api/v2-video-generation.json`) where possible.
- JSON blocks marked **[FETCH-REPRODUCED]** came from fetch output rather than a raw copy. Byte-check them against the live page before using them as test fixtures.
- Anything marked **INFERRED** is my inference, not something the docs state.
- The docs index is `https://platform.minimax.io/docs/llms.txt`. Per-page markdown is available by appending `.md` to a page URL.

---

## 1. Host, authentication, headers

Source: https://platform.minimax.io/docs/api-reference/video-generation-v2-create ; https://platform.minimax.io/docs/api-reference/video-generation-v2-query ; https://platform.minimax.io/docs/guides/quickstart-preparation ; https://platform.minimax.io/docs/faq/about-apis ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json

- **Base URL:** `https://api.minimax.io` (OpenAPI `servers[0].url`). Video paths sit at the host root, for example `https://api.minimax.io/v2/video_generation`. Do not put `/v1` in front of them. The quickstart lists `https://api.minimax.io/v1` as the OpenAI-compatible base, but the file endpoints are `/v1/files/...`.
- **Authorization header:** `Authorization: Bearer <API_KEY>`. The OpenAPI security scheme is `type: http, scheme: bearer, bearerFormat: JWT`.
- **Key type:** Create a Pay-as-you-go API key under Account > API Keys. The create page says the Video Generation models require "select the Pay-as-you-go API". The M Plan Subscription Key is a separate key "used for M Plan subscriptions and purchased Credits". The docs do not say whether it works for H3.
- **Content-Type:** `application/json` for JSON bodies (marked required on the H3 endpoints). Upload is `multipart/form-data`.
- **GroupId:** Not mentioned on any page fetched (quickstart, API overview, about-apis, about-account, the H3 create/query/list pages). No H3 schema has a GroupId or group_id parameter.
- **China-region base URL:** Not documented on the pages fetched.

---

## 2. Video generation with MiniMax-H3 (text, first/last frame, reference)

Source: https://platform.minimax.io/docs/api-reference/video-generation-v2-create ; https://platform.minimax.io/docs/guides/video-prompt ; https://platform.minimax.io/docs/guides/video-generation ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json

### 2.1 Endpoint
- `POST https://api.minimax.io/v2/video_generation`
- Asynchronous. 200 response: `{ "task_id": "<string>" }`. Poll with section 4.
- operationId: `videoGenerationV2Create`.

### 2.2 `model` string
- `MiniMax-H3` (exact).

### 2.3 Request body (`VideoGenerationV2Req`)

| Field | Type | Required | Allowed values / limits | Notes |
|---|---|---|---|---|
| `model` | string | yes | `MiniMax-H3` | |
| `content` | array of ContentItem | yes | Must include one non-empty `text` item | See 2.4 |
| `resolution` | string | yes | `768P`, `2K` | The schema enum is shared across models. The docs list only these two for MiniMax-H3. |
| `duration` | integer | yes | 4 to 15 | Schema enum 4–15. Examples use 5. |
| `ratio` | string | not in schema; required for text-to-video | `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | The schema has no default keyword. Prose says default `adaptive`. See 2.6. |
| `callback_url` | string | no | any URL | See 2.8 |

The body has no `watermark`, `seed`, or audio on/off field. The `extra` property is covered in GAPS.

### 2.4 ContentItem

| Field | Type | Notes |
|---|---|---|
| `type` | string | enum: `text`, `image_url`, `video_url`, `audio_url` |
| `text` | string | max 7000 characters per item |
| `image_url` | object `{ "url": string }` | |
| `video_url` | object `{ "url": string }` | reference scenario only |
| `audio_url` | object `{ "url": string }` | reference scenario only |
| `role` | string | enum: `first_frame`, `last_frame`, `reference_image`, `reference_video`, `reference_audio` |

`url` accepts one of:
- a public URL;
- `mm_file://{file_id}` (an existing platform file; see section 5);
- a base64 data URI: `data:image/<format>;base64,...`, `data:video/mp4;base64,...`, `data:audio/<format>;base64,...`.

Total request body must be 64 MB or less. The docs recommend URLs or `mm_file://` for large files, because base64 adds about 33%.

### 2.5 Modes (how to build `content`)

| Mode | `content` | Rules |
|---|---|---|
| Text-to-video (t2v) | `[text]` | `ratio` required, cannot be `adaptive`. Allowed: `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`. |
| Image-to-video, first frame | `[text, image_url(role=first_frame)]` | Role may be omitted (single image defaults to first_frame). Ratio follows the image; any other `ratio` value "does not error but is ignored and treated as adaptive". |
| Image-to-video, last frame | `[text, image_url(role=last_frame)]` | |
| Image-to-video, first and last frame | `[text, image_url(role=first_frame), image_url(role=last_frame)]` | Two images, one per role. |
| Reference-to-video (ref2v) | `[text, ...reference_image / reference_video / reference_audio]` | Any mix, within the limits in 2.7. `ratio` optional, default `adaptive`, any concrete ratio allowed. |

- Image-to-video and reference-to-video cannot be mixed. First/last-frame roles cannot be combined with any `reference_*` role.
- Mode labels: the docs do not define t2va, fl2va or ref2va as API modes. They appear only as example titles on the regeneration page (see section 3). Modes are selected by the combination of `role` values above.

### 2.6 Ratio rules
- Text-to-video: required; `adaptive` is not allowed.
- Image-to-video: the input image sets the ratio.
- Reference-to-video: optional; `adaptive` is the default.

### 2.7 Input media limits

**Images** (`image_url`)
- Formats: JPG, JPEG, PNG, WEBP, HEIC, HEIF.
- Max 30 MB per file.
- Width and height each 256–5760 px.
- Aspect ratio (w/h) 0.4–2.5.
- Count: first frame ≤1, last frame ≤1, reference images ≤9.

**Reference videos** (`video_url`, reference scenario only)
- Containers: MP4 (`.mp4`), MOV (`.mov`).
- Video codec: H.264/AVC or H.265/HEVC. Audio codec: AAC or MP3.
- Max 50 MB per file.
- Count: ≤3.
- Duration: 2–15 s per clip, 15 s total maximum.
- Width and height 256–5760 px; aspect ratio 0.4–2.5; frame rate 23.976–60.

**Reference audio** (`audio_url`, reference scenario only)
- Formats: WAV, MP3.
- Max 15 MB per file.
- Count: ≤3.
- Duration: 2–15 s per clip, 15 s total maximum.

Limit on combined media: the Video Generation guide summary says "Mixed input is capped at 12 files". The create page does not state this, so treat it as unverified.

### 2.8 `callback_url`
- Optional. On setup, the server sends a verification request containing a `challenge` field. Your endpoint must return that value unchanged within 3 seconds.
- After verification, the server POSTs status changes. The body has the same structure as the Query Task response.
- Status values: `queued`, `running`, `succeeded`, `failed`, `cancelled`.

### 2.9 Prompt
- Max 7000 characters per `text` item.
- The docs define no binding syntax for referring to specific images or videos. The H3 feature guide's gallery prompts use plain-text labels such as `Image 1: mood, setting, film grain.` These are prose conventions, not API parameters.

### 2.10 Watermark
- The create body has no watermark field. The regeneration body has `aigc_watermark` (boolean, default `false`). See section 3.

### 2.11 Example requests

Text-to-video, MiniMax-H3, 2K, 5 s, 16:9 (YAML as shown on the create page) [FETCH-REPRODUCED]:
```yaml
model: MiniMax-H3
content:
  - type: text
    text: >-
      Epic space-opera theatrical teaser: a female captain stands alone before a massive observation window as the last fleet gathers and jumps away in a blinding flash,
      the bridge shaking, leaving her behind.
resolution: 2K
duration: 5
ratio: '16:9'
```

Per the OpenAPI summary, the create page has three H3 request examples: text-to-video (2K, 5 s, 16:9), image-to-video with one `first_frame` image (2K, 5 s, adaptive), and reference-to-video with a reference video and reference audio (2K, 5 s, adaptive). Their full JSON was not returned verbatim by the fetch tool.

---

## 3. Regeneration: 768P to 2K (`MiniMax-H3`)

Source: https://platform.minimax.io/docs/api-reference/video-generation-v2-regeneration ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json ; https://platform.minimax.io/docs/pricing/overview

- **Endpoint:** `POST https://api.minimax.io/v2/video_regeneration`. Asynchronous. 200 response: `task_id`. Poll with section 4. `task_type` is `regeneration`.
- **Purpose:** Regenerates a MiniMax-H3 768P video at 2K. The page says it "does not process arbitrary videos".
- **Model:** `MiniMax-H3` (enum). The page does not mention any other model.
- **Resolution:** `2K` (enum, only value).
- **Exactly one of two body modes must be used.** Sending both or neither returns a parameter error.

**Mode A: by task ID** (`VideoRegenerationSourceTaskReq`)
- Required: `model`, `source_task_id` (string), `resolution`.
- `source_task_id` must be an existing succeeded `/v2/video_generation` task that belongs to the current account, is queryable through `/v2/query/video_generation` (created within 7 days).
- The page says this mode "Requires whitelist access". Treat it as possibly unavailable to your account.
- Optional: `callback_url`, `aigc_watermark` (boolean, default `false`).

**Mode B: by source video** (`VideoRegenerationBaseVideoReq`)
- Required: `model`, `content`, `resolution`.
- `content` must contain exactly one item with `type: "video_url"` and `role: "base_video"` (minContains 1, maxContains 1).
- The item role enum adds `base_video` to: `first_frame`, `last_frame`, `reference_image`, `reference_video`, `reference_audio`.
- The page says to "Include the same inputs used to generate the 768P source video" (the original text and media).
- Optional: `callback_url`, `aigc_watermark` (default `false`).
- `text` items in regeneration: max 40,000 characters (the create endpoint allows 7000). The page says this text must be the final prompt sent to the model, "not the original prompt from before H3-Context-IR processing."

**Source video requirements (Mode B `base_video`)**

| Item | Requirement |
|---|---|
| Audio track | Required. "Videos without audio are not supported." |
| Frame rate | 24 fps |
| Width / height | Both divisible by 32 |
| Area | 589,824 px (768×768) to 1,032,192 px (768×1344) |
| Total frames | 107–362, in steps of 17 (about 4–15 s) |
| Body | ≤64 MB total; use URLs for large files |

**Mode B example** (t2va, MiniMax-H3, 2K) [FETCH-REPRODUCED]:
```json
{
  "model": "MiniMax-H3",
  "content": [
    {
      "type": "text",
      "text": "Epic space-opera theatrical teaser: a female captain stands alone before a massive observation window as the last fleet gathers and jumps away in a blinding flash, the bridge shaking, leaving her behind."
    },
    {
      "type": "video_url",
      "video_url": {
        "url": "https://your-cdn.example.com/h3-t2va-768p.mp4"
      },
      "role": "base_video"
    }
  ],
  "resolution": "2K"
}
```

The regeneration page has three Mode B examples, titled t2va, i2va and r2va. Their content is:
- t2va: text plus `base_video`.
- i2va: text, `image_url` (`first_frame`), plus `base_video`.
- r2va: text, `video_url` (`reference_video`), `audio_url` (`reference_audio`), plus `base_video`.

**Response:** `task_id` (string). Query with section 4. The query example for a regeneration task shows `task_type: "regeneration"` and `ratio: ""`.

**Pricing (see section 8):** "Regenerate a previously produced 768P video into 2K, billed per second of the regenerated output." Input materials from the original 768P task are billed again.

---

## 4. Task lifecycle: query, list, cancel/delete

Source: https://platform.minimax.io/docs/api-reference/video-generation-v2-query ; https://platform.minimax.io/docs/api-reference/video-generation-v2-list ; https://platform.minimax.io/docs/api-reference/video-generation-v2-delete ; https://platform.minimax.io/docs/guides/video-generation ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json

### 4.1 Query one task
- `GET https://api.minimax.io/v2/query/video_generation/{task_id}`
- `task_id` is a path segment (required string). No query or body parameters.
- Only tasks from the last 7 days can be queried. A `task_id` outside that window returns "invalid task_id".
- 200 response: `{ "task": VideoTask }`.

**VideoTask fields**

| Field | Type | Notes |
|---|---|---|
| `id` | string | |
| `model` | string | |
| `status` | string | lowercase enum: `queued`, `running`, `succeeded`, `failed`, `cancelled` |
| `error` | object `{ code: string, message: string }` | present on failure, absent on success |
| `created_at` | integer | Unix seconds |
| `updated_at` | integer | Unix seconds |
| `content` | object `{ url: string }` (and `prompt` for H3-Context-IR tasks) | output video link is `content.url` |
| `resolution` | string | output resolution |
| `duration` | integer | output duration in seconds |
| `usage` | object | returned only after success |
| `ratio` | string | may be empty |
| `task_type` | string | `generation`, `h3_context_ir`, `regeneration` |
| `modality` | string | `video` (generation, regeneration) or `text` (H3-Context-IR) |

`usage` fields (all integers): `total_seconds`, `input_seconds`, `output_seconds`, `input_image_count`, `input_audio_seconds` (omitted when there is no reference audio), `total_tokens`, `prompt_tokens`, `completion_tokens`. The page says video tasks report seconds and H3-Context-IR tasks report tokens. The regeneration example (see GAPS) reports tokens.

**Output URL:** `content.url` is "time-limited". The docs give no expiry period. To refresh an expired URL, re-query the task.

**Polling:** The Video Generation guide recommends a polling interval of 10 seconds. Its example treats `failed` and `cancelled` as terminal failure states.

**Success response** [FETCH-REPRODUCED from the create page, the Query Task example]:
```json
{
  "task": {
    "id": "424010985738629",
    "model": "MiniMax-H3",
    "status": "succeeded",
    "created_at": 1785125529,
    "updated_at": 1785125946,
    "content": {
      "url": "https://your-cdn.example.com/h3-generated-2k-output.mp4"
    },
    "resolution": "2K",
    "duration": 5,
    "usage": {
      "total_seconds": 5,
      "input_seconds": 0,
      "output_seconds": 5,
      "input_image_count": 0
    },
    "ratio": "16:9",
    "task_type": "generation",
    "modality": "video"
  }
}
```

Failure example (OpenAPI summary): status `failed`, `error.code` `"1026"` with a sensitive-content message, and an empty `usage` object.

### 4.2 List tasks
- `GET https://api.minimax.io/v2/query/video_generation`
- Query parameters (all optional):

| Name | Type | Notes |
|---|---|---|
| `page_num` | integer | starts at 1 |
| `page_size` | integer | example 20; max not stated |
| `filter.status` | enum | `queued`, `running`, `succeeded`, `failed`, `cancelled` |
| `filter.task_ids` | array of string | |
| `filter.model` | string | e.g. `MiniMax-H3` |
| `filter.task_type` | enum | `generation`, `h3_context_ir`, `regeneration` |

- 200 response: `{ "items": VideoTask[], "total": integer }`. Both cover tasks from the last 7 days only.

### 4.3 Cancel or delete a task
- `DELETE https://api.minimax.io/v2/video_generation/{task_id}`
- Path parameter `task_id` (string, required). No body.

| Current status | Result |
|---|---|
| `queued` | becomes `cancelled`. The page says no charge (processing has not started). |
| `running` | error (cannot cancel while processing) |
| `succeeded` | task record is `deleted` |
| `failed` | task record is `deleted` |
| `cancelled` | error |

- 200 response: `{ "task_id": string, "action": "cancelled" | "deleted", "status": "cancelled" | "deleted" }`.
- The page does not say whether deleting a task removes the output file at `content.url`.

---

## 5. File API (inputs and reference media)

Source: https://platform.minimax.io/docs/api-reference/file-management-upload ; https://platform.minimax.io/docs/api-reference/file-management-list ; https://platform.minimax.io/docs/api-reference/file-management-retrieve ; https://platform.minimax.io/docs/api-reference/file-management-retrieve-content ; https://platform.minimax.io/docs/api-reference/file-management-delete

### 5.1 Upload
- `POST https://api.minimax.io/v1/files/upload`
- Content-Type `multipart/form-data`.
- Multipart fields: `purpose` (string, required, enum below); `file` (binary, required).

**`purpose` values (upload):**

| Value | Description | Formats |
|---|---|---|
| `voice_clone` | voice cloning source | mp3, m4a, wav |
| `prompt_audio` | sample audio for voice cloning | mp3, m4a, wav |
| `t2a_async_input` | text for async long TTS | not specified |
| `video_understanding` | video for multimodal understanding, referenced in chat as `mm_file://{file_id}` | MP4, AVI, MOV, MKV |
| `video_generation_input` | input materials for video generation (first-frame image, reference image, reference video, reference audio) | see below |

**Limits for `video_generation_input`:**
- Image: jpg, jpeg, png, webp, heic, heif. Max 30 MB.
- Reference video: mp4, mov. Max 50 MB.
- Reference audio: wav, mp3. Max 15 MB.
- Files are validated on upload. Invalid files are rejected with HTTP 400 and not retained.
- No size limits stated for other purposes.

**Response (200):**
```
{ "file": { "file_id": <integer, int64>, "bytes": <integer>, "created_at": <integer, Unix seconds>, "filename": <string>, "purpose": <string> },
  "base_resp": { "status_code": <integer>, "status_msg": <string> } }
```
The schema types `file_id` as int64. The response example shows a placeholder `${file_id}` (see GAPS).

**Retention:** `video_generation_input` files are valid for 7 days. After expiry, generation returns "file expired" and the file must be uploaded again. `video_understanding`: up to 7 days.

### 5.2 Reference a file in a generation
- In H3 `content[].url`, use `mm_file://{file_id}` (documented in the create body). The docs do not say which `purpose` values are accepted in that form. INFERRED: `video_generation_input` files.

### 5.3 List files
- `GET https://api.minimax.io/v1/files/list`
- Query: `purpose` (string, **required**): `voice_clone`, `prompt_audio`, `t2a_async_input`, `video_generation_input`. No pagination parameters are documented.
- 200 response: `{ "files": [ { file_id, bytes, created_at, filename, purpose } ], "base_resp": {...} }`.

### 5.4 Retrieve file metadata
- `GET https://api.minimax.io/v1/files/retrieve`
- Query: `file_id` (integer int64, required). The docs say it "Accepts IDs returned by video generation and asynchronous speech synthesis tasks". The H3 query response returns no file_id (see GAPS).
- 200 response: `{ "file": { file_id, bytes, created_at, filename, purpose }, "base_resp": {...} }`.
- No `download_url` is in the schema. The example contains a placeholder `download_url`, which the docs do not define.

### 5.5 Retrieve content
- `GET https://api.minimax.io/v1/files/retrieve_content`
- Query: `file_id` (integer int64, required).
- Only a 200 response is documented. The content type is declared `application/json` but the schema is a binary string. The docs do not say whether the body is raw bytes or JSON-wrapped. Redirect behaviour and expiry are not documented.

### 5.6 Delete file
- `POST https://api.minimax.io/v1/files/delete`
- Body (JSON, `Content-Type: application/json`): `file_id` (integer int64, required); `purpose` (string, required, enum `voice_clone`, `prompt_audio`, `t2a_async`, `t2a_async_input`, `video_generation`).
- 200 response: `{ "file_id": integer, "base_resp": {...} }`.
- The docs do not say whether deleting a file affects running or finished tasks.

---

## 6. Errors

Source: https://platform.minimax.io/docs/api-reference/errorcode ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json ; https://platform.minimax.io/docs/api-reference/video-generation-v2-query ; https://platform.minimax.io/docs/api-reference/file-management-upload

### 6.1 H3 endpoints: HTTP error body
The H3 endpoints (create, query, list, delete, regeneration, H3-Context-IR) return this body on errors:
```
{ "type": "error",
  "error": { "type": "<error_type>", "message": "<string>", "http_code": "<string>" },
  "request_id": "<string>" }
```
(The OpenAPI schema is named `OaiError`.)

| HTTP | `error.type` | Meaning | Endpoints (per OpenAPI) |
|---|---|---|---|
| 400 | `bad_request_error` | invalid parameters (e.g. no non-empty text item) | all |
| 401 | `authorized_error` | authentication failed | all |
| 402 | `insufficient_balance_error` | insufficient balance or quota | create only |
| 422 | `unprocessable_entity_error` | input contains sensitive content | create only |
| 429 | `rate_limit_error` | rate limit reached | all |
| 500 | `server_error` | internal server error | all |
| 529 | `overloaded_error` | listed in the shared schema; not in the create table | query and list pages mention it |

The number in parentheses at the end of `message` is an internal code. Examples: `2013` invalid params, `1004` login failure, `1002` rate limit, `1000` internal error, `1026` sensitive content, `1008` insufficient balance.

### 6.2 `base_resp.status_code` table (legacy and file endpoints)
Source: errorcode page (23 codes). Summary of the page's table:

| Code | Meaning |
|---|---|
| 1000 | Unspecified server-side failure |
| 1001 | Request timed out |
| 1002 | Request rate too high (RPM) |
| 1004 | Authorization failed (token invalid or mismatched, or login cookie missing) |
| 1008 | Insufficient account balance |
| 1024 | Internal error |
| 1026 | Input flagged by sensitive-content check |
| 1027 | Output flagged by sensitive-content check |
| 1033 | Backend system failure |
| 1039 | Token limit reached (TPM) |
| 1041 | Connection limit reached |
| 1042 | Input has too many invisible or illegal characters |
| 1043 | ASR similarity check failed (voice cloning) |
| 1044 | Clone prompt similarity check failed (voice cloning) |
| 2013 | Invalid parameters or input format error |
| 20132 | Invalid samples or voice_id |
| 2037 | Voice duration outside allowed range |
| 2039 | Duplicate voice clone voice_id |
| 2042 | No access to the specified voice_id |
| 2045 | Sudden change in request rate |
| 2048 | Prompt audio too long (under 8 s) |
| 2049 | Invalid API key |
| 2056 | Usage limit exceeded for the current 5-hour window |

The file endpoints document a subset, with some different wording (for example `1026` "Image description contains sensitive content" on upload).

HTTP-to-code mapping for `base_resp`: not documented.

---

## 7. Account and balance

Source: https://platform.minimax.io/docs/faq/about-account ; https://platform.minimax.io/docs/api-reference/api-overview ; https://platform.minimax.io/docs/guides/quickstart-preparation ; https://platform.minimax.io/docs/api-reference/video/generation/api/v2-video-generation.json

- **No balance, quota, or key-validation endpoint is documented.** Balance is viewed in the console at `https://platform.minimax.io/user-center/payment/balance`.
- **Cheapest validation (INFERRED):** `GET https://api.minimax.io/v2/query/video_generation?page_num=1&page_size=1` with the Bearer key. An invalid key returns 401 `authorized_error` (documented for the list endpoint). The OpenAPI table says 402 applies to create only, and the docs contain no billing statement for list or query.
- Video RPM limits still apply to this call (see section 9).

---

## 8. Pricing (MiniMax-H3)

Source: https://platform.minimax.io/docs/pricing/overview

**Generated output** (table header: "Model / API | Resolution | Billing Rules | List Price")
- `MiniMax-H3 | 768P | Billed per second | $0.08 / second`
- `MiniMax-H3 | 2K | Billed per second | $0.13 / second`

**Input materials** (table header: "Model / API | Material Type | Billing Rules")
- `MiniMax-H3 | Audio | Free`
- `MiniMax-H3 | Image | First 5 images free; $0.04 per additional image`
- `MiniMax-H3 | Video | Billed by input video duration and output video resolution: 2K $0.13/sec, 768P $0.08/sec`

**Regeneration** (billing label `MiniMax-H3-Regeneration`; the API `model` string is `MiniMax-H3`)
- Output: `MiniMax-H3-Regeneration | 768P → 2K | Billed per second of the regenerated output | $0.05 / second`
- Input audio: `Free`
- Input image: `First 5 images free; $0.025 per additional image`
- Input video: `Billed by input video duration from the original 768P task: $0.05 / second`

**H3-Context-IR** (billing label `MiniMax-H3-Context-IR`; token-based)
- `$0.90 / M tokens` input; `$3.60 / M tokens` output.

**Footnotes and FAQ (quoted):**
- "H3 video output and input media are billed separately. Images beyond the free allowance incur an additional charge."
- "Input video is billed based on its duration and the output resolution."
- "If you regenerate a video, the input media from the original task is billed again."
- "Need H3? Use the pay-as-you-go API, or contact sales for a custom plan."
- "Video packages support Hailuo video models. MiniMax H3 is not supported yet" (Video Packages do not cover H3.)

**Confirmation of the figures given in the task brief:**
- Output $0.08/sec at 768P: confirmed.
- Output $0.13/sec at 2K: confirmed.
- Input video billed per second at the output rate: confirmed. The row is priced by input duration and output resolution, at the same per-second rates (2K $0.13, 768P $0.08).
- Audio references free: confirmed.
- First 5 reference images free, then $0.04 each: confirmed. The page does not say whether the free allowance is per task, per account, or per period.
- 768P to 2K regeneration at $0.05/sec: confirmed (per second of regenerated output). Input materials are billed again, and reference images beyond the first 5 are $0.025 each on regeneration.

Rows for other models on the pricing page are outside this file's scope.

---

## 9. Rate limits and concurrency

Source: https://platform.minimax.io/docs/guides/rate-limits

| API | Model | RPM | Max inflight tasks |
|---|---|---|---|
| Video Generation V2 | `MiniMax-H3` | 300 | 30 |

- The page lists no video TPM for this row.
- "Max inflight tasks" is the only concurrency figure documented. The page does not define the column. INFERRED: it caps concurrent non-finished tasks (queued plus running).
- No endpoint-level breakdown: the page does not list limits for regeneration, H3-Context-IR, query, list or file APIs separately.
- Header names (`x-ratelimit-*`) are not documented. 429 behaviour and retry guidance are not documented beyond the error codes.
- The page says limits "depend on the model and interface you use" and directs higher-limit requests to api@minimax.io.

---

## GAPS / AMBIGUITIES

Items asked for that the docs do not document, or where the docs conflict. Nothing below has been filled in with a guess unless it is marked INFERRED.

**Requested capabilities not documented**
1. **Video-to-video, character replacement, recasting of people in existing footage:** Not documented. The H3 feature guide claims editing of "characters, objects, scenes, sound, and pacing", but it names no API parameter or mode. The only video-in path is `reference_video` (2–15 s clips, up to 3, 15 s total) inside reference-to-video, and the docs do not say whether the output preserves the reference video's motion, camera, cuts or soundtrack. Regeneration (section 3) only re-renders an H3 768P output at 2K. The Video Agent template list has no replacement or recast template.
2. **Named modes t2va, fl2va, ref2va:** Not API modes. The docs use only "t2va", "i2va" and "r2va" as example titles on the regeneration page. "fl2va" appears nowhere. The implemented modes are the role-based combinations in section 2.5.
3. **Audio generation control:** Not documented. The create body has no audio on/off field and no spoken-line field. Audio is referenced only through `reference_audio` (WAV/MP3, 2–15 s, ≤3, 15 s total). The release-notes summary says H3 "understands creative intent across multimodal context — text, image, video, and audio". The regeneration page requires that a source video has an audio track ("Videos without audio are not supported"). INFERRED from those statements and the query usage field `input_audio_seconds`: H3 output includes audio. The docs never state this directly.
4. **Voice matching:** The OpenAPI example for reference-to-video uses "a spoken line that matches a reference audio's voice". No parameter defines this beyond the reference audio input.
5. **Watermark on create:** Not in the create body. Only regeneration has `aigc_watermark` (default `false`).
6. **Callback security:** The verification flow is documented (`challenge` echoed within 3 s). No signature or auth header on callbacks is documented.
7. **Output file ID for H3 results:** The H3 query response gives only `content.url`, with no `file_id`. The file API's retrieve endpoint says it "Accepts IDs returned by video generation ... tasks", and the create body's `mm_file://{file_id}` is described as accepting "a previous output". How to get a file_id for an H3 output is not documented.
8. **Output URL expiry:** `content.url` is "time-limited". No period is stated.
9. **GroupId:** Not documented anywhere fetched. No schema uses it.
10. **China-region base URL and endpoint:** Not documented on fetched pages.
11. **Video concurrency beyond "Max inflight tasks: 30":** Not defined. No video TPM. No 429 or retry guidance.
12. **Free allowance scope:** Whether "First 5 images free" applies per task, per account or per period is not stated.
13. **Input video duration:** The docs give 2–15 s per clip and 15 s total, not the 5–30 s range in the brief. The brief's "no single shot over 15 s" matches the output duration limit (4–15 s).
14. **Mixed-input cap:** "capped at 12 files" appears in a summary of the Video Generation guide, not in the create page. Unverified.

**Conflicts within the docs**
15. **`ratio` default:** The schema has no default keyword. Prose says `adaptive`. Text-to-video requires an explicit ratio.
16. **`resolution` required vs. default:** The create body lists `resolution` as required. The schema enum is shared with another model, so only `768P` and `2K` are documented for MiniMax-H3.
17. **Upload `file_id` type:** The schema says integer int64. The example shows a placeholder `${file_id}`. Parse as integer per the schema and verify against a live response.
18. **Retrieve example `download_url`:** The schema has no `download_url`, but the example includes one as a placeholder. Undefined.
19. **File delete `purpose` enum:** The delete endpoint lists `t2a_async` and `video_generation`, which are not in the upload enum (`t2a_async_input`, `video_generation_input`). Which values the server accepts is unclear.
20. **Upload `video_understanding` formats:** The `purpose` description says MP4, AVI, MOV, MKV, but the video-generation limits list only mp4 and mov. The docs don't say which applies to H3 inputs.
21. **Usage unit:** The query page says video tasks report seconds and H3-Context-IR reports tokens. The regeneration example reports `completion_tokens` (97,645) and `prompt_tokens` (0) with no seconds fields in the summary. Treat usage units as "per task type, check the response".
22. **"Hailuo-03" naming:** The OpenAPI description reads "Video generation V2 (Hailuo-03) API", and the query, list and delete pages reuse the phrase. The model string for H3 is still `MiniMax-H3`. Do not substitute "Hailuo-03".
23. **Status vocabulary:** The brief's statuses (Preparing/Queueing/Processing/Success/Fail) come from the older `GET https://api.minimax.io/v1/query/video_generation?task_id=...` endpoint. That endpoint returns `file_id`, `video_width`, `video_height` and `base_resp`. Its page does not name the H3 model. The H3 endpoint uses `queued`, `running`, `succeeded`, `failed`, `cancelled`. Do not mix the two.
24. **`extra` object:** The shared create schema also declares an optional `extra` object with a `prompt_expansion_mode` property. The docs document it only for the excluded variant and do not document it for MiniMax-H3. Details are left out of this file on purpose. INFERRED: do not send `extra` with MiniMax-H3.
25. **Deleting a task and its output:** The delete page says deleting "removes the task record". It does not say whether the output file or URL is removed.
26. **Cancel charge:** The delete page says a cancelled `queued` task is "no charge". No general refund or charge rule is documented.

**Not verified because the fetch tool returned summaries**
27. Verbatim request and response bodies for the three H3 create examples (image-to-video and reference-to-video) and the failure example. Only the text-to-video YAML and the query success example were returned as code. Re-fetch or copy from the live page before fixtures.
28. Verbatim error body examples. Field names and mapping are from the OpenAPI schema.
29. Exact `base_resp` shape for H3 errors. The H3 endpoints use `OaiError`, not `base_resp`, per the schema.
