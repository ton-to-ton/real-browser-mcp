#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { resolveHyperliquidTradeTarget } from "./hyperliquid-route-targets.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const DEFAULT_OUT_ROOT = resolve(PACKAGE_ROOT, ".tmp/docker-chart-e2e");
const DEFAULT_CASE_TIMEOUT_MS = 180000;
const CONTAINER_ROOT = "/workspace";

function verifiedRun(configPath, extra = {}) {
  const configName = basename(configPath).replace(/-config\.json$/i, "");
  const outputLeaf = configName.replace(/-snapshot$/i, "").replace(/-sequence$/i, "");
  return {
    configPath,
    expectedConfigOutputDir: `artifacts/hyperliquid-snapshots/${outputLeaf}`,
    ...extra,
  };
}

const VERIFIED_RUNS = [
  verifiedRun("examples/hyperliquid-symbols/hype-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/hype-snapshot-config.json", { caseName: "hype-5m", extraArgs: ["--timeframe", "5m"], expectedTimeframe: "5m" }),
  verifiedRun("examples/hyperliquid-symbols/hype-snapshot-config.json", { caseName: "hype-1d", extraArgs: ["--timeframe", "1d"], expectedTimeframe: "1d" }),
  verifiedRun("examples/hyperliquid-symbols/hype-sequence-config.json", {
    caseName: "hype-sequence",
    extraArgs: ["--count", "3", "--interval-ms", "25"],
    expectedCaptureCount: 3,
    expectedTimeframe: "1h",
  }),
  verifiedRun("examples/hyperliquid-symbols/btc-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/eth-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/sol-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/sui-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/xrp-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/spx-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/gold-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/gld-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/slv-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/sp500-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/spy-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/qqq-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/qqqm-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/wtioil-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/xyz100-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/aapl-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/amzn-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/meta-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/msft-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/googl-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/hood-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/crcl-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/thbill-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/tsla-snapshot-config.json"),
  verifiedRun("examples/hyperliquid-symbols/nvda-snapshot-config.json"),
];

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

function resolveRunList(args) {
  if (typeof args.configs === "string" && args.configs.trim()) {
    return args.configs
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => ({ configPath: resolve(PACKAGE_ROOT, value) }));
  }
  return VERIFIED_RUNS.map((runSpec) => ({
    ...runSpec,
    configPath: resolve(PACKAGE_ROOT, runSpec.configPath),
  }));
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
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
        if (!entry.name.startsWith(".")) stack.push(fullPath);
        continue;
      }
      if (!entry.isFile() || entry.name !== "chart.png") continue;
      const stats = statSync(fullPath);
      results.push({ path: fullPath, mtimeMs: stats.mtimeMs });
    }
  }
  return results.sort((left, right) => right.mtimeMs - left.mtimeMs);
}

function run(command, args, label, { timeoutMs = DEFAULT_CASE_TIMEOUT_MS } = {}) {
  const result = spawnSync(command, args, {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    env: process.env,
    timeout: timeoutMs,
  });
  if (result.error) {
    throw new Error(
      `[${label}] failed\n${result.stdout || ""}${result.stderr || ""}${result.error?.message ? `\n${result.error.message}` : ""}`.trim()
    );
  }
  if (result.status !== 0) {
    throw new Error(`[${label}] failed\n${result.stdout || ""}${result.stderr || ""}`.trim());
  }
  return result.stdout;
}

function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

function caseNameFromConfig(configPath) {
  return basename(configPath).replace(/-snapshot-config\.json$/i, "");
}

function assertConfigShape({ caseName, configPath, config, expectedConfigOutputDir }) {
  const configOutputDir = typeof config?.outputDir === "string" ? config.outputDir.trim() : "";
  if (!configOutputDir) {
    throw new Error(`[${caseName}] config outputDir is missing in ${configPath}`);
  }
  if (expectedConfigOutputDir && resolve(PACKAGE_ROOT, configOutputDir) !== resolve(PACKAGE_ROOT, expectedConfigOutputDir)) {
    throw new Error(
      `[${caseName}] config outputDir mismatch expected=${expectedConfigOutputDir} actual=${configOutputDir}`
    );
  }

  if (String(config?.target?.urlIncludes || "").includes("app.hyperliquid.xyz/trade") && typeof config?.metadata?.symbol === "string") {
    const resolvedTarget = resolveHyperliquidTradeTarget(config.metadata.symbol);
    if (config?.target?.openUrl && resolvedTarget.openUrl !== config.target.openUrl) {
      throw new Error(
        `[${caseName}] config openUrl mismatch for symbol=${config.metadata.symbol} expected=${resolvedTarget.openUrl} actual=${config.target.openUrl}`
      );
    }
    const allowedTitleIncludes = [resolvedTarget.titleIncludes];
    if (resolvedTarget.titleIncludes && resolvedTarget.titleIncludes.includes("/") && resolvedTarget.openUrlAlternates?.length) {
      allowedTitleIncludes.push(resolvedTarget.titleIncludes.split("/", 1)[0]);
    }
    if (config?.target?.titleIncludes && !allowedTitleIncludes.includes(config.target.titleIncludes)) {
      throw new Error(
        `[${caseName}] config titleIncludes mismatch for symbol=${config.metadata.symbol} expected one of ${JSON.stringify(
          [...new Set(allowedTitleIncludes)]
        )} actual=${config.target.titleIncludes}`
      );
    }
  }
}

