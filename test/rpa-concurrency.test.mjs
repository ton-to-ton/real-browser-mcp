import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

test("CLI entry passes Node syntax check", () => {
  const result = spawnSync(process.execPath, ["--check", "bin/cli.js"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("two concurrent tab claims get one owner", async () => {
  const broker = new URL("../bin/broker.cjs", import.meta.url);
  const code = readFileSync(broker, "utf8").replace(/start\(\);\s*$/, "handleClientMessage");
  const dispatch = runInNewContext(code, {
    require: createRequire(broker), process, console, setInterval, setTimeout, clearTimeout, Buffer,
  });
  const pending = [];
  const hostSocket = { write(line) { pending.push(JSON.parse(line)); } };
  const host = { role: "native-host", authorized: true };
  dispatch(hostSocket, host, { type: "from_extension", message: { type: "extension_hello", hostId: "fixture" } });
  pending.length = 0;
  const claim = (sessionId) => new Promise(resolve => dispatch(
    { write(line) { resolve(JSON.parse(line)); } }, { authorized: true, sessionId },
    { type: "request", id: 1, op: "claim_tab", tabId: 42 },
  ));
  const results = Promise.all([claim("one"), claim("two")]);
  assert.equal(pending.length, 2);
  for (const { message } of pending) {
    dispatch(hostSocket, host, { type: "from_extension", message: {
      type: "tool_response", id: message.id, result: [{ id: 42 }],
    } });
  }
  const [first, second] = await results;
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.match(second.error, /owned by another/);
});

test("RPA lock, cancellation and deadlines across independent sessions", async () => {
  const temp = mkdtempSync(join(tmpdir(), "real-browser-rpa-test-"));
  try {
    process.env.REAL_BROWSER_MCP_STATE_DIR = temp;
    process.env.REAL_BROWSER_MCP_BACKEND = "native";
    const runtime = new URL("../dist/plugin.js", import.meta.url);
    // Use the built workflow engine and disk storage. Substitute only Chrome preflight
    // and disable external callbacks so the fixture cannot contact configured webhooks.
    const code = readFileSync(runtime, "utf8").replace(/from "(\.\/[^"]+)"/g,
      (_, path) => `from "${new URL(path, runtime).href}"`);
    const fixture = join(temp, "fixture.mjs");
    writeFileSync(fixture, code + `
      resolveRpaProfileTarget = async () => ({ profileId: "fixture", hostId: "host" });
      resolveRpaExecutionBinding = async () => ({ profileId: "fixture", hostId: "host" });
      queueBestEffortTask = () => {};
      export { runRpaWorkflow, cancelRpaRun, getRpaRun, getRpaForegroundLockInfo,
        acquireRpaProfileLock, removeRpaProfileLock };
    `);
    async function session(id) {
      process.env.REAL_BROWSER_MCP_SESSION_ID = id;
      return import(pathToFileURL(fixture).href + "?" + id);
    }
    const owner = await session("owner");
    const observer = await session("observer");
    const lock = owner.acquireRpaProfileLock({ profileId: "fixture", runId: "starting" });
    assert.equal(observer.getRpaForegroundLockInfo("fixture").runId, "starting");
    assert.throws(() => observer.acquireRpaProfileLock({ profileId: "fixture", runId: "other" }), /already locked/);
    owner.removeRpaProfileLock("fixture", { lockId: lock.lockId });

    const run = owner.runRpaWorkflow({ runId: "cancel-me", workflow: { name: "cancel", actions: [
      { type: "wait_for", ms: 300 }, { type: "pause" },
    ] } });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (observer.getRpaForegroundLockInfo("fixture")?.currentAction === 0) break;
      await delay(5);
    }
    assert.equal((await observer.cancelRpaRun("cancel-me")).status, "cancel_requested");
    assert.equal((await observer.cancelRpaRun("cancel-me")).status, "cancel_requested");
    assert.equal(observer.getRpaForegroundLockInfo("fixture").sessionId, "owner");
    assert.equal((await run).status, "cancelled");
    assert.equal(observer.getRpaRun("cancel-me").actions[1].status, "pending");
    assert.equal(observer.getRpaForegroundLockInfo("fixture"), null);

    const timed = await owner.runRpaWorkflow({ runId: "deadline", timeoutMs: 50,
      workflow: { name: "timeout", actions: [{ type: "wait_for", ms: 300, continueOnError: true }] } });
    assert.equal(timed.status, "failed");
    assert.match(timed.lastError, /timed out after 50ms/);
    assert.equal(observer.getRpaForegroundLockInfo("fixture"), null);
    const fresh = await owner.runRpaWorkflow({ runId: "cancel-me",
      workflow: { name: "fresh", actions: [{ type: "pause" }, { type: "wait_for", ms: 1 }] } });
    assert.equal(fresh.status, "needs_input");
    assert.equal((await observer.runRpaWorkflow({ runId: fresh.runId, resume: true })).status, "completed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
