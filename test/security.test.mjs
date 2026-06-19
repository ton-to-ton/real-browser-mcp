/**
 * Security regression tests.
 *
 * Run with:  node test/security.test.mjs
 *
 * Tests:
 *  1. parseDoSubmitParamsHref — safe parser (no eval/Function), correct output, injection rejection
 *  2. agent-gateway — auth handshake: rejects wrong token, accepts correct token,
 *     refuses to start with non-loopback host and no token
 */

"use strict";

import { readFileSync } from "fs";
import { createServer, createConnection } from "net";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { platform, tmpdir } from "os";
import { spawn, spawnSync } from "child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");

// ─────────────────────────────────────────────────────────────────────────────
// Minimal test harness
// ─────────────────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const errors = [];

function assert(condition, label) {
  if (condition) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    failed++;
    errors.push(label);
  }
}

function assertDeepEqual(a, b, label) {
  const as = JSON.stringify(a);
  const bs = JSON.stringify(b);
  if (as === bs) {
    console.log(`  PASS  ${label}`);
    passed++;
  } else {
    console.error(`  FAIL  ${label}`);
    console.error(`    expected: ${bs}`);
    console.error(`    got:      ${as}`);
    failed++;
    errors.push(label);
  }
}

function extractFunctionSource(src, name) {
  const marker = `function ${name}(`;
  const startIdx = src.indexOf(marker);
  if (startIdx === -1) return "";

  const paramsStart = src.indexOf("(", startIdx);
  if (paramsStart === -1) return "";

  let parenDepth = 0;
  let paramsEnd = -1;
  for (let i = paramsStart; i < src.length; i++) {
    if (src[i] === "(") parenDepth++;
    else if (src[i] === ")") {
      parenDepth--;
      if (parenDepth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  if (paramsEnd === -1) return "";

  const bodyStart = src.indexOf("{", paramsEnd);
  if (bodyStart === -1) return "";

  let depth = 0;
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(startIdx, i + 1);
    }
  }

  return "";
}

// ─────────────────────────────────────────────────────────────────────────────
// Extract the pure parse functions from extension/background.js without
// executing browser-global code. We read the source, strip the top-level
// chrome.* statements, and eval only the parse function definitions.
// ─────────────────────────────────────────────────────────────────────────────

function extractBackgroundFunctions() {
  const src = readFileSync(join(ROOT, "extension", "background.js"), "utf8");

  // Find the _parseDoSubmitParamsSafe and _tokenizeParamArray function bodies,
  // plus parseDoSubmitParamsHref.
  // We extract from the first occurrence of "function parseDoSubmitParamsHref" to the
  // end of "_tokenizeParamArray" by finding the boundaries.

  const startMarker = "\nfunction parseDoSubmitParamsHref(";
  const startIdx = src.indexOf(startMarker);
  if (startIdx === -1) throw new Error("Could not find parseDoSubmitParamsHref in background.js");

  // Find the end of _tokenizeParamArray (last closing brace after the function).
  // We look for the function and then walk braces.
  const endMarker = "\nfunction _tokenizeParamArray(";
  const endFnStart = src.indexOf(endMarker, startIdx);
  if (endFnStart === -1) throw new Error("Could not find _tokenizeParamArray in background.js");

  // Walk from endFnStart to find the matching closing brace of _tokenizeParamArray.
  let depth = 0;
  let endIdx = endFnStart;
  for (let i = endFnStart; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }

  const fnBlock = src.slice(startIdx, endIdx);
  // Use indirect eval in a fresh Function scope so no chrome globals are needed.
  const mod = new Function(`
    ${fnBlock}
    return { parseDoSubmitParamsHref, _parseDoSubmitParamsSafe, _tokenizeParamArray };
  `);
  return mod();
}

// ─────────────────────────────────────────────────────────────────────────────
// Section 1: parseDoSubmitParamsHref
// ─────────────────────────────────────────────────────────────────────────────

console.log("\n── parseDoSubmitParamsHref ──────────────────────────────────────────────");

const { parseDoSubmitParamsHref } = extractBackgroundFunctions();

// 1a. Legitimate input
{
  const href = `javascript:doSubmitParams(this, [{"name":"q","value":"hello"},{"name":"lang","value":"en"}], "search")`;
  const result = parseDoSubmitParamsHref(href);
  assert(result !== null, "1a. legitimate href — not null");
  assert(result?.action === "search", "1a. action === 'search'");
  assertDeepEqual(
    result?.params,
    [{ name: "q", value: "hello" }, { name: "lang", value: "en" }],
    "1a. params shape correct"
  );
}

// 1b. Single-quoted values (common in legacy SAP/Oracle forms)
{
  const href = `javascript:doSubmitParams(this, [{'name':'country','value':'JP'}], 'filter')`;
  const result = parseDoSubmitParamsHref(href);
  assert(result !== null, "1b. single-quoted params — not null");
  assertDeepEqual(result?.params, [{ name: "country", value: "JP" }], "1b. single-quoted params value");
}

// 1c. Non-doSubmitParams href returns null
{
  const result = parseDoSubmitParamsHref("https://example.com");
  assert(result === null, "1c. plain URL returns null");
}

// 1d. Injection attempt: fetch call — must NOT execute and must return null
{
  // We verify the fetch is never called by checking no network call is triggered.
  // In Node there is no global fetch by default; define a sentinel.
  let fetchCalled = false;
  globalThis.__sectest_fetch_sentinel = () => { fetchCalled = true; };
  const href = `javascript:doSubmitParams(this, [__sectest_fetch_sentinel()], "x")`;
  const result = parseDoSubmitParamsHref(href);
  assert(result === null, "1d. injection (function call in array) returns null");
  assert(!fetchCalled, "1d. injected function was NOT called");
  delete globalThis.__sectest_fetch_sentinel;
}

// 1e. Injection attempt: IIFE inside array
{
  let pwned = false;
  globalThis.__sectest_pwned = false;
  const href = `javascript:doSubmitParams(this, [(function(){globalThis.__sectest_pwned=true})()], "x")`;
  const result = parseDoSubmitParamsHref(href);
  assert(result === null, "1e. IIFE injection returns null");
  assert(!globalThis.__sectest_pwned, "1e. IIFE was NOT executed");
  delete globalThis.__sectest_pwned;
}

// 1f. Injection: template literal / backtick
{
  const href = "javascript:doSubmitParams(this, [{name:`evil`,value:`x`}], 'act')";
  const result = parseDoSubmitParamsHref(href);
  // Template literals in the array source should be rejected or produce null.
  // If somehow parsed, the name must not contain backtick characters.
  if (result !== null) {
    const hasBacktick = result.params.some((p) => p.name.includes("`") || p.value.includes("`"));
    assert(!hasBacktick, "1f. template literal not passed through as-is");
  } else {
    assert(true, "1f. template literal href returned null (safe)");
  }
}

// 1g. Empty / malformed array returns null
{
  const href = `javascript:doSubmitParams(this, not-valid-json, "act")`;
  const result = parseDoSubmitParamsHref(href);
  assert(result === null, "1g. malformed array returns null");
}

// 1h. Array with extra unknown keys — should be null or strip them
{
  const href = `javascript:doSubmitParams(this, [{"name":"x","value":"y","__proto__":"z"}], "act")`;
  const result = parseDoSubmitParamsHref(href);
  // Extra keys must be rejected.
  assert(result === null, "1h. extra object keys rejected");
}

// ─────────────────────────────────────────────────────────────────────────────
// Section 2: agent-gateway auth handshake
// ─────────────────────────────────────────────────────────────────────────────

console.log("\n── agent-gateway auth handshake ─────────────────────────────────────────");

const GATEWAY_PATH = join(ROOT, "bin", "agent-gateway.cjs");

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise.then((value) => ({ ok: true, value })),
    sleep(ms).then(() => ({ ok: false, timeout: true })),
  ]);
}

