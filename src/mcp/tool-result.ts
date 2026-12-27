// How every RenderHaus MCP tool answers: JSON text on success (plus images for the tools that
// return pictures), a scrubbed error otherwise.
// Kept apart from tools.ts so the per-area tool files can share it without importing tools.ts.

const KEY_REDACT = [/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, /(xi-api-key["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-]{8,}/gi];

function scrub(s: string): string {
  return KEY_REDACT.reduce((acc, re) => acc.replace(re, "$1[redacted]"), s);
}
const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const err = (e: unknown) => ({ isError: true, content: [{ type: "text" as const, text: scrub((e as Error).message ?? String(e)) }] });
export const tool = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => {
  try {
    return ok(await fn(a));
  } catch (e) {
    return err(e);
  }
};

export type ToolImage = { data: string; mimeType: string };
/** Like `tool`, but the answer also carries images (base64) after its JSON text. */
export const imageTool = <A,>(fn: (a: A) => Promise<{ data: unknown; images: ToolImage[] }>) => async (a: A) => {
  try {
    const { data, images } = await fn(a);
    return { content: [...ok(data).content, ...images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mimeType }))] };
  } catch (e) {
    return err(e);
  }
};
