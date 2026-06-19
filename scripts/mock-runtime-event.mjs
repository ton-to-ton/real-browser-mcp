#!/usr/bin/env node

import { randomUUID } from "crypto";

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
      continue;
    }
    args[key] = true;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const event = {
  eventId: args["event-id"] || `mock-${randomUUID().slice(0, 8)}`,
  source: args.source || "mock-runtime",
  type: args.type || "setup_review",
  symbol: args.symbol || "HYPE/USDC",
  signalContext: args["signal-context"] || "manual-check",
  confidence: args.confidence ? Number(args.confidence) : 0.5,
  emittedAt: new Date().toISOString(),
};

if (args.price) {
  const parsed = Number(args.price);
  if (Number.isFinite(parsed)) {
    event.price = parsed;
  }
}

console.log(JSON.stringify(event));
