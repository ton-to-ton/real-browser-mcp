const HYPERLIQUID_LITERAL_PREFIX_RE = /^(?:RAW|LITERAL|ROUTE):/i;

const HYPERLIQUID_ROUTE_ALIASES = new Map([
  ["SPX", { openUrl: "https://app.hyperliquid.xyz/trade/SPX/USDC", titleIncludes: "SPX/USDC" }],
  ["SPX/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/SPX/USDC", titleIncludes: "SPX/USDC" }],
  ["S&P500", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SP500", titleIncludes: "S&P500 (xyz)" }],
  ["S&P500/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SP500", titleIncludes: "S&P500 (xyz)" }],
  ["SP500", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SP500", titleIncludes: "S&P500 (xyz)" }],
  ["SP500/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SP500", titleIncludes: "S&P500 (xyz)" }],
  ["GOLD", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:GOLD", titleIncludes: "GOLD (xyz)" }],
  ["GOLD/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:GOLD", titleIncludes: "GOLD (xyz)" }],
  ["GLD", { openUrl: "https://app.hyperliquid.xyz/trade/XAUT/USDC", titleIncludes: "XAUT/USDC" }],
  ["GLD/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/XAUT/USDC", titleIncludes: "XAUT/USDC" }],
  ["SLV", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SILVER", titleIncludes: "SILVER (xyz)" }],
  ["SLV/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:SILVER", titleIncludes: "SILVER (xyz)" }],
  ["SPY", { openUrl: "https://app.hyperliquid.xyz/trade/cash:USA500", titleIncludes: "USA500 (cash)" }],
  ["SPY/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/cash:USA500", titleIncludes: "USA500 (cash)" }],
  ["QQQ", { openUrl: "https://app.hyperliquid.xyz/trade/km:USTECH", titleIncludes: "USTECH100 (km)" }],
  ["QQQ/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/km:USTECH", titleIncludes: "USTECH100 (km)" }],
  ["QQQM", { openUrl: "https://app.hyperliquid.xyz/trade/km:USTECH", titleIncludes: "USTECH100 (km)" }],
  ["QQQM/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/km:USTECH", titleIncludes: "USTECH100 (km)" }],
  ["WTIOIL", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:CL", titleIncludes: "WTIOIL (xyz)" }],
  ["WTIOIL/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:CL", titleIncludes: "WTIOIL (xyz)" }],
  ["XYZ100", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:XYZ100", titleIncludes: "XYZ100 (xyz)" }],
  ["XYZ100/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:XYZ100", titleIncludes: "XYZ100 (xyz)" }],
  ["AAPL", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:AAPL", titleIncludes: "AAPL (xyz)" }],
  ["AAPL/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:AAPL", titleIncludes: "AAPL (xyz)" }],
  ["AMZN", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:AMZN", titleIncludes: "AMZN (xyz)" }],
  ["AMZN/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:AMZN", titleIncludes: "AMZN (xyz)" }],
  ["META", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:META", titleIncludes: "META (xyz)" }],
  ["META/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:META", titleIncludes: "META (xyz)" }],
  ["MSFT", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:MSFT", titleIncludes: "MSFT (xyz)" }],
  ["MSFT/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:MSFT", titleIncludes: "MSFT (xyz)" }],
  ["GOOGL", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:GOOGL", titleIncludes: "GOOGL (xyz)" }],
  ["GOOGL/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:GOOGL", titleIncludes: "GOOGL (xyz)" }],
  ["HOOD", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:HOOD", titleIncludes: "HOOD (xyz)" }],
  ["HOOD/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:HOOD", titleIncludes: "HOOD (xyz)" }],
  ["CRCL", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:CRCL", titleIncludes: "CRCL (xyz)" }],
  ["CRCL/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:CRCL", titleIncludes: "CRCL (xyz)" }],
  ["THBILL", { openUrl: "https://app.hyperliquid.xyz/trade/THBILL/USDC", titleIncludes: "THBILL/USDC" }],
  ["THBILL/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/THBILL/USDC", titleIncludes: "THBILL/USDC" }],
  ["TSLA", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:TSLA", titleIncludes: "TSLA (xyz)" }],
  ["TSLA/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:TSLA", titleIncludes: "TSLA (xyz)" }],
  ["NVDA", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:NVDA", titleIncludes: "NVDA (xyz)" }],
  ["NVDA/USDC", { openUrl: "https://app.hyperliquid.xyz/trade/xyz:NVDA", titleIncludes: "NVDA (xyz)" }],
]);

