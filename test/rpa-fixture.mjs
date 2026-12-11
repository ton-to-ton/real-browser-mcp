import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Use the shipped tool definitions, engine and disk persistence, with a local browser transport.
export function fixtureSessions(temp, transport) {
  const runtime = new URL("../dist/plugin.js", import.meta.url);
  const code = readFileSync(runtime, "utf8").replace(/from "(\.\/[^"]+)"/g,
    (_, path) => `from "${new URL(path, runtime).href}"`)
    .replace('join(INSTALL_BASE_DIR, "templates")', 'join(STATE_DIR, "templates")');
  const fixture = join(temp, "workflow.mjs");
  writeFileSync(fixture, code + `
    export function attachFixture(transport) {
      initializeBackendSelection = async () => {};
      resolveRpaProfileTarget = resolveRpaExecutionBinding = async () => ({ profileId: "fixture", hostId: "host" });
      queueBestEffortTask = () => {};
      toolRequest = transport;
    }
  `);
  return async function session(id) {
    process.env.REAL_BROWSER_MCP_SESSION_ID = id;
    const mod = await import(pathToFileURL(fixture).href + "?" + id);
    mod.attachFixture(transport);
    const { tool } = await mod.default({});
    return async (name, args = {}) => {
      const raw = await tool[name].execute(args, {});
      try { return JSON.parse(raw); } catch { return raw; }
    };
  }
}
