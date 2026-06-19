#!/usr/bin/env node
"use strict";

// Chrome Native Messaging host for Real Browser MCP.
// Speaks length-prefixed JSON over stdin/stdout and forwards messages to the local broker over a unix socket.

const net = require("net");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ENV_PREFIX = "REAL_BROWSER_MCP";
function envValue(name) {
  return process.env[`${ENV_PREFIX}_${name}`];
}

const BASE_DIR = envValue("BASE_DIR") || path.join(os.homedir(), ".real-browser-mcp");
const SOCKET_PATH = getBrokerSocketPath();
const BROKER_PATH = path.join(BASE_DIR, "broker.cjs");
const BROKER_AUTH_TOKEN = (envValue("BROKER_AUTH_TOKEN") || "").trim();
const EXTENSION_PING_INTERVAL_MS = 2000;
const BROKER_VALIDATION_TIMEOUT_MS = 1500;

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
    const parsed = new URL(value);
    const port = Number(parsed.port);
    if (!Number.isFinite(port) || port <= 0) {
      throw new Error(`Invalid broker TCP endpoint: ${value}`);
    }
    return { type: "tcp", host: parsed.hostname || "127.0.0.1", port };
  }
  return { type: "path", path: value };
}

fs.mkdirSync(BASE_DIR, { recursive: true });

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
  socket.write(JSON.stringify(msg) + "\n");
}

async function validateBrokerSocket(socket) {
  return await new Promise((resolve, reject) => {
    const requestId = 1;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeoutId);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(socket);
    };
    const parser = createJsonLineParser((msg) => {
      if (!msg || msg.type !== "response" || msg.id !== requestId) return;
      if (msg.ok) {
        finish(null);
      } else {
        finish(new Error(msg.error || "Broker validation failed"));
      }
    });
    const onData = (chunk) => parser(chunk);
    const onError = (error) => finish(error);
    const onClose = () => finish(new Error("Broker socket closed during validation"));
    const timeoutId = setTimeout(() => finish(new Error("Timed out waiting for broker validation")), BROKER_VALIDATION_TIMEOUT_MS);

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    writeJsonLine(socket, {
      type: "hello",
      role: "native-host",
      ...(BROKER_AUTH_TOKEN ? { authToken: BROKER_AUTH_TOKEN } : {}),
    });
    writeJsonLine(socket, {
      type: "request",
      id: requestId,
      op: "status",
      ...(BROKER_AUTH_TOKEN ? { authToken: BROKER_AUTH_TOKEN } : {}),
    });
  });
}

function maybeStartBroker() {
  try {
    if (!fs.existsSync(BROKER_PATH)) return;
    const child = spawn(process.execPath, [BROKER_PATH], { detached: true, stdio: "ignore" });
    child.unref();
  } catch {
    // ignore
  }
}

async function connectToBroker() {
  return await new Promise((resolve, reject) => {
    const endpoint = parseBrokerEndpoint(SOCKET_PATH);
    const socket = endpoint.type === "tcp"
      ? net.createConnection({ host: endpoint.host, port: endpoint.port })
      : net.createConnection(endpoint.path);
    socket.once("connect", async () => {
      try {
        resolve(await validateBrokerSocket(socket));
      } catch (error) {
        try {
          socket.destroy();
        } catch {}
        reject(error);
      }
    });
    socket.once("error", (err) => reject(err));
  });
}

async function ensureBroker() {
  let lastError = null;
  try {
    return await connectToBroker();
  } catch (error) {
    lastError = error;
    maybeStartBroker();
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        return await connectToBroker();
      } catch (error) {
        lastError = error;
      }
    }
    const suffix = lastError ? ` (${lastError.code || "error"}: ${lastError.message || lastError})` : "";
    throw new Error(`Could not connect to broker${suffix}`);
  }
}

// --- Native messaging framing ---
let stdinBuffer = Buffer.alloc(0);

function writeNativeMessage(obj) {
  try {
    const payload = Buffer.from(JSON.stringify(obj), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    process.stdout.write(Buffer.concat([header, payload]));
  } catch (e) {
    console.error("[native-host] write error", e.message);
  }
}

function onStdinData(chunk, onMessage) {
  stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
  while (stdinBuffer.length >= 4) {
    const len = stdinBuffer.readUInt32LE(0);
    if (len > 4 * 1024 * 1024) {
      console.error("[native-host] message too large, dropping", len);
      process.exit(1);
    }
    if (stdinBuffer.length < 4 + len) return;
    const body = stdinBuffer.subarray(4, 4 + len);
    stdinBuffer = stdinBuffer.subarray(4 + len);
    try {
      onMessage(JSON.parse(body.toString("utf8")));
    } catch {
      // ignore
    }
  }
}

(async () => {
  const broker = await ensureBroker();
  const pingTimer = setInterval(() => {
    writeNativeMessage({ type: "ping" });
  }, EXTENSION_PING_INTERVAL_MS);
  if (typeof pingTimer.unref === "function") pingTimer.unref();
  broker.setNoDelay(true);
  broker.on("data", createJsonLineParser((msg) => {
    if (msg && msg.type === "to_extension" && msg.message) {
      writeNativeMessage(msg.message);
    }
  }));

  broker.on("close", () => {
    clearInterval(pingTimer);
    process.exit(0);
  });

  broker.on("error", () => {
    clearInterval(pingTimer);
    process.exit(1);
  });

  process.stdin.on("data", (chunk) =>
    onStdinData(chunk, (message) => {
      // Forward extension-origin messages to broker.
      writeJsonLine(broker, { type: "from_extension", message });
    })
  );

  process.stdin.on("end", () => {
    clearInterval(pingTimer);
    try {
      broker.end();
    } catch {}
    process.exit(0);
  });
})().catch((error) => {
  console.error("[native-host] fatal:", error.message || error);
  process.exit(1);
});