function stripLiteralHyperliquidPrefix(symbol) {
  return String(symbol || "").trim().replace(HYPERLIQUID_LITERAL_PREFIX_RE, "");
}

export function isLiteralHyperliquidSymbol(symbol) {
  return HYPERLIQUID_LITERAL_PREFIX_RE.test(String(symbol || "").trim());
}

export function normalizeHyperliquidSymbol(symbol) {
  return stripLiteralHyperliquidPrefix(symbol)
    .trim()
    .replace(/-/g, "/")
    .toUpperCase();
}

function encodeTradePathSegment(value) {
  return encodeURIComponent(value).replace(/%3A/gi, ":");
}

function buildGenericHyperliquidTradeTarget(symbol, { literal = false } = {}) {
  const routeSymbol = literal ? stripLiteralHyperliquidPrefix(symbol).trim() : normalizeHyperliquidSymbol(symbol);
  const parts = routeSymbol
    .split("/")
    .map((value) => value.trim())
    .filter(Boolean)
    .map(encodeTradePathSegment);
  const openUrl = parts.length ? `https://app.hyperliquid.xyz/trade/${parts.join("/")}` : null;
  const [baseAsset] = routeSymbol
    .split("/")
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    openUrl,
    openUrlAlternates:
      baseAsset && baseAsset !== routeSymbol
        ? [`https://app.hyperliquid.xyz/trade/${encodeTradePathSegment(baseAsset)}`]
        : [],
    titleIncludes: literal ? routeSymbol : normalizeHyperliquidSymbol(symbol),
  };
}

function uniqueUrls(values) {
  const seen = new Set();
  const urls = [];
  for (const value of values) {
    const url = typeof value === "string" ? value.trim() : "";
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

export function resolveHyperliquidTradeTarget(symbol) {
  const literalRequested = isLiteralHyperliquidSymbol(symbol);
  const normalizedSymbol = normalizeHyperliquidSymbol(symbol);
  const genericTarget = buildGenericHyperliquidTradeTarget(symbol, { literal: literalRequested });
  if (!normalizedSymbol || literalRequested) {
    return genericTarget;
  }

  const alias = HYPERLIQUID_ROUTE_ALIASES.get(normalizedSymbol);
  if (!alias) {
    return genericTarget;
  }

  return {
    openUrl: alias.openUrl,
    openUrlAlternates: uniqueUrls(Array.isArray(alias.openUrlAlternates) ? alias.openUrlAlternates : []),
    titleIncludes: alias.titleIncludes || normalizedSymbol,
    requestedSymbol: normalizedSymbol,
    resolvedMarketTitle: alias.titleIncludes || normalizedSymbol,
  };
}

export function buildHyperliquidTradeUrl(symbol) {
  return resolveHyperliquidTradeTarget(symbol).openUrl;
}

export function buildHyperliquidTradeUrlAlternates(symbol) {
  return resolveHyperliquidTradeTarget(symbol).openUrlAlternates;
}

export function getHyperliquidResolvedRouteSummary(symbol) {
  const normalizedSymbol = normalizeHyperliquidSymbol(symbol);
  const alias = HYPERLIQUID_ROUTE_ALIASES.get(normalizedSymbol);
  if (!alias) return null;
  return {
    requestedSymbol: normalizedSymbol,
    openUrl: alias.openUrl,
    resolvedMarketTitle: alias.titleIncludes || normalizedSymbol,
  };
}
