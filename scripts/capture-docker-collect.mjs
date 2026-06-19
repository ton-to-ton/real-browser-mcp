#!/usr/bin/env node

import { spawnSync } from "child_process";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const COMPOSE_FILE = resolve(PACKAGE_ROOT, "docker/chromium-cdp/compose.yml");
const COMPOSE_SERVICE = "chromium-cdp";
const UP_SCRIPT = resolve(PACKAGE_ROOT, "scripts/capture-docker-up.mjs");
const COLLECT_SCRIPT = "/workspace/scripts/browser-snapshot-collector-cdp.mjs";
const DEFAULT_CDP_PORT = Number(process.env.CDP_PORT || 9222);

function hasArg(args, name) {
  return args.some((entry, index) => entry === name || entry.startsWith(`${name}=`) || (entry.startsWith("--") && args[index - 1] === name));
}

function runCommand(command, args) {
  const result = spawnSync(command, args, {
    cwd: PACKAGE_ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

function main() {
  const args = process.argv.slice(2);
  const collectArgs = hasArg(args, "--cdp-url") ? [...args] : ["--cdp-url", `http://127.0.0.1:${DEFAULT_CDP_PORT}`, ...args];
  runCommand(process.execPath, [UP_SCRIPT, "--allow-host-unreachable"]);
  runCommand("docker", ["compose", "-f", COMPOSE_FILE, "exec", "-T", COMPOSE_SERVICE, "node", COLLECT_SCRIPT, ...collectArgs]);
}

main();
