# AGENTS.md - Real Browser MCP

## Overview

Real Browser MCP is an MCP-facing fork of the upstream browser bridge.

Architecture:

```text
MCP Server <-> Local Broker <-> Native Host <-> Chrome Extension
```

Core files:

- `bin/mcp-server.js`: stdio MCP entrypoint for MCP clients
- `bin/cli.js`: installer, status, tool runner, and MCP launch wrapper
- `bin/broker.cjs`: local broker with per-session tab ownership
- `bin/native-host.cjs`: Chrome Native Messaging host
- `extension/background.js`: browser-side tool execution
- `dist/plugin.js`: bundled tool layer reused from the upstream implementation

## Current State

- MCP startup works with Codex CLI `0.114.0`.
- The MCP server accepts Codex's JSONL-style `initialize`/`tools/*` messages.
- The MCP server also serves text `resources/*` and prompt runbooks over the same stdio transport.
- Native host, broker, and Chrome extension have been verified end-to-end up to `browser_status` reporting `hostConnected: true`.
- `browser_screenshot` exposes `fullPage`.
- Download flows are verified for direct URL, selector-triggered, `wait=true`, and competing-download association cases.
- `browser_extract` and `browser_task` are implemented in the bundled tool layer and covered by self-test.
- `rpa_run`, `rpa_runs_list`, `rpa_run_get`, `rpa_run_cancel`, and `rpa_templates_list` now expose a native-first browser RPA layer above `browser_task`.
- `browser_route` now supports both block and mock actions on the profile backend.
- Both backends now expose `browser_context_*`, `browser_trace_*`, `browser_har_*`, and `browser_video_*`.
- On the native backend, isolated contexts are backed by split incognito windows and require Chrome's "Allow in Incognito" toggle.
- Backend selection now supports `native`, `agent`, and `auto`, with `native` as the default and `auto` available only when explicitly requested.
- MCP exposes `resources/list`, `resources/read`, `resources/templates/list`, `prompts/list`, and `prompts/get`.
- The fixed unpacked extension ID derived from the manifest key is `hcghacpnkedkkbelmhapbobekbdfmppi`.
- The broker's `ensureSessionTab` now receives the caller's `preferredHostId` so that auto-tab creation works when multiple browser hosts (regular + incognito) are connected.

## Expectations

- Preserve the upstream extension/native-host/broker flow unless there is a concrete reason to change it.
- Codex integration should happen at the MCP layer, not by reintroducing the legacy plugin path.
- Keep `browser_*` tool names stable unless there is a strong compatibility reason to change them.

## Operational Notes

- Treat `nativeMessaging`, `debugger`, `downloads`, `cookies`, and `<all_urls>` as required extension capabilities for the current install flow.
- `browser_status.hostConnected` only becomes `true` after the extension reaches the native host and sends `extension_hello` through the broker.
- If you change `extension/manifest.json`, `bin/native-host.cjs`, `bin/broker.cjs`, `bin/mcp-server.js`, or wrapper generation in `bin/cli.js`, run `node bin/cli.js update` so `~/.real-browser-mcp/` is refreshed.
- If you change files under `src/`, rebuild `dist/*.js` before relying on the change:

```bash
npm run build
```

