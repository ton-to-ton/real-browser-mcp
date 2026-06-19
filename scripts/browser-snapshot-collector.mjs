#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { spawn, spawnSync } from "child_process";
import { userInfo } from "os";
import { dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
  buildHyperliquidTradeUrl,
  buildHyperliquidTradeUrlAlternates,
  normalizeHyperliquidSymbol,
  resolveHyperliquidTradeTarget,
} from "./hyperliquid-route-targets.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const CLI_PATH = join(PACKAGE_ROOT, "bin", "cli.js");
const COLLECTOR_VERSION = 1;
const DEFAULT_BACKEND = "native";
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_FIND_TAB_TIMEOUT_MS = 10000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 15000;
const DEFAULT_RUNTIME_EVENT_TIMEOUT_MS = 2000;
const DEFAULT_OVERALL_TIMEOUT_MS = 90000;
const HARD_OVERALL_TIMEOUT_MS = 120000;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 350;
const DEFAULT_TAB_STABILIZE_MS = 300;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class CollectorError extends Error {
  constructor(stage, message, { cause = null, retryable = false, details = null } = {}) {
    super(message);
    this.name = "CollectorError";
    this.stage = stage;
    this.retryable = retryable;
    this.details = details;
    if (cause) this.cause = cause;
  }
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      args._.push(value);
      continue;
    }
    const eqIndex = value.indexOf("=");
    if (eqIndex !== -1) {
      args[value.slice(2, eqIndex)] = value.slice(eqIndex + 1);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
      continue;
    }
    args[key] = true;
  }
  return args;
}

function showUsage() {
  console.log(`Usage:
  node scripts/browser-snapshot-collector.mjs --config examples/hyperliquid-snapshot-config.json

Optional overrides:
  --tab-id <number>
  --url-includes <text>
  --title-includes <text>
  --out-dir <path>
  --symbol <text>
  --label <text>
  --signal-context <text>
  --notes <text>
  --event-json '{"eventId":"..."}'
  --event-file path/to/event.json
  --event-command 'node scripts/mock-runtime-event.mjs --symbol HYPE/USDC'
  --count <number>
  --interval-ms <number>
  --backend <native|agent|auto>
  --runtime-target <local|windows>
  --verbose
  --full-page
`);
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function asNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function asBoolean(value, fallback = false) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  return fallback;
}

function slugify(value, fallback = "capture") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function formatTimestamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z").replace("T", "-");
}

