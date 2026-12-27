// Advance the RenderHaus release version and open its changelog entry.
//   npm run bump -- small            0.1.1a → 0.1.2a   (also: transformation, large, hotfix)
// Updates package.json, package-lock.json and CHANGELOG.md; it never commits, tags or deploys.
// The release check fails until the new changelog entry's placeholder is replaced.
import fs from "node:fs";
import { CHANGELOG_PLACEHOLDER, changelogHeading } from "../src/shared/changelog.js";
import { nextVersion, RELEASE_KIND_LABELS, releaseKind } from "../src/shared/version.js";

const arg = process.argv[2];
if (!arg) {
  console.error("Usage: npm run bump -- <transformation|large|small|hotfix>");
  process.exit(1);
}
const kind = releaseKind(arg);
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const version = nextVersion(pkg.version, kind);
const changelog = fs.readFileSync("CHANGELOG.md", "utf8");
if (changelog.includes(changelogHeading(version))) throw new Error(`CHANGELOG.md already has an entry for ${version}`);

pkg.version = version;
lock.version = version;
lock.packages[""].version = version;
const date = new Date().toISOString().slice(0, 10);
const entry = `${changelogHeading(version)} — ${date} · ${RELEASE_KIND_LABELS[kind]}\n\n- ${CHANGELOG_PLACEHOLDER}\n\n`;
const first = changelog.indexOf("\n## ");
const updated = first < 0 ? `${changelog.trimEnd()}\n\n${entry}` : `${changelog.slice(0, first + 1)}${entry}${changelog.slice(first + 1)}`;

fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
fs.writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\n");
fs.writeFileSync("CHANGELOG.md", updated);
console.log(`${RELEASE_KIND_LABELS[kind]}: ${version}. Describe it in CHANGELOG.md, then commit on your branch.`);
