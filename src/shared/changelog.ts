// CHANGELOG.md has one "## <version> — <date> · <kind>" section per release, newest first.
export const CHANGELOG_PLACEHOLDER = "Describe what changed in this release.";

export function changelogHeading(version: string): string {
  return `## ${version}`;
}

/** The body of the version's section, or null when CHANGELOG.md has no entry for it. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => line === changelogHeading(version) || line.startsWith(`${changelogHeading(version)} `));
  if (start < 0) return null;
  const end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

/** Why the release notes for this version are not ready, or null when they are. */
export function releaseNotesProblem(changelog: string, version: string): string | null {
  const section = changelogSection(changelog, version);
  if (section === null) return `CHANGELOG.md has no "${changelogHeading(version)}" entry`;
  if (!section) return `CHANGELOG.md entry for ${version} is empty`;
  if (section.includes(CHANGELOG_PLACEHOLDER)) return `CHANGELOG.md entry for ${version} still has the placeholder line`;
  return null;
}
