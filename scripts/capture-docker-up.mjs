#!/usr/bin/env node

import { createHash } from "crypto";
import { existsSync, openSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join, resolve } from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const COMPOSE_FILE = resolve(PACKAGE_ROOT, "docker/chromium-cdp/compose.yml");
const COMPOSE_SERVICE = "chromium-cdp";
const DEFAULT_PORT = Number(process.env.CDP_PORT || 9222);
const READY_TIMEOUT_MS = Number(process.env.CDP_READY_TIMEOUT_MS || 45000);
const READY_POLL_MS = Number(process.env.CDP_READY_POLL_MS || 1000);
const READY_URL = process.env.CDP_READY_URL || `http://127.0.0.1:${DEFAULT_PORT}/json/version`;
const RELAY_SCRIPT = resolve(PACKAGE_ROOT, "scripts/cdp-host-relay.mjs");
const ALLOW_HOST_UNREACHABLE = process.argv.includes("--allow-host-unreachable");
const RELAY_NAMESPACE = `${COMPOSE_FILE}\n${String(process.env.COMPOSE_PROJECT_NAME || "")}`;
const RELAY_KEY = createHash("sha1").update(RELAY_NAMESPACE).digest("hex").slice(0, 12);
const RELAY_STATE_PATH = join(tmpdir(), `real-browser-mcp-cdp-relay-${RELAY_KEY}-${DEFAULT_PORT}.json`);
const RELAY_LATEST_STATE_PATH = join(tmpdir(), `real-browser-mcp-cdp-relay-${RELAY_KEY}.json`);
const RELAY_LOG_PATH = join(tmpdir(), `real-browser-mcp-cdp-relay-${RELAY_KEY}-${DEFAULT_PORT}.log`);
const FORCE_RECREATE = /^(1|true|yes|on)$/i.test(String(process.env.CDP_FORCE_RECREATE || "").trim());

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    stdio: "pipe",
  });
  if (!allowFailure && result.status !== 0) {
    const message = [result.stdout, result.stderr].filter(Boolean).join("");
    throw new Error(message || `${command} ${args.join(" ")} failed with exit code ${result.status ?? "unknown"}`);
  }
  return result;
}

