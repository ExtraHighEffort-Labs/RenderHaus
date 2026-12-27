import { getRegisteredToolNames } from "../src/mcp/tools.js";
// Both MCP doors over real stdio, with empty data dirs (no keys):
//  - local:  dist/mcp/index.js (in-process studio)
//  - remote: the bundled single-file client talking HTTP to a real studio server process
// Checks tools, missing-key errors, estimates, and remote file upload. No provider calls.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const env = (extra: Record<string, string>) => ({ ...(process.env as Record<string, string>), ...extra });
const text = (r: any) => (r.content as any)[0].text as string;
const children: ChildProcess[] = [];
after(() => children.forEach((c) => c.kill()));

test("remote startup checks and offline opt-out", { timeout: 25_000 }, async () => {
  const clientPath = path.resolve("dist/mcp-client/h3-studio-mcp.mjs");
  const socket = net.createServer();
  await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = (socket.address() as net.AddressInfo).port;
  await new Promise<void>((resolve, reject) => socket.close((err) => err ? reject(err) : resolve()));
  const closed = `http://127.0.0.1:${port}`;
  const run = (base: string) => new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [clientPath, "--server", base], { stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
  const start = Date.now();
  const refused = await run(closed);
  assert.notEqual(refused.code, 0);
  assert.ok(Date.now() - start < 20_000);
  assert.match(refused.stderr, /ECONNREFUSED/);
  assert.match(refused.stderr, /--no-startup-check/);

  const server = http.createServer((_req, res) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ name: "something-else" })));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await run(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /isn't a RenderHaus studio/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }

  const mcp = await connect(process.execPath, [clientPath, "--server", closed, "--no-startup-check"], {});
  try {
    assert.ok((await mcp.listTools()).tools.length > 0);
  } finally {
    await mcp.close();
  }
});

async function connect(command: string, args: string[], extraEnv: Record<string, string>) {
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StdioClientTransport({ command, args, env: env(extraEnv), stderr: "ignore" }));
  return client;
}