function uniqueSuffix() {
  return `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function resolvePathMaybeRelative(filePath) {
  if (!filePath) return null;
  return isAbsolute(filePath) ? filePath : resolve(PACKAGE_ROOT, filePath);
}

function toErrorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function stageError(stage, error, { retryable = false, details = null } = {}) {
  if (error instanceof CollectorError) {
    if (!error.stage) error.stage = stage;
    if (details && !error.details) error.details = details;
    if (retryable && !error.retryable) error.retryable = true;
    return error;
  }
  return new CollectorError(stage, toErrorMessage(error), { cause: error, retryable, details });
}

function createLogger(verbose) {
  function write(level, message, details) {
    const suffix = details ? ` ${typeof details === "string" ? details : JSON.stringify(details)}` : "";
    process.stderr.write(`[collector:${level}] ${message}${suffix}\n`);
  }
  return {
    info(message, details) {
      write("info", message, details);
    },
    verbose(message, details) {
      if (verbose) write("verbose", message, details);
    },
  };
}

function remainingMs(deadlineMs) {
  return Math.max(0, deadlineMs - Date.now());
}

function boundedTimeout(deadlineMs, desiredMs, floorMs = 250) {
  const remaining = remainingMs(deadlineMs);
  if (remaining <= 0) {
    throw new Error("Collector timed out before the next stage could start.");
  }
  return Math.max(floorMs, Math.min(desiredMs, remaining));
}

function sleepWithDeadline(ms, deadlineMs) {
  const waitMs = Math.max(0, Math.min(ms, remainingMs(deadlineMs)));
  if (waitMs <= 0) return Promise.resolve();
  return sleep(waitMs);
}

function callTool(toolName, args = {}, options = {}) {
  const commandArgs = [CLI_PATH, "tool", toolName, "--json"];
  if (options.backend) {
    commandArgs.push("--backend", String(options.backend));
  }
  if (options.runtimeTarget) {
    commandArgs.push("--runtime-target", String(options.runtimeTarget));
  }
  commandArgs.push("--args", JSON.stringify(args));
  const result = spawnSync(process.execPath, commandArgs, {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: Number.isFinite(options.timeoutMs) ? Math.max(1, Math.round(options.timeoutMs)) : undefined,
  });
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(`Tool ${toolName} timed out after ${options.timeoutMs}ms`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    throw new Error(`Tool ${toolName} failed: ${stderr || stdout || `exit ${result.status}`}`);
  }
  const stdout = String(result.stdout || "").trim();
  if (!stdout) return null;
  return JSON.parse(stdout);
}

function mergeConfig(baseConfig, fileConfig) {
  return {
    outputDir: fileConfig.outputDir ?? baseConfig.outputDir,
    backend: fileConfig.backend ?? baseConfig.backend,
    runtimeTarget: fileConfig.runtimeTarget ?? baseConfig.runtimeTarget,
    target: {
      ...baseConfig.target,
      ...(fileConfig.target || {}),
    },
    capture: {
      ...baseConfig.capture,
      ...(fileConfig.capture || {}),
    },
    metadata: {
      ...baseConfig.metadata,
      ...(fileConfig.metadata || {}),
    },
    runtime: {
      ...baseConfig.runtime,
      ...(fileConfig.runtime || {}),
    },
    runtimeEvent: fileConfig.runtimeEvent ?? baseConfig.runtimeEvent,
    selectors: Array.isArray(fileConfig.selectors) ? fileConfig.selectors : baseConfig.selectors,
  };
}

function applyArgOverrides(config, args) {
  const next = mergeConfig(config, {});

  if (args["out-dir"]) next.outputDir = args["out-dir"];
  if (args.backend) next.backend = args.backend;
  if (args["runtime-target"]) next.runtimeTarget = args["runtime-target"];
  if (args["tab-id"]) next.target.tabId = asNumber(args["tab-id"], null);
  if (args["url-includes"]) next.target.urlIncludes = args["url-includes"];
  if (args["title-includes"]) next.target.titleIncludes = args["title-includes"];
  if (args.symbol) {
    const resolvedTarget = resolveHyperliquidTradeTarget(args.symbol);
    next.metadata.symbol = normalizeHyperliquidSymbol(args.symbol);
    if (!args["title-includes"]) next.target.titleIncludes = resolvedTarget.titleIncludes || String(args.symbol);
    if (!args["url-includes"] && String(next.target.urlIncludes || "").includes("app.hyperliquid.xyz/trade")) {
      next.target.openUrl = resolvedTarget.openUrl;
      next.target.openUrlAlternates = resolvedTarget.openUrlAlternates;
    }
  }
  if (args.label) next.metadata.label = args.label;
  if (args["signal-context"]) next.metadata.signalContext = args["signal-context"];
  if (args.notes) next.metadata.notes = args.notes;
  if (args.count) next.capture.count = asNumber(args.count, next.capture.count);
  if (args["interval-ms"]) next.capture.intervalMs = asNumber(args["interval-ms"], next.capture.intervalMs);
  if (args["full-page"] !== undefined) next.capture.fullPage = asBoolean(args["full-page"], true);
  if (args["event-json"]) next.runtimeEvent = JSON.parse(args["event-json"]);
  if (args["event-file"]) next.runtimeEvent = readJsonFile(resolvePathMaybeRelative(args["event-file"]));
  if (args["event-command"]) {
    next.runtimeEvent = mergeRuntimeEventResolverConfig(next.runtimeEvent, {
      command: args["event-command"],
    });
  }
  if (args.verbose !== undefined) next.runtime.verbose = asBoolean(args.verbose, true);

  return next;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isRuntimeEventResolverConfig(value) {
  return isPlainObject(value) && ("file" in value || "command" in value || "static" in value || "allowMissing" in value || "timeoutMs" in value);
}

function extractRuntimeEventStaticFields(value) {
  if (!isPlainObject(value)) return null;
  const reserved = new Set(["file", "command", "commandCwd", "allowMissing", "timeoutMs", "static"]);
  const output = {};
  for (const [key, entry] of Object.entries(value)) {
    if (reserved.has(key)) continue;
    output[key] = entry;
  }
  return Object.keys(output).length ? output : null;
}

function mergeRuntimeEventResolverConfig(existing, patch) {
  const base = isRuntimeEventResolverConfig(existing)
    ? { ...existing }
    : existing == null
      ? {}
      : { static: existing };

  const merged = {
    ...base,
    ...patch,
  };

  if (isPlainObject(base.static) && isPlainObject(patch.static)) {
    merged.static = { ...base.static, ...patch.static };
  }

  return merged;
}

function runJsonCommand(commandSpec, { cwd, timeoutMs } = {}) {
  if (!commandSpec) return null;

  if (Array.isArray(commandSpec)) {
    if (!commandSpec.length) return null;
    const result = spawnSync(commandSpec[0], commandSpec.slice(1), {
      cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
    });
    if (result.error) {
      if (result.error.code === "ETIMEDOUT") {
        throw new Error(`command timed out after ${timeoutMs}ms`);
      }
      throw result.error;
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr || "").trim();
      const stdout = String(result.stdout || "").trim();
      throw new Error(stderr || stdout || `command failed with exit ${result.status}`);
    }
    return JSON.parse(String(result.stdout || "null").trim() || "null");
  }

  const result = spawnSync(String(commandSpec), {
    cwd,
    encoding: "utf8",
    shell: true,
    maxBuffer: 10 * 1024 * 1024,
    timeout: Number.isFinite(timeoutMs) ? timeoutMs : undefined,
  });
  if (result.error) {
    if (result.error.code === "ETIMEDOUT") {
      throw new Error(`command timed out after ${timeoutMs}ms`);
    }
    throw result.error;
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr || "").trim();
    const stdout = String(result.stdout || "").trim();
    throw new Error(stderr || stdout || `command failed with exit ${result.status}`);
  }
  return JSON.parse(String(result.stdout || "null").trim() || "null");
}

function resolveRuntimeEvent(runtimeEventConfig, captureContext) {
  if (runtimeEventConfig == null) return null;
  if (!isRuntimeEventResolverConfig(runtimeEventConfig)) return runtimeEventConfig;

  const allowMissing = runtimeEventConfig.allowMissing === true;
  const output = {};
  const staticFields = isPlainObject(runtimeEventConfig.static)
    ? runtimeEventConfig.static
    : extractRuntimeEventStaticFields(runtimeEventConfig);
  if (staticFields) Object.assign(output, staticFields);

  if (runtimeEventConfig.file) {
    const eventFilePath = resolvePathMaybeRelative(runtimeEventConfig.file);
    if (!existsSync(eventFilePath)) {
      if (!allowMissing) {
        throw new Error(`Runtime event file not found: ${eventFilePath}`);
      }
    } else {
      Object.assign(output, readJsonFile(eventFilePath));
    }
  }

  if (runtimeEventConfig.command) {
    const commandCwd = runtimeEventConfig.commandCwd ? resolvePathMaybeRelative(runtimeEventConfig.commandCwd) : PACKAGE_ROOT;
    try {
      const resolved = runJsonCommand(runtimeEventConfig.command, {
        cwd: commandCwd,
        timeoutMs: asNumber(runtimeEventConfig.timeoutMs, captureContext.defaultTimeoutMs),
      });
      if (isPlainObject(resolved)) {
        Object.assign(output, resolved);
      } else if (resolved != null) {
        output.value = resolved;
      }
    } catch (error) {
      if (!allowMissing) throw error;
      output.runtimeEventError = String(error instanceof Error ? error.message : error);
    }
  }

  output.captureContext = {
    captureIndex: captureContext.captureIndex,
    captureCount: captureContext.captureCount,
    capturedAt: captureContext.capturedAt,
    tabId: captureContext.tabId,
  };

  return Object.keys(output).length ? output : null;
}

function compileRegex(value) {
  if (!value) return null;
  return new RegExp(value, "i");
}

function pickTab(tabs, target) {
  const wantedTabId = Number.isFinite(target.tabId) ? Number(target.tabId) : null;
  if (wantedTabId != null) {
    const exact = tabs.find((tab) => Number(tab?.id) === wantedTabId);
    if (!exact) {
      throw new Error(`Could not find tabId ${wantedTabId}.`);
    }
    return exact;
  }

  const urlRegex = compileRegex(target.urlRegex);
  const titleRegex = compileRegex(target.titleRegex);
  const hasMatcher = Boolean(target.urlIncludes || target.titleIncludes || urlRegex || titleRegex);

  const matches = tabs.filter((tab) => {
    const url = String(tab?.url || "");
    const title = String(tab?.title || "");
    if (target.urlIncludes && !url.includes(target.urlIncludes)) return false;
    if (target.titleIncludes && !title.includes(target.titleIncludes)) return false;
    if (urlRegex && !urlRegex.test(url)) return false;
    if (titleRegex && !titleRegex.test(title)) return false;
    return true;
  });

  if (!hasMatcher) {
    return tabs.find((tab) => tab?.active) || tabs[0] || null;
  }

  if (!matches.length) {
    const fallbackUrls = [target.openUrl, ...(Array.isArray(target.openUrlAlternates) ? target.openUrlAlternates : [])]
      .filter(Boolean)
      .map((value) => String(value));
    if (fallbackUrls.length) {
      const fallbackMatches = tabs.filter((tab) => fallbackUrls.some((url) => String(tab?.url || "").startsWith(url)));
      if (fallbackMatches.length) {
        return fallbackMatches.find((tab) => tab?.active) || fallbackMatches[0];
      }
    }
    throw new Error("No browser tab matched the configured title/url filters.");
  }

  return matches.find((tab) => tab?.active) || matches[0];
}

function ensureDir(filePath) {
  mkdirSync(filePath, { recursive: true });
}

function removeDirIfExists(filePath) {
  if (existsSync(filePath)) {
    rmSync(filePath, { recursive: true, force: true });
  }
}

function writeJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function writeDataUrlPng(filePath, dataUrl) {
  const match = /^data:image\/png;base64,(.+)$/s.exec(typeof dataUrl === "string" ? dataUrl : "");
  if (!match) {
    throw new Error("Expected browser_screenshot to return a PNG data URL");
  }
  writeFileSync(filePath, Buffer.from(match[1], "base64"));
}

function assertPngArtifact(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`PNG artifact was not written: ${filePath}`);
  }
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size < PNG_SIGNATURE.length) {
    throw new Error(`PNG artifact is incomplete: ${filePath}`);
  }
  const header = readFileSync(filePath).subarray(0, PNG_SIGNATURE.length);
  if (!header.equals(PNG_SIGNATURE)) {
    throw new Error(`PNG artifact signature is invalid: ${filePath}`);
  }
}

function unwrapQueryResult(value) {
  if (value && typeof value === "object" && "ok" in value && "value" in value) {
    return value.value;
  }
  return value;
}

function summarizeStatus(status) {
  if (!status || typeof status !== "object") return null;
  return {
    backend: status.backend,
    backendRuntime: status.backendRuntime,
    backendPreference: status.backendPreference,
    selectionReason: status.selectionReason,
    hostConnected: status.hostConnected,
    nativeReady: status.nativeReady,
    foregroundNativeReady: status.foregroundNativeReady,
    rpaExecutionReady: status.rpaExecutionReady,
    activeSession: status.activeSession,
    permissions: status.permissions,
  };
}

function inferTargetOpenUrl(config) {
  const explicit = config?.target?.openUrl;
  if (explicit) return explicit;

  const symbol = typeof config?.metadata?.symbol === "string" ? config.metadata.symbol.trim() : "";
  const urlIncludes = typeof config?.target?.urlIncludes === "string" ? config.target.urlIncludes.trim() : "";
  if (symbol && urlIncludes.includes("app.hyperliquid.xyz/trade")) {
    return buildHyperliquidTradeUrl(symbol);
  }

  return null;
}

function inferTargetOpenUrlAlternates(config) {
  const symbol = typeof config?.metadata?.symbol === "string" ? config.metadata.symbol.trim() : "";
  const urlIncludes = typeof config?.target?.urlIncludes === "string" ? config.target.urlIncludes.trim() : "";
  if (!symbol || !urlIncludes.includes("app.hyperliquid.xyz/trade")) return [];

  return buildHyperliquidTradeUrlAlternates(symbol);
}

function parsePsEnvLine(line) {
  const output = {};
  for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"]) {
    const match = new RegExp(`(?:^|\\s)${key}=([^ ]+)`).exec(line);
    if (match) output[key] = match[1];
  }
  return output;
}

function detectDesktopLaunchEnv() {
  const username = userInfo().username;
  const result = spawnSync("ps", ["eww", "-u", username, "-o", "args="], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
  });
  if (result.status !== 0) return null;

  const lines = String(result.stdout || "").split(/\r?\n/).filter(Boolean);
  const preferred = [
    "gnome-session-binary",
    "gnome-shell",
    "XDG_SESSION_TYPE=x11",
    "DISPLAY=:",
  ];
  for (const marker of preferred) {
    const line = lines.find((entry) => entry.includes(marker) && entry.includes("DISPLAY="));
    if (!line) continue;
    const env = parsePsEnvLine(line);
    if (env.DISPLAY) return env;
  }
  return null;
}

function resolveBrowserLaunchCommand() {
  for (const candidate of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"]) {
    const result = spawnSync("which", [candidate], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024,
    });
    const resolved = String(result.stdout || "").trim();
    if (result.status === 0 && resolved) return resolved;
  }
  return null;
}

function launchBrowserWindow(url, logger) {
  const browserPath = resolveBrowserLaunchCommand();
  if (!browserPath) {
    throw new Error("Could not locate a Chrome-compatible browser binary for fallback launch.");
  }

  const desktopEnv = detectDesktopLaunchEnv();
  if (!desktopEnv?.DISPLAY) {
    throw new Error("Could not determine a desktop DISPLAY for fallback browser launch.");
  }

  const env = {
    ...process.env,
    ...desktopEnv,
  };
  const child = spawn(browserPath, [url], {
    cwd: process.env.HOME || PACKAGE_ROOT,
    env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  logger.info("launched browser window", { browserPath, url, display: desktopEnv.DISPLAY });
}

function describeTarget(target) {
  return {
    tabId: Number.isFinite(target?.tabId) ? Number(target.tabId) : null,
    urlIncludes: target?.urlIncludes || null,
    titleIncludes: target?.titleIncludes || null,
    urlRegex: target?.urlRegex || null,
    titleRegex: target?.titleRegex || null,
    openUrl: target?.openUrl || null,
    openUrlAlternates: Array.isArray(target?.openUrlAlternates) ? target.openUrlAlternates : [],
  };
}

function summarizeTab(tab) {
  if (!tab || typeof tab !== "object") return null;
  return {
    id: Number.isFinite(tab.id) ? Number(tab.id) : null,
    windowId: Number.isFinite(tab.windowId) ? Number(tab.windowId) : null,
    active: !!tab.active,
    title: tab.title || "",
    url: tab.url || "",
  };
}

function summarizeTabsForError(tabs, limit = 6) {
  return (Array.isArray(tabs) ? tabs : []).slice(0, limit).map(summarizeTab);
}

async function withRetries({ stage, attempts, delayMs, deadlineMs, logger, operation, isRetryable }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (remainingMs(deadlineMs) <= 0) {
      throw lastError || new CollectorError(stage, `${stage} timed out.`);
    }
    try {
      return await operation(attempt);
    } catch (error) {
      const wrapped = stageError(stage, error, { retryable: true });
      lastError = wrapped;
      const shouldRetry = attempt < attempts && remainingMs(deadlineMs) > 0 && (typeof isRetryable === "function" ? isRetryable(wrapped) : wrapped.retryable !== false);
      logger.verbose(`${stage} attempt ${attempt}/${attempts} failed`, { message: wrapped.message, retryable: shouldRetry });
      if (!shouldRetry) {
        throw wrapped;
      }
      await sleepWithDeadline(delayMs * attempt, deadlineMs);
    }
  }
  throw lastError || new CollectorError(stage, `${stage} failed.`);
}

function computeOverallTimeoutMs(captureCount, intervalMs, runtime) {
  const requested = asNumber(runtime?.overallTimeoutMs, DEFAULT_OVERALL_TIMEOUT_MS + Math.max(0, captureCount - 1) * Math.min(intervalMs, 2000));
  const hardLimit = Math.max(1000, asNumber(runtime?.hardTimeoutMs, HARD_OVERALL_TIMEOUT_MS));
  return Math.max(5000, Math.min(hardLimit, requested, HARD_OVERALL_TIMEOUT_MS));
}

async function ensureBrowserReady({ backend, runtimeTarget, runtime, deadlineMs, logger }) {
  const attempts = Math.max(1, asNumber(runtime.maxAttempts, DEFAULT_MAX_ATTEMPTS));
  const delayMs = Math.max(100, asNumber(runtime.retryDelayMs, DEFAULT_RETRY_DELAY_MS));
  return await withRetries({
    stage: "connect_browser",
    attempts,
    delayMs,
    deadlineMs,
    logger,
    operation: async (attempt) => {
      const timeoutMs = boundedTimeout(deadlineMs, asNumber(runtime.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS));
      const status = callTool("browser_status", {}, { backend, runtimeTarget, timeoutMs });
      logger.info(`browser attach attempt ${attempt}/${attempts}`, summarizeStatus(status));
      if (!status || typeof status !== "object") {
        throw new CollectorError("connect_browser", "browser_status returned no status payload.", { retryable: true });
      }
      if (status.backendKind === "agent" || status.backendRuntime === "agent-browser") {
        if (status.connected !== true && status.agentAvailable !== true) {
          throw new CollectorError("connect_browser", `Agent browser is not connected (${status.statusSummary || "agent_unavailable"}).`, {
            retryable: true,
          });
        }
        return status;
      }
      if (!status.hostConnected) {
        throw new CollectorError("connect_browser", `Chrome extension host is not connected (${status.statusSummary || "host_disconnected"}).`, { retryable: true });
      }
      if (status.nativeReady !== true) {
        throw new CollectorError("connect_browser", `No connected regular Chrome profile is ready yet (${status.statusSummary || "native_not_ready"}).`, { retryable: true });
      }
      return status;
    },
  });
}

async function findTargetTab({ backend, runtimeTarget, target, runtime, deadlineMs, logger }) {
  const attempts = Math.max(1, asNumber(runtime.maxAttempts, DEFAULT_MAX_ATTEMPTS));
  const delayMs = Math.max(100, asNumber(runtime.retryDelayMs, DEFAULT_RETRY_DELAY_MS));
  let openedFallback = false;
  let shellLaunchedFallback = false;
  logger.info("tab search criteria", describeTarget(target));
  return await withRetries({
    stage: "find_tab",
    attempts,
    delayMs,
    deadlineMs,
    logger,
    operation: async () => {
      const timeoutMs = boundedTimeout(deadlineMs, asNumber(runtime.findTabTimeoutMs, DEFAULT_FIND_TAB_TIMEOUT_MS));
      const tabs = callTool("browser_get_tabs", {}, { backend, runtimeTarget, timeoutMs });
      if ((!Array.isArray(tabs) || !tabs.length) && !openedFallback && target?.openUrl) {
        openedFallback = true;
        logger.info("opening fallback tab", { url: target.openUrl, reason: "no_tabs" });
        try {
          callTool("browser_open_tab", { url: target.openUrl, active: true }, { backend, runtimeTarget, timeoutMs });
        } catch (error) {
          const message = toErrorMessage(error);
          if (/No current window/i.test(message) && !shellLaunchedFallback) {
            shellLaunchedFallback = true;
            launchBrowserWindow(target.openUrl, logger);
          } else {
            throw error;
          }
        }
        await sleepWithDeadline(Math.max(400, delayMs), deadlineMs);
        throw new CollectorError("find_tab", "No tabs were available yet; opened fallback target page.", { retryable: true });
      }
      if (!Array.isArray(tabs) || !tabs.length) {
        throw new CollectorError("find_tab", "browser_get_tabs returned no tabs.", { retryable: true });
      }
      try {
        const tab = pickTab(tabs, target);
        logger.info("using tab", summarizeTab(tab));
        return tab;
      } catch (error) {
        if (!openedFallback && target?.openUrl) {
          openedFallback = true;
          logger.info("opening fallback tab", { url: target.openUrl, reason: "no_match" });
          try {
            callTool("browser_open_tab", { url: target.openUrl, active: true }, { backend, runtimeTarget, timeoutMs });
          } catch (error) {
            const message = toErrorMessage(error);
            if (/No current window/i.test(message) && !shellLaunchedFallback) {
              shellLaunchedFallback = true;
              launchBrowserWindow(target.openUrl, logger);
            } else {
              throw error;
            }
          }
          await sleepWithDeadline(Math.max(200, delayMs), deadlineMs);
        }
        throw new CollectorError("find_tab", `${toErrorMessage(error)} candidates=${JSON.stringify(summarizeTabsForError(tabs))}`, {
          retryable: true,
          details: { target: describeTarget(target) },
        });
      }
    },
  });
}

async function stabilizeTab({ backend, runtimeTarget, tabId, runtime, deadlineMs, logger }) {
  const timeoutMs = boundedTimeout(deadlineMs, Math.max(1000, asNumber(runtime.findTabTimeoutMs, DEFAULT_FIND_TAB_TIMEOUT_MS)));
  await sleepWithDeadline(asNumber(runtime.tabStabilizeMs, DEFAULT_TAB_STABILIZE_MS), deadlineMs);
  const readyState = callTool(
    "browser_evaluate",
    {
      tabId,
      expression: "({ readyState: document.readyState, visibilityState: document.visibilityState, title: document.title, url: location.href })",
    },
    { backend, runtimeTarget, timeoutMs }
  );
  logger.verbose("tab stabilization state", readyState);
  await sleepWithDeadline(100, deadlineMs);
  return readyState;
}

async function captureScreenshot({ backend, runtimeTarget, tabId, screenshotPath, fullPage, runtime, deadlineMs, logger }) {
  const attempts = Math.max(1, asNumber(runtime.maxAttempts, DEFAULT_MAX_ATTEMPTS));
  const delayMs = Math.max(100, asNumber(runtime.retryDelayMs, DEFAULT_RETRY_DELAY_MS));
  return await withRetries({
    stage: "capture_screenshot",
    attempts,
    delayMs,
    deadlineMs,
    logger,
    operation: async () => {
      await stabilizeTab({ backend, runtimeTarget, tabId, runtime, deadlineMs, logger });
      const timeoutMs = boundedTimeout(deadlineMs, asNumber(runtime.captureTimeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS));
      logger.info("screenshot method", { method: "browser_screenshot:path", fullPage: !!fullPage });
      try {
        const result = callTool("browser_screenshot", { tabId, path: screenshotPath, fullPage: !!fullPage }, { backend, runtimeTarget, timeoutMs });
        assertPngArtifact(screenshotPath);
        return { method: "browser_screenshot:path", result };
      } catch (error) {
        logger.verbose("primary screenshot path failed", { message: toErrorMessage(error) });
        logger.info("screenshot method", { method: "browser_screenshot:data-url", fullPage: !!fullPage });
        const dataUrl = callTool("browser_screenshot", { tabId, fullPage: !!fullPage }, { backend, runtimeTarget, timeoutMs });
        writeDataUrlPng(screenshotPath, dataUrl);
        assertPngArtifact(screenshotPath);
        return { method: "browser_screenshot:data-url", result: { saved: screenshotPath } };
      }
    },
  });
}

function captureOptionalTool({ toolName, args, backend, runtimeTarget, timeoutMs, logger, description }) {
  try {
    return { ok: true, value: callTool(toolName, args, { backend, runtimeTarget, timeoutMs }) };
  } catch (error) {
    logger.verbose(`${description || toolName} skipped after failure`, { message: toErrorMessage(error) });
    return { ok: false, error: toErrorMessage(error) };
  }
}

function normalizeScreenshotRecord(screenshot, finalPath) {
  if (!screenshot || typeof screenshot !== "object") return screenshot;
  const normalized = {
    ...screenshot,
    result: screenshot.result && typeof screenshot.result === "object" ? { ...screenshot.result } : screenshot.result,
  };
  if (normalized.result && typeof normalized.result === "object") {
    if (typeof normalized.result.path === "string") normalized.result.path = finalPath;
    if (typeof normalized.result.filePath === "string") normalized.result.filePath = finalPath;
    if (typeof normalized.result.saved === "string") normalized.result.saved = finalPath;
  }
  return normalized;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    showUsage();
    return;
  }

  const defaults = {
    outputDir: "artifacts/snapshot-collector",
    backend: DEFAULT_BACKEND,
    runtimeTarget: null,
    target: {
      active: true,
      tabId: null,
      urlIncludes: null,
      titleIncludes: null,
      urlRegex: null,
      titleRegex: null,
      openUrl: null,
    },
    capture: {
      count: 1,
      intervalMs: 0,
      fullPage: false,
      includeSnapshot: true,
      includePageText: true,
      includeStatus: true,
    },
    metadata: {
      source: "browser-ui",
      label: "manual-capture",
      symbol: null,
      signalContext: null,
      notes: null,
    },
    runtime: {
      verbose: false,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      retryDelayMs: DEFAULT_RETRY_DELAY_MS,
      connectTimeoutMs: DEFAULT_CONNECT_TIMEOUT_MS,
      findTabTimeoutMs: DEFAULT_FIND_TAB_TIMEOUT_MS,
      captureTimeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS,
      tabStabilizeMs: DEFAULT_TAB_STABILIZE_MS,
      overallTimeoutMs: DEFAULT_OVERALL_TIMEOUT_MS,
      hardTimeoutMs: HARD_OVERALL_TIMEOUT_MS,
      runtimeEventTimeoutMs: DEFAULT_RUNTIME_EVENT_TIMEOUT_MS,
    },
    runtimeEvent: null,
    selectors: [],
  };

  const configPath = args.config ? resolvePathMaybeRelative(args.config) : null;
  const fileConfig = configPath ? readJsonFile(configPath) : {};
  const config = applyArgOverrides(mergeConfig(defaults, fileConfig), args);
  if (!config.target.openUrl) {
    config.target.openUrl = inferTargetOpenUrl(config);
  }
  if (!Array.isArray(config.target.openUrlAlternates) || !config.target.openUrlAlternates.length) {
    config.target.openUrlAlternates = inferTargetOpenUrlAlternates(config);
  }
  const logger = createLogger(config.runtime.verbose === true);
  const backend = config.backend || DEFAULT_BACKEND;
  const runtimeTarget = config.runtimeTarget || null;

  const outputBaseDir = resolvePathMaybeRelative(config.outputDir);
  ensureDir(outputBaseDir);

  const captureCount = Math.max(1, asNumber(config.capture.count, 1));
  const intervalMs = Math.max(0, asNumber(config.capture.intervalMs, 0));
  const deadlineMs = Date.now() + computeOverallTimeoutMs(captureCount, intervalMs, config.runtime);

  const status = await ensureBrowserReady({ backend, runtimeTarget, runtime: config.runtime, deadlineMs, logger });
  const selectedTab = await findTargetTab({ backend, runtimeTarget, target: config.target, runtime: config.runtime, deadlineMs, logger });
  if (!selectedTab || !Number.isFinite(selectedTab.id)) {
    throw new CollectorError("find_tab", "Could not resolve a target tab.");
  }

  const sessionStartedAt = new Date();
  const sessionSlug = slugify(config.metadata.label || config.metadata.symbol || selectedTab.title || "capture-session", "capture-session");
  const sessionDir = join(outputBaseDir, `${formatTimestamp(sessionStartedAt)}-${sessionSlug}-${uniqueSuffix()}`);
  ensureDir(sessionDir);

  const manifestPath = join(sessionDir, "manifest.jsonl");
  const sessionInfo = {
    collectorVersion: COLLECTOR_VERSION,
    sessionStartedAt: sessionStartedAt.toISOString(),
    configPath,
    outputDir: sessionDir,
    backend,
    runtimeTarget,
    target: config.target,
    capture: config.capture,
    metadata: config.metadata,
    runtimeEvent: config.runtimeEvent,
    selectors: config.selectors,
    initialStatus: summarizeStatus(status),
    initialTab: summarizeTab(selectedTab),
  };
  writeJson(join(sessionDir, "session.json"), sessionInfo);

  for (let index = 0; index < captureCount; index += 1) {
    const capturedAt = new Date();
    const captureId = `${formatTimestamp(capturedAt)}-${String(index + 1).padStart(3, "0")}-${uniqueSuffix()}`;
    const captureDir = join(sessionDir, captureId);
    const tempCaptureDir = join(sessionDir, `.${captureId}.tmp`);
    ensureDir(tempCaptureDir);

    const currentTab = await findTargetTab({ backend, runtimeTarget, target: config.target, runtime: config.runtime, deadlineMs, logger });
    const currentStatus = config.capture.includeStatus
      ? await ensureBrowserReady({ backend, runtimeTarget, runtime: config.runtime, deadlineMs, logger })
      : null;

    const screenshotPath = join(captureDir, "chart.png");
    const tempScreenshotPath = join(tempCaptureDir, "chart.png");
    logger.info("artifact output", { captureDir, screenshotPath });

    try {
      let runtimeEvent = null;
      try {
        runtimeEvent = resolveRuntimeEvent(config.runtimeEvent, {
          captureIndex: index,
          captureCount,
          capturedAt: capturedAt.toISOString(),
          tabId: Number(currentTab.id),
          defaultTimeoutMs: asNumber(config.runtime.runtimeEventTimeoutMs, DEFAULT_RUNTIME_EVENT_TIMEOUT_MS),
        });
      } catch (error) {
        throw new CollectorError("write_artifact", `Failed to resolve runtime event: ${toErrorMessage(error)}`, { cause: error });
      }

      const screenshot = await captureScreenshot({
        backend,
        runtimeTarget,
        tabId: Number(currentTab.id),
        screenshotPath: tempScreenshotPath,
        fullPage: !!config.capture.fullPage,
        runtime: config.runtime,
        deadlineMs,
        logger,
      });
      const normalizedScreenshot = normalizeScreenshotRecord(screenshot, screenshotPath);

      const optionalTimeoutMs = boundedTimeout(deadlineMs, asNumber(config.runtime.captureTimeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS));
      let snapshot = null;
      const captureWarnings = [];
      if (config.capture.includeSnapshot !== false) {
        const snapshotResult = captureOptionalTool({
          toolName: "browser_snapshot",
          args: { tabId: Number(currentTab.id) },
          backend,
          runtimeTarget,
          timeoutMs: optionalTimeoutMs,
          logger,
          description: "snapshot capture",
        });
        if (snapshotResult.ok) {
          snapshot = snapshotResult.value;
          writeJson(join(tempCaptureDir, "snapshot.json"), snapshot);
        } else {
          captureWarnings.push({ stage: "capture_snapshot", error: snapshotResult.error });
        }
      }

      let pageText = null;
      if (config.capture.includePageText !== false) {
        const pageTextResult = captureOptionalTool({
          toolName: "browser_query",
          args: { tabId: Number(currentTab.id), mode: "page_text" },
          backend,
          runtimeTarget,
          timeoutMs: optionalTimeoutMs,
          logger,
          description: "page text capture",
        });
        if (pageTextResult.ok) {
          pageText = pageTextResult.value;
          writeJson(join(tempCaptureDir, "page-text.json"), pageText);
          const pageTextValue = unwrapQueryResult(pageText);
          if (pageTextValue?.text) {
            writeFileSync(join(tempCaptureDir, "page-text.txt"), String(pageTextValue.text) + "\n", "utf8");
          }
        } else {
          captureWarnings.push({ stage: "capture_page_text", error: pageTextResult.error });
        }
      }

      const selectorResults = {};
      for (const selectorSpec of config.selectors) {
        const name = slugify(selectorSpec?.name || selectorSpec?.selector || selectorSpec?.locator || "selector", "selector");
        try {
          const result = callTool(
            "browser_query",
            {
              tabId: Number(currentTab.id),
              selector: selectorSpec?.selector,
              locator: selectorSpec?.locator,
              mode: selectorSpec?.mode || "text",
              attribute: selectorSpec?.attribute,
              property: selectorSpec?.property,
              index: selectorSpec?.index,
              limit: selectorSpec?.limit,
              timeoutMs: selectorSpec?.timeoutMs,
              pollMs: selectorSpec?.pollMs,
              pattern: selectorSpec?.pattern,
              flags: selectorSpec?.flags,
            },
            { backend, runtimeTarget, timeoutMs: optionalTimeoutMs }
          );
          selectorResults[name] = {
            ...selectorSpec,
            result,
          };
        } catch (error) {
          selectorResults[name] = {
            ...selectorSpec,
            error: toErrorMessage(error),
          };
        }
      }
      writeJson(join(tempCaptureDir, "selectors.json"), selectorResults);

      if (runtimeEvent) {
        writeJson(join(tempCaptureDir, "runtime-event.json"), runtimeEvent);
      }

      const metadata = {
        collectorVersion: COLLECTOR_VERSION,
        captureId,
        capturedAt: capturedAt.toISOString(),
        source: config.metadata.source,
        label: config.metadata.label,
        symbol: config.metadata.symbol,
        signalContext: config.metadata.signalContext,
        notes: config.metadata.notes,
        runtimeEvent,
        tab: currentTab,
        status: summarizeStatus(currentStatus),
        outputs: {
          screenshotPath,
          snapshotPath: snapshot ? join(captureDir, "snapshot.json") : null,
          pageTextPath: pageText ? join(captureDir, "page-text.json") : null,
          plainTextPath: pageText ? join(captureDir, "page-text.txt") : null,
          selectorResultsPath: join(captureDir, "selectors.json"),
          runtimeEventPath: runtimeEvent ? join(captureDir, "runtime-event.json") : null,
        },
        screenshot: normalizedScreenshot,
        pageTextSummary: (() => {
          const value = unwrapQueryResult(pageText);
          if (!value || typeof value !== "object") return null;
          return {
            title: value.title || null,
            url: value.url || null,
            textLength: typeof value.text === "string" ? value.text.length : 0,
          };
        })(),
        warnings: captureWarnings.length ? captureWarnings : null,
        guardrails: [
          "Use UI captures for visual confirmation, labeling, and model datasets.",
          "Do not treat browser DOM as the single source of truth for trading decisions.",
          "Keep execution on exchange APIs, websocket feeds, or other structured runtime data paths.",
        ],
      };

      writeJson(join(tempCaptureDir, "metadata.json"), metadata);
      renameSync(tempCaptureDir, captureDir);
      writeFileSync(manifestPath, JSON.stringify(metadata) + "\n", { encoding: "utf8", flag: "a" });

      console.log(`[capture ${index + 1}/${captureCount}] ${captureDir}`);
      console.log(`  tab=${currentTab?.id} title=${currentTab?.title || ""}`);
      console.log(`  screenshot=${screenshotPath}`);
    } catch (error) {
      removeDirIfExists(tempCaptureDir);
      if (error instanceof CollectorError) throw error;
      throw new CollectorError("write_artifact", toErrorMessage(error), { cause: error });
    }

    if (index + 1 < captureCount && intervalMs > 0) {
      await sleepWithDeadline(intervalMs, deadlineMs);
    }
  }

  console.log(`Saved snapshot collection to ${sessionDir}`);
}

main().catch((error) => {
  if (error instanceof CollectorError) {
    console.error(`${error.stage}: ${error.message}`);
  } else {
    console.error(toErrorMessage(error));
  }
  process.exit(1);
});