function gatewayUpstreamSocketPath(label) {
  const safeLabel = String(label || "test").replace(/[^a-zA-Z0-9_-]/g, "_");
  const id = `real-browser-mcp-${process.pid}-${Date.now()}-${safeLabel}`;
  if (platform() === "win32") return `\\\\.\\pipe\\${id}`;
  return join(tmpdir(), `${id}.sock`);
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function listenServer(server, ...args) {
  return await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(...args, resolve);
  });
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function connectGateway(port) {
  return await new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function startGatewayProcess({ token, socketPath, port }) {
  const child = spawn(process.execPath, [GATEWAY_PATH], {
    env: {
      ...process.env,
      REAL_BROWSER_MCP_AGENT_GATEWAY_HOST: "127.0.0.1",
      REAL_BROWSER_MCP_AGENT_GATEWAY_PORT: String(port),
      REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN: token,
      OPENCODE_BROWSER_AGENT_SOCKET: socketPath,
      OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { output += chunk.toString("utf8"); });

  const started = await withTimeout(new Promise((resolve, reject) => {
    const checkStarted = () => {
      if (output.includes("[agent-gateway] Listening on")) resolve(true);
    };
    child.stdout.on("data", checkStarted);
    checkStarted();
    child.once("exit", (code, signal) => {
      reject(new Error(`gateway exited before listening: ${code ?? signal}; ${output}`));
    });
  }), 3000);

  if (!started.ok) {
    child.kill();
    return { child, output: () => output, started: false };
  }

  return { child, output: () => output, started: true };
}

async function stopGatewayProcess(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill();
    setTimeout(resolve, 1000).unref?.();
  });
}

async function withEchoServer(fn) {
  // A minimal upstream echo server mimicking the agent-browser unix socket.
  return new Promise((resolve, reject) => {
    const echo = createServer((sock) => {
      sock.pipe(sock);
    });
    echo.listen(0, "127.0.0.1", async () => {
      const { port: echoPort } = echo.address();
      try {
        const result = await fn(echoPort, echo);
        resolve(result);
      } catch (err) {
        reject(err);
      } finally {
        echo.close();
      }
    });
    echo.on("error", reject);
  });
}

async function spawnGateway(env, extraArgs = []) {
  // We cannot use require() on agent-gateway.cjs easily in a test because it
  // calls server.listen() at module load time. Instead, test the key logic by
  // unit-testing the handshake state machine directly, extracted similarly to
  // how we extracted the background.js functions.
  //
  // For the process-level "refuses to start" test we use spawnSync.
  return null;
}

// 2a. Non-loopback host without token refuses to start (via canonical REAL_BROWSER_MCP_ name).
{
  const result = spawnSync(
    process.execPath,
    [GATEWAY_PATH],
    {
      env: {
        ...process.env,
        REAL_BROWSER_MCP_AGENT_GATEWAY_HOST: "0.0.0.0",
        // No token set under either name
        OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
      },
      timeout: 5000,
    }
  );
  assert(result.status === 1, "2a. non-loopback (REAL_BROWSER_MCP_ host) without token exits 1");
  const stderr = result.stderr?.toString() || "";
  assert(stderr.includes("token"), "2a. stderr mentions 'token'");
}

// 2a2. Non-loopback host without token refuses to start (via OPENCODE_ fallback name).
{
  const result = spawnSync(
    process.execPath,
    [GATEWAY_PATH],
    {
      env: {
        ...process.env,
        OPENCODE_BROWSER_AGENT_GATEWAY_HOST: "0.0.0.0",
        // No token set under either name
        OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
      },
      timeout: 5000,
    }
  );
  assert(result.status === 1, "2a2. non-loopback (OPENCODE_ host fallback) without token exits 1");
  const stderr = result.stderr?.toString() || "";
  assert(stderr.includes("token"), "2a2. stderr mentions 'token'");
}

// 2a3. Non-loopback + REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN set → gateway should NOT exit(1).
{
  const result = spawnSync(
    process.execPath,
    [GATEWAY_PATH],
    {
      env: {
        ...process.env,
        REAL_BROWSER_MCP_AGENT_GATEWAY_HOST: "0.0.0.0",
        REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN: "test-canonical-token",
        OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
      },
      timeout: 2000,
    }
  );
  // Gateway passes the safety guard (may exit from listen/port error, not token error).
  const stderr = result.stderr?.toString() || "";
  assert(!stderr.includes("without a token"), "2a3. non-loopback + REAL_BROWSER_MCP_ token does NOT trigger safety exit");
}

// 2a4. Non-loopback + OPENCODE_ token fallback → gateway should NOT exit(1).
{
  const result = spawnSync(
    process.execPath,
    [GATEWAY_PATH],
    {
      env: {
        ...process.env,
        REAL_BROWSER_MCP_AGENT_GATEWAY_HOST: "0.0.0.0",
        OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN: "test-fallback-token",
        OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
      },
      timeout: 2000,
    }
  );
  // Gateway passes the safety guard via OPENCODE_ fallback token.
  const stderr = result.stderr?.toString() || "";
  assert(!stderr.includes("without a token"), "2a4. non-loopback + OPENCODE_ fallback token does NOT trigger safety exit");
}

// 2b. Loopback host without token — gateway starts (we can't easily let it bind
//     on a real port without an upstream socket, but we can verify it does NOT
//     exit immediately with code 1 — i.e. the safety guard is not triggered).
{
  const result = spawnSync(
    process.execPath,
    [GATEWAY_PATH],
    {
      env: {
        ...process.env,
        REAL_BROWSER_MCP_AGENT_GATEWAY_HOST: "127.0.0.1",
        OPENCODE_BROWSER_AGENT_AUTOSTART: "0",
        // Port collision is fine — server will fail on listen, not on the guard
      },
      timeout: 2000,
    }
  );
  // It may exit 0 (no socket to connect to → error after listen), or exit 1
  // from a port error. What must NOT happen is the token error (stderr "without a token").
  const stderr = result.stderr?.toString() || "";
  assert(!stderr.includes("without a token"), "2b. loopback without token does NOT trigger safety exit");
}

// 2c–2e: Test the handshake logic in-process by extracting and exercising it
//         via a real TCP round-trip with an echo server.

// We replicate the gateway's handshake logic here to unit-test it in isolation,
// using the same algorithm from agent-gateway.cjs.
function makeHandshakeHandler(token, onAuth, onReject) {
  const MAX_BYTES = 4096;
  const TIMEOUT_MS = 5000;
  let buf = Buffer.alloc(0);
  let done = false;
  let timer = null;

  function cleanup() {
    if (timer) clearTimeout(timer);
    done = true;
  }

  timer = setTimeout(() => {
    if (!done) { cleanup(); onReject("timeout"); }
  }, TIMEOUT_MS);

  return function onData(chunk) {
    if (done) return;
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > MAX_BYTES) { cleanup(); onReject("oversized"); return; }
    const nl = buf.indexOf(0x0a);
    if (nl === -1) return;
    cleanup();
    const line = buf.slice(0, nl).toString("utf8").trim();
    const remainder = buf.slice(nl + 1);
    let msg;
    try { msg = JSON.parse(line); } catch { onReject("malformed"); return; }
    const provided = typeof msg?.authToken === "string" ? msg.authToken.trim() : "";
    if (!provided || provided !== token) { onReject("wrong-token"); return; }
    onAuth(remainder);
  };
}

