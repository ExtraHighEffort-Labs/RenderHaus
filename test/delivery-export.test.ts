// I11 local delivery variants + Episode provenance export. Synthetic media, real ffmpeg,
// isolated H3 data dir, no keys and no network/provider calls.
import {
  TMP, MEDIA, ff, sha, shaFile, RAW, RAW_TAMPER, VOICE, VOICE_LOST, RED, GREEN,
  core, loadCore, makeBaseMedia, cleanupTmp, estimate, makeVideoJob, req, noNetwork,
} from "./helpers/studio-fixtures.js";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

before(() => makeBaseMedia());
before(loadCore);
after(cleanupTmp);

function toneHz(file: string): number {
  const buf = execFileSync("ffmpeg", ["-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "8000", "-t", "0.5", "-f", "s16le", "-"], { maxBuffer: 8 << 20 });
  const samples = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 2));
  let crossings = 0;
  for (let i = 1; i < samples.length; i++) if ((samples[i - 1] < 0 && samples[i] >= 0) || (samples[i - 1] >= 0 && samples[i] < 0)) crossings++;
  return crossings / (2 * 0.5);
}

test("local delivery variants rebuild from verified raw segments only, keyless and charge-free", async () => {
  const job = await makeVideoJob("delivery");
  const before = core.jobs.getJob(job.id)!;
  const provenance = core.prov.getJobProvenance(job.id)!;
  const rawHash = (before.params as any).segments[0].rawOutputMedia.sha256;
  const oldMain = before.outputs.find((o) => o.role === "main")!;
  const oldMainHash = shaFile(oldMain.path);
  const oldVariantCount = (before.params as any).deliveryVariants?.length ?? 0;
  const oldActual = before.actualUsd;

  const realFetch = globalThis.fetch;
  let network = 0;
  globalThis.fetch = (async () => {
    network++;
    throw new Error("network is forbidden in local delivery");
  }) as typeof fetch;
  try {
    const h3 = await core.delivery.deliverJob(job.id, "h3");
    assert.equal(h3.reused, false);
    assert.equal(h3.variant.soundtrack, "h3");
    assert.ok(fs.existsSync(h3.variant.url ? path.join(process.env.H3_STUDIO_DATA_DIR!, h3.variant.url.replace(/^\/files\//, "").split("/").map(decodeURIComponent).join(path.sep)) : ""));
    assert.ok(Math.abs(h3.variant.durationS - 4) < 0.2);
    assert.equal(shaFile((core.jobs.getJob(job.id)!.outputs.find((o) => o.variantId === h3.variant.id)!).path), h3.variant.sha256);
    assert.ok(toneHz((core.jobs.getJob(job.id)!.outputs.find((o) => o.variantId === h3.variant.id)!).path) > 350, "H3 native audio keeps the 440 Hz provider tone");

    const voice = await core.delivery.deliverJob(job.id, "voice");
    assert.equal(voice.reused, false);
    assert.notEqual(voice.variant.sha256, h3.variant.sha256);
    assert.ok(Math.abs(voice.variant.durationS - 4) < 0.2, "voice delivery pads to the saved video duration");
    const voiceFile = core.jobs.getJob(job.id)!.outputs.find((o) => o.variantId === voice.variant.id)!.path;
    assert.ok(toneHz(voiceFile) < 350, "voice delivery uses the 220 Hz frozen reference");

    const repeat = await core.delivery.deliverJob(job.id, "h3");
    assert.equal(repeat.reused, true, "repeat identical choice reuses the verified variant");
    assert.equal(repeat.variant.id, h3.variant.id);
    assert.equal((core.jobs.getJob(job.id)!.params as any).deliveryVariants.length, oldVariantCount + 2);

    const after = core.jobs.getJob(job.id)!;
    assert.equal(after.actualUsd, oldActual, "delivery never changes charges");
    assert.equal(shaFile(oldMain.path), oldMainHash, "old main output remains untouched");
    assert.equal(core.prov.getJobProvenance(job.id)!.manifestSha256, provenance.manifestSha256, "input manifest hash is unchanged");
    assert.equal((after.params as any).segments[0].rawOutputMedia.sha256, rawHash);
    assert.ok(after.outputs.find((o) => o.role === "main"));
    assert.equal(network, 0, "zero network/provider calls");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("saved trim recipe is applied locally and repeat choice reuses the verified variant", async () => {
  const job = await makeVideoJob("trimmed recipe", { duration: 4, trimTo: 2, voice: false });
  const rawSha = (core.jobs.getJob(job.id)!.params as any).segments[0].rawOutputMedia.sha256;
  const out = await core.delivery.deliverJob(job.id, "h3");
  assert.equal(out.variant.recipe.segments[0].trimTo, 2);
  assert.ok(Math.abs(out.variant.recipe.totalDurationS - 2) < 0.001);
  assert.ok(Math.abs(out.variant.durationS - 2) < 0.2, "delivery follows the saved trim");
  assert.notEqual(out.variant.sha256, rawSha, "a trimmed variant is a new local derivative");
  const file = core.jobs.getJob(job.id)!.outputs.find((o) => o.variantId === out.variant.id)!.path;
  assert.ok(toneHz(file) > 350, "native audio survives the local trim");
  const again = await core.delivery.deliverJob(job.id, "h3");
  assert.equal(again.reused, true);
  assert.equal(again.variant.id, out.variant.id);
  assert.equal((core.jobs.getJob(job.id)!.params as any).deliveryVariants.length, 1);
  assert.ok(fs.existsSync(file));
});

test("concurrent H3 and voice finalizations preserve both variants, main, unrelated state and spend", async () => {
  const job = await makeVideoJob("race h3 voice");
  core.prov.createBudgetReservation({ jobId: job.id, quoteMicroUsd: 400_000, reason: "race fixture" });
  core.spend.recordSpend(job, 0.4, { kind: "seconds", value: 4 }, "synthetic ledger basis");
  const main = job.outputs.find((o) => o.role === "main")!;
  const unrelated = { ...main, name: "unrelated.mp4", role: "segment" as const };
  core.jobs.patchJob(job.id, { params: { ...(job.params as any), customMarker: "keep-me" }, outputs: [...job.outputs, unrelated] });
  const before = core.jobs.getJob(job.id)!;
  const beforeReservation = core.prov.getBudgetReservation(job.id)!;
  const beforeTotals = core.spend.providerTotals("minimax");
  const beforeTaskCosts = core.prov.getProviderTaskCosts(job.id);
  const beforeManifest = core.prov.getJobProvenance(job.id)!.manifestSha256;
  const beforeMainSha = shaFile(main.path);

  const [h3, voice] = await noNetwork(() => Promise.all([core.delivery.deliverJob(job.id, "h3"), core.delivery.deliverJob(job.id, "voice")]));
  const latest = core.jobs.getJob(job.id)!;
  const variants = (latest.params as any).deliveryVariants as any[];
  assert.equal(variants.length, 2, "both concurrent variants survive");
  assert.deepEqual(new Set(variants.map((v) => v.soundtrack)), new Set(["h3", "voice"]));
  assert.equal(new Set(variants.map((v) => v.id)).size, 2);
  const deliveries = latest.outputs.filter((o) => o.role === "delivery");
  assert.equal(deliveries.length, 2);
  assert.ok(latest.outputs.find((o) => o.role === "main"), "historical main remains");
  assert.ok(latest.outputs.find((o) => o.name === "unrelated.mp4" && o.role === "segment"), "unrelated output remains");
  assert.equal((latest.params as any).customMarker, "keep-me", "unrelated params remain");

  const selectedId = (latest.params as any).selectedDeliveryId;
  assert.ok(variants.some((v) => v.id === selectedId), "selected id names an authoritative variant");
  const selectedDelivery = deliveries.find((o) => o.variantId === selectedId);
  assert.ok(selectedDelivery, "selected output exists");
  assert.equal(selectedDelivery!.sha256, variants.find((v) => v.id === selectedId)!.sha256);
  assert.equal(shaFile(main.path), beforeMainSha, "main file is untouched");
  assert.equal(latest.actualUsd, before.actualUsd);
  assert.deepEqual(latest.actual, before.actual);
  assert.deepEqual(latest.estimate, before.estimate);
  assert.equal(core.prov.getJobProvenance(job.id)!.manifestSha256, beforeManifest);
  const afterReservation = core.prov.getBudgetReservation(job.id)!;
  assert.equal(afterReservation.state, beforeReservation.state);
  assert.equal(afterReservation.remainingMicroUsd, beforeReservation.remainingMicroUsd);
  assert.equal(afterReservation.originalQuoteMicroUsd, beforeReservation.originalQuoteMicroUsd);
  assert.deepEqual(core.spend.providerTotals("minimax"), beforeTotals);
  assert.deepEqual(core.prov.getProviderTaskCosts(job.id), beforeTaskCosts);
  assert.ok(h3.variant.id && voice.variant.id);
  assert.ok([h3.variant.soundtrack, voice.variant.soundtrack].includes("h3"));
  assert.ok([h3.variant.soundtrack, voice.variant.soundtrack].includes("voice"));
});

test("simultaneous same-recipe requests reuse one authoritative variant with no duplicate selected identity", async () => {
  const job = await makeVideoJob("race same recipe");
  const [a, b] = await noNetwork(() => Promise.all([core.delivery.deliverJob(job.id, "h3"), core.delivery.deliverJob(job.id, "h3")]));
  const latest = core.jobs.getJob(job.id)!;
  const variants = (latest.params as any).deliveryVariants as any[];
  assert.equal(variants.length, 1, "one authoritative identity for one recipe");
  assert.equal(latest.outputs.filter((o) => o.role === "delivery").length, 1);
  assert.equal(a.variant.id, variants[0].id);
  assert.equal(b.variant.id, variants[0].id);
  assert.equal((latest.params as any).selectedDeliveryId, variants[0].id);
  assert.equal([a.reused, b.reused].filter(Boolean).length >= 1, true, "at least one request reused the winner");
  assert.equal([a.reused, b.reused].filter((x) => !x).length, 1, "exactly one request published the variant");
  const root = path.join(core.paths.paths.jobs, job.id, "deliveries");
  assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith(".staging-")), [], "no staging artifacts remain");
  assert.equal(new Set(variants.map((v) => v.sha256)).size, 1);
});

test("HTTP delivery route is keyless/local and reports versions; old outputs remain downloadable", async () => {
  const job = await makeVideoJob("delivery-http");
  const res = await req("POST", `/api/jobs/${job.id}/delivery`, { soundtrack: "h3" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.delivery.selectedId, body.variant.id);
  assert.equal(body.variant.soundtrack, "h3");
  assert.equal(body.job.delivery.variants.length, 1);
  assert.ok(body.job.outputs.find((o: any) => o.role === "main"), "historical main output remains");
  const selectedOutput = body.job.outputs.find((o: any) => o.variant_id === body.delivery.selectedId);
  assert.ok(selectedOutput, "public DTO exposes the selected variant with variant_id");
  assert.equal(selectedOutput.url, body.variant.url);
  assert.equal(selectedOutput.soundtrack, "h3");
  assert.ok(body.variant.url.startsWith(`/files/jobs/${job.id}/deliveries/`));
  const fileRes = await req("GET", body.variant.url);
  assert.equal(fileRes.status, 200);
  const invalid = await req("POST", `/api/jobs/${job.id}/delivery`, { soundtrack: "source" });
  assert.equal(invalid.status, 422);
});

test("missing/tampered raw or voice blocks explicitly and never falls back to a delivery mux", async () => {
  const job = await makeVideoJob("delivery-blocks", { raw: RAW_TAMPER, voice: false, duration: 1 });
  await assert.rejects(core.delivery.deliverJob(job.id, "voice"), (e: any) => e.code === "VOICE_UNAVAILABLE");
  const rawSha = (core.jobs.getJob(job.id)!.params as any).segments[0].rawOutputMedia.sha256;
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", rawSha), { recursive: true, force: true });
  await assert.rejects(core.delivery.deliverJob(job.id, "h3"), (e: any) => e.code === "RAW_UNAVAILABLE");
  assert.equal((core.jobs.getJob(job.id)!.params as any).deliveryVariants, undefined, "a blocked rebuild records no variant");
});

test("Episode contact sheet verifies current kept selection, order, frozen citations and provenance hashes", async () => {
  const ep = core.desk.createEpisode(`I11 "quoted" æ—¥æœ¬èªž ðŸŽ¬`, "2026-10-24", 3);
  const [slot1, slot2] = ep.slots;
  core.prov.insertMotionPreset({ id: "locked-presenter", version: 1, name: "Locked presenter", description: "test", templateText: "test", defaults: {}, fieldSchema: {}, active: true });
  const frozen1 = { id: slot1.id, position: 1, script: "FROZEN script æ—¥æœ¬èªž", citation: "FROZEN citation https://example.com â€” 'quote'" };
  const frozen2 = { id: slot2.id, position: 2, script: "FROZEN second line", citation: "FROZEN second citation" };
  const job1 = await makeVideoJob("red keeper", { video: RED, duration: 4, episodeId: ep.id, slotId: slot1.id, frozenSlot: frozen1, motionPreset: { id: "locked-presenter", version: 1 }, finalPrompt: "Frozen final prompt æ—¥æœ¬èªž", voicePath: VOICE_LOST, look: { lookRevisionId: "look_i11_1", characterId: "pr_i11", characterDisplayName: "Chet", lookKey: "default", revision: 1, displayName: "Default On-Air v1", continuityNotes: "", visualLook: null, voiceConfig: null, assets: [], lockedAt: 1 } });
  const job2 = await makeVideoJob("green keeper", { video: GREEN, duration: 8, episodeId: ep.id, slotId: slot2.id, frozenSlot: frozen2, voicePath: VOICE_LOST });
  core.svc.verdict(job1.id, "kept");
  core.svc.verdict(job2.id, "kept");
  const other = core.desk.createEpisode("Other episode", null, 1);
  const otherJob = await makeVideoJob("other keeper", { video: RED, duration: 4, episodeId: other.id, slotId: other.slots[0].id, frozenSlot: { script: "x", citation: "y" } });
  core.svc.verdict(otherJob.id, "kept");

  core.desk.updateSlot(slot1.id, { citation: "CURRENT edited citation â€” must not win" });
  const del = await core.delivery.deliverJob(job1.id, "h3");
  // Original reference loss must not block a finished kept deliverable; provenance stays
  // available and the local deliverable itself is intact.
  const voiceSha = core.prov.getJobProvenance(job1.id)!.manifest.manifest.voice!.audio!.sha256;
  fs.rmSync(path.join(process.env.H3_STUDIO_DATA_DIR!, "assets", voiceSha), { recursive: true, force: true });

  const result = await core.epx.exportEpisodeContactSheet(ep.id);
  assert.deepEqual(result.slots.map((s) => s.position), [1, 2], "slot order");
  assert.deepEqual(result.slots.map((s) => s.jobId), [job1.id, job2.id]);
  assert.equal(result.slots[0].script, "FROZEN script æ—¥æœ¬èªž", "frozen script wins over the edited slot");
  assert.equal(result.slots[0].citation, "FROZEN citation https://example.com â€” 'quote'", "frozen citation wins over the edited slot");
  assert.equal(result.slots[1].citation, "FROZEN second citation");
  assert.equal(result.manifest.episode.title, `I11 "quoted" æ—¥æœ¬èªž ðŸŽ¬`, "full Unicode title in the manifest");
  assert.deepEqual(result.manifest.selection.job_ids, [job1.id, job2.id]);
  assert.equal(result.width, 1040);
  assert.equal(result.height, 578);
  const pngPath = path.join(process.env.H3_STUDIO_DATA_DIR!, result.pngUrl.replace(/^\/files\//, "").split("/").map(decodeURIComponent).join(path.sep));
  const manifestPath = path.join(process.env.H3_STUDIO_DATA_DIR!, result.manifestUrl.replace(/^\/files\//, "").split("/").map(decodeURIComponent).join(path.sep));
  assert.ok(fs.existsSync(pngPath));
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestPath, "utf8")).selection.job_ids, [job1.id, job2.id], "PNG manifest matches the response");

  const prov = result.slots[0].provenance!;
  assert.equal(prov.finalPrompt, "Frozen final prompt æ—¥æœ¬èªž");
  assert.equal(prov.template?.id, "locked-presenter");
  assert.equal(prov.template?.version, 1);
  assert.equal(prov.template?.hash, null, "compiler version is not a template digest");
  assert.equal(prov.look?.revisionId, "look_i11_1");
  assert.equal(prov.look?.label, "Default On-Air v1");
  assert.equal(prov.rawOutputHashes?.[0], (core.jobs.getJob(job1.id)!.params as any).segments[0].rawOutputMedia.sha256);
  assert.ok(prov.segmentHashes?.length);
  assert.equal(prov.deliveryId, del.variant.id);
  assert.deepEqual(prov.deliveryHashes, [del.variant.sha256]);
  assert.equal(prov.manifestHash, core.prov.getJobProvenance(job1.id)!.manifestSha256);
  assert.equal(prov.costBasis?.amountUsd, 0.4);
  assert.equal(prov.costBasis?.basis, "synthetic ledger basis");
  assert.equal(prov.costBasis?.rateVersion, core.prov.MINIMAX_H3_RATE_V1.version);
  assert.equal(prov.versions?.compiler, "h3studio-raw-v1");
  assert.equal(result.slots[0].durationS, 4);
  assert.equal(result.slots[0].source.width, 320);

  const subset = await core.epx.exportEpisodeContactSheet(ep.id, [job2.id]);
  assert.deepEqual(subset.slots.map((s) => s.position), [2]);
  assert.deepEqual(subset.manifest.selection.job_ids, [job2.id]);

  await assert.rejects(core.epx.exportEpisodeContactSheet(ep.id, [otherJob.id]), (e: any) => e.code === "NOT_CURRENT_KEPT");

  const http = await req("POST", `/api/episodes/${ep.id}/contact-sheet`, { jobIds: [job1.id] });
  assert.equal(http.status, 200);
  const httpBody = await http.json();
  assert.deepEqual(httpBody.export.slots.map((s: any) => s.position), [1]);
  const pngRes = await req("GET", httpBody.export.pngUrl);
  assert.equal(pngRes.status, 200);
  const traversal = await req("GET", `/files/exports/%2e%2e/secrets.json`);
  assert.equal(traversal.status, 404);

  // Existing kept-video export is now versioned and carries the same provenance/order.
  const assets = await core.desk.exportEpisode(ep.id);
  assert.equal(assets.items.length, 2);
  assert.deepEqual(assets.items.map((i) => i.position), [1, 2]);
  assert.deepEqual(assets.missing, [3]);
  assert.equal(assets.items[0].citation, "FROZEN citation https://example.com â€” 'quote'");
  assert.equal(assets.items[0].character, "Chet");
  assert.equal(assets.items[0].provenance?.finalPrompt, "Frozen final prompt æ—¥æœ¬èªž");
  assert.equal(assets.items[0].delivery_variant_id, del.variant.id);
  assert.ok(assets.items.every((i) => fs.existsSync(i.file)));
  assert.ok(assets.dir.includes(`${path.sep}${ep.id}${path.sep}`));
  assert.ok(fs.existsSync(path.join(assets.dir, "manifest.json")));
  const keptManifest = JSON.parse(fs.readFileSync(path.join(assets.dir, "manifest.json"), "utf8"));
  assert.deepEqual(keptManifest.items.map((i: any) => i.position), [1, 2]);
  assert.equal(keptManifest.items[0].provenance.manifestHash, core.prov.getJobProvenance(job1.id)!.manifestSha256);
  assert.match(assets.manifest_url, /^\/files\/exports\//);
});

test("missing kept take blocks contact-sheet and kept-asset export with slot/job detail, not a blank sheet", async () => {
  const ep = core.desk.createEpisode("Missing output episode", null, 1);
  const slot = ep.slots[0];
  const job = await makeVideoJob("missing keeper", { video: RED, duration: 4, episodeId: ep.id, slotId: slot.id, frozenSlot: { script: "s", citation: "c" } });
  core.svc.verdict(job.id, "kept");
  const main = core.jobs.getJob(job.id)!.outputs.find((o) => o.role === "main")!;
  fs.rmSync(main.path, { force: true });
  const exportDir = path.join(core.paths.paths.exports, ep.id);
  const before = fs.existsSync(exportDir) ? fs.readdirSync(exportDir).length : 0;
  await assert.rejects(core.epx.exportEpisodeContactSheet(ep.id), (e: any) => {
    assert.equal(e.code, "MISSING_OUTPUTS");
    assert.equal(e.details.missing[0].position, 1);
    assert.equal(e.details.missing[0].jobId, job.id);
    return true;
  });
  const afterCount = fs.existsSync(exportDir) ? fs.readdirSync(exportDir).length : 0;
  assert.equal(afterCount, before, "no blank sheet published");
  await assert.rejects(core.desk.exportEpisode(ep.id), (e: any) => e.code === "MISSING_OUTPUTS");
});

test("main outputs must match their creation-time hash; legacy unhashed mains are explicitly blocked", async () => {
  const ep = core.desk.createEpisode("Main verification", null, 1);
  const job = await makeVideoJob("verified main", { video: RED, duration: 4, episodeId: ep.id, slotId: ep.slots[0].id });
  core.svc.verdict(job.id, "kept");
  const current = core.jobs.getJob(job.id)!;
  const main = current.outputs.find((o) => o.role === "main")!;
  assert.equal(core.deliverable.resolveEpisodeDeliverable(current).sha256, main.sha256);
  assert.equal((await core.desk.exportEpisode(ep.id)).items[0].sha256, main.sha256);
  assert.equal((await core.epx.exportEpisodeContactSheet(ep.id)).slots[0].jobId, job.id);

  fs.copyFileSync(GREEN, main.path);
  const blocked = (pattern: RegExp) => (e: any) => {
    assert.equal(e.code, "MISSING_OUTPUTS");
    assert.match(e.details.missing[0].reason, pattern);
    return true;
  };
  assert.throws(() => core.deliverable.resolveEpisodeDeliverable(current), (e: any) => e.code === "TAMPERED_OUTPUT");
  await assert.rejects(core.epx.exportEpisodeContactSheet(ep.id), blocked(/failed hash verification/));
  await assert.rejects(core.desk.exportEpisode(ep.id), blocked(/failed hash verification/));

  core.jobs.patchJob(job.id, { outputs: current.outputs.map((o) => o.role === "main" ? { ...o, sha256: undefined } : o) });
  await assert.rejects(core.epx.exportEpisodeContactSheet(ep.id), blocked(/legacy unhashed output cannot be verified/));
  await assert.rejects(core.desk.exportEpisode(ep.id), blocked(/legacy unhashed output cannot be verified/));

  // A separately created, verified variant is still a valid choice for a legacy job.
  const variant = await core.delivery.deliverJob(job.id, "h3");
  assert.equal(core.deliverable.resolveEpisodeDeliverable(core.jobs.getJob(job.id)!).variantId, variant.variant.id);
  assert.equal((await core.desk.exportEpisode(ep.id)).items[0].sha256, variant.variant.sha256);
  const selected = core.jobs.getJob(job.id)!;
  assert.throws(() => core.deliverable.resolveEpisodeDeliverable({ ...selected, params: { ...selected.params, selectedDeliveryId: "missing" } }), (e: any) => e.code === "MISSING_OUTPUTS");
  const external = { ...selected, params: { ...selected.params, deliveryVariants: [{ ...variant.variant, outputPath: RED }] } };
  assert.throws(() => core.deliverable.resolveEpisodeDeliverable(external), (e: any) => e.code === "TAMPERED_OUTPUT");
});

test("contact-sheet works through the MCP tool with safe URLs and no provider traffic", async () => {
  const ep = core.desk.createEpisode("MCP export", null, 1);
  const job = await makeVideoJob("mcp keeper", { video: RED, duration: 4, episodeId: ep.id, slotId: ep.slots[0].id, frozenSlot: { script: "mcp script", citation: "mcp citation" } });
  core.svc.verdict(job.id, "kept");

  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { registerTools } = await import("../src/mcp/tools.js");
  const backend = {
    mode: "local" as const,
    base: "http://127.0.0.1:4310",
    async raw(method: string, urlPath: string, init: { body?: BodyInit; json?: unknown } = {}) {
      const headers: Record<string, string> = { host: "127.0.0.1:4310", "x-h3-studio": "1", "x-h3-source": "mcp" };
      let body = init.body;
      if (init.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(init.json);
      }
      return core.app.fetch(new Request("http://127.0.0.1:4310" + urlPath, { method, headers, body }));
    },
    async prepareFile(p: string) {
      return p;
    },
  };
  const server = new McpServer({ name: "i11-test", version: "0.0.0" });
  registerTools(server, backend);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "i11-client", version: "0.0.0" });
  await client.connect(clientTransport);
  try {
    const res = await client.callTool({ name: "desk_export_contact_sheet", arguments: { episode_id: ep.id, selected_job_ids: [job.id] } });
    assert.equal(res.isError, undefined, (res.content as any)[0].text);
    const body = JSON.parse((res.content as any)[0].text);
    assert.match(body.export.pngUrl, /^\/files\/exports\//);
    assert.match(body.export.manifestUrl, /^\/files\/exports\//);
    assert.deepEqual(body.export.manifest.selection.job_ids, [job.id]);
  } finally {
    await client.close();
  }
});

test("export cost basis comes from the authoritative money-evidence read model, not raw actualUsd", async () => {
  const ep = core.desk.createEpisode("Money evidence episode", null, 4);
  const [slotProv, slotPartial, slotZero, slotLegacy] = ep.slots;

  // Displayed provisional total with no ledger row, no task usage and no held reservation:
  // actualUsd is NOT recorded money, so the amount stays null and the evidence says unknown.
  const provisional = await makeVideoJob("provisional total", { video: RED, duration: 4, episodeId: ep.id, slotId: slotProv.id, ledger: false });
  // Confirmed partial: a recorded partial ledger portion plus an open held reservation.
  const partial = await makeVideoJob("partial settle", { video: RED, duration: 4, episodeId: ep.id, slotId: slotPartial.id, ledger: { usd: 0.25, evidence: "partial" } });
  core.prov.createBudgetReservation({ jobId: partial.id, quoteMicroUsd: 150_000 });
  // Recorded zero charge: a real zero, not an invented one.
  const zero = await makeVideoJob("known zero", { video: RED, duration: 4, episodeId: ep.id, slotId: slotZero.id, ledger: { usd: 0, evidence: "confirmed_zero" }, actualUsd: 0 });
  // Legacy baseline: labeled legacy_unverified, amount and rates unchanged.
  const legacy = await makeVideoJob("legacy baseline", { video: GREEN, duration: 4, episodeId: ep.id, slotId: slotLegacy.id, ledger: { usd: 1.2, evidence: "legacy_unverified", rateVersion: "legacy-card-2025-01-01" } });
  for (const j of [provisional, partial, zero, legacy]) core.svc.verdict(j.id, "kept");

  const sheet = await core.epx.exportEpisodeContactSheet(ep.id);
  const byJob = new Map(sheet.slots.map((s) => [s.jobId, s.provenance!.costBasis!]));
  assert.equal(byJob.get(provisional.id)!.amountUsd, null, "provisional actualUsd is not recorded money");
  assert.equal(byJob.get(provisional.id)!.evidence, "unknown");
  assert.equal(byJob.get(partial.id)!.amountUsd, 0.25, "partial exports only the confirmed portion");
  assert.equal(byJob.get(partial.id)!.evidence, "partial");
  assert.equal(byJob.get(partial.id)!.reservedUsd, 0.15, "held reservation is reported separately");
  assert.equal(byJob.get(zero.id)!.amountUsd, 0, "a recorded zero charge stays a real zero");
  assert.equal(byJob.get(zero.id)!.evidence, "confirmed_zero");
  assert.equal(byJob.get(legacy.id)!.amountUsd, 1.2, "legacy ledger amount is kept unchanged");
  assert.equal(byJob.get(legacy.id)!.evidence, "legacy_unverified");
  assert.equal(byJob.get(legacy.id)!.rateVersion, "legacy-card-2025-01-01", "legacy rates are never repriced");

  // The kept-assets manifest and the contact-sheet JSON must agree on every take's cost.
  const assets = await core.desk.exportEpisode(ep.id);
  const assetByJob = new Map(assets.items.map((i) => [i.job_id, i]));
  for (const [jobId, cost] of byJob) {
    assert.equal(assetByJob.get(jobId)!.cost_usd, typeof cost.amountUsd === "number" ? cost.amountUsd : null, `kept-assets cost agrees with contact sheet for ${jobId}`);
  }
  const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(assets.dir, "manifest.json"), "utf8"));
  assert.equal(manifestOnDisk.items.find((i: any) => i.job_id === partial.id).provenance.costBasis.reservedUsd, 0.15);

  // Read-only guarantee: the source ledger/jobs/reservations rows are preserved exactly.
  const d = core.db.getDb();
  assert.equal((d.prepare("SELECT COUNT(*) AS n FROM ledger WHERE job_id = ?").get(partial.id) as { n: number }).n, 1);
  assert.equal((d.prepare("SELECT amount_usd AS amount_usd FROM ledger WHERE job_id = ?").get(legacy.id) as { amount_usd: number }).amount_usd, 1.2);
  assert.equal((d.prepare("SELECT remaining_microusd AS r FROM budget_reservations WHERE job_id = ?").get(partial.id) as { r: number }).r, 150_000);
  assert.equal(core.jobs.getJob(provisional.id)!.actualUsd, 0.4, "the displayed total itself is untouched");
});

test("export attribution is immutable: renames/reassigns after the take never rewrite it", async () => {
  const ep = core.desk.createEpisode("Immutable attribution episode", null, 3);
  const [slotManifest, slotVoice, slotLegacy] = ep.slots;
  const d = core.db.getDb();
  d.prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, created_at, updated_at) VALUES ('pr_rename_me', 'Live Renamed Character', 'anchor', 'v-1', 'V', 1, 1)").run();
  for (const s of ep.slots) d.prepare("UPDATE slots SET preset_id = 'pr_rename_me' WHERE id = ?").run(s.id);

  const manifestJob = await makeVideoJob("manifest keeper", { video: RED, duration: 4, episodeId: ep.id, slotId: slotManifest.id, look: { lookRevisionId: "look_imm_1", characterId: "pr_rename_me", characterDisplayName: "Chet Manifest", lookKey: "default", revision: 1, displayName: "Default v1", continuityNotes: "", visualLook: null, voiceConfig: null, assets: [], lockedAt: 1 } });
  const voiceJob = core.jobs.createJob({
    provider: "elevenlabs",
    kind: "el_tts",
    lane: "voice",
    label: "frozen voice",
    params: { text: "line", characters: 4, voiceId: "v-1", preset: "Chet Admission Name", modelTier: "fast", modelId: "eleven_v4" },
    estimate: { provider: "elevenlabs", totalUsd: 0.001, lines: [], units: { kind: "characters", value: 4 }, notes: [] },
    episodeId: ep.id,
    slotId: slotVoice.id,
    source: "dashboard",
  });
  core.jobs.patchJob(voiceJob.id, { status: "succeeded", actualUsd: 0.001 });
  const voiceSnapshotJob = await makeVideoJob("voice-linked keeper", { video: GREEN, duration: 4, episodeId: ep.id, slotId: slotVoice.id, look: null });
  core.jobs.patchJob(voiceSnapshotJob.id, { params: { ...(core.jobs.getJob(voiceSnapshotJob.id)!.params as any), audioReference: { jobId: voiceJob.id } } });
  // Truly legacy: no frozen manifest character, no linked frozen voice snapshot â€” only a frozen
  // slot preset id, which is an immutable identity and never a current-name join.
  const legacyJob = await makeVideoJob("legacy unknown keeper", { video: RED, duration: 4, episodeId: ep.id, slotId: slotLegacy.id, frozenSlot: { id: slotLegacy.id, position: 3, presetId: "pr_rename_me" } });
  for (const j of [manifestJob, voiceSnapshotJob, legacyJob]) core.svc.verdict(j.id, "kept");

  // Rename the character and reassign the slots AFTER the takes were kept.
  d.prepare("UPDATE presets SET name = 'Renamed After The Fact' WHERE id = 'pr_rename_me'").run();
  d.prepare("INSERT INTO presets (id, name, role, voice_id, voice_name, created_at, updated_at) VALUES ('pr_other', 'Whole Other Character', 'anchor', 'v-2', 'V', 1, 1)").run();
  d.prepare("UPDATE slots SET preset_id = 'pr_other' WHERE episode_id = ?").run(ep.id);

  const assets = await core.desk.exportEpisode(ep.id);
  const byJob = new Map(assets.items.map((i) => [i.job_id, i]));
  assert.equal(byJob.get(manifestJob.id)!.character, "Chet Manifest", "frozen manifest name survives renames");
  assert.equal(byJob.get(voiceSnapshotJob.id)!.character, "Chet Admission Name", "frozen voice-snapshot name survives renames/reassigns");
  assert.equal(byJob.get(legacyJob.id)!.character, null, "no immutable name means unknown, never the current preset name");
  assert.match(path.basename(byJob.get(legacyJob.id)!.file), /^03_Unknown\.mp4$/);
  assert.match(path.basename(byJob.get(voiceSnapshotJob.id)!.file), /^02_Chet_Admission_Name\.mp4$/);
  const manifestOnDisk = JSON.parse(fs.readFileSync(path.join(assets.dir, "manifest.json"), "utf8"));
  assert.equal(manifestOnDisk.items.find((i: any) => i.job_id === legacyJob.id).character, null);
  assert.equal(manifestOnDisk.items.find((i: any) => i.job_id === voiceSnapshotJob.id).character, "Chet Admission Name");
});
