import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { fixtureSessions } from "./rpa-fixture.mjs";
import { diffRows, parseCsv } from "../dist/rpa-workflow-tools.js";

test("CSV preserves opaque keys, escaped quotes and multiline fields", () => {
  const { rows } = parseCsv('\uFEFFid,note\r\n001,"a, b\n""quoted"""\r\n');
  assert.deepEqual(rows, [{ id: "001", note: 'a, b\n"quoted"' }]);
  assert.throws(() => parseCsv("id,id\n1,2"), /headers/);
  assert.throws(() => parseCsv("id,x\n1"), /column count/);
  assert.throws(() => diffRows([], [{ id: "1" }, { id: "1" }], "id"), /Duplicate/);
  assert.throws(() => diffRows([], [{}], "id"), /row key/);
});

test("MCP workflow tools record, compare, diagnose and reconcile", async () => {
  const temp = mkdtempSync(join(tmpdir(), "rbm-workflows-"));
  const url = "https://fixture.invalid/orders";
  const env = { ...process.env };
  let csv = "id,total\n01,10\n02,30\n";
  let submitCount = 0;
  let receipt = false;
  let brokenSelector = false;
  let requestCount = 0;
  const requests = [];
  const control = { role: "button", name: "Export", heading: "Orders", origin: new URL(url).origin };
  async function transport(tool, args) {
    requestCount++;
    requests.push({ tool, args });
    switch (tool) {
      case "open_tab":
      case "navigate": return { tabId: 17, content: { tabId: 17, url } };
      case "get_tabs": return { content: [{ id: 17, url }] };
      case "click":
        if (brokenSelector) throw new Error("Element not found");
        return { tabId: 17, content: "ok" };
      case "type":
      case "select":
      case "close_tab": return { tabId: 17, content: "ok" };
      case "download": {
        const filename = join(temp, "orders.csv");
        writeFileSync(filename, csv);
        return { content: { downloadId: 9, item: { filename } } };
      }
      case "evaluate":
        if (args.args?.text) return { content: String(receipt && args.args.text === "Receipt 123") };
        if (args.args?.reference) return { content: [{ ...control, selector: "#new", matched: ["name", "role"] }] };
        return { content: brokenSelector ? null : control };
      case "screenshot": return { content: "data:image/png;base64,YQ==" };
      case "click_once": submitCount++; throw new Error("Lost native host reply");
      default: throw new Error("Unexpected fixture tool: " + tool);
    }
  }
  try {
    process.env.REAL_BROWSER_MCP_STATE_DIR = temp;
    process.env.REAL_BROWSER_MCP_BACKEND = "native";
    const session = fixtureSessions(temp, transport);
    const call = await session("first");
    await call("rpa_recording_start");
    await call("browser_open_tab", { url });
    await call("browser_type", { selector: "#period", text: "private-example" });
    await call("browser_click", { selector: "#export", index: 1 });
    await call("browser_download", { selector: "#csv", wait: true });
    const preview = await call("rpa_recording_finish", { name: "weekly", compareBy: "id" });
    assert.equal(preview.saved, false);
    assert.ok(!JSON.stringify(preview).includes("private-example"));
    assert.deepEqual(preview.template.inputSchema.required, ["text2"]);
    await call("rpa_recording_finish", { name: "weekly", compareBy: "id", save: true, inputNames: { text2: "period" } });
    const other = await session("second");
    assert.ok((await other("rpa_templates_list")).some(t => t.name === "weekly"));
    const replay = (runId) => other("rpa_run", { runId, workflow: "weekly", input: { period: "2026-W49" } });
    const first = await replay("one");
    assert.equal(first.status, "completed", first.lastError);
    assert.equal(first.outputs.rowChanges.baseline, true);
    assert.ok(requests.some(r => r.tool === "click" && r.args.index === 1 && r.args.tabId === 17));
    csv = "id,total\n02,40\n03,20\n";
    const second = await replay("two");
    assert.equal(second.outputs.rowChanges.previousRunId, "one");
    assert.deepEqual(second.outputs.rowChanges.counts, { added: 1, changed: 1, removed: 1 });
    assert.equal(second.outputs.rowChanges.changed[0].before.total, "30");
    brokenSelector = true;
    const broken = await replay("three");
    assert.equal(broken.status, "failed");
    assert.equal(broken.actions[2].repair.referenceRunId, "two");
    assert.equal(broken.actions[2].repair.candidates[0].selector, "#new");
    for (const path of [broken.actions[2].repair.reference.screenshot, broken.actions[2].repair.currentScreenshot]) {
      assert.ok(readFileSync(path).length);
    }
    assert.ok(!requests.some(r => r.tool === "click" && r.args.selector === "#new"));

    const submit = { type: "submit_once", tabId: 17, selector: "#register", sourceUrl: url,
      receipt: { url, selector: "#receipt", text: "Receipt 123" }, continueOnError: true };
    const workflow = { name: "Register", actions: [submit, { type: "transform", op: "set", value: true, outputKey: "done" }] };
    const pending = await call("rpa_run", { runId: "register", workflow });
    assert.equal(pending.status, "needs_input");
    assert.equal(submitCount, 1);
    const resume = () => other("rpa_run", { runId: "register", resume: true });
    assert.equal((await resume()).status, "needs_input");
    await assert.rejects(call("rpa_run", { runId: "register", workflow }), /unresolved submission/);
    await assert.rejects(other("rpa_run", { runId: "register", resume: true, confirmedCheckpoint: "wrong" }), /must match/);
    receipt = true;
    const applied = await resume();
    assert.equal(applied.status, "completed", applied.lastError);
    assert.equal(applied.actions[0].result.verification, "receipt");
    assert.equal(applied.outputs.done, true);
    assert.equal(submitCount, 1);
    receipt = false;
    const pendingAgain = await call("rpa_run", { runId: "operator", workflow });
    const manual = await other("rpa_run", { runId: "operator", resume: true, confirmedCheckpoint: pendingAgain.pendingSubmission.id });
    assert.equal(manual.actions[0].result.verification, "operator");
    assert.equal(submitCount, 2);

    // Exit the owner process inside dispatch, before it can receive a result or persist a pause.
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import plugin, { attachFixture } from ${JSON.stringify(pathToFileURL(join(temp, "workflow.mjs")).href)};
      attachFixture(async (tool) => {
        if (tool === "evaluate") return { content: "false" };
        if (tool === "click_once") process.exit(42);
        throw new Error("Unexpected child tool " + tool);
      });
      const { tool } = await plugin({});
      await tool.rpa_run.execute({ workflow: ${JSON.stringify(workflow)}, runId: "crash" }, {});
    `], { env: { ...process.env, REAL_BROWSER_MCP_SESSION_ID: "crashed-owner" }, timeout: 5000 });
    assert.equal(child.status, 42, child.stderr?.toString());
    assert.equal((await other("rpa_run_get", { runId: "crash" })).status, "running");
    receipt = true;
    const recovered = await other("rpa_run", { runId: "crash", resume: true });
    assert.equal(recovered.status, "completed", recovered.lastError);
    assert.equal(recovered.actions[0].result.verification, "receipt");
    assert.equal(submitCount, 2, "Recovery must not dispatch another click");

    const previousCount = requestCount;
    const rows = await other("rpa_run", { workflow: { name: "data", actions: [
      { type: "transform", op: "compare_rows", source: [{ id: 1 }], field: "id", outputKey: "delta" },
    ] } });
    assert.equal(rows.outputs.delta.rowCount, 1);
    assert.equal(requestCount, previousCount);
  } finally {
    for (const key of ["REAL_BROWSER_MCP_STATE_DIR", "REAL_BROWSER_MCP_BACKEND", "REAL_BROWSER_MCP_SESSION_ID"]) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    rmSync(temp, { recursive: true, force: true });
  }
});
