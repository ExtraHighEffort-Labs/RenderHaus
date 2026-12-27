// Off-site copy: pull the newest RenderHaus backup snapshot from the server to this computer.
// It runs on the backup computer (scheduled by scripts/install-backup-pull.ps1 on Windows) with
// the operator's SSH access; the server never connects to it. Self-contained on purpose: the
// installer copies this one file next to the backups, away from any checkout.
//
//   node backup-pull.mjs [--host renderhaus-host] [--dest <folder>]
//
// Files are fetched once by content (sha256) into <dest>/store, checked against the snapshot
// manifest, and hard-linked into <dest>/snapshots/<name>/, so each snapshot is a complete tree
// in the server's layout. The result is reported to the studio's health checks (offsite.json).
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const REMOTE_ROOT = "/var/lib/h3-studio-backups";
const REMOTE_STATUS = "/var/lib/h3-studio/ops-status/offsite.json";
const REMOTE_USER = "h3studio";
const KEEP = { daily: 14, weekly: 8, monthly: 12 };
const SNAPSHOT = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:-\d{3})?Z-[a-zA-Z0-9-]+$/;

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

// The four things a pull asks of the server, each a bash script run as the backup owner.
// "stream" answers every NUL-terminated path on stdin with "<size>\n" and exactly that many bytes.
const SCRIPTS = {
  list: 'cd -- "$1" && for d in */; do d=${d%/}; [ -f "$d/COMPLETE" ] && printf "%s\\n" "$d"; done; true',
  manifest: 'cat -- "$1/$2/manifest.json"',
  stream: 'cd -- "$1/$2" || exit 1; while IFS= read -r -d "" f; do s=$(stat -c %s -- "$f") || exit 2; printf "%s\\n" "$s"; cat -- "$f" || exit 3; done',
  report: 'cat > "$1.tmp.$$" && mv -f -- "$1.tmp.$$" "$1"',
};

/** Run one named operation on the server over SSH; stdin is optional. */
export function sshTransport(host, operation, args, { input, onStdout } = {}) {
  return new Promise((resolve, reject) => {
    const command = `sudo -n -u ${REMOTE_USER} bash -c ${quote(SCRIPTS[operation])} bash ${args.map(quote).join(" ")}`;
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=30", host, command], {
      stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    });
    const out = [];
    let err = "";
    child.stdout.on("data", (chunk) => (onStdout ? onStdout(chunk) : out.push(chunk)));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ssh ${host} exited ${code}: ${err.trim() || "no output"}`));
    });
    child.stdin.on("error", () => { /* reported through the exit code */ });
    child.stdin.end(input ?? "");
  });
}

export function safeRelative(relative) {
  if (typeof relative !== "string" || !relative || relative.includes("\\") || relative.startsWith("/") ||
      relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe manifest path: ${relative}`);
  }
  return relative;
}

