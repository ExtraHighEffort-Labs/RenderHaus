// Child processes always receive private temporary data directories before project imports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function waitMessage(child: ChildProcess, expected: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for ${expected}`)), 5000);
    const listener = (message: unknown) => {
      if (message !== expected) return;
      clearTimeout(timeout);
      child.off("message", listener);
      resolve();
    };
    child.on("message", listener);
  });
}

for (const reason of ["stdio", "SIGTERM", "SIGINT"] as const) {
  test(`local MCP ${reason} drains active tool and job before exiting`, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-mcp-drain-"));
    const child = spawn(process.execPath, [path.resolve("test/fixtures/mcp-shutdown-child.mjs")], {
      env: { ...process.env, H3_STUDIO_DATA_DIR: dataDir }, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    const lines: any[] = [];
    let partial = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (data: string) => {
      partial += data;
      const chunks = partial.split("\n");
      partial = chunks.pop()!;
      for (const line of chunks) if (line) lines.push(JSON.parse(line));
    });
    child.stderr!.on("data", (data) => { stderr += data.toString(); });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      await waitMessage(child, "ready");
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } }) + "\n");
      await waitMessage(child, "tool-started");
      const stopped = waitMessage(child, "runner-stopped");
      if (reason === "stdio") child.stdin!.end();
      else if (process.platform === "win32") child.send!(reason); // Windows cannot deliver POSIX signals to a child.
      else child.kill(reason);
      await stopped;
      const first = reason === "SIGINT" ? "job" : "tool";
      const second = first === "tool" ? "job" : "tool";
      child.send!(first);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(child.exitCode, null, "either active tool or runner work keeps the process alive");
      child.send!(second);
      child.send!("disconnect");
      const result = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("child did not exit")), 5000))]);
      assert.deepEqual(result, { code: reason === "SIGTERM" ? 143 : reason === "SIGINT" ? 130 : 0, signal: null }, stderr);
      assert.equal(partial, "", "stdout contains only complete JSON-RPC messages");
      assert.equal(lines.find((line) => line.id === 2)?.result?.content?.[0]?.text, "admission finished");
      assert.ok(lines.find((line) => line.id === 1)?.result, "initialization response remains valid");
    } finally {
      if (child.exitCode === null) child.kill();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

test("cancelled MCP request still drains its already-running handler", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-mcp-cancel-"));
  const child = spawn(process.execPath, [path.resolve("test/fixtures/mcp-shutdown-child.mjs")], {
    env: { ...process.env, H3_STUDIO_DATA_DIR: dataDir }, stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  let stdout = "";
  child.stdout!.on("data", (data) => { stdout += data.toString(); });
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  try {
    await waitMessage(child, "ready");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "slow", arguments: {} } }) + "\n");
    await waitMessage(child, "tool-started");
    child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }) + "\n");
    // Cancellation and EOF are consumed in order, before the delayed tool finishes.
    const stopped = waitMessage(child, "runner-stopped");
    child.stdin!.end();
    await stopped;
    child.send!("job");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(child.exitCode, null, "cancelled handler remains protected until it finishes");
    child.send!("tool");
    child.send!("disconnect");
    assert.equal(await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("child did not exit")), 5000))]), 0);
    assert.ok(!stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).some((message) => message.id === 2), "cancelled requests do not receive a response");
  } finally {
    if (child.exitCode === null) child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

for (const reason of ["stdio", "SIGTERM", "SIGINT"] as const) {
  test(`actual local MCP entrypoint exits on ${reason} with valid stdio`, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-mcp-entry-"));
    const child = spawn(process.execPath, [path.resolve("test/fixtures/mcp-local-child.mjs")], {
      env: { ...process.env, H3_STUDIO_DATA_DIR: dataDir }, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (data) => { stdout += data.toString(); });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`local MCP did not start: ${stderr}`)), 10000);
      child.stderr!.on("data", (data) => {
        stderr += data.toString();
        if (stderr.includes("ready on stdio")) { clearTimeout(timer); resolve(); }
      });
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    try {
      await ready;
      if (reason === "stdio") child.stdin!.end();
      else if (process.platform === "win32") child.send!(reason);
      else child.kill(reason);
      child.send!("disconnect");
      const result = await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("local MCP did not exit")), 5000))]);
      assert.deepEqual(result, { code: reason === "SIGTERM" ? 143 : reason === "SIGINT" ? 130 : 0, signal: null }, stderr);
      assert.equal(stdout, "", "lifecycle messages never contaminate MCP stdout");
    } finally {
      if (child.exitCode === null) child.kill();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
