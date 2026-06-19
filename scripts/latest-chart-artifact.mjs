#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeHyperliquidSymbol, resolveHyperliquidTradeTarget } from "./hyperliquid-route-targets.mjs";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PNG_SIGNATURE = "89504e470d0a1a0a";
const MIN_VISION_WIDTH = 1200;
const MIN_VISION_HEIGHT = 550;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      args[key] = true;
      continue;
    }
    args[key] = next;
    index += 1;
  }
  return args;
}

function walkForChartPngs(startDir) {
  const stack = [startDir];
  const results = [];

  while (stack.length) {
    const currentDir = stack.pop();
    let entries = [];
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue;
        stack.push(fullPath);
        continue;
      }
      if (!entry.isFile() || entry.name !== "chart.png") continue;
      if (!existsSync(join(currentDir, "metadata.json"))) continue;
      const stats = statSync(fullPath);
      results.push({
        path: fullPath,
        mtimeMs: stats.mtimeMs,
      });
    }
  }

  return results.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

function parsePngDimensions(filePath) {
  const buffer = readFileSync(filePath);
  if (buffer.length < 24) {
    throw new Error(`PNG header is too short: ${filePath}`);
  }
  if (buffer.subarray(0, 8).toString("hex") !== PNG_SIGNATURE) {
    throw new Error(`File is not a PNG: ${filePath}`);
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function readJsonIfPresent(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function toRepoRelative(filePath) {
  return relative(ROOT_DIR, filePath) || ".";
}

function resolveMaybeRelative(filePath, baseDir = process.cwd()) {
  if (!filePath) return null;
  return resolve(baseDir, filePath);
}

function readOutputDirFromConfig(configPath) {
  const config = readJsonIfPresent(configPath);
  if (!config || typeof config.outputDir !== "string" || !config.outputDir.trim()) return null;
  return resolveMaybeRelative(config.outputDir, ROOT_DIR);
}

function readExpectedSymbolFromConfig(configPath) {
  const config = readJsonIfPresent(configPath);
  const symbol = config?.metadata?.symbol;
  return typeof symbol === "string" && symbol.trim() ? normalizeHyperliquidSymbol(symbol) : null;
}

function readExpectedOpenUrlsFromConfig(configPath) {
  const config = readJsonIfPresent(configPath);
  const explicitOpenUrl = typeof config?.target?.openUrl === "string" ? config.target.openUrl.trim() : "";
  const explicitAlternates = Array.isArray(config?.target?.openUrlAlternates)
    ? config.target.openUrlAlternates.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  const symbol = typeof config?.metadata?.symbol === "string" && config.metadata.symbol.trim() ? config.metadata.symbol : null;
  const urlIncludes = typeof config?.target?.urlIncludes === "string" ? config.target.urlIncludes.trim() : "";
  const inferredAlternates =
    symbol && urlIncludes.includes("app.hyperliquid.xyz/trade")
      ? (() => {
          const target = resolveHyperliquidTradeTarget(symbol);
          return [target.openUrl, ...(Array.isArray(target.openUrlAlternates) ? target.openUrlAlternates : [])].filter(
            Boolean,
          );
        })()
      : [];
  return [...new Set([explicitOpenUrl, ...explicitAlternates, ...inferredAlternates].filter(Boolean))];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const configPath = args.config ? resolveMaybeRelative(args.config) : null;
  const expectedOpenUrls =
    typeof args.symbol === "string" && args.symbol.trim()
      ? (() => {
          const target = resolveHyperliquidTradeTarget(args.symbol);
          return [target.openUrl, ...(Array.isArray(target.openUrlAlternates) ? target.openUrlAlternates : [])].filter(
            Boolean,
          );
        })()
      : readExpectedOpenUrlsFromConfig(configPath);
  const expectedSymbol =
    typeof args.symbol === "string" && args.symbol.trim()
      ? normalizeHyperliquidSymbol(args.symbol)
      : readExpectedSymbolFromConfig(configPath);
  const baseDir =
    resolveMaybeRelative(args.dir || args["out-dir"], ROOT_DIR) ||
    readOutputDirFromConfig(configPath) ||
    resolve(ROOT_DIR, "artifacts/hyperliquid-snapshots/hype");
  const chartFiles = walkForChartPngs(baseDir).filter((entry) => {
    const metadata = readJsonIfPresent(join(dirname(entry.path), "metadata.json"));
    if (expectedSymbol && metadata?.symbol !== expectedSymbol) return false;
    if (
      expectedOpenUrls.length
      && !expectedOpenUrls.some((expectedOpenUrl) => String(metadata?.tab?.url || "").startsWith(expectedOpenUrl))
    ) {
      return false;
    }
    return true;
  });

  if (!chartFiles.length) {
    console.error(`No finalized chart artifacts found under ${baseDir}`);
    process.exit(1);
  }

  const latestChart = chartFiles[0];
  const captureDir = dirname(latestChart.path);
  const sessionDir = dirname(captureDir);
  const metadataPath = join(captureDir, "metadata.json");
  const pageTextPath = join(captureDir, "page-text.json");
  const metadata = readJsonIfPresent(metadataPath);
  const dimensions = parsePngDimensions(latestChart.path);
  const timeframe =
    metadata?.screenshot?.result?.timeframe ||
    metadata?.runtimeEvent?.captureContext?.timeframe ||
    metadata?.notes?.timeframe ||
    null;

  const result = {
    chartPath: toRepoRelative(latestChart.path),
    chartAbsolutePath: latestChart.path,
    metadataPath: existsSync(metadataPath) ? toRepoRelative(metadataPath) : null,
    pageTextPath: existsSync(pageTextPath) ? toRepoRelative(pageTextPath) : null,
    symbol: metadata?.symbol || expectedSymbol || null,
    captureDir: toRepoRelative(captureDir),
    sessionDir: toRepoRelative(sessionDir),
    capturedAt: new Date(latestChart.mtimeMs).toISOString(),
    timeframe,
    tabTitle: metadata?.tab?.title || null,
    width: dimensions.width,
    height: dimensions.height,
    visionAnalysis: {
      recommended: dimensions.width >= MIN_VISION_WIDTH && dimensions.height >= MIN_VISION_HEIGHT,
      minimumRecommendedWidth: MIN_VISION_WIDTH,
      minimumRecommendedHeight: MIN_VISION_HEIGHT,
      note:
        "Price-structure analysis is usually fine above 1200x550. For small annotations, combine chart.png with metadata.json and page-text.json.",
    },
  };

  console.log(JSON.stringify(result, null, 2));
}

main();
