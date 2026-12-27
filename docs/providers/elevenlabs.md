# ElevenLabs API: research notes for a fetch-based TypeScript client

Researched: 2026-10-20. Method: WebFetch and WebSearch against the official docs (elevenlabs.io/docs, including `.md` page variants and `llms-full.txt`). No API calls were made and no key was used.

**Important caveat:** WebFetch returns a small-model summary, not raw page text. Field names, enum values and defaults below are as reported by those summaries, cross-checked across several fetches where noted. Example JSON is quoted only where the docs supply it. Before coding, confirm the exact spelling of anything you depend on against the live page.

Confidence tags used below:
- `[V]` field or value seen in a fetch of the official page
- `[S]` only in a search snippet, not confirmed on a fetched page
- `[I]` inferred by me, not stated in the docs
- `[U]` unverified or conflicting sources

---

## 1. Base URL, auth header, error format, status codes

Source: https://elevenlabs.io/docs/api-reference/authentication (auth), https://elevenlabs.io/docs/eleven-api/resources/errors (errors), https://elevenlabs.io/docs/api-reference/introduction (SDK usage; no base URL or header on this page)

**Base URL** `[V]`: `https://api.elevenlabs.io` (default/production). Regional residency hosts:
- `https://api.us.elevenlabs.io`
- `https://api.eu.residency.elevenlabs.io`
- `https://api.in.residency.elevenlabs.io`
- `https://api.sg.residency.elevenlabs.io`

**Auth** `[V]`: header `xi-api-key: <key>`. The page says: "All API requests should include your API key in an `xi-api-key` HTTP header as follows:" Example from the page:

```bash
curl 'https://api.elevenlabs.io/v1/models' \
  -H 'Content-Type: application/json' \
  -H 'xi-api-key: $ELEVENLABS_API_KEY'
```

The page also says the key is secret and must not be placed in client-side code (browsers, apps). Single-use tokens exist "for certain endpoints" (no details given). `[V]`

**Error envelope** `[V]`: "Every API request returns a JSON object with a `detail` property." Fields inside `detail`: `type`, `code`, `message`, `status` (legacy, "no longer used, instead use the `code` property"), `request_id`, `param` (set for validation errors).