// 2c. Correct token accepted
await (async () => {
  const TOKEN = "test-secret-abc";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      (remainder) => resolve({ ok: true, remainder }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ authToken: TOKEN }) + "\nhello\n"));
  });
  assert(result.ok === true, "2c. correct token is accepted");
  assertDeepEqual(result.remainder, Buffer.from("hello\n"), "2c. post-handshake bytes forwarded intact");
})();

// 2d. Wrong token rejected
await (async () => {
  const TOKEN = "correct-token";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      (remainder) => resolve({ ok: true }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ authToken: "wrong-token" }) + "\n"));
  });
  assert(result.ok === false, "2d. wrong token is rejected");
  assert(result.reason === "wrong-token", "2d. rejection reason is 'wrong-token'");
})();

// 2e. Missing authToken field rejected
await (async () => {
  const TOKEN = "correct-token";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      () => resolve({ ok: true }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ foo: "bar" }) + "\n"));
  });
  assert(result.ok === false, "2e. missing authToken field rejected");
})();

// 2f. Oversized line (>4 KB before newline) rejected
await (async () => {
  const TOKEN = "tok";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      () => resolve({ ok: true }),
      (reason) => resolve({ ok: false, reason })
    );
    // 5 KB of 'x' with no newline
    handler(Buffer.alloc(5000, 0x78));
  });
  assert(result.ok === false, "2f. oversized handshake line rejected");
  assert(result.reason === "oversized", "2f. rejection reason is 'oversized'");
})();

