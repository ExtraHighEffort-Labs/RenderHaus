import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RELEASE_GATES } from "../scripts/release-record.mjs";

const names = RELEASE_GATES;
test("deploy requires a matching clean release record before build", { skip: process.platform !== "linux" }, () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "deploy-gate-"));
  try {
    mkdirSync(path.join(root, "scripts")); mkdirSync(path.join(root, "bin"));
    for (const f of ["deploy.sh", "release-record.mjs"]) copyFileSync(path.join("scripts", f), path.join(root, "scripts", f));
    writeFileSync(path.join(root, "package.json"), '{"version":"1.2.3"}');
    const sha = "a".repeat(40);
    writeFileSync(path.join(root, "bin", "git"), `#!/bin/bash\ncase "$*" in\n  'status --porcelain') [ "\$DIRTY" = 1 ] && echo dirty; exit 0;;\n  'rev-parse --abbrev-ref HEAD') echo prod;;\n  'rev-parse --git-common-dir') echo "$ROOT/git";;\n  'rev-parse HEAD'|'rev-parse origin/prod'|'rev-parse --short=12 HEAD') echo ${sha};;\n  'rev-parse -q --verify '*) exit 1;;\n  'fetch '*) exit 0;;\n  *) exit 1;;\nesac\n`, { mode: 0o755 });
    writeFileSync(path.join(root, "bin", "npm"), '#!/bin/bash\n[ "$1" = run ] && [ "$2" = build ] && { echo BUILD_REACHED; exit 42; }\nexit 0\n', { mode: 0o755 });
    const dir = path.join(root, "git", "renderhaus", "release-check"); mkdirSync(dir, { recursive: true });
    const record = { sha, version: "1.2.3", finishedAt: new Date().toISOString(), node: process.version, platform: "linux", results: names.map((name) => ({ name, status: "PASS" })) };
    const run = (dirty = false) => spawnSync("bash", ["scripts/deploy.sh"], { cwd: root, encoding: "utf8", env: { ...process.env, ROOT: root, DIRTY: dirty ? "1" : "0", PATH: `${path.join(root, "bin")}:${process.env.PATH}` } });
    let result = run(); assert.match(result.stderr, /Run npm run release-check/); assert.doesNotMatch(result.stdout, /BUILD_REACHED/);
    writeFileSync(path.join(dir, `${"b".repeat(40)}.json`), JSON.stringify(record));
    result = run(); assert.match(result.stderr, /Run npm run release-check/);
    writeFileSync(path.join(dir, `${sha}.json`), JSON.stringify({ ...record, version: "wrong" }));
    result = run(); assert.match(result.stderr, /Run npm run release-check/);
    writeFileSync(path.join(dir, `${sha}.json`), JSON.stringify(record));
    result = run(true); assert.match(result.stderr, /dirty/); assert.doesNotMatch(result.stdout, /BUILD_REACHED/);
    result = run(); assert.equal(result.status, 42); assert.match(result.stdout, /BUILD_REACHED/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
