import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

// Exercise the actual remote script with a disposable filesystem and fake service,
// package install and health endpoint. Never connect to a host or touch /opt.
function runDeployment(options: { legacy?: boolean; badHealth?: boolean; timeout?: string; killMode?: string }) {
  const root = mkdtempSync(path.join(tmpdir(), "h3-deploy-test-"));
  const bin = path.join(root, "bin");
  const live = path.join(root, "live");
  const releases = path.join(root, "releases");
  const tmp = path.join(root, "tmp");
  mkdirSync(bin); mkdirSync(releases); mkdirSync(tmp);
  const previous = options.legacy ? live : path.join(releases, "previous");
  mkdirSync(previous);
  writeFileSync(path.join(previous, "REVISION"), "old-revision\n");
  writeFileSync(path.join(previous, "operator-file"), "preserve");
  if (!options.legacy) symlinkSync(previous, live, "dir");
  const data = path.join(root, "operator-data");
  writeFileSync(data, "untouched");
  const mocks: Record<string, string> = {
    sudo: 'if [ "$1" = chown ]; then exit 0; fi\nexec "$@"',
    systemctl: 'echo "$*" >> "$EVENTS"\nif [ "$1" = show ]; then\n  case "$*" in\n    *TimeoutStopUSec*) echo "$STOP_TIMEOUT" ;;\n    *KillMode*) echo "$KILL_MODE" ;;\n    *) exit 1 ;;\n  esac\nfi\nexit 0',
    npm: 'exit 0',
    tar: 'exit 0',
    sleep: 'exit 0',
    curl: 'rev=$(cat "$LIVE/REVISION")\nif [ "$BAD_HEALTH" = 1 ] && [ "$rev" != old-revision ]; then rev=wrong; fi\nprintf \'{"ok":true,"name":"h3-studio","revision":"%s"}\' "$rev"',
  };
  for (const [name, body] of Object.entries(mocks)) writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  const source = readFileSync("scripts/deploy.sh", "utf8").split("<<'REMOTE'\n")[1]?.split("\nREMOTE")[0];
  assert.ok(source);
  const script = source.replaceAll("/tmp/", `${tmp}/`).replaceAll("/opt/h3-studio-releases", releases).replaceAll("/opt/h3-studio", live);
  const result = spawnSync("bash", ["-s", "--", "new-revision", "release.tar.gz"], {
    input: script,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EVENTS: path.join(root, "events"), LIVE: live, BAD_HEALTH: options.badHealth ? "1" : "0", STOP_TIMEOUT: options.timeout ?? "infinity", KILL_MODE: options.killMode ?? "mixed" },
  });
  return { root, live, releases, data, result, events: existsSync(path.join(root, "events")) ? readFileSync(path.join(root, "events"), "utf8") : "" };
}

const linuxOnly = { skip: process.platform !== "linux" };
test("the checked-in service uses mixed kill mode and an unlimited stop timeout", () => {
  const unit = readFileSync("deploy/h3-studio.service", "utf8");
  assert.match(unit, /^KillMode=mixed\s*$/m);
  assert.match(unit, /^TimeoutStopSec=infinity\s*$/m);
});

test("legacy release is preserved when the staged release becomes healthy", linuxOnly, () => {
  const x = runDeployment({ legacy: true });
  try {
    assert.equal(x.result.status, 0, x.result.stderr);
    assert.equal(readFileSync(path.join(x.live, "REVISION"), "utf8").trim(), "new-revision");
    assert.match(x.result.stdout, /previous release retained at/);
    const previous = x.result.stdout.match(/previous release retained at (.+)\./)?.[1];
    assert.ok(previous);
    assert.equal(readFileSync(path.join(previous, "operator-file"), "utf8"), "preserve");
    assert.equal(readFileSync(x.data, "utf8"), "untouched");
  } finally { rmSync(x.root, { recursive: true, force: true }); }
});

test("failed health restores and verifies the previous release", linuxOnly, () => {
  const x = runDeployment({ badHealth: true });
  try {
    assert.equal(x.result.status, 1);
    assert.equal(readFileSync(path.join(x.live, "REVISION"), "utf8").trim(), "old-revision");
    assert.equal(readFileSync(path.join(x.live, "operator-file"), "utf8"), "preserve");
    assert.match(x.result.stderr, /Previous release restored and healthy/);
    assert.equal(readFileSync(x.data, "utf8"), "untouched");
  } finally { rmSync(x.root, { recursive: true, force: true }); }
});

test("a finite service stop timeout aborts before stopping", linuxOnly, () => {
  const x = runDeployment({ timeout: "20s" });
  try {
    assert.equal(x.result.status, 1);
    assert.doesNotMatch(x.events, /stop h3-studio/);
    assert.equal(readFileSync(path.join(x.live, "REVISION"), "utf8").trim(), "old-revision");
  } finally { rmSync(x.root, { recursive: true, force: true }); }
});

test("an existing service with control-group kill mode aborts before stopping", linuxOnly, () => {
  const x = runDeployment({ killMode: "control-group" });
  try {
    assert.equal(x.result.status, 1);
    assert.match(x.events, /show h3-studio -p KillMode --value/);
    assert.doesNotMatch(x.events, /stop h3-studio/);
    assert.match(x.result.stderr, /KillMode=mixed/);
    assert.equal(readFileSync(path.join(x.live, "REVISION"), "utf8").trim(), "old-revision");
    assert.equal(readFileSync(path.join(x.live, "operator-file"), "utf8"), "preserve");
    assert.equal(readFileSync(x.data, "utf8"), "untouched");
  } finally { rmSync(x.root, { recursive: true, force: true }); }
});
