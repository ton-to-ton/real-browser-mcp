#!/usr/bin/env node

import { existsSync, readFileSync, realpathSync, readdirSync } from "fs";
import { homedir } from "os";
import { join, dirname, resolve } from "path";
import { fileURLToPath, pathToFileURL } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = join(__dirname, "..");
const PLUGIN_PATH = join(PACKAGE_ROOT, "dist", "plugin.js");
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const ENV_PREFIX = "REAL_BROWSER_MCP";
const SERVER_NAME = "real-browser-mcp";
const INSTALL_BASE_DIR = join(homedir(), `.${SERVER_NAME}`);
const STATE_DIR = resolveStateDir();
const TASKS_DIR = join(STATE_DIR, "tasks");
const RPA_RUNS_DIR = join(STATE_DIR, "rpa-runs");
let toolsPromise = null;
let stdinBuffer = Buffer.alloc(0);
let transportMode = "unknown";
let staticToolSummariesPromise = null;
let inFlightRequests = 0;
let stdinEnded = false;
let pendingStdoutWrites = 0;

class InvalidParamsError extends Error {}

const RESOURCE_DEFINITIONS = [
  {
    uri: `${SERVER_NAME}://server/info`,
    name: "server-info",
    title: "Server Info",
    description: "Static server metadata, runtime paths, and backend modes.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://server/capabilities`,
    name: "server-capabilities",
    title: "Server Capabilities",
    description: "Tool/resource/prompt inventory and stdio-only transport notes.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/status`,
    name: "runtime-status",
    title: "Runtime Status",
    description: "The current browser_status payload for this MCP session.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/contexts`,
    name: "runtime-contexts",
    title: "Runtime Contexts",
    description: "The current browser_context_list payload for this MCP session.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/tabs`,
    name: "runtime-tabs",
    title: "Runtime Tabs",
    description: "The current browser_get_tabs payload for this MCP session.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/tasks`,
    name: "runtime-tasks",
    title: "Runtime Tasks",
    description: "Saved browser_task records for the current MCP session.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/rpa-runs`,
    name: "runtime-rpa-runs",
    title: "Runtime RPA Runs",
    description: "Saved rpa_run records across all persisted MCP sessions.",
    mimeType: "application/json",
  },
  {
    uri: `${SERVER_NAME}://runtime/rpa-dashboard`,
    name: "runtime-rpa-dashboard",
    title: "RPA Dashboard",
    description: "Aggregated RPA counts, locks, recent runs, workflows, and runs needing input.",
    mimeType: "application/json",
  },
];

const RESOURCE_TEMPLATE_DEFINITIONS = [
  {
    uriTemplate: `${SERVER_NAME}://runtime/tasks/{taskId}`,
    name: "runtime-task",
    title: "Runtime Task",
    description: "Read a saved browser_task record for the current MCP session.",
    mimeType: "application/json",
  },
  {
    uriTemplate: `${SERVER_NAME}://runtime/rpa-runs/{runId}`,
    name: "runtime-rpa-run",
    title: "RPA Run",
    description: "Read a saved rpa_run record across all persisted MCP sessions.",
    mimeType: "application/json",
  },
  {
    uriTemplate: `${SERVER_NAME}://runtime/tabs/{tabId}/snapshot`,
    name: "runtime-tab-snapshot",
    title: "Tab Snapshot",
    description: "Read browser_snapshot output for a specific tab.",
    mimeType: "text/plain",
  },
  {
    uriTemplate: `${SERVER_NAME}://runtime/tabs/{tabId}/console`,
    name: "runtime-tab-console",
    title: "Tab Console",
    description: "Read browser_console output for a specific tab.",
    mimeType: "application/json",
  },
  {
    uriTemplate: `${SERVER_NAME}://runtime/tabs/{tabId}/errors`,
    name: "runtime-tab-errors",
    title: "Tab Errors",
    description: "Read browser_errors output for a specific tab.",
    mimeType: "application/json",
  },
  {
    uriTemplate: `${SERVER_NAME}://runtime/tabs/{tabId}/network`,
    name: "runtime-tab-network",
    title: "Tab Network",
    description: "Read browser_network_list output for a specific tab.",
    mimeType: "application/json",
  },
];

