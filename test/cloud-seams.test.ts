import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "renderhaus-cloud-seams-"));
const LOCAL_DATA = path.join(TMP, "local-data");
const WS_ALPHA_DIR = path.join(TMP, "workspaces", "ws_alpha");
const WS_BETA_DIR = path.join(TMP, "workspaces", "ws_beta");
process.env.H3_STUDIO_DATA_DIR = LOCAL_DATA;

const IMG_FIXTURE = path.join(TMP, "ref.png");
execFileSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=0x336699:s=128x128:d=0.1", "-frames:v", "1", IMG_FIXTURE], {
  stdio: "ignore",
  windowsHide: true,
});
const IMG_BYTES = fs.readFileSync(IMG_FIXTURE);

const { redact } = await import("../src/core/log.js");
const { closeDb } = await import("../src/core/db.js");
const { BudgetError } = await import("../src/core/spend.js");
const { snapshotAsset } = await import("../src/core/asset-store.js");
const { startRunner, stopRunnerAndDrain } = await import("../src/core/runner.js");
const { remoteBackend, request: mcpRequest } = await import("../src/mcp/backend.js");
const {
  registerCloudGateway,
  runWithStudioContext,
} = await import("../src/core/studio-context.js");
const { app } = await import("../src/server/app.js");

after(async () => {
  await stopRunnerAndDrain();
  registerCloudGateway(null);
  closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---------------------------------------------------------------- Mock At-Cost Cloud Wallet & Broker

type HoldRecord = { provider: string; heldMicroUsd: number };

class InMemoryCloudWallet {
  public available = new Map<string, number>();
  public holds = new Map<string, Map<string, HoldRecord>>();
  public ledger: Array<{ workspaceId: string; jobId: string; type: string; microUsd: number; reason?: string }> = [];

  setBalance(workspaceId: string, microUsd: number) {
    this.available.set(workspaceId, microUsd);
  }

  private wsHolds(workspaceId: string): Map<string, HoldRecord> {
    let m = this.holds.get(workspaceId);
    if (!m) {
      m = new Map();
      this.holds.set(workspaceId, m);
    }
    return m;
  }

  totalHeld(workspaceId: string): number {
    let sum = 0;
    for (const h of this.wsHolds(workspaceId).values()) sum += h.heldMicroUsd;
    return sum;
  }

  hold(input: { workspaceId: string; jobId: string; provider: string; quoteMicroUsd: number }): void {
    const avail = this.available.get(input.workspaceId) ?? 0;
    if (input.quoteMicroUsd > avail) {
      throw new BudgetError(
        `Insufficient RenderHaus Cloud credits: job needs $${(input.quoteMicroUsd / 1_000_000).toFixed(4)}, available $${(avail / 1_000_000).toFixed(4)}.`,
      );
    }
    this.available.set(input.workspaceId, avail - input.quoteMicroUsd);
    this.wsHolds(input.workspaceId).set(input.jobId, { provider: input.provider, heldMicroUsd: input.quoteMicroUsd });
    this.ledger.push({ workspaceId: input.workspaceId, jobId: input.jobId, type: "hold", microUsd: -input.quoteMicroUsd });
  }

  adjustHold(input: { workspaceId: string; jobId: string; remainingMicroUsd: number }): void {
    const cur = this.wsHolds(input.workspaceId).get(input.jobId);
    if (!cur) return;
    const delta = cur.heldMicroUsd - input.remainingMicroUsd;
    if (delta > 0) {
      this.available.set(input.workspaceId, (this.available.get(input.workspaceId) ?? 0) + delta);
    }
    cur.heldMicroUsd = input.remainingMicroUsd;
  }

  settle(input: { workspaceId: string; jobId: string; provider: string; settledMicroUsd: number; basis: string }): void {
    const holds = this.wsHolds(input.workspaceId);
    const cur = holds.get(input.jobId);
    const heldAmt = cur?.heldMicroUsd ?? 0;
    if (cur) {
      // Consume from hold; if actual > hold, deduct overage from available; if actual < hold, release() refunds remainder.
      if (input.settledMicroUsd <= heldAmt) {
        cur.heldMicroUsd = heldAmt - input.settledMicroUsd;
      } else {
        const extra = input.settledMicroUsd - heldAmt;
        cur.heldMicroUsd = 0;
        this.available.set(input.workspaceId, Math.max(0, (this.available.get(input.workspaceId) ?? 0) - extra));
      }
    }
    this.ledger.push({ workspaceId: input.workspaceId, jobId: input.jobId, type: "settle", microUsd: input.settledMicroUsd, reason: input.basis });
  }

  release(input: { workspaceId: string; jobId: string; reason: string }): void {
    const holds = this.wsHolds(input.workspaceId);
    const cur = holds.get(input.jobId);
    if (!cur) return;
    if (cur.heldMicroUsd > 0) {
      this.available.set(input.workspaceId, (this.available.get(input.workspaceId) ?? 0) + cur.heldMicroUsd);
      this.ledger.push({ workspaceId: input.workspaceId, jobId: input.jobId, type: "refund_hold", microUsd: cur.heldMicroUsd, reason: input.reason });
    }
    holds.delete(input.jobId);
  }

  balanceSummary(workspaceId: string) {
    const avail = this.available.get(workspaceId) ?? 0;
    const held = this.totalHeld(workspaceId);
    return {
      availableMicroUsd: avail,
      heldMicroUsd: held,
      availableUsd: avail / 1_000_000,
      heldUsd: held / 1_000_000,
      currency: "USD" as const,
      tier: workspaceId === "ws_beta" ? "pro" : "payg",
    };
  }
}

const wallet = new InMemoryCloudWallet();
wallet.setBalance("ws_alpha", 25_000); // $0.025 initial balance (too low for $0.04 gpt-image-1!)
wallet.setBalance("ws_beta", 5_000_000); // $5.00

const PLATFORM_KEYS: Record<string, string> = {
  minimax: "mm_platform_pool_secret_key_9999",
  elevenlabs: "el_platform_pool_secret_key_8888",
  openai: "sk_platform_openai_pool_secret_7777",
};

const committedBlobs: Array<{ workspaceId: string; relativePath: string; mime: string; bytes: number }> = [];
const offloadedRelativePaths = new Set<string>();

function makeContext(workspaceId: "ws_alpha" | "ws_beta", authMode: "session" | "bearer_token") {
  const dataDir = workspaceId === "ws_alpha" ? WS_ALPHA_DIR : WS_BETA_DIR;
  const allowUserKeys = workspaceId === "ws_beta"; // ws_alpha = Free PAYG (no BYOK), ws_beta = Studio Pro (BYOK allowed)
  return {
    workspaceId,
    dataDir,
    authMode,
    userId: `usr_${workspaceId}`,
    walletAdapter: wallet,
    credentialBroker: {
      allowUserKeys,
      capture(_ws: string, provider: string) {
        const k = PLATFORM_KEYS[provider];
        if (!k) return null;
        return { key: k, generation: `platform-gen-1:${provider}` };
      },
      status(_ws: string, provider: string) {
        const k = PLATFORM_KEYS[provider];
        if (!k) return null;
        return { present: true, hint: `••••${k.slice(-4)}`, savedAt: 1_700_000_000_000 };
      },
      usesPlatformWallet(_ws: string, provider: string) {
        return Boolean(PLATFORM_KEYS[provider]);
      },
    },
    blobStore: {
      onFileCommitted(entry: { workspaceId: string; relativePath: string; mime: string; bytes: number }) {
        committedBlobs.push(entry);
      },
      resolveReadUrl(input: { workspaceId: string; relativePath: string }) {
        const key = `${input.workspaceId}:${input.relativePath}`;
        if (!offloadedRelativePaths.has(key)) return null;
        return `https://r2-cdn.renderhaus.example/${input.workspaceId}/${input.relativePath}?sig=signed_r2`;
      },
    },
  };
}

// ---------------------------------------------------------------- Tests

test("1. Default OSS self-hosted mode runs unchanged when no CloudGateway is registered", async () => {
  registerCloudGateway(null);
  const res = await app.fetch(new Request("http://127.0.0.1:4310/api/status", { headers: { host: "127.0.0.1:4310" } }));
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.workspaceId, "local");
  assert.equal(body.wallet, null);
  assert.equal(path.resolve(body.dataDir), path.resolve(LOCAL_DATA));
});

test("2. CloudGateway enforces auth on /api/* and /files/*, preserves public /api/health, and enforces CSRF on cookie sessions", async () => {
  registerCloudGateway({
    hostAllowed: (h) => h === "app.renderhaus.example" || h.startsWith("127.0.0.1"),
    authenticate(c) {
      const auth = c.req.header("authorization") ?? "";
      if (auth === "Bearer rh_live_alpha_secret_token_123456") {
        return { ok: true, context: makeContext("ws_alpha", "bearer_token") };
      }
      if (auth === "Bearer rh_live_beta_secret_token_654321") {
        return { ok: true, context: makeContext("ws_beta", "bearer_token") };
      }
      const cookie = c.req.header("cookie") ?? "";
      if (cookie.includes("rh_session=alpha")) {
        return { ok: true, context: makeContext("ws_alpha", "session") };
      }
      if (cookie.includes("rh_session=beta")) {
        return { ok: true, context: makeContext("ws_beta", "session") };
      }
      return { ok: false, status: 401, error: "Sign in or provide a valid RenderHaus API token.", code: "unauthorized" };
    },
    listActiveContexts() {
      return [makeContext("ws_alpha", "bearer_token"), makeContext("ws_beta", "bearer_token")];
    },
  });

  // Public health probe remains reachable unauthenticated:
  const healthRes = await app.fetch(new Request("https://app.renderhaus.example/api/health", { headers: { host: "app.renderhaus.example" } }));
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as any;
  assert.equal(health.ok, true);
  assert.equal(health.name, "h3-studio");

  // Unauthenticated /api/status and /files/* are rejected with 401:
  const unauthApi = await app.fetch(new Request("https://app.renderhaus.example/api/status", { headers: { host: "app.renderhaus.example" } }));
  assert.equal(unauthApi.status, 401);

  const unauthFile = await app.fetch(new Request("https://app.renderhaus.example/files/uploads/secret.png", { headers: { host: "app.renderhaus.example" } }));
  assert.equal(unauthFile.status, 401);

  // Cookie session must still pass X-H3-Studio + same-Origin CSRF checks on mutating requests:
  const missingCsrf = await app.fetch(
    new Request("https://app.renderhaus.example/api/shows", {
      method: "POST",
      headers: { host: "app.renderhaus.example", cookie: "rh_session=alpha", "content-type": "application/json" },
      body: JSON.stringify({ name: "CSRF Attempt" }),
    }),
  );
  assert.equal(missingCsrf.status, 403);

  const crossOrigin = await app.fetch(
    new Request("https://app.renderhaus.example/api/shows", {
      method: "POST",
      headers: {
        host: "app.renderhaus.example",
        origin: "https://evil.example",
        cookie: "rh_session=alpha",
        "x-h3-studio": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Cross Origin Attempt" }),
    }),
  );
  assert.equal(crossOrigin.status, 403);
});

test("3. Multi-workspace SQLite & /files/* isolation: ws_alpha and ws_beta never share rows or media", async () => {
  const alphaHeaders = {
    host: "app.renderhaus.example",
    origin: "https://app.renderhaus.example",
    cookie: "rh_session=alpha",
    "x-h3-studio": "1",
  };
  const betaHeaders = {
    host: "app.renderhaus.example",
    origin: "https://app.renderhaus.example",
    cookie: "rh_session=beta",
    "x-h3-studio": "1",
  };

  // Create distinct shows in Alpha and Beta:
  const createAlpha = await app.fetch(
    new Request("https://app.renderhaus.example/api/shows", {
      method: "POST",
      headers: { ...alphaHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "Alpha Daily" }),
    }),
  );
  assert.equal(createAlpha.status, 200);

  const createBeta = await app.fetch(
    new Request("https://app.renderhaus.example/api/shows", {
      method: "POST",
      headers: { ...betaHeaders, "content-type": "application/json" },
      body: JSON.stringify({ name: "Beta Anthology" }),
    }),
  );
  assert.equal(createBeta.status, 200);

  // Upload an image into Alpha:
  const form = new FormData();
  form.append("file", new Blob([IMG_BYTES], { type: "image/png" }), "alpha-cast.png");
  const upRes = await app.fetch(
    new Request("https://app.renderhaus.example/api/uploads", {
      method: "POST",
      headers: alphaHeaders,
      body: form,
    }),
  );
  assert.equal(upRes.status, 200);
  const upData = (await upRes.json()) as { uploads: Array<{ url: string; path: string }> };
  assert.equal(upData.uploads.length, 1);
  const alphaFileUrl = upData.uploads[0].url;
  assert.ok(
    !path.isAbsolute(upData.uploads[0].path) &&
      upData.uploads[0].path.startsWith("uploads/") &&
      fs.existsSync(path.join(WS_ALPHA_DIR, upData.uploads[0].path)),
    "upload must live under ws_alpha dataDir and expose only workspace-relative path",
  );

  // Verify separate SQLite databases exist on disk:
  assert.equal(fs.existsSync(path.join(WS_ALPHA_DIR, "studio.sqlite")), true);
  assert.equal(fs.existsSync(path.join(WS_BETA_DIR, "studio.sqlite")), true);

  // Beta sees ONLY Beta Anthology and zero uploads:
  const betaShowsRes = await app.fetch(new Request("https://app.renderhaus.example/api/shows", { headers: betaHeaders }));
  const betaShows = (await betaShowsRes.json()) as { shows: Array<{ name: string }> };
  assert.deepEqual(betaShows.shows.map((s) => s.name), ["Beta Anthology"]);

  const betaUploadsRes = await app.fetch(new Request("https://app.renderhaus.example/api/uploads", { headers: betaHeaders }));
  const betaUploads = (await betaUploadsRes.json()) as { uploads: unknown[] };
  assert.equal(betaUploads.uploads.length, 0);

  // Alpha can read its own /files/* URL (200), while Beta gets 404 for Alpha's /files/* URL:
  const alphaRead = await app.fetch(new Request(`https://app.renderhaus.example${alphaFileUrl}`, { headers: alphaHeaders }));
  assert.equal(alphaRead.status, 200);

  const betaReadCrossTenant = await app.fetch(new Request(`https://app.renderhaus.example${alphaFileUrl}`, { headers: betaHeaders }));
  assert.equal(betaReadCrossTenant.status, 404);
});

test("4. CredentialBroker: in-memory platform keys never touch tenant disk, allowUserKeys policy is enforced, and redact() scrubs platform keys + rh_live_* tokens", async () => {
  const alphaHeaders = {
    host: "app.renderhaus.example",
    origin: "https://app.renderhaus.example",
    cookie: "rh_session=alpha",
    "x-h3-studio": "1",
    "content-type": "application/json",
  };
  const betaHeaders = {
    host: "app.renderhaus.example",
    origin: "https://app.renderhaus.example",
    cookie: "rh_session=beta",
    "x-h3-studio": "1",
    "content-type": "application/json",
  };

  const stRes = await app.fetch(new Request("https://app.renderhaus.example/api/status", { headers: alphaHeaders }));
  assert.equal(stRes.status, 200);
  const st = (await stRes.json()) as any;
  assert.equal(st.workspaceId, "ws_alpha");
  assert.equal(st.ready, true);
  assert.equal(st.keys.minimax.hint, "••••9999");
  assert.equal(st.keys.elevenlabs.hint, "••••8888");
  assert.equal(st.wallet.availableMicroUsd, 25_000);
  assert.equal(fs.existsSync(path.join(WS_ALPHA_DIR, "secrets.json")), false, "platform keys must never be persisted to tenant secrets.json");

  // ws_alpha has allowUserKeys: false -> saving a custom BYOK key is blocked (403 byok_not_allowed):
  const saveBlocked = await app.fetch(
    new Request("https://app.renderhaus.example/api/settings/keys/bfl", {
      method: "PUT",
      headers: alphaHeaders,
      body: JSON.stringify({ key: "bfl_user_custom_key_1234567890" }),
    }),
  );
  assert.equal(saveBlocked.status, 403);
  assert.equal(((await saveBlocked.json()) as any).code, "byok_not_allowed");

  // ws_beta (Studio Pro) has allowUserKeys: true -> saving a custom BYOK key succeeds in ws_beta only:
  const savePro = await app.fetch(
    new Request("https://app.renderhaus.example/api/settings/keys/bfl", {
      method: "PUT",
      headers: betaHeaders,
      body: JSON.stringify({ key: "bfl_user_custom_key_1234567890" }),
    }),
  );
  assert.equal(savePro.status, 200);
  assert.equal(fs.existsSync(path.join(WS_BETA_DIR, "secrets.json")), true);
  assert.equal(fs.existsSync(path.join(WS_ALPHA_DIR, "secrets.json")), false);

  // Log redaction scrubs both Cloud MCP tokens and in-memory CredentialBroker secrets:
  const scrubbedInCtx = runWithStudioContext(makeContext("ws_alpha", "bearer_token"), () =>
    redact(`token=rh_live_alpha_secret_token_123456 test=rh_test_9876543210abcdef key=${PLATFORM_KEYS.minimax}`),
  );
  assert.ok(!scrubbedInCtx.includes("alpha_secret_token_123456"), `rh_live token leaked: ${scrubbedInCtx}`);
  assert.ok(!scrubbedInCtx.includes("9876543210abcdef"), `rh_test token leaked: ${scrubbedInCtx}`);
  assert.ok(!scrubbedInCtx.includes(PLATFORM_KEYS.minimax), `platform key leaked: ${scrubbedInCtx}`);
});

test("5. At-cost WalletAdapter: insufficient credits return 409 before provider call; atomic hold -> worker settle -> release & pre-billable refund are exact to 1 micro-USD", async () => {
  await stopRunnerAndDrain();

  const bearerHeaders = {
    host: "app.renderhaus.example",
    authorization: "Bearer rh_live_alpha_secret_token_123456",
    "content-type": "application/json",
  };

  // 5a. Balance is $0.025 (25,000 micro-USD), while gpt-image-1 costs $0.04 (40,000 micro-USD) -> 409 budget_exceeded!
  const lowRes = await app.fetch(
    new Request("https://app.renderhaus.example/api/jobs/image", {
      method: "POST",
      headers: bearerHeaders,
      body: JSON.stringify({
        provider: "openai",
        model: "gpt-image-1",
        prompt: "A neon brutalist film studio",
        aspect: "16:9",
        count: 1,
      }),
    }),
  );
  assert.equal(lowRes.status, 409);
  const lowBody = (await lowRes.json()) as any;
  assert.equal(lowBody.code, "budget_exceeded");
  assert.equal(wallet.available.get("ws_alpha"), 25_000);
  assert.equal(wallet.totalHeld("ws_alpha"), 0);

  // 5b. Top up ws_alpha to $1.00 (1,000,000 micro-USD) and submit a valid job:
  wallet.setBalance("ws_alpha", 1_000_000);

  const origFetch = globalThis.fetch;
  let openAiMode: "succeed" | "reject_400" = "succeed";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.openai.com/v1/images/generations") {
      if (openAiMode === "reject_400") {
        return new Response(JSON.stringify({ error: { message: "Safety system rejected prompt", code: "content_policy_violation" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          created: 1_700_000_123,
          data: [{ b64_json: IMG_BYTES.toString("base64") }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return origFetch(input as any, init);
  }) as typeof fetch;

  try {
    const subRes = await app.fetch(
      new Request("https://app.renderhaus.example/api/jobs/image", {
        method: "POST",
        headers: bearerHeaders,
        body: JSON.stringify({
          provider: "openai",
          model: "gpt-image-1",
          prompt: "A warm 35mm anamorphic establishing shot",
          aspect: "16:9",
          count: 1,
        }),
      }),
    );
    assert.equal(subRes.status, 200);
    const subBody = (await subRes.json()) as { job: { id: string } };
    const jobId = subBody.job.id;

    // Immediately after admission (before worker ticks), $0.04 (40,000 micro-USD) is held!
    assert.equal(wallet.available.get("ws_alpha"), 960_000);
    assert.equal(wallet.totalHeld("ws_alpha"), 40_000);

    // Run multi-workspace background worker (`gateway.listActiveContexts()`) until job completes:
    startRunner(40);
    let finalJob: any = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const jr = await app.fetch(new Request(`https://app.renderhaus.example/api/jobs/${jobId}`, { headers: bearerHeaders }));
      const jb = (await jr.json()) as { job: any };
      if (jb.job.status === "succeeded" || jb.job.status === "failed") {
        finalJob = jb.job;
        break;
      }
    }
    await stopRunnerAndDrain();

    assert.equal(finalJob?.status, "succeeded");
    assert.equal(wallet.totalHeld("ws_alpha"), 0, "hold must be released once settled");
    assert.equal(wallet.available.get("ws_alpha"), 960_000, "exact 1:1 $0.04 settled with zero markup");

    // 5c. Submit a job that gets rejected with HTTP 400 by the provider -> hold is 100% refunded!
    openAiMode = "reject_400";
    const rejSub = await app.fetch(
      new Request("https://app.renderhaus.example/api/jobs/image", {
        method: "POST",
        headers: bearerHeaders,
        body: JSON.stringify({
          provider: "openai",
          model: "gpt-image-1",
          prompt: "Rejected prompt",
          aspect: "16:9",
          count: 1,
        }),
      }),
    );
    assert.equal(rejSub.status, 200);
    const rejJobId = ((await rejSub.json()) as { job: { id: string } }).job.id;
    assert.equal(wallet.available.get("ws_alpha"), 920_000);
    assert.equal(wallet.totalHeld("ws_alpha"), 40_000);

    startRunner(40);
    let failedJob: any = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const jr = await app.fetch(new Request(`https://app.renderhaus.example/api/jobs/${rejJobId}`, { headers: bearerHeaders }));
      const jb = (await jr.json()) as { job: any };
      if (jb.job.status === "failed" || jb.job.status === "succeeded") {
        failedJob = jb.job;
        break;
      }
    }
    await stopRunnerAndDrain();

    assert.equal(failedJob?.status, "failed");
    assert.equal(wallet.totalHeld("ws_alpha"), 0);
    assert.equal(wallet.available.get("ws_alpha"), 960_000, "unused 40,000 micro-USD hold must be 100% refunded on 400 rejection");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("6. BlobStoreAdapter (onFileCommitted + 302 signed R2 redirect) and MCP remoteBackend Bearer token transport", async () => {
  // Snapshot an in-workspace upload inside ws_alpha and verify onFileCommitted fires:
  const alphaUploadFixture = path.join(WS_ALPHA_DIR, "uploads", "r2-fixture.png");
  fs.mkdirSync(path.dirname(alphaUploadFixture), { recursive: true });
  fs.copyFileSync(IMG_FIXTURE, alphaUploadFixture);
  const snap = await runWithStudioContext(makeContext("ws_alpha", "bearer_token"), () => snapshotAsset(alphaUploadFixture));
  assert.ok(snap.relativePath.startsWith("assets/"));
  assert.ok(
    committedBlobs.some((b) => b.workspaceId === "ws_alpha" && b.relativePath === snap.relativePath && b.mime === "image/png"),
    "BlobStoreAdapter.onFileCommitted should fire with workspaceId + relativePath",
  );

  // Mark blob as offloaded to R2 -> /files/<relativePath> returns 302 redirect to signed R2 URL:
  offloadedRelativePaths.add(`ws_alpha:${snap.relativePath}`);
  const r2Res = await app.fetch(
    new Request(`https://app.renderhaus.example/files/${snap.relativePath}`, {
      headers: {
        host: "app.renderhaus.example",
        authorization: "Bearer rh_live_alpha_secret_token_123456",
      },
      redirect: "manual",
    }),
  );
  assert.equal(r2Res.status, 302);
  assert.equal(
    r2Res.headers.get("location"),
    `https://r2-cdn.renderhaus.example/ws_alpha/${snap.relativePath}?sig=signed_r2`,
  );

  // Spin up a real local HTTP server and verify remoteBackend({ token }) authenticates into ws_alpha!
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = `http://${req.headers.host ?? "127.0.0.1"}${req.url ?? "/"}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(", "));
    }
    const resp = await app.fetch(
      new Request(url, {
        method: req.method ?? "GET",
        headers,
        body: ["GET", "HEAD"].includes(req.method ?? "GET") ? undefined : Buffer.concat(chunks),
      }),
    );
    res.statusCode = resp.status;
    resp.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await resp.arrayBuffer()));
  });

  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const addr = srv.address() as { port: number };
  try {
    const mcpAlpha = remoteBackend(`http://127.0.0.1:${addr.port}`, {
      token: "rh_live_alpha_secret_token_123456",
    });
    const status = await mcpRequest<any>(mcpAlpha, "GET", "/api/status");
    assert.equal(status.workspaceId, "ws_alpha");
    assert.equal(status.ready, true);
    assert.equal(status.wallet.availableMicroUsd, 960_000);

    // Invalid token over remoteBackend returns 401 ApiError:
    const mcpBad = remoteBackend(`http://127.0.0.1:${addr.port}`, {
      token: "rh_live_invalid_token_00000000",
    });
    await assert.rejects(() => mcpRequest(mcpBad, "GET", "/api/status"), /401|Sign in/);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
