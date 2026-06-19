#!/usr/bin/env node

import { spawnSync } from "child_process";
import { createHash } from "crypto";
import { createRequire } from "module";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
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
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_CDP_URL = "http://127.0.0.1:9222";
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_FIND_PAGE_TIMEOUT_MS = 10000;
const DEFAULT_CAPTURE_TIMEOUT_MS = 15000;
const DEFAULT_RUNTIME_EVENT_TIMEOUT_MS = 2000;
const DEFAULT_OVERALL_TIMEOUT_MS = 90000;
const HARD_OVERALL_TIMEOUT_MS = 120000;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 350;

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
  node scripts/browser-snapshot-collector-cdp.mjs --config examples/hyperliquid-snapshot-config.json

Optional overrides:
  --tab-id <targetId>
  --out-dir <path>
  --url-includes <text>
  --symbol <text>
  --label <text>
  --signal-context <text>
  --notes <text>
  --event-json '{"eventId":"..."}'
  --event-file <path>
  --event-command 'node scripts/mock-runtime-event.mjs --symbol HYPE/USDC'
  --title-includes <text>
  --count <number>
  --interval-ms <number>
  --timeframe <5m|1h|1d>
  --viewport-width <number>
  --viewport-height <number>
  --cdp-url <http-or-ws-endpoint>
  --full-page
  --verbose