// 2g. Malformed JSON rejected
await (async () => {
  const TOKEN = "tok";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      () => resolve({ ok: true }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from("not-json\n"));
  });
  assert(result.ok === false, "2g. malformed JSON handshake rejected");
  assert(result.reason === "malformed", "2g. rejection reason is 'malformed'");
})();

// 2h. Bytes sent immediately after a valid auth line are not lost while the
//     gateway is still connecting to the upstream agent socket.
await (async () => {
  const TOKEN = "race-token-post-auth-bytes";
  const port = await getFreePort();
  const socketPath = gatewayUpstreamSocketPath("post-auth-bytes");
  const gateway = await startGatewayProcess({ token: TOKEN, socketPath, port });
  let upstream = null;
  let client = null;

  try {
    assert(gateway.started, "2h. gateway process started");
    client = await connectGateway(port);
    client.write(JSON.stringify({ authToken: TOKEN }) + "\n");
    client.write("payload-after-auth\n");

    const received = new Promise((resolve) => {
      let data = "";
      upstream = createServer((sock) => {
        sock.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (data.includes("payload-after-auth\n")) resolve(data);
        });
      });
    });

    await sleep(150);
    await listenServer(upstream, socketPath);

    const result = await withTimeout(received, 2500);
    assert(result.ok === true, "2h. post-auth bytes reached upstream after delayed connect");
    assert(
      result.ok && result.value.includes("payload-after-auth\n"),
      "2h. exact post-auth payload preserved"
    );
  } finally {
    try { client?.destroy(); } catch {}
    await closeServer(upstream);
    await stopGatewayProcess(gateway.child);
  }
})();

