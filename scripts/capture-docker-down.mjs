#!/usr/bin/env node

import { createHash } from "crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "fs";
import { spawnSync } from "child_process";
import { dirname, join, resolve } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const COMPOSE_FILE = resolve(PACKAGE_ROOT, "docker/chromium-cdp/compose.yml");
const REQUESTED_PORT = String(process.env.CDP_PORT || "").trim();
const DEFAULT_PORT = "9222";
const RELAY_NAMESPACE = `${COMPOSE_FILE}\n${String(process.env.COMPOSE_PROJECT_NAME || "")}`;
const RELAY_KEY = createHash("sha1").update(RELAY_NAMESPACE).digest("hex").slice(0, 12);
const RELAY_LATEST_STATE_PATH = join(tmpdir(), `real-browser-mcp-cdp-relay-${RELAY_KEY}.json`);

function relayStatePathForPort(port) {
  return join(tmpdir(), `real-browser-mcp-cdp-relay-${RELAY_KEY}-${port}.json`);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function cleanupRelay() {
  const candidates = [];
  for (const entry of readdirSync(tmpdir())) {
    if (!entry.startsWith(`real-browser-mcp-cdp-relay-${RELAY_KEY}-`) || !entry.endsWith(".json")) continue;
    candidates.push(join(tmpdir(), entry));
  }
  if (REQUESTED_PORT) candidates.push(relayStatePathForPort(REQUESTED_PORT));
  if (existsSync(RELAY_LATEST_STATE_PATH)) candidates.push(RELAY_LATEST_STATE_PATH);
  if (!candidates.length) candidates.push(relayStatePathForPort(DEFAULT_PORT));

  const visited = new Set();
  for (const candidate of candidates) {
    if (!candidate || visited.has(candidate)) continue;
    visited.add(candidate);

    const state = readJsonIfExists(candidate);
    const relayStatePath =
      typeof state?.statePath === "string" && state.statePath.trim() ? state.statePath : typeof state?.port === "number" || typeof state?.port === "string" ? relayStatePathForPort(String(state.port)) : candidate;
    const relayState = readJsonIfExists(relayStatePath) || state;

    const pid = Number(relayState?.pid);
    if (Number.isFinite(pid) && processAlive(pid)) {
      process.kill(pid, "SIGTERM");
    }

    rmSync(relayStatePath, { force: true });
    if (candidate !== relayStatePath) {
      rmSync(candidate, { force: true });
    }
  }
}

cleanupRelay();

const result = spawnSync("docker", ["compose", "-f", COMPOSE_FILE, "down"], {
  cwd: PACKAGE_ROOT,
  stdio: "inherit",
  encoding: "utf8",
});

process.exit(result.status ?? 1);
