import { migrateLegacyCharacters, type LegacyMigrationReport } from "./character-looks.js";
import { getDataDir } from "./paths.js";

// One per-workspace lazy run of the explicit §5 legacy-character migration. Keyed by
// `getDataDir()` so multi-tenant Cloud workspaces each run their own idempotent check once.

const inFlightByDir = new Map<string, Promise<LegacyMigrationReport>>();

/**
 * Run `migrateLegacyCharacters()` once per workspace data dir. Failures clear the memo so a
 * later request can retry; the migration itself is idempotent and preserves missing entries.
 */
export function ensureLegacyLookMigration(): Promise<LegacyMigrationReport> {
  const dir = getDataDir();
  let current = inFlightByDir.get(dir);
  if (!current) {
    current = migrateLegacyCharacters().catch((e) => {
      inFlightByDir.delete(dir);
      throw e;
    });
    inFlightByDir.set(dir, current);
  }
  return current;
}
