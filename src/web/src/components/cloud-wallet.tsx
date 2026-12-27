import { useEffect, useState } from "react";
import { Copy, CreditCard, KeyRound, LogOut, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { ago, usd } from "../lib/format";
import { Button, Dialog, Field, useStudio } from "./ui";

export type TopUpPackDto = {
  id: string;
  label: string;
  creditCents: number;
  feeCents: number;
  totalCents: number;
  creditUsd: number;
  feeUsd: number;
  totalUsd: number;
};

export type CloudPricingConfigDto = {
  minTopUpUsd: number;
  maxTopUpUsd: number;
  feeBps: number;
  feeFixedCents: number;
  packs: TopUpPackDto[];
};

export type CloudTokenDto = {
  id: string;
  name: string;
  tokenPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
};

export type CloudLedgerRowDto = {
  id: string;
  jobId: string | null;
  type: string;
  deltaAvailableMicroUsd: number;
  deltaHeldMicroUsd: number;
  note: string | null;
  createdAt: number;
};

const FALLBACK_PRICING: CloudPricingConfigDto = {
  minTopUpUsd: 20,
  maxTopUpUsd: 1000,
  feeBps: 800,
  feeFixedCents: 60,
  packs: [
    { id: "pack_20", label: "Starter", creditCents: 2000, feeCents: 220, totalCents: 2220, creditUsd: 20, feeUsd: 2.2, totalUsd: 22.2 },
    { id: "pack_50", label: "Creator", creditCents: 5000, feeCents: 460, totalCents: 5460, creditUsd: 50, feeUsd: 4.6, totalUsd: 54.6 },
    { id: "pack_100", label: "Studio", creditCents: 10000, feeCents: 860, totalCents: 10860, creditUsd: 100, feeUsd: 8.6, totalUsd: 108.6 },
    { id: "pack_250", label: "Production", creditCents: 25000, feeCents: 2060, totalCents: 27060, creditUsd: 250, feeUsd: 20.6, totalUsd: 270.6 },
  ],
};

export function DotMatrixIcon() {
  return (
    <span className="dot-matrix" aria-hidden>
      <i /><i /><i />
      <i /><i /><i />
    </span>
  );
}

function computeCustomQuote(creditUsd: number, cfg: CloudPricingConfigDto) {
  const creditCents = Math.round(creditUsd * 100);
  const feeCents = Math.round((creditCents * cfg.feeBps) / 10_000) + cfg.feeFixedCents;
  const totalCents = creditCents + feeCents;
  return {
    creditUsd: creditCents / 100,
    feeUsd: feeCents / 100,
    totalUsd: totalCents / 100,
  };
}

export function CloudTopUpDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast } = useStudio();
  const [cfg, setCfg] = useState<CloudPricingConfigDto>(FALLBACK_PRICING);
  const [selectedUsd, setSelectedUsd] = useState<number>(50);
  const [customInput, setCustomInput] = useState<string>("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    void api<CloudPricingConfigDto>("/api/cloud/packs")
      .then((res) => {
        if (res?.packs?.length) setCfg(res);
      })
      .catch(() => {});
  }, [open]);

  const parsedCustom = customInput.trim() ? Number(customInput) : null;
  const activeCreditUsd = parsedCustom !== null && Number.isFinite(parsedCustom) ? parsedCustom : selectedUsd;
  const validAmount = Number.isFinite(activeCreditUsd) && activeCreditUsd >= cfg.minTopUpUsd && activeCreditUsd <= cfg.maxTopUpUsd;
  const quote = validAmount ? computeCustomQuote(activeCreditUsd, cfg) : null;

  const startCheckout = async () => {
    if (!validAmount || !quote) {
      toast(`Minimum credit top-up is $${cfg.minTopUpUsd}.00.`, "error");
      return;
    }
    setLoading(true);
    try {
      const res = await api<{ checkoutUrl: string }>("/api/cloud/checkout", {
        method: "POST",
        body: { creditUsd: quote.creditUsd },
      });
      if (res.checkoutUrl) {
        window.location.assign(res.checkoutUrl);
      }
    } catch (e) {
      toast((e as Error).message, "error");
      setLoading(false);
    }
  };

  return (
    <Dialog
      open={open}
      title="Add 1:1 At-Cost Studio Credits"
      description="Zero per-second markup across MiniMax, Runway Gen-4.5, Kling 3.0, Veo 3.1, Grok Imagine, Luma Ray 3.2, GPT-Image 2.6, FLUX.2, and ElevenLabs v4."
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" icon={<CreditCard />} loading={loading} disabled={!validAmount} onClick={startCheckout}>
            {quote ? `Continue to Checkout (${usd(quote.totalUsd)})` : "Continue to Checkout"}
          </Button>
        </>
      }
    >
      <div className="stack lg">
        <div className="grid cols-2">
          {cfg.packs.map((p) => {
            const active = customInput.trim() === "" && selectedUsd === p.creditUsd;
            const estShots = Math.floor(p.creditUsd / 0.4);
            return (
              <button
                key={p.id}
                type="button"
                className="card"
                onClick={() => {
                  setCustomInput("");
                  setSelectedUsd(p.creditUsd);
                }}
                style={{
                  textAlign: "left",
                  padding: "13px 14px",
                  cursor: "pointer",
                  borderColor: active ? "var(--accent)" : undefined,
                  background: active ? "var(--tint-lavender)" : undefined,
                }}
              >
                <div className="row between">
                  <span className="mono xs" style={{ textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 600, color: active ? "var(--accent-text)" : "var(--text-3)" }}>
                    {p.label}
                  </span>
                  <span className="xs faint num">+{usd(p.feeUsd)} fee</span>
                </div>
                <div className="display strong" style={{ fontSize: 23, marginTop: 4, letterSpacing: "-0.03em" }}>
                  {usd(p.creditUsd)} <span className="xs muted" style={{ fontFamily: "var(--font)", fontWeight: 500 }}>credit</span>
                </div>
                <div className="xs faint num" style={{ marginTop: 6 }}>
                  ≈ {estShots} 5s preview shots · never expires
                </div>
              </button>
            );
          })}
        </div>

        <Field label={`Custom credit amount ($${cfg.minTopUpUsd} minimum)`} hint={`Enter $${cfg.minTopUpUsd} to $${cfg.maxTopUpUsd} USD`}>
          <input
            className="input num"
            inputMode="decimal"
            placeholder={`e.g. ${cfg.minTopUpUsd}`}
            value={customInput}
            onChange={(e) => setCustomInput(e.target.value)}
          />
        </Field>

        {quote ? (
          <div className="card" style={{ padding: "10px 14px", background: "var(--bg-subtle)" }}>
            <div className="kv" style={{ gridTemplateColumns: "1fr auto" }}>
              <dt>1:1 Provider API Credit</dt>
              <dd className="num strong">{usd(quote.creditUsd)}</dd>
            </div>
            <div className="kv" style={{ gridTemplateColumns: "1fr auto" }}>
              <dt>Top-up & Stripe processing fee</dt>
              <dd className="num">{usd(quote.feeUsd)}</dd>
            </div>
            <div className="kv" style={{ gridTemplateColumns: "1fr auto" }}>
              <dt className="strong" style={{ color: "var(--text)" }}>Total due today</dt>
              <dd className="num strong" style={{ fontSize: 14.5 }}>{usd(quote.totalUsd)}</dd>
            </div>
          </div>
        ) : (
          <div className="xs" style={{ color: "var(--danger)" }}>
            Enter at least ${cfg.minTopUpUsd}.00 in API credits.
          </div>
        )}
      </div>
    </Dialog>
  );
}

