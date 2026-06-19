#!/usr/bin/env node
"use strict";

const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ENV_PREFIX = "REAL_BROWSER_MCP";
function envValue(name) {
  return process.env[`${ENV_PREFIX}_${name}`];
}

const BASE_DIR = envValue("BASE_DIR") || path.join(os.homedir(), ".real-browser-mcp");
const SOCKET_PATH = getBrokerSocketPath();
const BROKER_AUTH_TOKEN = (envValue("BROKER_AUTH_TOKEN") || "").trim();

function getSafePipeName() {
  try {
    const username = os.userInfo().username || "user";
    return `real-browser-mcp-${username}`.replace(/[^a-zA-Z0-9._-]/g, "_");
  } catch {
    return "real-browser-mcp";
  }
}

function getBrokerSocketPath() {
  const override = envValue("BROKER_SOCKET");
  if (override) return override;
  if (process.platform === "win32") return `\\\\.\\pipe\\${getSafePipeName()}`;
  return path.join(BASE_DIR, "broker.sock");
}

function parseBrokerEndpoint(value) {
  if (typeof value === "string" && value.startsWith("tcp://")) {
    try {
      const parsed = new URL(value);
      const port = Number(parsed.port);
      if (!Number.isFinite(port) || port <= 0) throw new Error("Invalid broker TCP port");
      return { type: "tcp", host: parsed.hostname || "127.0.0.1", port };
    } catch (error) {
      throw new Error(`Invalid broker endpoint: ${value} (${error.message || error})`);
    }
  }
  return { type: "path", path: value };
}

fs.mkdirSync(BASE_DIR, { recursive: true });

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000;
const LEASE_TTL_MS = (() => {
  const raw = envValue("CLAIM_TTL_MS");
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 0) return value;
  return DEFAULT_LEASE_TTL_MS;
})();
const LEASE_SWEEP_MS =
  LEASE_TTL_MS > 0 ? Math.min(Math.max(10000, Math.floor(LEASE_TTL_MS / 2)), 60000) : 0;

// When true, release/sweep/disconnect will attempt to close Chrome tabs (not just release claims).
const CLOSE_TABS_ON_RELEASE = (() => {
  const raw = (envValue("CLOSE_ON_DISCONNECT") || "").trim().toLowerCase();
  if (raw === "false" || raw === "0") return false;
  return true; // default: close tabs
})();

// Maximum number of tabs a single session is allowed to claim. 0 = unlimited.
const MAX_SESSION_TABS = (() => {
  const raw = envValue("MAX_SESSION_TABS");
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return value;
  return 20; // sensible default
})();

function nowMs() {
  return Date.now();
}

function nowIso() {
  return new Date().toISOString();
}

function createJsonLineParser(onMessage) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk.toString("utf8");
    while (true) {
      const idx = buffer.indexOf("\n");
      if (idx === -1) return;
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        onMessage(JSON.parse(line));
      } catch {
        // ignore
      }
    }
  };
}

function writeJsonLine(socket, msg) {
  if (socket.destroyed) return;
  socket.write(JSON.stringify(msg) + "\n");
}

function wantsTab(toolName) {
  return ![
    "status",
    "get_tabs",
    "get_active_tab",
    "open_tab",
    "list_downloads",
    "cookies_get",
    "cookies_set",
    "cookies_clear",
  ].includes(toolName);
}

// --- State ---
const hosts = new Map(); // hostId -> { socket, metadata, connectedAt, lastSeenAt }
let latestHostId = null;
let nextExtId = 0;
const extPending = new Map(); // extId -> { resolve, reject, sessionId, hostId, timeout }

const clients = new Set();

// Tab ownership: tabId -> { sessionId, claimedAt, lastSeenAt }
const claims = new Map();
// Session state: sessionId -> { defaultTabId, hostId, lastSeenAt }
const sessionState = new Map();

function listHosts() {
  const out = [];
  for (const [hostId, info] of hosts.entries()) {
    out.push({
      hostId,
      connectedAt: info.connectedAt,
      lastSeenAt: new Date(info.lastSeenAt).toISOString(),
      metadata: info.metadata || {},
    });
  }
  out.sort((a, b) => a.hostId.localeCompare(b.hostId));
  return out;
}

function listClaims() {
  const out = [];
  for (const [tabId, info] of claims.entries()) {
    out.push({
      tabId,
      sessionId: info.sessionId,
      claimedAt: info.claimedAt,
      lastSeenAt: new Date(info.lastSeenAt).toISOString(),
    });
  }
  out.sort((a, b) => a.tabId - b.tabId);
  return out;
}

