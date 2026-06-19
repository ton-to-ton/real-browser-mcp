#!/usr/bin/env node

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { randomUUID } from "crypto";
import { createInterface } from "readline";
import { dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = resolve(__dirname, "..");
const DEFAULT_OUTPUT_DIR = resolve(PACKAGE_ROOT, "artifacts", "runtime-events");

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith("--")) {
      args._.push(value);
      continue;
    }
    const eqIndex = value.indexOf("=");
    if (eqIndex !== -1) {
      args[value.slice(2, eqIndex)] = value.slice(eqIndex + 1);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      index += 1;
      continue;
    }
    args[key] = true;
  }
  return args;
}

function showUsage() {
  console.log(`Usage:
  node scripts/runtime-event-bridge.mjs emit --channel hyperliquid-hype-usdc --event-json '{"type":"breakout_candidate"}'
  node scripts/runtime-event-bridge.mjs latest --channel hyperliquid-hype-usdc
  node scripts/runtime-event-bridge.mjs ingest-stdin --channel hyperliquid-hype-usdc

Commands:
  emit         Write one event into the bridge store
  latest       Print the latest event JSON for a channel
  ingest-stdin Read ndjson events from stdin and persist them

Common options:
  --channel <name>
  --output-dir <path>

Emit options:
  --event-json '{...}'
  --event-file path/to/event.json
  --stdin
  --source <text>
  --type <text>
  --symbol <text>
  --signal-context <text>
  --confidence <number>
  --price <number>
`);
}

function resolvePathMaybeRelative(filePath) {
  if (!filePath) return null;
  return isAbsolute(filePath) ? filePath : resolve(PACKAGE_ROOT, filePath);
}

function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", "utf8");
}

function slugifyChannel(channel) {
  return String(channel || "default")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function outputDirFromArgs(args) {
  return resolvePathMaybeRelative(args["output-dir"] || DEFAULT_OUTPUT_DIR);
}

function channelPaths(outputDir, channel) {
  const dir = join(outputDir, slugifyChannel(channel));
  return {
    dir,
    latestPath: join(dir, "latest.json"),
    logPath: join(dir, "events.jsonl"),
  };
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(String(chunk));
  }
  return chunks.join("");
}

async function loadEventPayload(args) {
  if (args["event-json"]) return JSON.parse(args["event-json"]);
  if (args["event-file"]) return readJsonFile(resolvePathMaybeRelative(args["event-file"]));
  if (args.stdin) {
    const raw = (await readStdinText()).trim();
    if (!raw) throw new Error("Expected JSON on stdin.");
    return JSON.parse(raw);
  }

  const fallback = {};
  if (args.source) fallback.source = args.source;
  if (args.type) fallback.type = args.type;
  if (args.symbol) fallback.symbol = args.symbol;
  if (args["signal-context"]) fallback.signalContext = args["signal-context"];
  if (args.confidence != null) {
    const parsed = Number(args.confidence);
    if (Number.isFinite(parsed)) fallback.confidence = parsed;
  }
  if (args.price != null) {
    const parsed = Number(args.price);
    if (Number.isFinite(parsed)) fallback.price = parsed;
  }
  if (Object.keys(fallback).length) return fallback;

  throw new Error("Expected one of: --event-json, --event-file, --stdin, or individual event fields.");
}

function normalizeEvent(event, channel) {
  const base = isPlainObject(event) ? { ...event } : { value: event };
  const receivedAt = new Date().toISOString();
  return {
    eventId: typeof base.eventId === "string" && base.eventId ? base.eventId : `evt-${randomUUID().slice(0, 8)}`,
    source: typeof base.source === "string" && base.source ? base.source : "strategy-runtime",
    type: typeof base.type === "string" && base.type ? base.type : "unknown",
    emittedAt: typeof base.emittedAt === "string" && base.emittedAt ? base.emittedAt : receivedAt,
    receivedAt,
    channel,
    ...base,
  };
}

function persistEvent(outputDir, channel, event) {
  const paths = channelPaths(outputDir, channel);
  ensureDir(paths.dir);
  writeJson(paths.latestPath, event);
  appendFileSync(paths.logPath, JSON.stringify(event) + "\n", "utf8");
  return paths;
}

async function emitCommand(args) {
  const channel = args.channel;
  if (!channel) throw new Error("emit requires --channel");
  const outputDir = outputDirFromArgs(args);
  const event = normalizeEvent(await loadEventPayload(args), channel);
  const paths = persistEvent(outputDir, channel, event);
  console.log(JSON.stringify({ ok: true, channel, latestPath: paths.latestPath, logPath: paths.logPath, event }, null, 2));
}

function latestCommand(args) {
  const channel = args.channel;
  if (!channel) throw new Error("latest requires --channel");
  const outputDir = outputDirFromArgs(args);
  const paths = channelPaths(outputDir, channel);
  if (!existsSync(paths.latestPath)) {
    throw new Error(`No event has been stored for channel: ${channel}`);
  }
  process.stdout.write(readFileSync(paths.latestPath, "utf8"));
}

async function ingestStdinCommand(args) {
  const channel = args.channel;
  if (!channel) throw new Error("ingest-stdin requires --channel");
  const outputDir = outputDirFromArgs(args);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let count = 0;
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const event = normalizeEvent(JSON.parse(trimmed), channel);
    persistEvent(outputDir, channel, event);
    count += 1;
  }
  console.log(JSON.stringify({ ok: true, channel, ingested: count }, null, 2));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || command === "help" || args.help || args.h) {
    showUsage();
    return;
  }

  if (command === "emit") {
    await emitCommand(args);
    return;
  }
  if (command === "latest") {
    latestCommand(args);
    return;
  }
  if (command === "ingest-stdin") {
    await ingestStdinCommand(args);
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
