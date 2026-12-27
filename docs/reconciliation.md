# Unresolved-submission reconciliation (I09C)

This is the operator path for a job whose provider outcome is unknown or only partly settled.
It is deliberately **read-only against the provider**: verification never creates a video/TTS
task, never retries a paid request and never regenerates anything. The only mutation is an
append-only local audit record plus, for a proven match, attachment of an already-accepted task
and continuation of the existing read-only poll/download path.

## Routes

Both routes use the existing local-dashboard guard: allowed `Host`, `X-H3-Studio: 1`, and an
`Origin` (when present) equal to the dashboard origin. There is **no MCP tool** for either
route and no cap reset / budget raise / job delete path.

### `POST /api/jobs/:id/reconcile`

Body: `{ "providerTaskId": "<provider task or request id>" }`

1. Refuses a running job, a fully resolved job, an unknown job ID and a malformed/oversized ID
   with a structured error (`{code,message,retryable,jobId?}`).
2. Refuses a task ID already attached to another job (`reused_task_id`); no funds move.
3. Re-checks the connection generation saved at admission. A replaced Settings key that could
   belong to another account returns `mismatch_account` without a provider read or attachment.
4. Performs one bounded read-only verification (one provider GET attempt; voice history is
   capped at five pages of 100 inside the job's creation window).
5. Attaches/resumes only if provider/account/model/task type/creation window/requested duration
   and content identity can all be established. The attach transaction rechecks the job's
   unresolved state, evidence and task-ID uniqueness before writing.

Results are `200` with `{result, job}` even when verification does **not** attach, so the
operator sees the exact reason. Outcomes include `recovered`, `attached`, `unverifiable_content`,
`unverifiable_metadata`, `mismatch_model`, `mismatch_task_type`, `mismatch_account`,
`mismatch_window`, `mismatch_duration`, `mismatch_voice`, `mismatch_text`,
`mismatch_settings`, `multiple_match`, `not_found`, `outside_provider_window`,
`network_unverified`, `provider_unavailable`, `reused_task_id`, `not_resumable` and
`recovery_failed`.

#### What each provider can prove

- **MiniMax-H3** (`GET /v2/query/video_generation/{id}`, docs:
  <https://platform.minimax.io/docs/api-reference/video-generation-v2-query.md>): model,
  `task_type`, `created_at`, duration, resolution, ratio and usage. The documented response
  does **not** return the original prompt or input media for generation/regeneration tasks
  (`content.prompt` exists only for H3-Context-IR). Output metadata is not content identity, so
  a **new** MiniMax task ID returns `unverifiable_content` and stays unresolved. The task query
  is limited to the last seven days.
- **Already-accepted MiniMax task**: a locally bound task is trusted only when the supplied ID
  exactly matches one accepted attempt row **and** that row's frozen `inputManifestSha256`
  matches the job's frozen/provisional manifest hash. That local create binding is the
  original-content identity; reconciliation may refresh usage/poll/download without requiring
  an undocumented provider content field, and it never recreates the task. A task ID that is
  merely recorded on the job but has a missing or mismatched frozen manifest hash is **not** a
  trusted binding: MiniMax's output metadata cannot prove content, so it stays
  `unverifiable_content`. A task ID with no local binding at all is treated the same way.
  A partially unresolved multi-segment job is not resumed unless every other unresolved
  segment already has its own trusted task ID.
- **ElevenLabs** (`GET /v1/history`, `GET /v1/history/{id}`, `GET /v1/history/{id}/audio`;
  docs: <https://elevenlabs.io/docs/api-reference/history/list>,
  <https://elevenlabs.io/docs/api-reference/history/get>,
  <https://elevenlabs.io/docs/api-reference/history/get-audio>): history returns the text,
  model, voice, settings and creation time. A match requires the **exact frozen script**, model,
  voice, creation window, and any frozen `stability`/`similarity_boost` values. The audio is
  then downloaded through the documented read-only history-audio endpoint. No text-to-speech
  request is made.
- Voice recovery never reprices from current Settings or from reported credits. It uses the
  captured `params.costRateSnapshot` (I07B-compatible) or frozen
  `job_provenance.rateSnapshot`, plus the frozen raw input characters/model, through the shared
  pure `settleVoice` helper. The recorded money is the model-specific **list price** at that
  captured version (for example `$0.08/1k` quality and `$0.04/1k` Flash in the checked v1
  snapshot); `credits` and `character_count_change_from/to` remain reported consumption evidence
  only. An optional effective-plan estimate is produced only from an explicitly captured
  effective basis; it never falls back to current Settings. A legacy job with no captured
  snapshot keeps its unknown/legacy basis and reservation (no current price, no synthetic $0).

### `POST /api/jobs/:id/reconcile-zero`

Body: `{ "reason": "<non-empty operator reason>", "billingReference": "<non-empty provider billing reference>" }`

Operator-only dashboard action. Authorization is about the **caller**, not the job origin: an
`x-h3-source: mcp` request is `403 MCP_FORBIDDEN`, and no MCP zero tool exists, but a dashboard
operator may close an unresolved job that originated from MCP. Its `source` remains visible as
audit attribution (`jobSource`). The action appends an immutable `reconciliation_events` audit
row with actor, timestamp, reason, billing reference, prior reservation/amount, released
remainder, retained known charge and character counts, and writes a readable `job_events` line.

Rules:

- Only the **unresolved monetary remainder** closes. The ledger is never edited; known confirmed
  charges stay exactly as recorded. A partial-known-charge job keeps its known charge.
- Failed/cancelled status is not a refund claim. The job, attempts, ledger, outputs and event
  history are retained.
- **ElevenLabs raw characters stay held.** A $0 plan invoice/refund does not prove the request
  never ran. The reservation stays open with `remaining_microusd = 0` and its
  `input_characters`/`character_state` unchanged, so the submitted-character meter still counts
  those characters. Only provider verification can establish execution/non-execution.
- Duplicate submissions with the same job + billing reference are idempotent and release/apply
  nothing twice. A different reference after a closure is `409 ALREADY_CLOSED`.
- Running, non-unresolved or fully confirmed jobs are refused.
- Releasing the submission operation lets an **explicit** future submit open a new operation;
  nothing regenerates automatically, and the old idempotency key still returns the old job.
  Exception: a **successful regeneration (2K child)** keeps its canonical parent-operation
  guard even after read-only/operator closure, so no duplicate child/final can be admitted.
  Only a definitively zero/rejected, fully resolved upgrade may release the guard for an
  explicit new attempt. Partial known charges remain in the ledger in every case.

## Persistence

Existing tables are used for jobs, attempts, reservations, ledger, operations and activity.
The only migration is `reconciliation_events` (stored under the existing `MIGRATIONS` array):

```
reconciliation_events(id, job_id, at, kind, outcome, provider, provider_task_id,
  billing_reference, reason, actor, amount_before_microusd, amount_released_microusd,
  characters_before, characters_released, known_charge_microusd, evidence_json,
  dedupe_key UNIQUE)
```

Justification: `job_events.message` is a truncated, unstructured activity line and cannot
provide idempotent duplicate detection or queryable audit amounts/actor/billing reference.
`reconciliation_events` is append-only (no update/delete helper) and preserves the prior
reservation and known-charge snapshot without changing the original job or ledger records.
`evidence_json` never contains keys, auth headers or signed provider URLs.

## Standalone UI component

Mount it inside Settings → Budget & rates (I09B owns that page; this component does not edit
`Settings.tsx`/`Usage.tsx`):

```tsx
import { UnresolvedSubmissions } from "../components/unresolved-submissions";

<UnresolvedSubmissions
  onChanged={(jobId, action) => void refreshSettingsAndSpend()}
  onOpenJob={(jobId) => openTake(jobId)}
  settingsHref="/settings/providers"
/>;
```

Props/contract (all optional except none):

```ts
type UnresolvedSubmissionsProps = {
  initialJobs?: UnresolvedSubmissionDto[];
  onChanged?: (jobId: string, action: "verify" | "manual-zero") => void;
  onOpenJob?: (jobId: string) => void;
  settingsHref?: string;   // default "/settings/providers"
  apiBase?: string;        // default "" (same origin)
  title?: string;
  className?: string;
};
```

The component exports `UnresolvedSubmissions` (named and default) plus its wire DTOs
(`UnresolvedSubmissionDto`, `ReconcileResultDto`, `ManualZeroResultDto`, `ReconcileEvidenceDto`,
`ManualZeroAuditDto`) and `manualZeroReady(reason, ref, confirmed)`. It owns
`unresolved-submissions.css`; it does not depend on `useStudio`, does not poll on a timer, does
not auto-fill a task ID, and does not offer any paid retry. It shows known charge, reserved
exposure, raw characters held, verification evidence/reasons and the operator audit. The manual
dialog requires a reason, a provider billing reference and an explicit human confirmation
checkbox; it explains retained known charges and that ElevenLabs characters are not freed by a
$0 invoice/refund.

## Tests

`test/reconciliation.test.ts` exercises the real HTTP routes, service, runner and SQLite rows
with mocked read-only provider responses and synthetic media under a temporary
`H3_STUDIO_DATA_DIR`:

- MiniMax new-ID content is unverifiable; model/type/window/duration/account mismatches,
  reused IDs and network reads remain unresolved with funds held.
- An accepted MiniMax task with the exact frozen `inputManifestSha256` resumes polling/download
  with **zero new creates**; a missing/mismatched binding stays unverifiable and is never
  recreated.
- A successful 2K child keeps its canonical parent-operation guard after operator closure; only
  a definitively zero/rejected upgrade releases it.
- Valid ElevenLabs history recovers audio read-only, settles the frozen model-specific list
  price once and makes **zero TTS calls**; reported credits/from/to remain separate usage
  evidence. A Settings-rate change after admission does not alter the recovered list cost.
- A legacy voice job without a captured rate snapshot recovers audio but invents no current
  price and no $0 charge; its reservation stays held.
- An existing known voice charge is preserved in one ledger row with no duplicate charge/TTS.
- Manual zero is idempotent, preserves known charges and history, refuses running/confirmed
  targets and MCP callers, allows a dashboard operator to close an MCP-origin job, validates
  reason/reference, and keeps ElevenLabs raw characters held.

No live provider/key calls are made. The full suite plus `npm run typecheck` and `npm run build`
is the completion gate.

## Known account/API limits

- MiniMax does not expose original generation content in its documented query response, so new
  MiniMax task IDs cannot be proven and intentionally remain unresolved.
- MiniMax task queries are limited to seven days; older IDs return an explicit
  `outside_provider_window`/`not_found` reason and stay held.
- ElevenLabs history retention is account-dependent; a missing item is `not_found` and never
  treated as proof of non-execution or a zero charge. No documented read endpoint proves that an
  unknown request never ran, so raw submitted characters cannot be freed by this panel.
- No provider balance/refund API is used. The operator's billing reference is the audit basis;
  the dashboard does not claim a refund.
- Recovered ElevenLabs money is the model-specific list price at the captured rate snapshot and
  frozen raw character count. Reported provider credits/from/to are never converted to money,
  and current Settings never reprice a recovered historical request. A missing captured snapshot
  leaves the amount unknown/reserved rather than using today's price.