const PROMPT_DEFINITIONS = [
  {
    name: "inspect_page",
    title: "Inspect Page",
    description: "Discovery-first runbook for understanding the current page.",
    arguments: [
      { name: "tabId", description: "Optional tab ID to inspect.", required: false },
      { name: "contextId", description: "Optional browser context ID.", required: false },
      { name: "goal", description: "Optional inspection goal or question.", required: false },
    ],
    buildPrompt(args) {
      const goal = optionalLine("Goal", args.goal);
      return [
        "Inspect the current page with Real Browser MCP.",
        goal,
        args.tabId
          ? `Target tab: ${args.tabId}.`
          : "If you do not already know the target tab, start with `browser_get_tabs` and choose the relevant tab.",
        args.contextId ? `Use browser context \`${args.contextId}\` when the tool accepts it.` : null,
        "Run `browser_status` first to confirm the active backend, permissions, and context routing.",
        "Run `browser_snapshot` to get the accessibility tree and overall structure of the page.",
        "Use `browser_query` for targeted text/attribute checks and `browser_extract` for structured summaries.",
        "If the page is dynamic, use `browser_console`, `browser_errors`, and `browser_network_list` to confirm what changed.",
        "Summarize the page in terms of layout, key controls, data shown, and any blockers for the stated goal.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    name: "debug_page",
    title: "Debug Page",
    description: "Runbook for debugging UI, console, and network problems on a page.",
    arguments: [
      { name: "problem", description: "What is failing or what you expect to happen.", required: true },
      { name: "tabId", description: "Optional tab ID to debug.", required: false },
      { name: "contextId", description: "Optional browser context ID.", required: false },
    ],
    buildPrompt(args) {
      return [
        `Debug this page problem: ${args.problem}.`,
        args.tabId
          ? `Target tab: ${args.tabId}.`
          : "If the target tab is unknown, call `browser_get_tabs` first and identify it.",
        args.contextId ? `Keep the session on browser context \`${args.contextId}\`.` : null,
        "Start with `browser_status` so you know which backend is active and whether trace/HAR/video are available.",
        "Capture the current structure with `browser_snapshot` and confirm the failing element or state.",
        "Collect diagnostics with `browser_console`, `browser_errors`, and `browser_network_list`.",
        "If timing or navigation is involved, use `browser_trace_start` / `browser_trace_stop` and `browser_har_start` / `browser_har_stop` around the reproduction.",
        "If the failure is visual or interaction-related, take a `browser_screenshot` and, if supported, `browser_video_start` / `browser_video_stop` during reproduction.",
        "Report the minimal reproduction, observed failures, relevant requests/errors, and the most likely root cause.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    name: "download_from_page",
    title: "Download From Page",
    description: "Runbook for triggering and verifying a download.",
    arguments: [
      { name: "url", description: "Optional direct download URL.", required: false },
      { name: "selector", description: "Optional selector/locator that triggers the download.", required: false },
      { name: "filename", description: "Optional preferred output filename.", required: false },
      { name: "wait", description: "Optional boolean string for waiting on completion.", required: false },
      { name: "tabId", description: "Optional tab ID.", required: false },
      { name: "contextId", description: "Optional browser context ID.", required: false },
    ],
    buildPrompt(args) {
      const wait = parseBooleanArgument(args.wait, "wait");
      return [
        "Download a file with Real Browser MCP.",
        args.tabId
          ? `Target tab: ${args.tabId}.`
          : "If the target tab is unknown, inspect `browser_get_tabs` first.",
        args.contextId ? `Use browser context \`${args.contextId}\` where supported.` : null,
        args.url ? `Prefer direct download URL: ${args.url}.` : null,
        args.selector ? `Trigger the download from page element: ${args.selector}.` : null,
        args.filename ? `Request output filename: ${args.filename}.` : null,
        `Call \`browser_download\` with the matching inputs${wait === undefined ? "" : ` and \`wait=${wait}\``}.`,
        "Follow with `browser_list_downloads` to confirm the final item, state, and resolved path.",
        "If the download depends on page state, verify the trigger with `browser_snapshot` or `browser_query` first.",
        "If the wrong request fires, inspect `browser_network_list` and retry with a narrower selector or the direct URL.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    name: "capture_artifacts",
    title: "Capture Artifacts",
    description: "Runbook for collecting screenshot, trace, HAR, and video artifacts.",
    arguments: [
      { name: "tabId", description: "Optional tab ID.", required: false },
      { name: "contextId", description: "Optional browser context ID.", required: false },
      { name: "screenshot", description: "Optional boolean string to capture a screenshot.", required: false },
      { name: "trace", description: "Optional boolean string to capture a trace.", required: false },
      { name: "har", description: "Optional boolean string to capture a HAR.", required: false },
      { name: "video", description: "Optional boolean string to capture a video.", required: false },
    ],
    buildPrompt(args) {
      const wants = {
        screenshot: parseBooleanArgument(args.screenshot, "screenshot") ?? true,
        trace: parseBooleanArgument(args.trace, "trace") ?? false,
        har: parseBooleanArgument(args.har, "har") ?? false,
        video: parseBooleanArgument(args.video, "video") ?? false,
      };
      return [
        "Capture browser artifacts with Real Browser MCP.",
        args.tabId ? `Target tab: ${args.tabId}.` : "Pick the target tab first with `browser_get_tabs` if needed.",
        args.contextId ? `Use browser context \`${args.contextId}\` where supported.` : null,
        "Start with `browser_status` to confirm artifact support on the active backend.",
        wants.trace ? "If trace is requested, call `browser_trace_start` before reproducing the action and `browser_trace_stop` after it." : null,
        wants.har ? "If HAR is requested, call `browser_har_start` before reproducing the action and `browser_har_stop` after it." : null,
        wants.video ? "If video is requested, call `browser_video_start` before reproducing the action and `browser_video_stop` after it." : null,
        wants.screenshot
          ? "Take `browser_screenshot` after the key state is visible. Use `path`, `fullPage`, or one-shot viewport overrides when needed."
          : null,
        "Return the artifact paths, what each artifact captured, and any backend limitations that affected the output.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
  {
    name: "run_browser_task",
    title: "Run Browser Task",
    description: "Runbook for deterministic multi-step browser_task workflows.",
    arguments: [
      { name: "goal", description: "Overall workflow objective.", required: true },
      { name: "contextId", description: "Optional browser context ID.", required: false },
      { name: "mode", description: "Optional task mode string.", required: false },
      { name: "maxSteps", description: "Optional integer string for the task step budget.", required: false },
    ],
    buildPrompt(args) {
      const maxSteps = parseIntegerArgument(args.maxSteps, "maxSteps");
      return [
        `Run a deterministic browser_task for this goal: ${args.goal}.`,
        args.contextId ? `Use browser context \`${args.contextId}\`.` : null,
        args.mode ? `Requested task mode: ${args.mode}.` : "Choose the simplest `browser_task` mode that fits the workflow.",
        Number.isFinite(maxSteps) ? `Limit the plan to at most ${maxSteps} steps.` : null,
        "Break the work into explicit browser_task steps with stable selectors, waits, and capture points.",
        "Call `browser_task` with a deterministic step list instead of free-form retries.",
        "If the first run fails, inspect the saved task record and use resume/update semantics rather than starting over blindly.",
        "Return the final task status, outputs, artifacts, and any step that required operator intervention.",
      ]
        .filter(Boolean)
        .join("\n");
    },
  },
];

function getPackageVersion() {
  try {
    const raw = readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(raw);
    return typeof pkg?.version === "string" ? pkg.version : "0.2.0";
  } catch {
    return "0.2.0";
  }
}

function envName(name) {
  return `${ENV_PREFIX}_${name}`;
}

function envValue(name) {
  return process.env[envName(name)];
}

function resolveStateDir() {
  const override = envValue("STATE_DIR")?.trim();
  return override ? resolve(override) : INSTALL_BASE_DIR;
}

function resolveSessionId() {
  const override = envValue("SESSION_ID")?.trim();
  if (override) return { value: override, source: "env" };
  return { value: Math.random().toString(36).slice(2), source: "generated" };
}

const session = resolveSessionId();
const processSessionId = session.value;
if (!envValue("SESSION_ID")) {
  process.env[envName("SESSION_ID")] = processSessionId;
}

async function loadTools() {
  if (toolsPromise) return await toolsPromise;
  toolsPromise = (async () => {
    if (!existsSync(PLUGIN_PATH)) {
      throw new Error("dist/plugin.js is missing.");
    }
    const mod = await import(pathToFileURL(PLUGIN_PATH).href);
    const factory = mod?.default;
    if (typeof factory !== "function") {
      throw new Error("Could not load tool bundle from dist/plugin.js");
    }
    const pluginInstance = await factory({});
    const tools = pluginInstance?.tool;
    if (!tools || typeof tools !== "object") {
      throw new Error("Tool bundle did not expose any tools");
    }
    return tools;
  })();
  return await toolsPromise;
}

async function loadStaticToolSummaries() {
  if (staticToolSummariesPromise) return await staticToolSummariesPromise;
  staticToolSummariesPromise = (async () => {
    if (!existsSync(PLUGIN_PATH)) return [];
    const source = readFileSync(PLUGIN_PATH, "utf8");
    const matches = Array.from(source.matchAll(/^\s*([a-zA-Z0-9_]+): tool\(\{/gm));
    const names = matches.map((match) => match[1]).filter((name) => typeof name === "string");
    return Array.from(new Set(names))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name }));
  })();
  return await staticToolSummariesPromise;
}

function unwrapSchema(schema) {
  if (!schema || typeof schema !== "object") return { schema: {}, optional: true };
  if (schema.type === "optional" && schema.def?.innerType) {
    const inner = unwrapSchema(schema.def.innerType);
    return { schema: inner.schema, optional: true };
  }
  return { schema: zodToJsonSchema(schema), optional: false };
}

function zodToJsonSchema(schema) {
  if (!schema || typeof schema !== "object") return {};
  switch (schema.type) {
    case "string": {
      const out = { type: "string" };
      if (Array.isArray(schema.enum) && schema.enum.length) {
        out.enum = schema.enum.slice();
      }
      return out;
    }
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "any":
      return {};
    case "array":
      return {
        type: "array",
        items: zodToJsonSchema(schema.items),
      };
    case "object": {
      const properties = {};
      const required = [];
      for (const [name, childSchema] of Object.entries(schema.properties || {})) {
        const unwrapped = unwrapSchema(childSchema);
        properties[name] = unwrapped.schema;
        if (!unwrapped.optional) required.push(name);
      }
      const out = {
        type: "object",
        properties,
        additionalProperties: false,
      };
      if (required.length) out.required = required;
      return out;
    }
    case "union": {
      const anyOf = Array.isArray(schema.anyOf) ? schema.anyOf.map((item) => zodToJsonSchema(item)) : [];
      return anyOf.length ? { anyOf } : {};
    }
    case "optional":
      return zodToJsonSchema(schema.def?.innerType);
    default:
      return {};
  }
}

function buildInputSchema(args) {
  const properties = {};
  const required = [];

  for (const [name, schema] of Object.entries(args || {})) {
    const unwrapped = unwrapSchema(schema);
    properties[name] = unwrapped.schema;
    if (!unwrapped.optional) required.push(name);
  }

  const inputSchema = {
    type: "object",
    properties,
    additionalProperties: false,
  };

  if (required.length) inputSchema.required = required;
  return inputSchema;
}

function validateArgs(shape, args) {
  const input = args && typeof args === "object" ? args : {};
  const output = {};

  for (const [name, schema] of Object.entries(shape || {})) {
    if (input[name] === undefined) {
      if (schema?.type === "optional") continue;
      try {
        schema.parse(undefined);
      } catch (error) {
        throw new Error(error?.message || `Missing required argument: ${name}`);
      }
      continue;
    }

    try {
      output[name] = typeof schema?.parse === "function" ? schema.parse(input[name]) : input[name];
    } catch (error) {
      throw new Error(error?.message || `Invalid argument: ${name}`);
    }
  }

  return output;
}

function toToolList(tools) {
  return Object.entries(tools)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, tool]) => ({
      name,
      description: tool?.description || "",
      inputSchema: buildInputSchema(tool?.args),
    }));
}

function toTextResult(result) {
  if (typeof result === "string") return result;
  if (result == null) return "";
  return JSON.stringify(result, null, 2);
}

function safeIdPart(value, fallback = "default") {
  const trimmed = typeof value === "string" ? value.trim() : "";
  const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
  return safe || fallback;
}

function optionalLine(label, value) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? `${label}: ${trimmed}` : null;
}

function normalizePromptArguments(input) {
  if (!input || typeof input !== "object") return {};
  return Object.fromEntries(
    Object.entries(input)
      .filter(([key]) => typeof key === "string" && key.trim())
      .map(([key, value]) => [key, value == null ? "" : String(value)])
  );
}

function parseBooleanArgument(value, name) {
  if (value == null || value === "") return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new InvalidParamsError(`Invalid boolean argument for ${name}: ${value}`);
}

function parseIntegerArgument(value, name) {
  if (value == null || value === "") return undefined;
  const number = Number.parseInt(String(value).trim(), 10);
  if (!Number.isFinite(number)) {
    throw new InvalidParamsError(`Invalid integer argument for ${name}: ${value}`);
  }
  return number;
}

async function executeTool(name, args = {}) {
  const tools = await loadTools();
  const tool = tools?.[name];
  if (!tool || typeof tool.execute !== "function") {
    throw new Error(`Unknown tool: ${name}`);
  }
  const validated = validateArgs(tool.args, args);
  return await tool.execute(validated, {});
}

async function executeToolText(name, args = {}) {
  return toTextResult(await executeTool(name, args));
}

function getSessionTaskDirectory(sessionId) {
  return join(TASKS_DIR, safeIdPart(sessionId, "session"));
}

function getSessionRpaRunDirectory(sessionId) {
  return join(RPA_RUNS_DIR, safeIdPart(sessionId, "session"));
}

function readTaskRecordsForSession(sessionId) {
  const taskDir = getSessionTaskDirectory(sessionId);
  if (!existsSync(taskDir)) return [];
  return readdirSync(taskDir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(taskDir, name))
    .map((path) => {
      try {
        return JSON.parse(readFileSync(path, "utf8"));
      } catch {
        return null;
      }
    })
    .filter((record) => record && typeof record.taskId === "string");
}

function readRpaRunRecordsAcrossSessions() {
  if (!existsSync(RPA_RUNS_DIR)) return [];
  const records = new Map();
  for (const sessionDir of readdirSync(RPA_RUNS_DIR)) {
    const runDir = getSessionRpaRunDirectory(sessionDir);
    if (!existsSync(runDir)) continue;
    for (const name of readdirSync(runDir)) {
      if (!name.endsWith(".json")) continue;
      const path = join(runDir, name);
      try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        if (parsed && typeof parsed.runId === "string") {
          if (typeof parsed.storageSessionId !== "string" || !parsed.storageSessionId.trim()) {
            parsed.storageSessionId = sessionDir;
          }
          const current = records.get(parsed.runId);
          if (!current || String(parsed.updatedAt || "") >= String(current.updatedAt || "")) {
            records.set(parsed.runId, parsed);
          }
        }
      } catch {
        // ignore invalid records
      }
    }
  }
  return Array.from(records.values());
}

