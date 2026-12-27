import { reviewCostBasis, reviewCostLabel } from "./library-cost";
import type { Job, ReuseSetupDto } from "./api";

export type Reference = { role: string; sha256: string };
export type SummaryInput = {
  prompt: string | null; template: unknown; character: unknown; look: unknown;
  references: Reference[]; duration: unknown; aspect: unknown; resolution: unknown;
  soundtrack: unknown; seed: unknown; cost: string;
};
export type SummaryResult = { input: SummaryInput | null; error: string | null };
export type SummaryRow = { label: string; values: string[]; different: boolean };

export function makeSummaryInput(reuse: ReuseSetupDto, job: Job): SummaryInput {
  const absent = reuse.legacy ? null : "None";
  // Recast cast identities are frozen on the job, including their original image counts.
  const cast = job.castLooks ?? [];
  const castLabels = cast.map((look) => `${look.characterName} · ${look.lookName} r${look.revision} (${look.imageCount} ${look.imageCount === 1 ? "image" : "images"})`).join(", ");
  return {
    prompt: reuse.prompt,
    template: reuse.template ? `${reuse.template.id} v${reuse.template.version}` : absent,
    character: castLabels || reuse.character?.displayName || absent,
    look: castLabels || (reuse.look ? `${reuse.look.displayName} r${reuse.look.revision}` : absent),
    references: reuse.media.map(({ role, sha256 }) => ({ role, sha256 })),
    duration: reuse.duration_s, aspect: reuse.aspect, resolution: reuse.resolution,
    soundtrack: [job.params?.soundtrack, job.delivery?.selectedId && `delivery ${job.delivery.selectedId}`].filter(Boolean).join(" · ") || null,
    seed: job.params?.seed ?? null,
    cost: `${reviewCostLabel(job)} · ${reviewCostBasis(job)}`,
  };
}

/** Isolate each take's failure so one missing setup cannot hide the other comparisons. */
export async function loadSummary(takes: readonly { id: string }[], load: (id: string) => Promise<SummaryInput>): Promise<SummaryResult[]> {
  return Promise.all(takes.map(async ({ id }) => {
    try { return { input: await load(id), error: null }; }
    catch (error) { return { input: null, error: error instanceof Error ? error.message : String(error) }; }
  }));
}

export function referenceLabels(references: readonly Reference[], base: readonly Reference[]) {
  return references.map((reference) => ({
    ...reference,
    comparison: base.some((item) => item.role === reference.role && item.sha256 === reference.sha256)
      ? "same as A" : "differs",
  }));
}

function show(value: unknown): string {
  return value == null || value === "" ? "Unknown" : typeof value === "string" ? value : JSON.stringify(value);
}

export function summaryRows(items: readonly SummaryInput[]): SummaryRow[] {
  const rows: [string, (x: SummaryInput) => unknown][] = [
    ["Prompt", (x) => x.prompt], ["Template + version", (x) => x.template],
    ["Character", (x) => x.character], ["Look revision", (x) => x.look],
    ["Reference inputs", (x) => x.references], ["Duration", (x) => x.duration],
    ["Aspect", (x) => x.aspect], ["Resolution", (x) => x.resolution],
    ["Soundtrack / delivery", (x) => x.soundtrack], ["Seed", (x) => x.seed], ["Cost", (x) => x.cost],
  ];
  return rows.map(([label, get]) => {
    const values = items.map((item) => show(get(item)));
    return { label, values, different: new Set(values).size > 1 };
  });
}

/** LCS word diff; bounded to avoid quadratic work on arbitrarily large prompts. */
export function promptDiff(base: string, next: string): { text: string; kind: "same" | "added" | "removed" }[] {
  const a = base.match(/\S+\s*/g) ?? [];
  const b = next.match(/\S+\s*/g) ?? [];
  if (a.length * b.length > 250000) {
    return [{ text: base, kind: "removed" }, { text: next, kind: "added" }];
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: ReturnType<typeof promptDiff> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push({ text: a[i++], kind: "same" });
      j++;
    } else if (j < b.length && (i === a.length || dp[i][j + 1] >= dp[i + 1][j])) {
      out.push({ text: b[j++], kind: "added" });
    } else {
      out.push({ text: a[i++], kind: "removed" });
    }
  }
  return out;
}
