# Hyperliquid Chart Analysis Quickstart

This is the shortest path for an AI agent that needs a usable Hyperliquid chart image from the Docker capture flow.

## 1. Capture a chart

```bash
npm run capture:docker:hype:5m
npm run capture:docker:hype:1h
npm run capture:docker:hype:1d
```

These one-shot commands already bring up Docker, wait for CDP readiness, prepare the Hyperliquid page, and save a finalized artifact.

For any other symbol preset, use the generic commands:

```bash
npm run capture:docker:collect -- --config examples/hyperliquid-symbols/gold-snapshot-config.json --timeframe 1h
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json
```

Chart-focused presets are available for:

- `BTC/USDC`
- `ETH/USDC`
- `SPX/USDC`
- `WTIOIL/USDC`
- `S&P500/USDC`
- `SOL/USDC`
- `XYZ100/USDC`
- `GOLD/USDC`
- `GLD/USDC`
- `SLV/USDC`
- `SPY/USDC`
- `QQQ/USDC`
- `QQQM/USDC`
- `AAPL/USDC`
- `AMZN/USDC`
- `META/USDC`
- `MSFT/USDC`
- `GOOGL/USDC`
- `HOOD/USDC`
- `CRCL/USDC`
- `THBILL/USDC`
- `TSLA/USDC`
- `NVDA/USDC`
- `HYPE/USDC`

The presets and `--symbol` override already resolve Hyperliquid's internal `xyz:*`, `cash:*`, and `km:*` routes, plus alternate spot routes such as `XAUT/USDC`, so agents should use the symbol/config directly instead of constructing URLs by hand.

Important resolved-market mappings:

- `GLD/USDC` -> `XAUT/USDC`
- `SLV/USDC` -> `SILVER (xyz)`
- `SPY/USDC` -> `USA500 (cash)`
- `QQQ/USDC` -> `USTECH100 (km)`
- `QQQM/USDC` -> `USTECH100 (km)`
- `S&P500/USDC` -> `S&P500 (xyz)`

If you need to bypass alias resolution and force the literal route, prefix the symbol with `raw:`:

```bash
npm run capture:docker:collect -- --config examples/hyperliquid-symbols/gld-snapshot-config.json --symbol raw:GLD/USDC
```

For repeated manual or direct-CDP work, start or refresh the long-lived browser separately:

```bash
npm run capture:docker:up
CDP_FORCE_RECREATE=1 npm run capture:docker:up
```

Use `CDP_FORCE_RECREATE=1` only when you changed Chromium launch parameters and need a fresh container.

To run the verified end-to-end suite:

```bash
npm run test:e2e:docker-chart
```

## 2. Repeat capture when you need a preset interval

For repeated capture with a built-in interval preset:

```bash
npm run capture:docker:hype:sequence
```

The Docker HYPE presets already do the UI cleanup needed for chart analysis:

- switch TradingView to the requested timeframe
- hide matching announcement overlays when they are present
- crop to the TradingView price pane instead of the full page
- avoid the lower balance panel in the screenshot

## 3. Ask for the newest finalized artifact

```bash
npm run capture:docker:hype:latest
```

For non-HYPE presets, use:

```bash
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json
```

If the capture overrode the symbol, repeat the same `--symbol` value on `latest`:

```bash
npm run capture:docker:collect -- --config examples/hyperliquid-symbols/gold-snapshot-config.json --symbol GLD/USDC
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json --symbol GLD/USDC
```

Example response:

```json
{
  "chartPath": "artifacts/hyperliquid-snapshots/gold/<session>/<capture>/chart.png",
  "chartAbsolutePath": "/mnt/d/projects/real-browser-mcp/artifacts/hyperliquid-snapshots/gold/<session>/<capture>/chart.png",
  "metadataPath": "artifacts/hyperliquid-snapshots/gold/<session>/<capture>/metadata.json",
  "tabTitle": "GOLD (xyz) | Hyperliquid",
  "timeframe": "1h",
  "width": 1611,
  "height": 651,
  "visionAnalysis": {
    "recommended": true
  }
}
```

## 4. Feed the chart to a vision model

Use `chartAbsolutePath` when another agent or tool wants a direct filesystem path. Use `chart.png` / `chartPath` when a repo-relative path is enough.

Pass `metadata.json` when the model needs the timeframe, capture timestamp, or tab title. Pass `page-text.json` only when the surrounding page text is useful.

For practical chart reading, the current Docker target is considered usable when the image is roughly `1200x550` or larger. The current HYPE flow is already producing around `1611x651`, which is enough for:

- trend direction
- support and resistance structure
- swing highs and lows
- visible impulsive or corrective legs
- coarse candle-pattern review

It is still not a substitute for exchange-side OHLCV data when exact price levels or indicator values matter.

## 5. Troubleshooting

If Docker capture succeeds but WSL cannot reach `127.0.0.1:9222`, the helper may start a local relay automatically. Container issues show up here:

```bash
npm run capture:docker:logs
```

Relay startup or bind errors do not appear in Docker logs. Re-run `npm run capture:docker:up` and use the relay log path printed in its stderr message, which points to `/tmp/real-browser-mcp-cdp-relay-*.log`.

If the latest image path is unclear, do not scan the artifact tree manually first. Run the `latest` command with the same config you used for capture:

```bash
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json
```

If the capture also used `--symbol`, repeat the same `--symbol` on the `latest` lookup so the handoff resolves the same market:

```bash
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json --symbol GLD/USDC
```

If the capture used `--out-dir`, pass the same directory to `latest`:

```bash
npm run capture:docker:latest -- --config examples/hyperliquid-symbols/gold-snapshot-config.json --out-dir /tmp/rbmcp-e2e/gold
```

For HYPE-only flows, `npm run capture:docker:hype:latest` remains the short alias. In all cases, the `latest` handoff returns the newest finalized capture, not an in-progress temp directory.