function summarizeTaskRecord(record) {
  return {
    taskId: record.taskId,
    status: record.status ?? null,
    mode: record.mode ?? null,
    goal: record.goal ?? null,
    contextId: record.contextId ?? null,
    updatedAt: record.updatedAt ?? null,
    currentStep: record.currentStep ?? null,
    lastError: record.lastError ?? null,
  };
}

async function readTasksSummaryText() {
  const records = readTaskRecordsForSession(processSessionId)
    .map((record) => summarizeTaskRecord(record))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return JSON.stringify(
    {
      sessionId: processSessionId,
      count: records.length,
      tasks: records,
    },
    null,
    2
  );
}

function summarizeRpaRunRecord(record) {
  return {
    runId: record.runId,
    workflowName: record.workflowName ?? null,
    status: record.status ?? null,
    backend: record.backend ?? null,
    storageSessionId: record.storageSessionId ?? null,
    ownedByCurrentSession: (record.storageSessionId ?? null) === processSessionId,
    profileId: record.profileId ?? null,
    hostId: record.hostId ?? null,
    profileLabel: record.profileLabel ?? null,
    lockId: record.lockId ?? null,
    contextId: record.contextId ?? null,
    updatedAt: record.updatedAt ?? null,
    currentAction: record.currentAction ?? null,
    failureKind: record.failureKind ?? null,
    lastError: record.lastError ?? null,
  };
}

