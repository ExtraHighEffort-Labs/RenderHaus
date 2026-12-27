// Release gate for the version: a valid RenderHaus version (see src/shared/version.ts), the
// same version in package-lock.json, and finished release notes in CHANGELOG.md.
import fs from "node:fs";
import { releaseNotesProblem } from "../src/shared/changelog.js";
import { isVersion } from "../src/shared/version.js";

const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const problems: string[] = [];
if (!isVersion(pkg.version)) problems.push(`package.json version "${pkg.version}" is not MAJOR.MINOR.PATCH plus a letter (e.g. 0.1.1a)`);
if (lock.version !== pkg.version || lock.packages?.[""]?.version !== pkg.version) problems.push("package-lock.json version differs from package.json; run npm install");
const notes = releaseNotesProblem(fs.readFileSync("CHANGELOG.md", "utf8"), pkg.version);
if (notes) problems.push(notes);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`Version ${pkg.version} is ready to release.`);