function expectedTitleCandidates(config, expectedSymbol) {
  const expectedTitle = config?.target?.titleIncludes || expectedSymbol || "";
  if (!expectedTitle) return [];
  const candidates = [expectedTitle];
  const inferredAlternates =
    Array.isArray(config?.target?.openUrlAlternates) && config.target.openUrlAlternates.length
      ? config.target.openUrlAlternates
      : expectedSymbol
        ? resolveHyperliquidTradeTarget(expectedSymbol).openUrlAlternates || []
        : [];
  if (inferredAlternates.length && expectedTitle.includes("/")) {
    candidates.push(expectedTitle.split("/", 1)[0]);
  }
  return [...new Set(candidates)];
}

function expectedOpenUrlCandidates(config, expectedSymbol) {
  const explicitOpenUrl = typeof config?.target?.openUrl === "string" ? config.target.openUrl.trim() : "";
  const explicitAlternates = Array.isArray(config?.target?.openUrlAlternates)
    ? config.target.openUrlAlternates.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  const inferredAlternates = expectedSymbol
    ? (() => {
        const target = resolveHyperliquidTradeTarget(expectedSymbol);
        return [target.openUrl, ...(Array.isArray(target.openUrlAlternates) ? target.openUrlAlternates : [])].filter(Boolean);
      })()
    : [];
  return [...new Set([explicitOpenUrl, ...explicitAlternates, ...inferredAlternates].filter(Boolean))];
}

function assertCaseOutput({ caseName, config, latest, metadata, expectedTimeframe }) {
  const expectedSymbol = config?.metadata?.symbol || null;
  const titleCandidates = expectedTitleCandidates(config, expectedSymbol);
  const openUrlCandidates = expectedOpenUrlCandidates(config, expectedSymbol);
  if (expectedSymbol && metadata.symbol !== expectedSymbol) {
    throw new Error(`[${caseName}] metadata symbol mismatch expected=${expectedSymbol} actual=${metadata.symbol}`);
  }
  if (titleCandidates.length && !titleCandidates.some((value) => String(metadata?.tab?.title || "").includes(value))) {
    throw new Error(
      `[${caseName}] tab title mismatch expected one of ${JSON.stringify(titleCandidates)} actual=${metadata?.tab?.title || ""}`
    );
  }
  if (openUrlCandidates.length && !openUrlCandidates.some((value) => String(metadata?.tab?.url || "").startsWith(value))) {
    throw new Error(
      `[${caseName}] tab url mismatch expected one of ${JSON.stringify(openUrlCandidates)} actual=${metadata?.tab?.url || ""}`
    );
  }

  const screenshotResult = metadata?.screenshot?.result || {};
  if (expectedTimeframe && screenshotResult.timeframe !== expectedTimeframe) {
    throw new Error(`[${caseName}] timeframe mismatch expected=${expectedTimeframe} actual=${screenshotResult.timeframe || null}`);
  }
  if (expectedTimeframe && latest.timeframe !== expectedTimeframe) {
    throw new Error(`[${caseName}] latest timeframe mismatch expected=${expectedTimeframe} actual=${latest.timeframe || null}`);
  }

  if (config?.capture?.screenshotTarget === "tradingview-chart") {
    if (screenshotResult.target !== "tradingview-chart") {
      throw new Error(`[${caseName}] screenshot target mismatch expected=tradingview-chart actual=${screenshotResult.target || null}`);
    }
    if (!Number.isFinite(Number(screenshotResult.hiddenOverlayCount)) || Number(screenshotResult.hiddenOverlayCount) < 0) {
      throw new Error(`[${caseName}] hidden overlay count is invalid ${screenshotResult.hiddenOverlayCount}`);
    }
    if (!(Number(latest.width) >= 1200 && Number(latest.height) >= 550)) {
      throw new Error(`[${caseName}] chart dimensions too small ${latest.width}x${latest.height}`);
    }
  }

  if (config?.runtimeEvent && (!metadata?.runtimeEvent || typeof metadata.runtimeEvent !== "object")) {
    throw new Error(`[${caseName}] runtime event payload missing from metadata`);
  }

  if (!existsSync(resolve(PACKAGE_ROOT, latest.chartPath))) {
    throw new Error(`[${caseName}] chart path does not exist ${latest.chartPath}`);
  }
}

