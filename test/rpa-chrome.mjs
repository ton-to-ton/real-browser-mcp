import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { fixtureSessions } from "./rpa-fixture.mjs";

const temp = mkdtempSync(join(tmpdir(), "rbm-extension-"));
let context;
let changed = false;
let renamed = false;
let submitted = 0;
let showReceipt = false;
const server = createServer((req, res) => {
  if (req.url === "/data.csv") {
    res.writeHead(200, { "Content-Type": "text/csv", "Content-Disposition": 'attachment; filename="orders.csv"' });
    res.end(changed ? "id,qty\n2,5\n3,1\n" : "id,qty\n1,1\n2,4\n");
  } else if (req.url === "/register" && req.method === "POST") {
    submitted++;
    res.end("accepted");
  } else {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(`<main><h1>Orders</h1><label>Period <input id="period"></label>
      <button id="${renamed ? "new-filter" : "filter"}">Filter orders</button>
      <button id="submit" onclick="fetch('/register',{method:'POST'})">Register</button>
      <span id="receipt">${showReceipt ? "Order-117" : "Processing"}</span></main>`);
  }
});
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  const url = origin + "/orders";
  process.env.REAL_BROWSER_MCP_STATE_DIR = temp;
  process.env.REAL_BROWSER_MCP_BACKEND = "native";
  const extension = join(temp, "extension");
  cpSync(new URL("../extension/", import.meta.url), extension, { recursive: true });
  const background = join(extension, "background.js");
  // Isolate this temporary extension from the installed native host.
  writeFileSync(background, readFileSync(background, "utf8").replace('"com.realbrowser.mcp"', '"com.fixture.unregistered"') +
    "\nglobalThis.runFixtureTool = executeTool;\n");
  context = await chromium.launchPersistentContext(join(temp, "profile"), {
    executablePath: process.env.RPA_TEST_CHROME || chromium.executablePath(), headless: true,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: ["--disable-extensions-except=" + extension, "--load-extension=" + extension],
  });
  const cdp = await context.newCDPSession(context.pages()[0]);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: temp });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15000 });
  const session = fixtureSessions(temp, (tool, args) => worker.evaluate(
    ([name, params]) => globalThis.runFixtureTool(name, params), [tool, args]));
  const call = await session("chrome");
  await call("rpa_recording_start");
  await call("browser_open_tab", { url });
  await call("browser_type", { selector: "#period", text: "first", clear: true });
  await call("browser_click", { selector: "#filter", timeoutMs: 300 });
  await call("browser_download", { url: origin + "/data.csv", wait: true });
  await call("rpa_recording_finish", { name: "orders", compareBy: "id", save: true });
  const replay = runId => call("rpa_run", { runId, workflow: "orders", input: { text2: "next" } });
  const first = await replay("a");
  assert.equal(first.status, "completed", first.lastError);
  assert.equal(first.outputs.rowChanges.baseline, true);
  changed = true;
  assert.deepEqual((await replay("b")).outputs.rowChanges.counts, { added: 1, changed: 1, removed: 1 });
  renamed = true;
  const failed = await replay("c");
  assert.equal(failed.status, "failed");
  const repair = failed.actions[2].repair;
  assert.equal(repair.candidates[0].selector, "#new-filter");
  assert.ok(readFileSync(repair.reference.screenshot).length > 100);
  assert.ok(readFileSync(repair.currentScreenshot).length > 100);

  const pending = await call("rpa_run", { runId: "form", workflow: { name: "Register", actions: [
    { type: "navigate", url },
    { type: "submit_once", selector: "#submit", sourceUrl: url,
      receipt: { url: origin + "/history", selector: "#receipt", text: "Order-117", openHistory: true } },
  ] } });
  assert.equal(pending.status, "needs_input", pending.lastError);
  const resume = () => call("rpa_run", { runId: "form", resume: true });
  assert.equal((await resume()).status, "needs_input");
  showReceipt = true;
  assert.equal((await resume()).status, "completed");
  assert.equal(submitted, 1);
  console.log("PASS: Chrome extension record/replay, CSV comparison, selector diagnostics and receipt-only resume.");
} finally {
  await context?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