function listClaimsForSession(sessionId) {
  if (!sessionId) return [];
  return listClaims().filter((claim) => claim.sessionId === sessionId);
}

function sessionHasClaims(sessionId) {
  for (const info of claims.values()) {
    if (info.sessionId === sessionId) return true;
  }
  return false;
}

function sessionClaimCount(sessionId) {
  let count = 0;
  for (const info of claims.values()) {
    if (info.sessionId === sessionId) count++;
  }
  return count;
}

function getSessionState(sessionId) {
  if (!sessionId) return null;
  let state = sessionState.get(sessionId);
  if (!state) {
    state = { defaultTabId: null, hostId: null, lastSeenAt: nowMs() };
    sessionState.set(sessionId, state);
  }
  return state;
}

function touchSession(sessionId) {
  const state = getSessionState(sessionId);
  if (!state) return null;
  state.lastSeenAt = nowMs();
  return state;
}

function authorizeClient(client, msg) {
  if (!BROKER_AUTH_TOKEN) {
    client.authorized = true;
    return true;
  }
  if (client?.authorized) return true;
  const provided = typeof msg?.authToken === "string" ? msg.authToken.trim() : "";
  if (!provided || provided !== BROKER_AUTH_TOKEN) return false;
  client.authorized = true;
  return true;
}

function setDefaultTab(sessionId, tabId) {
  const state = getSessionState(sessionId);
  if (!state) return;
  state.defaultTabId = tabId;
  state.lastSeenAt = nowMs();
}

function setSessionHost(sessionId, hostId) {
  const state = getSessionState(sessionId);
  if (!state) return;
  state.hostId = hostId || null;
  state.lastSeenAt = nowMs();
}

function clearDefaultTab(sessionId, tabId) {
  const state = sessionState.get(sessionId);
  if (!state) return;
  if (tabId === undefined || state.defaultTabId === tabId) {
    state.defaultTabId = null;
  }
  state.lastSeenAt = nowMs();
}

function releaseClaim(tabId, { closeChromeTab = false } = {}) {
  const info = claims.get(tabId);
  if (!info) return;
  claims.delete(tabId);
  clearDefaultTab(info.sessionId, tabId);
  if (closeChromeTab) closeTabBestEffort(tabId);
}

function releaseClaimsForSession(sessionId, { closeTabs = false } = {}) {
  const tabIds = [];
  for (const [tabId, info] of claims.entries()) {
    if (info.sessionId === sessionId) {
      tabIds.push(tabId);
    }
  }
  for (const tabId of tabIds) {
    claims.delete(tabId);
  }
  clearDefaultTab(sessionId);
  sessionState.delete(sessionId);
  if (closeTabs) {
    for (const tabId of tabIds) closeTabBestEffort(tabId);
  }
}

function checkClaim(tabId, sessionId) {
  const existing = claims.get(tabId);
  if (!existing) return { ok: true };
  if (existing.sessionId === sessionId) return { ok: true };
  return { ok: false, error: `Tab ${tabId} is owned by another Codex session (${existing.sessionId})` };
}

function setClaim(tabId, sessionId) {
  const existing = claims.get(tabId);
  claims.set(tabId, {
    sessionId,
    claimedAt: existing ? existing.claimedAt : nowIso(),
    lastSeenAt: nowMs(),
  });
}

function touchClaim(tabId, sessionId) {
  const existing = claims.get(tabId);
  if (existing && existing.sessionId !== sessionId) return false;
  if (existing) {
    existing.lastSeenAt = nowMs();
  } else {
    setClaim(tabId, sessionId);
  }
  return true;
}

function cleanupStaleClaims() {
  if (!LEASE_TTL_MS) return;
  const now = nowMs();
  const staleTabIds = [];
  for (const [tabId, info] of claims.entries()) {
    if (now - info.lastSeenAt > LEASE_TTL_MS) {
      staleTabIds.push(tabId);
    }
  }
  for (const tabId of staleTabIds) {
    releaseClaim(tabId, { closeChromeTab: true });
  }
  const staleSessionIds = [];
  for (const [sessionId, state] of sessionState.entries()) {
    if (!sessionHasClaims(sessionId) && now - state.lastSeenAt > LEASE_TTL_MS) {
      staleSessionIds.push(sessionId);
    }
  }
  for (const sessionId of staleSessionIds) {
    sessionState.delete(sessionId);
  }
}

function getAvailableHostIds() {
  return Array.from(hosts.entries())
    .filter(([, info]) => info && info.socket && !info.socket.destroyed)
    .map(([hostId]) => hostId);
}

