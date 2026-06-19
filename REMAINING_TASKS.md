# Remaining Tasks

## Status

As of 2026-03-11, the previously open runtime follow-ups are closed:

- `browser_download(selector=...)` now uses the debugger-backed trusted click path when available.
- Selector-triggered downloads use URL/filename-aware association instead of blindly taking the next `downloads.onCreated` event.
- `wait=true` now fails explicitly on timeout or `interrupted` state instead of returning ambiguous partial success.
- `browser_screenshot` exposes `fullPage` through the MCP/plugin schema and installed runtime bundle.
- MCP now exposes `resources/list`, `resources/read`, `resources/templates/list`, `prompts/list`, and `prompts/get` over stdio.
- `README.md` documents the stable wrapper install flow, required permissions, and current self-test coverage.

## E2E Validation

Validated on 2026-03-11 via `node bin/cli.js self-test` against a local fixture server:

- visible screenshot
- full-page screenshot
- direct URL download
- selector-triggered download
- slow download with `wait=true`
- concurrent download association under competing download activity

## Notes

- If you edit `src/plugin.ts`, rebuild `dist/plugin.js` before shipping. In this workspace `bun` was unavailable, so `dist/plugin.js` was synchronized manually for this change.
- If you edit runtime install assets, run `node bin/cli.js update` before retesting in Chrome.