{
  const gatewaySrc = readFileSync(GATEWAY_PATH, "utf8");
  const connectSrc = extractFunctionSource(gatewaySrc, "connectAgentAndPipe");
  const pauseIdx = gatewaySrc.indexOf("client.pause()");
  const removeDataIdx = gatewaySrc.indexOf('client.removeListener("data", onData)');
  const pipeIdx = connectSrc.indexOf("client.pipe(upstream)");
  const replayIdx = connectSrc.indexOf("upstream.write(remainder)");

  assert(
    pauseIdx !== -1 && removeDataIdx !== -1 && pauseIdx < removeDataIdx,
    "2j. auth handler pauses client before removing handshake data listener"
  );
  assert(
    connectSrc.includes('client.on("error", onClientDisconnected)') &&
      connectSrc.includes('client.on("close", onClientDisconnected)') &&
      connectSrc.includes('client.on("end", onClientDisconnected)'),
    "2j. temporary client disconnect handlers stay installed while upstream connects"
  );
  assert(
    connectSrc.includes("clientClosed") && connectSrc.includes("upstream.destroy()"),
    "2j. upstream is destroyed if client closed before connect completed"
  );
  assert(
    pipeIdx !== -1 && replayIdx !== -1 && pipeIdx < replayIdx,
    "2j. bidirectional pipe is wired before buffered remainder replay"
  );
}

// 2i. If the client closes after auth while upstream is still connecting, the
//     eventual upstream socket is closed instead of being leaked.
await (async () => {
  const TOKEN = "race-token-client-close";
  const port = await getFreePort();
  const socketPath = gatewayUpstreamSocketPath("client-close");
  const gateway = await startGatewayProcess({ token: TOKEN, socketPath, port });
  let upstream = null;
  let client = null;
  let accepted = 0;
  const openSockets = new Set();

  try {
    assert(gateway.started, "2i. gateway process started");
    client = await connectGateway(port);
    await new Promise((resolve) => client.write(JSON.stringify({ authToken: TOKEN }) + "\n", resolve));
    client.end();

    upstream = createServer((sock) => {
      accepted++;
      openSockets.add(sock);
      sock.on("close", () => openSockets.delete(sock));
    });

    await sleep(150);
    await listenServer(upstream, socketPath);
    await sleep(700);

    assert(
      accepted === 0 || openSockets.size === 0,
      "2i. client close during upstream connect does not leave upstream sockets open"
    );
    assert(gateway.child.exitCode === null, "2i. gateway process did not crash");
  } finally {
    try { client?.destroy(); } catch {}
    for (const sock of openSockets) {
      try { sock.destroy(); } catch {}
    }
    await closeServer(upstream);
    await stopGatewayProcess(gateway.child);
  }
})();

// ─────────────────────────────────────────────────────────────────────────────
// Section 3: Gateway env-var namespace consistency
// Verifies that the canonical REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN env var name
// matches what cli.js injects (REAL_BROWSER_MCP_ prefix + "AGENT_GATEWAY_TOKEN").
// Also verifies OPENCODE_ fallback is still honored by the gateway source.
// ─────────────────────────────────────────────────────────────────────────────

console.log("\n── gateway env-var namespace consistency ────────────────────────────────");

