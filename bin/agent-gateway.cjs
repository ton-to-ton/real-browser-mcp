#!/usr/bin/env node
"use strict";

const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const session =
  (process.env.OPENCODE_BROWSER_AGENT_SESSION || process.env.AGENT_BROWSER_SESSION || "default").trim();
const socketPath =
  process.env.OPENCODE_BROWSER_AGENT_SOCKET || path.join(os.tmpdir(), `agent-browser-${session}.sock`);

// Helper: return the first non-empty trimmed value from a list of env var names.
function firstEnv(...names) {
  for (const name of names) {
    const v = (process.env[name] || "").trim();
    if (v) return v;
  }
  return "";
}

function getPortForSession(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash << 5) - hash + name.charCodeAt(i);
    hash |= 0;
  }
  return 49152 + (Math.abs(hash) % 16383);
}

// Default to loopback. Only bind elsewhere when host is explicitly set.
// REAL_BROWSER_MCP_* takes precedence; OPENCODE_* accepted as fallback.
const host =
  firstEnv(
    "REAL_BROWSER_MCP_AGENT_GATEWAY_HOST",
    "OPENCODE_BROWSER_AGENT_GATEWAY_HOST",
    "REAL_BROWSER_MCP_AGENT_HOST",
    "OPENCODE_BROWSER_AGENT_HOST",
  ) || "127.0.0.1";
const port =
  Number(
    firstEnv(
      "REAL_BROWSER_MCP_AGENT_GATEWAY_PORT",
      "OPENCODE_BROWSER_AGENT_GATEWAY_PORT",
      "REAL_BROWSER_MCP_AGENT_PORT",
      "OPENCODE_BROWSER_AGENT_PORT",
    )
  ) || getPortForSession(session);

// REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN is canonical; OPENCODE_ variant accepted as fallback.
const GATEWAY_TOKEN = firstEnv(
  "REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN",
  "OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN",
);
const HANDSHAKE_TIMEOUT_MS = 5000;
const MAX_HANDSHAKE_BYTES = 4096;

function isLoopback(h) {
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

// SAFETY INVARIANT: non-loopback without token is refused at startup.
if (!isLoopback(host) && !GATEWAY_TOKEN) {
  process.stderr.write(
    `[agent-gateway] ERROR: Binding to non-loopback host "${host}" without a token is not allowed.\n` +
    `[agent-gateway] Set REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN to a shared secret before binding to a non-loopback interface.\n` +
    `[agent-gateway] (OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN is also accepted as a fallback.)\n`
  );
  process.exit(1);
}

function resolveDaemonPath() {
  const override = process.env.OPENCODE_BROWSER_AGENT_DAEMON;
  if (override) return override;
  try {
    return require.resolve("agent-browser/dist/daemon.js");
  } catch {
    return null;
  }
}

function shouldAutoStart() {
  const autoStart = (process.env.OPENCODE_BROWSER_AGENT_AUTOSTART || "").toLowerCase();
  return !["0", "false", "no"].includes(autoStart);
}

function startDaemon() {
  if (!shouldAutoStart()) return;
  const daemonPath = resolveDaemonPath();
  if (!daemonPath) {
    console.error("[agent-gateway] agent-browser dependency not found.");
    return;
  }
  try {
    const child = spawn(process.execPath, [daemonPath], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        AGENT_BROWSER_SESSION: session,
        AGENT_BROWSER_DAEMON: "1",
      },
    });
    child.unref();
  } catch (err) {
    console.error("[agent-gateway] Failed to start daemon:", err?.message || err);
  }
}

async function sleep(ms) {
  return await new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectAgentSocket() {
  return await new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", (err) => reject(err));
  });
}

async function createAgentConnection() {
  try {
    return await connectAgentSocket();
  } catch {
    startDaemon();
    for (let attempt = 0; attempt < 20; attempt++) {
      await sleep(100);
      try {
        return await connectAgentSocket();
      } catch {}
    }
    throw new Error(`Could not connect to agent-browser socket at ${socketPath}`);
  }
}

