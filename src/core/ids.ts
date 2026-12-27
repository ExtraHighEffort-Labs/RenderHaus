import crypto from "node:crypto";

// Suffixes already issued in the current second. The format is fixed (installed MCP clients
// validate ids as `<prefix>_<14 digits>_<6 hex>`), so instead of widening the random part we
// make ids unique within this process: a second-long burst — a large import or a test that
// creates a thousand jobs — can otherwise hit a 24-bit birthday collision.
let issuedStamp = "";
const issuedSuffixes = new Set<string>();

/** Sortable, filesystem-safe ids: <prefix>_<yyyymmddhhmmss>_<6 hex>. */
export function newId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  if (stamp !== issuedStamp) {
    issuedStamp = stamp;
    issuedSuffixes.clear();
  }
  let suffix = crypto.randomBytes(3).toString("hex");
  while (issuedSuffixes.has(suffix)) suffix = crypto.randomBytes(3).toString("hex");
  issuedSuffixes.add(suffix);
  return `${prefix}_${stamp}_${suffix}`;
}