export function CloudWalletPill({ onOpenTopUp }: { onOpenTopUp: () => void }) {
  const { status } = useStudio();
  const wallet = status?.wallet;
  if (!wallet) return null;
  return (
    <div className="row" style={{ gap: 6 }}>
      <button type="button" className="credits-pill" onClick={onOpenTopUp} title="At-cost Cloud Wallet balance — click to top up">
        <DotMatrixIcon />
        <span className="credits-lbl">Credits:</span>
        <span className="num" style={{ color: wallet.availableUsd < 1 ? "var(--danger)" : "var(--text)" }}>
          {usd(wallet.availableUsd)}
        </span>
        {wallet.heldUsd > 0 && <span className="xs faint num">({usd(wallet.heldUsd)} held)</span>}
      </button>
      <Button variant="primary" size="sm" icon={<Plus />} onClick={onOpenTopUp}>
        Top up
      </Button>
    </div>
  );
}

export function CloudWalletAndTokensSection({ onOpenTopUp }: { onOpenTopUp: () => void }) {
  const { status, confirm, toast } = useStudio();
  const wallet = status?.wallet;
  const [tokens, setTokens] = useState<CloudTokenDto[]>([]);
  const [ledger, setLedger] = useState<CloudLedgerRowDto[]>([]);
  const [tokenName, setTokenName] = useState("Claude Code MCP");
  const [mintedSecret, setMintedSecret] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);

  const load = async () => {
    const [tokRes, ledRes] = await Promise.all([
      api<{ tokens: CloudTokenDto[] }>("/api/cloud/tokens").catch(() => ({ tokens: [] })),
      api<{ entries: CloudLedgerRowDto[] }>("/api/cloud/ledger?limit=25").catch(() => ({ entries: [] })),
    ]);
    setTokens(tokRes.tokens ?? []);
    setLedger(ledRes.entries ?? []);
  };

  useEffect(() => {
    void load();
  }, []);

  const mintToken = async () => {
    if (!tokenName.trim()) return;
    setMinting(true);
    try {
      const res = await api<{ token: string; record: CloudTokenDto }>("/api/cloud/tokens", {
        method: "POST",
        body: { name: tokenName.trim() },
      });
      setMintedSecret(res.token);
      toast("API token created — copy it now, it is hashed at rest.");
      await load();
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setMinting(false);
    }
  };

  const revokeToken = async (t: CloudTokenDto) => {
    if (!(await confirm({ title: `Revoke "${t.name}"?`, body: `Any Claude Code or MCP client using ${t.tokenPrefix}… will lose access immediately.`, confirm: "Revoke token", danger: true }))) return;
    await api(`/api/cloud/tokens/${t.id}`, { method: "DELETE" });
    toast("Token revoked", "info");
    await load();
  };

  const signOut = async () => {
    await api("/api/cloud/auth/logout", { method: "POST" }).catch(() => {});
    window.location.assign("/cloud/login");
  };

  const baseOrigin = typeof window !== "undefined" ? window.location.origin : "https://app.renderhaus.com";

  return (
    <div className="stack lg">
      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">At-Cost Studio Wallet</h3>
            <p className="card-desc">100% pass-through provider pricing. Unused holds settle back to the micro-cent.</p>
          </div>
          <Button variant="primary" icon={<Plus />} onClick={onOpenTopUp}>
            Top up ($20 min)
          </Button>
        </div>
        {wallet && (
          <div className="card-body">
            <div className="grid cols-2">
              <div className="card" style={{ padding: "12px 14px", background: "var(--bg-subtle)" }}>
                <div className="stat-label">Available credits</div>
                <div className="stat-value num" style={{ fontSize: 26, marginTop: 4 }}>
                  {usd(wallet.availableUsd)}
                </div>
              </div>
              <div className="card" style={{ padding: "12px 14px", background: "var(--bg-subtle)" }}>
                <div className="stat-label">Reserved by active jobs</div>
                <div className="stat-value num" style={{ fontSize: 26, marginTop: 4 }}>
                  {usd(wallet.heldUsd)}
                </div>
              </div>
            </div>
          </div>
        )}
        <div className="card-foot">
          <span className="xs faint mono">
            <ShieldCheck size={13} style={{ verticalAlign: "-2px", marginRight: 5 }} />
            workspace/{status?.workspaceId}
          </span>
          <Button size="sm" variant="ghost" icon={<LogOut />} onClick={signOut}>
            Sign out
          </Button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Claude Code & MCP Bearer Tokens</h3>
            <p className="card-desc">Scoped `rh_live_…` tokens let Claude Code, Cursor, or CI scripts direct your cloud studio.</p>
          </div>
        </div>
        <div className="card-body stack">
          <div className="row" style={{ alignItems: "flex-end", gap: 10 }}>
            <div className="grow">
              <Field label="Token label">
                <input className="input" value={tokenName} onChange={(e) => setTokenName(e.target.value)} placeholder="e.g. Studio Workstation" />
              </Field>
            </div>
            <Button variant="primary" icon={<KeyRound />} loading={minting} onClick={mintToken}>
              Mint token
            </Button>
          </div>

          {mintedSecret && (
            <div className="card" style={{ padding: 14, borderColor: "var(--accent)", background: "var(--tint-lavender)" }}>
              <div className="small strong" style={{ marginBottom: 6 }}>
                Copy your new token now — it is hashed with SHA-256 and shown once:
              </div>
              <pre className="code-block" style={{ marginBottom: 8 }}>
                {mintedSecret}
                <Button size="sm" icon={<Copy />} onClick={() => void navigator.clipboard.writeText(mintedSecret).then(() => toast("Token copied"))}>
                  Copy
                </Button>
              </pre>
              <div className="xs muted" style={{ marginBottom: 4 }}>
                One-line Claude Code registration:
              </div>
              <pre className="code-block">
                {`mkdir -p "$HOME/.h3-studio" && curl -fsSL ${baseOrigin}/mcp/h3-studio-mcp.mjs -o "$HOME/.h3-studio/h3-studio-mcp.mjs"\nclaude mcp add h3-studio --scope user -- node "$HOME/.h3-studio/h3-studio-mcp.mjs" --server ${baseOrigin} --token ${mintedSecret}`}
                <Button
                  size="sm"
                  icon={<Copy />}
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(
                        `mkdir -p "$HOME/.h3-studio" && curl -fsSL ${baseOrigin}/mcp/h3-studio-mcp.mjs -o "$HOME/.h3-studio/h3-studio-mcp.mjs"\nclaude mcp add h3-studio --scope user -- node "$HOME/.h3-studio/h3-studio-mcp.mjs" --server ${baseOrigin} --token ${mintedSecret}`,
                      )
                      .then(() => toast("Setup command copied"))
                  }
                >
                  Copy
                </Button>
              </pre>
            </div>
          )}

          {tokens.length === 0 ? (
            <div className="small faint">No active API tokens yet.</div>
          ) : (
            <div className="stack sm">
              {tokens.map((t) => (
                <div key={t.id} className="row between key-display">
                  <div>
                    <div className="small strong" style={{ fontFamily: "var(--font)" }}>{t.name}</div>
                    <div className="xs faint">
                      <code>{t.tokenPrefix}…</code> · created {ago(t.createdAt)}
                      {t.lastUsedAt ? ` · last used ${ago(t.lastUsedAt)}` : ""}
                    </div>
                  </div>
                  <Button size="sm" variant="ghost" icon={<Trash2 />} onClick={() => revokeToken(t)}>
                    Revoke
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <div>
            <h3 className="card-title">Wallet Ledger</h3>
            <p className="card-desc">Immutable double-entry log of top-ups, active holds, 1:1 settlements, and released holds.</p>
          </div>
        </div>
        <div className="card-body">
          {ledger.length === 0 ? (
            <div className="small faint">No wallet transactions recorded yet.</div>
          ) : (
            <div className="card table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Event</th>
                    <th>Details</th>
                    <th className="r">Available Δ</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((row) => {
                    const deltaUsd = row.deltaAvailableMicroUsd / 1_000_000;
                    return (
                      <tr key={row.id}>
                        <td className="xs faint mono">{ago(row.createdAt)}</td>
                        <td>
                          <span className={`badge ${row.type === "topup" ? "success" : row.type === "hold" ? "warning" : ""}`}>{row.type}</span>
                        </td>
                        <td className="xs muted mono">{row.note ?? row.jobId ?? "—"}</td>
                        <td className="r num" style={{ color: deltaUsd > 0 ? "var(--success)" : undefined }}>
                          {deltaUsd >= 0 ? `+${usd(deltaUsd)}` : usd(deltaUsd)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
