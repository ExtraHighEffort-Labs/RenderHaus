// The RenderHaus version scheme (src/shared/version.ts) and the release-notes gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { CHANGELOG_PLACEHOLDER, changelogSection, releaseNotesProblem } from "../src/shared/changelog.js";
import { compareVersions, isVersion, nextVersion, parseVersion, releaseKind } from "../src/shared/version.js";

test("versions are MAJOR.MINOR.PATCH plus one release letter", () => {
  for (const ok of ["0.1.1a", "1.0.0a", "0.0.1b", "10.20.30z"]) assert.ok(isVersion(ok), ok);
  for (const bad of ["0.1.1", "0.1.1-a", "v0.1.1a", "0.1.1A", "0.1.1ab", "01.1.1a", "0.1a", ""]) assert.ok(!isVersion(bad), bad);
  assert.deepEqual(parseVersion("2.3.4c"), { major: 2, minor: 3, patch: 4, letter: "c" });
  assert.throws(() => parseVersion("0.1.1"), /Invalid RenderHaus version/);
});

test("each kind of release advances the version the agreed way", () => {
  assert.equal(nextVersion("0.1.1a", "transformation"), "1.0.0a");
  assert.equal(nextVersion("0.1.1c", "large"), "0.2.0a");
  assert.equal(nextVersion("0.1.1c", "small"), "0.1.2a");
  assert.equal(nextVersion("0.1.1a", "hotfix"), "0.1.1b");
  assert.equal(nextVersion("0.1.1b", "hotfix"), "0.1.1c");
  assert.throws(() => nextVersion("0.1.1z", "hotfix"), /every hotfix letter/);
});

test("release kinds accept the conventional names", () => {
  assert.equal(releaseKind("major"), "transformation");
  assert.equal(releaseKind("minor"), "large");
  assert.equal(releaseKind("patch"), "small");
  assert.equal(releaseKind("hotfix"), "hotfix");
  assert.throws(() => releaseKind("huge"), /Unknown release kind/);
});

test("versions order by number, then by hotfix letter", () => {
  const sorted = ["0.1.10a", "0.1.1b", "1.0.0a", "0.1.1a", "0.2.0a", "0.1.2a"].sort(compareVersions);
  assert.deepEqual(sorted, ["0.1.1a", "0.1.1b", "0.1.2a", "0.1.10a", "0.2.0a", "1.0.0a"]);
});

test("release notes must exist and be filled in", () => {
  const log = `# Changelog\n\n## 0.1.2a — 2026-10-29 · Smaller improvements\n\n- ${CHANGELOG_PLACEHOLDER}\n\n## 0.1.1a — 2026-10-28 · Large improvements\n\n- Rough cut.\n`;
  assert.equal(changelogSection(log, "0.1.1a"), "- Rough cut.");
  assert.equal(releaseNotesProblem(log, "0.1.1a"), null);
  assert.match(releaseNotesProblem(log, "0.1.2a")!, /placeholder/);
  assert.match(releaseNotesProblem(log, "0.1.1b")!, /no "## 0.1.1b" entry/);
  assert.equal(changelogSection("## 0.1.10a\n\n- x\n", "0.1.1a"), null);
});

test("the package version is a valid release with matching lockfile", () => {
  const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  assert.ok(isVersion(pkg.version), pkg.version);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.notEqual(changelogSection(fs.readFileSync("CHANGELOG.md", "utf8"), pkg.version), null);
});