Example from the errors page (values quoted verbatim; object shape reconstructed from the page's field list):

```json
{
  "detail": {
    "type": "validation_error",
    "code": "invalid_parameters",
    "message": "The 'keyterms' parameter is only supported with the 'scribe_v2' model. You specified 'scribe_v1'.",
    "status": "invalid_parameters",
    "request_id": "3c807fc4c3a1705f9638ecc764a91c01",
    "param": "keyterms"
  }
}
```

**Status codes** `[V]` (errors page table; error `type` in parentheses):

| Status | type | Meaning per docs |
|---|---|---|
| 400 | `validation_error` / `invalid_request` | invalid parameter values / malformed request |
| 401 | `authentication_error` | "invalid or missing API key/token" |
| 402 | `payment_required` | insufficient credits or payment required (code `insufficient_credits`) |
| 403 | `authorization_error` | lacks permission (codes include `insufficient_permissions`, `feature_not_available`, `subscription_required`, `model_access_denied`, `voice_access_denied`) |
| 404 | `not_found` | resource not found (e.g. `voice_not_found`, `history_item_not_found`, `model_not_found`) |
| 409 | `conflict` | state conflict |
| 429 | `rate_limit_error` | codes `rate_limit_exceeded`, `concurrent_limit_exceeded`, `system_busy` |
| 500 | `internal_error` | server error |
| 503 | `service_unavailable` | incl. `maintenance` |

Notes:
- 422 is NOT in the errors-page table. The TTS, voices, models and user endpoint pages all document a 422 whose body is `{"detail": [ {loc, msg, type}, ... ]}` (FastAPI-style `ValidationError` list). `[V]` So the client must handle both `detail` as an object and `detail` as an array. `[I]`
- 403 for IP restriction: "Requests made from any other IP will be rejected with a `403` error." `[V]` (api-keys page)
- Retries `[V]`: for 429, "implement exponential backoff." For concurrency limits, "wait for the current requests to complete before making new ones."
- `[S]` The too-many-concurrent error is named `too_many_concurrent_requests` in the text-to-dialogue WebSocket docs. It is not in the errors-page list. See GAPS.

---

## 2. Voices

Source: https://elevenlabs.io/docs/api-reference/voices/search (GET /v2/voices), https://elevenlabs.io/docs/api-reference/voices/get (GET /v1/voices/{voice_id}), https://elevenlabs.io/docs/api-reference/voices/get-all (now shows the v2 spec, not a v1 list)

### 2a. List all voices: `GET https://api.elevenlabs.io/v2/voices` (recommended) `[V]`

No v1 list spec was found on the current docs pages. See GAPS.

**Query parameters** (all optional) `[V]`:

| Name | Type | Default | Notes |
|---|---|---|---|
| `next_page_token` | string, nullable | none | token from previous response |
| `page_size` | integer | 10 | max 100. Page 0 may return extra voices because default voices are included. |
| `search` | string, nullable | none | matches name, description, labels, category |
| `sort` | string | none | `created_at_unix` or `name` |
| `sort_direction` | string | none | `asc` or `desc` |
| `voice_type` | string | none | `personal`, `community`, `default`, `workspace`, `non-default`, `non-community`, `saved` |
| `category` | string | none | `premade`, `cloned`, `generated`, `professional` |
| `fine_tuning_state` | string | none | `draft`, `not_verified`, `not_started`, `queued`, `fine_tuning`, `fine_tuned`, `failed`, `delayed` (professional clones only) |
| `collection_id` | string | none | |
| `gender`, `age`, `accent` | string | none | match the `gender` / `age` / `accent` labels |
| `language` | array of string | none | matches `language` label; any listed matches |
| `use_cases` | array of string | none | matches `use_case` label; any listed matches |
| `min_notice_period_days` | integer | none | |
| `include_custom_rates` | boolean | implied true | |
| `include_live_moderated` | boolean | implied true | |
| `high_quality` | boolean | none | true returns only studio-quality voices |
| `include_total_count` | boolean | true | `total_count` is a live snapshot and costs performance; paginate on `has_more` |
| `voice_ids` | array of string | none | max 100 |

**Response 200** `[V]` top-level fields:
- `voices`: array of VoiceResponseModel (required)
- `has_more`: boolean (required). Use this for pagination.
- `total_count`: integer (required), live snapshot
- `next_page_token`: string, nullable (optional). Null when no results remain.

The page's example response has no verbatim-quotable JSON in the fetch; the top-level keys are `voices`, `has_more`, `total_count`, `next_page_token`.

**VoiceResponseModel fields** `[V]`:
- `voice_id` (string, required), `name` (string), `description` (string, nullable), `preview_url` (string, nullable)
- `category`: enum `generated`, `cloned`, `premade`, `professional`, `famous`, `high_quality`
- `labels`: map string to string
- `samples`: array of SampleResponseModel (nullable)
- `fine_tuning`: FineTuningResponseModel (nullable)
- `settings`: VoiceSettingsResponseModel (nullable)
- `sharing`: VoiceSharingResponseModel (nullable)
- `verified_languages`: array of `{language, model_id, accent, locale, preview_url}` (nullable)
- `available_for_tiers`: array of string
- `high_quality_base_model_ids`: array of string
- `collection_ids`: array of string (nullable)
- `safety_control`: enum `NONE`, `BAN`, `CAPTCHA`, `ENTERPRISE_BAN`, `ENTERPRISE_CAPTCHA` (nullable)
- `voice_verification`: VoiceVerificationResponseModel (nullable)
- `permission_on_resource` (string, nullable), `is_owner` (boolean, nullable), `is_legacy` (boolean, default false), `is_mixed` (boolean, default false)
- `favorited_at_unix` (integer, nullable), `created_at_unix` (integer, nullable), `is_bookmarked` (boolean, nullable; community voices)
- `recording_quality`: enum `studio`, `good`, `ok`, `poor`, `bad` (nullable)
- `labelling_status`: enum `in_review`, `review_complete` (nullable)
- `recording_quality_reason` (string, nullable)

Nested `settings` (VoiceSettingsResponseModel) `[V]`: `stability` (default 0.5), `use_speaker_boost` (default true), `similarity_boost` (default 0.75), `style` (default 0), `speed` (default 1). All nullable. `[V]`

`fine_tuning` `[V]` contains `is_allowed_to_fine_tune`, `state` (map of model to `not_started`/`queued`/`fine_tuning`/`fine_tuned`/`failed`/`delayed`), `verification_failures`, `verification_attempts_count`, `language`, `progress`, `message`, and others.

`samples` items `[V]` contain `sample_id`, `file_name`, `mime_type`, `size_bytes`, `hash`, `duration_secs`, and others.

**Category filter vs response enum:** the query filter accepts `premade`, `cloned`, `generated`, `professional`. The response enum also includes `famous` and `high_quality`. `[V]`

**Listing "all voices in the account"** `[I]`: call with no filters and paginate on `has_more` / `next_page_token`. The docs do not say whether an unfiltered list includes community/library voices or only the account's own voices plus defaults. Filter with `voice_type` if needed.

### 2b. Single voice: `GET https://api.elevenlabs.io/v1/voices/{voice_id}` `[V]`

- Path param `voice_id` (string, required).
- Query `with_settings` (boolean, default true) is deprecated and ignored. `[V]`
- Response 200: same VoiceResponseModel field list as 2a (per the fetch summary). `[V]`
- Example response (Rachel) in the docs: `"voice_id": "21m00Tcm4TlvDq8ikWAM"`, `"name": "Rachel"`, `"category": "professional"`. `[V]`
- 422 is documented. 404 is not listed on the page, though `voice_not_found` exists in the errors list. `[V]`

---

## 3. Text-to-speech

Source: https://elevenlabs.io/docs/api-reference/text-to-speech/convert, https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps, https://elevenlabs.io/docs/api-reference/introduction (headers)

### 3a. `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}` (binary audio) `[V]`

**Path:** `voice_id` (string, required). Get IDs from section 2.

**Request headers:** `xi-api-key` (see section 1); `Content-Type: application/json`. No other request headers are listed. `[V]`

**Query parameters** `[V]`:

| Name | Type | Default | Notes |
|---|---|---|---|
| `output_format` | enum string | `mp3_44100_128` | `codec_sampleRate_bitrate`. 192 kbps MP3 needs Creator tier or higher. 44.1 kHz PCM and WAV need Pro tier or higher. μ-law is common for Twilio. |
| `enable_logging` | boolean | `true` | `false` = zero-retention mode, which disables history (including request stitching). Enterprise only. |
| `optimize_streaming_latency` | integer, nullable | none | DEPRECATED. 0 none, 1-2 partial, 3 max, 4 max with text normalizer off. |

Allowed `output_format` values `[V]`:
```
alaw_8000, mp3_22050_32, mp3_24000_48, mp3_44100_128, mp3_44100_192, mp3_44100_32,
mp3_44100_64, mp3_44100_96, opus_48000_128, opus_48000_192, opus_48000_32,
opus_48000_64, opus_48000_96, pcm_16000, pcm_22050, pcm_24000, pcm_32000, pcm_44100,
pcm_48000, pcm_8000, ulaw_8000, wav_16000, wav_22050, wav_24000, wav_32000,
wav_44100, wav_48000, wav_8000
```

**Request body** (schema name `Body_text_to_speech_full`) `[V]`:

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `text` | string | yes | none | |
| `model_id` | string | no | `eleven_multilingual_v2` (docs default) | must have `can_do_text_to_speech`. Always send it explicitly. See section 4. |
| `language_code` | string, nullable | no | none | ISO 639-1. Ignored if model does not support it. Not supported for `eleven_multilingual_v2`. |
| `voice_settings` | object, nullable | no | none | per-request override; see below |
| `pronunciation_dictionary_locators` | array, nullable | no | none | applied in order; max 3. Items: `pronunciation_dictionary_id` (string, required), `version_id` (string, nullable; latest if omitted) |
| `seed` | integer, nullable | no | none | 0 to 4294967295. Best-effort determinism. |
| `previous_text` | string, nullable | no | none | ignored if `previous_request_ids` is also sent |
| `next_text` | string, nullable | no | none | ignored if `next_request_ids` is also sent |
| `previous_request_ids` | array of string, nullable | no | none | up to 3 |
| `next_request_ids` | array of string, nullable | no | none | up to 3 |
| `use_pvc_as_ivc` | boolean, nullable | no | none | use the IVC version of a professional voice; "may improve expressiveness and reduce latency" |
| `apply_text_normalization` | enum | no | `auto` | `auto`, `on`, `off` |
| `apply_language_text_normalization` | boolean | no | `false` | Japanese only; can greatly increase latency |
| `audio_effects` | object, nullable | no | none | see below. Reverb or non-zero `pan` with `ulaw_*`/`alaw_*`/`pcm_*` returns 400. Unknown effect IDs return 404. Effects do not change request cost. |

`voice_settings` (typed in the docs as `VoiceSettingsResponseModel`) `[V]`: `stability` (double, nullable, default 0.5; lower = broader emotional range), `use_speaker_boost` (boolean, nullable, default true; adds latency), `similarity_boost` (double, nullable, default 0.75), `style` (double, nullable, default 0; non-zero adds compute/latency), `speed` (double, nullable, default 1; below 1 slower, above 1 faster). No numeric min/max is stated for any of these. `[U]`

`audio_effects` `[V]`: `filter_preset_id` (string, nullable; e.g. `phone`, `old_radio`), `distance` (double, default 0; 0 close to 1 far), `environment_id` (string, nullable; e.g. `small_room`, `hall`), `background_noise_id` (string, nullable; e.g. `cafe`, `keyboard`), `send_level` (double, default 1; applies only with `environment_id`), `pan` (double, default 0; -1 left to 1 right). Catalog: `GET /v1/audio-effects/catalog` (named on the page; not researched).

**Example request body** (verbatim from the docs; the example calls voice `JBFqnCBsd6RMkjVDRZzb` with `output_format=mp3_44100_128`):
```json
{
  "text": "The first move is what sets everything in motion.",
  "model_id": "eleven_multilingual_v2"
}
```

**Response:**
- `200`: "The generated audio file", served as a file download. The page does not give a media type. `[V]`. Media type `audio/mpeg` for mp3 is `[I]`, based on the history item example `content_type` value.
- `422`: `{"detail": [ {loc, msg, type}, ... ]}`. `[V]`

### 3b. `POST https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps` `[V]`

Same path param, query params (`enable_logging`, `optimize_streaming_latency` deprecated, `output_format` with the same enum and default) and request body as 3a. Verified by fetch summary; the body field list matches 3a.

**Response 200 is JSON, not binary** `[V]`:
- `audio_base64` (string, required): base64-encoded audio
- `alignment` (CharacterAlignmentResponseModel, nullable): timing for the original text
- `normalized_alignment` (CharacterAlignmentResponseModel, nullable): timing for the normalized text

CharacterAlignmentResponseModel `[V]`: `characters` (array of string, required), `character_start_times_seconds` (array of double, required), `character_end_times_seconds` (array of double, required).

Example request body `[V]`: `{"text": "This is a test for the API of ElevenLabs."}`. The response example uses a placeholder for `audio_base64` and characters `H e l l o` with start times 0 to 0.4 and end times 0.1 to 0.5.

### 3c. Usage and cost headers

Source: https://elevenlabs.io/docs/api-reference/introduction (SDK examples only)

The docs never list response headers for the TTS endpoint. The only header names come from SDK example code `[V]`:

```python
client.text_to_speech.with_raw_response.convert(text="Hello, world!", voice_id="voice_id")
response.headers.get("character-cost")   # "Access character cost from headers"
response.headers.get("request-id")       # "Optionally store these for debugging"
response.headers.get("x-trace-id")
```

JS equivalent: `const { data, rawResponse } = await client.textToSpeech.convert('voice_id', {...}).withRawResponse();` then `rawResponse.headers.get('character-cost')`, `'request-id'`, `'x-trace-id'`.

The docs describe these as: "Metadata including character costs and request IDs." `[V]`

- `character-cost`: the documented per-request character cost. Value format (integer string?) is not documented. `[U]`
- `request-id`: request identifier. It is documented as a debugging ID. The history `request_id` field (section 6) probably matches it. `[I]`
- `x-trace-id`: trace identifier. Undocumented purpose. `[V]` name only.
- `history-item-id`: NOT documented anywhere I found. `[V]` absent.
- The search snippet said the sound-effects endpoint documents an optional `character-cost` header. The fetched sound-effects page documents no headers. `[U]`

---

## 4. Models

Source: https://elevenlabs.io/docs/api-reference/models/list (endpoint and schema), https://elevenlabs.io/docs/overview/models (IDs, recommendations, latency, limits), https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4 (v4 details), https://elevenlabs.io/pricing/api (per-1K prices, lower confidence)

### 4a. `GET https://api.elevenlabs.io/v1/models` `[V]`

- No query params.
- Response 200: a bare JSON array of ModelResponseModel (no wrapper object).
- The Python/JS/Go/Ruby SDK samples send no headers. The auth page's curl sends `xi-api-key`. Send it.

ModelResponseModel fields `[V]`:
- `model_id` (string, required)
- `name` (string), `description` (string)
- `can_be_finetuned`, `can_do_text_to_speech`, `can_do_voice_conversion`, `can_use_style`, `can_use_speaker_boost`, `serves_pro_voices`, `requires_alpha_access` (booleans)
- `token_cost_factor` (double)
- `maximum_text_length_per_request` (integer). "Longer requests are rejected." Use this for the limit.
- `languages`: array of `{language_id: string (required), name: string (required)}`
- `model_rates`: `{character_cost_multiplier: double (required), cost_discount_multiplier: double (optional, default 1)}`. This is the per-model cost field. Its actual values for each model are not in the docs; read them at runtime. `[V]` field / `[U]` values
- `concurrency_group` (string)
- `max_characters_request_free_user`, `max_characters_request_subscribed_user` (integer): DEPRECATED, "Not enforced; use `maximum_text_length_per_request`." `[V]`

Note: the page's example is placeholder values only. No verbatim JSON.

### 4b. Model IDs `[V]` (overview page; "Active" unless noted)

| model_id | Name | Max chars/request (docs) | Languages | Latency (excl. network) | Docs' use |
|---|---|---|---|---|---|
| `eleven_v4` | Eleven v4 | 10,000 | 90+ (v4 page says 87) | not listed | "Our most emotive, high quality speech synthesis model." Flagship. |
| `eleven_v4_turbo` | Eleven v4 Turbo | not listed | 90+ | ~100ms | "Optimized for real-time applications (~100ms latency)." Docs' explicit low-latency recommendation. |
| `eleven_v3` | Eleven v3 | 5,000 | 70+ | not listed | "previous generation" |
| `eleven_v3_conversational` | Eleven v3 Conversational | not listed | 70+ | ~280ms | previous generation, realtime |
| `eleven_multilingual_v2` | Eleven Multilingual v2 | 10,000 | 29 | higher than Flash | "previous generation"; also recommended for quality (see GAPS) |
| `eleven_flash_v2_5` | Eleven Flash v2.5 | 40,000 | 32 | ~75ms | "our fastest speech synthesis model, designed for real-time applications and Agents Platform." "50% lower price per character for API generations" |
| `eleven_flash_v2` | Eleven Flash v2 | 30,000 | English only | ~75ms | "Ultra-fast model optimized for real-time use." |
| `eleven_turbo_v2_5` | Turbo v2.5 | - | - | - | DEPRECATED, replace with `eleven_flash_v2_5` |
| `eleven_turbo_v2` | Turbo v2 | - | - | - | DEPRECATED, replace with `eleven_flash_v2` |

Other IDs on the page (not TTS): `eleven_ttv_v3`, `eleven_multilingual_ttv_v2` (voice design), `eleven_multilingual_sts_v2`, `eleven_english_sts_v2` (speech-to-speech), `eleven_text_to_sound_v2`, `scribe_v2`, `scribe_v2_realtime`, `scribe_v2_medical`, `eleven_realtime_v1_mini`, `eleven_realtime_v1_max`, `music_v2_5`, `music_v2`. `[V]`

**Recommended designations** `[V]` (quoted from the overview):
- Quality: "Use `eleven_v4` or `eleven_multilingual_v2`," "Best for high-fidelity audio output with rich emotional expression."
- Low-latency: "Use `eleven_v4_turbo`," "Optimized for real-time applications (~100ms latency)."
- Agents Platform: "Use `eleven_v4_turbo`, `eleven_flash_v2_5`, `eleven_flash_v2` or `eleven_multilingual_v2`."
- "We recommend using the Flash models over Turbo models in all use cases."
- "The Multilingual v2 model does a better job of normalizing numbers," recommended for phone numbers.
- The page names no default model. The TTS endpoint's own docs default is `eleven_multilingual_v2`. `[V]`

**Eleven v4 specifics** `[V]` (v4 page): `eleven_v4` ("our highest-quality model") and `eleven_v4_turbo` ("extremely high quality while retaining impressively low latency"). Both use stability and similarity_boost. "Style and Speed sliders are not available in Eleven v4, and SSML is not supported." Audio tags such as `[whispering]` are supported. The page does not say whether `language_code` works on v4.

**Per-character cost** `[U]` (pricing page fetch summary; the page's metadata suggests it may be stale, and the fetch summary's mapping was by row order):
- API prices per 1,000 characters: `eleven_v4` $0.08; `eleven_v4_turbo` $0.04; `eleven_v3` $0.08; `eleven_v3_conversational` $0.04; `eleven_multilingual_v2` $0.08; Flash/Turbo $0.04.
- The overview says Flash v2.5 has a "50% lower price per character for API generations."
- Credit multiplier per model: none documented on the models page. Help-center snippets say multipliers belong to Voice Library custom rates set by the voice owner, not to models `[S]`.
- Developer-docs snippet: TTS is "one credit per character of input text." `[S]`
- Pricing page: "API usage is billed in US dollars, not credits." `[U]`, conflicts with the credits wording above.

---

## 5. Account, quota, and key scopes

Source: https://elevenlabs.io/docs/api-reference/user/subscription/get (verified path; old path `/user/get-subscription` also resolves), https://elevenlabs.io/docs/api-reference/user/get, https://elevenlabs.io/docs/overview/administration/workspaces/api-keys, https://elevenlabs.io/docs/api-reference/service-accounts/api-keys/create, https://elevenlabs.io/docs/api-reference/authentication

### 5a. `GET https://api.elevenlabs.io/v1/user/subscription` `[V]`

No query params. Response 200 top-level fields `[V]`:

- `tier` (string, required)
- `status` (enum, required): `trialing`, `active`, `incomplete`, `past_due`, `free`, `free_disabled`
- `character_count` (integer, required): characters used this period
- `character_limit` (integer, required): character cap for the period
- `next_character_count_reset_unix` (integer, nullable): unix seconds of next reset
- `character_refresh_period` (enum, nullable): `monthly_period`, `3_month_period`, `6_month_period`, `annual_period`
- `billing_period` (enum, nullable): same values as above
- `currency` (enum, nullable): `usd`, `eur`, `inr`, `pln`, `gbp`
- `can_extend_character_limit` (boolean, required): whether overages are possible
- `max_credit_limit_extension` (required): `"unlimited"` = no cap; `0` = usage-based billing disabled. Base type not stated. `[U]`
- `max_character_limit_extension` (integer, nullable): DEPRECATED, use `max_credit_limit_extension`
- `allowed_to_extend_character_limit` (boolean): DEPRECATED, equals `max_credit_limit_extension != 0`
- `current_overage` (Price: `{amount: string, currency: enum}`, required)
- `voice_slots_used`, `voice_limit`, `voice_add_edit_counter`, `max_voice_add_edits` (integers)
- `professional_voice_slots_used`, `professional_voice_slots_used_in_workspace`, `professional_voice_limit` (integers)
- `can_extend_voice_limit`, `can_use_instant_voice_cloning`, `can_use_professional_voice_cloning` (booleans)
- `open_invoices` (array), `has_open_invoices` (boolean), `next_invoice` (nullable), `pending_change` (nullable; fields not listed)
- `has_used_starter_coupon_on_account`, `has_used_creator_coupon_on_account`, `is_eligible_for_starter_promo` (booleans)

No verbatim example JSON in the fetch. The fetch summary shows a starter tier with 1,000 of 10,000 characters used, status active. `[V]`

Errors: 422 (validation). Auth page: 401/403 handling per section 1. No permission/scope note on this page. `[V]`

### 5b. `GET https://api.elevenlabs.io/v1/user` `[V]`

Top-level: `user_id` (string), `workspace_id` (string), `subscription` (SubscriptionResponseModel, same fields as 5a's top-level set plus the same semantics), `is_onboarding_completed`, `is_onboarding_checklist_completed` (booleans), `created_at` (integer), `seat_type` (enum: `workspace_admin`, `workspace_member`, `workspace_lite_member`), `is_new_user` (DEPRECATED), `can_use_delayed_payment_methods` (DEPRECATED), `show_compliance_terms` (default false), `first_name` (nullable), `is_api_key_hashed` (default false), `xi_api_key_preview` (string, nullable), `referral_link_code` (nullable), `partnerstack_partner_default_link` (nullable). `[V]`

- The field `xi_api_key` does NOT appear; only `xi_api_key_preview`. `can_use_server_location_option` also not present. `[V]`
- For a "test connection and quota" call, `GET /v1/user/subscription` already returns tier, character usage, limit, reset time, and status. Use `/v1/user` if you need `user_id`, `workspace_id`, `seat_type`. `[I]`

### 5c. API key permissions and scopes

- Key types: user keys "inherit that user's access to workspace resources"; service-account keys "belong to a service account." Keys can be restricted by endpoint scope, credit quota, and IP allowlist. `[V]`
- Create endpoint `[V]`: `POST https://api.elevenlabs.io/v1/service-accounts/{service_account_user_id}/api-keys`. Body: `name` (string, required), `permissions` (required; "The permissions of the XI API."), `character_limit` (integer, nullable; "Requests that incur charges will fail after reaching this monthly limit."), `allowed_ips` (array of strings, nullable), `third_party_disable_allowed` (boolean, nullable), `tts_concurrency_limit` / `dubbing_concurrency_limit` / `music_concurrency_limit` (integer, nullable; enterprise only). Response 200: `xi-api-key` (string, required), `key_id` (string, required). Example body: `{"name": "string", "permissions": ["text_to_speech"]}`.
- Permission enum: the only value shown anywhere in the fetched docs is `text_to_speech`. `user_read`, `voices_read`, `models_read`, and `history_read` do NOT appear on the fetched pages. `[V]` absent. The search snippet says reaching voices usually needs a "Voices (read)" permission and "Text to Speech" in the dashboard. `[S]`
- Behaviour of a key without a needed permission: not documented. Inferred: 403 with `authorization_error` / `insufficient_permissions`. `[I]`
- Whether `/v1/user` or `/v1/user/subscription` needs a particular permission: not documented. `[U]`

---

## 6. History item

Source: https://elevenlabs.io/docs/api-reference/history/get

`GET https://api.elevenlabs.io/v1/history/{history_item_id}` `[V]`. Path param `history_item_id` (string, required). Other regional hosts as in section 1.

Response 200 fields `[V]`:
- `history_item_id` (string), `date_unix` (integer), `content_type` (string, e.g. `audio/mpeg`), `state` (any; not described)
- `character_count_change_from` (integer), `character_count_change_to` (integer). Per-item cost is `to - from`. `[I]`
- `request_id` (string, nullable)
- `voice_id` (string, nullable), `voice_name` (string, nullable), `voice_category` (enum: `premade`, `cloned`, `generated`, `professional`, nullable)
- `model_id` (string, nullable), `text` (string, nullable), `settings` (map string to any, nullable)
- `share_link_id` (string, nullable), `source` (enum: `TTS`, `STS`, `Projects`, `PD`, `AN`, `Dubbing`, `PlayAPI`, `ConvAI`, `VoiceGeneration`, `InVPC`, `Flows`, `VoicePreview`, nullable)
- `alignments` (`{alignment, normalized_alignment}`, nullable), `dialogue` (array of `{text, voice_id, voice_name}`, nullable), `output_format` (string, nullable)

No `feedback` field in the response. `[V]`

Example from the page (values quoted): `history_item_id` `ja9xsmfGhxYcymxGcOGB`, `content_type` `audio/mpeg`, `voice_name` Rachel, `model_id` `eleven_multilingual_v2`, `source` `TTS`, `text` "Hello, world!", `settings` with `similarity_boost` 0.5, `stability` 0.71, `style` 0, `use_speaker_boost` true.

Linking a TTS call to its history item: the TTS response documents no `history-item-id` header. The history item has `request_id`. Whether `request-id` (section 3c) matches `request_id` is `[I]`. No endpoint to find a history item by request_id was found in the fetched docs. `[U]`

Errors: 404 `history_item_not_found`; 422 standard. `[V]`

---

## 7. Rate limits and concurrency

Source: https://elevenlabs.io/docs/overview/models (table), https://elevenlabs.io/docs/overview/administration/pay-as-you-go, https://elevenlabs.io/docs/eleven-api/resources/errors

The docs limit **concurrent** requests per model family, not requests per minute. From the models page `[V]`:

> "Your subscription plan determines how many requests can be processed simultaneously"

| Plan | Multilingual v2 | Flash | Priority |
|---|---|---|---|
| Free | 2 | 4 | 3 |
| Starter | 3 | 6 | 4 |
| Creator | 5 | 10 | 5 |
| Pro | 10 | 20 | 5 |
| Scale / Business | 15 | 30 | 5 |
| Enterprise | Elevated | Elevated | 6 |

Also in the same table: STT, realtime STT, and music columns (not needed here). `[V]`

- No requests-per-minute cap is stated: "requests per minute matter less." `[V]`
- Over the limit, "model requests may still succeed, albeit slower, on a best efforts basis depending on available capacity." `[V]`
- Eleven v4, Eleven v4 Turbo and Eleven v3 do NOT appear in the concurrency table. `[V]` absent. Their limits are unknown. `[U]`
- Free PAYG: "For free plans with PAYG enabled ... Concurrency: Starter-tier level (3 concurrent requests)." `[V]`
- Max characters per request: 10,000 (`eleven_v4`, `eleven_multilingual_v2`); 5,000 (`eleven_v3`); 40,000 (`eleven_flash_v2_5`); 30,000 (`eleven_flash_v2`). `[V]`
- Help-center 429 and concurrency articles returned 403 to the fetcher. Their details (for example, excess requests are queued by priority) are `[S]` only.

---

## 8. Cloned voices and TTS

Source: https://elevenlabs.io/docs/eleven-creative/voices/voice-cloning, https://elevenlabs.io/docs/overview/capabilities/text-to-speech/eleven-v4, https://elevenlabs.io/docs/api-reference/text-to-speech/convert

- No special request parameter or endpoint is needed to use a cloned voice for TTS. Pass its `voice_id` to `POST /v1/text-to-speech/{voice_id}`. `[V]` for "no dedicated parameter" (the docs name none). Confirm before relying on it.
- Instant Voice Clone (IVC): "does not train or create a custom AI model." `[V]`
- Professional Voice Clone (PVC): needs verification ("All Professional Voice Clones require a verification process"), then "it will need to fine-tune on our models before you can use it." `[V]`
- PVCs "will automatically train on the Flash v2.5, Turbo v2.5 and Multilingual v2 models." `[V]`
- Using a PVC before fine-tuning finishes gives an error. The error code is not documented. `[V]` for the existence of the error.
- Plan downgrade: "you won't be able to use it until you upgrade to Creator or above." `[V]`
- `use_pvc_as_ivc` (section 3a): uses the IVC version of a professional voice. `[V]`
- Language: the docs contradict each other. One says clones can be made "in any language supported by Flash v2.5 and Multilingual v2." Another says PVCs "support all languages available in the Eleven v4 model family, 90+ languages in total." `[V]` conflict.
- Eleven v4: "Professional Voice Clone support is currently rolling out to everyone." `[V]`. Whether a PVC can be used with `eleven_v4` before its fine-tune on that model completes: not documented. `[U]`
- Voice categories: `cloned` (IVC and some legacy) and `professional` (PVC), per the voice enum in section 2. `[V]`

---

## GAPS / AMBIGUITIES

1. **Access to raw text.** All fetches went through WebFetch's summarizer. Exact field spellings and enums were cross-checked in several places, but example JSON for voices, subscription, models and history is placeholder or partial in the docs themselves. Confirm the specific fields you code against before shipping.
2. **v1 voice list.** Only `GET /v2/voices` is documented. The API explorer reportedly lists the v1 list under a "LEGACY Voices" heading `[S]`. The v1 spec was not found. Use v2.
3. **API key permissions.** The enum is not documented on the fetched pages. Only `text_to_speech` appears. `user_read`, `voices_read`, `models_read`, `history_read` are unverified. The behaviour of a restricted key that lacks a permission is not documented. Inferred 403 `insufficient_permissions` `[I]`.
4. **TTS response headers.** `character-cost`, `request-id`, `x-trace-id` appear only in SDK sample code, not in the endpoint's response spec. The value format of `character-cost` is undocumented. No `history-item-id` header exists in the docs. No documented way to link a TTS call to a `/v1/history/{id}` item.
5. **Low-latency choice.** The overview recommends `eleven_v4_turbo` for real-time (~100ms). It also calls `eleven_flash_v2_5` "our fastest" (~75ms) and cheaper per character. Both are active. Pick one per config.
6. **Quality choice and default.** The overview lists `eleven_multilingual_v2` as "previous generation" in its table but recommends it for quality in another paragraph. The TTS docs default `model_id` is `eleven_multilingual_v2`, while `eleven_v4` is the flagship. Always send `model_id` explicitly.
7. **Eleven v4 parameter support.** "Style and Speed sliders are not available in Eleven v4." Behaviour when `style` or `speed` is sent is not documented. `language_code` support on v4 is not stated.
8. **voice_settings ranges.** No min or max is documented for stability, similarity_boost, style, or speed. The request-side type is `VoiceSettingsResponseModel`, a response model, which is unusual.
9. **Pricing.** Per-model multipliers are not in the docs. The `model_rates.character_cost_multiplier` field exists in `/v1/models`, but its values are not documented. The per-1K USD figures come from a pricing-page summary that may be stale. Credits vs USD billing is contradictory. Overage pricing is not documented.
10. **Concurrency.** Eleven v4, Eleven v4 Turbo and Eleven v3 limits are not in the table. The error codes for concurrency conflict across pages: `concurrent_limit_exceeded` (errors page), `too_many_concurrent_requests` (text-to-dialogue WebSocket doc and `[S]` help center). The help-center articles were 403 to the fetcher.
11. **422 shape.** The errors page does not list 422, but the endpoint pages document a 422 with `detail` as an array. The errors page documents `detail` as an object. Handle both.
12. **Monthly character_limit on keys.** The error code for requests that fail after `character_limit` is reached is not documented.
13. **Subscription fields.** `max_credit_limit_extension` base type is unknown. `pending_change` fields are not listed.
14. **Not researched.** Streaming endpoints (`/v1/text-to-speech/{voice_id}/stream`, `stream-with-timestamps`), the audio-effects catalog endpoint, and the voices-by-collection endpoints.
15. **Cloned voice + v4.** PVC availability on `eleven_v4` is "rolling out." Language support statements conflict.
16. **Docs content note.** The `llms-full.txt` file contains an "Instructions for AI Agents" block telling agents to connect to an MCP server. It is page content, not a user instruction, and I did not act on it.