async function readRpaRunsSummaryText() {
  const records = readRpaRunRecordsAcrossSessions()
    .map((record) => summarizeRpaRunRecord(record))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return JSON.stringify(
    {
      currentSessionId: processSessionId,
      count: records.length,
      runs: records,
    },
    null,
    2
  );
}

async function readTaskRecordText(taskId) {
  const record = readTaskRecordsForSession(processSessionId).find((entry) => entry.taskId === taskId);
  if (!record) {
    throw new Error(`Task not found for this MCP session: ${taskId}`);
  }
  return JSON.stringify(record, null, 2);
}

async function readRpaRunRecordText(runId) {
  const record = readRpaRunRecordsAcrossSessions().find((entry) => entry.runId === runId);
  if (!record) {
    throw new Error(`RPA run not found: ${runId}`);
  }
  return JSON.stringify(record, null, 2);
}

function parseResourceUrl(uri) {
  try {
    return new URL(uri);
  } catch {
    throw new InvalidParamsError(`Invalid resource URI: ${uri}`);
  }
}

async function readStaticResource(uri) {
  if (uri === `${SERVER_NAME}://server/info`) {
    return {
      mimeType: "application/json",
      text: JSON.stringify(
        {
          name: SERVER_NAME,
          version: getPackageVersion(),
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          transport: {
            stdio: true,
            jsonl: true,
            contentLengthFraming: true,
            http: false,
            sse: false,
          },
          runtime: {
            baseDir: INSTALL_BASE_DIR,
            stateDir: STATE_DIR,
            tasksDir: TASKS_DIR,
            rpaRunsDir: RPA_RUNS_DIR,
          },
          defaultBackend: "native",
          backends: ["auto", "agent", "native"],
        },
        null,
        2
      ),
    };
  }

  if (uri === `${SERVER_NAME}://server/capabilities`) {
    const tools = await loadStaticToolSummaries();
    return {
      mimeType: "application/json",
      text: JSON.stringify(
        {
          server: SERVER_NAME,
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {
            tools: true,
            resources: true,
            prompts: true,
          },
          transport: {
            stdioOnly: true,
            http: false,
            sse: false,
          },
          counts: {
            tools: Array.isArray(tools) ? tools.length : 0,
            resources: RESOURCE_DEFINITIONS.length,
            resourceTemplates: RESOURCE_TEMPLATE_DEFINITIONS.length,
            prompts: PROMPT_DEFINITIONS.length,
          },
          limitations: [
            "This server is stdio-only.",
            "Resources are text-based and read-only.",
            "Prompts are runbooks and do not execute tools directly.",
          ],
          tools,
          resources: RESOURCE_DEFINITIONS.map((resource) => ({
            uri: resource.uri,
            name: resource.name,
            title: resource.title,
          })),
          resourceTemplates: RESOURCE_TEMPLATE_DEFINITIONS.map((resource) => ({
            uriTemplate: resource.uriTemplate,
            name: resource.name,
            title: resource.title,
          })),
          prompts: PROMPT_DEFINITIONS.map((prompt) => ({
            name: prompt.name,
            title: prompt.title,
            description: prompt.description,
          })),
        },
        null,
        2
      ),
    };
  }

  if (uri === `${SERVER_NAME}://runtime/status`) {
    return { mimeType: "application/json", text: await executeToolText("browser_status", {}) };
  }

  if (uri === `${SERVER_NAME}://runtime/contexts`) {
    return { mimeType: "application/json", text: await executeToolText("browser_context_list", {}) };
  }

  if (uri === `${SERVER_NAME}://runtime/tabs`) {
    return { mimeType: "application/json", text: await executeToolText("browser_get_tabs", {}) };
  }

  if (uri === `${SERVER_NAME}://runtime/tasks`) {
    return { mimeType: "application/json", text: await readTasksSummaryText() };
  }

  if (uri === `${SERVER_NAME}://runtime/rpa-runs`) {
    return { mimeType: "application/json", text: await readRpaRunsSummaryText() };
  }

  if (uri === `${SERVER_NAME}://runtime/rpa-dashboard`) {
    return { mimeType: "application/json", text: await executeToolText("rpa_dashboard", {}) };
  }

  return null;
}