- `dist/` is the runtime payload used by the installed MCP server. Editing only `src/*.ts` is not enough.
- `browser_status` now merges broker status with runtime capability details from the extension, so use it first when checking permission-dependent features such as cookies, dialogs, emulation, and network inspection.
- `browser_status` also reports `backendPreference`, `backendSource`, and `selectionReason` for the active backend choice.
- `browser_context_*`, `browser_trace_*`, `browser_har_*`, and `browser_video_*` work on both backends.
- Native is the implicit backend when no CLI flag, env var, or saved preference overrides it.
- Use `REAL_BROWSER_MCP_BACKEND=agent` when you want fully isolated Playwright-managed contexts and agent-side artifacts.
- Use `REAL_BROWSER_MCP_BACKEND=native` when you want your real Chrome profile plus native trace/HAR/video and incognito-backed isolated contexts.
- `browser_extract` and `browser_task` are backend-neutral. They should keep working on both the extension backend and the agent backend.
- `rpa_run` is currently native-first, automatically tries to foreground a regular Chrome window before enforcing the strict RPA binding, uses broker-owned tabs for that prep step, rolls back temporary prep tabs/claims when preflight fails, holds a per-profile lock while the run is active or paused, and keeps saved runs inspectable across later MCP sessions.
- RPA workflows support 29 action types: the original domain-specific actions (`open_list`, `filter`, `open_detail`, `download`, `extract`, `save_output`, `mark_complete`) plus generic actions (`navigate`, `click`, `type`, `wait_for`, `select`, `press_key`, `evaluate`, `screenshot`, `scroll`, `check`, `uncheck`, `hover`, `focus`, `set_file_input`) plus control-flow actions (`if`, `else`, `end_if`, `for_each`, `end_for_each`, `transform`, `call_workflow`, `pause`).
- RPA runs automatically capture a screenshot on action failure (best-effort, saved to the run's artifact directory).
- RPA profile locks include PID liveness checks: if the process that created the lock is no longer running, the lock is treated as stale and automatically recovered.
- `rpa_run` accepts `timeoutMs` for workflow-level timeout enforcement. If the workflow exceeds the deadline, the run is marked failed with a timeout error.
- RPA actions support `continueOnError: true` — when set, a failing action records its error and screenshot but does not stop the workflow. The run finishes with status `completed_with_errors` and `outputs.continuedErrorCount` tracks how many actions were continued. Login-required errors always hard-stop regardless of this flag.
- Custom RPA templates can be placed as JSON files in `~/.real-browser-mcp/templates/`. They are auto-loaded and merged with built-in templates; custom templates override built-in ones by name. `rpa_templates_list` returns a `source` field (`"builtin"` or `"custom"`) for each entry.
- RPA workflows support `inputSchema` with `required` fields, `properties` (type constraints: `string`, `number`, `boolean`, `array`, `object`), and `default` values. Input is validated before execution begins; type mismatches and missing required fields produce clear errors.
- RPA workflows support conditional logic via `if`/`else`/`end_if` action types. Conditions use template resolution (`{{run.outputs.key}}`) followed by truthy/falsy evaluation. Nested conditionals are supported. Structural validation ensures balanced if/end_if pairs at workflow normalization time.
- RPA workflows support loops via `for_each`/`end_for_each` action types. The `items` field resolves to an array via template resolution. The optional `as` field names the loop variable (accessible as `{{<as>}}` and `{{loop.item}}`). Loop state (`loop.item`, `loop.index`, `loop.length`) is available inside the loop body. Nested loops are supported via an internal `_loopStack`. Empty arrays skip the loop body.
- The `transform` action supports 12 operations for in-workflow data manipulation: `set`, `append`, `flatten`, `map`, `filter`, `pick`, `merge`, `count`, `unique`, `sort`, `slice`, `join`, `split`. Results are stored in `run.outputs` via the action's `outputKey`. All values support template resolution.
- Control-flow actions (`if`, `else`, `end_if`, `for_each`, `end_for_each`, `transform`) are handled inline in the execution loop and do not invoke browser tools. `validateRpaControlFlowStructure()` runs at workflow normalization time to catch unbalanced blocks early.
- `call_workflow` enables sub-workflow composition. The `workflow` field accepts a template name (string) or inline workflow object. An optional `input` field maps values into the sub-workflow. Sub-workflow actions are expanded inline during normalization (before execution), so resume/action-record indexing stays flat. Recursion depth is capped at 10 levels.
- The `pause` action stops execution and sets the run status to `needs_input`. The caller resumes via `rpa_run` with `resume: true`. An optional `message` field describes what human input is needed; an optional `expectedInput` field documents expected input fields. On pause, `_pauseMessage` and `_expectedInput` are stored in `run.outputs`.
- The `set_file_input` action uploads a local file to an `<input type="file">` element. It accepts `selector`/`locator`, `filePath`, and optional `fileName`/`mimeType`. Files are base64-encoded via `buildFileUploadPayload` on the native backend.
- `rpa_run` also accepts `inputs` (array) for sequential batch execution. Each batch item is executed as its own child run with a derived run id, and the tool returns an aggregate summary plus per-run records.
- `rpa_run` accepts `concurrency` for batch fan-out. Child runs may execute in parallel when safe, but native foreground-profile locking still serializes conflicting runs on the same profile.
- Terminal RPA runs (`completed`, `completed_with_errors`, `failed`, `login_required`, `cancelled`) can POST a webhook notification when `~/.real-browser-mcp/config.json` sets `notifications.webhookUrl`. Delivery is best-effort and does not change the run outcome.
- Multi-tab workflows can name opened tabs with `storeTabAs` on tab-opening actions such as `navigate`, `open_list`, and `open_detail`. Later actions may target `tabId: "active"`, `tabId: "list"`, `tabId: "detail"`, or a named tab from `run.outputs.tabs`.
- `rpa_run` supports `dryRun: true` to validate inputs, normalize the workflow, and return a preview record without acquiring the foreground profile lock or invoking browser tools.
- `rpa_run` also supports `delayMs` and `scheduleAt` for simple in-process scheduled execution. Scheduled waits happen before lock acquisition, and the pending run keeps its derived `scheduledAt` timestamp in the run record.
- RPA runs write structured NDJSON sidecar event logs at `~/.real-browser-mcp/rpa-runs/<session>/<runId>.events.ndjson` with run/action lifecycle entries such as `run_started`, `run_needs_input`, `action_started`, `action_completed`, `action_skipped`, `action_failed`, and `run_terminal`.
- RPA hooks support best-effort webhook callbacks from `config.json` via `rpa.hooks` / `hooks.rpa` for `before_run`, `after_run`, `before_action`, `after_action`, and `on_error`. `after_run` also fires for `needs_input` stops, and `after_action` receives skipped-action callbacks with `event: "rpa_run.action_skipped"`.
- Webhook notifications and hooks can include full run/input/output payloads and per-action metadata, so configure only trusted endpoints.
- `rpa_dashboard` aggregates saved run data into a dashboard JSON payload with status counts, active locks, recent runs, workflows, and runs needing input. MCP also exposes the same data as the `real-browser-mcp://runtime/rpa-dashboard` resource.
- `browser_status` reports `nativeReady`, `rpaExecutionReady`, `statusSummary`, `foregroundProfileLabel`, and `rpaLock` for native readiness checks. `rpaReady` remains as a compatibility alias for `rpaExecutionReady`.
- `REAL_BROWSER_MCP_STATE_DIR` can redirect mutable runtime state (contexts, tasks, RPA runs, logs, artifacts) to a writable temp directory without changing the installed broker/native-host path.
- In this maintainer browser environment, the `Extensions Reloader` Chrome extension is installed. `http://reload.extensions` can be used as a shortcut to reload unpacked extensions instead of manually opening `chrome://extensions`.

## Validation

Useful commands:

```bash
HOME=/tmp/real-browser-mcp-home node bin/cli.js tools
HOME=/tmp/real-browser-mcp-home node bin/cli.js mcp
HOME=/tmp/real-browser-mcp-agent-home REAL_BROWSER_MCP_BACKEND=agent node bin/cli.js tool browser_context_list
REAL_BROWSER_MCP_STATE_DIR=/tmp/real-browser-mcp-state node bin/cli.js tool browser_status --backend native
node --check bin/mcp-server.js
node --check bin/cli.js
node --check bin/native-host.cjs
node --check extension/background.js
npm run build
```

Useful live checks:

```bash
node bin/cli.js update
node bin/cli.js tool browser_open_tab --backend native '{"url":"http://reload.extensions"}'
node bin/cli.js status
node bin/cli.js self-test
python3 - <<'PY'
import json, os, subprocess
p = subprocess.Popen(
    [os.path.expanduser('~/.real-browser-mcp/mcp-wrapper.sh')],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    text=True,
)
for msg in (
    {
        'jsonrpc': '2.0',
        'id': 0,
        'method': 'initialize',
        'params': {
            'protocolVersion': '2025-06-18',
            'capabilities': {},
            'clientInfo': {'name': 'probe', 'title': 'Codex', 'version': '0.114.0'},
        },
    },
    {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 2, 'method': 'resources/list', 'params': {}},
    {'jsonrpc': '2.0', 'id': 3, 'method': 'prompts/list', 'params': {}},
):
    p.stdin.write(json.dumps(msg) + '\n')
    p.stdin.flush()
    print(p.stdout.readline().strip())
p.terminate()
PY
```

## Runtime Notes

- `node bin/cli.js self-test` is the current native extension-backed E2E verifier for screenshots, downloads, extract/task flows, route mock behavior, trace/HAR/video capture, and incognito-backed isolated contexts.
