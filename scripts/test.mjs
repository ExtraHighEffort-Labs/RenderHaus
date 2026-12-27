// Run all tests on hosts that can only launch one browser at a time. Keep
// non-browser tests parallel and separate each browser's lifetime.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

function run(files) {
  const result = spawnSync(process.execPath, [
    "--import", "tsx", "--test", "--test-concurrency=4", ...process.argv.slice(2), ...files,
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (process.env.RENDERHAUS_SERIAL_BROWSERS === "1") {
  const browser = [], other = [];
  for (const name of readdirSync("test").sort()) {
    if (!name.endsWith(".test.ts")) continue;
    const file = "test/" + name;
    (readFileSync(file, "utf8").includes("puppeteer-core") ? browser : other).push(file);
  }
  run(other);
  for (const file of browser) run([file]);
} else {
  run(["test/*.test.ts"]);
}