const server = net.createServer((client) => {
  if (!GATEWAY_TOKEN) {
    // No token configured — loopback-only passthrough (backward compat).
    connectAgentAndPipe(client, Buffer.alloc(0));
    return;
  }

  // Auth handshake: buffer until first newline, validate authToken, then forward remainder.
  let buf = Buffer.alloc(0);
  let handshakeDone = false;

  const timeoutId = setTimeout(() => {
    if (!handshakeDone) {
      console.error("[agent-gateway] Auth handshake timeout; closing connection.");
      client.destroy();
    }
  }, HANDSHAKE_TIMEOUT_MS);

  function onData(chunk) {
    if (handshakeDone) return;
    buf = Buffer.concat([buf, chunk]);

    if (buf.length > MAX_HANDSHAKE_BYTES) {
      clearTimeout(timeoutId);
      console.error("[agent-gateway] Auth line too large; closing connection.");
      client.destroy();
      return;
    }

    const nlIdx = buf.indexOf(0x0a); // '\n'
    if (nlIdx === -1) return; // not enough data yet

    clearTimeout(timeoutId);
    handshakeDone = true;
    client.pause();
    client.removeListener("data", onData);
    client.removeListener("error", onHandshakeError);
    client.removeListener("close", onHandshakeClose);
    client.removeListener("end", onHandshakeClose);

    const line = buf.slice(0, nlIdx).toString("utf8").trim();
    const remainder = buf.slice(nlIdx + 1);

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      console.error("[agent-gateway] Malformed auth line; closing connection.");
      client.destroy();
      return;
    }

    const provided = typeof msg?.authToken === "string" ? msg.authToken.trim() : "";
    if (!provided || provided !== GATEWAY_TOKEN) {
      console.error("[agent-gateway] Auth token mismatch; closing connection.");
      client.destroy();
      return;
    }

    // Auth accepted — connect upstream and replay buffered post-handshake bytes.
    connectAgentAndPipe(client, remainder);
  }

  function onHandshakeError() {
    clearTimeout(timeoutId);
    handshakeDone = true;
    client.removeListener("data", onData);
    client.removeListener("close", onHandshakeClose);
    client.removeListener("end", onHandshakeClose);
    try { client.destroy(); } catch {}
  }

  function onHandshakeClose() {
    clearTimeout(timeoutId);
    handshakeDone = true;
    client.removeListener("data", onData);
    client.removeListener("error", onHandshakeError);
    client.removeListener("close", onHandshakeClose);
    client.removeListener("end", onHandshakeClose);
  }

  client.on("data", onData);
  client.once("error", onHandshakeError);
  client.once("close", onHandshakeClose);
  client.once("end", onHandshakeClose);
});

async function connectAgentAndPipe(client, remainder) {
  let upstream = null;
  let clientClosed = client.destroyed || client.readableEnded || client.writableEnded;
  let tempHandlersInstalled = false;

  function onClientDisconnected() {
    clientClosed = true;
    if (upstream && !upstream.destroyed) {
      upstream.destroy();
    }
  }

  function installTemporaryClientHandlers() {
    if (tempHandlersInstalled) return;
    tempHandlersInstalled = true;
    client.on("error", onClientDisconnected);
    client.on("close", onClientDisconnected);
    client.on("end", onClientDisconnected);
  }

  function removeTemporaryClientHandlers() {
    if (!tempHandlersInstalled) return;
    tempHandlersInstalled = false;
    client.removeListener("error", onClientDisconnected);
    client.removeListener("close", onClientDisconnected);
    client.removeListener("end", onClientDisconnected);
  }

  client.pause();
  installTemporaryClientHandlers();

  try {
    upstream = await createAgentConnection();
  } catch (err) {
    removeTemporaryClientHandlers();
    if (!clientClosed && !client.destroyed) {
      client.end();
    }
    console.error("[agent-gateway] Connection failed:", err?.message || err);
    return;
  }

  if (clientClosed || client.destroyed || client.readableEnded) {
    removeTemporaryClientHandlers();
    if (upstream && !upstream.destroyed) {
      upstream.destroy();
    }
    return;
  }

  removeTemporaryClientHandlers();

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { client.destroy(); } catch {}
    try { upstream.destroy(); } catch {}
  };

  client.on("error", close);
  upstream.on("error", close);
  client.on("close", close);
  upstream.on("close", close);

  client.pipe(upstream);
  upstream.pipe(client);

  // Replay any bytes that arrived after the auth line before resuming the
  // paused client stream, preserving order with bytes buffered during connect.
  if (remainder && remainder.length > 0) {
    upstream.write(remainder);
  }

  client.resume();
}

server.on("error", (err) => {
  console.error("[agent-gateway] Server error:", err?.message || err);
  process.exit(1);
});

server.listen(port, host, () => {
  console.log(`[agent-gateway] Listening on ${host}:${port}`);
  console.log(`[agent-gateway] Proxying to ${socketPath}`);
  if (GATEWAY_TOKEN) {
    console.log(`[agent-gateway] Auth token configured; handshake required.`);
  }
});
