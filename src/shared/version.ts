// RenderHaus release versions: MAJOR.MINOR.PATCH followed by a release letter, e.g. 0.1.1a.
// The kind of change decides the next version:
//   transformation (a total transformation)  0.1.1a → 1.0.0a
//   large (large improvements)               0.1.1a → 0.2.0a
//   small (smaller improvements)             0.1.1a → 0.1.2a
//   hotfix                                   0.1.1a → 0.1.1b → 0.1.1c
// Every non-hotfix release starts again at the letter "a".

export type ReleaseKind = "transformation" | "large" | "small" | "hotfix";
export type ReleaseVersion = { major: number; minor: number; patch: number; letter: string };

export const RELEASE_KINDS: readonly ReleaseKind[] = ["transformation", "large", "small", "hotfix"];
export const RELEASE_KIND_LABELS: Record<ReleaseKind, string> = {
  transformation: "Total transformation",
  large: "Large improvements",
  small: "Smaller improvements",
  hotfix: "Hotfix",
};
// Conventional names are accepted too, so `npm run bump -- patch` does what it says.
const ALIASES: Record<string, ReleaseKind> = { major: "transformation", minor: "large", patch: "small", fix: "hotfix" };

const PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)([a-z])$/;

export function isVersion(text: unknown): text is string {
  return typeof text === "string" && PATTERN.test(text);
}

export function parseVersion(text: string): ReleaseVersion {
  const match = PATTERN.exec(text);
  if (!match) throw new Error(`Invalid RenderHaus version "${text}" (expected MAJOR.MINOR.PATCH plus a letter, e.g. 0.1.1a)`);
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), letter: match[4] };
}

export function formatVersion(version: ReleaseVersion): string {
  return `${version.major}.${version.minor}.${version.patch}${version.letter}`;
}

export function releaseKind(text: string): ReleaseKind {
  const kind = (ALIASES[text] ?? text) as ReleaseKind;
  if (!RELEASE_KINDS.includes(kind)) throw new Error(`Unknown release kind "${text}" (use ${RELEASE_KINDS.join(", ")})`);
  return kind;
}

export function nextVersion(current: string, kind: ReleaseKind): string {
  const v = parseVersion(current);
  switch (kind) {
    case "transformation": return formatVersion({ major: v.major + 1, minor: 0, patch: 0, letter: "a" });
    case "large": return formatVersion({ major: v.major, minor: v.minor + 1, patch: 0, letter: "a" });
    case "small": return formatVersion({ major: v.major, minor: v.minor, patch: v.patch + 1, letter: "a" });
    case "hotfix":
      if (v.letter === "z") throw new Error(`${current} has used every hotfix letter; release a small improvement instead`);
      return formatVersion({ ...v, letter: String.fromCharCode(v.letter.charCodeAt(0) + 1) });
  }
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch || x.letter.localeCompare(y.letter);
}
