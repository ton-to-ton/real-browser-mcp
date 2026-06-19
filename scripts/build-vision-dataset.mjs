#!/usr/bin/env node

import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const TOKEN_PATTERN = /[a-z0-9_./%-]+/gi;
const NUMBER_PATTERN = /[-+]?\d+(?:,\d{3})*(?:\.\d+)?/g;
const TOKEN_LIMIT = 512;
const TEXT_PREVIEW_LIMIT = 4000;

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) continue;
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
  node scripts/build-vision-dataset.mjs \
    --input-dir artifacts/hyperliquid-snapshots \
    --output-dir artifacts/vision-datasets/hyperliquid-patterns \
    --label-key label
`);
}

function resolvePathMaybeRelative(filePath) {
  if (!filePath) return null;
  return isAbsolute(filePath) ? filePath : resolve(PACKAGE_ROOT, filePath);
}

function resolveOptionalPath(filePath) {
  const resolved = resolvePathMaybeRelative(filePath);
  if (!resolved || !existsSync(resolved)) return null;
  return resolved;
}

function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function loadQuarantineConfig(filePath) {
  const resolved = resolveOptionalPath(filePath);
  if (!resolved) return { path: null, entries: [] };
  const raw = readJson(resolved);
  const entries = Array.isArray(raw?.entries)
    ? raw.entries
        .filter((entry) => entry && typeof entry === "object")
        .map((entry) => ({
          captureId: entry.captureId ? String(entry.captureId) : null,
          metadataPathContains: entry.metadataPathContains ? String(entry.metadataPathContains) : null,
          label: entry.label ? String(entry.label) : null,
          reason: entry.reason ? String(entry.reason) : "manual quarantine",
        }))
    : [];
  return { path: resolved, entries };
}

function matchQuarantineEntry(record, quarantineConfig) {
  for (const entry of quarantineConfig.entries) {
    if (entry.captureId && entry.captureId !== record.captureId) continue;
    if (entry.label && entry.label !== record.labelCanonical) continue;
    if (entry.metadataPathContains && !String(record.metadataPath || "").includes(entry.metadataPathContains)) continue;
    return entry;
  }
  return null;
}

function walk(dirPath) {
  const output = [];
  if (!existsSync(dirPath)) return output;
  for (const entry of readdirSync(dirPath)) {
    const fullPath = join(dirPath, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      output.push(...walk(fullPath));
      continue;
    }
    output.push(fullPath);
  }
  return output;
}

function getByPath(value, dottedPath) {
  if (!dottedPath) return null;
  const parts = String(dottedPath).split(".");
  let current = value;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return null;
    current = current[part];
  }
  return current;
}

function stableBucket(seed) {
  const hash = createHash("sha1").update(seed).digest("hex");
  const slice = hash.slice(0, 8);
  return Number.parseInt(slice, 16) / 0xffffffff;
}

function stableSortKey(seed) {
  return createHash("sha1").update(seed).digest("hex");
}

function toJsonl(records) {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");
}

function slugify(value, fallback = "selector") {
  const normalized = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || fallback;
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function tokenizeText(value) {
  return normalizeText(value).toLowerCase().match(TOKEN_PATTERN) || [];
}

function countNumbers(value) {
  return (String(value || "").match(NUMBER_PATTERN) || []).length;
}

function buildFeatureBundle() {
  return {
    numeric: {},
    tokens: [],
    textParts: [],
    textFieldCount: 0,
    numericFieldCount: 0,
  };
}

function finalizeFeatureBundle(bundle) {
  bundle.numeric.text_field_count = bundle.textFieldCount;
  bundle.numeric.numeric_field_count = bundle.numericFieldCount;
  return {
    numeric: bundle.numeric,
    tokens: bundle.tokens.slice(0, TOKEN_LIMIT),
    textPreview: bundle.textParts.join("\n").slice(0, TEXT_PREVIEW_LIMIT),
  };
}

function addTextFeature(bundle, key, value) {
  const normalized = normalizeText(value);
  if (!normalized) return;
  const slug = slugify(key, "field");
  bundle.numeric[`text_length__${slug}`] = normalized.length;
  bundle.numeric[`number_count__${slug}`] = countNumbers(normalized);
  bundle.tokens.push(`field_${slug}`);
  bundle.tokens.push(...tokenizeText(slug));
  bundle.tokens.push(...tokenizeText(normalized));
  bundle.textParts.push(`${slug} ${normalized}`);
  bundle.textFieldCount += 1;
}

function addNumericFeature(bundle, key, value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return;
  const slug = slugify(key, "metric");
  bundle.numeric[`value__${slug}`] = parsed;
  bundle.tokens.push(`metric_${slug}`);
  bundle.numericFieldCount += 1;
}

function collectSelectorFeatures(selectorResults) {
  if (!selectorResults || typeof selectorResults !== "object") {
    return null;
  }

  const bundle = buildFeatureBundle();
  let selectorCount = 0;
  let textSelectorCount = 0;
  let existsTrueCount = 0;
  let downloadLinkSelectorCount = 0;
  let downloadLinkPresentCount = 0;
  let downloadLinkCountTotal = 0;
  let socialPostLinkSelectorCount = 0;
  let socialPostLinkPresentCount = 0;
  let socialPostLinkCountTotal = 0;
  let socialMediaSelectorCount = 0;
  let socialMediaPresentCount = 0;
  let socialMediaCountTotal = 0;

  for (const [rawName, entry] of Object.entries(selectorResults)) {
    if (!entry || typeof entry !== "object") continue;
    selectorCount += 1;
    const name = slugify(entry.name || rawName || "selector", slugify(rawName, "selector"));
    const isDownloadLinkSelector = /(download.*link|attachment.*link|document.*link|file.*link)/.test(name);
    const isSocialPostLinkSelector = /(post.*link|status.*link|thread.*link|tweet.*link|reel.*link)/.test(name);
    const isSocialMediaSelector = /(media.*(image|video|photo)|.*(image|video|photo)s?$)/.test(name);
    bundle.numeric[`present__${name}`] = 1;
    bundle.tokens.push(`selector_${name}`);
    if (entry.mode) bundle.tokens.push(`mode_${slugify(entry.mode, "mode")}`);

    const result = entry.result;
    if (typeof result === "string") {
      const normalized = normalizeText(result);
      bundle.numeric[`text_length__${name}`] = normalized.length;
      bundle.numeric[`line_count__${name}`] = String(result).split(/\n+/).filter(Boolean).length;
      bundle.numeric[`number_count__${name}`] = countNumbers(result);
      if (normalized) {
        textSelectorCount += 1;
        bundle.textParts.push(`${name} ${normalized}`);
        bundle.tokens.push(...tokenizeText(name));
        bundle.tokens.push(...tokenizeText(normalized));
      }
      continue;
    }

    if (!result || typeof result !== "object") continue;

    const value = result.value && typeof result.value === "object" ? result.value : null;
    if (value && typeof value.exists === "boolean") {
      bundle.numeric[`exists__${name}`] = value.exists ? 1 : 0;
      if (value.exists) existsTrueCount += 1;
      if (typeof value.count === "number" && Number.isFinite(value.count)) {
        bundle.numeric[`count__${name}`] = value.count;
      }
      if (isDownloadLinkSelector) {
        downloadLinkSelectorCount += 1;
        if (value.exists) downloadLinkPresentCount += 1;
        if (typeof value.count === "number" && Number.isFinite(value.count)) {
          downloadLinkCountTotal += value.count;
        }
      }
      if (isSocialPostLinkSelector) {
        socialPostLinkSelectorCount += 1;
        if (value.exists) socialPostLinkPresentCount += 1;
        if (typeof value.count === "number" && Number.isFinite(value.count)) {
          socialPostLinkCountTotal += value.count;
        }
      }
      if (isSocialMediaSelector) {
        socialMediaSelectorCount += 1;
        if (value.exists) socialMediaPresentCount += 1;
        if (typeof value.count === "number" && Number.isFinite(value.count)) {
          socialMediaCountTotal += value.count;
        }
      }
      bundle.tokens.push(value.exists ? `exists_${name}` : `missing_${name}`);
      continue;
    }

    const fallbackText = normalizeText(JSON.stringify(result));
    if (!fallbackText) continue;
    textSelectorCount += 1;
    bundle.numeric[`text_length__${name}`] = fallbackText.length;
    bundle.numeric[`number_count__${name}`] = countNumbers(fallbackText);
    bundle.textParts.push(`${name} ${fallbackText}`);
    bundle.tokens.push(...tokenizeText(name));
    bundle.tokens.push(...tokenizeText(fallbackText));
  }

  bundle.numeric.selector_count = selectorCount;
  bundle.numeric.text_selector_count = textSelectorCount;
  bundle.numeric.exists_true_count = existsTrueCount;
  if (downloadLinkSelectorCount > 0) {
    bundle.numeric.download_link_selector_count = downloadLinkSelectorCount;
    bundle.numeric.download_link_present_count = downloadLinkPresentCount;
    bundle.numeric.download_link_count_total = downloadLinkCountTotal;
    bundle.tokens.push(`download_links_${downloadLinkCountTotal > 0 ? "present" : "missing"}`);
  }
  if (socialPostLinkSelectorCount > 0) {
    bundle.numeric.social_post_link_selector_count = socialPostLinkSelectorCount;
    bundle.numeric.social_post_link_present_count = socialPostLinkPresentCount;
    bundle.numeric.social_post_link_count_total = socialPostLinkCountTotal;
    bundle.tokens.push(`social_post_links_${socialPostLinkCountTotal > 0 ? "present" : "missing"}`);
  }
  if (socialMediaSelectorCount > 0) {
    bundle.numeric.social_media_selector_count = socialMediaSelectorCount;
    bundle.numeric.social_media_present_count = socialMediaPresentCount;
    bundle.numeric.social_media_count_total = socialMediaCountTotal;
    bundle.tokens.push(`social_media_${socialMediaCountTotal > 0 ? "present" : "missing"}`);
  }
  return finalizeFeatureBundle(bundle);
}

function collectContextFeatures(metadata, runtimeEventOverride = null) {
  if (!metadata || typeof metadata !== "object") {
    return null;
  }

  const runtimeEvent =
    runtimeEventOverride && typeof runtimeEventOverride === "object"
      ? runtimeEventOverride
      : metadata.runtimeEvent && typeof metadata.runtimeEvent === "object"
        ? metadata.runtimeEvent
        : null;

  const bundle = buildFeatureBundle();
  addTextFeature(bundle, "symbol", metadata.symbol);
  addTextFeature(bundle, "signal_context", metadata.signalContext);
  addTextFeature(bundle, "notes", metadata.notes);
  addTextFeature(bundle, "source", metadata.source);
  addTextFeature(bundle, "tab_title", metadata?.tab?.title || metadata.tabTitle || "");
  addNumericFeature(bundle, "has_runtime_event", runtimeEvent ? 1 : 0);

  const notePatternHint = extractKnownPattern(metadata.notes, metadata.signalContext);
  if (notePatternHint) {
    addTextFeature(bundle, "note_pattern_hint", notePatternHint);
  }

  if (runtimeEvent) {
    const hypercoin = runtimeEvent.hypercoin && typeof runtimeEvent.hypercoin === "object" ? runtimeEvent.hypercoin : null;
    const runtimeTypeSlug = slugify(runtimeEvent.type, "");
    const runtimeSetupLabel = composeSetupLabel(
      runtimeEvent.setup_type || hypercoin?.setup_type || "",
      runtimeEvent.side || hypercoin?.side || "",
    );
    const runtimeStage = eventStage(runtimeTypeSlug);
    const runtimePatternHint = extractKnownPattern(
      runtimeEvent.type,
      runtimeEvent.signalContext,
      runtimeEvent.reason,
      runtimeEvent.setup_type,
      runtimeSetupLabel,
    );
    const runtimeTradeMetricCount = countDefinedValues([
      runtimeEvent.net_ev_bps,
      runtimeEvent.expected_move_bps,
      runtimeEvent.funding_cost_bps,
      runtimeEvent.price_change_pct,
      runtimeEvent.volume_ratio,
    ]);
    const runtimeGuardMetricCount = countDefinedValues([
      runtimeEvent.leverage,
      runtimeEvent.notional_usdc,
    ]);
    const runtimeTypeSetupCombo = [runtimeTypeSlug, runtimeSetupLabel || runtimePatternHint || "none"].filter(Boolean).join(":");
    const hypercoinSetupLabel = composeSetupLabel(hypercoin?.setup_type, hypercoin?.side);
    const hypercoinTypeSlug = slugify(hypercoin?.event || hypercoin?.type || "", "");
    const hypercoinStage = eventStage(hypercoinTypeSlug);
    const hypercoinPatternHint = extractKnownPattern(
      hypercoin?.event,
      hypercoin?.signalContext || hypercoin?.signal_context,
      hypercoin?.reason,
      hypercoin?.setup_type,
      hypercoinSetupLabel,
    );
    const hypercoinTradeMetricCount = countDefinedValues([
      hypercoin?.net_ev_bps,
      hypercoin?.expected_move_bps,
      hypercoin?.funding_cost_bps,
      hypercoin?.price_change_pct,
      hypercoin?.volume_ratio,
    ]);
    const hypercoinGuardMetricCount = countDefinedValues([
      hypercoin?.leverage,
      hypercoin?.notional_usdc,
    ]);
    const hypercoinTypeSetupCombo = [hypercoinTypeSlug, hypercoinSetupLabel || hypercoinPatternHint || "none"].filter(Boolean).join(":");
    const runtimeConflict = Boolean(
      (notePatternHint && runtimePatternHint && notePatternHint !== runtimePatternHint)
      || (notePatternHint && hypercoinPatternHint && notePatternHint !== hypercoinPatternHint),
    );
    addNumericFeature(bundle, "runtime_pattern_conflict", runtimeConflict ? 1 : 0);
    addTextFeature(bundle, "context_pattern_primary", notePatternHint || hypercoinPatternHint || runtimePatternHint || runtimeSetupLabel || runtimeEvent.type || "");

    if (!runtimeConflict) {
      addTextFeature(bundle, "runtime_type", runtimeEvent.type);
      addTextFeature(bundle, "runtime_signal_context", runtimeEvent.signalContext);
      addTextFeature(bundle, "runtime_side", runtimeEvent.side);
      addTextFeature(bundle, "runtime_setup_type", runtimeEvent.setup_type);
      addTextFeature(bundle, "runtime_setup_label", runtimeSetupLabel);
      addTextFeature(bundle, "runtime_reason", runtimeEvent.reason);
      addTextFeature(bundle, "runtime_bias", runtimeEvent.bias || runtimeEvent.intel_bias);
      addTextFeature(bundle, "runtime_source", runtimeEvent.source);
      addTextFeature(bundle, "runtime_channel", runtimeEvent.channel);
      addTextFeature(bundle, "runtime_pattern_hint", runtimePatternHint || "");
      addTextFeature(bundle, "runtime_stage", runtimeStage || "");
      addTextFeature(bundle, "runtime_type_setup_combo", runtimeTypeSetupCombo || "");
      addNumericFeature(bundle, "runtime_confidence", runtimeEvent.confidence);
      addNumericFeature(bundle, "runtime_intel_confidence", runtimeEvent.intel_confidence);
      addNumericFeature(bundle, "runtime_intel_score", runtimeEvent.intel_score ?? runtimeEvent.score);
      addNumericFeature(bundle, "runtime_net_ev_bps", runtimeEvent.net_ev_bps);
      addNumericFeature(bundle, "runtime_expected_move_bps", runtimeEvent.expected_move_bps);
      addNumericFeature(bundle, "runtime_funding_cost_bps", runtimeEvent.funding_cost_bps);
      addNumericFeature(bundle, "runtime_leverage", runtimeEvent.leverage);
      addNumericFeature(bundle, "runtime_notional_usdc", runtimeEvent.notional_usdc);
      addNumericFeature(bundle, "runtime_price_change_pct", runtimeEvent.price_change_pct);
      addNumericFeature(bundle, "runtime_volume_ratio", runtimeEvent.volume_ratio);
      addNumericFeature(bundle, "runtime_trade_metric_count", runtimeTradeMetricCount);
      addNumericFeature(bundle, "runtime_guard_metric_count", runtimeGuardMetricCount);
      addNumericFeature(bundle, "runtime_has_trade_metrics", runtimeTradeMetricCount > 0 ? 1 : 0);
      addNumericFeature(bundle, "runtime_has_guard_metrics", runtimeGuardMetricCount > 0 ? 1 : 0);
      addNumericFeature(bundle, "runtime_has_setup_label", runtimeSetupLabel ? 1 : 0);
      addNumericFeature(bundle, "runtime_is_order_intent", runtimeTypeSlug === "order-intent" ? 1 : 0);
      addNumericFeature(bundle, "runtime_is_breakout_candidate", runtimeTypeSlug === "breakout-candidate" ? 1 : 0);
      addNumericFeature(bundle, "runtime_is_risk_block", runtimeTypeSlug === "risk-block" ? 1 : 0);
    }

    if (hypercoin) {
      if (!runtimeConflict) {
        addTextFeature(bundle, "hypercoin_event", hypercoin.event || hypercoin.type);
        addTextFeature(bundle, "hypercoin_side", hypercoin.side);
        addTextFeature(bundle, "hypercoin_setup_type", hypercoin.setup_type);
        addTextFeature(bundle, "hypercoin_setup_label", hypercoinSetupLabel);
        addTextFeature(bundle, "hypercoin_reason", hypercoin.reason);
        addTextFeature(bundle, "hypercoin_signal_context", hypercoin.signalContext || hypercoin.signal_context);
        addTextFeature(bundle, "hypercoin_bias", hypercoin.bias || hypercoin.intel_bias);
        addTextFeature(bundle, "hypercoin_pattern_hint", hypercoinPatternHint || "");
        addTextFeature(bundle, "hypercoin_stage", hypercoinStage || "");
        addTextFeature(bundle, "hypercoin_type_setup_combo", hypercoinTypeSetupCombo || "");
        addNumericFeature(bundle, "hypercoin_confidence", hypercoin.confidence);
        addNumericFeature(bundle, "hypercoin_intel_confidence", hypercoin.intel_confidence);
        addNumericFeature(bundle, "hypercoin_intel_score", hypercoin.intel_score ?? hypercoin.score);
        addNumericFeature(bundle, "hypercoin_net_ev_bps", hypercoin.net_ev_bps);
        addNumericFeature(bundle, "hypercoin_expected_move_bps", hypercoin.expected_move_bps);
        addNumericFeature(bundle, "hypercoin_funding_cost_bps", hypercoin.funding_cost_bps);
        addNumericFeature(bundle, "hypercoin_leverage", hypercoin.leverage);
        addNumericFeature(bundle, "hypercoin_notional_usdc", hypercoin.notional_usdc);
        addNumericFeature(bundle, "hypercoin_price_change_pct", hypercoin.price_change_pct);
        addNumericFeature(bundle, "hypercoin_volume_ratio", hypercoin.volume_ratio);
        addNumericFeature(bundle, "hypercoin_trade_metric_count", hypercoinTradeMetricCount);
        addNumericFeature(bundle, "hypercoin_guard_metric_count", hypercoinGuardMetricCount);
        addNumericFeature(bundle, "hypercoin_has_trade_metrics", hypercoinTradeMetricCount > 0 ? 1 : 0);
        addNumericFeature(bundle, "hypercoin_has_guard_metrics", hypercoinGuardMetricCount > 0 ? 1 : 0);
        addNumericFeature(bundle, "hypercoin_has_setup_label", hypercoinSetupLabel ? 1 : 0);
        addNumericFeature(bundle, "hypercoin_is_order_intent", hypercoinTypeSlug === "order-intent" ? 1 : 0);
        addNumericFeature(bundle, "hypercoin_is_breakout_candidate", hypercoinTypeSlug === "breakout-candidate" ? 1 : 0);
        addNumericFeature(bundle, "hypercoin_is_risk_block", hypercoinTypeSlug === "risk-block" ? 1 : 0);
      }

      if (notePatternHint && hypercoinPatternHint) {
        addNumericFeature(bundle, "pattern_conflict_note_vs_hypercoin", notePatternHint === hypercoinPatternHint ? 0 : 1);
      }
      if (runtimePatternHint && hypercoinPatternHint) {
        addNumericFeature(bundle, "pattern_conflict_runtime_vs_hypercoin", runtimePatternHint === hypercoinPatternHint ? 0 : 1);
      }
    }

    if (notePatternHint && runtimePatternHint) {
      addNumericFeature(bundle, "pattern_conflict_note_vs_runtime", notePatternHint === runtimePatternHint ? 0 : 1);
    }
  }

  return finalizeFeatureBundle(bundle);
}

function featureStats(records, key) {
  const numericKeys = Array.from(
    new Set(
      records.flatMap((record) =>
        Object.keys(record[key] && typeof record[key] === "object" ? record[key].numeric || {} : {}),
      ),
    ),
  ).sort();
  const recordsWithFeatures = records.filter((record) => record[key] && record[key].numeric).length;
  return {
    recordsWithFeatures,
    numericFeatureKeys: numericKeys.length,
    sampleNumericFeatureKeys: numericKeys.slice(0, 25),
  };
}

function parseSide(value) {
  const normalized = slugify(value, "");
  if (normalized === "long" || normalized === "short") return normalized;
  return "";
}

function composeSetupLabel(setupType, side) {
  const setup = slugify(String(setupType || "").replace(/_/g, "-"), "");
  if (!setup) return "";
  if (setup.endsWith("-long") || setup.endsWith("-short")) return setup;
  const sideSlug = parseSide(side);
  return sideSlug ? `${setup}-${sideSlug}` : setup;
}

function eventStage(eventType) {
  const normalized = slugify(eventType, "");
  switch (normalized) {
    case "breakout-candidate":
      return "candidate";
    case "order-intent":
      return "execution";
    case "risk-block":
      return "risk";
    case "intel-block":
      return "intel";
    case "signal-skip":
      return "skip";
    case "setup-review":
      return "review";
    case "rejection-wick":
    case "liquidation-cascade":
      return "pattern";
    default:
      return normalized;
  }
}

function countDefinedValues(values) {
  return values.filter((value) => value !== undefined && value !== null && value !== "").length;
}

function extractKnownPattern(...values) {
  const rules = [
    [/\bliquidation[\s-]*cascade\b/, "liquidation-cascade"],
    [/\brejection[\s-]*wick\b/, "rejection-wick"],
    [/\bfake[\s-]*breakout\b/, "fake-breakout"],
    [/\bbreakout[\s-]*long\b/, "breakout-long"],
    [/\bbreakout[\s-]*short\b/, "breakout-short"],
    [/\bfunding[\s-]*fade[\s-]*long\b/, "funding-fade-long"],
    [/\bfunding[\s-]*fade[\s-]*short\b/, "funding-fade-short"],
    [/\bosint[\s-]*momentum[\s-]*long\b/, "osint-momentum-long"],
    [/\bosint[\s-]*momentum[\s-]*short\b/, "osint-momentum-short"],
    [/\brisk[\s-]*block\b/, "risk-block"],
    [/\bintel[\s-]*block[\s-]*long\b/, "intel-block-long"],
    [/\bintel[\s-]*block[\s-]*short\b/, "intel-block-short"],
    [/\bintel[\s-]*block\b/, "intel-block"],
    [/\bsignal[\s-]*skip\b/, "signal-skip"],
    [/\bbreakout[\s-]*candidate\b/, "breakout-candidate"],
    [/\bsetup[\s-]*review\b/, "setup-review"],
  ];

  for (const value of values) {
    const normalized = String(value || "")
      .toLowerCase()
      .replace(/[_/]+/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (!normalized) continue;
    for (const [pattern, label] of rules) {
      if (pattern.test(normalized)) return label;
    }
  }
  return null;
}

function isGenericLabel(label) {
  return /(?:^|[-\s])(validation|check|capture|review)(?:$|[-\s])/.test(String(label || "").toLowerCase());
}

function canonicalLabelForRecord(metadata, originalLabel) {
  const runtimeEvent = metadata?.runtimeEvent && typeof metadata.runtimeEvent === "object" ? metadata.runtimeEvent : null;
  const hypercoin = runtimeEvent?.hypercoin && typeof runtimeEvent.hypercoin === "object" ? runtimeEvent.hypercoin : null;
  const eventType = slugify(runtimeEvent?.type || hypercoin?.event || "", "");
  const side = hypercoin?.side || runtimeEvent?.side || "";
  const setupType = hypercoin?.setup_type || runtimeEvent?.setup_type || "";
  const signalContext = metadata?.signalContext || runtimeEvent?.signalContext || hypercoin?.signalContext || hypercoin?.signal_context || "";
  const reason = runtimeEvent?.reason || hypercoin?.reason || "";
  const originalKnown = extractKnownPattern(originalLabel);
  const contextKnown = extractKnownPattern(signalContext, reason, setupType, runtimeEvent?.type);
  const setupLabel = composeSetupLabel(setupType, side);

  if (originalKnown && !isGenericLabel(originalLabel) && originalKnown !== "setup-review") {
    return { label: originalKnown, source: "original_label" };
  }
  if (eventType === "risk-block" || originalKnown === "risk-block") {
    return { label: "risk-block", source: "runtime_type" };
  }
  if (eventType === "intel-block") {
    return { label: composeSetupLabel("intel-block", side) || contextKnown || "intel-block", source: "runtime_type" };
  }
  if (eventType === "signal-skip") {
    return { label: contextKnown || "signal-skip", source: "runtime_type" };
  }
  if (eventType === "order-intent") {
    return { label: setupLabel || contextKnown || "order-intent", source: setupLabel ? "runtime_setup" : "runtime_type" };
  }
  if (eventType === "breakout-candidate") {
    return { label: setupLabel || contextKnown || "breakout-candidate", source: setupLabel ? "runtime_setup" : contextKnown ? "signal_context" : "runtime_type" };
  }
  if (eventType === "rejection-wick" || eventType === "liquidation-cascade" || eventType === "setup-review") {
    return { label: contextKnown || eventType, source: contextKnown ? "signal_context" : "runtime_type" };
  }
  if (contextKnown) {
    return { label: contextKnown, source: "signal_context" };
  }
  if (originalKnown) {
    return { label: originalKnown, source: "original_label" };
  }
  if (isGenericLabel(originalLabel)) {
    return { label: slugify(signalContext || reason || runtimeEvent?.type || "setup-review", "setup-review"), source: "generic_label_fallback" };
  }
  return { label: slugify(originalLabel, "unlabeled"), source: "original_label" };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || args.h) {
    showUsage();
    return;
  }

  const inputDir = resolvePathMaybeRelative(args["input-dir"] || "artifacts/hyperliquid-snapshots");
  const outputDir = resolvePathMaybeRelative(args["output-dir"] || "artifacts/vision-datasets/hyperliquid-patterns");
  const labelKey = String(args["label-key"] || "label");
  const valRatio = Math.min(0.9, Math.max(0, Number(args["val-ratio"] || 0.2)));
  const minLabelCount = Math.max(1, Number(args["min-label-count"] || 1));
  const quarantineConfig = loadQuarantineConfig(args["quarantine-file"] || "examples/vision-dataset-quarantine.json");

  ensureDir(outputDir);

  const metadataFiles = walk(inputDir).filter((filePath) => basename(filePath) === "metadata.json");
  const rawRecords = [];
  const quarantinedRecords = [];

  for (const metadataPath of metadataFiles) {
    let metadata;
    try {
      metadata = readJson(metadataPath);
    } catch {
      continue;
    }

    const labelValue = getByPath(metadata, labelKey);
    const originalLabel = typeof labelValue === "string" ? labelValue.trim() : labelValue == null ? "" : String(labelValue).trim();
    const imagePath = resolvePathMaybeRelative(metadata?.outputs?.screenshotPath);
    if (!originalLabel || !imagePath || !existsSync(imagePath)) continue;
    const canonical = canonicalLabelForRecord(metadata, originalLabel);

    const selectorResultsPath = resolvePathMaybeRelative(metadata?.outputs?.selectorResultsPath || null);
    let selectorFeatures = null;
    if (selectorResultsPath && existsSync(selectorResultsPath)) {
      try {
        selectorFeatures = collectSelectorFeatures(readJson(selectorResultsPath));
      } catch {
        selectorFeatures = null;
      }
    }

    const contextFeatures = collectContextFeatures(metadata);

    const record = {
      captureId: metadata.captureId || basename(metadataPath, ".json"),
      label: canonical.label,
      labelOriginal: originalLabel,
      labelCanonical: canonical.label,
      labelSource: canonical.source,
      imagePath,
      metadataPath,
      selectorResultsPath: selectorResultsPath || null,
      selectorFeatures,
      contextFeatures,
      snapshotPath: metadata?.outputs?.snapshotPath || null,
      pageTextPath: metadata?.outputs?.pageTextPath || null,
      runtimeEventPath: metadata?.outputs?.runtimeEventPath || null,
      capturedAt: metadata.capturedAt || null,
      symbol: metadata.symbol || null,
      signalContext: metadata.signalContext || null,
      notes: metadata.notes || null,
      runtimeEvent: metadata.runtimeEvent || null,
      tabUrl: metadata?.tab?.url || null,
      tabTitle: metadata?.tab?.title || null,
      source: metadata.source || null,
    };

    const quarantineMatch = matchQuarantineEntry(record, quarantineConfig);
    if (quarantineMatch) {
      quarantinedRecords.push({
        ...record,
        quarantineReason: quarantineMatch.reason,
      });
      continue;
    }

    rawRecords.push(record);
  }

  const countsByLabel = {};
  for (const record of rawRecords) {
    countsByLabel[record.label] = (countsByLabel[record.label] || 0) + 1;
  }

  const records = rawRecords.filter((record) => (countsByLabel[record.label] || 0) >= minLabelCount);
  const labels = Array.from(new Set(records.map((record) => record.label))).sort();

  const train = [];
  const val = [];
  const recordsByLabel = new Map();
  for (const record of records) {
    const group = recordsByLabel.get(record.label) || [];
    group.push(record);
    recordsByLabel.set(record.label, group);
  }
  for (const [label, group] of recordsByLabel.entries()) {
    const sortedGroup = [...group].sort((left, right) => {
      const leftKey = stableSortKey(`${label}:${left.captureId}:${left.imagePath}`);
      const rightKey = stableSortKey(`${label}:${right.captureId}:${right.imagePath}`);
      return leftKey.localeCompare(rightKey);
    });
    const desiredValCount = Math.floor(sortedGroup.length * valRatio);
    const valCount = sortedGroup.length <= 1 ? 0 : Math.min(sortedGroup.length - 1, Math.max(1, desiredValCount));
    for (let index = 0; index < sortedGroup.length; index += 1) {
      if (index < valCount) val.push(sortedGroup[index]);
      else train.push(sortedGroup[index]);
    }
  }

  writeFileSync(join(outputDir, "dataset.jsonl"), toJsonl(records), "utf8");
  writeFileSync(join(outputDir, "train.jsonl"), toJsonl(train), "utf8");
  writeFileSync(join(outputDir, "val.jsonl"), toJsonl(val), "utf8");
  writeFileSync(join(outputDir, "quarantine.jsonl"), toJsonl(quarantinedRecords), "utf8");
  writeJson(join(outputDir, "summary.json"), {
    inputDir,
    outputDir,
    quarantineFile: quarantineConfig.path,
    labelKey,
    valRatio,
    splitStrategy: "stratified_by_label_keep_train_min_1",
    minLabelCount,
    quarantinedCount: quarantinedRecords.length,
    totalRecords: records.length,
    trainCount: train.length,
    valCount: val.length,
    labels,
    labelNormalization: {
      originalLabels: Array.from(new Set(records.map((record) => record.labelOriginal))).sort(),
      canonicalCounts: labels.reduce((accumulator, label) => {
        accumulator[label] = countsByLabel[label] || 0;
        return accumulator;
      }, {}),
      sampleMappings: records.slice(0, 20).map((record) => ({
        captureId: record.captureId,
        original: record.labelOriginal,
        canonical: record.labelCanonical,
        source: record.labelSource,
      })),
    },
    quarantineSummary: quarantinedRecords.map((record) => ({
      captureId: record.captureId,
      original: record.labelOriginal,
      canonical: record.labelCanonical,
      reason: record.quarantineReason,
    })),
    selectorFeatureStats: featureStats(records, "selectorFeatures"),
    contextFeatureStats: featureStats(records, "contextFeatures"),
    countsByLabel: labels.reduce((accumulator, label) => {
      accumulator[label] = countsByLabel[label] || 0;
      return accumulator;
    }, {}),
  });

  console.log(`Dataset records: ${records.length}`);
  console.log(`Quarantined: ${quarantinedRecords.length}`);
  console.log(`Train: ${train.length}`);
  console.log(`Val: ${val.length}`);
  console.log(`Labels: ${labels.join(", ")}`);
  console.log(`Selector feature records: ${featureStats(records, "selectorFeatures").recordsWithFeatures}`);
  console.log(`Context feature records: ${featureStats(records, "contextFeatures").recordsWithFeatures}`);
  console.log(`Saved dataset to ${outputDir}`);
}

main();