function parseTabResourceUri(uri) {
  const url = parseResourceUrl(uri);
  if (url.protocol !== `${SERVER_NAME}:` || url.host !== "runtime") return null;
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length !== 3 || segments[0] !== "tabs") return null;
  const tabId = Number.parseInt(segments[1], 10);
  if (!Number.isFinite(tabId)) {
    throw new InvalidParamsError(`Invalid tabId in resource URI: ${uri}`);
  }
  return { tabId, kind: segments[2] };
}

async function readDynamicResource(uri) {
  const url = parseResourceUrl(uri);
  if (url.protocol !== `${SERVER_NAME}:`) return null;

  if (url.host === "runtime") {
    const segments = url.pathname.split("/").filter(Boolean);
    if (segments.length === 2 && segments[0] === "tasks") {
      return {
        mimeType: "application/json",
        text: await readTaskRecordText(decodeURIComponent(segments[1])),
      };
    }
    if (segments.length === 2 && segments[0] === "rpa-runs") {
      return {
        mimeType: "application/json",
        text: await readRpaRunRecordText(decodeURIComponent(segments[1])),
      };
    }
  }

  const tabResource = parseTabResourceUri(uri);
  if (!tabResource) return null;
  if (tabResource.kind === "snapshot") {
    return { mimeType: "text/plain", text: await executeToolText("browser_snapshot", { tabId: tabResource.tabId }) };
  }
  if (tabResource.kind === "console") {
    return { mimeType: "application/json", text: await executeToolText("browser_console", { tabId: tabResource.tabId }) };
  }
  if (tabResource.kind === "errors") {
    return { mimeType: "application/json", text: await executeToolText("browser_errors", { tabId: tabResource.tabId }) };
  }
  if (tabResource.kind === "network") {
    return {
      mimeType: "application/json",
      text: await executeToolText("browser_network_list", { tabId: tabResource.tabId }),
    };
  }
  throw new Error(`Unknown tab resource kind: ${tabResource.kind}`);
}