function readTail(path, maxChars = 4000) {
  if (!existsSync(path)) return "";
  try {
    const value = readFileSync(path, "utf8");
    return value.length > maxChars ? value.slice(-maxChars) : value;
  } catch {
    return "";
  }
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchJson(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, cache: "no-store" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function extractVersionSummary(payload) {
  return {
    browser: payload?.Browser || null,
    protocolVersion: payload?.["Protocol-Version"] || null,
    webSocketDebuggerUrl: payload?.webSocketDebuggerUrl || null,
  };
}

function versionMatches(expected, actual) {
  const left = extractVersionSummary(expected);
  const right = extractVersionSummary(actual);
  return (
    left.browser === right.browser &&
    left.protocolVersion === right.protocolVersion &&
    left.webSocketDebuggerUrl === right.webSocketDebuggerUrl
  );
}

function probeInternalCdp() {
  const probe = run(
    "docker",
    [
      "compose",
      "-f",
      COMPOSE_FILE,
      "exec",
      "-T",
      COMPOSE_SERVICE,
      "python3",
      "-c",
      "import json, os, urllib.request; port=os.environ.get('CDP_PORT', '9222'); print(json.dumps(json.load(urllib.request.urlopen(f'http://127.0.0.1:{port}/json/version', timeout=2))))",
    ],
    { allowFailure: true }
  );
  if (probe.status !== 0) {
    throw new Error((probe.stderr || probe.stdout || "internal CDP probe failed").trim());
  }
  return JSON.parse(probe.stdout);
}

function printSection(title, content) {
  if (!content || !String(content).trim()) return;
  process.stderr.write(`\n[${title}]\n${String(content).trimEnd()}\n`);
}

function printComposeDiagnostics() {
  const ps = run("docker", ["compose", "-f", COMPOSE_FILE, "ps"], { allowFailure: true });
  const logs = run("docker", ["compose", "-f", COMPOSE_FILE, "logs", "--tail=200", "chromium-cdp"], { allowFailure: true });
  printSection("compose ps", ps.stdout || ps.stderr);
  printSection("compose logs", logs.stdout || logs.stderr);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readRelayState() {
  if (!existsSync(RELAY_STATE_PATH)) return null;
  try {
    const state = JSON.parse(readFileSync(RELAY_STATE_PATH, "utf8"));
    if (Number.isFinite(Number(state?.pid)) && processAlive(Number(state.pid))) {
      return state;
    }
  } catch {}
  rmSync(RELAY_STATE_PATH, { force: true });
  return null;
}

async function ensureLocalRelay() {
  const existing = readRelayState();
  if (existing) return existing;

  const outFd = openSync(RELAY_LOG_PATH, "a");
  const child = spawn(
    process.execPath,
    [
      RELAY_SCRIPT,
      "--compose-file",
      COMPOSE_FILE,
      "--service",
      COMPOSE_SERVICE,
      "--listen-host",
      "127.0.0.1",
      "--listen-port",
      String(DEFAULT_PORT),
      "--target-port",
      String(DEFAULT_PORT),
    ],
    {
      cwd: PACKAGE_ROOT,
      detached: true,
      env: process.env,
      stdio: ["ignore", outFd, outFd],
    }
  );
  child.unref();

  const state = {
    pid: child.pid,
    port: DEFAULT_PORT,
    logPath: RELAY_LOG_PATH,
    statePath: RELAY_STATE_PATH,
    startedAt: new Date().toISOString(),
  };

  const startupError = await new Promise((resolvePromise) => {
    let settled = false;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      resolvePromise(value);
    };
    const onError = (error) => settle(error instanceof Error ? error : new Error(String(error)));
    const onExit = (code, signal) => settle(new Error(`relay exited before startup completed (code=${code ?? "null"} signal=${signal ?? "none"})`));
    const timer = setTimeout(() => settle(null), 750);
    child.once("error", onError);
    child.once("exit", onExit);
  });
  if (startupError) {
    const tail = readTail(RELAY_LOG_PATH).trim();
    throw new Error(tail ? `${startupError.message}\n${tail}` : startupError.message);
  }

  writeFileSync(RELAY_STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
  writeFileSync(RELAY_LATEST_STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
  return state;
}

async function waitForHostReady(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      return await fetchJson(READY_URL, 1500);
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  throw lastError || new Error(`Timed out waiting for host CDP endpoint at ${READY_URL}`);
}

async function waitForCdpReady() {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  let lastError = null;
  let attempt = 0;
  let restartingAttempts = 0;
  let printedEarlyDiagnostics = false;
  while (Date.now() < deadline) {
    attempt += 1;
    try {
      return probeInternalCdp();
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (/is restarting, wait until the container is running/i.test(message)) {
        restartingAttempts += 1;
        if (restartingAttempts >= 3 && !printedEarlyDiagnostics) {
          printedEarlyDiagnostics = true;
          printComposeDiagnostics();
          throw new Error("Container keeps restarting; inspect the compose logs above.");
        }
      } else {
        restartingAttempts = 0;
      }
      const remainingMs = Math.max(0, deadline - Date.now());
      process.stderr.write(
        `[capture:docker:up] waiting for internal CDP endpoint (attempt ${attempt}, ${Math.ceil(remainingMs / 1000)}s left): ${
          message
        }\n`
      );
      await sleep(READY_POLL_MS);
    }
  }
  throw lastError || new Error(`Timed out waiting for ${READY_URL}`);
}

async function main() {
  process.stderr.write(`[capture:docker:up] compose up: ${COMPOSE_FILE}\n`);
  try {
    const upArgs = ["compose", "-f", COMPOSE_FILE, "up", "-d"];
    if (FORCE_RECREATE) upArgs.push("--force-recreate");
    run("docker", upArgs);
  } catch (error) {
    printComposeDiagnostics();
    throw error;
  }
  process.stderr.write(`[capture:docker:up] waiting for internal CDP endpoint in ${COMPOSE_SERVICE}\n`);

  try {
    const version = await waitForCdpReady();
    let hostReachable = false;
    try {
      const hostVersion = await fetchJson(READY_URL, 1500);
      if (versionMatches(version, hostVersion)) {
        hostReachable = true;
      } else {
        process.stderr.write(
          `[capture:docker:up] existing host endpoint at ${READY_URL} does not match the container CDP instance; trying local relay instead.\n`
        );
        throw new Error("host endpoint mismatch");
      }
    } catch {
      try {
        const relay = await ensureLocalRelay();
        process.stderr.write(`[capture:docker:up] host CDP endpoint is not reachable yet at ${READY_URL}; starting local relay (${relay.logPath}).\n`);
        try {
          const hostVersion = await waitForHostReady(5000);
          if (!versionMatches(version, hostVersion)) {
            throw new Error("host endpoint mismatch after relay startup");
          }
          hostReachable = true;
        } catch (error) {
          if (!ALLOW_HOST_UNREACHABLE) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(
              `Host CDP endpoint is still not reachable at ${READY_URL}. relayLog=${relay.logPath} detail=${detail}`
            );
          }
          process.stderr.write(
            `[capture:docker:up] host CDP endpoint is still not reachable at ${READY_URL}; one-shot Docker capture still works because collection runs inside the container.\n`
          );
        }
      } catch (relayError) {
        if (!ALLOW_HOST_UNREACHABLE) {
          throw relayError;
        }
        process.stderr.write(
          `[capture:docker:up] local relay could not start for ${READY_URL}; one-shot Docker capture still works because collection runs inside the container. detail=${
            relayError instanceof Error ? relayError.message : String(relayError)
          }\n`
        );
      }
    }
    process.stdout.write(
      JSON.stringify(
        {
          ready: true,
          cdpUrl: READY_URL.replace(/\/json\/version$/, ""),
          hostReachable,
          webSocketDebuggerUrl: version.webSocketDebuggerUrl || null,
          browser: version.Browser || null,
          protocolVersion: version["Protocol-Version"] || null,
        },
        null,
        2
      ) + "\n"
    );
  } catch (error) {
    printComposeDiagnostics();
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`[capture:docker:up] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