function resolveHost(sessionId, preferredHostId) {
  const available = getAvailableHostIds();
  if (!available.length) {
    throw new Error("Chrome extension is not connected (native host offline)");
  }

  if (preferredHostId) {
    const preferred = hosts.get(preferredHostId);
    if (!preferred || preferred.socket.destroyed) {
      throw new Error(`Requested browser host is unavailable: ${preferredHostId}`);
    }
    if (sessionId) setSessionHost(sessionId, preferredHostId);
    return { hostId: preferredHostId, entry: preferred };
  }

  const state = sessionId ? getSessionState(sessionId) : null;
  if (state?.hostId) {
    const bound = hosts.get(state.hostId);
    if (bound && !bound.socket.destroyed) {
      return { hostId: state.hostId, entry: bound };
    }
  }

  if (available.length === 1) {
    const hostId = available[0];
    if (sessionId) setSessionHost(sessionId, hostId);
    return { hostId, entry: hosts.get(hostId) };
  }

  throw new Error(
    `Multiple browser hosts are connected. Set REAL_BROWSER_MCP_HOST_ID to one of: ${available.join(", ")}`
  );
}

function callExtension(tool, args, sessionId, preferredHostId) {
  const { hostId, entry } = resolveHost(sessionId, preferredHostId);
  const extId = ++nextExtId;

  return new Promise((resolve, reject) => {
    extPending.set(extId, { resolve, reject, sessionId, hostId });
    writeJsonLine(entry.socket, {
      type: "to_extension",
      message: { type: "tool_request", id: extId, tool, args },
    });

    const timeout = setTimeout(() => {
      if (!extPending.has(extId)) return;
      extPending.delete(extId);
      reject(new Error("Timed out waiting for extension"));
    }, 60000);

    // attach timeout to resolver
    const pending = extPending.get(extId);
    if (pending) pending.timeout = timeout;
  });
}

/**
 * Best-effort close a Chrome tab via the extension. Silently ignores errors
 * (tab may already be closed, host may be disconnected, etc.).
 */
function closeTabBestEffort(tabId) {
  if (!CLOSE_TABS_ON_RELEASE) return;
  if (typeof tabId !== "number") return;
  if (!getAvailableHostIds().length) return;
  callExtension("close_tab", { tabId }, null, null).catch(() => {});
}