async function readResource(uri) {
  const trimmed = typeof uri === "string" ? uri.trim() : "";
  if (!trimmed) throw new InvalidParamsError("Resource URI is required");
  const staticResource = await readStaticResource(trimmed);
  if (staticResource) return staticResource;
  const dynamicResource = await readDynamicResource(trimmed);
  if (dynamicResource) return dynamicResource;
  throw new InvalidParamsError(`Unknown resource URI: ${trimmed}`);
}

function buildPromptList() {
  return PROMPT_DEFINITIONS.map((prompt) => ({
    name: prompt.name,
    title: prompt.title,
    description: prompt.description,
    arguments: prompt.arguments,
  }));
}

function buildPromptMessage(name, rawArguments) {
  const prompt = PROMPT_DEFINITIONS.find((entry) => entry.name === name);
  if (!prompt) throw new InvalidParamsError(`Unknown prompt: ${name}`);
  const args = normalizePromptArguments(rawArguments);
  for (const argument of prompt.arguments) {
    if (argument.required && !args[argument.name]?.trim()) {
      throw new InvalidParamsError(`Missing required prompt argument: ${argument.name}`);
    }
  }
  return {
    description: prompt.description,
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: prompt.buildPrompt(args),
        },
      },
    ],
  };
}

function writeMessage(message) {
  if (process.stdout.destroyed) return;
  const json = JSON.stringify(message);
  const payload =
    transportMode === "jsonl"
      ? `${json}\n`
      : `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`;
  pendingStdoutWrites += 1;
  process.stdout.write(payload, () => {
    pendingStdoutWrites = Math.max(0, pendingStdoutWrites - 1);
    maybeExitAfterDrain();
  });
}

