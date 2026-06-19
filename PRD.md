# PRD — Real Browser MCP Dual Backend (Native + Agent)

## Summary
Real Browser MCP should feel like a single browser automation capability that can run against two backends: the **native Real Browser extension** (real Chrome profile) and **agent-browser** (headless Playwright). The default experience must use the native-extension path out of the box, while preserving agent-browser as an explicit opt-in for isolated headless workflows. Users should think: “Native is the default browser target unless I deliberately switch to agent.”

## Problem
- The plugin has two backends with different setup paths and capabilities, but users lack a clear, unified mental model for choosing between them.
- The current backend policy can auto-select agent-browser, which conflicts with the product focus on real-profile workflows.
- The system lacks a consistent way to signal which backend is active, how to switch, and what capabilities are available.

## Goals
1. Make the native extension backend the default whenever no override is provided.
2. Preserve agent-browser as an explicit opt-in backend for headless, isolated workflows.
3. Provide a clean mental model: **“Pick the browser target, run tasks there.”**
4. Offer clear UX affordances (CLI + UI + prompt-level) to pick or override the browser.
5. Gracefully degrade with explicit guidance when a backend isn’t available.

## Non-Goals
- Implementing new browser automation tools or APIs.
- Replacing the Chrome extension architecture.
- Perfect parity between backends (some feature gaps are acceptable).

## Personas
- **Power user (desktop)**: Wants tasks to run in their real Chrome profile (logged in, bookmarks, extensions).
- **Headless automation user**: Wants fast, repeatable headless runs in a clean profile.
- **Remote operator**: Runs automation on a separate host (server or tailnet) and needs stable headless sessions.

## Mental Model
- There is one **Browser toolset** with two **browser targets**:
  - **Native Browser**: Chrome extension + native host, uses the user’s live profile.
  - **Agent Browser**: Playwright-driven, headless, isolated profile.
- The user chooses which target to use for a task or session. If they don’t choose, Codex stays on Native Browser.

## Key User Stories
1. As a user, I can choose “Native Browser” when I need my logged-in profile.
2. As a user, I can choose “Agent Browser” for headless, repeatable automation.
3. As a user, I can set a default browser once and have it persist.
4. As a user, I can override the default for a specific task.
5. As a user, I can see which backend is in use and why.
6. As a user, I get a clear error if a backend is unavailable and instructions to fix it.

## Functional Requirements
### Default Selection
- Default backend mode is **native**:
  1. If the native extension broker is reachable, use native.
  2. Else, surface a native-backend setup error with instructions.
  3. Do not auto-fallback to agent-browser.
- Explicit user choice always overrides the default selection.
- **Auto mode** remains available only as an explicit opt-in and keeps agent-first behavior when selected.

### Backend Selection Surface Area
- **Config-level (global):** persisted default (`browser.backend = agent|native|auto`).
- **Session-level:** a per-session override selected in UI or CLI flags.
- **Task-level:** prompt annotation or tool parameter (e.g., `@browser agent`, `@browser native`).

### Capability Signaling
- `browser_status` returns:
  - `backend`: `agent-browser` or `extension`
  - `capabilities`: `profile_access`, `headless`, `tab_claims`, `file_uploads`, `downloads`
  - `active_session`: backend session identifier
- UI should expose the active backend and show whether it came from the default policy, an explicit override, or explicit auto-selection.

### Graceful Degradation
- If a task requests `native` but extension is unavailable, return a structured error plus setup steps.
- If a task requests `agent` but agent-browser is missing, offer installation instructions and suggest rerunning with native if the task does not require agent-specific isolation.

### Compatibility Requirements
- Existing env vars (`REAL_BROWSER_MCP_BACKEND`, agent-browser overrides) continue to work and override the default mode.
- No changes required to agent-browser CLI usage.

## UX/Flows
### Onboarding / First Use
1. User installs Real Browser MCP.
2. Codex checks backend availability.
3. Default uses the native extension backend.
4. UI or CLI surfaces the choice: “Using Native Browser. Switch → Agent Browser.”

### Switching Backends
- UI: a “Browser Target” selector in Settings.
- CLI: `codex run --browser=agent|native`.
- Prompt: `@browser agent` / `@browser native`.

### Error UX
- Structured error with:
  - Missing backend
  - How to install or enable
  - Explicit override guidance when the user wants the non-default backend

## Technical Considerations (Design Only)
- Introduce a **backend router** that encapsulates selection logic and capability reporting.
- Maintain feature matrix for parity gaps (e.g., tab claims not supported on agent-browser).
- Auto mode uses lightweight health checks on both backends, but the default native path only checks native availability.

## Capability Matrix (Target Behavior)
| Feature | Native Browser | Agent Browser | Notes |
| --- | --- | --- | --- |
| Real profile (cookies/logins) | ✅ | ❌ | Agent is isolated |
| Headless | ❌ | ✅ | Agent only |
| Tab ownership/claims | ✅ | ❌ | Current constraint |
| File uploads (large) | ⚠️ | ✅ | Agent preferred |
| Remote host | ⚠️ | ✅ | Agent gateway |
| Stability / replays | ✅ | ✅ | Both expected |

## Analytics / Telemetry
- Track backend usage (agent vs native) and selection reason (default vs explicit vs auto).
- Track backend errors and explicit opt-in frequency for agent and auto.

## Risks & Mitigations
- **User confusion about “two browsers”** → Always show active backend in status/UX.
- **Backend mismatch with task expectations** → Provide explicit “requires profile” hints in docs.
- **Agent-browser missing dependency** → Clear install instructions + explicit native rerun guidance.

## Rollout Plan
1. Ship native-default backend selection.
2. Keep `agent` and `auto` as explicit UI/CLI overrides.
3. Add migration for persisted defaults that resets legacy saved values to native once.
4. Add capability matrix + status reporting in `browser_status`.

## Open Questions
- Should agent-browser be bundled or remain optional dependency?
- What is the best UX surface in OpenWork for backend selection?
- Do we allow per-tool overrides or only per-session?
- How should “tab claims” limitations be surfaced to users?
- Should auto mode stay visible in primary UX, or move behind advanced settings only?