// Windows cannot hold some names the server can; those segments are stored percent-encoded
// and listed in RENAMED.json so a restore can put the original names back.
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;
const encode = (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`;
export function localSegment(segment, platform = process.platform) {
  if (platform !== "win32" || (!/[<>:"|?*\x00-\x1f]|[. ]$/.test(segment) && !RESERVED.test(segment))) return segment;
  const out = segment.replace(/[<>:"|?*%\x00-\x1f]/g, encode).replace(/[. ]$/, encode);
  return RESERVED.test(out) ? encode(out[0]) + out.slice(1) : out;
}

export function validateManifest(manifest) {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) throw new Error("Snapshot manifest is invalid");
  for (const file of manifest.files) {
    safeRelative(file.path);
    if (!/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) throw new Error(`Manifest entry is invalid: ${file.path}`);
  }
  if (!manifest.files.some((file) => file.path === "studio.sqlite")) throw new Error("Snapshot manifest has no database");
  return manifest;
}

const storePath = (dest, sha) => path.join(dest, "store", sha.slice(0, 2), sha);

/** Stream the given files of one snapshot into the content store, verifying each hash. */
function fetchContent(transport, host, dest, name, wanted) {
  const queue = wanted.slice();
  let header = "";
  let current = null;
  let remaining = 0;
  let fd = null;
  let digest = null;
  let temp = "";
  let failure = null;
  const finish = () => {
    fs.closeSync(fd);
    fd = null;
    const sha = digest.digest("hex");
    if (sha !== current.sha256) throw new Error(`Hash mismatch for ${current.path}`);
    const target = storePath(dest, sha);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) fs.rmSync(temp);
    else fs.renameSync(temp, target);
    current = null;
  };
  const onStdout = (chunk) => {
    if (failure) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        if (!current) {
          const newline = chunk.indexOf(10, offset);
          if (newline < 0) { header += chunk.toString("latin1", offset); return; }
          header += chunk.toString("latin1", offset, newline);
          offset = newline + 1;
          const size = Number(header);
          header = "";
          current = queue.shift();
          if (!current || !Number.isSafeInteger(size) || size !== current.size) throw new Error(`Unexpected size ${size} for ${current?.path ?? "an extra file"}`);
          temp = path.join(dest, "store", `.incoming-${process.pid}-${crypto.randomUUID()}`);
          fd = fs.openSync(temp, "wx");
          digest = crypto.createHash("sha256");
          remaining = size;
          if (!remaining) finish();
          continue;
        }
        const take = Math.min(remaining, chunk.length - offset);
        const part = chunk.subarray(offset, offset + take);
        fs.writeSync(fd, part);
        digest.update(part);
        remaining -= take;
        offset += take;
        if (!remaining) finish();
      }
    } catch (error) {
      failure = error;
    }
  };
  const input = wanted.map((file) => `${file.path}\0`).join("");
  return transport(host, "stream", [REMOTE_ROOT, name], { input, onStdout }).finally(() => {
    if (fd !== null) fs.closeSync(fd);
    if (temp && fs.existsSync(temp)) fs.rmSync(temp, { force: true });
  }).then(() => {
    if (failure) throw failure;
    if (current || queue.length) throw new Error(`Transfer ended early; ${queue.length + (current ? 1 : 0)} files missing`);
  });
}

/** Link a fetched snapshot into place as a complete tree; publish COMPLETE last. */
function materialize(dest, name, manifest, manifestText) {
  const final = path.join(dest, "snapshots", name);
  const partial = `${final}.partial`;
  fs.rmSync(partial, { recursive: true, force: true });
  fs.mkdirSync(partial, { recursive: true });
  const renamed = {};
  for (const file of manifest.files) {
    const local = file.path.split("/").map((segment) => localSegment(segment)).join("/");
    if (local !== file.path) renamed[local] = file.path;
    const target = path.join(partial, ...local.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.linkSync(storePath(dest, file.sha256), target);
  }
  fs.writeFileSync(path.join(partial, "manifest.json"), manifestText);
  if (Object.keys(renamed).length) fs.writeFileSync(path.join(partial, "RENAMED.json"), JSON.stringify(renamed, null, 2) + "\n");
  const db = new DatabaseSync(path.join(partial, "studio.sqlite"), { readOnly: true });
  try {
    const integrity = db.prepare("PRAGMA integrity_check").all().map((row) => Object.values(row)[0]).join(",");
    if (integrity !== "ok") throw new Error(`Copied database failed its integrity check: ${integrity}`);
  } finally { db.close(); }
  fs.writeFileSync(path.join(partial, "COMPLETE"), "");
  fs.renameSync(partial, final);
}

export function localSnapshots(dest) {
  const dir = path.join(dest, "snapshots");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => SNAPSHOT.test(name) && fs.existsSync(path.join(dir, name, "COMPLETE"))).sort().reverse();
}

/** Keep the newest snapshot plus the newest per day, ISO week and month; drop unreferenced content. */
export function prune(dest, keep = KEEP) {
  const snapshots = localSnapshots(dest);
  const retained = new Set(snapshots.slice(0, 1));
  for (const [period, limit] of Object.entries(keep)) {
    const seen = new Set();
    for (const name of snapshots) {
      const date = new Date(name.slice(0, 10));
      let key = name.slice(0, 10);
      if (period === "weekly") {
        date.setUTCDate(date.getUTCDate() - (date.getUTCDay() || 7) + 1);
        key = date.toISOString().slice(0, 10);
      } else if (period === "monthly") key = key.slice(0, 7);
      if (!seen.has(key) && seen.size < limit) { seen.add(key); retained.add(name); }
    }
  }
  const removed = snapshots.filter((name) => !retained.has(name));
  for (const name of removed) fs.rmSync(path.join(dest, "snapshots", name), { recursive: true });
  const referenced = new Set();
  for (const name of retained) {
    const manifest = JSON.parse(fs.readFileSync(path.join(dest, "snapshots", name, "manifest.json"), "utf8"));
    for (const file of manifest.files) referenced.add(file.sha256);
  }
  const store = path.join(dest, "store");
  if (fs.existsSync(store)) {
    for (const bucket of fs.readdirSync(store)) {
      const dir = path.join(store, bucket);
      if (bucket.startsWith(".incoming-")) { fs.rmSync(dir, { force: true }); continue; }
      for (const sha of fs.readdirSync(dir)) if (!referenced.has(sha)) fs.rmSync(path.join(dir, sha));
    }
  }
  return removed;
}

function acquireLock(dest) {
  const lock = path.join(dest, ".pull.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: "wx" });
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if (error.code !== "EEXIST" || attempt) throw new Error("Another pull is running");
      let alive = false;
      try { process.kill(JSON.parse(fs.readFileSync(lock, "utf8")).pid, 0); alive = true; } catch { /* stale */ }
      if (alive) throw new Error("Another pull is running");
      fs.rmSync(lock, { force: true });
    }
  }
}

export async function pull({ host, dest, transport = sshTransport }) {
  const started = Date.now();
  fs.mkdirSync(path.join(dest, "store"), { recursive: true });
  fs.mkdirSync(path.join(dest, "snapshots"), { recursive: true });
  const release = acquireLock(dest);
  const status = { lastRun: new Date().toISOString(), result: "fail", location: `${os.hostname()} ${dest}` };
  const log = (line) => {
    const text = `${new Date().toISOString()} ${line}`;
    console.log(text);
    fs.appendFileSync(path.join(dest, "pull.log"), `${text}\n`);
  };
  try {
    const list = (await transport(host, "list", [REMOTE_ROOT])).toString("utf8");
    const name = list.split("\n").filter((line) => SNAPSHOT.test(line)).sort().pop();
    if (!name) throw new Error("The server has no complete backup snapshot yet");
    status.snapshot = name;
    if (localSnapshots(dest).includes(name)) {
      log(`Snapshot ${name} is already here.`);
    } else {
      const manifestText = (await transport(host, "manifest", [REMOTE_ROOT, name])).toString("utf8");
      const manifest = validateManifest(JSON.parse(manifestText));
      const wanted = [];
      const seen = new Set();
      for (const file of manifest.files) {
        if (seen.has(file.sha256) || fs.existsSync(storePath(dest, file.sha256))) continue;
        seen.add(file.sha256);
        wanted.push(file);
      }
      status.fetchedFiles = wanted.length;
      status.fetchedBytes = wanted.reduce((sum, file) => sum + file.size, 0);
      log(`Pulling ${name}: ${wanted.length} of ${manifest.files.length} files are new (${(status.fetchedBytes / 1e6).toFixed(1)} MB).`);
      if (wanted.length) await fetchContent(transport, host, dest, name, wanted);
      materialize(dest, name, manifest, manifestText);
      status.files = manifest.files.length;
      status.bytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    }
    const removed = prune(dest);
    if (removed.length) log(`Removed ${removed.length} older snapshot(s).`);
    status.result = "ok";
    status.durationMs = Date.now() - started;
    log(`Off-site copy is current: ${name}.`);
  } catch (error) {
    status.error = error.message;
    log(`Pull failed: ${error.message}`);
  } finally {
    release();
  }
  try {
    await transport(host, "report", [REMOTE_STATUS], { input: JSON.stringify(status) + "\n" });
    status.reported = true;
  } catch (error) {
    status.reported = false;
    log(`Could not report to the studio: ${error.message}`);
  }
  fs.writeFileSync(path.join(dest, "status.json"), JSON.stringify(status, null, 2) + "\n");
  return status;
}

// Run only when invoked directly. Compare real paths: Node gives import.meta.url the real path,
// so a linked copy of this file (or folder) would otherwise never run.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const host = option("--host", process.env.RENDERHAUS_BACKUP_HOST || "renderhaus-host");
  const dest = path.resolve(option("--dest", process.env.RENDERHAUS_BACKUP_DEST || path.join(os.homedir(), "Backups", "RenderHaus")));
  const status = await pull({ host, dest });
  if (status.result !== "ok") process.exitCode = 1;
}