test("local MCP server: tools, missing-key error, estimate", async () => {
  const entry = path.resolve("dist/mcp/index.js");
  assert.ok(fs.existsSync(entry), "run npm run build first");
  const client = await connect(process.execPath, [entry], { H3_STUDIO_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-mcp-")) });
  try {
    assert.equal(client.getServerVersion()?.name, "h3-studio");
    assert.equal(client.getServerVersion()?.title, "RenderHaus");
    const tools = (await client.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "studio_status")?.title, "RenderHaus status");
    const names = tools.map((t) => t.name);
    for (const n of ["h3_generate", "h3_recast", "h3_estimate", "el_list_voices", "el_generate_voice", "el_estimate", "job_status", "job_wait", "job_download", "list_jobs", "h3_list_presets", "h3_compile_preset", "h3_estimate_preset", "h3_generate_preset", "desk_export_contact_sheet"]) assert.ok(names.includes(n), n);
    assert.deepEqual([...names].sort(), [...getRegisteredToolNames()].sort());
    assert.ok(!names.some((n) => /reconcile|reconciliation|zero|cap_reset|raise_cap/i.test(n)), "no MCP zero/cap-reset tool exists");

    // Slot/voice tool contracts (HTTP parity): the free estimate step rides the existing
    // desk_run_slot tool, and the voice tools expose the locked-look voice lane.
    const runSlot = tools.find((t) => t.name === "desk_run_slot")!;
    const runSlotSchema = runSlot.inputSchema as any;
    assert.deepEqual(runSlotSchema?.properties?.step?.enum, ["run", "voice", "video", "estimate"], "estimate maps onto the existing slot tool (no new tool)");
    for (const n of ["el_generate_voice", "el_estimate"]) {
      const t = tools.find((x) => x.name === n)!;
      assert.ok((t.inputSchema as any)?.properties?.look_revision_id, `${n} accepts look_revision_id`);
    }

    const voices = await client.callTool({ name: "el_list_voices", arguments: {} });
    const demo = await client.callTool({ name: "production_compose", arguments: { brief: { name: "Demo", feature: "Knowledge" } } });
    assert.equal(demo.isError, undefined, text(demo));
    const draft = JSON.parse(text(demo));
    assert.equal(draft.value.scenes[1].duration, 24);
    draft.value.scenes[1].title = "Updated";
    const edited = await client.callTool({ name: "production_document", arguments: { id: draft.id, revision: 1, production: draft.value } });
    assert.equal(edited.isError, undefined, text(edited));
    assert.equal(JSON.parse(text(edited)).revision, 2);
    assert.equal(voices.isError, true);
    assert.match(text(voices), /add keys in the RenderHaus dashboard Settings/);

    const gen = await client.callTool({ name: "h3_generate", arguments: { prompt: "A wide shot.", mode: "t2va", aspect: "16:9", duration: 5 } });
    assert.equal(gen.isError, true);
    assert.match(text(gen), /add keys in the RenderHaus dashboard Settings/);
    assert.doesNotMatch(text(gen), /env|environment variable/i);

    const est = await client.callTool({ name: "h3_estimate", arguments: { kind: "generate", prompt: "A wide shot.", mode: "t2va", aspect: "16:9", duration: 5 } });
    assert.equal(est.isError, undefined);
    const estBody = JSON.parse(text(est));
    assert.equal(estBody.estimate.totalUsd, 0.4);
    // I07B additive evidence over the same MCP door: rate basis, frozen manifest identity and
    // the three amounts I08 consumes (preview 768P / direct 2K / conditional regeneration).
    assert.equal(estBody.basis.rateVersion, "minimax-h3-base-2026-10-24");
    assert.match(estBody.manifestHash, /^[0-9a-f]{64}$/);
    assert.equal(estBody.costAlternatives.preview768.totalMicroUsd, 400_000);
    assert.equal(estBody.costAlternatives.direct2K.totalMicroUsd, 650_000);
    assert.equal(estBody.costAlternatives.conditionalRegeneration.totalMicroUsd, 250_000);
    assert.equal(estBody.costAlternatives.contextSignature, estBody.basis.contextSignature);

    const listed = await client.callTool({ name: "list_jobs", arguments: { limit: 5 } });
    assert.equal(listed.isError, undefined);
    const page = JSON.parse(text(listed));
    assert.equal(page.total, 0);
    assert.deepEqual(page.jobs, []);
    assert.equal(page.next_cursor, null);

    const lineage = await client.callTool({ name: "job_lineage", arguments: { job_id: "h3_missing" } });
    assert.equal(lineage.isError, true);
    assert.match(text(lineage), /No job h3_missing/);

    // camera templates are always available: the free catalog lists the seeded templates
    const cat = await client.callTool({ name: "h3_list_presets", arguments: {} });
    assert.equal(cat.isError, undefined, text(cat));
    assert.ok(JSON.parse(text(cat)).presets.length > 0);
  } finally {
    await client.close();
  }
});

test("remote MCP client (bundled single file) → studio over HTTP: check, status, upload + estimate, key errors", async () => {
  const client = path.resolve("dist/mcp-client/h3-studio-mcp.mjs");
  assert.ok(fs.existsSync(client), "run npm run build first");
  const port = String(43000 + Math.floor(Math.random() * 1000));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-remote-"));
  const server = spawn(process.execPath, [path.resolve("dist/server/index.js")], { env: env({ H3_STUDIO_DATA_DIR: dataDir, H3_STUDIO_PORT: port }), stdio: "ignore" });
  children.push(server);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  const health = await (await fetch(`${base}/api/health`)).json() as { name: string; displayName: string };
  assert.equal(health.name, "h3-studio");
  assert.equal(health.displayName, "RenderHaus");

  // --check self-test
  const out = execFileSync(process.execPath, [client, "--server", base, "--check"], { encoding: "utf8" });
  assert.match(out, /RenderHaus reachable/);
  assert.match(out, /MiniMax: +NOT connected/);

  // a local clip that only exists on "this machine"
  const clip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "h3clip-")), "clip.mp4");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=640x360:r=24:d=5", "-f", "lavfi", "-i", "sine=d=5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip]);
  const photo = path.join(path.dirname(clip), "photo.png");
  execFileSync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=s=512x512:d=1", "-frames:v", "1", photo]);

  const mcp = await connect(process.execPath, [client, "--server", base], {});
  try {
    assert.equal(mcp.getServerVersion()?.name, "h3-studio");
    assert.equal(mcp.getServerVersion()?.title, "RenderHaus");
    const tools = (await mcp.listTools()).tools;
    assert.equal(tools.find((t) => t.name === "studio_status")?.title, "RenderHaus status");
    const names = tools.map((t) => t.name);
    assert.deepEqual([...names].sort(), [...getRegisteredToolNames()].sort());
    assert.ok(!names.some((n) => /reconcile|reconciliation|zero|cap_reset|raise_cap/i.test(n)), "no MCP zero/cap-reset tool exists");
    const call = async (name: string, args: Record<string, unknown>) => mcp.callTool({ name, arguments: args });
    const pinned = await call("production_import", { file: photo });
    assert.equal(pinned.isError, undefined, text(pinned));
    assert.equal(JSON.parse(text(pinned)).kind, "image");
    const brand = await call("production_document", { kind: "kit", kit: { name: "Demo", logo: JSON.parse(text(pinned)).id } });
    assert.equal(brand.isError, undefined, text(brand));
    const cut = await call("production_compose", { brief: { name: "Product", feature: "Knowledge", kitId: JSON.parse(text(brand)).id } });
    assert.equal(cut.isError, undefined, text(cut));
    assert.equal(JSON.parse(text(cut)).value.kit.logo, JSON.parse(text(pinned)).id);
    const directed = JSON.parse(text(await call("production_compose", { brief: {
      name:"Directed", feature:"Example", template:"walkthrough", seconds:8, source:JSON.parse(text(pinned)).id,
      marks:[{at:1.6,x:.25,y:.2},{at:4.5,x:.8,y:.7}],
    } })));
    const camera = (action:string, args:Record<string,unknown>={})=>call("production_camera", {
      id:directed.id, sceneIndex:0, formats:["tiktok"], action, ...args,
    });
    const initial = JSON.parse(text(await camera("inspect")));
    assert.ok(initial.tracks[0].frames.length>=3);
    const settings = {preset:"steady", intensity:.42};
    const dry = JSON.parse(text(await camera("plan",{settings})));
    assert.deepEqual(dry.requiresReplace,["tiktok"]);
    assert.equal(dry.revision,1);
    assert.equal((await camera("apply",{revision:1,settings})).isError,true);
    assert.equal((await camera("apply",{replace:true,settings})).isError,true);
    const applied = JSON.parse(text(await camera("apply",{revision:1,replace:true,settings})));
    assert.equal(applied.revision,2);
    assert.deepEqual(applied.plans,dry.plans);
    const frames = applied.plans[0].frames;
    frames[0].zoom=1.1;
    assert.equal((await camera("edit",{revision:1,frames})).isError,true);
    assert.equal(JSON.parse(text(await camera("edit",{revision:2,frames}))).revision,3);
    const reopened = JSON.parse(text(await call("production_document",{id:directed.id}))).value;
    assert.deepEqual(reopened.scenes[0].variants.tiktok.frames,frames);
    assert.deepEqual(reopened.scenes[0].variants.youtube,directed.value.scenes[0].variants.youtube);
    assert.equal(reopened.scenes[0].variants.tiktok.direction.preset,"steady");
    const direction = (action:string,args:Record<string,unknown>={})=>call("production_direct",{
      id:directed.id, sceneIndex:0,formats:["tiktok"],action, ...args,
    });
    const targets=[{at:1.3,x:.14,y:.6},{at:1.8,x:.88,y:.35,kind:"focus",label:"Score",
      result:{previous:"42",current:"52",priority:1,actionAt:1.3}}];
    const inspect=JSON.parse(text(await direction("inspect")));
    assert.equal(inspect.revision,3);
    const planned=JSON.parse(text(await direction("plan",{targets,style:true})));
    assert.equal(planned.reports[0].beats.length,2);
    assert.ok(planned.reports[0].accents.some((a:any)=>a.kind==="number"&&a.to===52));
    assert.equal((await direction("apply",{targets,revision:3})).isError,true);
    const appliedDirection=JSON.parse(text(await direction("apply",{targets,style:true,revision:3,replace:true})));
    assert.deepEqual(planned.reports,appliedDirection.reports);
    assert.equal(appliedDirection.revision,4);
    assert.equal((await direction("restore",{revision:3,replace:true,restoreRevision:2})).isError,true);
    const restored=JSON.parse(text(await direction("restore",{revision:4,replace:true,restoreRevision:3})));
    assert.equal(restored.revision,5);
    assert.deepEqual(JSON.parse(text(await call("production_document",{id:directed.id}))).value,reopened);
    const locked=JSON.parse(text(await direction("apply",{targets,revision:5,replace:true,preserveCamera:true})));
    assert.deepEqual(locked.reports[0].preserved.frames,frames);
    const retainedCamera=JSON.parse(text(await call("production_document",{id:directed.id}))).value.scenes[0].variants.tiktok;
    assert.deepEqual(retainedCamera.frames,frames);
    assert.ok(retainedCamera.accents.some((a:any)=>a.to===52));
    const created = JSON.parse(text(await call("desk_create_episode", { title: "Test episode", slots: 1 })));
    const slotId = created.slots[0].id;
    const db = new DatabaseSync(path.join(dataDir, "studio.sqlite"));
    db.prepare("INSERT INTO presets (id,name,role,voice_id,voice_name,ref_images,created_at,updated_at) VALUES ('fixture-character','Presenter','anchor','fixture-voice','Fixture',?,1,1)").run(JSON.stringify([photo]));
    const updated = await call("desk_update_slot", { slot_id: slotId, script: "Hello world", citation: "Source", notes: "Wide shot", preset_id: "fixture-character" });
    assert.equal(updated.isError, undefined, text(updated));
    assert.deepEqual(JSON.parse(text(updated)).blockers, []);
    const read = JSON.parse(text(await call("desk_episode", { episode_id: created.id })));
    assert.equal(read.slots[0].script, "Hello world");
    assert.equal(read.slots[0].citation, "Source");
    assert.equal(read.slots[0].notes, "Wide shot");
    const added = JSON.parse(text(await call("desk_add_slot", { episode_id: created.id })));
    const second = added.slots[1].id;
    const moved = JSON.parse(text(await call("desk_move_slot", { slot_id: second, direction: "up" })));
    assert.equal(moved.slots[0].id, second);
    db.prepare("INSERT INTO jobs (id,provider,kind,lane,status,params,estimate,estimate_usd,outputs,slot_id,source,created_at,updated_at) VALUES ('fixture-take','elevenlabs','el_tts','voice','succeeded','{}','{}',0,'[]',?,'mcp',1,1)").run(second);
    db.close();
    const refused = await call("desk_remove_slot", { slot_id: second });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /confirm=true.*remove|confirm=true/i);
    const removed = JSON.parse(text(await call("desk_remove_slot", { slot_id: second, confirm: true })));
    assert.equal(removed.slots.length, 1);
    const renamed = JSON.parse(text(await call("desk_update_episode", { episode_id: created.id, title: "Renamed" })));
    assert.equal(renamed.title, "Renamed");
    for (const [name, args] of [["desk_add_slot", { episode_id: "missing" }], ["desk_remove_slot", { slot_id: "missing" }], ["desk_update_slot", { slot_id: "missing", script: "x" }], ["desk_move_slot", { slot_id: "missing", direction: "up" }]] as const) {
      const bad = await call(name, args);
      assert.equal(bad.isError, true);
      assert.match(text(bad), /no (such )?(episode|slot)/i);
    }
    const status = JSON.parse(text(await mcp.callTool({ name: "studio_status", arguments: {} })));
    assert.match(status.budget_guard.period, /^\d{4}-\d{2}$/);
    assert.match(status.budget_guard.resets_at, /^\d{4}-\d{2}-01T00:00:00.000Z$/);
    assert.equal(typeof status.budget_guard.minimax.used_usd, "number");
    assert.equal(typeof status.budget_guard.elevenlabs.used_chars, "number");
    assert.equal(status.connection, "remote (tailnet)");
    assert.equal(status.ready, false);

    const est = await mcp.callTool({ name: "h3_estimate", arguments: { kind: "recast", source_video: clip, cast_photos: [photo], mapping_prompt: "The presenter becomes Image 1." } });
    assert.equal(est.isError, undefined, text(est));
    const e = JSON.parse(text(est));
    assert.equal(e.estimate.totalUsd, 0.8, "5 s out + 5 s in at $0.08");
    assert.equal(e.basis.rateVersion, "minimax-h3-base-2026-10-24");
    assert.match(e.manifestHash, /^[0-9a-f]{64}$/, "the remote quote carries frozen manifest identity too");
    // the files really travelled to the studio
    const uploads = fs.readdirSync(path.join(dataDir, "uploads"));
    assert.ok(uploads.length >= 2, `uploads on server: ${uploads.length}`);

    const voices = await mcp.callTool({ name: "el_list_voices", arguments: {} });
    assert.equal(voices.isError, true);
    assert.match(text(voices), /add keys in the RenderHaus dashboard Settings/);
    const rec = await mcp.callTool({ name: "h3_recast", arguments: { source_video: clip, cast_photos: [photo], mapping_prompt: "The presenter becomes Image 1." } });
    assert.equal(rec.isError, true);
    assert.match(text(rec), /add keys in the RenderHaus dashboard Settings/);

    const missing = await mcp.callTool({ name: "h3_estimate", arguments: { kind: "recast", source_video: "C:/nope/missing.mp4", cast_photos: [photo], mapping_prompt: "x" } });
    assert.match(text(missing), /File not found on this machine/);
  } finally {
    await mcp.close();
  }

  // a studio that isn't reachable gives a tailnet hint, not a stack trace
  assert.throws(() => execFileSync(process.execPath, [client, "--server", "http://127.0.0.1:9", "--check"], { encoding: "utf8", stdio: "pipe" }), /Tailscale/);
});