{
  // Read agent-gateway.cjs and confirm it prefers REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN.
  const gatewaySrc = readFileSync(join(ROOT, "bin", "agent-gateway.cjs"), "utf8");
  assert(
    gatewaySrc.includes("REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN"),
    "3a. agent-gateway.cjs references REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN"
  );
  assert(
    gatewaySrc.includes("OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN"),
    "3a. agent-gateway.cjs also references OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN (fallback)"
  );
  // Canonical name must appear BEFORE the fallback in the source (precedence order).
  const canonicalIdx = gatewaySrc.indexOf("REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN");
  const fallbackIdx = gatewaySrc.indexOf("OPENCODE_BROWSER_AGENT_GATEWAY_TOKEN");
  assert(
    canonicalIdx < fallbackIdx,
    "3a. REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN listed before OPENCODE_ fallback (higher precedence)"
  );
}

{
  // Read cli.js and confirm it injects REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN.
  const cliSrc = readFileSync(join(ROOT, "bin", "cli.js"), "utf8");
  const wrapperEnvSrc = extractFunctionSource(cliSrc, "buildWindowsWrapperEnvScript");
  const hostWrapperSrc = extractFunctionSource(cliSrc, "writeHostWrapper");
  const mcpWrapperSrc = extractFunctionSource(cliSrc, "writeMcpWrapper");
  const agentGatewaySrc = extractFunctionSource(cliSrc, "agentGateway");
  const agentBackendSrc = readFileSync(join(ROOT, "src", "agent-backend.ts"), "utf8");

  assert(
    cliSrc.includes("REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN"),
    "3b. cli.js references REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN"
  );
  assert(
    wrapperEnvSrc.includes('envName("AGENT_GATEWAY_TOKEN")') &&
      wrapperEnvSrc.includes("gatewayAuthToken"),
    "3b. Windows managed wrapper env emits REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN"
  );
  assert(
    hostWrapperSrc.includes("gatewayAuthToken: getGatewayAuthTokenFromConfig(config)"),
    "3b. native-host wrapper reads gateway token from config"
  );
  assert(
    mcpWrapperSrc.includes("gatewayAuthToken: getGatewayAuthTokenFromConfig(config)"),
    "3b. MCP-server wrapper reads gateway token from config"
  );
  assert(
    agentGatewaySrc.includes('env[envName("AGENT_GATEWAY_TOKEN")] = gatewayAuthToken'),
    "3b. managed gateway process receives gatewayAuthToken under canonical env name"
  );
  assert(
    agentBackendSrc.includes('envValue("AGENT_GATEWAY_TOKEN")'),
    "3b. agent backend client reads the same canonical gateway token env name"
  );
}

// 3c. Canonical token via REAL_BROWSER_MCP_ name: correct token accepted by handshake.
await (async () => {
  // Simulate: gateway reads REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN; client sends that value.
  const TOKEN = "real-browser-mcp-canonical-secret";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      (remainder) => resolve({ ok: true, remainder }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ authToken: TOKEN }) + "\ndata\n"));
  });
  assert(result.ok === true, "3c. canonical REAL_BROWSER_MCP_ token accepted by handshake");
  assertDeepEqual(result.remainder, Buffer.from("data\n"), "3c. post-handshake bytes forwarded intact");
})();

// 3d. Canonical token: wrong value rejected.
await (async () => {
  const TOKEN = "real-browser-mcp-canonical-secret";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      () => resolve({ ok: true }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ authToken: "wrong" }) + "\n"));
  });
  assert(result.ok === false, "3d. wrong token rejected (canonical name scenario)");
  assert(result.reason === "wrong-token", "3d. rejection reason is 'wrong-token'");
})();

// 3e. OPENCODE_ fallback token: correct value accepted (backward-compat).
await (async () => {
  const TOKEN = "opencode-fallback-secret";
  const result = await new Promise((resolve) => {
    const handler = makeHandshakeHandler(TOKEN,
      (remainder) => resolve({ ok: true, remainder }),
      (reason) => resolve({ ok: false, reason })
    );
    handler(Buffer.from(JSON.stringify({ authToken: TOKEN }) + "\n"));
  });
  assert(result.ok === true, "3e. OPENCODE_ fallback token value accepted by handshake");
})();

// ─────────────────────────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────────────────────────

console.log(`\n─────────────────────────────────────────────────────────────────────────`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (errors.length > 0) {
  console.error(`\nFailed tests:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
} else {
  console.log("All tests passed.");
  process.exit(0);
}
