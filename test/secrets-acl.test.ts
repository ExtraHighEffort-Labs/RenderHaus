import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { restrictToOwner } from "../src/core/secrets.js";

const aces = (file: string) =>
  execFileSync("icacls", [file], { encoding: "utf8", windowsHide: true })
    .split(/\r?\n/)
    .filter((l) => l.includes(":("));

test(
  "restrictToOwner strips EXPLICIT non-owner grants (e.g. SYSTEM / Administrators stamped by the host)",
  { skip: process.platform === "win32" ? false : "Windows ACL behaviour" },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3studio-acl-"));
    const file = path.join(dir, "secrets.json");
    try {
      fs.writeFileSync(file, "{}");
      // Reproduce the CI runner: explicit (non-inherited) full-control grants for SYSTEM and Administrators.
      execFileSync("icacls", [file, "/grant", "*S-1-5-18:F", "*S-1-5-32-544:F"], { stdio: "ignore", windowsHide: true });
      assert.ok(aces(file).length >= 3, "fixture must start with extra explicit ACEs");

      assert.equal(restrictToOwner(file), "windows-acl-owner-only");
      const left = aces(file);
      assert.equal(left.length, 1, left.join("\n"));
      assert.ok(left[0].toLowerCase().includes(os.userInfo().username.toLowerCase()), left[0]);
      assert.equal(fs.readFileSync(file, "utf8"), "{}", "owner can still read it");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