function runDefaultLatestSmoke(timeoutMs) {
  const configPath = resolve(PACKAGE_ROOT, "examples/hyperliquid-symbols/hype-snapshot-config.json");
  const config = readJson(configPath);
  assertConfigShape({
    caseName: "default-latest-smoke",
    configPath,
    config,
    expectedConfigOutputDir: "artifacts/hyperliquid-snapshots/hype",
  });
  run(
    process.execPath,
    [resolve(PACKAGE_ROOT, "scripts/capture-docker-collect.mjs"), "--config", relative(PACKAGE_ROOT, configPath).replace(/\\/g, "/"), "--label", "e2e-default-latest"],
    "capture:default-latest-smoke",
    { timeoutMs }
  );
  const latest = JSON.parse(
    run(process.execPath, [resolve(PACKAGE_ROOT, "scripts/latest-chart-artifact.mjs"), "--config", configPath], "latest:default-latest-smoke", {
      timeoutMs,
    })
  );
  const metadata = readJson(resolve(PACKAGE_ROOT, latest.metadataPath));
  assertCaseOutput({
    caseName: "default-latest-smoke",
    config,
    latest,
    metadata,
    expectedTimeframe: config?.capture?.timeframe || null,
  });
  return {
    caseName: "default-latest-smoke",
    symbol: metadata.symbol,
    title: metadata?.tab?.title || null,
    timeframe: latest.timeframe,
    chartPath: latest.chartPath,
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const outRoot = resolve(args["out-root"] || DEFAULT_OUT_ROOT);
  const caseTimeoutMs = Number(args["case-timeout-ms"]) > 0 ? Number(args["case-timeout-ms"]) : DEFAULT_CASE_TIMEOUT_MS;
  const runSpecs = resolveRunList(args);

  ensureDir(outRoot);
  run(process.execPath, [resolve(PACKAGE_ROOT, "scripts/capture-docker-up.mjs"), "--allow-host-unreachable"], "capture:docker:up", {
    timeoutMs: caseTimeoutMs,
  });

  const results = [];
  for (const runSpec of runSpecs) {
    const configPath = runSpec.configPath;
    const config = readJson(configPath);
    const caseName = runSpec.caseName || caseNameFromConfig(configPath);
    const expectedTimeframe = runSpec.expectedTimeframe || config?.capture?.timeframe || null;
    assertConfigShape({ caseName, configPath, config, expectedConfigOutputDir: runSpec.expectedConfigOutputDir });
    const hostOutDir = join(outRoot, caseName);
    const containerOutDir = `${CONTAINER_ROOT}/${relative(PACKAGE_ROOT, hostOutDir).replace(/\\/g, "/")}`;
    const containerConfigPath = relative(PACKAGE_ROOT, configPath).replace(/\\/g, "/");
    rmSync(hostOutDir, { recursive: true, force: true });
    ensureDir(hostOutDir);

    run(
      process.execPath,
      [
        resolve(PACKAGE_ROOT, "scripts/capture-docker-collect.mjs"),
        "--config",
        containerConfigPath,
        "--out-dir",
        containerOutDir,
        ...(Array.isArray(runSpec.extraArgs) ? runSpec.extraArgs : []),
      ],
      `capture:${caseName}`,
      { timeoutMs: caseTimeoutMs }
    );
    const latestRaw = run(
      process.execPath,
      [resolve(PACKAGE_ROOT, "scripts/latest-chart-artifact.mjs"), "--config", configPath, "--out-dir", hostOutDir],
      `latest:${caseName}`,
      { timeoutMs: caseTimeoutMs }
    );
    const latest = JSON.parse(latestRaw);
    const metadata = readJson(resolve(PACKAGE_ROOT, latest.metadataPath));
    assertCaseOutput({ caseName, config, latest, metadata, expectedTimeframe });
    if (Number.isFinite(Number(runSpec.expectedCaptureCount))) {
      const captureCount = walkForChartPngs(hostOutDir).length;
      if (captureCount !== Number(runSpec.expectedCaptureCount)) {
        throw new Error(`[${caseName}] capture count mismatch expected=${runSpec.expectedCaptureCount} actual=${captureCount}`);
      }
    }

    results.push({
      caseName,
      symbol: metadata.symbol,
      title: metadata?.tab?.title || null,
      timeframe: latest.timeframe,
      width: latest.width,
      height: latest.height,
      chartPath: latest.chartPath,
    });
  }

  const defaultLatestSmoke = runDefaultLatestSmoke(caseTimeoutMs);
  console.log(JSON.stringify({ ok: true, cases: results, defaultLatestSmoke }, null, 2));
}

main();
