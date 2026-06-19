#!/usr/bin/env node

import { spawn } from "child_process";
import net from "net";

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) continue;
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
    } else {
      args[key] = true;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const composeFile = String(args["compose-file"] || "");
const composeService = String(args.service || "chromium-cdp");
const listenHost = String(args["listen-host"] || "127.0.0.1");
const listenPort = Number(args["listen-port"] || 9222);
const targetPort = Number(args["target-port"] || 9222);

const PYTHON_RELAY = `
import os, socket, threading
port = int(os.environ.get("CDP_TARGET_PORT", "9222"))
sock = socket.create_connection(("127.0.0.1", port))
def pump_stdin():
    try:
        while True:
            data = os.read(0, 65536)
            if not data:
                break
            sock.sendall(data)
    finally:
        try:
            sock.shutdown(socket.SHUT_WR)
        except OSError:
            pass
threading.Thread(target=pump_stdin, daemon=True).start()
try:
    while True:
        data = sock.recv(65536)
        if not data:
            break
        os.write(1, data)
finally:
    try:
        sock.close()
    except OSError:
        pass
`;

function log(message) {
  process.stderr.write(`[cdp-host-relay] ${message}\n`);
}

const server = net.createServer((socket) => {
  socket.setNoDelay(true);

  const child = spawn(
    "docker",
    ["compose", "-f", composeFile, "exec", "-T", "-e", `CDP_TARGET_PORT=${targetPort}`, composeService, "python3", "-u", "-c", PYTHON_RELAY],
    {
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  child.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) {
      log(`bridge stderr: ${text}`);
    }
  });

  child.stdout.on("data", (chunk) => {
    if (!socket.destroyed) {
      socket.write(chunk);
    }
  });

  socket.on("data", (chunk) => {
    if (!child.stdin.destroyed) {
      child.stdin.write(chunk);
    }
  });

  const closeBoth = () => {
    if (!socket.destroyed) socket.destroy();
    if (!child.killed) child.kill("SIGTERM");
  };

  socket.on("end", () => {
    if (!child.stdin.destroyed) child.stdin.end();
  });
  socket.on("close", () => closeBoth());
  socket.on("error", () => closeBoth());
  child.on("exit", () => {
    if (!socket.destroyed) socket.end();
  });
  child.on("error", () => closeBoth());
});

server.on("error", (error) => {
  log(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

server.listen(listenPort, listenHost, () => {
  log(`listening on ${listenHost}:${listenPort} -> ${composeService}:127.0.0.1:${targetPort}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