`);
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

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function resolvePathMaybeRelative(filePath, baseDir = PACKAGE_ROOT) {
  if (!filePath) return null;
  return isAbsolute(filePath) ? filePath : resolve(baseDir, filePath);
}

function toErrorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function slugify(value, fallback = "capture") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function synthesizeTabId(targetId) {
  if (!targetId) return null;
  const digest = createHash("sha1").update(String(targetId)).digest("hex").slice(0, 13);
  const numericId = Number.parseInt(digest, 16);
  return Number.isSafeInteger(numericId) ? numericId : null;
}

async function withSoftTimeout(operation, timeoutMs, message) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await operation();
  }
  let timer = null;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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

function ensureDir(path) {
  mkdirSync(path, { recursive: true });
}

function removeDirIfExists(path) {
  if (existsSync(path)) {
    rmSync(path, { recursive: true, force: true });
  }
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function appendJsonLine(path, value) {
  writeFileSync(path, JSON.stringify(value) + "\n", { encoding: "utf8", flag: "a" });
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

function createLogger(verbose) {
  function write(level, message, details) {
    const suffix = details ? ` ${typeof details === "string" ? details : JSON.stringify(details)}` : "";
    process.stderr.write(`[cdp-collector:${level}] ${message}${suffix}\n`);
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

async function closePageWithDeadline(page, created, deadlineMs, logger) {
  if (!created || !page) return;
  const timeoutMs = boundedTimeout(deadlineMs, 2000, 250);
  try {
    await withSoftTimeout(() => page.close(), timeoutMs, `Page close timed out after ${timeoutMs}ms`);
  } catch (error) {
    logger.verbose("failed to close fallback page before disconnect", {
      error: toErrorMessage(error),
    });
  }
}

async function disconnectBrowserWithDeadline(browser, deadlineMs, logger) {
  if (!browser) return;
  const timeoutMs = boundedTimeout(deadlineMs, 3000, 250);
  try {
    await withSoftTimeout(() => browser.close(), timeoutMs, `Browser disconnect timed out after ${timeoutMs}ms`);
    return;
  } catch (error) {
    logger.verbose("failed to close playwright cdp connection cleanly", {
      error: toErrorMessage(error),
    });
  }

  try {
    if (typeof browser._connection?.close === "function") {
      browser._connection.close();
      logger.verbose("force-closed local playwright cdp connection");
    }
  } catch (error) {
    logger.verbose("failed to force-close local playwright cdp connection", {
      error: toErrorMessage(error),
    });
  }
}

async function withRetries({ stage, attempts, delayMs, deadlineMs, logger, operation }) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      const retryable = attempt < attempts && remainingMs(deadlineMs) > 0;
      logger.verbose(`${stage} attempt ${attempt}/${attempts} failed`, { message: toErrorMessage(error), retryable });
      if (!retryable) break;
      await sleepWithDeadline(delayMs * attempt, deadlineMs);
    }
  }
  throw lastError || new Error(`${stage} failed.`);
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

function compileRegex(value) {
  if (!value) return null;
  return new RegExp(value, "i");
}

function mergeConfig(baseConfig, fileConfig) {
  return {
    outputDir: fileConfig.outputDir ?? baseConfig.outputDir,
    cdpUrl: fileConfig.cdpUrl ?? baseConfig.cdpUrl,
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
  if (args["tab-id"]) next.target.tabId = args["tab-id"];
  if (args["out-dir"]) next.outputDir = args["out-dir"];
  if (args["cdp-url"]) next.cdpUrl = args["cdp-url"];
  if (args["url-includes"]) next.target.urlIncludes = args["url-includes"];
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
  if (args["title-includes"]) next.target.titleIncludes = args["title-includes"];
  if (args.count) next.capture.count = asNumber(args.count, next.capture.count);
  if (args["interval-ms"]) next.capture.intervalMs = asNumber(args["interval-ms"], next.capture.intervalMs);
  if (args.timeframe) next.capture.timeframe = String(args.timeframe);
  if (args["viewport-width"] || args["viewport-height"]) {
    next.capture.viewport = {
      ...(isPlainObject(next.capture.viewport) ? next.capture.viewport : {}),
      ...(args["viewport-width"] ? { width: asNumber(args["viewport-width"], 0) } : {}),
      ...(args["viewport-height"] ? { height: asNumber(args["viewport-height"], 0) } : {}),
    };
  }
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

function resolveRuntimeEvent(runtimeEventConfig, captureContext) {
  if (runtimeEventConfig == null) return null;
  if (!isRuntimeEventResolverConfig(runtimeEventConfig)) return runtimeEventConfig;

  const allowMissing = runtimeEventConfig.allowMissing === true;
  const event = {};
  const staticFields = isPlainObject(runtimeEventConfig.static)
    ? runtimeEventConfig.static
    : extractRuntimeEventStaticFields(runtimeEventConfig);
  if (staticFields) Object.assign(event, staticFields);

  if (runtimeEventConfig.file) {
    const eventFilePath = resolvePathMaybeRelative(runtimeEventConfig.file);
    if (!existsSync(eventFilePath)) {
      if (!allowMissing) {
        throw new Error(`Runtime event file not found: ${eventFilePath}`);
      }
    } else {
      Object.assign(event, readJsonFile(eventFilePath));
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
        Object.assign(event, resolved);
      } else if (resolved != null) {
        event.value = resolved;
      }
    } catch (error) {
      if (!allowMissing) throw error;
      event.runtimeEventError = toErrorMessage(error);
    }
  }

  event.captureContext = {
    captureIndex: captureContext.captureIndex,
    captureCount: captureContext.captureCount,
    capturedAt: captureContext.capturedAt,
    tabId: captureContext.tabId ?? null,
    tabIdKind: captureContext.tabIdKind || null,
    targetId: captureContext.targetId ?? null,
  };
  return Object.keys(event).length ? event : null;
}

function redactUrl(raw) {
  if (!raw) return "";
  try {
    const value = new URL(raw);
    value.username = "";
    value.password = "";
    value.search = "";
    value.hash = "";
    return value.toString();
  } catch {
    return String(raw).replace(/[?#].*$/, "");
  }
}

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  return require("playwright-core");
}

function computeOverallTimeoutMs(captureCount, intervalMs, runtime) {
  const requested = asNumber(runtime?.overallTimeoutMs, DEFAULT_OVERALL_TIMEOUT_MS + Math.max(0, captureCount - 1) * Math.min(intervalMs, 2000));
  const hardLimit = Math.max(1000, asNumber(runtime?.hardTimeoutMs, HARD_OVERALL_TIMEOUT_MS));
  return Math.max(5000, Math.min(hardLimit, requested));
}

async function connectBrowser({ chromium, cdpUrl, runtime, deadlineMs, logger }) {
  const attempts = Math.max(1, asNumber(runtime.maxAttempts, DEFAULT_MAX_ATTEMPTS));
  const delayMs = Math.max(100, asNumber(runtime.retryDelayMs, DEFAULT_RETRY_DELAY_MS));
  logger.info("connecting to cdp", { cdpUrl: redactUrl(cdpUrl) });
  return await withRetries({
    stage: "connect_cdp",
    attempts,
    delayMs,
    deadlineMs,
    logger,
    operation: async (attempt) => {
      const timeoutMs = boundedTimeout(deadlineMs, asNumber(runtime.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS));
      logger.info(`cdp connect attempt ${attempt}/${attempts}`, { timeoutMs });
      return await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
    },
  });
}

async function listPages(browser) {
  const { targetInfoById, targetOrderById } = await getBrowserTargetInfos(browser);
  const pages = [];
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      let targetId = null;
      let title = "";
      let focused = false;
      try {
        title = await page.title();
      } catch {}
      try {
        focused = await page.evaluate(() => document.hasFocus() === true);
      } catch {}
      try {
        targetId = await getPageTargetId(page);
      } catch {}
      const targetInfo = targetId ? targetInfoById.get(targetId) : null;
      const windowId = targetId ? await getPageWindowId(page, targetId) : null;
      pages.push({
        context,
        page,
        id: synthesizeTabId(targetId),
        idKind: targetId ? "synthetic-cdp-hash" : null,
        targetId,
        orderIndex: targetId != null ? targetOrderById.get(targetId) ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER,
        windowId,
        title: targetInfo?.title || title,
        url: targetInfo?.url || page.url() || "",
        active: focused,
        focused,
      });
    }
  }
  pages.sort((left, right) => left.orderIndex - right.orderIndex);
  return pages;
}

async function getBrowserTargetInfos(browser) {
  let session = null;
  try {
    session = await browser.newBrowserCDPSession();
    const response = await session.send("Target.getTargets");
    const entries = Array.isArray(response?.targetInfos) ? response.targetInfos : [];
    return {
      targetInfoById: new Map(entries.map((entry) => [entry.targetId, entry])),
      targetOrderById: new Map(entries.map((entry, index) => [entry.targetId, index])),
    };
  } catch {
    return {
      targetInfoById: new Map(),
      targetOrderById: new Map(),
    };
  } finally {
    if (session) {
      await session.detach().catch(() => {});
    }
  }
}

async function getPageTargetId(page) {
  let client = null;
  try {
    client = await page.context().newCDPSession(page);
    const response = await client.send("Target.getTargetInfo");
    return response?.targetInfo?.targetId || null;
  } catch {
    return null;
  } finally {
    if (client) {
      await client.detach().catch(() => {});
    }
  }
}

async function getPageWindowId(page, targetId = null) {
  let client = null;
  try {
    client = await page.context().newCDPSession(page);
    const response = await client.send("Browser.getWindowForTarget", targetId ? { targetId } : {});
    return typeof response?.windowId === "number" ? response.windowId : null;
  } catch {
    return null;
  } finally {
    if (client) {
      await client.detach().catch(() => {});
    }
  }
}

async function getPageRecord(page) {
  const targetId = await getPageTargetId(page);
  const record = {
    id: synthesizeTabId(targetId),
    idKind: targetId ? "synthetic-cdp-hash" : null,
    targetId,
    windowId: await getPageWindowId(page, targetId),
    active: false,
    focused: false,
    title: "",
    url: page.url() || "",
  };
  try {
    record.title = await page.title();
  } catch {}
  try {
    record.focused = await page.evaluate(() => document.hasFocus() === true);
    record.active = record.focused;
  } catch {}
  return record;
}

function summarizeCandidateList(candidates) {
  return (Array.isArray(candidates) ? candidates : []).map((candidate) => ({
    id: candidate?.id ?? null,
    idKind: candidate?.idKind ?? null,
    targetId: candidate?.targetId ?? null,
    windowId: candidate?.windowId ?? null,
    active: !!candidate?.active,
    focused: !!candidate?.focused,
    title: candidate?.title || "",
    url: candidate?.url || "",
  }));
}

function targetTitleCandidates(target) {
  const candidates = [];
  const titleIncludes = typeof target?.titleIncludes === "string" ? target.titleIncludes.trim() : "";
  if (!titleIncludes) return candidates;
  candidates.push(titleIncludes);
  if (Array.isArray(target?.openUrlAlternates) && target.openUrlAlternates.length && titleIncludes.includes("/")) {
    candidates.push(titleIncludes.split("/", 1)[0]);
  }
  return [...new Set(candidates)];
}

function describeTarget(target) {
  return {
    tabId: target?.tabId != null && target.tabId !== "" ? String(target.tabId) : null,
    urlIncludes: target?.urlIncludes || null,
    titleIncludes: target?.titleIncludes || null,
    urlRegex: target?.urlRegex || null,
    titleRegex: target?.titleRegex || null,
    openUrl: target?.openUrl || null,
    openUrlAlternates: Array.isArray(target?.openUrlAlternates) ? target.openUrlAlternates : [],
  };
}

function pageMatchesTarget(candidate, target) {
  const url = String(candidate.url || "");
  const title = String(candidate.title || "");
  const urlRegex = compileRegex(target.urlRegex);
  const titleRegex = compileRegex(target.titleRegex);
  const titleCandidates = targetTitleCandidates(target);
  if (target.urlIncludes && !url.includes(target.urlIncludes)) return false;
  if (titleCandidates.length && !titleCandidates.some((value) => title.includes(value))) return false;
  if (urlRegex && !urlRegex.test(url)) return false;
  if (titleRegex && !titleRegex.test(title)) return false;
  return true;
}

function assertPageMatchesTarget(candidate, target) {
  if (pageMatchesTarget(candidate, target)) return;
  throw new Error(
    `Resolved page does not match the requested target after preparation. expected=${JSON.stringify(
      describeTarget(target)
    )} actual=${JSON.stringify({
      targetId: candidate?.targetId || null,
      windowId: candidate?.windowId || null,
      title: candidate?.title || "",
      url: candidate?.url || "",
    })}`
  );
}

async function resolvePage(browser, target, logger, { timeoutMs = 15000, allowFallbackOpen = true, onBeforeOpenFallback = null } = {}) {
  const pages = await listPages(browser);
  const openCandidates = [target.openUrl, ...(Array.isArray(target.openUrlAlternates) ? target.openUrlAlternates : [])]
    .filter(Boolean)
    .map((value) => String(value));
  let selectionWarning = null;
  const wantedTabId = target?.tabId != null && target.tabId !== "" ? String(target.tabId) : null;
  if (wantedTabId != null) {
    const exact = pages.find((candidate) => candidate.targetId != null && String(candidate.targetId) === wantedTabId);
    if (!exact) {
      throw new Error(`Could not find tabId ${wantedTabId}.`);
    }
    return { page: exact.page, created: false, selectionWarning: null };
  }
  const hasMatcher = Boolean(target.urlIncludes || target.titleIncludes || target.urlRegex || target.titleRegex);
  if (hasMatcher) {
    const matches = pages.filter((candidate) => pageMatchesTarget(candidate, target));
    if (matches.length) {
      if (matches.length === 1) {
        return { page: matches[0].page, created: false, selectionWarning: null };
      }
      throw new Error(
        `Multiple pages matched the configured filters; pass --tab-id to pin the exact target. candidates=${JSON.stringify(
          summarizeCandidateList(matches)
        )}`
      );
    }
  } else if (pages.length) {
    if (pages.length === 1) {
      return { page: pages[0].page, created: false, selectionWarning: null };
    }
    const focusedPages = pages.filter((candidate) => candidate.focused === true);
    if (focusedPages.length === 1 && !openCandidates.length) {
      return {
        page: focusedPages[0].page,
        created: false,
        selectionWarning:
          pages.length > 1 ? "Multiple pages were open without a matcher; captured the only focused CDP target. Pass --tab-id to pin the exact page." : null,
      };
    }
    if (!openCandidates.length) {
      throw new Error(
        `Multiple pages are open and no matcher/openUrl is configured; pass --tab-id or a URL/title matcher. candidates=${JSON.stringify(
          summarizeCandidateList(pages)
        )}`
      );
    }
    selectionWarning =
      "Multiple pages were open without a matcher; reusing or opening the configured fallback target from openUrl. Pass --tab-id to pin the exact page.";
  }

  if (!openCandidates.length) {
    throw new Error("No matching page found and no fallback openUrl is configured.");
  }

  const fallbackMatches = pages.filter((candidate) => openCandidates.some((url) => String(candidate.url || "").startsWith(url)));
  if (fallbackMatches.length) {
    if (fallbackMatches.length === 1) {
      return { page: fallbackMatches[0].page, created: false, selectionWarning };
    }
    throw new Error(
      `Multiple fallback pages matched the configured openUrl; pass --tab-id to pin the exact target. candidates=${JSON.stringify(
        summarizeCandidateList(fallbackMatches)
      )}`
    );
  }
  if (!allowFallbackOpen) {
    throw new Error("Fallback page is already open, but no matching page is ready yet.");
  }

  const contexts = browser.contexts();
  const context = contexts[0] || (await browser.newContext());
  const page = await context.newPage();
  let lastPageRecord = null;

  for (const url of openCandidates) {
    if (typeof onBeforeOpenFallback === "function") onBeforeOpenFallback(url);
    logger.info("opening fallback page", { url });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
    await page.waitForTimeout(1500);

    const pageRecord = await getPageRecord(page);
    lastPageRecord = pageRecord;
    if (pageMatchesTarget(pageRecord, target)) {
      return { page, created: true, selectionWarning };
    }
    if (String(pageRecord.url || "").startsWith(url)) {
      return { page, created: true, selectionWarning };
    }
  }

  throw new Error(
    `Opened fallback pages but none resolved to the requested target. candidates=${JSON.stringify(
      openCandidates
    )} actual=${JSON.stringify({
      targetId: lastPageRecord?.targetId || null,
      windowId: lastPageRecord?.windowId || null,
      title: lastPageRecord?.title || "",
      url: lastPageRecord?.url || "",
    })}`
  );
}

async function stabilizePage(page) {
  try {
    await page.bringToFront();
  } catch {}
  try {
    await page.waitForLoadState("domcontentloaded", { timeout: 5000 });
  } catch {}
  await page.waitForTimeout(500);
}

function normalizeTimeframe(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "d") return "1d";
  if (["5m", "1h", "1d"].includes(normalized)) return normalized;
  return null;
}

function viewportConfig(capture) {
  const width = asNumber(capture?.viewport?.width, 0);
  const height = asNumber(capture?.viewport?.height, 0);
  if (width <= 0 || height <= 0) return null;
  return { width, height };
}

function chartHeightConfig(capture) {
  const height = asNumber(capture?.chartHeight, 0);
  return height > 0 ? height : null;
}

function isHyperliquidCapture(target, capture) {
  return capture?.prepareMode === "hyperliquid" || String(target?.urlIncludes || "").includes("app.hyperliquid.xyz/trade");
}

async function applyCaptureViewport(page, capture, logger) {
  const viewport = viewportConfig(capture);
  if (!viewport) return null;
  try {
    await page.setViewportSize(viewport);
    logger.verbose("applied capture viewport", viewport);
    await page.waitForTimeout(250);
    return viewport;
  } catch (error) {
    logger.verbose("capture viewport resize failed", { message: toErrorMessage(error), viewport });
    return null;
  }
}

async function hideElementsByText(page, phrases, logger) {
  const entries = Array.isArray(phrases)
    ? phrases
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .map((value) => value.toLowerCase())
    : [];
  if (!entries.length) return 0;

  const hiddenCount = await page.evaluate((needles) => {
    function hideInDocument(doc, rootWidth, rootHeight) {
      if (!doc?.body) return 0;
      const seen = new Set();
      let hidden = 0;
      for (const element of Array.from(doc.body.querySelectorAll("*"))) {
        if (element === doc.body || element === doc.documentElement) continue;
        const text = (element.textContent || "").trim().toLowerCase();
        if (!text) continue;
        if (!needles.some((needle) => text.includes(needle))) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width < 120 || rect.height < 20) continue;
        if (rect.width >= rootWidth * 0.97 && rect.height >= rootHeight * 0.97) continue;
        const isBottomRightOverlay = rect.left >= rootWidth * 0.35 && rect.top >= rootHeight * 0.35;
        const fitsToastBounds = rect.width <= rootWidth * 0.85 && rect.height <= rootHeight * 0.6;
        if (!isBottomRightOverlay && !fitsToastBounds) continue;
        if (seen.has(element)) continue;
        element.style.setProperty("display", "none", "important");
        element.style.setProperty("visibility", "hidden", "important");
        element.style.setProperty("opacity", "0", "important");
        element.style.setProperty("pointer-events", "none", "important");
        seen.add(element);
        hidden += 1;
      }
      return hidden;
    }

    let total = hideInDocument(document, window.innerWidth, window.innerHeight);
    for (const frame of Array.from(document.querySelectorAll("iframe"))) {
      try {
        const doc = frame.contentDocument;
        const rect = frame.getBoundingClientRect();
        total += hideInDocument(doc, rect.width || window.innerWidth, rect.height || window.innerHeight);
      } catch {}
    }
    return total;
  }, entries);

  if (hiddenCount > 0) {
    logger.verbose("hid page overlays by text", { hiddenCount, phrases: entries });
  }
  return hiddenCount;
}

async function waitForTradingViewFrame(page, deadlineMs) {
  while (remainingMs(deadlineMs) > 0) {
    const ready = await page.evaluate(() => {
      const frame = document.querySelector('iframe[id^="tradingview_"]');
      const doc = frame?.contentDocument;
      const bodyText = doc?.body?.innerText || "";
      return Boolean(frame && doc && bodyText.includes("Indicators"));
    });
    if (ready) return true;
    await sleepWithDeadline(250, deadlineMs);
  }
  throw new Error("TradingView iframe did not become ready before the capture deadline.");
}

async function setHyperliquidTimeframe(page, timeframe, deadlineMs, logger) {
  const normalized = normalizeTimeframe(timeframe);
  if (!normalized) return null;

  await waitForTradingViewFrame(page, deadlineMs);
  const result = await page.evaluate((value) => {
    const targetMatchers = {
      "5m": ["5m", "5 minutes"],
      "1h": ["1h", "1 hour"],
      "1d": ["1d", "d", "1 day"],
    };
    const needles = targetMatchers[value] || [value];
    const frame = document.querySelector('iframe[id^="tradingview_"]');
    const doc = frame?.contentDocument;
    if (!doc?.body) {
      return { ok: false, reason: "missing-frame" };
    }

    const buttons = Array.from(doc.querySelectorAll("button,[role='radio']"));
    const target = buttons.find((element) => {
      const text = (element.innerText || element.textContent || "").trim().toLowerCase();
      const aria = (element.getAttribute("aria-label") || "").trim().toLowerCase();
      return needles.some((needle) => text === needle || aria === needle);
    });
    if (!target) {
      return { ok: false, reason: "missing-button", timeframe: value };
    }

    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, composed: true }));
    target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, composed: true }));
    target.click();
    target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, composed: true }));

    const text = (target.innerText || target.textContent || target.getAttribute("aria-label") || "").trim();
    return { ok: true, timeframe: value, matched: text };
  }, normalized);

  if (!result?.ok) {
    logger.verbose("timeframe switch skipped", result || { timeframe: normalized });
    return null;
  }

  await sleepWithDeadline(Math.min(1200, boundedTimeout(deadlineMs, 1200, 250)), deadlineMs);
  logger.verbose("applied hyperliquid timeframe", result);
  return result;
}

async function expandHyperliquidChartLayout(page, capture, deadlineMs, logger) {
  const targetHeight = chartHeightConfig(capture);
  if (!targetHeight) return null;

  await waitForTradingViewFrame(page, deadlineMs);
  const result = await page.evaluate((requestedHeight) => {
    const frame = document.querySelector('iframe[id^="tradingview_"]');
    const doc = frame?.contentDocument;
    if (!frame || !doc?.body) {
      return { ok: false, reason: "missing-frame" };
    }

    const touched = new Set();
    const applyStyles = (element, styles) => {
      if (!element || touched.has(element)) return;
      touched.add(element);
      for (const [name, value] of Object.entries(styles)) {
        element.style.setProperty(name, value, "important");
      }
    };

    const applyStyleMap = (elements, stylesFactory) => {
      elements.forEach((element, index) => {
        const styles = typeof stylesFactory === "function" ? stylesFactory(element, index) : stylesFactory;
        applyStyles(element, styles);
      });
    };

    const scaleHeights = (sourceHeights, targetTotal, minimum = 48) => {
      if (!sourceHeights.length) return [];
      if (targetTotal <= 0) return sourceHeights.map(() => 0);
      const originalTotal = sourceHeights.reduce((sum, value) => sum + Math.max(1, value), 0);
      const minimumPerItem =
        targetTotal >= minimum * sourceHeights.length ? minimum : Math.max(1, Math.floor(targetTotal / sourceHeights.length));
      let remaining = targetTotal;
      return sourceHeights.map((value, index) => {
        const itemsLeft = sourceHeights.length - index - 1;
        if (index === sourceHeights.length - 1) {
          return Math.max(minimumPerItem, remaining);
        }
        const raw = Math.round((Math.max(1, value) / originalTotal) * targetTotal);
        const next = Math.max(minimumPerItem, Math.min(raw, remaining - itemsLeft * minimumPerItem));
        remaining -= next;
        return next;
      });
    };

    const frameBefore = frame.getBoundingClientRect();

    const tvWindow = frame.contentWindow;
    const rootResizer = doc.querySelector(".js-rootresizer__contents");
    const centerArea = doc.querySelector(".layout__area--center");
    const chartContainer = doc.querySelector(".chart-container.top-full-width-chart.active") || doc.querySelector(".chart-container");
    const chartContainerBorder = doc.querySelector(".chart-container-border");
    const chartWidget = doc.querySelector(".chart-widget");
    const outerMarkup = doc.querySelector(".chart-markup-table:not(.pane):not(.time-axis)");
    const paneNodes = Array.from(doc.querySelectorAll(".chart-markup-table.pane")).sort(
      (left, right) => left.getBoundingClientRect().top - right.getBoundingClientRect().top
    );
    const timeAxis = doc.querySelector(".chart-markup-table.time-axis");
    const centerTop = centerArea?.getBoundingClientRect().top;
    const topOffset = Number.isFinite(centerTop) ? Math.round(centerTop) : 42;
    const timeAxisHeight = Math.max(24, Math.round(timeAxis?.getBoundingClientRect().height || 39));
    const originalPaneHeights = paneNodes.map((pane) => Math.max(24, Math.round(pane.getBoundingClientRect().height || 0)));
    const paneAreaHeight = Math.max(0, requestedHeight - topOffset - timeAxisHeight);
    const paneHeights = scaleHeights(originalPaneHeights, paneAreaHeight);
    const chartSurfaceHeight = paneHeights.reduce((sum, value) => sum + value, 0) + timeAxisHeight;

    applyStyles(frame, {
      height: `${requestedHeight}px`,
      "min-height": `${requestedHeight}px`,
      "max-height": "none",
      flex: "1 1 auto",
      "align-self": "stretch",
    });

    let parent = frame.parentElement;
    while (parent && parent !== document.body && parent !== document.documentElement) {
      const rect = parent.getBoundingClientRect();
      applyStyles(parent, {
        height: `${Math.max(requestedHeight, Math.round(rect.height || 0))}px`,
        "min-height": `${requestedHeight}px`,
        "max-height": "none",
        flex: "1 1 auto",
        "align-self": "stretch",
        overflow: "visible",
      });
      parent = parent.parentElement;
    }

    applyStyles(doc.documentElement, {
      height: `${requestedHeight}px`,
      "min-height": `${requestedHeight}px`,
      "max-height": "none",
      overflow: "hidden",
    });
    applyStyles(doc.body, {
      height: `${requestedHeight}px`,
      "min-height": `${requestedHeight}px`,
      "max-height": "none",
      overflow: "hidden",
    });
    applyStyles(rootResizer, {
      height: `${requestedHeight}px`,
      "min-height": `${requestedHeight}px`,
      "max-height": "none",
      overflow: "visible",
    });
    applyStyles(centerArea, {
      top: `${topOffset}px`,
      height: `${requestedHeight - topOffset}px`,
      "min-height": `${requestedHeight - topOffset}px`,
      "max-height": "none",
      overflow: "visible",
    });
    applyStyleMap([chartContainer, chartContainerBorder, chartWidget, outerMarkup].filter(Boolean), {
      height: `${chartSurfaceHeight}px`,
      "min-height": `${chartSurfaceHeight}px`,
      "max-height": "none",
      overflow: "visible",
    });
    applyStyleMap(paneNodes, (_, index) => ({
      height: `${paneHeights[index]}px`,
      "min-height": `${paneHeights[index]}px`,
      "max-height": "none",
      overflow: "hidden",
    }));
    applyStyleMap(
      paneNodes.flatMap((pane) => [
        ...Array.from(pane.querySelectorAll(".chart-gui-wrapper")),
        ...Array.from(pane.querySelectorAll(".errorCardRendererContainer-S9sXvhAu")),
        ...Array.from(pane.querySelectorAll("canvas")),
      ]),
      (element) => {
        const pane = element.closest(".chart-markup-table.pane");
        const index = Math.max(0, paneNodes.indexOf(pane));
        return {
          height: `${paneHeights[index]}px`,
          "min-height": `${paneHeights[index]}px`,
          "max-height": "none",
        };
      }
    );
    applyStyles(timeAxis, {
      height: `${timeAxisHeight}px`,
      "min-height": `${timeAxisHeight}px`,
      "max-height": `${timeAxisHeight}px`,
    });

    tvWindow?.dispatchEvent(new Event("resize"));

    const frameAfter = frame.getBoundingClientRect();
    const frameDocumentBottom = Math.round(frameAfter.bottom + window.scrollY);
    const existingDocumentHeight = Math.max(
      document.documentElement.scrollHeight || 0,
      document.body.scrollHeight || 0,
      document.documentElement.clientHeight || 0,
      document.body.clientHeight || 0
    );
    const rootMinHeight = Math.max(window.innerHeight, existingDocumentHeight, frameDocumentBottom + 160);

    applyStyles(document.documentElement, {
      "min-height": `${rootMinHeight}px`,
      "max-height": "none",
      overflow: "visible",
    });
    applyStyles(document.body, {
      "min-height": `${rootMinHeight}px`,
      "max-height": "none",
      overflow: "visible",
    });

    return {
      ok: true,
      requestedHeight,
      before: {
        width: Math.round(frameBefore.width),
        height: Math.round(frameBefore.height),
      },
      after: {
        width: Math.round(frameAfter.width),
        height: Math.round(frameAfter.height),
      },
      paneHeights,
      timeAxisHeight,
    };
  }, targetHeight);

  logger.verbose("expanded hyperliquid chart layout", result || { requestedHeight: targetHeight });
  return result?.ok ? result : null;
}

async function resolveTradingViewClip(page, capture, deadlineMs) {
  await waitForTradingViewFrame(page, deadlineMs);
  const padding = Math.max(0, asNumber(capture?.clipPadding, 0));
  return await page.evaluate((clipPadding) => {
    const frame = document.querySelector('iframe[id^="tradingview_"]');
    const rect = frame?.getBoundingClientRect();
    if (!rect || rect.width < 200 || rect.height < 150) return null;
    const x = Math.max(0, Math.floor(rect.left - clipPadding));
    const y = Math.max(0, Math.floor(rect.top - clipPadding));
    const width = Math.floor(Math.min(window.innerWidth - x, rect.width + clipPadding * 2));
    const height = Math.floor(Math.min(window.innerHeight - y, rect.height + clipPadding * 2));
    if (width < 50 || height < 50) return null;
    return { x, y, width, height };
  }, padding);
}

async function resolveTradingViewChartClip(page, capture, deadlineMs) {
  await waitForTradingViewFrame(page, deadlineMs);
  const padding = Math.max(0, asNumber(capture?.clipPadding, 0));
  return await page.evaluate((clipPadding) => {
    const frame = document.querySelector('iframe[id^="tradingview_"]');
    const frameRect = frame?.getBoundingClientRect();
    const doc = frame?.contentDocument;
    if (!frameRect || !doc?.body) return null;

    const clampInner = (value) => Math.max(0, Math.min(frameRect.height, value));
    const gapThreshold = Math.max(24, Math.round(frameRect.height * 0.08));

    const paneRects = Array.from(doc.querySelectorAll(".chart-markup-table.pane"))
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
          text: (element.innerText || element.textContent || "").trim().toLowerCase(),
        };
      })
      .filter((rect) => rect.width >= 200 && rect.height >= 40)
      .sort((left, right) => left.top - right.top);

    const timeAxisRect = (() => {
      const element = doc.querySelector(".chart-markup-table.time-axis");
      const rect = element?.getBoundingClientRect();
      if (!rect || rect.width < 200 || rect.height < 12) return null;
      return {
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    })();

    if (paneRects.length) {
      const mainPane = paneRects[0];
      const innerTop = 0;
      const innerBottom = clampInner(mainPane.bottom);
      const x = Math.max(0, Math.floor(frameRect.left - clipPadding));
      const y = Math.max(0, Math.floor(frameRect.top + innerTop - clipPadding));
      const width = Math.floor(Math.min(window.innerWidth - x, frameRect.width + clipPadding * 2));
      const height = Math.floor(Math.min(window.innerHeight - y, innerBottom - innerTop + clipPadding * 2));
      if (width >= 50 && height >= 50) {
        return { x, y, width, height };
      }
    }

    const canvases = Array.from(doc.querySelectorAll("canvas"))
      .map((canvas) => {
        const rect = canvas.getBoundingClientRect();
        return {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        };
      })
      .filter((rect) => rect.width >= 200 && rect.height >= 80);

    if (!canvases.length) return null;

    const left = Math.min(...canvases.map((rect) => rect.left));
    const top = Math.min(...canvases.map((rect) => rect.top));
    const right = Math.max(...canvases.map((rect) => rect.left + rect.width));
    const bottom = clampInner(Math.max(...canvases.map((rect) => rect.top + rect.height)));

    const x = Math.max(0, Math.floor(frameRect.left + left - clipPadding));
    const y = Math.max(0, Math.floor(frameRect.top + top - clipPadding));
    const width = Math.floor(Math.min(window.innerWidth - x, right - left + clipPadding * 2));
    const height = Math.floor(Math.min(window.innerHeight - y, bottom - top + clipPadding * 2));
    if (width < 50 || height < 50) return null;
    return { x, y, width, height };
  }, padding);
}

async function prepareCaptureSurface(page, target, capture, deadlineMs, logger) {
  const preparation = {
    viewport: await applyCaptureViewport(page, capture, logger),
    layout: null,
    hiddenOverlayCount: 0,
    timeframe: null,
    screenshotTarget: capture?.screenshotTarget || "page",
  };

  if (!isHyperliquidCapture(target, capture)) {
    return preparation;
  }

  const hiddenOverlayCount = await hideElementsByText(
    page,
    Array.isArray(capture?.hideTextIncludes) && capture.hideTextIncludes.length
      ? capture.hideTextIncludes
      : ["Announcements", "Max leverage updated", "New listing:", "Added spot"],
    logger
  );
  preparation.hiddenOverlayCount = hiddenOverlayCount;
  preparation.timeframe = await setHyperliquidTimeframe(page, capture?.timeframe, deadlineMs, logger);
  preparation.hiddenOverlayCount += await hideElementsByText(
    page,
    Array.isArray(capture?.hideTextIncludes) && capture.hideTextIncludes.length
      ? capture.hideTextIncludes
      : ["Announcements", "Max leverage updated", "New listing:", "Added spot"],
    logger
  );
  preparation.layout = await expandHyperliquidChartLayout(page, capture, deadlineMs, logger);

  const settleMs = Math.max(0, asNumber(capture?.settleMs, 800));
  if (settleMs > 0) {
    await sleepWithDeadline(settleMs, deadlineMs);
  }
  return preparation;
}

async function buildScreenshotOptions(page, capture, deadlineMs) {
  const options = {
    fullPage: !!capture?.fullPage,
    scale: "device",
  };

  if (capture?.screenshotTarget === "tradingview-chart") {
    const clip = await resolveTradingViewChartClip(page, capture, deadlineMs);
    if (clip) {
      delete options.fullPage;
      options.clip = clip;
      return options;
    }
  }

  if (capture?.screenshotTarget === "tradingview-iframe") {
    const clip = await resolveTradingViewClip(page, capture, deadlineMs);
    if (clip) {
      delete options.fullPage;
      options.clip = clip;
    }
  }
  return options;
}

async function capturePageText(page) {
  const value = await page.evaluate(() => {
    const text = document.body ? document.body.innerText || document.body.textContent || "" : "";
    return {
      title: document.title || "",
      url: location.href,
      text,
    };
  });
  return {
    mode: "page_text",
    value,
  };
}

async function captureSnapshot(page, timeoutMs) {
  let client = null;
  let timer = null;
  try {
    client = await page.context().newCDPSession(page);
    await client.send("Accessibility.enable").catch(() => {});
    const snapshotPromise = client
      .send("Accessibility.getFullAXTree")
      .then((result) => ({ kind: "result", result }))
      .catch((error) => ({ kind: "error", error }));

    const timeoutPromise =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? new Promise((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
          })
        : null;

    const outcome = timeoutPromise ? await Promise.race([snapshotPromise, timeoutPromise]) : await snapshotPromise;
    if (outcome?.kind === "timeout") {
      if (client) {
        await client.detach().catch(() => {});
        client = null;
      }
      await Promise.race([snapshotPromise, sleep(100)]).catch(() => {});
      return {
        error: `Accessibility snapshot timed out after ${timeoutMs}ms`,
      };
    }
    if (outcome?.kind === "error") {
      return {
        error: toErrorMessage(outcome.error),
      };
    }
    return {
      source: "cdp.Accessibility.getFullAXTree",
      ...(outcome?.result || {}),
    };
  } catch (error) {
    return {
      error: toErrorMessage(error),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (client) {
      await client.detach().catch(() => {});
    }
  }
}

function normalizeSelectorInput(selector, locator) {
  if (typeof locator === "string" && locator.trim()) return locator.trim();
  if (typeof selector === "string" && selector.trim()) return selector.trim();
  return "";
}

function normalizeQueryMode(spec) {
  if (typeof spec?.mode === "string" && spec.mode.trim()) return spec.mode.trim();
  if (typeof spec?.property === "string" && spec.property.trim()) return "property";
  if (typeof spec?.attribute === "string" && spec.attribute.trim()) return "attribute";
  return "text";
}

function normalizeQueryValue(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function applyPatternFilter(value, spec) {
  if (!spec?.pattern) return value;
  const regex = new RegExp(String(spec.pattern), typeof spec.flags === "string" ? spec.flags : "");
  if (Array.isArray(value)) {
    return value
      .map((entry) => {
        const match = regex.exec(normalizeQueryValue(entry));
        regex.lastIndex = 0;
        return match ? match[0] : "";
      })
      .filter(Boolean);
  }
  const match = regex.exec(normalizeQueryValue(value));
  regex.lastIndex = 0;
  return match ? match[0] : "";
}

async function waitForSelectorIfNeeded(locator, spec) {
  const timeoutMs = asNumber(spec?.timeoutMs, 0);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
  await locator.first().waitFor({ state: "attached", timeout: timeoutMs });
}

async function readLocatorValue(locator, spec, count) {
  const queryMode = normalizeQueryMode(spec);
  const index = Math.max(0, asNumber(spec?.index, 0));
  const limit = Math.max(1, asNumber(spec?.limit, 1));
  const sliceEnd = Math.min(count, index + limit);
  const results = [];

  for (let cursor = index; cursor < sliceEnd; cursor += 1) {
    const handle = locator.nth(cursor);
    if (queryMode === "html") {
      results.push(await handle.evaluate((element) => element.outerHTML || element.innerHTML || ""));
      continue;
    }
    if (queryMode === "attribute") {
      results.push((await handle.getAttribute(String(spec?.attribute || ""))) || "");
      continue;
    }
    if (queryMode === "property") {
      const propertyName = String(spec?.property || "");
      results.push(
        await handle.evaluate((element, key) => {
          if (!key) return "";
          const value = element?.[key];
          if (value == null) return "";
          return typeof value === "string" ? value : JSON.stringify(value);
        }, propertyName)
      );
      continue;
    }
    results.push(
      await handle.evaluate((element) => ("innerText" in element ? element.innerText || element.textContent || "" : element.textContent || ""))
    );
  }

  const value = limit === 1 ? results[0] || "" : results;
  return applyPatternFilter(value, spec);
}

async function captureSelector(page, spec) {
  const raw = normalizeSelectorInput(spec?.selector, spec?.locator);
  const mode = normalizeQueryMode(spec);
  const output = {
    ...spec,
  };
  if (!raw) {
    output.error = "missing selector";
    return output;
  }

  try {
    const locator = page.locator(raw);
    let count = await locator.count();
    if (count === 0) {
      try {
        await waitForSelectorIfNeeded(locator, spec);
      } catch {}
      count = await locator.count();
    }
    if (mode === "exists") {
      output.result = {
        value: {
          exists: count > 0,
          count,
        },
      };
      return output;
    }
    if (count === 0) {
      output.result = "";
      return output;
    }
    output.result = await readLocatorValue(locator, spec, count);
    return output;
  } catch (error) {
    output.error = error instanceof Error ? error.message : String(error);
    return output;
  }
}

async function captureSelectors(page, selectorSpecs) {
  const output = {};
  for (const spec of Array.isArray(selectorSpecs) ? selectorSpecs : []) {
    const key = slugify(spec?.name || spec?.selector || spec?.locator || "selector", "selector");
    output[key] = await captureSelector(page, spec);
  }
  return output;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    showUsage();
    return;
  }

  const defaults = {
    outputDir: "artifacts/hyperliquid-snapshots",
    cdpUrl: DEFAULT_CDP_URL,
    target: {
      tabId: null,
      urlIncludes: null,
      titleIncludes: null,
      urlRegex: null,
      titleRegex: null,
      openUrl: null,
      openUrlAlternates: [],
    },
    capture: {
      count: 1,
      intervalMs: 0,
      fullPage: false,
      timeframe: null,
      viewport: null,
      screenshotTarget: "page",
      clipPadding: 0,
      hideTextIncludes: [],
      prepareMode: null,
      settleMs: 800,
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
      findPageTimeoutMs: DEFAULT_FIND_PAGE_TIMEOUT_MS,
      captureTimeoutMs: DEFAULT_CAPTURE_TIMEOUT_MS,
      overallTimeoutMs: DEFAULT_OVERALL_TIMEOUT_MS,
      hardTimeoutMs: HARD_OVERALL_TIMEOUT_MS,
      runtimeEventTimeoutMs: DEFAULT_RUNTIME_EVENT_TIMEOUT_MS,
    },
    runtimeEvent: null,
    selectors: [],
  };

  const configPath = args.config ? resolvePathMaybeRelative(args.config, process.cwd()) : null;
  const fileConfig = configPath ? readJsonFile(configPath) : {};
  const config = applyArgOverrides(mergeConfig(defaults, fileConfig), args);
  if (!config.target.openUrl) {
    config.target.openUrl = inferTargetOpenUrl(config);
  }
  if (!Array.isArray(config.target.openUrlAlternates) || !config.target.openUrlAlternates.length) {
    config.target.openUrlAlternates = inferTargetOpenUrlAlternates(config);
  }

  const logger = createLogger(config.runtime.verbose === true);
  const outputBaseDir = resolvePathMaybeRelative(config.outputDir, PACKAGE_ROOT);
  ensureDir(outputBaseDir);
  const captureCount = Math.max(1, asNumber(config.capture.count, 1));
  const intervalMs = Math.max(0, asNumber(config.capture.intervalMs, 0));
  const deadlineMs = Date.now() + computeOverallTimeoutMs(captureCount, intervalMs, config.runtime);

  const { chromium } = loadPlaywright();
  const cdpUrl = config.cdpUrl || DEFAULT_CDP_URL;
  let browser = null;
  browser = await connectBrowser({ chromium, cdpUrl, runtime: config.runtime, deadlineMs, logger });

  const sessionStartedAt = new Date();
  const sessionSlug = slugify(config.metadata.label || config.metadata.symbol || "capture-session", "capture-session");
  const sessionDir = join(outputBaseDir, `${formatTimestamp(sessionStartedAt)}-${sessionSlug}-${uniqueSuffix()}`);
  ensureDir(sessionDir);
  const manifestPath = join(sessionDir, "manifest.jsonl");

  writeJson(join(sessionDir, "session.json"), {
    collector: "cdp",
    sessionStartedAt: sessionStartedAt.toISOString(),
    configPath,
    outputDir: sessionDir,
    backend: "cdp",
    cdpUrl: redactUrl(cdpUrl),
    target: config.target,
    capture: config.capture,
    metadata: config.metadata,
  });

  try {
    for (let index = 0; index < captureCount; index += 1) {
      const capturedAt = new Date();
      const captureId = `${formatTimestamp(capturedAt)}-${String(index + 1).padStart(3, "0")}-${uniqueSuffix()}`;
      const captureDir = join(sessionDir, captureId);
      const tempCaptureDir = join(sessionDir, `.${captureId}.tmp`);
      ensureDir(tempCaptureDir);
      let openedFallback = false;

      const { page, created, selectionWarning } = await withRetries({
        stage: "find_page",
        attempts: Math.max(1, asNumber(config.runtime.maxAttempts, DEFAULT_MAX_ATTEMPTS)),
        delayMs: Math.max(100, asNumber(config.runtime.retryDelayMs, DEFAULT_RETRY_DELAY_MS)),
        deadlineMs,
        logger,
        operation: async () => {
          const timeoutMs = boundedTimeout(deadlineMs, asNumber(config.runtime.findPageTimeoutMs, DEFAULT_FIND_PAGE_TIMEOUT_MS));
          return await resolvePage(browser, config.target, logger, {
            timeoutMs,
            allowFallbackOpen: !openedFallback,
            onBeforeOpenFallback() {
              openedFallback = true;
            },
          });
        },
      });
      await stabilizePage(page);
      const preparation = await prepareCaptureSurface(page, config.target, config.capture, deadlineMs, logger);
      const pageRecord = await getPageRecord(page);

      const tempScreenshotPath = join(tempCaptureDir, "chart.png");
      const screenshotPath = join(captureDir, "chart.png");
      const runtimeEvent = resolveRuntimeEvent(config.runtimeEvent, {
        captureIndex: index,
        captureCount,
        capturedAt: capturedAt.toISOString(),
        defaultTimeoutMs: asNumber(config.runtime.runtimeEventTimeoutMs, DEFAULT_RUNTIME_EVENT_TIMEOUT_MS),
        tabId: pageRecord.id,
        tabIdKind: pageRecord.idKind,
        targetId: pageRecord.targetId,
      });

      try {
        assertPageMatchesTarget(pageRecord, config.target);
        const screenshotOptions = await buildScreenshotOptions(page, config.capture, deadlineMs);
        await page.screenshot({
          path: tempScreenshotPath,
          timeout: boundedTimeout(deadlineMs, asNumber(config.runtime.captureTimeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS)),
          ...screenshotOptions,
        });
        assertPngArtifact(tempScreenshotPath);

        const captureWarnings = [];
        const optionalTimeoutMs = boundedTimeout(deadlineMs, asNumber(config.runtime.captureTimeoutMs, DEFAULT_CAPTURE_TIMEOUT_MS));
        if (selectionWarning) {
          captureWarnings.push({ stage: "find_page", warning: selectionWarning });
        }
        let pageInfo = null;
        if (config.capture.includePageText !== false) {
          try {
            pageInfo = await withSoftTimeout(
              () => capturePageText(page),
              optionalTimeoutMs,
              `Page text capture timed out after ${optionalTimeoutMs}ms`
            );
          } catch (error) {
            captureWarnings.push({ stage: "capture_page_text", error: toErrorMessage(error) });
          }
        }
        let selectorResults = {};
        try {
          selectorResults = await withSoftTimeout(
            () => captureSelectors(page, config.selectors),
            optionalTimeoutMs,
            `Selector capture timed out after ${optionalTimeoutMs}ms`
          );
        } catch (error) {
          captureWarnings.push({ stage: "capture_selectors", error: toErrorMessage(error) });
        }
        const snapshot =
          config.capture.includeSnapshot === false ? null : await captureSnapshot(page, optionalTimeoutMs);
        const currentTitle = pageRecord.title;
        const currentUrl = pageRecord.url;
        const status =
          config.capture.includeStatus === false
            ? null
            : {
                backend: "cdp",
                cdpUrl: redactUrl(cdpUrl),
                contextCount: browser.contexts().length,
                pageCount: (await listPages(browser)).length,
              };

        if (pageInfo != null) {
          writeJson(join(tempCaptureDir, "page-text.json"), pageInfo);
        }
        if (typeof pageInfo?.value?.text === "string" && pageInfo.value.text.trim()) {
          writeFileSync(join(tempCaptureDir, "page-text.txt"), pageInfo.value.text + "\n", "utf8");
        }
        writeJson(join(tempCaptureDir, "selectors.json"), selectorResults);
        if (snapshot != null) {
          writeJson(join(tempCaptureDir, "snapshot.json"), snapshot);
        }
        if (runtimeEvent != null) {
          writeJson(join(tempCaptureDir, "runtime-event.json"), runtimeEvent);
        }

        const metadata = {
          collectorVersion: 1,
          collector: "cdp",
          captureId,
          capturedAt: capturedAt.toISOString(),
          source: config.metadata.source,
          label: config.metadata.label,
          symbol: config.metadata.symbol,
          signalContext: config.metadata.signalContext,
          notes: config.metadata.notes,
          runtimeEvent,
          tab: {
            id: pageRecord.id,
            idKind: pageRecord.idKind,
            targetId: pageRecord.targetId,
            windowId: pageRecord.windowId,
            active: pageRecord.active,
            title: currentTitle,
            url: currentUrl,
          },
          status,
          outputs: {
            screenshotPath,
            snapshotPath: snapshot != null ? join(captureDir, "snapshot.json") : null,
            pageTextPath: pageInfo != null ? join(captureDir, "page-text.json") : null,
            plainTextPath: pageInfo != null ? join(captureDir, "page-text.txt") : null,
            selectorResultsPath: join(captureDir, "selectors.json"),
            runtimeEventPath: runtimeEvent != null ? join(captureDir, "runtime-event.json") : null,
          },
          screenshot: {
            method: "playwright.connectOverCDP",
            result: {
              saved: screenshotPath,
              viewport: preparation.viewport,
              timeframe: preparation.timeframe?.timeframe || normalizeTimeframe(config.capture.timeframe),
              hiddenOverlayCount: preparation.hiddenOverlayCount,
              target: preparation.screenshotTarget,
              clip: screenshotOptions.clip || null,
            },
          },
          pageTextSummary:
            pageInfo == null
              ? null
              : {
                  title: pageInfo?.value?.title || "",
                  url: pageInfo?.value?.url || "",
                  textLength: typeof pageInfo?.value?.text === "string" ? pageInfo.value.text.length : 0,
                },
          warnings: captureWarnings.length ? captureWarnings : null,
          guardrails: [
            "Use UI captures for visual confirmation, labeling, and model datasets.",
            "Do not treat browser DOM as the single source of truth for trading decisions.",
            "Keep execution on exchange APIs, websocket feeds, or other structured runtime data paths.",
          ],
        };

        writeJson(join(tempCaptureDir, "metadata.json"), metadata);
        renameSync(tempCaptureDir, captureDir);
        appendJsonLine(manifestPath, metadata);

        console.log(`[capture ${index + 1}/${captureCount}] ${captureDir}`);
        console.log(`  title=${currentTitle}`);
        console.log(`  screenshot=${screenshotPath}`);

        await closePageWithDeadline(page, created, deadlineMs, logger);
      } catch (error) {
        await closePageWithDeadline(page, created, deadlineMs, logger);
        removeDirIfExists(tempCaptureDir);
        throw error;
      }

      if (index + 1 < captureCount && intervalMs > 0) {
        await sleepWithDeadline(intervalMs, deadlineMs);
      }
    }

    console.log(`Saved snapshot collection to ${sessionDir}`);
  } finally {
    // For connectOverCDP, Browser.close() disconnects Playwright from the CDP
    // websocket without shutting down the remote Chromium container.
    await disconnectBrowserWithDeadline(browser, deadlineMs, logger);
  }
}

main()
  .then(() => {
    process.stdout.write("", () => process.exit(0));
  })
  .catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  });