function parseTabListResult(result) {
  if (!result) return [];
  const payload = typeof result.content === "string" ? result.content : result.content ?? result;
  if (Array.isArray(payload)) return payload;
  if (typeof payload !== "string" || !payload.trim()) return [];
  try {
    const parsed = JSON.parse(payload);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function ensureSessionTab(sessionId, preferredHostId) {
  if (!sessionId) throw new Error("Missing sessionId for tab creation");
  if (MAX_SESSION_TABS > 0 && sessionClaimCount(sessionId) >= MAX_SESSION_TABS) {
    throw new Error(
      `Session ${sessionId} has reached the maximum number of claimed tabs (${MAX_SESSION_TABS}). ` +
      `Close unused tabs with browser_close_tab or raise REAL_BROWSER_MCP_MAX_SESSION_TABS.`
    );
  }
  const state = getSessionState(sessionId);
  const res = await callExtension("open_tab", { active: false }, sessionId, preferredHostId || state?.hostId || null);
  const tabId = res && typeof res.tabId === "number" ? res.tabId : undefined;
  if (!tabId) throw new Error("Failed to create a new tab for this session");
  touchClaim(tabId, sessionId);
  setDefaultTab(sessionId, tabId);
  return tabId;
}

async function handleTool(req, client) {
  const { tool, args = {}, sessionId, preferredHostId: explicitPreferredHostId = null } = req;
  if (!tool) throw new Error("Missing tool");

  if (sessionId) touchSession(sessionId);

  // Enforce session tab cap for tools that create new tabs
  if (tool === "open_tab" && sessionId && MAX_SESSION_TABS > 0 && sessionClaimCount(sessionId) >= MAX_SESSION_TABS) {
    throw new Error(
      `Session ${sessionId} has reached the maximum number of claimed tabs (${MAX_SESSION_TABS}). ` +
      `Close unused tabs with browser_close_tab or raise REAL_BROWSER_MCP_MAX_SESSION_TABS.`
    );
  }

  let tabId = args.tabId;
  const toolArgs = { ...args };

  const isCloseTool = tool === "close_tab";

  const preferredHostId = explicitPreferredHostId || client?.preferredHostId || null;

  if (wantsTab(tool)) {
    if (typeof tabId !== "number") {
      const state = getSessionState(sessionId);
      const defaultTabId = state && Number.isFinite(state.defaultTabId) ? state.defaultTabId : null;
      if (Number.isFinite(defaultTabId)) {
        tabId = defaultTabId;
      } else if (!isCloseTool) {
        tabId = await ensureSessionTab(sessionId, preferredHostId);
      } else {
        throw new Error("No tab owned by this session. Open a new tab first.");
      }
    }

    const claimCheck = checkClaim(tabId, sessionId);
    if (!claimCheck.ok) throw new Error(claimCheck.error);
  }
  const res = await callExtension(tool, { ...toolArgs, tabId }, sessionId, preferredHostId);

  const usedTabId =
    res && typeof res.tabId === "number" ? res.tabId : typeof tabId === "number" ? tabId : undefined;
  if (typeof usedTabId === "number") {
    if (isCloseTool) {
      if (claims.has(usedTabId)) {
        releaseClaim(usedTabId);
      } else {
        clearDefaultTab(sessionId, usedTabId);
      }
    } else {
      const claimed = touchClaim(usedTabId, sessionId);
      if (claimed) {
        setDefaultTab(sessionId, usedTabId);
      }
    }
  }

  return res;
}

function handleClientMessage(socket, client, msg) {
  if (msg && msg.type === "hello") {
    if (!authorizeClient(client, msg)) {
      socket.destroy();
      return;
    }
    client.role = msg.role || "unknown";
    client.sessionId = msg.sessionId;
    client.preferredHostId = typeof msg.preferredHostId === "string" ? msg.preferredHostId : null;
    if (client.sessionId) touchSession(client.sessionId);
    return;
  }

  if (msg && msg.type === "from_extension") {
    if (!authorizeClient(client, msg)) {
      socket.destroy();
      return;
    }
    const message = msg.message;
    if (message && message.type === "extension_hello" && client.role === "native-host") {
      const previousHostId = client.hostId || null;
      const hostId =
        typeof message.hostId === "string" && message.hostId.trim()
          ? message.hostId.trim()
          : `host-${Date.now()}`;
      if (previousHostId && previousHostId !== hostId) {
        const previous = hosts.get(previousHostId);
        if (previous?.socket === socket) {
          hosts.delete(previousHostId);
          if (latestHostId === previousHostId) latestHostId = null;
        }
        for (const pending of extPending.values()) {
          if (pending.hostId === previousHostId) pending.hostId = hostId;
        }
        for (const state of sessionState.values()) {
          if (state.hostId === previousHostId) state.hostId = hostId;
        }
      }
      client.hostId = hostId;
      const existing = hosts.get(hostId);
      hosts.set(hostId, {
        socket,
        metadata: message.metadata || {},
        connectedAt: existing?.connectedAt || nowIso(),
        lastSeenAt: nowMs(),
      });
      latestHostId = hostId;
      writeJsonLine(socket, { type: "host_ready", claims: listClaims(), hostId });
      return;
    }
    if (message && message.type === "tool_response" && typeof message.id === "number") {
      if (client.hostId && hosts.has(client.hostId)) {
        hosts.get(client.hostId).lastSeenAt = nowMs();
      }
      const pending = extPending.get(message.id);
      if (!pending) return;
      extPending.delete(message.id);
      if (pending.timeout) clearTimeout(pending.timeout);

      if (message.error) {
        pending.reject(new Error(message.error.content || String(message.error)));
      } else {
        // Forward full result payload so callers can read tabId
        pending.resolve(message.result);
      }
    }
    return;
  }

  if (msg && msg.type === "request" && typeof msg.id === "number") {
    if (!authorizeClient(client, msg)) {
      writeJsonLine(socket, { type: "response", id: msg.id, ok: false, error: "Unauthorized broker client" });
      return;
    }
    const requestId = msg.id;
    const sessionId = msg.sessionId || client.sessionId;
    const preferredHostId =
      typeof msg.preferredHostId === "string" && msg.preferredHostId.trim()
        ? msg.preferredHostId.trim()
        : client.preferredHostId || null;
    if (sessionId) touchSession(sessionId);

    const replyOk = (data) => writeJsonLine(socket, { type: "response", id: requestId, ok: true, data });
    const replyErr = (err) =>
      writeJsonLine(socket, { type: "response", id: requestId, ok: false, error: err.message || String(err) });

    (async () => {
      try {
        if (msg.op === "status") {
          const state = sessionId ? sessionState.get(sessionId) : null;
          const sessionClaims = listClaimsForSession(sessionId);
          const sessionInfo = state
            ? {
                sessionId,
                defaultTabId: state.defaultTabId,
                hostId: state.hostId,
                lastSeenAt: new Date(state.lastSeenAt).toISOString(),
                claimedTabIds: sessionClaims.map((claim) => claim.tabId),
                claimCount: sessionClaims.length,
              }
            : null;
          replyOk({
            broker: true,
            hostConnected: getAvailableHostIds().length > 0,
            hosts: listHosts(),
            latestHostId,
            claims: listClaims(),
            leaseTtlMs: LEASE_TTL_MS,
            session: sessionInfo,
          });
          return;
        }

        if (msg.op === "list_claims") {
          replyOk({ claims: listClaims() });
          return;
        }

        if (msg.op === "claim_tab") {
          const tabId = msg.tabId;
          const force = !!msg.force;
          if (typeof tabId !== "number") throw new Error("tabId is required");
          const existing = claims.get(tabId);
          const tabsResult = await callExtension("get_tabs", {}, sessionId, preferredHostId);
          const availableTabs = parseTabListResult(tabsResult);
          const tabExists = availableTabs.some((entry) => Number(entry?.id) === tabId);
          if (!tabExists) {
            if (existing?.sessionId === sessionId) {
              releaseClaim(tabId);
            }
            throw new Error(`Tab ${tabId} is not available.`);
          }
          if (existing && existing.sessionId !== sessionId && !force) {
            throw new Error(`Tab ${tabId} is owned by another Codex session (${existing.sessionId})`);
          }
          if (existing && existing.sessionId !== sessionId && force) {
            clearDefaultTab(existing.sessionId, tabId);
          }
          setClaim(tabId, sessionId);
          setDefaultTab(sessionId, tabId);
          replyOk({ ok: true, tabId, sessionId });
          return;
        }

        if (msg.op === "release_tab") {
          const tabId = msg.tabId;
          if (typeof tabId !== "number") throw new Error("tabId is required");
          const existing = claims.get(tabId);
          if (!existing) {
            replyOk({ ok: true, tabId, released: false });
            return;
          }
          if (existing.sessionId !== sessionId) {
            throw new Error(`Tab ${tabId} is owned by another Codex session (${existing.sessionId})`);
          }
          releaseClaim(tabId);
          replyOk({ ok: true, tabId, released: true });
          return;
        }

        if (msg.op === "tool") {
          const result = await handleTool(
            { tool: msg.tool, args: msg.args || {}, sessionId, preferredHostId },
            client
          );
          replyOk(result);
          return;
        }

        throw new Error(`Unknown op: ${msg.op}`);
      } catch (e) {
        replyErr(e);
      }
    })();

    return;
  }
}

function start() {
  const endpoint = parseBrokerEndpoint(SOCKET_PATH);
  try {
    if (endpoint.type === "path" && fs.existsSync(SOCKET_PATH)) fs.unlinkSync(SOCKET_PATH);
  } catch {
    // ignore
  }

  const server = net.createServer((socket) => {
    socket.setNoDelay(true);

    const client = { role: "unknown", sessionId: null, authorized: !BROKER_AUTH_TOKEN };
    clients.add(client);

    socket.on(
      "data",
      createJsonLineParser((msg) => handleClientMessage(socket, client, msg))
    );

    socket.on("close", () => {
      clients.delete(client);
      if (client.role === "native-host") {
        if (client.hostId && hosts.get(client.hostId)?.socket === socket) {
          hosts.delete(client.hostId);
          if (latestHostId === client.hostId) latestHostId = getAvailableHostIds()[0] || null;
        }
        for (const [extId, pending] of extPending.entries()) {
          if (pending.hostId && pending.hostId !== client.hostId) continue;
          extPending.delete(extId);
          if (pending.timeout) clearTimeout(pending.timeout);
          pending.reject(new Error("Native host disconnected"));
        }
      }
      if (client.sessionId) releaseClaimsForSession(client.sessionId, { closeTabs: true });
    });

    socket.on("error", () => {
      // close handler will clean up
    });
  });

  if (endpoint.type === "tcp") {
    server.listen(endpoint.port, endpoint.host, () => {
      console.error(`[browser-broker] listening on tcp://${endpoint.host}:${endpoint.port}`);
    });
  } else {
    server.listen(SOCKET_PATH, () => {
      try {
        fs.chmodSync(SOCKET_PATH, 0o600);
      } catch {}
      console.error(`[browser-broker] listening on ${SOCKET_PATH}`);
    });
  }

  server.on("error", (err) => {
    console.error("[browser-broker] server error", err);
    process.exit(1);
  });
}

if (LEASE_TTL_MS > 0 && LEASE_SWEEP_MS > 0) {
  const timer = setInterval(cleanupStaleClaims, LEASE_SWEEP_MS);
  if (typeof timer.unref === "function") timer.unref();
}

start();