function writeResponse(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id, code, message, data) {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data === undefined ? {} : { data }),
    },
  });
}

function writeResponseIfRequest(id, isNotification, result) {
  if (isNotification) return;
  writeResponse(id, result);
}

function writeErrorIfRequest(id, isNotification, code, message, data) {
  if (isNotification) return;
  writeError(id, code, message, data);
}

async function handleMessage(message) {
  const { id, method, params } = message || {};
  const isNotification = id === undefined || id === null;

  if (!method) {
    writeErrorIfRequest(id, isNotification, -32600, "Invalid Request");
    return;
  }

  try {
    if (method === "initialize") {
      writeResponseIfRequest(id, isNotification, {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {
          tools: {},
          resources: {},
          prompts: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: getPackageVersion(),
        },
      });
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "ping") {
      writeResponseIfRequest(id, isNotification, {});
      return;
    }

    if (method === "tools/list") {
      const tools = await loadTools();
      writeResponseIfRequest(id, isNotification, { tools: toToolList(tools) });
      return;
    }

    if (method === "resources/list") {
      writeResponseIfRequest(id, isNotification, { resources: RESOURCE_DEFINITIONS });
      return;
    }

    if (method === "resources/templates/list") {
      writeResponseIfRequest(id, isNotification, { resourceTemplates: RESOURCE_TEMPLATE_DEFINITIONS });
      return;
    }

    if (method === "resources/read") {
      try {
        const uri = params?.uri;
        const resource = await readResource(uri);
        writeResponseIfRequest(id, isNotification, {
          contents: [
            {
              uri: typeof uri === "string" ? uri.trim() : uri,
              mimeType: resource.mimeType,
              text: resource.text,
            },
          ],
        });
      } catch (error) {
        if (error instanceof InvalidParamsError) {
          writeErrorIfRequest(id, isNotification, -32602, error.message);
          return;
        }
        throw error;
      }
      return;
    }

    if (method === "prompts/list") {
      writeResponseIfRequest(id, isNotification, { prompts: buildPromptList() });
      return;
    }

    if (method === "prompts/get") {
      try {
        writeResponseIfRequest(id, isNotification, buildPromptMessage(params?.name, params?.arguments));
      } catch (error) {
        if (error instanceof InvalidParamsError) {
          writeErrorIfRequest(id, isNotification, -32602, error.message);
          return;
        }
        throw error;
      }
      return;
    }

    if (method === "tools/call") {
      const tools = await loadTools();
      const name = params?.name;
      const tool = tools?.[name];
      if (!tool || typeof tool.execute !== "function") {
        writeResponseIfRequest(id, isNotification, {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        });
        return;
      }

      try {
        const args = validateArgs(tool.args, params?.arguments);
        const result = await tool.execute(args, {});
        writeResponseIfRequest(id, isNotification, {
          content: [{ type: "text", text: toTextResult(result) }],
        });
      } catch (error) {
        writeResponseIfRequest(id, isNotification, {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        });
      }
      return;
    }

    if (!isNotification) {
      writeError(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    writeErrorIfRequest(id, isNotification, -32603, error?.message || String(error));
  }
}

function maybeExitAfterDrain() {
  if (stdinEnded && inFlightRequests === 0 && pendingStdoutWrites === 0) {
    process.exit(0);
  }
}

function dispatchMessage(message) {
  inFlightRequests += 1;
  Promise.resolve(handleMessage(message))
    .catch((error) => {
      if (message?.id !== undefined && message?.id !== null) {
        writeError(message.id, -32603, error?.message || String(error));
      }
    })
    .finally(() => {
      inFlightRequests = Math.max(0, inFlightRequests - 1);
      maybeExitAfterDrain();
    });
}

function processStdin() {
  while (true) {
    if (transportMode !== "framed") {
      const newlineIndex = stdinBuffer.indexOf("\n");
      if (newlineIndex !== -1) {
        const line = stdinBuffer.slice(0, newlineIndex).toString("utf8").trim();
        if (!line) {
          stdinBuffer = stdinBuffer.slice(newlineIndex + 1);
          continue;
        }
        if (line.startsWith("{")) {
          transportMode = "jsonl";
          stdinBuffer = stdinBuffer.slice(newlineIndex + 1);

          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }

          dispatchMessage(message);
          continue;
        }
      }
    }

    let markerIndex = stdinBuffer.indexOf("\r\n\r\n");
    let separatorLength = 4;

    if (markerIndex === -1) {
      markerIndex = stdinBuffer.indexOf("\n\n");
      separatorLength = 2;
    }

    if (markerIndex === -1) return;

    transportMode = "framed";

    const headerText = stdinBuffer.slice(0, markerIndex).toString("utf8");
    const match = headerText.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      stdinBuffer = stdinBuffer.slice(markerIndex + separatorLength);
      continue;
    }

    const bodyLength = Number(match[1]);
    if (bodyLength > 100 * 1024 * 1024) {
      stdinBuffer = stdinBuffer.slice(markerIndex + separatorLength);
      continue;
    }
    const messageStart = markerIndex + separatorLength;
    const messageEnd = messageStart + bodyLength;
    if (stdinBuffer.length < messageEnd) return;

    const body = stdinBuffer.slice(messageStart, messageEnd).toString("utf8");
    stdinBuffer = stdinBuffer.slice(messageEnd);

    let message;
    try {
      message = JSON.parse(body);
    } catch {
      continue;
    }

    dispatchMessage(message);
  }
}

export async function startServer() {
  process.stdout.on("error", () => {
    process.exit(0);
  });

  process.on("unhandledRejection", (err) => {
    process.stderr.write(`Unhandled rejection: ${err?.message || err}\n`);
  });

  process.stdin.on("data", (chunk) => {
    stdinBuffer = Buffer.concat([stdinBuffer, chunk]);
    processStdin();
  });

  process.stdin.on("end", () => {
    stdinEnded = true;
    maybeExitAfterDrain();
  });
}

function resolveRealPathSafe(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isDirectEntrypoint() {
  if (!process.argv[1]) return false;
  const argvPath = resolveRealPathSafe(process.argv[1]);
  const entryPath = resolveRealPathSafe(__filename) || __filename;
  if (argvPath && argvPath === entryPath) return true;
  return pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isDirectEntrypoint()) {
  startServer().catch((error) => {
    writeError(null, -32603, error?.message || String(error));
    process.exit(1);
  });
}
