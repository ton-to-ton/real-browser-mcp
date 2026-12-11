import { diffRows, parseCsv, inspectControl } from "./rpa-workflow-tools.js";
import { tool } from "./local-plugin.js";
import net from "net";
import { createAgentBackend, getAgentPackageVersion } from "./agent-backend.js";
import { appendFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir, userInfo } from "os";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { spawn, spawnSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import { fileURLToPath } from "url";
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_JSON_PATH = join(__dirname, "..", "package.json");
let cachedVersion = null;
const ENV_PREFIX = "REAL_BROWSER_MCP";
const PACKAGE_NAME = "real-browser-mcp";
const BACKEND_POLICY_VERSION = 1;
function getPackageVersion() {
    if (cachedVersion)
        return cachedVersion;
    try {
        const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
        if (typeof pkg?.version === "string") {
            cachedVersion = pkg.version;
            return cachedVersion || "unknown";
        }
    }
    catch {
        // ignore
    }
    cachedVersion = "unknown";
    return cachedVersion;
}
function envName(name) {
    return `${ENV_PREFIX}_${name}`;
}
function envValue(name) {
    return process.env[envName(name)];
}
function resolveStateDir() {
    const override = envValue("STATE_DIR")?.trim();
    return override ? resolve(override) : join(homedir(), ".real-browser-mcp");
}
function resolveSessionId() {
    const override = envValue("SESSION_ID")?.trim();
    if (override)
        return { value: override, source: "env" };
    return { value: Math.random().toString(36).slice(2), source: "generated" };
}
const { schema } = tool;
const INSTALL_BASE_DIR = join(homedir(), ".real-browser-mcp");
const STATE_DIR = resolveStateDir();
const SOCKET_PATH = getBrokerSocketPath();
const BROKER_AUTH_TOKEN = envValue("BROKER_AUTH_TOKEN")?.trim() || null;
const BROKER_VALIDATION_TIMEOUT_MS = 2000;
const CONFIG_PATH = join(INSTALL_BASE_DIR, "config.json");
const LOG_PATH = join(STATE_DIR, "plugin.log");
const CONTEXTS_DIR = join(STATE_DIR, "contexts");
const TASKS_DIR = join(STATE_DIR, "tasks");
const RPA_RUNS_DIR = join(STATE_DIR, "rpa-runs");
const RPA_LOCKS_DIR = join(STATE_DIR, "rpa-locks");
const ARTIFACTS_DIR = join(STATE_DIR, "artifacts");
const CUSTOM_TEMPLATES_DIR = join(INSTALL_BASE_DIR, "templates");
const DEFAULT_AGENT_CONTEXT_ID = "default";
const DEFAULT_NATIVE_ISOLATED_CONTEXT_ID = "incognito";
const NATIVE_VIDEO_CAPTURE_INTERVAL_MS = 1100;
const FFMPEG_CACHE_TTL_MS = 5000;
const BACKEND_SELECTION_CACHE_TTL_MS = 5000;
class RpaLoginRequiredError extends Error {
    constructor(message = "The workflow was redirected to a login page.") {
        super(message);
        this.name = "RpaLoginRequiredError";
    }
}
const RPA_ACTION_TYPE_VALUES = ["open_list", "filter", "open_detail", "download", "extract", "save_output", "mark_complete", "navigate", "click", "type", "wait_for", "select", "press_key", "evaluate", "screenshot", "scroll", "check", "uncheck", "hover", "focus", "set_file_input", "form_fill_semantic", "form_handle_captcha", "form_submit_semantic", "form_verify_submission", "if", "else", "end_if", "for_each", "end_for_each", "transform", "call_workflow", "pause", "submit_once"];
const RPA_ACTION_TYPES = new Set(RPA_ACTION_TYPE_VALUES);
const RPA_CONTROL_FLOW_TYPES = new Set(["if", "else", "end_if", "for_each", "end_for_each", "transform", "pause"]);
function getSafePipeName() {
    try {
        const username = userInfo().username || "user";
        return `real-browser-mcp-${username}`.replace(/[^a-zA-Z0-9._-]/g, "_");
    }
    catch {
        return "real-browser-mcp";
    }
}
function getBrokerSocketPath() {
    const override = envValue("BROKER_SOCKET");
    if (override)
        return override;
    if (process.platform === "win32")
        return `\\\\.\\pipe\\${getSafePipeName()}`;
    return join(INSTALL_BASE_DIR, "broker.sock");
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
function normalizeBackendPreference(value) {
    const normalized = String(value || "")
        .trim()
        .toLowerCase();
    if (!normalized)
        return null;
    if (normalized === "auto")
        return "auto";
    if (["agent", "agent-browser", "agentbrowser"].includes(normalized))
        return "agent";
    if (["native", "extension", "profile", "chrome"].includes(normalized))
        return "extension";
    return null;
}
function backendPreferenceLabel(value) {
    if (value === "extension")
        return "native";
    return value;
}
function backendRuntimeName(value) {
    return value === "agent" ? "agent-browser" : "native";
}
function loadRuntimeConfig() {
    try {
        if (!existsSync(CONFIG_PATH))
            return null;
        return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    }
    catch {
        return null;
    }
}
async function postJsonWebhook(url, payload, options) {
    const timeoutMs = Math.max(1000, resolvedNumber(options?.timeoutMs) || 10000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                ...(options?.headers || {}),
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`Webhook responded with ${response.status} ${response.statusText}`.trim());
        }
    }
    finally {
        clearTimeout(timer);
    }
}
function getRpaNotificationWebhookConfig(config = loadRuntimeConfig()) {
    const url = resolvedString(config?.notifications?.webhookUrl ||
        config?.notifications?.webhookURL ||
        config?.rpa?.notifications?.webhookUrl ||
        config?.rpa?.notifications?.webhookURL ||
        config?.rpa?.webhookUrl ||
        config?.webhookUrl);
    if (!url)
        return null;
    const timeoutMs = Math.max(1000, resolvedNumber(config?.notifications?.timeoutMs || config?.rpa?.notifications?.timeoutMs || config?.rpa?.webhookTimeoutMs) || 10000);
    const headers = config?.notifications?.headers && typeof config.notifications.headers === "object"
        ? cloneJsonSafe(config.notifications.headers)
        : config?.rpa?.notifications?.headers && typeof config.rpa.notifications.headers === "object"
            ? cloneJsonSafe(config.rpa.notifications.headers)
            : undefined;
    return { url, timeoutMs, headers };
}
async function sendRpaRunWebhookNotification(record) {
    const notification = getRpaNotificationWebhookConfig();
    if (!notification)
        return;
    const payload = {
        event: `rpa_run.${record.status}`,
        runId: record.runId,
        workflowName: record.workflowName,
        status: record.status,
        failureKind: record.failureKind ?? null,
        lastError: record.lastError ?? null,
        startedAt: record.startedAt ?? null,
        finishedAt: record.finishedAt ?? null,
        profileId: record.profileId ?? null,
        profileLabel: record.profileLabel ?? null,
        contextId: record.contextId ?? null,
        outputs: cloneJsonSafe(record.outputs || {}),
        input: cloneJsonSafe(record.input || {}),
        run: cloneJsonSafe(record),
    };
    await postJsonWebhook(notification.url, payload, notification);
}
function getRpaHookConfig(hookName, config = loadRuntimeConfig()) {
    const hooks = (config?.rpa?.hooks && typeof config.rpa.hooks === "object" ? config.rpa.hooks : null) ||
        (config?.hooks?.rpa && typeof config.hooks.rpa === "object" ? config.hooks.rpa : null) ||
        (config?.hooks && typeof config.hooks === "object" ? config.hooks : null);
    if (!hooks)
        return null;
    const suffix = hookName
        .split("_")
        .map((part, index) => (index === 0 ? part : `${part.slice(0, 1).toUpperCase()}${part.slice(1)}`))
        .join("");
    const url = resolvedString(hooks[`${hookName}Url`] || hooks[`${suffix}Url`] || hooks[hookName]?.url || hooks[suffix]?.url);
    if (!url)
        return null;
    const timeoutMs = Math.max(1000, resolvedNumber(hooks[`${hookName}TimeoutMs`] || hooks[`${suffix}TimeoutMs`] || hooks.timeoutMs || hooks[hookName]?.timeoutMs || hooks[suffix]?.timeoutMs) || 10000);
    const headers = hooks.headers && typeof hooks.headers === "object"
        ? cloneJsonSafe(hooks.headers)
        : hooks[hookName]?.headers && typeof hooks[hookName].headers === "object"
            ? cloneJsonSafe(hooks[hookName].headers)
            : hooks[suffix]?.headers && typeof hooks[suffix].headers === "object"
                ? cloneJsonSafe(hooks[suffix].headers)
                : undefined;
    return { url, timeoutMs, headers };
}
async function invokeRpaHook(hookName, payload) {
    const config = getRpaHookConfig(hookName);
    if (!config)
        return;
    await postJsonWebhook(config.url, { hook: hookName, ...cloneJsonSafe(payload) }, config);
}
function queueBestEffortTask(task) {
    queueMicrotask(() => {
        void task().catch(() => {
            // Best-effort callback delivery must never break the caller.
        });
    });
}
function getRuntimeBackendPolicyVersion(config = loadRuntimeConfig()) {
    const raw = Number(config?.backendPolicyVersion);
    return Number.isFinite(raw) ? raw : 0;
}
function getConfiguredBackendPreference() {
    const config = loadRuntimeConfig();
    if (getRuntimeBackendPolicyVersion(config) < BACKEND_POLICY_VERSION)
        return null;
    return normalizeBackendPreference(config?.browser?.backend ?? config?.backend);
}
function getRequestedBackendPreference() {
    const envMode = normalizeBackendPreference(envValue("BACKEND") ?? envValue("MODE"));
    if (envMode)
        return { mode: envMode, source: "env" };
    const configMode = getConfiguredBackendPreference();
    if (configMode)
        return { mode: configMode, source: "config" };
    return { mode: "extension", source: "default" };
}
function getInitialBackendSelectionReason(mode, source) {
    if (mode === "agent")
        return "Agent backend requested before availability checks.";
    if (mode === "extension") {
        return source === "default"
            ? "Native backend is the default backend; availability checks have not run yet."
            : "Native backend requested before availability checks.";
    }
    return "Auto backend selection has not run yet.";
}
mkdirSync(STATE_DIR, { recursive: true });
mkdirSync(CONTEXTS_DIR, { recursive: true });
mkdirSync(TASKS_DIR, { recursive: true });
mkdirSync(RPA_RUNS_DIR, { recursive: true });
mkdirSync(RPA_LOCKS_DIR, { recursive: true });
mkdirSync(ARTIFACTS_DIR, { recursive: true });
function nowIso() {
    return new Date().toISOString();
}
function safeIdPart(value, fallback = "default") {
    const trimmed = typeof value === "string" ? value.trim() : "";
    const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
    return safe || fallback;
}
function stableHash(value, length = 12) {
    return createHash("sha1").update(String(value || "")).digest("hex").slice(0, Math.max(6, length));
}
function normalizeContextIdInput(value) {
    if (typeof value !== "string")
        return undefined;
    const safe = safeIdPart(value, "");
    return safe || undefined;
}
function getAgentContextSession(contextId) {
    return `codex-${stableHash(sessionId, 10)}--${safeIdPart(contextId, DEFAULT_AGENT_CONTEXT_ID).slice(0, 16)}`;
}
function normalizeAgentSessionName(agentSession, contextId) {
    const explicit = typeof agentSession === "string" ? agentSession.trim() : "";
    if (!explicit)
        return getAgentContextSession(contextId);
    if (explicit.length > 36)
        return getAgentContextSession(contextId);
    return explicit;
}
function createContextRecord(contextId, label) {
    const timestamp = nowIso();
    return {
        id: safeIdPart(contextId, DEFAULT_AGENT_CONTEXT_ID),
        label: typeof label === "string" && label.trim() ? label.trim() : undefined,
        createdAt: timestamp,
        lastUsedAt: timestamp,
        agentSession: getAgentContextSession(contextId),
    };
}
function getAgentContextStatePath() {
    return join(CONTEXTS_DIR, `${safeIdPart(sessionId, "session")}.json`);
}
function createDefaultAgentContextState() {
    return {
        activeContextId: DEFAULT_AGENT_CONTEXT_ID,
        contexts: [createContextRecord(DEFAULT_AGENT_CONTEXT_ID)],
    };
}
function normalizeAgentContextState(raw) {
    const fallback = createDefaultAgentContextState();
    const rawContexts = Array.isArray(raw?.contexts) ? raw.contexts : [];
    const contexts = rawContexts
        .map((entry) => {
        const id = normalizeContextIdInput(entry?.id);
        if (!id)
            return null;
        return {
            id,
            label: typeof entry?.label === "string" && entry.label.trim() ? entry.label.trim() : undefined,
            createdAt: typeof entry?.createdAt === "string" && entry.createdAt ? entry.createdAt : nowIso(),
            lastUsedAt: typeof entry?.lastUsedAt === "string" && entry.lastUsedAt ? entry.lastUsedAt : nowIso(),
            agentSession: normalizeAgentSessionName(entry?.agentSession, id),
        };
    })
        .filter(Boolean);
    const unique = new Map();
    for (const record of contexts) {
        unique.set(record.id, record);
    }
    if (!unique.size) {
        return fallback;
    }
    const normalizedContexts = Array.from(unique.values());
    const activeContextId = normalizeContextIdInput(raw?.activeContextId) || normalizedContexts[0].id;
    if (!unique.has(activeContextId)) {
        return {
            activeContextId: normalizedContexts[0].id,
            contexts: normalizedContexts,
        };
    }
    return {
        activeContextId,
        contexts: normalizedContexts,
    };
}
function loadAgentContextState() {
    if (!useAgentBackend()) {
        return createDefaultAgentContextState();
    }
    const path = getAgentContextStatePath();
    if (!existsSync(path)) {
        const initial = createDefaultAgentContextState();
        writeFileSync(path, JSON.stringify(initial, null, 2), "utf8");
        return initial;
    }
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        const state = normalizeAgentContextState(parsed);
        writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
        return state;
    }
    catch {
        const fallback = createDefaultAgentContextState();
        writeFileSync(path, JSON.stringify(fallback, null, 2), "utf8");
        return fallback;
    }
}
function saveAgentContextState(state) {
    const normalized = normalizeAgentContextState(state);
    if (useAgentBackend()) {
        writeFileSync(getAgentContextStatePath(), JSON.stringify(normalized, null, 2), "utf8");
    }
    return normalized;
}
function getNativeContextSession(contextId) {
    const resolvedId = safeIdPart(contextId, DEFAULT_AGENT_CONTEXT_ID);
    if (resolvedId === DEFAULT_AGENT_CONTEXT_ID)
        return sessionId;
    return `${sessionId}--${resolvedId}`;
}
function getNativeContextStatePath() {
    return join(CONTEXTS_DIR, `${safeIdPart(sessionId, "session")}-native.json`);
}
function createNativeContextRecord(contextId, options) {
    const timestamp = nowIso();
    return {
        id: safeIdPart(contextId, DEFAULT_AGENT_CONTEXT_ID),
        label: typeof options?.label === "string" && options.label.trim() ? options.label.trim() : undefined,
        createdAt: timestamp,
        lastUsedAt: timestamp,
        nativeSession: getNativeContextSession(contextId),
        hostId: typeof options?.hostId === "string" && options.hostId.trim() ? options.hostId.trim() : undefined,
        profileId: typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : undefined,
        incognito: options?.incognito === true,
        isolated: options?.isolated === true,
    };
}
function createDefaultNativeContextState() {
    return {
        activeContextId: DEFAULT_AGENT_CONTEXT_ID,
        contexts: [createNativeContextRecord(DEFAULT_AGENT_CONTEXT_ID, { isolated: false, incognito: false })],
    };
}
function normalizeNativeContextState(raw) {
    const fallback = createDefaultNativeContextState();
    const rawContexts = Array.isArray(raw?.contexts) ? raw.contexts : [];
    const contexts = rawContexts
        .map((entry) => {
        const id = normalizeContextIdInput(entry?.id);
        if (!id)
            return null;
        return {
            id,
            label: typeof entry?.label === "string" && entry.label.trim() ? entry.label.trim() : undefined,
            createdAt: typeof entry?.createdAt === "string" && entry.createdAt ? entry.createdAt : nowIso(),
            lastUsedAt: typeof entry?.lastUsedAt === "string" && entry.lastUsedAt ? entry.lastUsedAt : nowIso(),
            nativeSession: typeof entry?.nativeSession === "string" && entry.nativeSession.trim()
                ? entry.nativeSession.trim()
                : getNativeContextSession(id),
            hostId: typeof entry?.hostId === "string" && entry.hostId.trim() ? entry.hostId.trim() : undefined,
            profileId: typeof entry?.profileId === "string" && entry.profileId.trim() ? entry.profileId.trim() : undefined,
            incognito: entry?.incognito === true,
            isolated: id !== DEFAULT_AGENT_CONTEXT_ID || entry?.isolated === true,
        };
    })
        .filter(Boolean);
    const unique = new Map();
    for (const record of contexts) {
        if (record.id === DEFAULT_AGENT_CONTEXT_ID) {
            record.incognito = false;
            record.isolated = false;
            record.nativeSession = sessionId;
        }
        unique.set(record.id, record);
    }
    if (!unique.has(DEFAULT_AGENT_CONTEXT_ID)) {
        unique.set(DEFAULT_AGENT_CONTEXT_ID, createNativeContextRecord(DEFAULT_AGENT_CONTEXT_ID, { isolated: false, incognito: false }));
    }
    const normalizedContexts = Array.from(unique.values());
    const activeContextId = normalizeContextIdInput(raw?.activeContextId) || normalizedContexts[0].id;
    return {
        activeContextId: unique.has(activeContextId) ? activeContextId : normalizedContexts[0].id,
        contexts: normalizedContexts,
    };
}
function loadNativeContextState() {
    const path = getNativeContextStatePath();
    if (!existsSync(path)) {
        const initial = createDefaultNativeContextState();
        writeFileSync(path, JSON.stringify(initial, null, 2), "utf8");
        return initial;
    }
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        const state = normalizeNativeContextState(parsed);
        writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
        return state;
    }
    catch {
        const fallback = createDefaultNativeContextState();
        writeFileSync(path, JSON.stringify(fallback, null, 2), "utf8");
        return fallback;
    }
}
function saveNativeContextState(state) {
    const normalized = normalizeNativeContextState(state);
    if (!useAgentBackend()) {
        writeFileSync(getNativeContextStatePath(), JSON.stringify(normalized, null, 2), "utf8");
    }
    return normalized;
}
function describeContexts(state) {
    return state.contexts.map((record) => ({
        id: record.id,
        label: record.label || null,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        active: record.id === state.activeContextId,
        agentSession: record.agentSession,
        backend: getActiveBackendName(),
        isolated: useAgentBackend(),
    }));
}
function describeNativeContexts(state) {
    return state.contexts.map((record) => ({
        id: record.id,
        label: record.label || null,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
        active: record.id === state.activeContextId,
        agentSession: null,
        nativeSession: record.nativeSession,
        hostId: record.hostId || null,
        backend: backendPreferenceLabel("extension"),
        isolated: record.isolated === true,
        incognito: record.incognito === true,
    }));
}
function logDebug(message) {
    try {
        appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${message}\n`, "utf8");
    }
    catch {
        // ignore
    }
}
logDebug(`tool bundle loaded v${getPackageVersion()} pid=${process.pid} socket=${SOCKET_PATH}`);
const DEFAULT_MAX_UPLOAD_BYTES = 512 * 1024;
const MAX_UPLOAD_BYTES = (() => {
    const raw = envValue("MAX_UPLOAD_BYTES");
    const value = raw ? Number(raw) : NaN;
    if (Number.isFinite(value) && value > 0)
        return value;
    return DEFAULT_MAX_UPLOAD_BYTES;
})();
function resolveUploadPath(filePath) {
    const trimmed = typeof filePath === "string" ? filePath.trim() : "";
    if (!trimmed)
        throw new Error("filePath is required");
    return isAbsolute(trimmed) ? trimmed : resolve(process.cwd(), trimmed);
}
function buildFileUploadPayload(filePath, fileName, mimeType) {
    const absPath = resolveUploadPath(filePath);
    const stats = statSync(absPath);
    if (!stats.isFile())
        throw new Error(`Not a file: ${absPath}`);
    if (stats.size > MAX_UPLOAD_BYTES) {
        throw new Error(`File too large (${stats.size} bytes). Max is ${MAX_UPLOAD_BYTES} bytes (${envName("MAX_UPLOAD_BYTES")}). ` +
            `For larger uploads, use ${envName("BACKEND")}=agent.`);
    }
    const base64 = readFileSync(absPath).toString("base64");
    const name = typeof fileName === "string" && fileName.trim() ? fileName.trim() : basename(absPath);
    const mt = typeof mimeType === "string" && mimeType.trim() ? mimeType.trim() : undefined;
    return { name, mimeType: mt, base64 };
}
function createJsonLineParser(onMessage) {
    let buffer = "";
    return (chunk) => {
        buffer += chunk.toString("utf8");
        while (true) {
            const idx = buffer.indexOf("\n");
            if (idx === -1)
                return;
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (!line.trim())
                continue;
            try {
                onMessage(JSON.parse(line));
            }
            catch {
                // ignore
            }
        }
    };
}
function writeJsonLine(socket, msg) {
    if (socket.destroyed)
        return;
    try {
        socket.write(JSON.stringify(msg) + "\n");
    }
    catch {
        // socket may have been destroyed between the check and write
    }
}
function maybeStartBroker() {
    const brokerPath = join(INSTALL_BASE_DIR, "broker.cjs");
    if (!existsSync(brokerPath))
        return;
    try {
        const child = spawn(process.execPath, [brokerPath], { detached: true, stdio: "ignore" });
        child.unref();
    }
    catch {
        // ignore
    }
}
async function connectToBroker() {
    return await new Promise((resolve, reject) => {
        const endpoint = parseBrokerEndpoint(SOCKET_PATH);
        const socket = endpoint.type === "tcp"
            ? net.createConnection({ host: endpoint.host, port: endpoint.port })
            : net.createConnection(endpoint.path);
        socket.once("connect", () => resolve(socket));
        socket.once("error", (err) => {
            lastBrokerError = err instanceof Error ? err : new Error(String(err));
            logDebug(`broker connect error socket=${SOCKET_PATH} error=${lastBrokerError.message}`);
            reject(err);
        });
    });
}
async function sleep(ms) {
    return await new Promise((r) => setTimeout(r, ms));
}
const FOREGROUND_HOST_WAIT_MS = 8000;
const CHROME_LAUNCH_COOLDOWN_MS = 5000;
let lastChromeLaunchAt = 0;
const requestedBackendPreference = getRequestedBackendPreference();
let backendSelection = {
    requested: requestedBackendPreference.mode,
    source: requestedBackendPreference.source,
    resolved: requestedBackendPreference.mode === "agent" ? "agent" : "extension",
    reason: getInitialBackendSelectionReason(requestedBackendPreference.mode, requestedBackendPreference.source),
    agentAvailable: false,
    extensionAvailable: false,
};
let backendSelectionInitialized = false;
function shouldRefreshBackendSelection(force = false) {
    if (force)
        return true;
    if (!backendSelectionInitialized)
        return true;
    if (!backendSelection.initializedAtMs)
        return true;
    return Date.now() - backendSelection.initializedAtMs >= BACKEND_SELECTION_CACHE_TTL_MS;
}
let socket = null;
let lastBrokerError = null;
const session = resolveSessionId();
let sessionId = session.value;
const sessionSource = session.source;
let reqId = 0;
const pending = new Map();
const agentBackends = new Map();
const nativeVideoRecorders = new Map();
function useAgentBackend() {
    return backendSelection.resolved === "agent";
}
function getActiveBackendName() {
    return backendRuntimeName(backendSelection.resolved);
}
function getCurrentAgentContextState() {
    return loadAgentContextState();
}
function getCurrentNativeContextState() {
    return loadNativeContextState();
}
function getCurrentNativeContextRecord(contextId) {
    const state = getCurrentNativeContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId;
    return state.contexts.find((record) => record.id === resolvedId) || null;
}
function getCurrentAgentContextRecord(contextId) {
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId;
    return state.contexts.find((record) => record.id === resolvedId) || null;
}
function ensureAgentContextRecord(contextId, label) {
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId || DEFAULT_AGENT_CONTEXT_ID;
    const existing = state.contexts.find((record) => record.id === resolvedId);
    if (existing) {
        existing.lastUsedAt = nowIso();
        if (typeof label === "string" && label.trim())
            existing.label = label.trim();
        saveAgentContextState(state);
        return existing;
    }
    const created = createContextRecord(resolvedId, label);
    state.contexts.push(created);
    if (!state.activeContextId)
        state.activeContextId = created.id;
    saveAgentContextState(state);
    return created;
}
function setActiveAgentContext(contextId) {
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId);
    if (!resolvedId)
        throw new Error("contextId is required");
    const record = state.contexts.find((entry) => entry.id === resolvedId);
    if (!record)
        throw new Error(`Unknown context: ${resolvedId}`);
    record.lastUsedAt = nowIso();
    state.activeContextId = resolvedId;
    saveAgentContextState(state);
    return record;
}
function upsertNativeContextRecord(contextId, options) {
    const state = getCurrentNativeContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId || DEFAULT_AGENT_CONTEXT_ID;
    const existing = state.contexts.find((record) => record.id === resolvedId);
    if (existing) {
        existing.lastUsedAt = nowIso();
        if (typeof options?.label === "string" && options.label.trim())
            existing.label = options.label.trim();
        if (typeof options?.hostId === "string" && options.hostId.trim())
            existing.hostId = options.hostId.trim();
        if (typeof options?.profileId === "string" && options.profileId.trim())
            existing.profileId = options.profileId.trim();
        if (options?.incognito !== undefined)
            existing.incognito = options.incognito === true;
        if (options?.isolated !== undefined)
            existing.isolated = options.isolated === true;
        if (existing.id === DEFAULT_AGENT_CONTEXT_ID) {
            existing.incognito = false;
            existing.isolated = false;
            existing.nativeSession = sessionId;
        }
        saveNativeContextState(state);
        return existing;
    }
    const created = createNativeContextRecord(resolvedId, options);
    state.contexts.push(created);
    if (!state.activeContextId)
        state.activeContextId = created.id;
    saveNativeContextState(state);
    return created;
}
function setActiveNativeContext(contextId) {
    const state = getCurrentNativeContextState();
    const resolvedId = normalizeContextIdInput(contextId);
    if (!resolvedId)
        throw new Error("contextId is required");
    const record = state.contexts.find((entry) => entry.id === resolvedId);
    if (!record)
        throw new Error(`Unknown context: ${resolvedId}`);
    record.lastUsedAt = nowIso();
    state.activeContextId = resolvedId;
    saveNativeContextState(state);
    return record;
}
function getHostProfileId(host) {
    const profileId = host?.metadata?.profileId;
    return typeof profileId === "string" && profileId.trim() ? profileId.trim() : null;
}
function isRegularHost(host) {
    return !!host && host?.metadata?.incognito !== true;
}
function isForegroundHost(host) {
    return host?.metadata?.foreground === true;
}
function hasUsableRegularWindow(host) {
    if (!isRegularHost(host))
        return false;
    const windowCount = Number(host?.metadata?.windowCount);
    const focusedWindowId = host?.metadata?.focusedWindowId;
    const activeTabId = host?.metadata?.activeTabId;
    if (Number.isFinite(windowCount) && windowCount > 0)
        return true;
    if (isForegroundHost(host))
        return true;
    if (Number.isFinite(focusedWindowId))
        return true;
    if (Number.isFinite(activeTabId))
        return true;
    return false;
}
function getHostHumanLabel(host) {
    const profileHint = typeof host?.metadata?.profileHint === "string" && host.metadata.profileHint.trim()
        ? host.metadata.profileHint.trim()
        : null;
    const label = typeof host?.metadata?.label === "string" && host.metadata.label.trim() ? host.metadata.label.trim() : null;
    return profileHint || label || null;
}
function findHostById(hosts, hostId) {
    if (typeof hostId !== "string" || !hostId.trim())
        return null;
    return hosts.find((host) => host?.hostId === hostId.trim()) || null;
}
function findHostByIncognitoFlag(hosts, incognito, options) {
    const requireForeground = options?.requireForeground === true;
    return (hosts.find((host) => !!host?.metadata?.incognito === incognito && (!requireForeground || isForegroundHost(host))) || null);
}
function findHostForContext(hosts, options) {
    const requireForeground = options.requireForeground === true;
    const isEligible = (host) => !requireForeground || isForegroundHost(host);
    const exactHost = findHostById(hosts, options.hostId);
    if (exactHost && !!exactHost?.metadata?.incognito === options.incognito && isEligible(exactHost)) {
        return exactHost;
    }
    const profileId = typeof options.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    if (profileId) {
        const profileMatch = hosts.find((host) => !!host?.metadata?.incognito === options.incognito && getHostProfileId(host) === profileId && isEligible(host));
        if (profileMatch)
            return profileMatch;
    }
    if ((typeof options.hostId === "string" && options.hostId.trim()) || profileId) {
        return null;
    }
    return findHostByIncognitoFlag(hosts, options.incognito, { requireForeground });
}
function findForegroundRegularHost(hosts, options) {
    return findHostForContext(hosts, {
        incognito: false,
        hostId: options?.hostId || null,
        profileId: options?.profileId || null,
        requireForeground: true,
    });
}
function selectRegularHost(status, options) {
    const hosts = Array.isArray(status?.hosts) ? status.hosts : [];
    const requestedHostId = typeof options?.hostId === "string" && options.hostId.trim() ? options.hostId.trim() : null;
    const requestedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const hasPin = !!(requestedHostId || requestedProfileId);
    const foregroundHost = findForegroundRegularHost(hosts, { hostId: requestedHostId, profileId: requestedProfileId }) ||
        (!hasPin ? hosts.find((host) => isRegularHost(host) && isForegroundHost(host)) || null : null);
    if (foregroundHost) {
        return { host: foregroundHost, foregroundHost, source: "foreground" };
    }
    const pinnedHost = findHostForContext(hosts, {
        incognito: false,
        hostId: requestedHostId,
        profileId: requestedProfileId,
        requireForeground: false,
    });
    if (pinnedHost) {
        return { host: pinnedHost, foregroundHost: null, source: "pinned" };
    }
    if (hasPin) {
        return { host: null, foregroundHost: null, source: "none" };
    }
    const sessionHost = findHostById(hosts, status?.session?.hostId || null);
    if (hasUsableRegularWindow(sessionHost)) {
        return { host: sessionHost, foregroundHost: null, source: "session" };
    }
    const latestHost = findHostById(hosts, status?.latestHostId || null);
    if (hasUsableRegularWindow(latestHost)) {
        return { host: latestHost, foregroundHost: null, source: "latest" };
    }
    const usableRegularHosts = hosts.filter((host) => hasUsableRegularWindow(host));
    if (usableRegularHosts.length === 1) {
        return { host: usableRegularHosts[0], foregroundHost: null, source: "sole" };
    }
    return { host: null, foregroundHost: null, source: "none" };
}
function getChromeLaunchCommands() {
    const appName = envValue("CHROME_APP")?.trim() || "Google Chrome";
    const explicitCommand = envValue("CHROME_COMMAND")?.trim();
    if (explicitCommand) {
        return [{ command: explicitCommand, args: [] }];
    }
    if (process.platform === "darwin") {
        return [{ command: "open", args: ["-a", appName] }];
    }
    if (process.platform === "win32") {
        return [{ command: "cmd", args: ["/c", "start", "", appName] }];
    }
    return [
        { command: "google-chrome", args: [] },
        { command: "google-chrome-stable", args: [] },
        { command: "chromium", args: [] },
        { command: "chromium-browser", args: [] },
    ];
}
function launchChromeApp() {
    const now = Date.now();
    if (now - lastChromeLaunchAt < CHROME_LAUNCH_COOLDOWN_MS) {
        return { launched: false, shouldWait: true, reason: "Chrome launch is cooling down." };
    }
    const attempts = [];
    for (const candidate of getChromeLaunchCommands()) {
        try {
            const child = spawn(candidate.command, candidate.args, { detached: true, stdio: "ignore" });
            child.unref();
            lastChromeLaunchAt = now;
            return {
                launched: true,
                shouldWait: true,
                reason: `Launched Chrome via ${candidate.command}${candidate.args.length ? ` ${candidate.args.join(" ")}` : ""}.`,
            };
        }
        catch (error) {
            attempts.push(`${candidate.command}${candidate.args.length ? ` ${candidate.args.join(" ")}` : ""}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return {
        launched: false,
        shouldWait: false,
        reason: attempts.length > 0 ? `Could not launch Chrome. ${attempts.join(" | ")}` : "Could not launch Chrome.",
    };
}
async function waitForForegroundRegularHost(status, options) {
    let currentStatus = status;
    if (!currentStatus) {
        currentStatus = await brokerRequest("status", {});
    }
    const pinnedHostId = typeof options?.hostId === "string" && options.hostId.trim() ? options.hostId.trim() : null;
    const pinnedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const hasPin = !!(pinnedHostId || pinnedProfileId);
    const currentHosts = Array.isArray(currentStatus?.hosts) ? currentStatus.hosts : [];
    let foregroundHost = findForegroundRegularHost(currentHosts, {
        hostId: pinnedHostId,
        profileId: pinnedProfileId,
    });
    if (!foregroundHost && !hasPin) {
        foregroundHost = currentHosts.find((host) => !host?.metadata?.incognito && isForegroundHost(host)) || null;
    }
    if (foregroundHost) {
        return { host: foregroundHost, status: currentStatus, launchReason: null };
    }
    let launchReason = null;
    if (options?.allowLaunch) {
        const launch = launchChromeApp();
        launchReason = launch.reason;
        if (!launch.shouldWait) {
            return { host: null, status: currentStatus, launchReason };
        }
    }
    else {
        return { host: null, status: currentStatus, launchReason: null };
    }
    const deadline = Date.now() + FOREGROUND_HOST_WAIT_MS;
    while (Date.now() < deadline) {
        await sleep(400);
        try {
            currentStatus = await brokerRequest("status", {});
        }
        catch {
            continue;
        }
        const polledHosts = Array.isArray(currentStatus?.hosts) ? currentStatus.hosts : [];
        foregroundHost = findForegroundRegularHost(polledHosts, {
            hostId: pinnedHostId,
            profileId: pinnedProfileId,
        });
        if (!foregroundHost && !hasPin) {
            foregroundHost = polledHosts.find((host) => !host?.metadata?.incognito && isForegroundHost(host)) || null;
        }
        if (foregroundHost) {
            return { host: foregroundHost, status: currentStatus, launchReason };
        }
    }
    return { host: null, status: currentStatus, launchReason };
}
function isBrowserInternalUrl(url) {
    const value = typeof url === "string" ? url.trim().toLowerCase() : "";
    if (!value)
        return true;
    return (value.startsWith("about:") ||
        value.startsWith("brave://") ||
        value.startsWith("chrome://") ||
        value.startsWith("chrome-extension://") ||
        value.startsWith("chrome-search://") ||
        value.startsWith("devtools://") ||
        value.startsWith("edge://") ||
        value.startsWith("view-source:"));
}
function rankRpaPreparationTabs(tabs) {
    const candidates = Array.isArray(tabs)
        ? tabs.filter((tab) => Number.isFinite(tab?.id))
        : [];
    if (!candidates.length)
        return [];
    const score = (tab) => {
        const url = typeof tab?.url === "string" ? tab.url : "";
        let result = 0;
        if (!isBrowserInternalUrl(url))
            result += 10;
        if (typeof url === "string" && url.trim())
            result += 2;
        if (tab?.active === true)
            result += 4;
        if (typeof tab?.title === "string" && tab.title.trim())
            result += 1;
        return result;
    };
    return candidates
        .slice()
        .sort((left, right) => score(right) - score(left));
}
async function claimTabForSession(tabId, sessionIdOverride) {
    try {
        await brokerRequest("claim_tab", { tabId }, { sessionId: sessionIdOverride || undefined });
        return true;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/owned by another Codex session|is not available/i.test(message)) {
            return false;
        }
        throw error;
    }
}
async function waitForRpaForegroundHost(status, options) {
    const waited = await waitForForegroundRegularHost(status, options);
    if (!waited.host)
        return waited;
    if (getHostProfileId(waited.host))
        return waited;
    const pinnedHostId = typeof options?.hostId === "string" && options.hostId.trim() ? options.hostId.trim() : null;
    const pinnedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const hasPin = !!(pinnedHostId || pinnedProfileId);
    let currentStatus = waited.status;
    let foregroundHost = waited.host;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
        await sleep(200);
        try {
            currentStatus = await brokerRequest("status", {});
        }
        catch {
            continue;
        }
        const hosts = Array.isArray(currentStatus?.hosts) ? currentStatus.hosts : [];
        foregroundHost =
            findForegroundRegularHost(hosts, {
                hostId: pinnedHostId,
                profileId: pinnedProfileId,
            }) ||
                (!hasPin ? hosts.find((host) => !host?.metadata?.incognito && isForegroundHost(host)) || null : null);
        if (foregroundHost && getHostProfileId(foregroundHost)) {
            return {
                host: foregroundHost,
                status: currentStatus,
                launchReason: waited.launchReason ?? null,
            };
        }
    }
    return {
        host: foregroundHost,
        status: currentStatus,
        launchReason: waited.launchReason ?? null,
    };
}
async function attemptPrepareRpaForegroundHost(route, status, options) {
    const requestedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const targetHost = selectRegularHost(status, {
        hostId: route.preferredHostId || null,
        profileId: requestedProfileId,
    }).host || null;
    if (!targetHost?.hostId) {
        return { host: null, status, focusedTabId: null, openedTab: false };
    }
    const requestOptions = {
        sessionId: route.sessionId,
        contextId: route.contextId,
        preferredHostId: targetHost.hostId,
        hostId: targetHost.hostId,
        profileId: requestedProfileId,
        allowLaunch: false,
    };
    const sessionStatus = await getExtensionBrokerStatus({
        sessionId: route.sessionId,
        preferredHostId: targetHost.hostId,
    }).catch(() => status);
    const priorDefaultTabId = resolvedNumber(sessionStatus?.session?.defaultTabId);
    const priorClaimedTabIds = new Set(Array.isArray(sessionStatus?.session?.claimedTabIds)
        ? sessionStatus.session.claimedTabIds.filter((value) => Number.isFinite(value)).map((value) => Number(value))
        : []);
    const listedTabs = unwrapToolContent(await toolRequest("get_tabs", {}, requestOptions));
    let focusedTabId;
    let openedTab = false;
    let claimedDuringPrepare = false;
    const rollbackPreparation = async () => {
        if (Number.isFinite(focusedTabId) && openedTab) {
            await toolRequest("close_tab", { tabId: Number(focusedTabId) }, requestOptions).catch(() => { });
        }
        if (Number.isFinite(focusedTabId) && (openedTab || claimedDuringPrepare)) {
            await brokerRequest("release_tab", { tabId: Number(focusedTabId) }, { sessionId: route.sessionId }).catch(() => { });
        }
        if (Number.isFinite(priorDefaultTabId) && priorClaimedTabIds.has(Number(priorDefaultTabId))) {
            await claimTabForSession(Number(priorDefaultTabId), route.sessionId).catch(() => false);
        }
    };
    for (const candidateTab of rankRpaPreparationTabs(Array.isArray(listedTabs) ? listedTabs : [])) {
        const candidateTabId = resolvedNumber(candidateTab?.id);
        if (!Number.isFinite(candidateTabId))
            continue;
        if (priorClaimedTabIds.has(Number(candidateTabId))) {
            focusedTabId = Number(candidateTabId);
            break;
        }
        const claimed = await claimTabForSession(Number(candidateTabId), route.sessionId);
        if (claimed) {
            focusedTabId = Number(candidateTabId);
            claimedDuringPrepare = true;
            break;
        }
    }
    if (!Number.isFinite(focusedTabId)) {
        const opened = unwrapToolContent(await toolRequest("open_tab", { active: true }, requestOptions));
        focusedTabId = resolvedNumber(opened?.tabId ?? opened?.content?.tabId);
        openedTab = Number.isFinite(focusedTabId);
    }
    if (!Number.isFinite(focusedTabId)) {
        return { host: null, status, focusedTabId: null, openedTab };
    }
    try {
        await toolRequest("focus_tab_window", { tabId: Number(focusedTabId) }, requestOptions);
        const prepared = await waitForRpaForegroundHost(undefined, {
            hostId: targetHost.hostId,
            profileId: requestedProfileId,
            allowLaunch: false,
        });
        if (!prepared.host?.hostId || !getHostProfileId(prepared.host)) {
            await rollbackPreparation();
            return {
                host: null,
                status: await getExtensionBrokerStatus({
                    sessionId: route.sessionId,
                    preferredHostId: targetHost.hostId,
                }).catch(() => prepared.status),
                focusedTabId: null,
                openedTab: false,
            };
        }
        return {
            host: prepared.host,
            status: prepared.status,
            focusedTabId: Number(focusedTabId),
            openedTab,
        };
    }
    catch (error) {
        await rollbackPreparation().catch(() => { });
        throw error;
    }
}
async function resolveRpaProfileTarget(contextId, options) {
    const normalizedContextId = normalizeContextIdInput(contextId);
    const contextRecord = getCurrentNativeContextRecord(normalizedContextId);
    if (contextRecord?.isolated) {
        throw new Error("RPA v1 only supports the regular foreground Chrome profile.");
    }
    const requestedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const route = await getNativeRoute(normalizedContextId, {
        allowLaunch: options?.allowLaunch === true,
        profileId: requestedProfileId,
    });
    const status = await getExtensionBrokerStatus();
    const regularHost = selectRegularHost(status, {
        hostId: route.preferredHostId || null,
        profileId: requestedProfileId,
    }).host ||
        selectRegularHost(status, {
            hostId: route.preferredHostId || null,
            profileId: null,
        }).host ||
        null;
    if (!regularHost?.hostId) {
        throw new Error("The native backend is unavailable because no connected regular Chrome profile is available for RPA.");
    }
    const profileId = getHostProfileId(regularHost);
    if (!profileId) {
        throw new Error("The connected regular Chrome profile is not RPA-ready because it does not expose a stable profileId.");
    }
    return {
        route,
        status,
        hostId: regularHost.hostId,
        profileId,
        profileLabel: getHostHumanLabel(regularHost),
    };
}
async function waitForRegularHost(status, options) {
    let currentStatus = status;
    if (!currentStatus) {
        currentStatus = await brokerRequest("status", {});
    }
    const select = () => selectRegularHost(currentStatus, {
        hostId: options?.hostId || null,
        profileId: options?.profileId || null,
    });
    let selection = select();
    if (selection.host) {
        return {
            host: selection.host,
            foregroundHost: selection.foregroundHost,
            status: currentStatus,
            launchReason: null,
            source: selection.source,
        };
    }
    let launchReason = null;
    if (options?.allowLaunch) {
        const launch = launchChromeApp();
        launchReason = launch.reason;
        if (!launch.shouldWait) {
            return { host: null, foregroundHost: null, status: currentStatus, launchReason, source: selection.source };
        }
    }
    else {
        return { host: null, foregroundHost: null, status: currentStatus, launchReason: null, source: selection.source };
    }
    const deadline = Date.now() + FOREGROUND_HOST_WAIT_MS;
    while (Date.now() < deadline) {
        await sleep(400);
        try {
            currentStatus = await brokerRequest("status", {});
        }
        catch {
            continue;
        }
        selection = select();
        if (selection.host) {
            return {
                host: selection.host,
                foregroundHost: selection.foregroundHost,
                status: currentStatus,
                launchReason,
                source: selection.source,
            };
        }
    }
    return { host: null, foregroundHost: null, status: currentStatus, launchReason, source: selection.source };
}
async function getExtensionBrokerStatus(overrides) {
    return await brokerRequest("status", {
        sessionId: overrides?.sessionId,
        preferredHostId: overrides?.preferredHostId || undefined,
    }, overrides);
}
async function syncNativeContextHosts() {
    const state = getCurrentNativeContextState();
    let brokerStatus = null;
    try {
        brokerStatus = await getExtensionBrokerStatus();
    }
    catch {
        return state;
    }
    const hosts = Array.isArray(brokerStatus?.hosts) ? brokerStatus.hosts : [];
    const requestedHostId = envValue("HOST_ID")?.trim() || null;
    const pinnedRegularHost = selectRegularHost({ ...brokerStatus, hosts }, {
        hostId: requestedHostId,
        profileId: null,
    }).host;
    let changed = false;
    for (const record of state.contexts) {
        const nextHost = record.id === DEFAULT_AGENT_CONTEXT_ID
            ? pinnedRegularHost
            : findHostForContext(hosts, {
                incognito: record.incognito === true,
                hostId: record.hostId || null,
                profileId: record.profileId || null,
            });
        const nextHostId = nextHost?.hostId || null;
        const nextProfileId = getHostProfileId(nextHost);
        if (nextHost && (nextHostId || "") !== (record.hostId || "")) {
            if (nextHostId)
                record.hostId = nextHostId;
            changed = true;
        }
        if (nextProfileId && nextProfileId !== record.profileId) {
            record.profileId = nextProfileId;
            changed = true;
        }
        if (record.id === DEFAULT_AGENT_CONTEXT_ID) {
            record.incognito = false;
            record.isolated = false;
            record.nativeSession = sessionId;
            if (record.hostId) {
                delete record.hostId;
                changed = true;
            }
            if (record.profileId) {
                delete record.profileId;
                changed = true;
            }
        }
    }
    return changed ? saveNativeContextState(state) : state;
}
async function getNativeRoute(contextId, options) {
    const state = await syncNativeContextHosts();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId || DEFAULT_AGENT_CONTEXT_ID;
    const record = state.contexts.find((entry) => entry.id === resolvedId) || upsertNativeContextRecord(resolvedId);
    if (!record.isolated) {
        const brokerStatus = await getExtensionBrokerStatus();
        const regularHost = await waitForRegularHost(brokerStatus, {
            hostId: options?.hostId || envValue("HOST_ID")?.trim() || null,
            profileId: options?.profileId || null,
            allowLaunch: options?.allowLaunch === true,
        });
        const selectedHost = regularHost.host ||
            selectRegularHost(regularHost.status, {
                hostId: options?.hostId || envValue("HOST_ID")?.trim() || null,
                profileId: options?.profileId || null,
            }).host;
        if (!selectedHost?.hostId) {
            const reason = regularHost.launchReason ? ` ${regularHost.launchReason}` : "";
            throw new Error(`The native backend is unavailable because no connected regular Chrome profile is available.${reason}`);
        }
        return {
            contextId: record.id,
            sessionId: record.nativeSession,
            preferredHostId: selectedHost.hostId,
            incognito: false,
            isolated: false,
        };
    }
    if (record.isolated) {
        const brokerStatus = await getExtensionBrokerStatus();
        const hosts = Array.isArray(brokerStatus?.hosts) ? brokerStatus.hosts : [];
        const matchingHost = findHostForContext(hosts, {
            incognito: true,
            hostId: record.hostId || null,
            profileId: record.profileId || null,
        });
        if (!matchingHost?.hostId) {
            throw new Error("The native isolated context is unavailable because no matching incognito host is connected.");
        }
    }
    return {
        contextId: record.id,
        sessionId: record.nativeSession,
        preferredHostId: record.hostId || null,
        incognito: record.incognito === true,
        isolated: record.isolated === true,
    };
}
async function closeAgentContextBackend(contextId) {
    const backend = agentBackends.get(contextId);
    if (!backend)
        return;
    agentBackends.delete(contextId);
    await backend.close().catch(() => { });
}
async function disposeAgentContext(contextId) {
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId);
    if (!resolvedId)
        throw new Error("contextId is required");
    const nextContexts = state.contexts.filter((entry) => entry.id !== resolvedId);
    if (nextContexts.length === state.contexts.length) {
        throw new Error(`Unknown context: ${resolvedId}`);
    }
    await closeAgentContextBackend(resolvedId);
    const nextState = nextContexts.length > 0
        ? {
            activeContextId: state.activeContextId === resolvedId
                ? nextContexts[0].id
                : normalizeContextIdInput(state.activeContextId) || nextContexts[0].id,
            contexts: nextContexts,
        }
        : createDefaultAgentContextState();
    return saveAgentContextState(nextState);
}
function getAgentBackendForContext(contextId, options) {
    if (!useAgentBackend()) {
        throw new Error("Agent contexts are only available when the active backend is agent-browser");
    }
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId || DEFAULT_AGENT_CONTEXT_ID;
    let record = state.contexts.find((entry) => entry.id === resolvedId) || null;
    if (!record) {
        if (!options?.createIfMissing) {
            throw new Error(`Unknown context: ${resolvedId}`);
        }
        record = ensureAgentContextRecord(resolvedId);
    }
    record.lastUsedAt = nowIso();
    if (!state.contexts.find((entry) => entry.id === record?.id)) {
        state.contexts.push(record);
    }
    saveAgentContextState({ ...state, contexts: state.contexts });
    let backend = agentBackends.get(record.id);
    if (!backend) {
        backend = createAgentBackend(`${sessionId}--${record.id}`, { agentSession: record.agentSession });
        agentBackends.set(record.id, backend);
    }
    return backend;
}
function getDefaultAgentBackend() {
    if (!useAgentBackend())
        return null;
    return getAgentBackendForContext(undefined, { createIfMissing: true });
}
async function probeAgentBackendAvailability() {
    if (!envValue("AGENT_DAEMON")?.trim() && !envValue("AGENT_SOCKET")?.trim() && !envValue("AGENT_HOST")?.trim()) {
        if (!getAgentPackageVersion()) {
            return { available: false, reason: "agent-browser dependency is not installed" };
        }
    }
    const state = getCurrentAgentContextState();
    let record = state.contexts.find((entry) => entry.id === (normalizeContextIdInput(state.activeContextId) || DEFAULT_AGENT_CONTEXT_ID)) ||
        state.contexts.find((entry) => entry.id === DEFAULT_AGENT_CONTEXT_ID) ||
        null;
    if (!record) {
        record = createContextRecord(DEFAULT_AGENT_CONTEXT_ID);
        state.contexts.push(record);
    }
    if (!state.activeContextId) {
        state.activeContextId = record.id;
    }
    record.lastUsedAt = nowIso();
    if (useAgentBackend()) {
        saveAgentContextState(state);
    }
    let backend = agentBackends.get(record.id);
    let createdForProbe = false;
    if (!backend) {
        backend = createAgentBackend(`${sessionId}--${record.id}`, { agentSession: record.agentSession });
        createdForProbe = true;
    }
    try {
        const status = await backend.status();
        if (status?.connected) {
            if (!agentBackends.has(record.id)) {
                agentBackends.set(record.id, backend);
            }
            return {
                available: true,
                status,
                reason: "agent-browser is installed and reachable",
            };
        }
        if (createdForProbe) {
            await backend.close().catch(() => { });
        }
        return {
            available: false,
            status,
            reason: status?.error ? String(status.error) : "agent-browser did not report a live connection",
        };
    }
    catch (err) {
        if (createdForProbe) {
            await backend.close().catch(() => { });
        }
        return {
            available: false,
            reason: err instanceof Error ? err.message : String(err),
        };
    }
}
async function probeExtensionBackendAvailability() {
    try {
        const status = await brokerRequest("status", {});
        const regular = await waitForRegularHost(status, {
            hostId: envValue("HOST_ID")?.trim() || null,
            allowLaunch: false,
        });
        const regularHost = regular.host;
        const humanLabel = getHostHumanLabel(regularHost);
        return {
            available: !!regularHost,
            status: regular.status,
            reason: regularHost
                ? regular.foregroundHost
                    ? regular.launchReason
                        ? `Chrome extension host is connected and the foreground profile is available (${humanLabel || regularHost.hostId}). ${regular.launchReason}`
                        : `Chrome extension host is connected and the foreground profile is available (${humanLabel || regularHost.hostId}).`
                    : regular.launchReason
                        ? `Chrome extension host is connected and a regular Chrome profile is available (${humanLabel || regularHost.hostId}), but no foreground window metadata is currently available. ${regular.launchReason}`
                        : `Chrome extension host is connected and a regular Chrome profile is available (${humanLabel || regularHost.hostId}), but no foreground window metadata is currently available.`
                : regular.launchReason
                    ? `No connected regular Chrome profile is available. ${regular.launchReason}`
                    : status?.hostConnected
                        ? "Chrome extension host is connected, but no connected regular Chrome profile is available."
                        : "Chrome extension host is not connected",
        };
    }
    catch (err) {
        return {
            available: false,
            reason: err instanceof Error ? err.message : String(err),
        };
    }
}
async function initializeBackendSelection(options) {
    if (!shouldRefreshBackendSelection(options?.force === true))
        return;
    const refreshedAtMs = Date.now();
    const refreshedAt = nowIso();
    if (backendSelection.requested === "agent") {
        const [agentProbe, extensionProbe] = await Promise.all([
            probeAgentBackendAvailability(),
            probeExtensionBackendAvailability(),
        ]);
        backendSelection = {
            ...backendSelection,
            resolved: "agent",
            reason: agentProbe.available
                ? "Using agent-browser because it was explicitly requested."
                : `Agent backend was explicitly requested but is not currently reachable: ${agentProbe.reason}`,
            agentAvailable: agentProbe.available,
            extensionAvailable: extensionProbe.available,
            agentStatus: agentProbe.status,
            brokerStatus: extensionProbe.status,
            initializedAt: refreshedAt,
            initializedAtMs: refreshedAtMs,
        };
        backendSelectionInitialized = true;
        return;
    }
    if (backendSelection.requested === "extension") {
        const [extensionProbe, agentProbe] = await Promise.all([
            probeExtensionBackendAvailability(),
            probeAgentBackendAvailability(),
        ]);
        const isDefaultBackend = backendSelection.source === "default";
        backendSelection = {
            ...backendSelection,
            resolved: "extension",
            reason: extensionProbe.available
                ? isDefaultBackend
                    ? "Using the native extension backend because it is the default backend."
                    : "Using the native extension backend because it was explicitly requested."
                : isDefaultBackend
                    ? `The native extension backend is the default backend but is not currently reachable: ${extensionProbe.reason}. Use \`REAL_BROWSER_MCP_BACKEND=agent\` or \`--backend agent\` to opt into agent-browser.`
                    : `Native extension backend was explicitly requested but is not currently reachable: ${extensionProbe.reason}`,
            agentAvailable: agentProbe.available,
            extensionAvailable: extensionProbe.available,
            agentStatus: agentProbe.status,
            brokerStatus: extensionProbe.status,
            initializedAt: refreshedAt,
            initializedAtMs: refreshedAtMs,
        };
        backendSelectionInitialized = true;
        return;
    }
    const agentProbe = await probeAgentBackendAvailability();
    if (agentProbe.available) {
        backendSelection = {
            ...backendSelection,
            resolved: "agent",
            reason: "Auto-selected agent-browser because it is installed and reachable.",
            agentAvailable: true,
            agentStatus: agentProbe.status,
            initializedAt: refreshedAt,
            initializedAtMs: refreshedAtMs,
        };
        backendSelectionInitialized = true;
        return;
    }
    const extensionProbe = await probeExtensionBackendAvailability();
    backendSelection = {
        ...backendSelection,
        resolved: "extension",
        reason: extensionProbe.available
            ? `Auto-selected the native extension backend because agent-browser is unavailable: ${agentProbe.reason}`
            : `No browser backend is currently reachable. Agent probe: ${agentProbe.reason}. Extension probe: ${extensionProbe.reason}`,
        agentAvailable: false,
        extensionAvailable: extensionProbe.available,
        agentStatus: agentProbe.status,
        brokerStatus: extensionProbe.status,
        initializedAt: refreshedAt,
        initializedAtMs: refreshedAtMs,
    };
    backendSelectionInitialized = true;
}
function buildBackendSelectionMetadata(activeSession) {
    return {
        backend: getActiveBackendName(),
        backendRuntime: backendRuntimeName(backendSelection.resolved),
        backendPreference: backendPreferenceLabel(backendSelection.requested),
        backendSource: backendSelection.source,
        selectionReason: backendSelection.reason,
        activeSession: activeSession || sessionId,
        sessionId,
        agentAvailable: backendSelection.agentAvailable,
        extensionAvailable: backendSelection.extensionAvailable,
        initializedAt: backendSelection.initializedAt || null,
        selectionRefreshedAt: backendSelection.initializedAt || null,
    };
}
async function ensureBrokerSocket() {
    if (socket && !socket.destroyed)
        return socket;
    const initializeBrokerSocket = async (candidate) => {
        socket = candidate;
        candidate.setNoDelay(true);
        logDebug(`broker connected socket=${SOCKET_PATH}`);
        candidate.on("data", createJsonLineParser((msg) => {
            if (msg?.type !== "response" || typeof msg.id !== "number")
                return;
            const p = pending.get(msg.id);
            if (!p)
                return;
            pending.delete(msg.id);
            const res = msg;
            if (!res.ok)
                p.reject(new Error(res.error));
            else
                p.resolve(res.data);
        }));
        candidate.on("close", () => {
            socket = null;
            for (const [id, p] of pending) {
                pending.delete(id);
                p.reject(new Error("Broker socket closed"));
            }
        });
        candidate.on("error", () => {
            socket = null;
            for (const [id, p] of pending) {
                pending.delete(id);
                p.reject(new Error("Broker socket error"));
            }
        });
        const validationId = ++reqId;
        await new Promise((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                if (!pending.has(validationId))
                    return;
                pending.delete(validationId);
                reject(new Error("Timed out waiting for broker validation"));
            }, BROKER_VALIDATION_TIMEOUT_MS);
            pending.set(validationId, {
                resolve: () => {
                    clearTimeout(timeoutId);
                    resolve(null);
                },
                reject: (err) => {
                    clearTimeout(timeoutId);
                    reject(err);
                },
            });
            writeJsonLine(candidate, {
                type: "hello",
                role: "mcp",
                sessionId,
                pid: process.pid,
                preferredHostId: envValue("HOST_ID")?.trim() || null,
                ...(BROKER_AUTH_TOKEN ? { authToken: BROKER_AUTH_TOKEN } : {}),
            });
            writeJsonLine(candidate, {
                type: "request",
                id: validationId,
                op: "status",
                ...(BROKER_AUTH_TOKEN ? { authToken: BROKER_AUTH_TOKEN } : {}),
            });
        });
        return candidate;
    };
    const connectAndInitialize = async () => {
        const candidate = await connectToBroker();
        try {
            return await initializeBrokerSocket(candidate);
        }
        catch (error) {
            lastBrokerError = error instanceof Error ? error : new Error(String(error));
            if (socket === candidate)
                socket = null;
            try {
                candidate.destroy();
            }
            catch { }
            throw lastBrokerError;
        }
    };
    // Try to connect; if missing, try to start broker and retry.
    try {
        socket = await connectAndInitialize();
    }
    catch {
        maybeStartBroker();
        for (let i = 0; i < 20; i++) {
            await sleep(100);
            try {
                socket = await connectAndInitialize();
                break;
            }
            catch { }
        }
    }
    if (!socket || socket.destroyed) {
        const errorMessage = lastBrokerError?.message ? ` (${lastBrokerError.message})` : "";
        throw new Error(`Could not connect to local broker at ${SOCKET_PATH}${errorMessage}. ` +
            `Run \`npx ${PACKAGE_NAME} install\` and ensure the extension is loaded.`);
    }
    return socket;
}
async function brokerRequest(op, payload, overrides) {
    const s = await ensureBrokerSocket();
    const id = ++reqId;
    return await new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            if (!pending.has(id))
                return;
            pending.delete(id);
            reject(new Error("Timed out waiting for broker response"));
        }, 60000);
        pending.set(id, {
            resolve: (value) => { clearTimeout(timeoutId); resolve(value); },
            reject: (err) => { clearTimeout(timeoutId); reject(err); },
        });
        writeJsonLine(s, {
            type: "request",
            id,
            op,
            ...(BROKER_AUTH_TOKEN ? { authToken: BROKER_AUTH_TOKEN } : {}),
            ...payload,
            ...(overrides?.sessionId ? { sessionId: overrides.sessionId } : {}),
            ...(overrides?.preferredHostId ? { preferredHostId: overrides.preferredHostId } : {}),
        });
    });
}
async function brokerOnlyRequest(op, payload) {
    if (useAgentBackend()) {
        throw new Error("Tab claims are not supported with agent-browser backend");
    }
    return await brokerRequest(op, payload);
}
function toolResultText(data, fallback) {
    if (typeof data?.content === "string")
        return data.content;
    if (typeof data === "string")
        return data;
    if (data?.content != null)
        return JSON.stringify(data.content);
    return fallback;
}
function stripMatchingQuotes(value) {
    const trimmed = value.trim();
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}
function splitLocatorChain(raw) {
    const input = String(raw || "");
    const parts = [];
    let current = "";
    let quote = "";
    for (let i = 0; i < input.length; i++) {
        const char = input[i];
        const next = input[i + 1];
        if (quote) {
            current += char;
            if (char === quote && input[i - 1] !== "\\")
                quote = "";
            continue;
        }
        if ((char === '"' || char === "'") && input[i - 1] !== "\\") {
            quote = char;
            current += char;
            continue;
        }
        if (char === ">" && next === ">") {
            if (current.trim())
                parts.push(current.trim());
            current = "";
            i += 1;
            continue;
        }
        current += char;
    }
    if (current.trim())
        parts.push(current.trim());
    return parts;
}
function normalizeLocatorKind(key) {
    const normalized = key.trim().toLowerCase();
    if (normalized === "css")
        return "css";
    if (normalized === "label" || normalized === "field")
        return "label";
    if (normalized === "aria" || normalized === "aria-label")
        return "aria";
    if (normalized === "placeholder")
        return "placeholder";
    if (normalized === "name")
        return "name";
    if (normalized === "role")
        return "role";
    if (normalized === "text")
        return "text";
    if (normalized === "id")
        return "id";
    if (normalized === "testid" || normalized === "test-id" || normalized === "data-testid")
        return "testid";
    if (normalized === "frame")
        return "frame";
    if (normalized === "nth")
        return "nth";
    return null;
}
function parseLocatorPreviewStep(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed)
        return { raw: "", kind: "css", value: "" };
    const match = trimmed.match(/^([a-zA-Z_-]+)\s*(=|:)\s*(.+)$/);
    if (!match)
        return { raw: trimmed, kind: "css", value: trimmed };
    return {
        raw: trimmed,
        kind: normalizeLocatorKind(match[1]) || "css",
        value: stripMatchingQuotes(match[3]),
    };
}
function escapeCssIdentifier(value) {
    return String(value || "").replace(/[^a-zA-Z0-9_-]/g, (char) => `\\${char}`);
}
function escapeCssAttributeValue(value) {
    return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
function convertAgentLocatorToSelector(locator) {
    const steps = splitLocatorChain(locator).map(parseLocatorPreviewStep);
    if (!steps.length || steps.length !== 1)
        return null;
    const step = steps[0];
    switch (step.kind) {
        case "css":
            return step.value;
        case "id":
            return `#${escapeCssIdentifier(step.value)}`;
        case "name":
            return `[name="${escapeCssAttributeValue(step.value)}"]`;
        case "aria":
            return `[aria-label="${escapeCssAttributeValue(step.value)}"]`;
        case "placeholder":
            return `[placeholder="${escapeCssAttributeValue(step.value)}"]`;
        case "testid":
            return [
                `[data-testid="${escapeCssAttributeValue(step.value)}"]`,
                `[data-test-id="${escapeCssAttributeValue(step.value)}"]`,
                `[data-qa="${escapeCssAttributeValue(step.value)}"]`,
                `[testid="${escapeCssAttributeValue(step.value)}"]`,
            ].join(", ");
        default:
            return null;
    }
}
function limitation(feature, reason) {
    return { feature, reason };
}
function normalizeLimitations(entries) {
    return entries.filter((entry) => !!entry && typeof entry.feature === "string");
}
function normalizeSelectorInput(selector, locator) {
    const direct = typeof selector === "string" && selector.trim() ? selector.trim() : "";
    if (direct)
        return direct;
    const alias = typeof locator === "string" && locator.trim() ? locator.trim() : "";
    if (!alias)
        return undefined;
    if (!useAgentBackend())
        return alias;
    const converted = convertAgentLocatorToSelector(alias);
    if (converted)
        return converted;
    const unsupported = splitLocatorChain(alias).map(parseLocatorPreviewStep).find((step) => step.kind !== "css");
    const unsupportedKind = unsupported?.kind || "locator";
    throw new Error(`locator kind "${unsupportedKind}" is not supported with ${envName("BACKEND")}=agent; use selector CSS or locator kinds css/id/name/aria/placeholder/testid`);
}
function cloneJsonSafe(value) {
    if (value == null)
        return value;
    try {
        return JSON.parse(JSON.stringify(value));
    }
    catch {
        return value;
    }
}
async function toolRequest(toolName, args, options) {
    if (useAgentBackend()) {
        const backend = getAgentBackendForContext(options?.contextId ?? args?.contextId, { createIfMissing: true });
        const payload = { ...(args || {}) };
        delete payload.contextId;
        return await backend.requestTool(toolName, payload);
    }
    const route = options?.sessionId
        ? {
            contextId: options?.contextId || DEFAULT_AGENT_CONTEXT_ID,
            sessionId: options.sessionId,
            preferredHostId: options?.preferredHostId || null,
            incognito: false,
            isolated: options?.sessionId !== sessionId,
        }
        : await getNativeRoute(options?.contextId ?? args?.contextId, {
            allowLaunch: options?.allowLaunch !== false,
            hostId: options?.hostId || options?.preferredHostId || null,
            profileId: options?.profileId || null,
        });
    const payload = { ...(args || {}) };
    delete payload.contextId;
    return await brokerRequest("tool", { tool: toolName, args: payload }, route);
}
let recording = null;
async function recordableRequest(name, args) {
    const draft = recording;
    if (!draft)
        return toolRequest(name, args);
    if (draft.busy)
        throw new Error("Wait for the current recorded operation to finish");
    const first = !draft.actions.length;
    const navigation = name === "navigate" || name === "open_tab";
    if (first && !navigation)
        throw new Error("Start the recording with browser_navigate or browser_open_tab");
    if (!first && (name === "open_tab" || (args.tabId !== undefined && args.tabId !== draft.tabId))) {
        throw new Error("This recording uses one tab. Finish it before switching tabs.");
    }
    const action = { ...cloneJsonSafe(args), type: navigation ? "navigate" : name };
    delete action.tabId;
    delete action.active;
    if (navigation && !args.url)
        throw new Error("A recorded navigation requires a URL");
    if (navigation && !first)
        action.tabId = "active";
    if (action.selector)
        action.repairHints = true;
    // Stage placeholders locally until the tool has succeeded.
    const properties = {};
    function parameterize(field) {
        const key = field + (draft.actions.length + 1);
        properties[key] = { type: typeof args[field] === "number" ? "number" : "string", description: `Step ${draft.actions.length + 1}: ${field}` };
        action[field] = "{{input." + key + "}}";
    }
    if (name === "type")
        parameterize("text");
    if (name === "select") {
        for (const field of ["value", "label", "optionIndex"])
            if (args[field] !== undefined)
                parameterize(field);
    }
    if (args.url) {
        const url = new URL(args.url);
        if (!["https:", "http:"].includes(url.protocol) || url.search || url.hash || url.username || url.password)
            parameterize("url");
    }
    draft.busy = true;
    try {
        const result = await toolRequest(name, first ? args : { ...args, tabId: draft.tabId });
        if (first) {
            draft.tabId = resolvedNumber(result?.tabId ?? unwrapToolContent(result)?.tabId ?? args.tabId);
            if (!Number.isFinite(draft.tabId))
                throw new Error("Browser did not report the tab ID for this recording");
        }
        Object.assign(draft.properties, properties);
        draft.actions.push(action);
        return result;
    }
    finally {
        draft.busy = false;
    }
}
function finishRecording(name, save, compareBy, inputNames = {}) {
    if (!recording?.actions.length || recording.busy)
        throw new Error("No finished recording steps available");
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(name))
        throw new Error("Use a template name of 1-80 letters, digits, hyphens or underscores");
    const actions = cloneJsonSafe(recording.actions);
    if (compareBy !== undefined) {
        const download = actions.at(-1);
        if (download.type !== "download" || !compareBy.trim())
            throw new Error("compareBy requires a final CSV download and a key column");
        download.compareBy = compareBy;
        download.wait = true;
    }
    if (!inputNames || Array.isArray(inputNames) || typeof inputNames !== "object" ||
        Object.keys(inputNames).some(key => !Object.hasOwn(recording.properties, key))) {
        throw new Error("inputNames must map existing recording input names to new names");
    }
    const entries = Object.entries(recording.properties).map(([key, prop]) => {
        const next = Object.hasOwn(inputNames, key) ? inputNames[key] : key;
        if (typeof next !== "string" || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(next) || Object.hasOwn(Object.prototype, next)) {
            throw new Error("Invalid recording input name: " + next);
        }
        return [next, prop];
    });
    const properties = Object.fromEntries(entries);
    if (Object.keys(properties).length !== entries.length)
        throw new Error("Recording input names must be unique");
    for (const action of actions) {
        for (const [field, value] of Object.entries(action)) {
            const placeholder = typeof value === "string" && /^\{\{input\.(\w+)\}\}$/.exec(value);
            if (placeholder && Object.hasOwn(inputNames, placeholder[1]))
                action[field] = "{{input." + inputNames[placeholder[1]] + "}}";
        }
    }
    const inputSchema = { properties, required: Object.keys(properties) };
    const template = { name, title: name, description: "Recorded browser workflow",
        inputs: Object.entries(properties).map(([name, prop]) => ({ name, description: prop.description, required: true })),
        inputSchema, workflow: { name, inputSchema, actions } };
    normalizeRpaWorkflow(template.workflow);
    if (!save)
        return { saved: false, template };
    if (getAllRpaTemplates().some(template => template.name === name))
        throw new Error("Template name already exists");
    mkdirSync(CUSTOM_TEMPLATES_DIR, { recursive: true });
    const path = join(CUSTOM_TEMPLATES_DIR, name + ".json");
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
        writeFileSync(temporary, JSON.stringify(template, null, 2), "utf8");
        linkSync(temporary, path);
    }
    finally {
        rmSync(temporary, { force: true });
    }
    recording = null;
    return { saved: true, path, template };
}
async function statusRequest() {
    if (useAgentBackend()) {
        const state = getCurrentAgentContextState();
        const activeBackend = getAgentBackendForContext(undefined, { createIfMissing: true });
        const activeStatus = await activeBackend.status();
        return {
            ...activeStatus,
            activeContextId: state.activeContextId,
            contexts: describeContexts(state),
        };
    }
    const status = await brokerRequest("status", {});
    const state = await syncNativeContextHosts();
    return {
        ...status,
        activeContextId: state.activeContextId,
        contexts: describeNativeContexts(state),
    };
}
function parseMaybeJsonValue(value) {
    if (typeof value !== "string")
        return value;
    try {
        return JSON.parse(value);
    }
    catch {
        return value;
    }
}
function unwrapToolContent(data) {
    if (data && typeof data === "object" && "content" in data) {
        return parseMaybeJsonValue(data.content);
    }
    return parseMaybeJsonValue(data);
}
function formatToolContent(data, fallback) {
    const payload = unwrapToolContent(data);
    if (typeof payload === "string")
        return payload;
    if (payload == null)
        return fallback;
    return JSON.stringify(payload, null, 2);
}
function ensureAgentOnly(feature) {
    if (!useAgentBackend()) {
        throw new Error(`${feature} is only available when the active backend is agent-browser`);
    }
}
function buildExtensionContextPayload() {
    const state = normalizeNativeContextState(getCurrentNativeContextState());
    return {
        backend: backendPreferenceLabel("extension"),
        activeContextId: state.activeContextId,
        contexts: describeNativeContexts(state),
    };
}
let cachedFfmpegStatus = null;
function getFfmpegStatus(options) {
    const nowMs = Date.now();
    if (!options?.refresh && cachedFfmpegStatus && nowMs - cachedFfmpegStatus.checkedAtMs < FFMPEG_CACHE_TTL_MS) {
        return { ...cachedFfmpegStatus, cached: true };
    }
    const explicit = envValue("FFMPEG")?.trim();
    if (explicit) {
        cachedFfmpegStatus = {
            path: explicit,
            source: "env",
            checkedAt: nowIso(),
            checkedAtMs: nowMs,
            cached: false,
        };
        return cachedFfmpegStatus;
    }
    try {
        const onWin32 = process.platform === "win32";
        const result = onWin32
            ? spawnSync("where.exe", ["ffmpeg"], { encoding: "utf8", windowsHide: true })
            : spawnSync("which", ["ffmpeg"], { encoding: "utf8" });
        const rawOut = typeof result.stdout === "string" ? result.stdout.trim() : "";
        const resolved = rawOut ? rawOut.split(/\r?\n/)[0].trim() : "";
        const found = result.status === 0 && resolved.length > 0;
        cachedFfmpegStatus = {
            path: found ? resolved : null,
            source: found ? (onWin32 ? "where" : "which") : "missing",
            checkedAt: nowIso(),
            checkedAtMs: nowMs,
            cached: false,
        };
        return cachedFfmpegStatus;
    }
    catch {
        cachedFfmpegStatus = {
            path: null,
            source: "missing",
            checkedAt: nowIso(),
            checkedAtMs: nowMs,
            cached: false,
        };
        return cachedFfmpegStatus;
    }
}
function getFfmpegPath(options) {
    return getFfmpegStatus(options).path;
}
function buildProfileCapabilities(runtimePayload, options) {
    const runtimeCapabilities = runtimePayload?.capabilities && typeof runtimePayload.capabilities === "object" ? runtimePayload.capabilities : {};
    const runtimeAvailable = !!runtimePayload;
    const reportedLocators = Array.isArray(runtimeCapabilities.locators) ? runtimeCapabilities.locators : [];
    const canTrace = runtimeCapabilities.trace !== false && runtimePayload?.permissions?.debugger !== false;
    const canHar = runtimeCapabilities.har !== false && runtimePayload?.permissions?.debugger !== false;
    const canVideo = !!(options?.ffmpegStatus || getFfmpegStatus()).path;
    const canIsolate = runtimeCapabilities.isolatedContexts !== false && runtimePayload?.permissions?.incognitoAccess === true;
    const nativeReady = options?.nativeReady === true;
    const rpaExecutionReady = options?.rpaExecutionReady === true;
    return {
        ...runtimeCapabilities,
        locators: Array.from(new Set([...reportedLocators, "css", "text", "label", "aria", "placeholder", "name", "id", "testid", "role", "frame", "nth"])),
        evaluate: runtimeCapabilities.evaluate ?? false,
        hover: runtimeCapabilities.hover ?? runtimeAvailable,
        pressKey: runtimeCapabilities.pressKey ?? runtimeAvailable,
        drag: runtimeCapabilities.drag ?? runtimeAvailable,
        dialogs: runtimeCapabilities.dialogs ?? false,
        cookies: runtimeCapabilities.cookies ?? false,
        storageState: runtimeCapabilities.storageState ?? false,
        emulation: runtimeCapabilities.emulation ?? false,
        networkList: runtimeCapabilities.networkList ?? false,
        networkRouteBlock: runtimeCapabilities.networkRouteBlock ?? false,
        networkMock: runtimeCapabilities.networkMock ?? false,
        isolatedContexts: canIsolate,
        browserExtract: runtimeCapabilities.browserExtract ?? runtimeCapabilities.extract ?? runtimeAvailable,
        browserTasks: runtimeCapabilities.browserTasks ?? runtimeCapabilities.task ?? runtimeAvailable,
        nativeReady,
        rpaExecutionReady,
        rpaReady: rpaExecutionReady,
        trace: canTrace,
        har: canHar,
        video: canVideo,
        contexts: canIsolate,
        realProfile: true,
        tabClaims: true,
    };
}
function buildAgentCapabilities(statusPayload) {
    const base = statusPayload?.capabilities && typeof statusPayload.capabilities === "object" ? statusPayload.capabilities : {};
    return {
        ...base,
        locators: ["css", "id", "name", "aria", "placeholder", "testid"],
        evaluate: base.evaluate ?? true,
        hover: base.hover ?? true,
        pressKey: base.pressKey ?? true,
        drag: base.drag ?? true,
        dialogs: base.dialogs ?? true,
        cookies: base.cookies !== false,
        storageState: base.storageState !== false,
        emulation: base.emulate !== false,
        networkList: true,
        networkRouteBlock: base.routeMock !== false,
        networkMock: base.routeMock !== false,
        isolatedContexts: base.isolatedContexts !== false,
        browserExtract: base.extract !== false,
        browserTasks: base.task !== false,
        nativeReady: false,
        rpaExecutionReady: false,
        rpaReady: false,
        trace: base.trace !== false,
        har: base.har !== false,
        video: base.video !== false,
        realProfile: false,
        tabClaims: false,
    };
}
function buildProfileStatusSummary(options) {
    if (!options.hostConnected)
        return "extension_disconnected";
    if (!options.runtimeReady)
        return "extension_connected_runtime_unavailable";
    if (!options.nativeReady)
        return "extension_connected_no_regular_profile";
    if (!options.foregroundHostConnected)
        return "native_basic_ready_foreground_required";
    if (options.rpaExecutionReady)
        return "native_ready_rpa_ready";
    return "native_basic_ready_foreground_unstable";
}
function buildAgentStatusSummary(connected) {
    return connected ? "agent_ready" : "agent_unavailable";
}
function buildLimitations(backendKind, capabilities, options) {
    const limitations = [];
    const locatorKinds = Array.isArray(capabilities?.locators) ? capabilities.locators : [];
    if (backendKind === "profile") {
        if (options?.runtimeReady === false)
            limitations.push("native-runtime-status-unavailable");
        if (!capabilities?.isolatedContexts)
            limitations.push("native-isolated-contexts-require-incognito-access");
        if (!capabilities?.trace)
            limitations.push("native-trace-requires-debugger-permission");
        if (!capabilities?.har)
            limitations.push("native-har-requires-debugger-permission");
        if (!capabilities?.video)
            limitations.push("native-video-requires-local-ffmpeg");
    }
    else {
        if (!locatorKinds.includes("text") || !locatorKinds.includes("label") || !locatorKinds.includes("role") || !locatorKinds.includes("frame")) {
            limitations.push("advanced-locator-dsl-is-profile-only");
        }
        if (!capabilities?.har)
            limitations.push("har-artifacts-are-not-produced-on-agent-backend");
        if (!capabilities?.video)
            limitations.push("video-artifacts-are-not-produced-on-agent-backend");
        limitations.push("tab-claims-are-profile-only");
        limitations.push("real-profile-download-and-session-behavior-lives-on-profile-backend");
    }
    return limitations;
}
function generateContextId(prefix = "ctx") {
    return `${safeIdPart(prefix, "ctx")}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
async function performContextList() {
    if (!useAgentBackend()) {
        const state = await syncNativeContextHosts();
        return {
            backend: backendPreferenceLabel("extension"),
            activeContextId: state.activeContextId,
            contexts: describeNativeContexts(state),
        };
    }
    const state = getCurrentAgentContextState();
    return {
        backend: "agent-browser",
        activeContextId: state.activeContextId,
        contexts: describeContexts(state),
    };
}
async function performContextCreate({ contextId, label, activate = true, }) {
    if (!useAgentBackend()) {
        const existingState = await syncNativeContextHosts();
        const existingIsolated = existingState.contexts.find((entry) => entry.id !== DEFAULT_AGENT_CONTEXT_ID && entry.isolated);
        const resolvedId = normalizeContextIdInput(contextId) || existingIsolated?.id || DEFAULT_NATIVE_ISOLATED_CONTEXT_ID;
        if (existingIsolated && existingIsolated.id !== resolvedId) {
            throw new Error("Native backend supports only one isolated incognito context at a time.");
        }
        const defaultRoute = await getNativeRoute(DEFAULT_AGENT_CONTEXT_ID, { allowLaunch: true });
        const regularStatus = await brokerRequest("status", {}, defaultRoute);
        const defaultRecord = existingState.contexts.find((entry) => entry.id === DEFAULT_AGENT_CONTEXT_ID) || null;
        const regularHost = selectRegularHost(regularStatus, {
            hostId: defaultRoute.preferredHostId || regularStatus?.session?.hostId || envValue("HOST_ID")?.trim() || null,
            profileId: defaultRecord?.profileId || null,
        }).host;
        const regularHosts = Array.isArray(regularStatus?.hosts) ? regularStatus.hosts : [];
        if (!regularHost?.hostId) {
            throw new Error("Could not resolve a connected Chrome host for native context creation.");
        }
        let state = existingState;
        const regularProfileId = getHostProfileId(regularHost);
        const knownIncognitoHostIds = new Set(regularHosts.filter((host) => host?.metadata?.incognito === true).map((host) => host?.hostId).filter(Boolean));
        let incognitoHost = findHostForContext(regularHosts, {
            incognito: true,
            profileId: regularProfileId,
        });
        const contextSession = getNativeContextSession(resolvedId);
        if (!incognitoHost) {
            await brokerRequest("tool", {
                tool: "open_tab",
                args: { active: false, incognito: true },
            }, {
                sessionId: contextSession,
                preferredHostId: regularHost.hostId,
            });
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                await sleep(250);
                const polled = await brokerRequest("status", {}, defaultRoute);
                const hosts = Array.isArray(polled?.hosts) ? polled.hosts : [];
                incognitoHost = findHostForContext(hosts, {
                    incognito: true,
                    profileId: regularProfileId,
                });
                if (!incognitoHost) {
                    incognitoHost =
                        hosts.find((host) => host?.metadata?.incognito === true && host?.hostId && !knownIncognitoHostIds.has(host.hostId)) || null;
                }
                if (incognitoHost?.hostId)
                    break;
            }
        }
        if (!incognitoHost?.hostId) {
            throw new Error("Incognito host did not come online. Enable 'Allow in Incognito' for the extension and try again.");
        }
        const record = upsertNativeContextRecord(resolvedId, {
            label,
            hostId: incognitoHost.hostId,
            profileId: getHostProfileId(incognitoHost) || regularProfileId,
            incognito: true,
            isolated: true,
        });
        if (activate !== false) {
            setActiveNativeContext(record.id);
        }
        state = getCurrentNativeContextState();
        return {
            created: !existingIsolated,
            contextId: record.id,
            active: state.activeContextId === record.id,
            nativeSession: record.nativeSession,
            hostId: record.hostId || null,
            contexts: describeNativeContexts(state),
        };
    }
    const resolvedId = normalizeContextIdInput(contextId) || generateContextId("ctx");
    const record = ensureAgentContextRecord(resolvedId, label);
    if (activate !== false) {
        setActiveAgentContext(record.id);
    }
    getAgentBackendForContext(record.id, { createIfMissing: true });
    const state = getCurrentAgentContextState();
    return {
        created: true,
        contextId: record.id,
        active: state.activeContextId === record.id,
        agentSession: record.agentSession,
        contexts: describeContexts(state),
    };
}
async function performContextUse({ contextId }) {
    if (!useAgentBackend()) {
        const resolvedId = normalizeContextIdInput(contextId);
        if (!resolvedId)
            throw new Error("contextId is required");
        const record = setActiveNativeContext(resolvedId);
        const state = await syncNativeContextHosts();
        return {
            switched: true,
            contextId: record.id,
            nativeSession: record.nativeSession,
            hostId: record.hostId || null,
            contexts: describeNativeContexts(state),
        };
    }
    const resolvedId = normalizeContextIdInput(contextId);
    if (!resolvedId)
        throw new Error("contextId is required");
    const record = setActiveAgentContext(resolvedId);
    getAgentBackendForContext(record.id, { createIfMissing: true });
    const state = getCurrentAgentContextState();
    return {
        switched: true,
        contextId: record.id,
        agentSession: record.agentSession,
        contexts: describeContexts(state),
    };
}
async function performContextDispose({ contextId }) {
    if (!useAgentBackend()) {
        const state = getCurrentNativeContextState();
        const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId;
        if (!resolvedId)
            throw new Error("contextId is required");
        if (resolvedId === DEFAULT_AGENT_CONTEXT_ID) {
            throw new Error("The default native context cannot be disposed.");
        }
        const record = state.contexts.find((entry) => entry.id === resolvedId);
        if (!record)
            throw new Error(`Unknown context: ${resolvedId}`);
        for (const recorder of Array.from(nativeVideoRecorders.values())) {
            if (recorder.sessionId === record.nativeSession) {
                recorder.stopRequested = true;
            }
        }
        const sessionStatus = await brokerRequest("status", {}, {
            sessionId: record.nativeSession,
            preferredHostId: record.hostId || null,
        }).catch(() => null);
        const claimedTabIds = Array.isArray(sessionStatus?.session?.claimedTabIds)
            ? sessionStatus.session.claimedTabIds.filter((value) => Number.isFinite(value))
            : [];
        for (const tabId of claimedTabIds) {
            await brokerRequest("tool", { tool: "close_tab", args: { tabId } }, { sessionId: record.nativeSession, preferredHostId: record.hostId || null }).catch(() => { });
        }
        const nextState = saveNativeContextState({
            activeContextId: state.activeContextId === resolvedId ? DEFAULT_AGENT_CONTEXT_ID : state.activeContextId,
            contexts: state.contexts.filter((entry) => entry.id !== resolvedId),
        });
        return {
            disposed: true,
            contextId: resolvedId,
            activeContextId: nextState.activeContextId,
            contexts: describeNativeContexts(nextState),
        };
    }
    const state = getCurrentAgentContextState();
    const resolvedId = normalizeContextIdInput(contextId) || state.activeContextId;
    const nextState = await disposeAgentContext(resolvedId);
    return {
        disposed: true,
        contextId: resolvedId,
        activeContextId: nextState.activeContextId,
        contexts: describeContexts(nextState),
    };
}
function buildBrowserExtractExpression() {
    return `(element, args) => {
    const options = args || {};
    const selector = typeof options.selector === "string" ? options.selector : "";
    const selectorSpecified = !!selector;
    const mode = typeof options.mode === "string" && options.mode ? options.mode : "auto";
    const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(200, Number(options.limit))) : 25;
    const textLimit = Number.isFinite(options.textLimit) ? Math.max(50, Math.min(20000, Number(options.textLimit))) : 4000;
    const visibleOnly = options.visibleOnly !== false;
    const clip = (value) => String(value || "").replace(/\\s+/g, " ").trim().slice(0, textLimit);
    const normalizeLabel = (value) => clip(value).replace(/[：:]\\s*$/, "");
    const isVisible = (node) => {
      if (!node || !(node instanceof Element)) return true;
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") === 0) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const includeNode = (node) => !visibleOnly || isVisible(node);
    const uniqueBy = (items, keyFn) => {
      const seen = new Set();
      const out = [];
      for (const item of items) {
        const key = keyFn(item);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
      return out;
    };
    let selectorError = "";
    const roots = (() => {
      if (selector) {
        try {
          return Array.from(document.querySelectorAll(selector));
        } catch (error) {
          selectorError = error instanceof Error ? error.message : String(error);
          return [];
        }
      }
      if (element) return [element];
      return [document];
    })();
    const selectorMatched = !selectorSpecified || roots.length > 0;
    const effectiveRoots = selectorMatched ? roots : [];
    const warnings = [];
    if (selectorError) warnings.push("Invalid selector: " + selectorError);
    else if (selectorSpecified && !selectorMatched) warnings.push("No elements matched selector: " + selector);
    const queryAll = (root, value) => {
      if (!root || typeof root.querySelectorAll !== "function") return [];
      try {
        return Array.from(root.querySelectorAll(value));
      } catch {
        return [];
      }
    };
    const queryIncludingSelf = (root, value) => {
      const nested = queryAll(root, value);
      if (root && root instanceof Element) {
        try {
          if (root.matches(value)) {
            return [root, ...nested];
          }
        } catch {}
      }
      return nested;
    };
    const textOf = (node) => clip(node && ("innerText" in node ? node.innerText : node.textContent));
    const valueFromFollowingNodes = (node) => {
      const parts = [];
      let cursor = node ? node.nextSibling : null;
      while (cursor) {
        if (cursor.nodeType === Node.TEXT_NODE) {
          const text = clip(cursor.textContent || "");
          if (text) parts.push(text);
        } else if (cursor.nodeType === Node.ELEMENT_NODE) {
          const text = textOf(cursor);
          if (text) parts.push(text);
        }
        cursor = cursor.nextSibling;
      }
      return clip(parts.join(" "));
    };
    const attrs = Array.isArray(options.attributes) ? options.attributes.filter((name) => typeof name === "string" && name) : [];
    const applyAttrs = (node) => {
      if (!attrs.length || !node || !(node instanceof Element)) return undefined;
      const values = {};
      for (const name of attrs) {
        const value = node.getAttribute(name);
        if (value != null) values[name] = value;
      }
      return Object.keys(values).length ? values : undefined;
    };
    const extractDetailPairsFromRoots = (rootList) => {
      const pairs = [];
      const seen = new Set();
      const addPair = (labelRaw, valueRaw, source, node) => {
        const label = normalizeLabel(labelRaw);
        const value = clip(valueRaw);
        if (!label || !value || label === value) return;
        const dedupeKey = label + "|" + value;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        pairs.push({
          label,
          key: label,
          value,
          source,
          attributes: applyAttrs(node),
        });
      };
      for (const root of rootList) {
        for (const dt of queryIncludingSelf(root, "dt").filter(includeNode)) {
          let dd = dt.nextElementSibling;
          while (dd && dd.tagName !== "DD") dd = dd.nextElementSibling;
          addPair(textOf(dt), dd ? textOf(dd) : "", "dl", dt.parentElement || dt);
        }
        for (const row of queryIncludingSelf(root, "tr").filter(includeNode)) {
          const header = row.querySelector("th");
          const cell = row.querySelector("td");
          if (header && cell) addPair(textOf(header), textOf(cell), "table", row);
        }
        const labelNodes = uniqueBy(
          queryIncludingSelf(root, "label,dt,th,.label,.title,[data-label],[data-key],div,strong,b"),
          (node) => node
        );
        for (const labelNode of labelNodes) {
          if (!includeNode(labelNode)) continue;
          const explicitLabel = labelNode.getAttribute && (labelNode.getAttribute("data-label") || labelNode.getAttribute("data-key"));
          const label = normalizeLabel(explicitLabel || textOf(labelNode));
          if (!label || label.length > 80) continue;
          let value = valueFromFollowingNodes(labelNode);
          if (!value) {
            const next = labelNode.nextElementSibling;
            value = next ? textOf(next) : "";
          }
          if (!value && labelNode.parentElement) {
            const parent = labelNode.parentElement;
            const parentText = textOf(parent);
            const childCount = Array.from(parent.children || []).filter((child) => includeNode(child)).length;
            if (parentText.startsWith(label) && parentText !== label && childCount <= 2) {
              value = clip(parentText.slice(label.length));
            }
          }
          addPair(label, value, "label", labelNode.parentElement || labelNode);
        }
      }
      return pairs.slice(0, limit);
    };
    const buildFieldMap = (pairs) => {
      const fieldMap = {};
      for (const pair of pairs) {
        if (!pair || !pair.label || pair.value == null) continue;
        if (!(pair.label in fieldMap)) fieldMap[pair.label] = pair.value;
      }
      return fieldMap;
    };
    const links = uniqueBy(
      effectiveRoots.flatMap((root) =>
        queryIncludingSelf(root, "a[href]")
          .filter(includeNode)
          .map((node) => ({
            text: clip(node.innerText || node.textContent || node.getAttribute("aria-label") || ""),
            href: node.href || node.getAttribute("href") || "",
            title: clip(node.getAttribute("title") || ""),
            target: node.getAttribute("target") || "",
            rel: node.getAttribute("rel") || "",
            attributes: applyAttrs(node),
          }))
      ),
      (item) => item.href + "|" + item.text
    ).slice(0, limit);
    const headings = effectiveRoots
      .flatMap((root) =>
        queryIncludingSelf(root, "h1,h2,h3,h4,h5,h6")
          .filter(includeNode)
          .map((node) => ({
            level: Number(String(node.tagName || "H0").replace(/^H/i, "")) || 0,
            text: textOf(node),
            id: node.id || "",
            attributes: applyAttrs(node),
          }))
      )
      .slice(0, limit);
    const forms = effectiveRoots
      .flatMap((root) =>
        queryIncludingSelf(root, "input,select,textarea,button")
          .filter(includeNode)
          .map((node) => {
            const tag = String(node.tagName || "").toLowerCase();
            const type = clip(node.getAttribute && node.getAttribute("type")) || tag;
            const labelNode = node.id ? document.querySelector('label[for="' + CSS.escape(node.id) + '"]') : null;
            return {
              tag,
              type,
              name: node.getAttribute && node.getAttribute("name") || "",
              id: node.id || "",
              label: clip(labelNode ? labelNode.textContent : node.getAttribute && node.getAttribute("aria-label")),
              placeholder: clip(node.getAttribute && node.getAttribute("placeholder")),
              value: tag === "input" || tag === "textarea" || tag === "select" ? String(node.value ?? "") : textOf(node),
              checked: "checked" in node ? !!node.checked : undefined,
              disabled: "disabled" in node ? !!node.disabled : undefined,
              attributes: applyAttrs(node),
            };
          })
      )
      .slice(0, limit);
    const tables = effectiveRoots
      .flatMap((root) =>
        queryIncludingSelf(root, "table")
          .filter(includeNode)
          .map((table) => {
            const rows = Array.from(table.querySelectorAll("tr")).slice(0, limit);
            return {
              headers: Array.from(table.querySelectorAll("th")).slice(0, limit).map((cell) => textOf(cell)),
              rows: rows.map((row) => Array.from(row.querySelectorAll("th,td")).slice(0, limit).map((cell) => textOf(cell))),
              attributes: applyAttrs(table),
            };
          })
      )
      .slice(0, limit);
    const collectCardRoots = () => {
      return selector
        ? effectiveRoots
        : uniqueBy(
            effectiveRoots.flatMap((root) =>
              queryAll(root, "article,[data-card],[data-testid*='card'],.card,li")
                .filter(includeNode)
                .slice(0, limit * 2)
            ),
            (node) => node.outerHTML.slice(0, 120)
          );
    };
    const cardRoots = collectCardRoots();
    const cards = cardRoots.slice(0, limit).map((node) => ({
      text: textOf(node),
      links: queryAll(node, "a[href]").slice(0, 5).map((link) => ({ text: clip(link.textContent || ""), href: link.href || link.getAttribute("href") || "" })),
      headings: queryAll(node, "h1,h2,h3,h4,h5,h6,strong,b").slice(0, 3).map((child) => textOf(child)),
      attributes: applyAttrs(node),
    }));
    const detailFields = extractDetailPairsFromRoots(effectiveRoots);
    const detailFieldMap = buildFieldMap(detailFields);
    const listItems = cardRoots.slice(0, limit).map((node) => {
      const itemLinks = queryAll(node, "a[href]")
        .filter(includeNode)
        .slice(0, 5)
        .map((link) => ({
          text: clip(link.textContent || link.getAttribute("aria-label") || ""),
          href: link.href || link.getAttribute("href") || "",
        }));
      const itemHeadings = queryAll(node, "h1,h2,h3,h4,h5,h6,strong,b")
        .filter(includeNode)
        .slice(0, 3)
        .map((child) => textOf(child));
      const directChildren = Array.from(node.children || [])
        .filter(includeNode)
        .map((child) => textOf(child))
        .filter(Boolean);
      const itemFields = extractDetailPairsFromRoots([node]);
      const itemFieldMap = buildFieldMap(itemFields);
      const title = itemHeadings[0] || (itemLinks[0] && itemLinks[0].text) || directChildren[0] || textOf(node);
      const meta = uniqueBy(
        directChildren.filter((text) => text && text !== title && !itemLinks.some((link) => link.text === text)),
        (text) => text
      ).slice(0, 4);
      return {
        title,
        text: textOf(node),
        primaryLink: itemLinks[0] || null,
        links: itemLinks,
        headings: itemHeadings,
        meta,
        fieldMap: Object.keys(itemFieldMap).length ? itemFieldMap : undefined,
        fields: itemFields.length ? itemFields : undefined,
        attributes: applyAttrs(node),
      };
    });
    const jsonld = queryAll(document, 'script[type="application/ld+json"]')
      .slice(0, limit)
      .map((node) => {
        try {
          return JSON.parse(node.textContent || "null");
        } catch {
          return { raw: clip(node.textContent || "") };
        }
      });
    const page = {
      title: document.title || "",
      url: location.href,
      text: clip(document.body ? (document.body.innerText || document.body.textContent || "") : ""),
    };
    const withMeta = (payload) => ({
      ...payload,
      page,
      selectorMatched,
      selectorCount: roots.length,
      warnings,
    });
    if (mode === "text") {
      const target = effectiveRoots[0] || null;
      return withMeta({ mode, value: target ? textOf(target) : "" });
    }
    if (mode === "links") return withMeta({ mode, items: links, count: links.length });
    if (mode === "headings") return withMeta({ mode, items: headings, count: headings.length });
    if (mode === "forms") return withMeta({ mode, items: forms, count: forms.length });
    if (mode === "tables") return withMeta({ mode, items: tables, count: tables.length });
    if (mode === "cards") return withMeta({ mode, items: cards, count: cards.length });
    if (mode === "list_items") return withMeta({ mode, items: listItems, count: listItems.length });
    if (mode === "detail_fields" || mode === "pairs") return withMeta({ mode, items: detailFields, count: detailFields.length, fieldMap: detailFieldMap });
    if (mode === "jsonld") return withMeta({ mode, items: jsonld, count: jsonld.length });
    return withMeta({
      mode: "auto",
      headings: headings.slice(0, Math.min(limit, 10)),
      links: links.slice(0, Math.min(limit, 10)),
      forms: forms.slice(0, Math.min(limit, 10)),
      tables: tables.slice(0, Math.min(limit, 5)),
      cards: cards.slice(0, Math.min(limit, 10)),
      listItems: listItems.slice(0, Math.min(limit, 10)),
      detailFields: detailFields.slice(0, Math.min(limit, 20)),
      jsonld: jsonld.slice(0, Math.min(limit, 5)),
    });
  }`;
}
function parseExtractSchemaInput(raw) {
    if (raw == null)
        return null;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed)
            return null;
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object") {
            throw new Error("browser_extract schema must parse to an object");
        }
        return parsed;
    }
    if (typeof raw === "object")
        return raw;
    throw new Error("browser_extract schema must be an object or JSON string");
}
function resolveExtractSource(data, sourcePath) {
    const path = typeof sourcePath === "string" ? sourcePath.trim() : "";
    if (!path)
        return data;
    return path.split(".").filter(Boolean).reduce((acc, key) => (acc == null ? undefined : acc[key]), data);
}
function pickExtractCollection(data) {
    if (Array.isArray(data))
        return data;
    if (Array.isArray(data?.items))
        return data.items;
    for (const key of ["links", "forms", "cards", "listItems", "detailFields", "tables", "headings", "jsonld", "rows"]) {
        if (Array.isArray(data?.[key]))
            return data[key];
    }
    return [];
}
function coerceExtractPrimitive(value, type) {
    if (!type)
        return value;
    if (type === "string") {
        if (value == null)
            return "";
        return typeof value === "string" ? value : String(value);
    }
    if (type === "number" || type === "integer") {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    if (type === "boolean") {
        return !!value;
    }
    return value;
}
function projectExtractValue(data, schema, warnings, path = "root") {
    const sourceData = resolveExtractSource(data, typeof schema?.["x-source"] === "string" ? schema["x-source"] : "");
    const type = typeof schema?.type === "string" ? schema.type : undefined;
    if (type === "array" || schema?.items) {
        const items = pickExtractCollection(sourceData);
        return items
            .map((item, index) => projectExtractValue(item, schema.items || {}, warnings, `${path}[${index}]`))
            .filter((item) => item !== undefined);
    }
    if (type === "object" || schema?.properties) {
        const out = {};
        const properties = schema?.properties && typeof schema.properties === "object" ? schema.properties : {};
        const required = Array.isArray(schema?.required) ? schema.required : [];
        for (const [key, childSchemaRaw] of Object.entries(properties)) {
            const childSchema = childSchemaRaw && typeof childSchemaRaw === "object" ? childSchemaRaw : {};
            const childInput = typeof childSchema["x-source"] === "string" && childSchema["x-source"].trim()
                ? sourceData
                : sourceData?.[key];
            const projected = projectExtractValue(childInput, childSchema, warnings, `${path}.${key}`);
            if (projected !== undefined) {
                out[key] = projected;
            }
            else if (required.includes(key)) {
                warnings.push(`Missing required schema field: ${path}.${key}`);
            }
        }
        return out;
    }
    if (sourceData === undefined) {
        if (schema && schema["x-source"]) {
            warnings.push(`Schema source not found: ${path} <- ${schema["x-source"]}`);
        }
        return undefined;
    }
    return coerceExtractPrimitive(sourceData, type);
}
function applyExtractSchema(rawPayload, rawSchema) {
    const schema = parseExtractSchemaInput(rawSchema);
    if (!schema)
        return rawPayload;
    const payload = cloneJsonSafe(rawPayload);
    const warnings = Array.isArray(payload?.warnings) ? [...payload.warnings] : [];
    const projected = projectExtractValue(payload, schema, warnings);
    const base = {
        mode: "schema",
        sourceMode: payload?.mode || "auto",
        schema,
        page: payload?.page,
        warnings,
        selectorMatched: payload?.selectorMatched,
        selectorCount: payload?.selectorCount,
    };
    if (Array.isArray(projected)) {
        return { ...base, items: projected, count: projected.length };
    }
    if (projected && typeof projected === "object") {
        return { ...base, object: projected };
    }
    return { ...base, value: projected };
}
async function runBrowserExtract(args, requestOptions) {
    const resolvedSelector = normalizeSelectorInput(args.selector, args.locator);
    const rawSchema = args.schema;
    const data = await toolRequest("evaluate", {
        expression: buildBrowserExtractExpression(),
        selector: resolvedSelector,
        tabId: args.tabId,
        contextId: args.contextId,
        args: {
            selector: resolvedSelector,
            mode: typeof args.mode === "string" ? args.mode : "auto",
            limit: Number.isFinite(args.limit) ? args.limit : undefined,
            textLimit: Number.isFinite(args.textLimit) ? args.textLimit : undefined,
            visibleOnly: typeof args.visibleOnly === "boolean" ? args.visibleOnly : true,
            attributes: Array.isArray(args.attributes) ? args.attributes : undefined,
        },
    }, requestOptions);
    return applyExtractSchema(unwrapToolContent(data), rawSchema);
}
function getTaskDirectory() {
    const dir = join(TASKS_DIR, safeIdPart(sessionId, "session"));
    mkdirSync(dir, { recursive: true });
    return dir;
}
function getTaskPath(taskId) {
    return join(getTaskDirectory(), `${safeIdPart(taskId, "task")}.json`);
}
function saveTaskRecord(record) {
    const next = { ...record, updatedAt: nowIso() };
    writeFileSync(getTaskPath(record.taskId), JSON.stringify(next, null, 2), "utf8");
    return next;
}
function loadTaskRecord(taskId) {
    const path = getTaskPath(taskId);
    if (!existsSync(path))
        return null;
    try {
        return JSON.parse(readFileSync(path, "utf8"));
    }
    catch {
        return null;
    }
}
function createTaskRecord({ taskId, mode, goal, contextId, stopOnError, steps, constraints, maxSteps, memory, }) {
    const timestamp = nowIso();
    return {
        taskId,
        mode,
        goal,
        contextId,
        createdAt: timestamp,
        updatedAt: timestamp,
        status: "pending",
        stopOnError,
        handoffRequired: false,
        constraints: cloneJsonSafe(constraints) || undefined,
        maxSteps: Number.isFinite(maxSteps) ? Math.max(1, Number(maxSteps)) : undefined,
        plan: steps,
        steps: steps.map((step, index) => ({
            index,
            tool: step.tool,
            label: step.label,
            status: "pending",
            captureAs: step.captureAs,
        })),
        outputs: {},
        memory: cloneJsonSafe(memory) || {},
        checkpoints: [],
        artifacts: [],
        currentStep: null,
        lastError: undefined,
        suggestedActions: [],
    };
}
function appendTaskSteps(record, steps) {
    if (!Array.isArray(steps) || !steps.length)
        return record;
    const startIndex = Array.isArray(record.plan) ? record.plan.length : 0;
    if (!Array.isArray(record.plan))
        record.plan = [];
    if (!Array.isArray(record.steps))
        record.steps = [];
    for (let offset = 0; offset < steps.length; offset++) {
        const step = steps[offset];
        const index = startIndex + offset;
        record.plan.push(step);
        record.steps.push({
            index,
            tool: step.tool,
            label: step.label,
            status: "pending",
            captureAs: step.captureAs,
        });
    }
    return record;
}
function createTaskCheckpoint(record, stepRecord, status) {
    return {
        index: stepRecord.index,
        tool: stepRecord.tool,
        label: stepRecord.label,
        status,
        at: nowIso(),
        outputsSnapshot: cloneJsonSafe(record.outputs) || {},
        error: status === "failed" ? stepRecord.error : undefined,
    };
}
function inferTaskArtifacts(toolName, result) {
    if (result == null)
        return [];
    const createdAt = nowIso();
    const tool = toolName.startsWith("browser_") || toolName.startsWith("rpa_") ? toolName : `browser_${toolName}`;
    const artifacts = [];
    const push = (kind, value) => {
        artifacts.push({ kind, createdAt, tool, ...value });
    };
    if (tool === "browser_download") {
        const item = result?.item && typeof result.item === "object" ? result.item : null;
        if (item?.filename || result?.filename) {
            push("download", {
                filename: item?.filename || result?.filename,
                path: item?.filename || result?.path,
                value: cloneJsonSafe(result),
            });
        }
    }
    if (tool === "browser_screenshot") {
        if (typeof result === "string" && result.startsWith("data:image/")) {
            push("screenshot", { value: "<data-url>" });
        }
        else if (result?.path || result?.filePath) {
            push("screenshot", { path: result.path || result.filePath, value: cloneJsonSafe(result) });
        }
    }
    if (tool === "browser_trace_stop" && (result?.path || typeof result === "string")) {
        push("trace", { path: result?.path || result });
    }
    if (tool === "browser_har_stop" && (result?.path || typeof result === "string")) {
        push("har", { path: result?.path || result });
    }
    if (tool === "browser_video_stop" && (result?.path || typeof result === "string")) {
        push("video", { path: result?.path || result });
    }
    if (tool === "rpa_download" && (result?.path || result?.data?.path || result?.data?.item?.filename)) {
        push("download", {
            filename: result?.data?.item?.filename || undefined,
            path: result?.path || result?.data?.path || result?.data?.item?.filename,
            value: cloneJsonSafe(result),
        });
    }
    if (tool === "rpa_save_output" && (result?.path || result?.data?.path)) {
        push("other", {
            path: result?.path || result?.data?.path,
            value: cloneJsonSafe(result),
        });
    }
    return artifacts;
}
function getArtifactDirectoryForSession(sessionValue) {
    const dir = join(ARTIFACTS_DIR, safeIdPart(sessionValue, "session"));
    mkdirSync(dir, { recursive: true });
    return dir;
}
function resolveArtifactPath(inputPath, sessionValue, prefix, ext) {
    const raw = typeof inputPath === "string" ? inputPath.trim() : "";
    if (raw)
        return isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
    const dir = getArtifactDirectoryForSession(sessionValue);
    return join(dir, `${safeIdPart(prefix, "artifact")}-${Date.now().toString(36)}.${ext}`);
}
function writeArtifactJson(path, value) {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    writeFileSync(path, text, "utf8");
    return { path, sizeBytes: Buffer.byteLength(text, "utf8") };
}
function writeDataUrlArtifact(filePath, dataUrl) {
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(typeof dataUrl === "string" ? dataUrl : "");
    if (!match) {
        throw new Error("Expected a base64 data URL");
    }
    const mimeType = match[1];
    const format = mimeType.split("/")[1] || "bin";
    const buffer = Buffer.from(match[2], "base64");
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, buffer);
    return {
        path: filePath,
        sizeBytes: buffer.byteLength,
        mimeType,
        format,
    };
}
async function resolveNativeTabId(route, explicitTabId) {
    if (Number.isFinite(explicitTabId))
        return Number(explicitTabId);
    const status = await brokerRequest("status", {}, route);
    const existingTabId = status?.session?.defaultTabId;
    if (Number.isFinite(existingTabId))
        return Number(existingTabId);
    const opened = await toolRequest("open_tab", { active: false }, route);
    const openedTabId = opened?.tabId ?? opened?.content?.tabId;
    if (!Number.isFinite(openedTabId)) {
        throw new Error("Could not resolve a tab for native video capture");
    }
    return Number(openedTabId);
}
function getNativeVideoRecorderKey(sessionValue, tabId) {
    return `${sessionValue}:${tabId}`;
}
async function writeNativeScreenshotFrame(recorder) {
    const raw = await toolRequest("screenshot", { tabId: recorder.tabId }, {
        contextId: recorder.contextId,
        sessionId: recorder.sessionId,
        preferredHostId: recorder.preferredHostId,
    });
    const dataUrl = unwrapToolContent(raw);
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) {
        throw new Error("Native video capture expected a PNG data URL from browser_screenshot");
    }
    const framePath = join(recorder.framesDir, `frame-${String(recorder.frameCount + 1).padStart(6, "0")}.png`);
    writeFileSync(framePath, Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"));
    recorder.frameCount += 1;
    recorder.frameCapturedAtMs.push(Date.now());
}
async function startNativeVideoRecorder(route, tabId) {
    const ffmpegPath = getFfmpegPath();
    if (!ffmpegPath) {
        throw new Error(`ffmpeg is required for native video capture. Install ffmpeg or set ${envName("FFMPEG")}.`);
    }
    const resolvedTabId = await resolveNativeTabId(route, tabId);
    const key = getNativeVideoRecorderKey(route.sessionId, resolvedTabId);
    if (nativeVideoRecorders.has(key)) {
        throw new Error(`Video capture is already active for tab ${resolvedTabId}`);
    }
    const framesDir = join(getArtifactDirectoryForSession(route.sessionId), `${safeIdPart(route.contextId, "context")}-video-${Date.now().toString(36)}`);
    mkdirSync(framesDir, { recursive: true });
    const recorder = {
        key,
        contextId: route.contextId,
        sessionId: route.sessionId,
        preferredHostId: route.preferredHostId,
        tabId: resolvedTabId,
        framesDir,
        fps: Math.max(0.5, Number((1000 / NATIVE_VIDEO_CAPTURE_INTERVAL_MS).toFixed(3))),
        captureIntervalMs: NATIVE_VIDEO_CAPTURE_INTERVAL_MS,
        frameCount: 0,
        frameCapturedAtMs: [],
        startedAt: nowIso(),
        stopRequested: false,
        loop: Promise.resolve(),
    };
    recorder.loop = (async () => {
        await writeNativeScreenshotFrame(recorder);
        while (!recorder.stopRequested) {
            await sleep(recorder.captureIntervalMs);
            if (recorder.stopRequested)
                break;
            await writeNativeScreenshotFrame(recorder);
        }
    })().catch((error) => {
        recorder.lastError = error instanceof Error ? error.message : String(error);
    });
    nativeVideoRecorders.set(key, recorder);
    return {
        started: true,
        tabId: resolvedTabId,
        fps: recorder.fps,
        startedAt: recorder.startedAt,
    };
}
async function stopNativeVideoRecorder(route, args) {
    const candidates = Array.from(nativeVideoRecorders.values()).filter((entry) => entry.sessionId === route.sessionId);
    const recorder = Number.isFinite(args.tabId)
        ? nativeVideoRecorders.get(getNativeVideoRecorderKey(route.sessionId, Number(args.tabId))) || null
        : candidates[0] || null;
    if (!recorder) {
        throw new Error("Video capture is not active for this native context");
    }
    recorder.stopRequested = true;
    const stopRequestedAtMs = Date.now();
    await recorder.loop;
    nativeVideoRecorders.delete(recorder.key);
    if (recorder.lastError) {
        rmSync(recorder.framesDir, { recursive: true, force: true });
        throw new Error(`Native video capture failed: ${recorder.lastError}`);
    }
    if (recorder.frameCount < 1) {
        rmSync(recorder.framesDir, { recursive: true, force: true });
        throw new Error("Native video capture did not record any frames");
    }
    if (recorder.frameCapturedAtMs.length >= 1) {
        const firstFrameAtMs = recorder.frameCapturedAtMs[0];
        const lastFrameAtMs = recorder.frameCapturedAtMs[recorder.frameCapturedAtMs.length - 1];
        const clipEndAtMs = Math.max(stopRequestedAtMs, lastFrameAtMs);
        const durationMs = clipEndAtMs - firstFrameAtMs;
        if (durationMs > 0) {
            recorder.fps = Math.max(0.5, Number(((recorder.frameCapturedAtMs.length * 1000) / durationMs).toFixed(3)));
        }
    }
    const outputPath = resolveArtifactPath(args.path, recorder.sessionId, "video", "webm");
    const ffmpegPath = getFfmpegPath();
    if (!ffmpegPath) {
        rmSync(recorder.framesDir, { recursive: true, force: true });
        throw new Error(`ffmpeg is required for native video capture. Install ffmpeg or set ${envName("FFMPEG")}.`);
    }
    await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn(ffmpegPath, [
            "-y",
            "-framerate",
            String(recorder.fps),
            "-i",
            join(recorder.framesDir, "frame-%06d.png"),
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-an",
            "-c:v",
            "libvpx-vp9",
            "-pix_fmt",
            "yuv420p",
            outputPath,
        ], { stdio: "ignore" });
        child.on("error", rejectPromise);
        child.on("close", (code) => {
            if (code === 0)
                resolvePromise();
            else
                rejectPromise(new Error(`ffmpeg exited with code ${code}`));
        });
    });
    const sizeBytes = statSync(outputPath).size;
    rmSync(recorder.framesDir, { recursive: true, force: true });
    return {
        path: outputPath,
        format: "webm",
        sizeBytes,
        tabId: recorder.tabId,
        frameCount: recorder.frameCount,
        startedAt: recorder.startedAt,
        endedAt: nowIso(),
    };
}
async function stopAllNativeVideoRecorders() {
    for (const recorder of nativeVideoRecorders.values()) {
        recorder.stopRequested = true;
    }
    await Promise.all(Array.from(nativeVideoRecorders.values()).map((recorder) => recorder.loop.catch(() => { })));
    nativeVideoRecorders.clear();
}
async function executeBrowserTraceStart(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("trace_start", args));
    }
    return unwrapToolContent(await toolRequest("trace_start", args, { contextId: args.contextId }));
}
async function executeBrowserTraceStop(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("trace_stop", args));
    }
    const route = await getNativeRoute(args.contextId, { allowLaunch: true });
    const data = unwrapToolContent(await toolRequest("trace_stop", args, { contextId: route.contextId }));
    const tracePath = resolveArtifactPath(args.path, route.sessionId, "trace", "json");
    const result = writeArtifactJson(tracePath, data?.trace ?? data);
    return {
        ...data,
        path: result.path,
        sizeBytes: result.sizeBytes,
    };
}
async function executeBrowserHarStart(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("har_start", args));
    }
    return unwrapToolContent(await toolRequest("har_start", args, { contextId: args.contextId }));
}
async function executeBrowserHarStop(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("har_stop", args));
    }
    const route = await getNativeRoute(args.contextId, { allowLaunch: true });
    const data = unwrapToolContent(await toolRequest("har_stop", args, { contextId: route.contextId }));
    const harPath = resolveArtifactPath(args.path, route.sessionId, "har", "har");
    const result = writeArtifactJson(harPath, data?.har ?? data);
    return {
        ...data,
        path: result.path,
        sizeBytes: result.sizeBytes,
    };
}
async function executeBrowserVideoStart(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("video_start", args));
    }
    const route = await getNativeRoute(args.contextId, { allowLaunch: true });
    return await startNativeVideoRecorder(route, Number.isFinite(args.tabId) ? Number(args.tabId) : undefined);
}
async function executeBrowserVideoStop(args) {
    if (useAgentBackend()) {
        return unwrapToolContent(await toolRequest("video_stop", args));
    }
    const route = await getNativeRoute(args.contextId, { allowLaunch: true });
    return await stopNativeVideoRecorder(route, {
        tabId: Number.isFinite(args.tabId) ? Number(args.tabId) : undefined,
        path: typeof args.path === "string" ? args.path : undefined,
    });
}
async function runTaskStepTool(toolName, args, options) {
    const normalizedTool = toolName.startsWith("browser_") || toolName.startsWith("rpa_") ? toolName : `browser_${toolName}`;
    const requestOptions = options?.toolRequestOptions;
    const withSelector = (selectorKey = "selector") => {
        const resolvedSelector = normalizeSelectorInput(args.selector, args.locator);
        if (!resolvedSelector)
            throw new Error("selector or locator is required");
        return { ...args, [selectorKey]: resolvedSelector };
    };
    switch (normalizedTool) {
        case "browser_navigate":
            return unwrapToolContent(await toolRequest("navigate", args, requestOptions));
        case "browser_click":
            return unwrapToolContent(await toolRequest("click", withSelector(), requestOptions));
        case "browser_hover":
            return unwrapToolContent(await toolRequest("hover", withSelector(), requestOptions));
        case "browser_type":
            return unwrapToolContent(await toolRequest("type", withSelector(), requestOptions));
        case "browser_press_key":
            return unwrapToolContent(await toolRequest("press_key", args, requestOptions));
        case "browser_select":
            return unwrapToolContent(await toolRequest("select", withSelector(), requestOptions));
        case "browser_check":
            return unwrapToolContent(await toolRequest("check", withSelector(), requestOptions));
        case "browser_uncheck":
            return unwrapToolContent(await toolRequest("uncheck", withSelector(), requestOptions));
        case "browser_focus":
            return unwrapToolContent(await toolRequest("focus", withSelector(), requestOptions));
        case "browser_blur":
            return unwrapToolContent(await toolRequest("blur", withSelector(), requestOptions));
        case "browser_drag": {
            const resolvedSelector = normalizeSelectorInput(args.selector, args.locator);
            const resolvedTargetSelector = normalizeSelectorInput(args.targetSelector, args.targetLocator);
            if (!resolvedSelector)
                throw new Error("selector or locator is required");
            if (!resolvedTargetSelector)
                throw new Error("targetSelector or targetLocator is required");
            return unwrapToolContent(await toolRequest("drag", { ...args, selector: resolvedSelector, targetSelector: resolvedTargetSelector }, requestOptions));
        }
        case "browser_query":
            return unwrapToolContent(await toolRequest("query", { ...args, selector: normalizeSelectorInput(args.selector, args.locator) }, requestOptions));
        case "browser_extract":
            return await runBrowserExtract(args, requestOptions);
        case "browser_download":
            return unwrapToolContent(await toolRequest("download", { ...args, selector: normalizeSelectorInput(args.selector, args.locator) }, requestOptions));
        case "browser_list_downloads":
            return unwrapToolContent(await toolRequest("list_downloads", args, requestOptions));
        case "browser_snapshot":
            return unwrapToolContent(await toolRequest("snapshot", args, requestOptions));
        case "browser_screenshot":
            return unwrapToolContent(await toolRequest("screenshot", args, requestOptions));
        case "browser_wait":
            return unwrapToolContent(await toolRequest("wait", args, requestOptions));
        case "browser_evaluate":
            return unwrapToolContent(await toolRequest("evaluate", { ...args, selector: normalizeSelectorInput(args.selector, args.locator) }, requestOptions));
        case "browser_scroll":
            return unwrapToolContent(await toolRequest("scroll", { ...args, selector: normalizeSelectorInput(args.selector, args.locator) }, requestOptions));
        case "browser_route":
            return unwrapToolContent(await toolRequest("route", args, requestOptions));
        case "browser_console":
            return unwrapToolContent(await toolRequest("console", args, requestOptions));
        case "browser_errors":
            return unwrapToolContent(await toolRequest("errors", args, requestOptions));
        case "browser_context_list":
            return await performContextList();
        case "browser_context_create":
            return await performContextCreate(args);
        case "browser_context_use":
            return await performContextUse(args);
        case "browser_context_dispose":
            return await performContextDispose(args);
        case "browser_trace_start":
            return await executeBrowserTraceStart(args);
        case "browser_trace_stop":
            return await executeBrowserTraceStop(args);
        case "browser_har_start":
            return await executeBrowserHarStart(args);
        case "browser_har_stop":
            return await executeBrowserHarStop(args);
        case "browser_video_start":
            return await executeBrowserVideoStart(args);
        case "browser_video_stop":
            return await executeBrowserVideoStop(args);
        case "rpa_open_list":
            return await executeRpaOpenList(args);
        case "rpa_filter":
            return await executeRpaFilter(args);
        case "rpa_open_detail":
            return await executeRpaOpenDetail(args);
        case "rpa_download":
            return await executeRpaDownload(args);
        case "rpa_extract":
            return await executeRpaExtract(args);
        case "rpa_save_output":
            return await executeRpaSaveOutput(args);
        case "rpa_mark_complete":
            return await executeRpaMarkComplete(args);
        case "rpa_navigate":
            return await executeRpaNavigate(args);
        case "rpa_click":
            return await executeRpaClick(args);
        case "rpa_type":
            return await executeRpaType(args);
        case "rpa_wait_for":
            return await executeRpaWaitFor(args);
        case "rpa_select":
            return await executeRpaSelect(args);
        case "rpa_press_key":
            return await executeRpaPressKey(args);
        case "rpa_evaluate":
            return await executeRpaEvaluate(args);
        case "rpa_screenshot":
            return await executeRpaScreenshot(args);
        case "rpa_scroll":
            return await executeRpaScroll(args);
        case "rpa_check":
            return await executeRpaCheck(args);
        case "rpa_uncheck":
            return await executeRpaUncheck(args);
        case "rpa_hover":
            return await executeRpaHover(args);
        case "rpa_focus":
            return await executeRpaFocus(args);
        case "rpa_set_file_input":
            return await executeRpaSetFileInput(args);
        case "rpa_form_fill_semantic":
            return await executeRpaFormFillSemantic(args);
        case "rpa_form_handle_captcha":
            return await executeRpaFormHandleCaptcha(args);
        case "rpa_form_submit_semantic":
            return await executeRpaFormSubmitSemantic(args);
        case "rpa_form_verify_submission":
            return await executeRpaFormVerifySubmission(args);
        default:
            throw new Error(`Unsupported browser_task step tool: ${normalizedTool}`);
    }
}
async function runBrowserTask({ taskId, mode = "workflow", goal, steps, resume = false, stopOnError = true, contextId, constraints, maxSteps, memory, nativeRoute, }) {
    const resolvedTaskId = safeIdPart(taskId, "") || generateContextId("task");
    const normalizedMode = mode === "agent" ? "agent" : "workflow";
    const normalizedContextId = normalizeContextIdInput(contextId);
    let record = loadTaskRecord(resolvedTaskId);
    if (!record) {
        if (normalizedMode === "workflow" && (!Array.isArray(steps) || !steps.length)) {
            throw new Error("steps is required when creating a new browser_task");
        }
        record = createTaskRecord({
            taskId: resolvedTaskId,
            mode: normalizedMode,
            goal,
            contextId: normalizedContextId,
            stopOnError: stopOnError !== false,
            steps: Array.isArray(steps) ? steps : [],
            constraints,
            maxSteps,
            memory,
        });
        if (normalizedMode === "agent" && (!Array.isArray(steps) || !steps.length)) {
            record.status = "needs_input";
            record.handoffRequired = true;
            record.suggestedActions = goal
                ? [{ tool: "browser_extract", args: { mode: "auto", contextId: normalizedContextId }, reason: "Inspect the current page before planning the next action." }]
                : [];
            return saveTaskRecord(record);
        }
    }
    else if (!resume && Array.isArray(steps) && steps.length) {
        record = createTaskRecord({
            taskId: resolvedTaskId,
            mode: normalizedMode,
            goal: goal ?? record.goal,
            contextId: normalizedContextId || record.contextId,
            stopOnError: stopOnError !== false,
            steps,
            constraints: constraints ?? record.constraints,
            maxSteps: maxSteps ?? record.maxSteps,
            memory: { ...(record.memory || {}), ...(cloneJsonSafe(memory) || {}) },
        });
    }
    if (!record) {
        throw new Error(`Failed to initialize browser_task: ${resolvedTaskId}`);
    }
    if (goal)
        record.goal = goal;
    if (normalizedContextId)
        record.contextId = normalizedContextId;
    if (typeof stopOnError === "boolean")
        record.stopOnError = stopOnError !== false;
    if (constraints && typeof constraints === "object") {
        record.constraints = { ...(record.constraints || {}), ...(cloneJsonSafe(constraints) || {}) };
    }
    if (memory && typeof memory === "object") {
        record.memory = { ...(record.memory || {}), ...(cloneJsonSafe(memory) || {}) };
    }
    if (Number.isFinite(maxSteps)) {
        record.maxSteps = Math.max(1, Number(maxSteps));
    }
    record.mode = normalizedMode;
    if (resume && Array.isArray(steps) && steps.length) {
        appendTaskSteps(record, steps);
    }
    if (!Array.isArray(record.plan))
        record.plan = [];
    if (!Array.isArray(record.steps))
        record.steps = [];
    if (!record.outputs || typeof record.outputs !== "object")
        record.outputs = {};
    if (!record.memory || typeof record.memory !== "object")
        record.memory = {};
    if (!Array.isArray(record.checkpoints))
        record.checkpoints = [];
    if (!Array.isArray(record.artifacts))
        record.artifacts = [];
    if (!record.plan.length) {
        record.status = record.mode === "agent" ? "needs_input" : "completed";
        record.handoffRequired = record.mode === "agent";
        record.currentStep = null;
        if (record.mode === "agent" && !Array.isArray(record.suggestedActions)) {
            record.suggestedActions = goal
                ? [{ tool: "browser_extract", args: { mode: "auto", contextId: record.contextId }, reason: "Inspect the current page before planning the next action." }]
                : [];
        }
        return saveTaskRecord(record);
    }
    record.status = "running";
    record.handoffRequired = false;
    record.currentStep = null;
    record.lastError = undefined;
    record.suggestedActions = [];
    saveTaskRecord(record);
    const effectiveSteps = Array.isArray(record.plan) ? record.plan : [];
    const maxExecutableSteps = Number.isFinite(record.maxSteps)
        ? Math.min(effectiveSteps.length, Math.max(0, Number(record.maxSteps)))
        : effectiveSteps.length;
    for (let index = 0; index < effectiveSteps.length; index++) {
        const planStep = effectiveSteps[index];
        const stepRecord = record.steps[index] || {
            index,
            tool: planStep.tool,
            label: planStep.label,
            status: "pending",
            captureAs: planStep.captureAs,
        };
        record.steps[index] = stepRecord;
        if (resume && stepRecord.status === "completed") {
            continue;
        }
        if (index >= maxExecutableSteps) {
            stepRecord.status = stepRecord.status === "completed" ? stepRecord.status : "skipped";
            if (record.mode === "agent") {
                record.status = "needs_input";
                record.handoffRequired = true;
                record.currentStep = index;
                record.suggestedActions = [
                    {
                        tool: planStep.tool,
                        args: cloneJsonSafe(planStep.args || {}),
                        reason: "Max step budget reached; resume the task to continue.",
                    },
                ];
                return saveTaskRecord(record);
            }
            continue;
        }
        record.currentStep = index;
        stepRecord.status = "running";
        stepRecord.startedAt = nowIso();
        stepRecord.error = undefined;
        saveTaskRecord(record);
        try {
            const result = await runTaskStepTool(planStep.tool, {
                ...(planStep.args || {}),
                contextId: normalizeContextIdInput((planStep.args || {}).contextId) || record.contextId,
            }, {
                toolRequestOptions: {
                    contextId: normalizeContextIdInput((planStep.args || {}).contextId) || record.contextId,
                    hostId: nativeRoute?.hostId || null,
                    profileId: nativeRoute?.profileId || null,
                    allowLaunch: nativeRoute?.allowLaunch !== false,
                },
            });
            stepRecord.status = "completed";
            stepRecord.finishedAt = nowIso();
            stepRecord.result = result;
            if (planStep.captureAs) {
                record.outputs[planStep.captureAs] = result;
            }
            record.memory.lastCompletedStep = {
                index,
                tool: planStep.tool,
                label: planStep.label || null,
                at: stepRecord.finishedAt,
            };
            record.checkpoints.push(createTaskCheckpoint(record, stepRecord, "completed"));
            record.artifacts.push(...inferTaskArtifacts(planStep.tool, result));
            record.currentStep = null;
            saveTaskRecord(record);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            stepRecord.status = "failed";
            stepRecord.finishedAt = nowIso();
            stepRecord.error = message;
            record.lastError = message;
            record.memory.lastFailure = {
                index,
                tool: planStep.tool,
                label: planStep.label || null,
                at: stepRecord.finishedAt,
                error: message,
            };
            record.checkpoints.push(createTaskCheckpoint(record, stepRecord, "failed"));
            if (record.mode === "agent") {
                record.status = "needs_input";
                record.handoffRequired = true;
                record.currentStep = index;
                record.suggestedActions = [
                    {
                        tool: planStep.tool,
                        args: cloneJsonSafe(planStep.args || {}),
                        reason: message,
                    },
                ];
                saveTaskRecord(record);
                if (planStep.continueOnError || record.stopOnError === false) {
                    continue;
                }
                return record;
            }
            record.status = "failed";
            saveTaskRecord(record);
            if (planStep.continueOnError || record.stopOnError === false) {
                continue;
            }
            throw error;
        }
    }
    if (record.status !== "failed" && record.status !== "needs_input") {
        record.status = "completed";
    }
    record.handoffRequired = record.status === "needs_input";
    record.currentStep = record.status === "completed" ? null : record.currentStep ?? null;
    return saveTaskRecord(record);
}
function getRpaRunDirectory(options) {
    const dir = join(RPA_RUNS_DIR, safeIdPart(sessionId, "session"));
    if (options?.create !== false) {
        mkdirSync(dir, { recursive: true });
    }
    return dir;
}
function getRpaRunPath(runId, options) {
    return join(getRpaRunDirectory(options), `${safeIdPart(runId, "run")}.json`);
}
function getRpaRunEventPath(runId, options) {
    return join(getRpaRunDirectory(options), `${safeIdPart(runId, "run")}.events.ndjson`);
}
function appendRpaRunEvent(runId, event) {
    const path = getRpaRunEventPath(runId, { create: true });
    appendFileSync(path, `${JSON.stringify({ at: nowIso(), runId, ...cloneJsonSafe(event) })}\n`, "utf8");
    return path;
}
function getAllRpaRunCandidatePaths(runId) {
    const safeFileName = `${safeIdPart(runId, "run")}.json`;
    if (!existsSync(RPA_RUNS_DIR))
        return [];
    const paths = [];
    for (const sessionDir of readdirSync(RPA_RUNS_DIR)) {
        const candidate = join(RPA_RUNS_DIR, sessionDir, safeFileName);
        if (existsSync(candidate))
            paths.push(candidate);
    }
    return paths;
}
function removeDuplicateRpaRunRecords(runId, keepPath) {
    for (const candidate of getAllRpaRunCandidatePaths(runId)) {
        if (candidate === keepPath)
            continue;
        try {
            rmSync(candidate, { force: true });
        }
        catch {
            // ignore duplicate cleanup failures
        }
    }
}
function getRpaLockDirectory(options) {
    const dir = RPA_LOCKS_DIR;
    if (options?.create !== false) {
        mkdirSync(dir, { recursive: true });
    }
    return dir;
}
function getRpaProfileLockDirectory(profileId, options) {
    return join(getRpaLockDirectory(options), safeIdPart(profileId, "profile"));
}
function getRpaProfileLockPath(profileId, options) {
    return join(getRpaProfileLockDirectory(profileId, options), "lock.json");
}
function readRpaProfileLock(profileId) {
    const path = getRpaProfileLockPath(profileId, { create: false });
    if (!existsSync(path))
        return null;
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8"));
        return parsed && typeof parsed.runId === "string" ? parsed : null;
    }
    catch {
        return null;
    }
}
function writeRpaJson(path, value) {
    const temporary = path + "." + randomUUID() + ".tmp";
    try {
        writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
        renameSync(temporary, path);
    }
    finally {
        rmSync(temporary, { force: true });
    }
}
function cancellationMarker(record) {
    if (!record.profileId || !record.lockId)
        return null;
    return join(getRpaProfileLockDirectory(record.profileId, { create: false }), safeIdPart(record.lockId, "run") + ".cancel");
}
function writeRpaProfileLock(lock) {
    const dir = getRpaProfileLockDirectory(lock.profileId, { create: true });
    const next = { ...lock, updatedAt: nowIso() };
    writeRpaJson(join(dir, "lock.json"), next);
    return next;
}
function removeRpaProfileLock(profileId, options) {
    const current = readRpaProfileLock(profileId);
    if (!current)
        return false;
    const requestedLockId = typeof options?.lockId === "string" && options.lockId.trim() ? options.lockId.trim() : null;
    if (requestedLockId && current.lockId !== requestedLockId) {
        return false;
    }
    rmSync(getRpaProfileLockDirectory(profileId, { create: false }), { recursive: true, force: true });
    return true;
}
function getCurrentUsername() {
    try {
        const username = userInfo().username;
        return typeof username === "string" && username.trim() ? username.trim() : null;
    }
    catch {
        return null;
    }
}
function getRpaRunStartedBy() {
    return {
        sessionId,
        pid: process.pid,
        username: getCurrentUsername(),
    };
}
function findRpaRunRecordAcrossSessions(runId) {
    for (const candidate of getAllRpaRunCandidatePaths(runId)) {
        try {
            const parsed = JSON.parse(readFileSync(candidate, "utf8"));
            if (parsed && parsed.runId === runId) {
                return {
                    record: parsed,
                    path: candidate,
                    storageSessionId: typeof parsed?.storageSessionId === "string" && parsed.storageSessionId.trim()
                        ? parsed.storageSessionId.trim()
                        : basename(dirname(candidate)) || null,
                };
            }
        }
        catch {
            // ignore invalid records
        }
    }
    return null;
}
function isRpaProfileLockStale(lock) {
    if (!lock?.runId)
        return true;
    // During a resume handoff the claimant may exit before it updates lock.json.
    // The reservation contains the new PID from the instant it becomes visible.
    let pid = lock.pid;
    try {
        const resumer = Number(readFileSync(join(getRpaProfileLockDirectory(lock.profileId, { create: false }), "resuming"), "utf8"));
        if (Number.isInteger(resumer) && resumer > 0)
            pid = resumer;
    }
    catch {
        // Most locks have no active resume reservation.
    }
    if (Number.isInteger(pid) && pid > 0) {
        try {
            process.kill(pid, 0);
            return false;
        }
        catch (error) {
            return error?.code === "ESRCH";
        }
    }
    const located = findRpaRunRecordAcrossSessions(lock.runId);
    if (!located?.record)
        return true;
    return isTerminalRpaStatus(located.record.status);
}
function isProcessAlive(pid) {
    if (!Number.isFinite(pid) || Number(pid) <= 0)
        return false;
    try {
        process.kill(Number(pid), 0);
        return true;
    }
    catch {
        return false;
    }
}
function reconcileLoadedRpaRunRecord(record) {
    if (!record)
        return null;
    const marker = cancellationMarker(record);
    if (record.status === "running" && marker && existsSync(marker)) {
        record.cancelRequested = true;
        record.status = "cancel_requested";
    }
    const owningPid = resolvedNumber(record.startedBy?.pid);
    if (record.status === "cancel_requested") {
        const lock = record.profileId ? readRpaProfileLock(record.profileId) : null;
        const lockMissingOrStale = !lock || isRpaProfileLockStale(lock) || lock.runId !== record.runId;
        if (!lockMissingOrStale || isProcessAlive(owningPid))
            return record;
        const reconciled = {
            ...record,
            status: "cancelled",
            currentAction: null,
            finishedAt: record.finishedAt || nowIso(),
            lastError: record.lastError || "RPA run cancelled after stale owner recovery.",
        };
        return saveRecoveredTerminalRpaRunRecord(reconciled, { cleanupTabs: true });
    }
    if (record.status === "pending" && resolvedString(record.scheduledAt) && !isProcessAlive(owningPid)) {
        const reconciled = {
            ...record,
            status: "failed",
            currentAction: null,
            finishedAt: nowIso(),
            lastError: record.lastError || "Scheduled RPA run did not start because the scheduling process exited.",
            failureKind: record.failureKind || "internal",
        };
        return saveRecoveredTerminalRpaRunRecord(reconciled);
    }
    return record;
}
function acquireRpaProfileLock({ runId, profileId, hostId, profileLabel, existingLockId, }) {
    const requestedLockId = typeof existingLockId === "string" && existingLockId.trim() ? existingLockId.trim() : `rpa-lock-${randomUUID()}`;
    const base = {
        lockId: requestedLockId,
        runId,
        profileId,
        hostId: hostId || null,
        profileLabel: profileLabel || null,
        sessionId,
        pid: process.pid,
        createdAt: nowIso(),
        updatedAt: nowIso(),
    };
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            mkdirSync(getRpaProfileLockDirectory(profileId), { recursive: false });
            return writeRpaProfileLock(base);
        }
        catch (error) {
            if (error?.code !== "EEXIST")
                throw error;
        }
        const current = readRpaProfileLock(profileId);
        if (current?.runId === runId && current.lockId === existingLockId && !isRpaProfileLockStale(current) &&
            findRpaRunRecordAcrossSessions(runId)?.record.status === "needs_input") {
            const reservation = join(getRpaProfileLockDirectory(profileId), "resuming");
            const temporary = reservation + "." + randomUUID();
            try {
                writeFileSync(temporary, String(process.pid), "utf8");
                linkSync(temporary, reservation);
            }
            catch (error) {
                if (error?.code === "EEXIST")
                    throw new Error("The foreground profile is already resuming this run");
                throw error;
            }
            finally {
                rmSync(temporary, { force: true });
            }
            try {
                if (findRpaRunRecordAcrossSessions(runId)?.record.status !== "needs_input") {
                    throw new Error("This run is no longer paused");
                }
                return writeRpaProfileLock({
                    ...current,
                    lockId: current.lockId || requestedLockId,
                    hostId: hostId || current.hostId || null,
                    profileLabel: profileLabel || current.profileLabel || null,
                    sessionId,
                    pid: process.pid,
                });
            }
            catch (error) {
                rmSync(reservation, { force: true });
                throw error;
            }
        }
        if (!current || isRpaProfileLockStale(current)) {
            if (current)
                removeRpaProfileLock(profileId, { lockId: current.lockId });
            continue;
        }
        const label = current.profileLabel || profileLabel || profileId;
        throw new Error(`The foreground profile is already locked by RPA run ${current.runId} (${label}).`);
    }
    throw new Error(`Could not acquire an RPA lock for profile ${profileId}.`);
}
function syncRpaProfileLock(record) {
    if (!record.profileId || !record.lockId)
        return;
    if (isTerminalRpaStatus(record.status)) {
        removeRpaProfileLock(record.profileId, { lockId: record.lockId });
        return;
    }
    writeRpaProfileLock({
        lockId: record.lockId,
        runId: record.runId,
        profileId: record.profileId,
        hostId: record.hostId || null,
        profileLabel: record.profileLabel || null,
        sessionId,
        pid: process.pid,
        createdAt: record.startedAt || record.createdAt,
        updatedAt: nowIso(),
    });
}
function getRpaForegroundLockInfo(profileId) {
    const resolvedProfileId = typeof profileId === "string" && profileId.trim() ? profileId.trim() : null;
    if (!resolvedProfileId)
        return null;
    const lock = readRpaProfileLock(resolvedProfileId);
    if (!lock)
        return null;
    if (isRpaProfileLockStale(lock)) {
        removeRpaProfileLock(resolvedProfileId, { lockId: lock.lockId });
        return null;
    }
    const located = findRpaRunRecordAcrossSessions(lock.runId);
    const record = located?.record || null;
    return {
        lockId: lock.lockId,
        runId: lock.runId,
        profileId: resolvedProfileId,
        profileLabel: lock.profileLabel || null,
        hostId: lock.hostId || null,
        sessionId: lock.sessionId,
        pid: lock.pid,
        createdAt: lock.createdAt,
        updatedAt: lock.updatedAt,
        status: record?.status || null,
        currentAction: record?.currentAction ?? null,
        failureKind: record?.failureKind ?? null,
        storageSessionId: located?.storageSessionId ?? null,
        ownedByCurrentSession: lock.sessionId === sessionId,
    };
}
function saveRpaRunRecord(record) {
    const targetPath = getRpaRunPath(record.runId, { create: true });
    const next = {
        ...record,
        storageSessionId: sessionId,
        updatedAt: nowIso(),
        eventLogPath: record.eventLogPath || getRpaRunEventPath(record.runId),
    };
    writeRpaJson(targetPath, next);
    removeDuplicateRpaRunRecords(record.runId, targetPath);
    syncRpaProfileLock(next);
    return next;
}
function loadRawRpaRunRecord(runId, options) {
    const path = getRpaRunPath(runId, { create: false });
    if (existsSync(path)) {
        try {
            return JSON.parse(readFileSync(path, "utf8"));
        }
        catch {
            // ignore local parse failure and fall through to cross-session lookup when requested
        }
    }
    if (!options?.acrossSessions)
        return null;
    return findRpaRunRecordAcrossSessions(runId)?.record || null;
}
async function saveTerminalRpaRunRecord(record) {
    const marker = cancellationMarker(record);
    if (marker && existsSync(marker)) {
        record.cancelRequested = true;
        record.status = "cancelled";
        record.failureKind = undefined;
        record.lastError = "RPA run cancelled by operator.";
    }
    const previous = loadRawRpaRunRecord(record.runId, { acrossSessions: true });
    const saved = saveRpaRunRecord(record);
    if (isTerminalRpaStatus(saved.status) && !isTerminalRpaStatus(previous?.status)) {
        appendRpaRunEvent(saved.runId, {
            type: "run_terminal",
            status: saved.status,
            failureKind: saved.failureKind ?? null,
            lastError: saved.lastError ?? null,
        });
        const hookPayload = cloneJsonSafe({
            event: `rpa_run.${saved.status}`,
            runId: saved.runId,
            status: saved.status,
            run: saved,
        });
        queueBestEffortTask(() => invokeRpaHook("after_run", hookPayload));
        queueBestEffortTask(() => sendRpaRunWebhookNotification(saved));
    }
    return saved;
}
function saveRecoveredTerminalRpaRunRecord(record, options) {
    const previous = loadRawRpaRunRecord(record.runId, { acrossSessions: true });
    const saved = saveRpaRunRecord(record);
    if (options?.cleanupTabs) {
        queueBestEffortTask(() => cleanupRpaRunTabs(saved));
    }
    if (isTerminalRpaStatus(saved.status) && !isTerminalRpaStatus(previous?.status)) {
        appendRpaRunEvent(saved.runId, {
            type: "run_terminal",
            status: saved.status,
            failureKind: saved.failureKind ?? null,
            lastError: saved.lastError ?? null,
        });
        const hookPayload = cloneJsonSafe({
            event: `rpa_run.${saved.status}`,
            runId: saved.runId,
            status: saved.status,
            run: saved,
        });
        queueBestEffortTask(() => invokeRpaHook("after_run", hookPayload));
        queueBestEffortTask(() => sendRpaRunWebhookNotification(saved));
    }
    return saved;
}
function saveNeedsInputRpaRunRecord(record, reason) {
    const saved = saveRpaRunRecord(record);
    appendRpaRunEvent(saved.runId, {
        type: "run_needs_input",
        status: saved.status,
        reason,
        currentAction: saved.currentAction ?? null,
    });
    const hookPayload = cloneJsonSafe({
        event: "rpa_run.needs_input",
        runId: saved.runId,
        status: saved.status,
        reason,
        run: saved,
    });
    queueBestEffortTask(() => invokeRpaHook("after_run", hookPayload));
    return saved;
}
function loadRpaRunRecord(runId, options) {
    const path = getRpaRunPath(runId, { create: false });
    if (existsSync(path)) {
        try {
            return reconcileLoadedRpaRunRecord(JSON.parse(readFileSync(path, "utf8")));
        }
        catch {
            // ignore local parse failure and fall through to cross-session lookup when requested
        }
    }
    if (!options?.acrossSessions)
        return null;
    return reconcileLoadedRpaRunRecord(findRpaRunRecordAcrossSessions(runId)?.record || null);
}
function listRpaRunRecords() {
    const records = new Map();
    if (!existsSync(RPA_RUNS_DIR))
        return [];
    for (const sessionDir of readdirSync(RPA_RUNS_DIR)) {
        const runDir = join(RPA_RUNS_DIR, sessionDir);
        if (!existsSync(runDir))
            continue;
        for (const name of readdirSync(runDir)) {
            if (!name.endsWith(".json"))
                continue;
            const path = join(runDir, name);
            try {
                const parsed = reconcileLoadedRpaRunRecord(JSON.parse(readFileSync(path, "utf8")));
                if (parsed && typeof parsed.runId === "string") {
                    if (typeof parsed.storageSessionId !== "string" || !parsed.storageSessionId.trim()) {
                        parsed.storageSessionId = sessionDir;
                    }
                    const current = records.get(parsed.runId);
                    if (!current || String(parsed.updatedAt || "") >= String(current.updatedAt || "")) {
                        records.set(parsed.runId, parsed);
                    }
                }
            }
            catch {
                // ignore invalid records
            }
        }
    }
    return Array.from(records.values());
}
function listRpaForegroundLocks() {
    if (!existsSync(RPA_LOCKS_DIR))
        return [];
    const locks = [];
    for (const entry of readdirSync(RPA_LOCKS_DIR)) {
        const profileId = String(entry || "").trim();
        if (!profileId)
            continue;
        const lock = readRpaProfileLock(profileId);
        if (!lock)
            continue;
        if (isRpaProfileLockStale(lock)) {
            removeRpaProfileLock(profileId, { lockId: lock.lockId });
            continue;
        }
        locks.push(getRpaForegroundLockInfo(profileId) || {
            lockId: lock.lockId,
            runId: lock.runId,
            profileId,
            profileLabel: lock.profileLabel || null,
            hostId: lock.hostId || null,
            sessionId: lock.sessionId,
            pid: lock.pid,
            createdAt: lock.createdAt,
            updatedAt: lock.updatedAt,
            status: null,
            currentAction: null,
            failureKind: null,
            storageSessionId: null,
            ownedByCurrentSession: lock.sessionId === sessionId,
        });
    }
    return locks.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}
function summarizeRpaRunRecord(record) {
    return {
        runId: record.runId,
        workflowName: record.workflowName,
        backend: record.backend,
        storageSessionId: record.storageSessionId ?? null,
        ownedByCurrentSession: (record.storageSessionId ?? null) === sessionId,
        profileId: record.profileId ?? null,
        hostId: record.hostId ?? null,
        profileLabel: record.profileLabel ?? null,
        lockId: record.lockId ?? null,
        contextId: record.contextId ?? null,
        status: record.status,
        currentAction: record.currentAction,
        updatedAt: record.updatedAt,
        startedAt: record.startedAt ?? null,
        finishedAt: record.finishedAt ?? null,
        failureKind: record.failureKind ?? null,
        lastError: record.lastError ?? null,
        cancelRequested: record.cancelRequested === true,
        dryRun: record.dryRun === true,
        scheduledAt: record.scheduledAt ?? null,
        eventLogPath: record.eventLogPath ?? null,
    };
}
function buildRpaDashboard(limit = 20) {
    const normalizedLimit = Math.max(1, Math.min(100, Math.trunc(limit) || 20));
    const records = listRpaRunRecords().sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const statusCounts = {};
    const workflowCounts = {};
    for (const record of records) {
        const status = String(record.status || "unknown");
        statusCounts[status] = (statusCounts[status] || 0) + 1;
        const workflowName = String(record.workflowName || record.workflow?.name || "RPA Workflow");
        if (!workflowCounts[workflowName]) {
            workflowCounts[workflowName] = { total: 0, statuses: {} };
        }
        workflowCounts[workflowName].total += 1;
        workflowCounts[workflowName].statuses[status] = (workflowCounts[workflowName].statuses[status] || 0) + 1;
    }
    const recentRuns = records.slice(0, normalizedLimit).map((record) => summarizeRpaRunRecord(record));
    const needsInputRuns = records
        .filter((record) => record.status === "needs_input")
        .slice(0, normalizedLimit)
        .map((record) => summarizeRpaRunRecord(record));
    const recentFailures = records
        .filter((record) => ["failed", "login_required", "cancelled", "completed_with_errors"].includes(String(record.status || "")))
        .slice(0, normalizedLimit)
        .map((record) => summarizeRpaRunRecord(record));
    const workflows = Object.entries(workflowCounts)
        .map(([workflowName, counts]) => ({ workflowName, ...counts }))
        .sort((a, b) => b.total - a.total || a.workflowName.localeCompare(b.workflowName));
    return {
        currentSessionId: sessionId,
        generatedAt: nowIso(),
        totalRuns: records.length,
        statusCounts,
        activeLocks: listRpaForegroundLocks(),
        needsInputRuns,
        recentFailures,
        recentRuns,
        workflows,
    };
}
function isTemplatePlaceholderString(value) {
    return typeof value === "string" && /^\s*\{\{[^}]+\}\}\s*$/.test(value.trim());
}
function getValueAtPath(root, path) {
    const parts = String(path || "")
        .split(".")
        .map((part) => part.trim())
        .filter(Boolean);
    let current = root;
    for (const part of parts) {
        if (current == null)
            return undefined;
        if (Array.isArray(current) && /^\d+$/.test(part)) {
            current = current[Number(part)];
            continue;
        }
        current = current[part];
    }
    return current;
}
function resolveTemplateValue(value, context, options) {
    const preserveUnknown = options?.preserveUnknown !== false;
    if (typeof value === "string") {
        const matches = Array.from(value.matchAll(/\{\{\s*([^}]+)\s*\}\}/g));
        if (!matches.length)
            return value;
        const trimmed = value.trim();
        if (matches.length === 1 && matches[0][0] === trimmed && trimmed.length === value.length) {
            if (options?.inputOnly && !/^input(?:\.|$)/.test(matches[0][1].trim()))
                return value;
            const resolved = cloneJsonSafe(getValueAtPath(context, matches[0][1]));
            return resolved === undefined && preserveUnknown ? value : resolved;
        }
        return value.replace(/\{\{\s*([^}]+)\s*\}\}/g, (_match, expr) => {
            if (options?.inputOnly && !/^input(?:\.|$)/.test(expr.trim()))
                return _match;
            const resolved = getValueAtPath(context, expr);
            if (resolved === undefined)
                return preserveUnknown ? `{{${expr}}}` : "";
            if (resolved == null)
                return "";
            if (typeof resolved === "object")
                return JSON.stringify(resolved);
            return String(resolved);
        });
    }
    if (Array.isArray(value)) {
        return value.map((entry) => resolveTemplateValue(entry, context, options));
    }
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolveTemplateValue(entry, context, options)]));
    }
    return value;
}
function resolvedString(value) {
    if (isTemplatePlaceholderString(value))
        return undefined;
    const trimmed = typeof value === "string" ? value.trim() : "";
    return trimmed || undefined;
}
function resolvedNumber(value) {
    if (isTemplatePlaceholderString(value))
        return undefined;
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    const parsed = typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(parsed) ? parsed : undefined;
}
function resolvedBoolean(value) {
    if (isTemplatePlaceholderString(value))
        return undefined;
    if (typeof value === "boolean")
        return value;
    if (typeof value !== "string")
        return undefined;
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized))
        return true;
    if (["false", "0", "no", "off"].includes(normalized))
        return false;
    return undefined;
}
function hasResolvedRpaTemplateValue(value, options) {
    if (isTemplatePlaceholderString(value))
        return options?.allowPlaceholder === true;
    if (typeof value === "string")
        return value.trim().length > 0;
    if (typeof value === "number")
        return Number.isFinite(value);
    if (typeof value === "boolean")
        return true;
    if (Array.isArray(value))
        return value.length > 0;
    if (value && typeof value === "object")
        return Object.keys(value).length > 0;
    return value != null;
}
function stableJsonStringify(value) {
    try {
        return JSON.stringify(cloneJsonSafe(value) ?? null);
    }
    catch {
        return JSON.stringify(null);
    }
}
function isSupportedRpaActionType(value) {
    return RPA_ACTION_TYPES.has(value);
}
function validateRpaTemplateInput(template, input, options) {
    for (const field of template.inputs) {
        if (field.required && !hasResolvedRpaTemplateValue(input?.[field.name], options)) {
            throw new Error(`Template "${template.name}" requires input.${field.name}`);
        }
    }
    if (template.name === "business_list_detail_download" || template.name === "business_list_detail_download_and_extract") {
        if (!hasResolvedRpaTemplateValue(input?.targetText, options) && !hasResolvedRpaTemplateValue(input?.rowIndex, options)) {
            throw new Error(`Template "${template.name}" requires either input.targetText or input.rowIndex`);
        }
        if (!hasResolvedRpaTemplateValue(input?.downloadSelector, options) && !hasResolvedRpaTemplateValue(input?.downloadUrl, options)) {
            throw new Error(`Template "${template.name}" requires either input.downloadSelector or input.downloadUrl`);
        }
    }
}
function validateRpaWorkflowInputSchema(inputSchema, input, workflowName) {
    if (!inputSchema || typeof inputSchema !== "object")
        return input;
    const result = { ...input };
    const label = workflowName ? `Workflow "${workflowName}"` : "Workflow";
    // Apply defaults for missing optional fields
    if (inputSchema.properties && typeof inputSchema.properties === "object") {
        for (const [key, prop] of Object.entries(inputSchema.properties)) {
            if (prop && prop.default !== undefined && result[key] === undefined) {
                result[key] = prop.default;
            }
        }
    }
    // Check required fields
    if (Array.isArray(inputSchema.required)) {
        const missing = inputSchema.required.filter((field) => {
            const value = result[field];
            return value === undefined || value === null || value === "";
        });
        if (missing.length > 0) {
            throw new Error(`${label} requires input fields: ${missing.join(", ")}`);
        }
    }
    // Check type constraints
    if (inputSchema.properties && typeof inputSchema.properties === "object") {
        for (const [key, prop] of Object.entries(inputSchema.properties)) {
            if (!prop || !prop.type || result[key] === undefined)
                continue;
            const value = result[key];
            const expectedType = prop.type;
            let valid = false;
            switch (expectedType) {
                case "string":
                    valid = typeof value === "string";
                    break;
                case "number":
                    valid = typeof value === "number" && Number.isFinite(value);
                    break;
                case "boolean":
                    valid = typeof value === "boolean";
                    break;
                case "array":
                    valid = Array.isArray(value);
                    break;
                case "object":
                    valid = value !== null && typeof value === "object" && !Array.isArray(value);
                    break;
                default:
                    valid = true;
            }
            if (!valid) {
                throw new Error(`${label} input.${key} must be of type "${expectedType}", got ${typeof value}`);
            }
        }
    }
    return result;
}
function normalizeRpaTargetDefinition(value) {
    if (!value || typeof value !== "object")
        return null;
    const rowSelector = resolvedString(value.rowSelector);
    const columnSelector = resolvedString(value.columnSelector);
    const text = resolvedString(value.text);
    const openSelector = resolvedString(value.openSelector);
    const rowIndex = resolvedNumber(value.rowIndex);
    const explicitMode = resolvedString(value.mode);
    const inferredMode = explicitMode ||
        (Number.isFinite(rowIndex) ? "nth_result" : columnSelector ? "column_match" : "text_match");
    return {
        mode: inferredMode,
        rowSelector,
        text,
        columnSelector,
        openSelector,
        rowIndex,
        exact: resolvedBoolean(value.exact),
        caseSensitive: resolvedBoolean(value.caseSensitive),
    };
}
function normalizeRpaRetryPolicy(value) {
    if (!value || typeof value !== "object")
        return undefined;
    const attempts = resolvedNumber(value.attempts);
    const waitMs = resolvedNumber(value.waitMs);
    if (!Number.isFinite(attempts) && !Number.isFinite(waitMs))
        return undefined;
    return {
        attempts: Number.isFinite(attempts) ? Math.max(1, Number(attempts)) : undefined,
        waitMs: Number.isFinite(waitMs) ? Math.max(0, Number(waitMs)) : undefined,
    };
}
function validateRpaControlFlowStructure(actions) {
    const stack = [];
    for (let i = 0; i < actions.length; i++) {
        const type = resolvedString(actions[i]?.type);
        if (type === "if") {
            stack.push({ type: "if", index: i });
        }
        else if (type === "else") {
            if (!stack.length || stack[stack.length - 1].type !== "if") {
                throw new Error(`Action #${i + 1}: "else" without a preceding "if"`);
            }
            stack[stack.length - 1].type = "else";
        }
        else if (type === "end_if") {
            if (!stack.length || (stack[stack.length - 1].type !== "if" && stack[stack.length - 1].type !== "else")) {
                throw new Error(`Action #${i + 1}: "end_if" without a matching "if"`);
            }
            stack.pop();
        }
        else if (type === "for_each") {
            stack.push({ type: "for_each", index: i });
        }
        else if (type === "end_for_each") {
            if (!stack.length || stack[stack.length - 1].type !== "for_each") {
                throw new Error(`Action #${i + 1}: "end_for_each" without a matching "for_each"`);
            }
            stack.pop();
        }
    }
    if (stack.length) {
        const unclosed = stack[stack.length - 1];
        throw new Error(`Action #${unclosed.index + 1}: "${unclosed.type === "else" ? "if" : unclosed.type}" block has no closing "${unclosed.type === "for_each" ? "end_for_each" : "end_if"}"`);
    }
}
function findMatchingEndIf(actions, startIndex) {
    // startIndex should be the 'else' position; we scan forward looking for
    // the end_if that closes the enclosing if-block (depth starts at 1).
    let depth = 1;
    for (let i = startIndex + 1; i < actions.length; i++) {
        const type = resolvedString(actions[i]?.type);
        if (type === "if")
            depth++;
        else if (type === "end_if") {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}
function findMatchingElseOrEndIf(actions, startIndex) {
    let depth = 0;
    for (let i = startIndex; i < actions.length; i++) {
        const type = resolvedString(actions[i]?.type);
        if (type === "if")
            depth++;
        else if (type === "else" && depth === 1) {
            return { index: i, type: "else" };
        }
        else if (type === "end_if") {
            depth--;
            if (depth === 0)
                return { index: i, type: "end_if" };
        }
    }
    return { index: -1, type: "end_if" };
}
function findMatchingEndForEach(actions, startIndex) {
    let depth = 0;
    for (let i = startIndex; i < actions.length; i++) {
        const type = resolvedString(actions[i]?.type);
        if (type === "for_each")
            depth++;
        else if (type === "end_for_each") {
            depth--;
            if (depth === 0)
                return i;
        }
    }
    return -1;
}
function evaluateRpaCondition(condition, context) {
    const resolved = resolveTemplateValue(condition, context, { preserveUnknown: false });
    if (resolved === undefined || resolved === null || resolved === false || resolved === 0 || resolved === "")
        return false;
    if (resolved === "false" || resolved === "0" || resolved === "null" || resolved === "undefined")
        return false;
    if (Array.isArray(resolved) && resolved.length === 0)
        return false;
    return true;
}
function previousRuns(record) {
    return listRpaRunRecords().filter(run => run.runId !== record.runId && run.profileId === record.profileId &&
        run.workflowName === record.workflowName && run.status === "completed")
        .sort((a, b) => String(b.finishedAt).localeCompare(String(a.finishedAt)) || b.runId.localeCompare(a.runId));
}
function compareRunRows(record, step, rows, key, series = "") {
    if (!key?.trim())
        throw new Error("A comparison requires a key column");
    const actionId = record.actions[step].id;
    const matches = (s) => s.step === step && s.actionId === actionId && s.key === key && s.series === series;
    let previous;
    for (const run of previousRuns(record)) {
        const snapshot = run.datasets?.find(matches);
        if (snapshot) {
            previous = { runId: run.runId, path: snapshot.path };
            break;
        }
    }
    const before = previous ? JSON.parse(readFileSync(previous.path, "utf8")) : rows;
    const changes = diffRows(before, rows, key);
    const path = resolveArtifactPath(undefined, sessionId, "rows-" + randomUUID(), "json");
    writeRpaJson(path, rows);
    record.datasets = [...(record.datasets || []).filter(s => !matches(s)), { step, actionId, key, series, path }];
    return { baseline: !previous, previousRunId: previous?.runId ?? null, rowCount: rows.length, ...changes };
}
function actionTab(record, action) {
    return action.tabId === undefined ? resolvedNumber(record.outputs.activeTabId) : resolveRpaTabReference(action.tabId, record.outputs);
}
async function inspectActionControl(record, action, reference) {
    const tabId = actionTab(record, action);
    if (tabId === undefined)
        return null;
    const data = await toolRequest("evaluate", { tabId, expression: "(" + inspectControl.toString() + ")",
        args: { selector: action.selector || action.locator, index: action.index, reference } }, { contextId: record.contextId, hostId: record.hostId, allowLaunch: false });
    return parseEvaluatePayload(unwrapToolContent(data));
}
async function captureControlEvidence(record, action, index) {
    try {
        const control = await inspectActionControl(record, action);
        if (!control)
            return undefined;
        const screenshot = await captureRpaStepScreenshot(record, index, { contextId: record.contextId, hostId: record.hostId }, actionTab(record, action), "reference");
        return { selector: action.selector || action.locator, control, screenshot: screenshot?.path };
    }
    catch {
        return undefined;
    }
}
async function suggestControlRepair(record, action, index, currentScreenshot) {
    const selector = action.selector || action.locator;
    for (const run of previousRuns(record)) {
        const prior = run.actions[index];
        if (prior?.id !== record.actions[index].id || prior.type !== action.type || !prior.evidence || prior.evidence.selector !== selector)
            continue;
        const candidates = await inspectActionControl(record, action, prior.evidence.control);
        return { referenceRunId: run.runId, reference: prior.evidence, currentScreenshot, candidates: Array.isArray(candidates) ? candidates : [] };
    }
    return { currentScreenshot, candidates: [], reason: "No matching successful step with repair evidence" };
}
function executeRpaTransform(action, runtimeCtx, record) {
    const op = resolvedString(action.operation) || resolvedString(action.op);
    if (!op)
        throw new Error("transform action requires an 'operation' field");
    const outputKey = resolvedString(action.outputKey);
    // Resolve source data from template
    const source = action.source !== undefined ? resolveTemplateValue(action.source, runtimeCtx, { preserveUnknown: false }) : undefined;
    const value = action.value !== undefined ? resolveTemplateValue(action.value, runtimeCtx, { preserveUnknown: false }) : undefined;
    const field = resolvedString(resolveTemplateValue(action.field, runtimeCtx, { preserveUnknown: false }));
    const fields = Array.isArray(action.fields)
        ? resolveTemplateValue(action.fields, runtimeCtx, { preserveUnknown: false }).map((f) => String(f))
        : [];
    const order = resolvedString(resolveTemplateValue(action.order, runtimeCtx, { preserveUnknown: false }));
    const start = resolveTemplateValue(action.start, runtimeCtx, { preserveUnknown: false });
    const end = resolveTemplateValue(action.end, runtimeCtx, { preserveUnknown: false });
    const separator = resolveTemplateValue(action.separator, runtimeCtx, { preserveUnknown: false });
    const depth = resolveTemplateValue(action.depth, runtimeCtx, { preserveUnknown: false });
    let result;
    switch (op) {
        case "compare_rows": {
            if (!outputKey || !field)
                throw new Error("compare_rows requires field and outputKey");
            const series = resolvedString(resolveTemplateValue(action.series, runtimeCtx, { preserveUnknown: false }));
            result = compareRunRows(record, runtimeCtx.run.currentAction, source, field, series);
            break;
        }
        case "set": {
            // Set a value directly: { op: "set", value: ..., outputKey: "myKey" }
            result = value !== undefined ? cloneJsonSafe(value) : cloneJsonSafe(source);
            break;
        }
        case "append": {
            // Append to an array: { op: "append", source: "{{run.outputs.list}}", value: ... }
            const arr = Array.isArray(source) ? [...source] : [];
            arr.push(cloneJsonSafe(value));
            result = arr;
            break;
        }
        case "flatten": {
            // Flatten nested arrays: { op: "flatten", source: "{{run.outputs.nestedList}}" }
            result = Array.isArray(source) ? source.flat(Number.isFinite(depth) ? Number(depth) : 1) : source;
            break;
        }
        case "map": {
            // Map array items, picking a field: { op: "map", source: "{{run.outputs.items}}", field: "name" }
            if (!Array.isArray(source))
                throw new Error("transform 'map' requires source to be an array");
            if (field) {
                result = source.map((item) => item?.[field]);
            }
            else if (action.template !== undefined) {
                result = source.map((item) => resolveTemplateValue(action.template, { ...runtimeCtx, item }, { preserveUnknown: false }));
            }
            else {
                result = cloneJsonSafe(source);
            }
            break;
        }
        case "filter": {
            // Filter array by a field: { op: "filter", source: "{{run.outputs.items}}", field: "active", equals: true }
            if (!Array.isArray(source))
                throw new Error("transform 'filter' requires source to be an array");
            const filterField = field;
            if (filterField && action.equals !== undefined) {
                const target = resolveTemplateValue(action.equals, runtimeCtx, { preserveUnknown: false });
                result = source.filter((item) => item?.[filterField] === target);
            }
            else if (filterField) {
                result = source.filter((item) => !!item?.[filterField]);
            }
            else {
                result = source.filter((item) => !!item);
            }
            break;
        }
        case "pick": {
            // Pick specific fields from an object: { op: "pick", source: "{{run.outputs.data}}", fields: ["name", "id"] }
            if (!source || typeof source !== "object")
                throw new Error("transform 'pick' requires source to be an object");
            result = {};
            for (const f of fields) {
                if (f in source)
                    result[f] = cloneJsonSafe(source[f]);
            }
            break;
        }
        case "merge": {
            // Merge objects: { op: "merge", source: "{{run.outputs.a}}", value: "{{run.outputs.b}}" }
            const base = source && typeof source === "object" && !Array.isArray(source) ? { ...source } : {};
            const overlay = value && typeof value === "object" && !Array.isArray(value) ? value : {};
            result = { ...base, ...cloneJsonSafe(overlay) };
            break;
        }
        case "count": {
            // Count items: { op: "count", source: "{{run.outputs.items}}" }
            result = Array.isArray(source) ? source.length : 0;
            break;
        }
        case "unique": {
            // Deduplicate: { op: "unique", source: "{{run.outputs.items}}", field: "id" }
            if (!Array.isArray(source))
                throw new Error("transform 'unique' requires source to be an array");
            const uniqueField = field;
            if (uniqueField) {
                const seen = new Set();
                result = source.filter((item) => {
                    const key = item?.[uniqueField];
                    if (seen.has(key))
                        return false;
                    seen.add(key);
                    return true;
                });
            }
            else {
                result = [...new Set(source)];
            }
            break;
        }
        case "sort": {
            // Sort: { op: "sort", source: "{{run.outputs.items}}", field: "name", order: "desc" }
            if (!Array.isArray(source))
                throw new Error("transform 'sort' requires source to be an array");
            const sortField = field;
            const desc = order === "desc";
            result = [...source].sort((a, b) => {
                const va = sortField ? a?.[sortField] : a;
                const vb = sortField ? b?.[sortField] : b;
                if (va == null && vb == null)
                    return 0;
                if (va == null)
                    return 1;
                if (vb == null)
                    return -1;
                const cmp = va < vb ? -1 : va > vb ? 1 : 0;
                return desc ? -cmp : cmp;
            });
            break;
        }
        case "slice": {
            // Slice: { op: "slice", source: "{{run.outputs.items}}", start: 0, end: 5 }
            if (!Array.isArray(source))
                throw new Error("transform 'slice' requires source to be an array");
            const startIndex = Number.isFinite(start) ? Number(start) : 0;
            const endIndex = Number.isFinite(end) ? Number(end) : undefined;
            result = source.slice(startIndex, endIndex);
            break;
        }
        case "join": {
            // Join array to string: { op: "join", source: "{{run.outputs.items}}", separator: ", " }
            if (!Array.isArray(source))
                throw new Error("transform 'join' requires source to be an array");
            result = source.join(typeof separator === "string" ? separator : ", ");
            break;
        }
        case "split": {
            // Split string to array: { op: "split", source: "{{run.outputs.text}}", separator: "," }
            if (typeof source !== "string")
                throw new Error("transform 'split' requires source to be a string");
            result = source.split(typeof separator === "string" ? separator : ",").map((s) => s.trim());
            break;
        }
        default:
            throw new Error(`Unknown transform operation: ${op}`);
    }
    // Store result in outputs
    if (outputKey) {
        if (!record.outputs)
            record.outputs = {};
        record.outputs[outputKey] = cloneJsonSafe(result);
    }
    return { operation: op, outputKey: outputKey || null, result: cloneJsonSafe(result) };
}
function normalizeRpaWorkflow(workflow, _callDepth = 0) {
    if (!workflow || typeof workflow !== "object") {
        throw new Error("workflow is required");
    }
    const MAX_CALL_DEPTH = 10;
    if (_callDepth > MAX_CALL_DEPTH) {
        throw new Error(`call_workflow recursion depth exceeds maximum of ${MAX_CALL_DEPTH}`);
    }
    const actions = Array.isArray(workflow.actions) ? workflow.actions.map((action) => cloneJsonSafe(action)) : [];
    if (!actions.length) {
        throw new Error("workflow.actions must contain at least one action");
    }
    for (const action of actions) {
        const type = resolvedString(action?.type);
        if (!type) {
            throw new Error("Each workflow action requires a type");
        }
        if (type === "submit_once" && (!resolvedString(action.selector) || !resolvedString(action.sourceUrl) ||
            !resolvedString(action.receipt?.url) || !resolvedString(action.receipt?.selector) || !resolvedString(action.receipt?.text))) {
            throw new Error("submit_once requires selector, sourceUrl, and receipt.url, receipt.selector and receipt.text");
        }
        if (action.compareBy !== undefined && (type !== "download" || !resolvedString(action.compareBy) || action.wait === false)) {
            throw new Error("compareBy requires a completed download and a key column");
        }
        if (!isSupportedRpaActionType(type)) {
            throw new Error(`Unsupported RPA action type: ${type}. Supported types: ${RPA_ACTION_TYPE_VALUES.join(", ")}`);
        }
    }
    // Expand call_workflow actions inline
    const expanded = expandCallWorkflowActions(actions, _callDepth);
    // Validate structural balance of control-flow blocks
    validateRpaControlFlowStructure(expanded);
    return {
        name: resolvedString(workflow.name) || "RPA Workflow",
        description: resolvedString(workflow.description),
        entryUrl: resolvedString(workflow.entryUrl) || workflow.entryUrl,
        target: normalizeRpaTargetDefinition(workflow.target) || undefined,
        actions: expanded,
        outputs: cloneJsonSafe(workflow.outputs) || {},
        retryPolicy: normalizeRpaRetryPolicy(workflow.retryPolicy),
        inputSchema: workflow.inputSchema && typeof workflow.inputSchema === "object" ? workflow.inputSchema : undefined,
    };
}
function expandCallWorkflowActions(actions, callDepth) {
    const result = [];
    for (const action of actions) {
        const type = resolvedString(action?.type);
        if (type !== "call_workflow") {
            result.push(action);
            continue;
        }
        // Resolve the sub-workflow: either a template name (string) or an inline workflow object
        const subWorkflowRef = action.workflow;
        if (!subWorkflowRef) {
            throw new Error("call_workflow requires a 'workflow' field (template name or inline workflow object)");
        }
        let subWorkflow;
        const subInput = action.input && typeof action.input === "object" ? cloneJsonSafe(action.input) : {};
        if (typeof subWorkflowRef === "string" && subWorkflowRef.trim()) {
            // Resolve by template name
            const allTemplates = getAllRpaTemplates();
            const template = allTemplates.find((entry) => entry.name === subWorkflowRef.trim());
            if (!template) {
                throw new Error(`call_workflow: unknown template "${subWorkflowRef}"`);
            }
            subWorkflow = resolveNamedRpaTemplateWorkflow(template, subInput, { preserveUnknown: true, callDepth: callDepth + 1 });
        }
        else if (typeof subWorkflowRef === "object" && subWorkflowRef !== null) {
            // Inline workflow definition — resolve any {{input.*}} placeholders using call_workflow's input
            const resolvedWorkflow = resolveTemplateValue(subWorkflowRef, { input: subInput }, { preserveUnknown: true });
            subWorkflow = normalizeRpaWorkflow(resolvedWorkflow, callDepth + 1);
        }
        else {
            throw new Error("call_workflow 'workflow' must be a template name (string) or inline workflow object");
        }
        // Splice the sub-workflow's actions into the parent, preserving the call_workflow's label as a prefix
        const callLabel = resolvedString(action.label);
        for (const subAction of subWorkflow.actions) {
            const expanded = cloneJsonSafe(subAction);
            if (callLabel && !expanded.label) {
                expanded.label = `${callLabel} > ${resolvedString(expanded.type) || "action"}`;
            }
            result.push(expanded);
        }
    }
    return result;
}
const RPA_TEMPLATES = [
    {
        name: "business_list_detail_download",
        title: "Business List Detail Download",
        description: "Open a list page, resolve a target row, open the detail page, download an artifact, and save the run outputs.",
        inputs: [
            { name: "entryUrl", description: "List page URL.", required: true },
            { name: "rowSelector", description: "Selector that identifies result rows.", required: true },
            { name: "targetText", description: "Text to match in the target row. Required unless rowIndex is set." },
            { name: "columnSelector", description: "Optional selector for the text-bearing cell inside each row." },
            { name: "rowIndex", description: "Optional zero-based row index when targetText is omitted." },
            { name: "openSelector", description: "Optional selector for the link or button that opens the detail page." },
            { name: "downloadSelector", description: "Selector on the detail page that triggers the download. Required unless downloadUrl is set." },
            { name: "downloadUrl", description: "Optional direct download URL. Required unless downloadSelector is set." },
            { name: "filename", description: "Preferred download filename." },
            { name: "outputPath", description: "Where to save the final run outputs JSON.", required: true },
        ],
        workflow: {
            name: "Business List Detail Download",
            entryUrl: "{{input.entryUrl}}",
            actions: [
                { type: "open_list", url: "{{input.entryUrl}}", active: true },
                {
                    type: "open_detail",
                    target: {
                        rowSelector: "{{input.rowSelector}}",
                        columnSelector: "{{input.columnSelector}}",
                        text: "{{input.targetText}}",
                        rowIndex: "{{input.rowIndex}}",
                        openSelector: "{{input.openSelector}}",
                    },
                },
                {
                    type: "download",
                    selector: "{{input.downloadSelector}}",
                    url: "{{input.downloadUrl}}",
                    filename: "{{input.filename}}",
                    wait: true,
                    outputKey: "download",
                },
                {
                    type: "save_output",
                    format: "json",
                    path: "{{input.outputPath}}",
                    source: "{{run.outputs}}",
                    outputKey: "savedOutput",
                },
            ],
        },
    },
    {
        name: "business_list_detail_extract",
        title: "Business List Detail Extract",
        description: "Open a list page, resolve a target row, extract structured data from the detail page, and save the outputs.",
        inputs: [
            { name: "entryUrl", description: "List page URL.", required: true },
            { name: "rowSelector", description: "Selector that identifies result rows.", required: true },
            { name: "targetText", description: "Text to match in the target row. Required unless rowIndex is set." },
            { name: "columnSelector", description: "Optional selector for the text-bearing cell inside each row." },
            { name: "rowIndex", description: "Optional zero-based row index when targetText is omitted." },
            { name: "openSelector", description: "Optional selector for the link or button that opens the detail page." },
            { name: "extractSelector", description: "Selector to extract from on the detail page.", required: true },
            { name: "extractMode", description: "Extraction mode, for example auto/links/tables/page_text." },
            { name: "outputPath", description: "Where to save the final run outputs JSON.", required: true },
        ],
        workflow: {
            name: "Business List Detail Extract",
            entryUrl: "{{input.entryUrl}}",
            actions: [
                { type: "open_list", url: "{{input.entryUrl}}", active: true },
                {
                    type: "open_detail",
                    target: {
                        rowSelector: "{{input.rowSelector}}",
                        columnSelector: "{{input.columnSelector}}",
                        text: "{{input.targetText}}",
                        rowIndex: "{{input.rowIndex}}",
                        openSelector: "{{input.openSelector}}",
                    },
                },
                {
                    type: "extract",
                    selector: "{{input.extractSelector}}",
                    mode: "{{input.extractMode}}",
                    outputKey: "extract",
                },
                {
                    type: "save_output",
                    format: "json",
                    path: "{{input.outputPath}}",
                    source: "{{run.outputs}}",
                    outputKey: "savedOutput",
                },
            ],
        },
    },
    {
        name: "business_list_detail_download_and_extract",
        title: "Business List Detail Download And Extract",
        description: "Open a list page, resolve a target row, download a detail artifact, extract detail data, and save the outputs.",
        inputs: [
            { name: "entryUrl", description: "List page URL.", required: true },
            { name: "rowSelector", description: "Selector that identifies result rows.", required: true },
            { name: "targetText", description: "Text to match in the target row. Required unless rowIndex is set." },
            { name: "columnSelector", description: "Optional selector for the text-bearing cell inside each row." },
            { name: "rowIndex", description: "Optional zero-based row index when targetText is omitted." },
            { name: "openSelector", description: "Optional selector for the link or button that opens the detail page." },
            { name: "downloadSelector", description: "Selector on the detail page that triggers the download. Required unless downloadUrl is set." },
            { name: "downloadUrl", description: "Optional direct download URL. Required unless downloadSelector is set." },
            { name: "filename", description: "Preferred download filename." },
            { name: "extractSelector", description: "Selector to extract from on the detail page.", required: true },
            { name: "extractMode", description: "Extraction mode, for example auto/links/tables/page_text." },
            { name: "outputPath", description: "Where to save the final run outputs JSON.", required: true },
        ],
        workflow: {
            name: "Business List Detail Download And Extract",
            entryUrl: "{{input.entryUrl}}",
            actions: [
                { type: "open_list", url: "{{input.entryUrl}}", active: true },
                {
                    type: "open_detail",
                    target: {
                        rowSelector: "{{input.rowSelector}}",
                        columnSelector: "{{input.columnSelector}}",
                        text: "{{input.targetText}}",
                        rowIndex: "{{input.rowIndex}}",
                        openSelector: "{{input.openSelector}}",
                    },
                },
                {
                    type: "download",
                    selector: "{{input.downloadSelector}}",
                    url: "{{input.downloadUrl}}",
                    filename: "{{input.filename}}",
                    wait: true,
                    outputKey: "download",
                },
                {
                    type: "extract",
                    selector: "{{input.extractSelector}}",
                    mode: "{{input.extractMode}}",
                    outputKey: "extract",
                },
                {
                    type: "save_output",
                    format: "json",
                    path: "{{input.outputPath}}",
                    source: "{{run.outputs}}",
                    outputKey: "savedOutput",
                },
            ],
        },
    },
];
function loadCustomRpaTemplates() {
    const results = [];
    if (!existsSync(CUSTOM_TEMPLATES_DIR))
        return results;
    let entries;
    try {
        entries = readdirSync(CUSTOM_TEMPLATES_DIR).filter((f) => f.endsWith(".json"));
    }
    catch (_) {
        return results;
    }
    for (const file of entries) {
        try {
            const raw = readFileSync(join(CUSTOM_TEMPLATES_DIR, file), "utf-8");
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object")
                continue;
            const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
            if (!name) {
                logDebug(`Custom template ${file}: missing or empty "name" field, skipped.`);
                continue;
            }
            const workflow = parsed.workflow;
            if (!workflow || typeof workflow !== "object" || !Array.isArray(workflow.actions)) {
                logDebug(`Custom template ${file}: missing workflow.actions[], skipped.`);
                continue;
            }
            results.push({
                name,
                title: typeof parsed.title === "string" ? parsed.title : name,
                description: typeof parsed.description === "string" ? parsed.description : "",
                inputs: Array.isArray(parsed.inputs) ? parsed.inputs : [],
                inputSchema: parsed.inputSchema && typeof parsed.inputSchema === "object" ? parsed.inputSchema : undefined,
                workflow,
            });
        }
        catch (err) {
            logDebug(`Custom template ${file}: failed to load — ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    return results;
}
function getAllRpaTemplates() {
    const custom = loadCustomRpaTemplates();
    const customNames = new Set(custom.map((t) => t.name));
    const builtin = RPA_TEMPLATES.filter((t) => !customNames.has(t.name));
    return [...builtin, ...custom];
}
function resolveNamedRpaTemplateWorkflow(template, input, options) {
    validateRpaTemplateInput(template, input, { allowPlaceholder: options?.preserveUnknown === true });
    const resolvedWorkflow = resolveTemplateValue(template.workflow, { input }, { preserveUnknown: options?.preserveUnknown !== false, inputOnly: true });
    if (template.inputSchema && !resolvedWorkflow?.inputSchema) {
        resolvedWorkflow.inputSchema = cloneJsonSafe(template.inputSchema);
    }
    return normalizeRpaWorkflow(resolvedWorkflow, options?.callDepth ?? 0);
}
function listRpaTemplates() {
    const custom = loadCustomRpaTemplates();
    const customNames = new Set(custom.map((t) => t.name));
    const builtinMapped = RPA_TEMPLATES.filter((t) => !customNames.has(t.name)).map((template) => ({
        name: template.name,
        title: template.title,
        description: template.description,
        inputs: template.inputs,
        workflow: template.workflow,
        source: "builtin",
    }));
    const customMapped = custom.map((template) => ({
        name: template.name,
        title: template.title,
        description: template.description,
        inputs: template.inputs,
        workflow: template.workflow,
        source: "custom",
    }));
    return [...builtinMapped, ...customMapped];
}
function resolveRpaWorkflowInput(workflowInput, input) {
    if (typeof workflowInput === "string" && workflowInput.trim()) {
        const allTemplates = getAllRpaTemplates();
        const template = allTemplates.find((entry) => entry.name === workflowInput.trim());
        if (!template) {
            throw new Error(`Unknown RPA workflow template: ${workflowInput}`);
        }
        return resolveNamedRpaTemplateWorkflow(template, input, { preserveUnknown: false });
    }
    return normalizeRpaWorkflow(workflowInput);
}
function buildRpaRunActionId(action, index) {
    return safeIdPart(action.id || `${action.type}-${index + 1}`, `${action.type}-${index + 1}`);
}
function buildRpaRunActionRecords(runId, workflow) {
    return workflow.actions.map((action, index) => ({
        index,
        id: buildRpaRunActionId(action, index),
        type: resolvedString(action.type),
        label: resolvedString(action.label),
        taskId: `${safeIdPart(runId, "run")}--action-${String(index + 1).padStart(2, "0")}`,
        status: "pending",
        attemptCount: 0,
    }));
}
function reconcileRpaRunActionRecords(runId, workflow, actions) {
    const expected = buildRpaRunActionRecords(runId, workflow);
    return expected.map((entry, index) => {
        const current = Array.isArray(actions) ? actions[index] : null;
        if (!current || current.type !== entry.type || current.id !== entry.id || current.taskId !== entry.taskId) {
            return entry;
        }
        return {
            ...entry,
            status: current.status ?? entry.status,
            startedAt: current.startedAt,
            finishedAt: current.finishedAt,
            attemptCount: Number.isFinite(current.attemptCount) ? Number(current.attemptCount) : entry.attemptCount,
            lastError: current.lastError,
            result: cloneJsonSafe(current.result),
        };
    });
}
function prepareLoopResumeState(record) {
    const loopStack = Array.isArray(record.outputs?._loopStack) ? record.outputs._loopStack : [];
    const frame = loopStack.length > 0 ? loopStack[loopStack.length - 1] : null;
    if (!frame || !Number.isFinite(frame.forEachIndex))
        return null;
    const endForEachIndex = findMatchingEndForEach(record.workflow.actions, Number(frame.forEachIndex));
    if (endForEachIndex < 0)
        return null;
    const loopBodyStart = Number(frame.forEachIndex) + 1;
    const currentActionIndex = Number.isFinite(record.currentAction) ? Number(record.currentAction) : null;
    const resumeIndex = currentActionIndex != null && currentActionIndex >= loopBodyStart && currentActionIndex <= endForEachIndex
        ? currentActionIndex
        : loopBodyStart;
    for (let index = resumeIndex; index <= endForEachIndex; index++) {
        const actionRecord = record.actions[index];
        if (!actionRecord)
            continue;
        actionRecord.status = "pending";
        actionRecord.startedAt = undefined;
        actionRecord.finishedAt = undefined;
        actionRecord.lastError = undefined;
        actionRecord.result = undefined;
        if (Array.isArray(record.stepArtifacts)) {
            delete record.stepArtifacts[index];
        }
    }
    return resumeIndex;
}
function shouldSkipRpaActionOnResume(actionRecord) {
    if (!actionRecord)
        return false;
    return actionRecord.status === "completed" || actionRecord.status === "skipped" || actionRecord.result?.continuedAfterError === true;
}
function getPersistedRpaContinuedErrorCount(record) {
    return Math.max(0, resolvedNumber(record.outputs?.continuedErrorCount) || 0);
}
function markRpaActionSkipped(record, index, reason, finishedAt = nowIso()) {
    const action = record.workflow.actions[index];
    const actionRecord = record.actions[index];
    if (!action || !actionRecord)
        return;
    if (actionRecord.status === "completed" || actionRecord.status === "skipped")
        return;
    actionRecord.status = "skipped";
    actionRecord.startedAt = actionRecord.startedAt || finishedAt;
    actionRecord.finishedAt = finishedAt;
    actionRecord.lastError = undefined;
    actionRecord.result = { skipped: true, reason };
    setRpaStepArtifact(record, {
        index,
        actionId: actionRecord.id,
        actionType: actionRecord.type,
        label: actionRecord.label || resolvedString(action.label) || actionRecord.type,
        startedAt: actionRecord.startedAt,
        finishedAt,
        result: { skipped: true, reason },
    });
    appendRpaRunEvent(record.runId, {
        type: "action_skipped",
        index,
        actionType: actionRecord.type,
        reason,
    });
    const hookPayload = cloneJsonSafe({
        event: "rpa_run.action_skipped",
        runId: record.runId,
        status: "skipped",
        actionIndex: index,
        action,
        actionRecord,
        result: { skipped: true, reason },
        run: record,
    });
    queueBestEffortTask(() => invokeRpaHook("after_action", hookPayload));
}
function markRpaActionRangeSkipped(record, startIndex, endIndex, reason, options) {
    if (!Number.isFinite(startIndex) || !Number.isFinite(endIndex) || endIndex < startIndex)
        return;
    const exclusions = new Set(Array.isArray(options?.exclude) ? options.exclude : []);
    const finishedAt = nowIso();
    for (let index = startIndex; index <= endIndex; index++) {
        if (exclusions.has(index))
            continue;
        markRpaActionSkipped(record, index, reason, finishedAt);
    }
}
function hasCompatibleRpaRunActionRecords(runId, workflow, actions) {
    if (!Array.isArray(actions))
        return false;
    const expected = buildRpaRunActionRecords(runId, workflow);
    if (actions.length !== expected.length)
        return false;
    return expected.every((entry, index) => {
        const current = actions[index];
        return current?.id === entry.id && current?.type === entry.type && current?.taskId === entry.taskId;
    });
}
function createRpaRunRecord({ runId, workflow, input, contextId, profileId, hostId, profileLabel, lockId, }) {
    const timestamp = nowIso();
    return {
        runId,
        workflowName: workflow.name || "RPA Workflow",
        backend: "native",
        storageSessionId: sessionId,
        profileId: profileId ?? null,
        hostId: hostId ?? null,
        profileLabel: profileLabel ?? null,
        lockId: lockId ?? null,
        contextId,
        createdAt: timestamp,
        updatedAt: timestamp,
        status: "pending",
        workflow,
        input: cloneJsonSafe(input) || {},
        outputs: {},
        artifacts: [],
        stepArtifacts: [],
        actions: buildRpaRunActionRecords(runId, workflow),
        currentAction: null,
        compiledActions: [],
        lastError: undefined,
        failureKind: undefined,
        cancelRequested: false,
        needsLogin: false,
        startedBy: getRpaRunStartedBy(),
        eventLogPath: getRpaRunEventPath(runId),
    };
}
function createRpaDryRunPreview({ runId, workflow, input, contextId, scheduleAt, delayMs, }) {
    const record = createRpaRunRecord({
        runId,
        workflow,
        input,
        contextId,
        profileId: null,
        hostId: null,
        profileLabel: null,
        lockId: null,
    });
    record.dryRun = true;
    record.eventLogPath = null;
    record.status = "completed";
    record.startedAt = nowIso();
    record.finishedAt = nowIso();
    record.scheduledAt = scheduleAt ?? null;
    record.outputs = {
        dryRun: true,
        previewOnly: true,
        scheduleAt: scheduleAt ?? null,
        delayMs: Number.isFinite(delayMs) ? Number(delayMs) : null,
        actionCount: workflow.actions.length,
    };
    record.compiledActions = workflow.actions.map((action, index) => ({
        index,
        step: buildRpaActionStep(action, index, contextId, { hostId: null, profileId: null, allowLaunch: false }),
    }));
    return record;
}
function buildRpaRuntimeContext(record, actionIndex) {
    const lastAction = actionIndex > 0 ? record.actions[actionIndex - 1] : null;
    const loopStack = Array.isArray(record.outputs?._loopStack) ? record.outputs._loopStack : [];
    const currentLoop = loopStack.length > 0 ? loopStack[loopStack.length - 1] : null;
    const ctx = {
        input: cloneJsonSafe(record.input) || {},
        workflow: cloneJsonSafe(record.workflow) || {},
        run: {
            runId: record.runId,
            status: record.status,
            outputs: cloneJsonSafe(record.outputs) || {},
            artifacts: cloneJsonSafe(record.artifacts) || [],
            profileId: record.profileId ?? null,
            contextId: record.contextId ?? null,
            currentAction: actionIndex,
        },
        lastAction: cloneJsonSafe(lastAction) || null,
        actions: cloneJsonSafe(record.actions) || [],
    };
    // Expose loop variables: {{loop.item}}, {{loop.index}}, {{loop.items}}, {{loop.length}}
    if (currentLoop) {
        ctx.loop = {
            item: cloneJsonSafe(currentLoop.item),
            index: currentLoop.index ?? 0,
            items: cloneJsonSafe(currentLoop.items),
            length: Array.isArray(currentLoop.items) ? currentLoop.items.length : 0,
        };
        // Also expose as a named variable: {{<as>.item}} or just {{<as>}}
        if (currentLoop.as && typeof currentLoop.as === "string") {
            ctx[currentLoop.as] = cloneJsonSafe(currentLoop.item);
        }
    }
    return ctx;
}
function buildRpaActionStep(action, actionIndex, contextId, options) {
    const captureAs = `rpaAction_${actionIndex + 1}`;
    return {
        tool: `rpa_${action.type}`,
        label: resolvedString(action.label) || `RPA ${action.type}`,
        captureAs,
        args: {
            ...cloneJsonSafe(action),
            contextId,
            __rpaHostId: options?.hostId || null,
            __rpaProfileId: options?.profileId || null,
            __rpaAllowLaunch: options?.allowLaunch !== false,
        },
    };
}
function getRpaActionRetryPolicy(workflow, action) {
    const actionPolicy = normalizeRpaRetryPolicy(action.retryPolicy);
    const workflowPolicy = normalizeRpaRetryPolicy(workflow.retryPolicy);
    const RETRYABLE_ACTIONS = ["open_detail", "download", "extract", "click", "type", "select", "check", "uncheck", "wait_for", "hover", "focus", "set_file_input"];
    const defaultAttempts = RETRYABLE_ACTIONS.includes(action.type) ? 2 : 1;
    const defaultWaitMs = RETRYABLE_ACTIONS.includes(action.type) ? 300 : 0;
    return {
        attempts: Math.max(1, actionPolicy?.attempts ?? workflowPolicy?.attempts ?? defaultAttempts),
        waitMs: Math.max(0, actionPolicy?.waitMs ?? workflowPolicy?.waitMs ?? defaultWaitMs),
    };
}
function isTerminalRpaStatus(status) {
    return ["completed", "completed_with_errors", "failed", "cancelled", "login_required"].includes(status);
}
function createRpaArtifact(kind, value) {
    return {
        kind,
        createdAt: nowIso(),
        tool: "rpa",
        ...value,
    };
}
/**
 * Best-effort screenshot capture when an RPA action fails.
 * Returns the artifact record if successful, or null on any error.
 */
async function captureRpaStepScreenshot(record, actionIndex, requestOptions, activeTabId = resolvedNumber(record.outputs?.activeTabId), kind = "failure") {
    try {
        if (!Number.isFinite(activeTabId))
            return null;
        const screenshotResult = unwrapToolContent(await toolRequest("screenshot", { tabId: activeTabId }, requestOptions));
        const dataUrl = resolvedString(screenshotResult?.dataUrl || screenshotResult);
        if (!dataUrl || !dataUrl.startsWith("data:"))
            return null;
        const filePath = resolveArtifactPath(undefined, sessionId, `rpa-${kind}-step${actionIndex + 1}-${randomUUID()}`, "png");
        const written = writeDataUrlArtifact(filePath, dataUrl);
        return createRpaArtifact("screenshot", {
            path: written.path,
            filename: `${kind}-step${actionIndex + 1}.png`,
            value: { failureCapture: kind === "failure", actionIndex, sizeBytes: written.sizeBytes },
        });
    }
    catch (_) {
        return null;
    }
}
function looksLikeLoginUrl(url) {
    const value = typeof url === "string" ? url.trim() : "";
    if (!value)
        return false;
    return /(?:^|\/)(sign[_-]?in|login|auth)(?:$|[/?#_-])/i.test(value);
}
function getRpaActionToolRequestOptions(args) {
    return {
        contextId: normalizeContextIdInput(args.contextId),
        hostId: resolvedString(args.__rpaHostId) || null,
        profileId: resolvedString(args.__rpaProfileId) || null,
        allowLaunch: resolvedBoolean(args.__rpaAllowLaunch) !== false,
    };
}
function stripRpaInternalArgs(args) {
    const next = { ...(args || {}) };
    delete next.__rpaHostId;
    delete next.__rpaProfileId;
    delete next.__rpaAllowLaunch;
    return next;
}
async function listCurrentTabsForContext(contextId, options) {
    const tabs = unwrapToolContent(await toolRequest("get_tabs", {}, { ...(options || {}), contextId }));
    return Array.isArray(tabs) ? tabs : [];
}
async function getTabInfoForContext(tabId, contextId, options) {
    const tabs = await listCurrentTabsForContext(contextId, options);
    return tabs.find((tab) => Number(tab?.id) === Number(tabId)) || null;
}
async function ensureRpaTabInfo(tabId, contextId, options) {
    const tab = await getTabInfoForContext(tabId, contextId, options);
    const url = typeof tab?.url === "string" ? tab.url : null;
    if (looksLikeLoginUrl(url)) {
        throw new RpaLoginRequiredError(`The workflow reached a login page (${url}).`);
    }
    return {
        tabId,
        url,
        title: typeof tab?.title === "string" ? tab.title : null,
    };
}
async function resolveRpaTargetSelector(target, args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const expression = `(element, args) => {
    const targetDef = args || {};
    const isString = (value) => typeof value === "string" && value.trim().length > 0;
    const escapeIdentifier = (value) =>
      String(value || "").replace(/[^a-zA-Z0-9_-]/g, (char) => "\\\\" + char);
    const buildSelector = (element) => {
      if (!element || !(element instanceof Element)) return null;
      if (element.id) return "#" + escapeIdentifier(element.id);
      const parts = [];
      let current = element;
      while (current && current !== document.body && current instanceof Element) {
        const tag = (current.localName || "div").toLowerCase();
        const parent = current.parentElement;
        let part = tag;
        if (parent) {
          const siblings = Array.from(parent.children).filter((entry) => entry.localName === current.localName);
          if (siblings.length > 1) {
            part += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
          }
        }
        parts.unshift(part);
        current = parent;
      }
      return parts.join(" > ");
    };
    const normalize = (value, caseSensitive) => (caseSensitive ? value : value.toLocaleLowerCase());
    const rowSelector =
      isString(targetDef.rowSelector) ? String(targetDef.rowSelector).trim() : "a, button, [role='button'], tr, article, li, .card";
    const rows = Array.from(document.querySelectorAll(rowSelector));
    const exact = targetDef.exact === true;
    const caseSensitive = targetDef.caseSensitive === true;
    const expectedText = isString(targetDef.text) ? String(targetDef.text).trim() : "";
    const columnSelector = isString(targetDef.columnSelector) ? String(targetDef.columnSelector).trim() : "";
    const openSelector = isString(targetDef.openSelector) ? String(targetDef.openSelector).trim() : "";
    const rowIndex = Number.isFinite(Number(targetDef.rowIndex)) ? Number(targetDef.rowIndex) : null;
    let matchedRow = null;
    if (targetDef.mode === "nth_result" || rowIndex != null) {
      matchedRow = rowIndex != null ? rows[rowIndex] || null : null;
    } else {
      const needle = normalize(expectedText, caseSensitive);
      matchedRow =
        rows.find((row) => {
          const source = columnSelector ? row.querySelector(columnSelector) : row;
          const text = normalize((source?.textContent || "").trim(), caseSensitive);
          if (!needle) return false;
          return exact ? text === needle : text.includes(needle);
        }) || null;
    }
    if (!matchedRow) {
      return { selector: null, matchedText: null };
    }
    let targetElement = null;
    if (openSelector) {
      targetElement = matchedRow.querySelector(openSelector);
    }
    if (!targetElement) {
      if (matchedRow.matches("a, button, [role='button']")) targetElement = matchedRow;
      else targetElement = matchedRow.querySelector("a, button, [role='button']") || matchedRow;
    }
    return {
      selector: buildSelector(targetElement),
      matchedText: (matchedRow.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 400),
    };
  }`;
    const evaluation = unwrapToolContent(await toolRequest("evaluate", {
        tabId: args.tabId,
        expression,
        args: target,
    }, requestOptions));
    const payload = typeof evaluation === "string" ? JSON.parse(evaluation) : evaluation;
    const selector = resolvedString(payload?.selector);
    if (!selector) {
        throw new Error("Could not resolve a clickable selector for the requested target");
    }
    return {
        selector,
        matchedText: resolvedString(payload?.matchedText) || null,
    };
}
async function waitForDetailNavigation(beforeTabs, sourceTabId, beforeUrl, beforeTitle, contextId, timeoutMs, options) {
    const deadline = Date.now() + Math.max(800, Number(timeoutMs) || 5000);
    while (Date.now() < deadline) {
        await sleep(250);
        const tabs = await listCurrentTabsForContext(contextId, options);
        const beforeIds = new Set(beforeTabs.map((tab) => Number(tab?.id)));
        const newTab = tabs.find((tab) => Number.isFinite(tab?.id) && !beforeIds.has(Number(tab.id)));
        if (newTab && Number.isFinite(newTab.id)) {
            const next = await ensureRpaTabInfo(Number(newTab.id), contextId, options);
            return { ...next, openedNewTab: true };
        }
        const current = tabs.find((tab) => Number(tab?.id) === Number(sourceTabId)) || null;
        const currentUrl = typeof current?.url === "string" ? current.url : null;
        const currentTitle = typeof current?.title === "string" ? current.title : null;
        if ((currentUrl && currentUrl !== beforeUrl) || (currentTitle && currentTitle !== beforeTitle)) {
            const next = await ensureRpaTabInfo(sourceTabId, contextId, options);
            return { ...next, openedNewTab: false };
        }
    }
    const fallback = await ensureRpaTabInfo(sourceTabId, contextId, options);
    return { ...fallback, openedNewTab: false };
}
async function executeRpaOpenList(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const url = resolvedString(actionArgs.url);
    const requestedTabId = resolvedNumber(actionArgs.tabId);
    const active = resolvedBoolean(actionArgs.active) !== false;
    let tabId;
    if (Number.isFinite(requestedTabId) && url) {
        await toolRequest("navigate", { tabId: requestedTabId, url }, requestOptions);
        tabId = Number(requestedTabId);
    }
    else if (Number.isFinite(requestedTabId)) {
        tabId = Number(requestedTabId);
    }
    else {
        const opened = unwrapToolContent(await toolRequest("open_tab", { url, active }, requestOptions));
        const openedTabId = resolvedNumber(opened?.tabId ?? opened?.content?.tabId);
        if (!Number.isFinite(openedTabId)) {
            throw new Error("open_list could not determine the active tab");
        }
        tabId = Number(openedTabId);
    }
    const info = await ensureRpaTabInfo(tabId, contextId, requestOptions);
    return {
        actionType: "open_list",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        outputs: {
            listTabId: info.tabId,
            activeTabId: info.tabId,
            listUrl: info.url,
            activeUrl: info.url,
        },
    };
}
async function executeRpaFilter(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("filter requires tabId");
    const selector = resolvedString(actionArgs.selector);
    if (!selector)
        throw new Error("filter requires selector");
    const text = resolvedString(actionArgs.text);
    if (text !== undefined) {
        await toolRequest("type", { tabId, selector, text, clear: resolvedBoolean(actionArgs.clear) !== false }, requestOptions);
    }
    const submitSelector = resolvedString(actionArgs.submitSelector);
    const submitKey = resolvedString(actionArgs.submitKey);
    if (submitSelector) {
        await toolRequest("click", { tabId, selector: submitSelector }, requestOptions);
    }
    else if (submitKey) {
        await toolRequest("press_key", { tabId, key: submitKey }, requestOptions);
    }
    const waitMs = resolvedNumber(actionArgs.waitMs);
    if (Number.isFinite(waitMs) && waitMs > 0) {
        await toolRequest("wait", { tabId, ms: waitMs }, requestOptions);
    }
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "filter",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        outputs: {
            activeTabId: info.tabId,
            activeUrl: info.url,
            lastFilter: {
                selector,
                text: text ?? null,
            },
        },
    };
}
async function executeRpaOpenDetail(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("open_detail requires tabId");
    const target = normalizeRpaTargetDefinition(actionArgs.target);
    const selector = resolvedString(actionArgs.selector);
    let clickableSelector = selector;
    let matchedText = null;
    if (!clickableSelector) {
        if (!target)
            throw new Error("open_detail requires selector or target");
        const resolved = await resolveRpaTargetSelector(target, { tabId: Number(tabId), contextId, ...requestOptions });
        clickableSelector = resolved.selector;
        matchedText = resolved.matchedText;
    }
    const beforeTabs = await listCurrentTabsForContext(contextId, requestOptions);
    const beforeInfo = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    await toolRequest("click", { tabId, selector: clickableSelector }, requestOptions);
    const next = await waitForDetailNavigation(beforeTabs, Number(tabId), beforeInfo.url, beforeInfo.title, contextId, resolvedNumber(actionArgs.timeoutMs), requestOptions);
    return {
        actionType: "open_detail",
        tabId: next.tabId,
        url: next.url,
        title: next.title,
        data: {
            openedNewTab: next.openedNewTab,
            matchedText,
            selector: clickableSelector,
        },
        outputs: {
            activeTabId: next.tabId,
            detailTabId: next.tabId,
            activeUrl: next.url,
            detailUrl: next.url,
            lastTargetText: matchedText,
        },
    };
}
async function executeRpaDownload(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (Number.isFinite(tabId)) {
        await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    }
    const selector = resolvedString(actionArgs.selector);
    const url = resolvedString(actionArgs.url);
    if (!selector && !url)
        throw new Error("download requires selector or url");
    const result = unwrapToolContent(await toolRequest("download", {
        tabId,
        selector,
        url,
        wait: resolvedBoolean(actionArgs.wait) !== false,
        filename: resolvedString(actionArgs.filename),
        index: actionArgs.index, timeoutMs: actionArgs.timeoutMs, pollMs: actionArgs.pollMs,
        conflictAction: actionArgs.conflictAction, saveAs: actionArgs.saveAs,
        downloadTimeoutMs: resolvedNumber(actionArgs.downloadTimeoutMs),
    }, requestOptions));
    const path = resolvedString(result?.path || result?.item?.filename || result?.item?.path);
    return {
        actionType: "download",
        data: result,
        tabId: Number.isFinite(tabId) ? Number(tabId) : null,
        path: path || null,
        artifacts: [
            createRpaArtifact("download", {
                filename: resolvedString(result?.item?.filename) || undefined,
                path: path || undefined,
                value: cloneJsonSafe(result),
            }),
        ],
    };
}
async function executeRpaExtract(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (Number.isFinite(tabId)) {
        await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    }
    const result = await runBrowserExtract({
        ...actionArgs,
        contextId,
        tabId,
        selector: normalizeSelectorInput(actionArgs.selector, actionArgs.locator),
    }, requestOptions);
    return {
        actionType: "extract",
        data: result,
        tabId: Number.isFinite(tabId) ? Number(tabId) : null,
    };
}
function csvEscape(value) {
    const text = value == null ? "" : String(value);
    if (/[",\n]/.test(text)) {
        return `"${text.replace(/"/g, '""')}"`;
    }
    return text;
}
function serializeCsvRows(value) {
    const rows = Array.isArray(value) ? value : [value];
    const objects = rows.map((row) => (row && typeof row === "object" && !Array.isArray(row) ? row : { value: row }));
    const headers = Array.from(new Set(objects.flatMap((row) => Object.keys(row))));
    const lines = [headers.join(",")];
    for (const row of objects) {
        lines.push(headers.map((header) => csvEscape(row[header])).join(","));
    }
    return { text: lines.join("\n"), rows: objects.length };
}
async function executeRpaSaveOutput(args) {
    const format = resolvedString(args.format) || "json";
    const append = resolvedBoolean(args.append) === true;
    const value = cloneJsonSafe(args.value ?? args.source ?? args.data ?? args.output);
    const filePath = resolveArtifactPath(resolvedString(args.path), sessionId, "rpa-output", format === "csv" ? "csv" : format === "jsonl" ? "jsonl" : "json");
    mkdirSync(dirname(filePath), { recursive: true });
    let sizeBytes = 0;
    if (format === "jsonl") {
        const rows = Array.isArray(value) ? value : [value];
        const text = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
        if (append && existsSync(filePath)) {
            appendFileSync(filePath, text, "utf8");
            sizeBytes = statSync(filePath).size;
        }
        else {
            writeFileSync(filePath, text, "utf8");
            sizeBytes = Buffer.byteLength(text, "utf8");
        }
    }
    else if (format === "csv") {
        const serialized = serializeCsvRows(value);
        const text = serialized.text + "\n";
        if (append && existsSync(filePath)) {
            const existing = readFileSync(filePath, "utf8").trimEnd();
            const existingLines = existing ? existing.split(/\r?\n/) : [];
            const nextLines = text.trimEnd().split(/\r?\n/);
            const merged = existingLines.length ? [existingLines[0], ...existingLines.slice(1), ...nextLines.slice(1)] : nextLines;
            writeFileSync(filePath, merged.join("\n") + "\n", "utf8");
            sizeBytes = statSync(filePath).size;
        }
        else {
            writeFileSync(filePath, text, "utf8");
            sizeBytes = Buffer.byteLength(text, "utf8");
        }
    }
    else {
        if (append && existsSync(filePath)) {
            let existing = null;
            try {
                existing = JSON.parse(readFileSync(filePath, "utf8"));
            }
            catch {
                existing = null;
            }
            const merged = Array.isArray(existing)
                ? [...existing, ...(Array.isArray(value) ? value : [value])]
                : Array.isArray(value)
                    ? value
                    : value;
            sizeBytes = writeArtifactJson(filePath, merged).sizeBytes;
        }
        else {
            sizeBytes = writeArtifactJson(filePath, value).sizeBytes;
        }
    }
    return {
        actionType: "save_output",
        path: filePath,
        format,
        sizeBytes,
        data: {
            path: filePath,
            format,
            sizeBytes,
        },
        artifacts: [
            createRpaArtifact("other", {
                path: filePath,
                value: { format, sizeBytes },
            }),
        ],
    };
}
async function executeRpaMarkComplete(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("mark_complete requires tabId");
    const selector = resolvedString(actionArgs.selector);
    if (!selector)
        throw new Error("mark_complete requires selector");
    await toolRequest("click", { tabId, selector }, requestOptions);
    const waitMs = resolvedNumber(actionArgs.waitMs);
    if (Number.isFinite(waitMs) && waitMs > 0) {
        await toolRequest("wait", { tabId, ms: waitMs }, requestOptions);
    }
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "mark_complete",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        outputs: {
            activeTabId: info.tabId,
            activeUrl: info.url,
            markCompleteSelector: selector,
        },
    };
}
// ── Generic RPA action executors ──────────────────────────────────
async function executeRpaNavigate(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const url = resolvedString(actionArgs.url);
    if (!url)
        throw new Error("navigate requires url");
    const tabId = resolvedNumber(actionArgs.tabId);
    if (Number.isFinite(tabId)) {
        await toolRequest("navigate", { tabId, url }, requestOptions);
        const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
        return {
            actionType: "navigate", tabId: info.tabId, url: info.url, title: info.title,
            outputs: { activeTabId: info.tabId, activeUrl: info.url },
        };
    }
    const opened = unwrapToolContent(await toolRequest("open_tab", { url, active: true }, requestOptions));
    const openedTabId = resolvedNumber(opened?.tabId ?? opened?.content?.tabId);
    if (!Number.isFinite(openedTabId))
        throw new Error("navigate could not determine the active tab");
    const info = await ensureRpaTabInfo(Number(openedTabId), contextId, requestOptions);
    return {
        actionType: "navigate", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaClick(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("click requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("click requires selector or locator");
    await toolRequest("click", { tabId, selector, index: actionArgs.index, timeoutMs: actionArgs.timeoutMs, pollMs: actionArgs.pollMs }, requestOptions);
    const waitMs = resolvedNumber(actionArgs.waitMs);
    if (Number.isFinite(waitMs) && waitMs > 0) {
        await toolRequest("wait", { tabId, ms: waitMs }, requestOptions);
    }
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "click", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaType(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("type requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("type requires selector or locator");
    const text = actionArgs.text;
    if (typeof text !== "string")
        throw new Error("type requires text");
    await toolRequest("type", {
        tabId, selector, text, index: actionArgs.index, timeoutMs: actionArgs.timeoutMs, pollMs: actionArgs.pollMs,
        clear: resolvedBoolean(actionArgs.clear) !== false,
    }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "type", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaWaitFor(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    const ms = resolvedNumber(actionArgs.ms) || resolvedNumber(actionArgs.waitMs);
    const timeoutMs = resolvedNumber(actionArgs.timeoutMs) || 10000;
    const workflowDeadline = resolvedNumber(args.__rpaDeadline) ?? Infinity;
    if (selector && Number.isFinite(tabId)) {
        // Wait for a selector to appear by polling query
        const deadline = Math.min(Date.now() + timeoutMs, workflowDeadline);
        const pollInterval = resolvedNumber(actionArgs.pollMs) || 250;
        let found = false;
        while (Date.now() < deadline) {
            try {
                const result = unwrapToolContent(await toolRequest("query", { tabId, selector, limit: 1 }, requestOptions));
                if (result && (Array.isArray(result) ? result.length > 0 : result.count > 0 || result.textContent)) {
                    found = true;
                    break;
                }
            }
            catch (_) {
                // selector not found yet, keep polling
            }
            await sleep(Math.min(pollInterval, Math.max(0, deadline - Date.now())));
        }
        if (!found)
            throw new Error(`wait_for: selector "${selector}" not found within ${timeoutMs}ms`);
        const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
        return {
            actionType: "wait_for", tabId: info.tabId, url: info.url, title: info.title,
            data: { selector, found: true },
            outputs: { activeTabId: info.tabId, activeUrl: info.url },
        };
    }
    else if (Number.isFinite(ms) && ms > 0) {
        // Static wait
        await sleep(Math.min(ms, Math.max(0, workflowDeadline - Date.now())));
        if (Date.now() >= workflowDeadline)
            throw new Error("Workflow deadline reached during wait_for");
        const result = { actionType: "wait_for", data: { ms } };
        if (Number.isFinite(tabId)) {
            const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
            result.tabId = info.tabId;
            result.url = info.url;
            result.title = info.title;
            result.outputs = { activeTabId: info.tabId, activeUrl: info.url };
        }
        return result;
    }
    else {
        throw new Error("wait_for requires either (selector + tabId) or ms");
    }
}
async function executeRpaSelect(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("select requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("select requires selector or locator");
    const selectArgs = { tabId, selector, index: actionArgs.index, timeoutMs: actionArgs.timeoutMs, pollMs: actionArgs.pollMs };
    if (actionArgs.value !== undefined)
        selectArgs.value = actionArgs.value;
    if (actionArgs.label !== undefined)
        selectArgs.label = actionArgs.label;
    if (actionArgs.optionIndex !== undefined)
        selectArgs.optionIndex = resolvedNumber(actionArgs.optionIndex);
    await toolRequest("select", selectArgs, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "select", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaPressKey(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    const key = resolvedString(actionArgs.key);
    if (!key)
        throw new Error("press_key requires key");
    await toolRequest("press_key", { tabId, key }, requestOptions);
    const result = { actionType: "press_key" };
    if (Number.isFinite(tabId)) {
        const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
        result.tabId = info.tabId;
        result.url = info.url;
        result.title = info.title;
        result.outputs = { activeTabId: info.tabId, activeUrl: info.url };
    }
    return result;
}
async function executeRpaEvaluate(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("evaluate requires tabId");
    const expression = resolvedString(actionArgs.expression);
    if (!expression)
        throw new Error("evaluate requires expression");
    const evalArgs = { tabId, expression };
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (selector)
        evalArgs.selector = selector;
    if (actionArgs.args !== undefined)
        evalArgs.args = actionArgs.args;
    const evalResult = unwrapToolContent(await toolRequest("evaluate", evalArgs, requestOptions));
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "evaluate", tabId: info.tabId, url: info.url, title: info.title,
        data: evalResult,
        outputs: { activeTabId: info.tabId, activeUrl: info.url, lastEvalResult: cloneJsonSafe(evalResult) },
    };
}
async function executeRpaScreenshot(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("screenshot requires tabId");
    const screenshotArgs = { tabId };
    if (actionArgs.fullPage !== undefined)
        screenshotArgs.fullPage = resolvedBoolean(actionArgs.fullPage);
    if (actionArgs.path !== undefined)
        screenshotArgs.path = resolvedString(actionArgs.path);
    const screenshotResult = unwrapToolContent(await toolRequest("screenshot", screenshotArgs, requestOptions));
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    const resultPath = resolvedString(screenshotResult?.path || actionArgs.path);
    return {
        actionType: "screenshot", tabId: info.tabId, url: info.url, title: info.title,
        path: resultPath || null,
        data: screenshotResult,
        artifacts: resultPath
            ? [createRpaArtifact("screenshot", { path: resultPath })]
            : [],
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaScroll(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("scroll requires tabId");
    const scrollArgs = { tabId };
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (selector)
        scrollArgs.selector = selector;
    if (actionArgs.x !== undefined)
        scrollArgs.x = resolvedNumber(actionArgs.x);
    if (actionArgs.y !== undefined)
        scrollArgs.y = resolvedNumber(actionArgs.y);
    await toolRequest("scroll", scrollArgs, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "scroll", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaCheck(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("check requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("check requires selector or locator");
    await toolRequest("check", { tabId, selector }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "check", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaUncheck(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("uncheck requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("uncheck requires selector or locator");
    await toolRequest("uncheck", { tabId, selector }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "uncheck", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaHover(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("hover requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("hover requires selector or locator");
    await toolRequest("hover", { tabId, selector }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "hover", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaFocus(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("focus requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("focus requires selector or locator");
    await toolRequest("focus", { tabId, selector }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "focus", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
async function executeRpaSetFileInput(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("set_file_input requires tabId");
    const selector = normalizeSelectorInput(actionArgs.selector, actionArgs.locator);
    if (!selector)
        throw new Error("set_file_input requires selector or locator");
    const filePath = resolvedString(actionArgs.filePath);
    if (!filePath)
        throw new Error("set_file_input requires filePath");
    const file = buildFileUploadPayload(filePath, resolvedString(actionArgs.fileName), resolvedString(actionArgs.mimeType));
    await toolRequest("set_file_input", {
        selector,
        tabId,
        index: resolvedNumber(actionArgs.index),
        timeoutMs: resolvedNumber(actionArgs.timeoutMs),
        pollMs: resolvedNumber(actionArgs.pollMs),
        files: [file],
    }, requestOptions);
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "set_file_input", tabId: info.tabId, url: info.url, title: info.title,
        outputs: { activeTabId: info.tabId, activeUrl: info.url },
    };
}
function buildSemanticFormInventoryExpression() {
    return `(args) => {
    const clip = (value, max = 240) => String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style && style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    };
    const escapeIdentifier = (value) => String(value || "").replace(/[^a-zA-Z0-9_-]/g, (char) => "\\" + char);
    const buildSelector = (element) => {
      if (!element || !(element instanceof Element)) return null;
      if (element.id) return "#" + escapeIdentifier(element.id);
      const parts = [];
      let current = element;
      while (current && current !== document.body && current instanceof Element) {
        const tag = (current.localName || "div").toLowerCase();
        const parent = current.parentElement;
        let part = tag;
        if (current.getAttribute("name")) {
          part += '[name="' + String(current.getAttribute("name") || "").replace(/"/g, '\\"') + '"]';
        }
        if (parent) {
          const siblings = Array.from(parent.children).filter((entry) => entry.localName === current.localName);
          if (siblings.length > 1) {
            part += ":nth-of-type(" + (siblings.indexOf(current) + 1) + ")";
          }
        }
        parts.unshift(part);
        current = parent;
      }
      return parts.join(" > ");
    };
    const forms = Array.from(document.querySelectorAll("form"));
    const controls = Array.from(document.querySelectorAll("input, textarea, select, button"))
      .filter((el) => isVisible(el))
      .map((el) => {
        const form = el.closest("form");
        const labelNodes = [];
        if ("labels" in el && el.labels && typeof el.labels.length === "number") {
          labelNodes.push(...Array.from(el.labels || []));
        }
        if (el.id) {
          labelNodes.push(...Array.from(document.querySelectorAll('label[for="' + CSS.escape(el.id) + '"]')));
        }
        const labels = labelNodes.map((node) => clip(node.textContent || "", 120)).filter(Boolean);
        const text = clip(el.textContent || el.getAttribute("aria-label") || "", 160);
        return {
          selector: buildSelector(el),
          formIndex: form ? forms.indexOf(form) : -1,
          tag: (el.localName || "").toLowerCase(),
          type: clip(el.getAttribute("type") || "text", 40).toLowerCase(),
          name: clip(el.getAttribute("name") || "", 120),
          id: clip(el.id || "", 120),
          placeholder: clip(el.getAttribute("placeholder") || "", 120),
          ariaLabel: clip(el.getAttribute("aria-label") || "", 120),
          autocomplete: clip(el.getAttribute("autocomplete") || "", 80).toLowerCase(),
          labels,
          text,
          required: el.matches("[required], [aria-required='true']"),
          disabled: !!el.disabled,
          readOnly: !!el.readOnly,
          checked: !!el.checked
        };
      });
    return {
      title: document.title || "",
      url: location.href,
      controls,
      pageText: clip(document.body ? document.body.innerText || document.body.textContent || "" : "", 6000)
    };
  }`;
}
function parseEvaluatePayload(value) {
    if (typeof value === "string") {
        try {
            return JSON.parse(value);
        }
        catch {
            return value;
        }
    }
    return value;
}
function getCapSolverApiKey() {
    return envValue("CAPSOLVER_API_KEY")?.trim() || process.env.CAPSOLVER_API_KEY?.trim() || "";
}
async function callCapSolver(task) {
    const clientKey = getCapSolverApiKey();
    if (!clientKey) {
        throw new Error("CAPSOLVER_API_KEY is not configured");
    }
    const createResp = await fetch("https://api.capsolver.com/createTask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientKey, task }),
    });
    const createJson = await createResp.json();
    if (!createResp.ok || Number(createJson?.errorId || 0) !== 0 || !createJson?.taskId) {
        throw new Error(`CapSolver createTask failed: ${JSON.stringify(createJson)}`);
    }
    const taskId = String(createJson.taskId);
    const startedAt = Date.now();
    while (Date.now() - startedAt < 120000) {
        await sleep(3000);
        const pollResp = await fetch("https://api.capsolver.com/getTaskResult", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clientKey, taskId }),
        });
        const pollJson = await pollResp.json();
        if (!pollResp.ok || Number(pollJson?.errorId || 0) !== 0) {
            throw new Error(`CapSolver getTaskResult failed: ${JSON.stringify(pollJson)}`);
        }
        if (pollJson?.status === "processing")
            continue;
        if (pollJson?.status === "ready" && pollJson?.solution && typeof pollJson.solution === "object") {
            return { taskId, solution: cloneJsonSafe(pollJson.solution) || {} };
        }
    }
    throw new Error("CapSolver timed out waiting for solution");
}
function buildCaptchaInspectionExpression() {
    return `() => {
    const html = (document.documentElement?.outerHTML || "").toLowerCase();
    const siteKeyEl = document.querySelector('[data-sitekey], [data-site-key], [data-turnstile-sitekey]');
    const siteKey = siteKeyEl?.getAttribute('data-sitekey') || siteKeyEl?.getAttribute('data-site-key') || siteKeyEl?.getAttribute('data-turnstile-sitekey') || '';
    const callback = siteKeyEl?.getAttribute('data-callback') || '';
    const hasRecaptcha = /recaptcha|g-recaptcha/.test(html);
    const hasHCaptcha = /hcaptcha/.test(html);
    const hasTurnstile = /turnstile/.test(html);
    const vendor = hasRecaptcha ? 'recaptcha' : hasHCaptcha ? 'hcaptcha' : hasTurnstile ? 'turnstile' : '';
    return { captchaDetected: !!vendor, type: vendor, siteKey, callback, url: location.href };
  }`;
}
function buildCaptchaInjectionExpression() {
    return `(args) => {
    const token = String(args?.token || '');
    const vendor = String(args?.vendor || '');
    const callbackName = String(args?.callback || '');
    const fieldNames = vendor === 'hcaptcha'
      ? ['h-captcha-response', 'hcaptcha-response']
      : vendor === 'turnstile'
        ? ['cf-turnstile-response']
        : ['g-recaptcha-response'];
    const touched = [];
    for (const name of fieldNames) {
      let fields = Array.from(document.querySelectorAll('textarea[name="' + name + '"] , input[name="' + name + '"]'));
      if (!fields.length) {
        const hidden = document.createElement('textarea');
        hidden.name = name;
        hidden.style.display = 'none';
        (document.body || document.documentElement).appendChild(hidden);
        fields = [hidden];
      }
      for (const field of fields) {
        field.value = token;
        field.textContent = token;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        touched.push(name);
      }
    }
    if (callbackName && typeof window[callbackName] === 'function') {
      try { window[callbackName](token); } catch (_) {}
    }
    return { tokenInjected: true, touchedFields: touched, callbackInvoked: !!callbackName };
  }`;
}
function buildCaptchaVerificationExpression() {
    return `(args) => {
    const vendor = String(args?.vendor || '');
    const expectedToken = String(args?.token || '');
    const fieldNames = vendor === 'hcaptcha'
      ? ['h-captcha-response', 'hcaptcha-response']
      : vendor === 'turnstile'
        ? ['cf-turnstile-response']
        : ['g-recaptcha-response'];
    const values = [];
    for (const name of fieldNames) {
      for (const field of Array.from(document.querySelectorAll('textarea[name="' + name + '"] , input[name="' + name + '"]'))) {
        const value = String(field.value || field.textContent || '');
        if (value) values.push({ name, valueLength: value.length, matchesToken: expectedToken ? value === expectedToken : false });
      }
    }
    const tokenMatched = values.some((entry) => entry.matchesToken === true);
    return { tokenPresent: values.length > 0, tokenMatched, values };
  }`;
}
function buildSubmitCandidatesExpression() {
    return `(args) => {
    const clip = (value, max = 160) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
    const isVisible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style && style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0;
    };
    const escapeIdentifier = (value) => String(value || '').replace(/[^a-zA-Z0-9_-]/g, (char) => '\\' + char);
    const buildSelector = (element) => {
      if (!element || !(element instanceof Element)) return null;
      if (element.id) return '#' + escapeIdentifier(element.id);
      const parts = [];
      let current = element;
      while (current && current !== document.body && current instanceof Element) {
        const tag = (current.localName || 'div').toLowerCase();
        const parent = current.parentElement;
        let part = tag;
        if (parent) {
          const siblings = Array.from(parent.children).filter((entry) => entry.localName === current.localName);
          if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')';
        }
        parts.unshift(part);
        current = parent;
      }
      return parts.join(' > ');
    };
    const forms = Array.from(document.querySelectorAll('form'));
    const activeFormIndex = Number.isFinite(args?.activeFormIndex) ? Number(args.activeFormIndex) : null;
    const candidates = Array.from(document.querySelectorAll("button, input[type='submit'], input[type='button'], [role='button']"))
      .filter((el) => isVisible(el))
      .map((el) => {
        const form = el.closest('form');
        const formIndex = form ? forms.indexOf(form) : -1;
        const text = clip(el.textContent || el.getAttribute('value') || el.getAttribute('aria-label') || '');
        return { selector: buildSelector(el), text, type: clip(el.getAttribute('type') || '', 40).toLowerCase(), formIndex };
      });
    const hasActiveFormCandidates = activeFormIndex != null && candidates.some((candidate) => candidate.formIndex === activeFormIndex);
    const filteredCandidates = candidates.filter((candidate) => {
      if (activeFormIndex == null) return true;
      if (hasActiveFormCandidates) return candidate.formIndex === activeFormIndex;
      return candidate.formIndex === activeFormIndex || candidate.formIndex === -1;
    });
    return { title: document.title || '', url: location.href, candidates: filteredCandidates, pageText: clip(document.body ? document.body.innerText || document.body.textContent || '' : '', 4000) };
  }`;
}
function semanticTextPool(control) {
    const labels = Array.isArray(control?.labels) ? control.labels.join(" ") : "";
    return [control?.name, control?.id, control?.placeholder, control?.ariaLabel, labels, control?.text]
        .map((value) => String(value || ""))
        .join(" ")
        .toLocaleLowerCase();
}
function isMarketingConsentControl(control) {
    const text = semanticTextPool(control);
    return /(newsletter|mail magazine|marketing|配信|メルマガ|営業案内)/i.test(text);
}
function scoreSemanticFieldCandidate(field, control) {
    if (!control?.selector || control.disabled || control.readOnly)
        return -100;
    const key = String(field?.key || "");
    const pool = semanticTextPool(control);
    const hints = field?.hints || {};
    const names = Array.isArray(hints.names) ? hints.names.map((value) => String(value).toLocaleLowerCase()) : [];
    const labels = Array.isArray(hints.labels) ? hints.labels.map((value) => String(value).toLocaleLowerCase()) : [];
    const inputTypes = Array.isArray(hints.inputTypes) ? hints.inputTypes.map((value) => String(value).toLocaleLowerCase()) : [];
    let score = 0;
    for (const name of names) {
        if (!name)
            continue;
        if ((control.name || "").toLocaleLowerCase() === name || (control.id || "").toLocaleLowerCase() === name)
            score += 50;
        else if (pool.includes(name))
            score += 20;
    }
    for (const label of labels) {
        if (!label)
            continue;
        if ((control.ariaLabel || "").toLocaleLowerCase() === label || (control.placeholder || "").toLocaleLowerCase() === label)
            score += 30;
        if (pool.includes(label))
            score += 25;
    }
    for (const inputType of inputTypes) {
        if (!inputType)
            continue;
        if (control.tag === inputType || control.type === inputType)
            score += 20;
    }
    if (key === "message" && control.tag === "textarea")
        score += 30;
    if (key === "email" && control.type === "email")
        score += 30;
    if (key === "website" && control.type === "url")
        score += 20;
    if (key === "privacyConsent") {
        if (control.type !== "checkbox")
            return -100;
        if (isMarketingConsentControl(control))
            score -= 80;
        if (/privacy|個人情報|consent|同意/.test(pool))
            score += 35;
    }
    if (key === "subject" && /(問い合わせ種別|reason|topic|issue type|カテゴリ)/i.test(pool))
        score -= 40;
    return score;
}
function selectActiveFormIndex(controls) {
    const grouped = new Map();
    for (const control of controls) {
        const formIndex = Number.isFinite(control?.formIndex) ? Number(control.formIndex) : -1;
        const current = grouped.get(formIndex) || [];
        current.push(control);
        grouped.set(formIndex, current);
    }
    let bestIndex = -1;
    let bestScore = -1;
    for (const [formIndex, items] of grouped.entries()) {
        let score = items.length;
        for (const item of items) {
            const pool = semanticTextPool(item);
            if (/company|会社/.test(pool))
                score += 4;
            if (/name|氏名|お名前/.test(pool))
                score += 4;
            if (/email|メール/.test(pool))
                score += 6;
            if (item.tag === "textarea" || /message|内容|問い合わせ/.test(pool))
                score += 8;
        }
        if (score > bestScore) {
            bestScore = score;
            bestIndex = formIndex;
        }
    }
    return bestIndex;
}
async function executeRpaFormFillSemantic(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("form_fill_semantic requires tabId");
    const rawFields = Array.isArray(actionArgs.fields) ? cloneJsonSafe(actionArgs.fields) : [];
    if (!rawFields.length)
        throw new Error("form_fill_semantic requires fields");
    const inventoryRaw = unwrapToolContent(await toolRequest("evaluate", {
        tabId,
        expression: buildSemanticFormInventoryExpression(),
        args: { formSelector: normalizeSelectorInput(actionArgs.formSelector, actionArgs.formLocator) || null }
    }, requestOptions));
    const inventory = parseEvaluatePayload(inventoryRaw) || {};
    const controls = Array.isArray(inventory?.controls) ? inventory.controls : [];
    if (!controls.length)
        throw new Error("form_fill_semantic could not find visible form controls");
    const activeFormIndex = selectActiveFormIndex(controls);
    const activeControls = controls.filter((control) => Number(control?.formIndex) === activeFormIndex || activeFormIndex < 0);
    const usedSelectors = new Set();
    const filledFields = [];
    const missingRequiredFields = [];
    const ambiguousFields = [];
    const skippedFields = [];
    for (const field of rawFields) {
        const key = String(field?.key || "");
        if (!key)
            continue;
        const candidates = activeControls
            .filter((control) => !usedSelectors.has(String(control?.selector || "")))
            .map((control) => ({ control, score: scoreSemanticFieldCandidate(field, control) }))
            .filter((entry) => Number.isFinite(entry.score))
            .sort((a, b) => b.score - a.score);
        const best = candidates[0];
        const second = candidates[1];
        const required = field?.required === true;
        if (!best || best.score < 60) {
            if (required)
                missingRequiredFields.push(key);
            else
                skippedFields.push(key);
            continue;
        }
        if (second && Math.abs(best.score - second.score) < 10) {
            if (required)
                ambiguousFields.push(key);
            else
                skippedFields.push(key);
            continue;
        }
        const selector = String(best.control.selector || "");
        try {
            if (key === "privacyConsent") {
                if (isMarketingConsentControl(best.control)) {
                    skippedFields.push(key);
                    continue;
                }
                await toolRequest("check", { tabId, selector }, requestOptions);
            }
            else if (best.control.tag === "select") {
                const value = String(field?.value || "");
                await toolRequest("select", { tabId, selector, label: value, value }, requestOptions);
            }
            else {
                const text = field?.value == null ? "" : String(field.value);
                await toolRequest("type", { tabId, selector, text, clear: true }, requestOptions);
            }
            const verifyRaw = unwrapToolContent(await toolRequest("evaluate", {
                tabId,
                selector,
                expression: `(el) => ({ value: String(el && 'value' in el ? el.value || '' : ''), checked: !!(el && 'checked' in el ? el.checked : false) })`
            }, requestOptions));
            const verify = parseEvaluatePayload(verifyRaw) || {};
            if (key === "privacyConsent") {
                if (resolvedBoolean(verify?.checked) !== true)
                    throw new Error("checkbox verification failed");
            }
            else {
                const expected = field?.value == null ? "" : String(field.value);
                if (expected && String(verify?.value || "") !== expected)
                    throw new Error("field value verification failed");
            }
            usedSelectors.add(selector);
            filledFields.push(key);
        }
        catch {
            if (required)
                ambiguousFields.push(key);
            else
                skippedFields.push(key);
        }
    }
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "form_fill_semantic",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        data: {
            filledFields,
            missingRequiredFields,
            ambiguousFields,
            skippedFields,
            activeFormIndex,
            needsInput: missingRequiredFields.length > 0 || ambiguousFields.length > 0,
            pauseMessage: missingRequiredFields.length > 0
                ? "Required fields could not be filled automatically."
                : ambiguousFields.length > 0
                    ? "Some fields need operator review before submit."
                    : ""
        },
        outputs: { activeTabId: info.tabId, activeUrl: info.url }
    };
}
async function executeRpaFormHandleCaptcha(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("form_handle_captcha requires tabId");
    const detectedCaptchaType = resolvedString(actionArgs.detectedCaptchaType) || "";
    const mode = resolvedString(actionArgs.captchaMode) || "solver_first";
    const allowManualFallback = resolvedBoolean(actionArgs.allowManualFallback) !== false;
    const provider = resolvedString(actionArgs.provider) || "capsolver";
    const detectRaw = unwrapToolContent(await toolRequest("evaluate", {
        tabId,
        expression: buildCaptchaInspectionExpression(),
    }, requestOptions));
    const detected = parseEvaluatePayload(detectRaw) || {};
    const captchaType = resolvedString(detected?.type) || detectedCaptchaType;
    const captchaDetected = resolvedBoolean(detected?.captchaDetected) === true || !!captchaType;
    const siteKey = resolvedString(detected?.siteKey) || "";
    const callbackName = resolvedString(detected?.callback) || "";
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    if (!captchaDetected) {
        return {
            actionType: "form_handle_captcha",
            tabId: info.tabId,
            url: info.url,
            title: info.title,
            data: { captchaDetected: false, type: "", mode, status: "not_detected", provider, attempts: 0, needsInput: false, pauseMessage: "" },
            outputs: { activeTabId: info.tabId, activeUrl: info.url }
        };
    }
    if (mode === "disabled") {
        throw new Error("form_handle_captcha detected a captcha while captchaMode=disabled");
    }
    if (mode === "manual_only" || mode === "manual_first") {
        const screenshotPath = resolveArtifactPath(undefined, sessionId, `captcha-${captchaType || "unknown"}`, "png");
        const screenshotResult = unwrapToolContent(await toolRequest("screenshot", { tabId, path: screenshotPath }, requestOptions));
        const artifactPath = resolvedString(screenshotResult?.path || screenshotPath) || screenshotPath;
        return {
            actionType: "form_handle_captcha",
            tabId: info.tabId,
            url: info.url,
            title: info.title,
            data: {
                captchaDetected: true,
                type: captchaType || "unknown",
                mode,
                status: "needs_manual",
                provider,
                attempts: 0,
                needsInput: true,
                pauseMessage: `Captcha challenge requires operator action (${captchaType || "unknown"}).`
            },
            artifacts: [createRpaArtifact("screenshot", { path: artifactPath, value: { captcha: true, type: captchaType || "unknown" } })],
            outputs: { activeTabId: info.tabId, activeUrl: info.url }
        };
    }
    if (mode === "solver_first") {
        try {
            const taskType = captchaType === "hcaptcha"
                ? "HCaptchaTaskProxyLess"
                : captchaType === "turnstile"
                    ? "AntiTurnstileTaskProxyLess"
                    : "ReCaptchaV2TaskProxyLess";
            if (!siteKey) {
                throw new Error("captcha siteKey could not be detected");
            }
            const solved = await callCapSolver({ type: taskType, websiteURL: info.url || detected?.url || "", websiteKey: siteKey });
            const token = resolvedString(solved.solution?.gRecaptchaResponse || solved.solution?.token || solved.solution?.captchaKey || "");
            await toolRequest("evaluate", {
                tabId,
                expression: buildCaptchaInjectionExpression(),
                args: { vendor: captchaType || "unknown", token, callback: callbackName }
            }, requestOptions);
            await toolRequest("wait", { tabId, ms: 300 }, requestOptions);
            const verificationRaw = unwrapToolContent(await toolRequest("evaluate", {
                tabId,
                expression: buildCaptchaVerificationExpression(),
                args: { vendor: captchaType || "unknown", token }
            }, requestOptions));
            const verification = parseEvaluatePayload(verificationRaw) || {};
            if (resolvedBoolean(verification?.tokenMatched) !== true) {
                throw new Error("captcha token injection could not be verified against the expected token");
            }
            return {
                actionType: "form_handle_captcha",
                tabId: info.tabId,
                url: info.url,
                title: info.title,
                data: {
                    captchaDetected: true,
                    type: captchaType || "unknown",
                    mode,
                    status: "solved",
                    provider,
                    attempts: 1,
                    needsInput: false,
                    pauseMessage: ""
                },
                outputs: { activeTabId: info.tabId, activeUrl: info.url }
            };
        }
        catch (error) {
            if (!allowManualFallback) {
                throw error instanceof Error ? error : new Error(String(error));
            }
        }
    }
    const screenshotPath = resolveArtifactPath(undefined, sessionId, `captcha-${captchaType || "unknown"}`, "png");
    const screenshotResult = unwrapToolContent(await toolRequest("screenshot", { tabId, path: screenshotPath }, requestOptions));
    const artifactPath = resolvedString(screenshotResult?.path || screenshotPath) || screenshotPath;
    return {
        actionType: "form_handle_captcha",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        data: {
            captchaDetected: true,
            type: captchaType || "unknown",
            mode,
            status: "needs_manual",
            provider,
            attempts: mode === "solver_first" ? 1 : 0,
            needsInput: true,
            pauseMessage: `Captcha challenge requires operator action (${captchaType || "unknown"}).`
        },
        artifacts: [createRpaArtifact("screenshot", { path: artifactPath, value: { captcha: true, type: captchaType || "unknown" } })],
        outputs: { activeTabId: info.tabId, activeUrl: info.url }
    };
}
async function executeRpaFormSubmitSemantic(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("form_submit_semantic requires tabId");
    const activeFormIndex = resolvedNumber(actionArgs.activeFormIndex);
    const evaluateRaw = unwrapToolContent(await toolRequest("evaluate", {
        tabId,
        expression: buildSubmitCandidatesExpression(),
        args: { companyName: resolvedString(actionArgs.companyName) || "", activeFormIndex }
    }, requestOptions));
    const payload = parseEvaluatePayload(evaluateRaw) || {};
    const candidates = (Array.isArray(payload?.candidates) ? payload.candidates : []).filter((candidate) => !Number.isFinite(activeFormIndex) || Number(candidate?.formIndex) === Number(activeFormIndex));
    const scored = candidates
        .map((candidate) => {
        const text = String(candidate?.text || "").toLocaleLowerCase();
        let score = 0;
        if (/送信|submit|問い合わせ|contact|confirm|確認/.test(text))
            score += 40;
        if (/送信する|submit|confirm/.test(text))
            score += 20;
        if (/戻る|cancel|reset|close/.test(text))
            score -= 50;
        return { candidate, score };
    })
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score);
    const infoBefore = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    if (!scored.length || scored[0].score < 30) {
        return {
            actionType: "form_submit_semantic",
            tabId: infoBefore.tabId,
            url: infoBefore.url,
            title: infoBefore.title,
            data: { confirmPageDetected: false, submitAttempted: false, submitButtonText: "", finalAction: "", needsInput: true, pauseMessage: "Submit button could not be selected safely." },
            outputs: { activeTabId: infoBefore.tabId, activeUrl: infoBefore.url }
        };
    }
    if (scored[1] && Math.abs(scored[0].score - scored[1].score) < 10) {
        return {
            actionType: "form_submit_semantic",
            tabId: infoBefore.tabId,
            url: infoBefore.url,
            title: infoBefore.title,
            data: { confirmPageDetected: false, submitAttempted: false, submitButtonText: "", finalAction: "", needsInput: true, pauseMessage: "Multiple submit candidates need operator review." },
            outputs: { activeTabId: infoBefore.tabId, activeUrl: infoBefore.url }
        };
    }
    const best = scored[0].candidate;
    await toolRequest("click", { tabId, selector: best.selector }, requestOptions);
    await toolRequest("wait", { tabId, ms: 600 }, requestOptions);
    const afterRaw = unwrapToolContent(await toolRequest("evaluate", {
        tabId,
        expression: buildSubmitCandidatesExpression(),
        args: { companyName: resolvedString(actionArgs.companyName) || "" }
    }, requestOptions));
    const after = parseEvaluatePayload(afterRaw) || {};
    const afterText = String(after?.pageText || "");
    const confirmPageDetected = /確認|confirm/i.test(String(after?.title || "") + " " + afterText + " " + String(after?.url || ""));
    let finalAction = "submit";
    if (confirmPageDetected) {
        const confirmCandidates = Array.isArray(after?.candidates) ? after.candidates : [];
        const confirmScored = confirmCandidates
            .map((candidate) => {
            const text = String(candidate?.text || "").toLocaleLowerCase();
            let score = 0;
            if (/送信|submit|confirm|確定/.test(text))
                score += 50;
            if (/送信する|confirm|submit/.test(text))
                score += 25;
            if (/戻る|cancel|reset|close/.test(text))
                score -= 60;
            return { candidate, score };
        })
            .filter((entry) => entry.score > 0)
            .sort((a, b) => b.score - a.score);
        if (!confirmScored.length || confirmScored[0].score < 30) {
            return {
                actionType: "form_submit_semantic",
                tabId: infoBefore.tabId,
                url: infoBefore.url,
                title: infoBefore.title,
                data: { confirmPageDetected: true, submitAttempted: true, submitButtonText: String(best.text || ""), finalAction: "confirm_pending", needsInput: true, pauseMessage: "Confirm page detected but final submit button could not be selected safely." },
                outputs: { activeTabId: infoBefore.tabId, activeUrl: infoBefore.url }
            };
        }
        if (confirmScored[1] && Math.abs(confirmScored[0].score - confirmScored[1].score) < 10) {
            return {
                actionType: "form_submit_semantic",
                tabId: infoBefore.tabId,
                url: infoBefore.url,
                title: infoBefore.title,
                data: { confirmPageDetected: true, submitAttempted: true, submitButtonText: String(best.text || ""), finalAction: "confirm_pending", needsInput: true, pauseMessage: "Multiple confirm-submit candidates need operator review." },
                outputs: { activeTabId: infoBefore.tabId, activeUrl: infoBefore.url }
            };
        }
        await toolRequest("click", { tabId, selector: confirmScored[0].candidate.selector }, requestOptions);
        await toolRequest("wait", { tabId, ms: 600 }, requestOptions);
        finalAction = "confirm_submit";
    }
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    return {
        actionType: "form_submit_semantic",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        data: {
            confirmPageDetected,
            submitAttempted: true,
            submitButtonText: String(best.text || ""),
            finalAction,
            needsInput: false,
            pauseMessage: ""
        },
        outputs: { activeTabId: info.tabId, activeUrl: info.url }
    };
}
async function executeRpaFormVerifySubmission(args) {
    const requestOptions = getRpaActionToolRequestOptions(args);
    const contextId = requestOptions.contextId;
    const actionArgs = stripRpaInternalArgs(args);
    const tabId = resolvedNumber(actionArgs.tabId);
    if (!Number.isFinite(tabId))
        throw new Error("form_verify_submission requires tabId");
    const successUrlIncludes = Array.isArray(actionArgs.successUrlIncludes) ? actionArgs.successUrlIncludes.map((value) => String(value)) : [];
    const successTextIncludes = Array.isArray(actionArgs.successTextIncludes) ? actionArgs.successTextIncludes.map((value) => String(value)) : [];
    const errorTextIncludes = Array.isArray(actionArgs.errorTextIncludes) ? actionArgs.errorTextIncludes.map((value) => String(value)) : [];
    const info = await ensureRpaTabInfo(Number(tabId), contextId, requestOptions);
    const verifyRaw = unwrapToolContent(await toolRequest("evaluate", {
        tabId,
        expression: `() => ({ pageText: String(document.body ? document.body.innerText || document.body.textContent || "" : "").replace(/\s+/g, " ").slice(0, 6000), title: document.title || "", url: location.href })`
    }, requestOptions));
    const verify = parseEvaluatePayload(verifyRaw) || {};
    const finalUrl = String(verify?.url || info.url || "");
    const pageText = String(verify?.pageText || "");
    for (const errorText of errorTextIncludes) {
        if (errorText && pageText.includes(errorText)) {
            throw new Error(`form_verify_submission detected error text: ${errorText}`);
        }
    }
    for (const token of successUrlIncludes) {
        if (token && finalUrl.includes(token)) {
            return {
                actionType: "form_verify_submission",
                tabId: info.tabId,
                url: info.url,
                title: info.title,
                data: { matched: true, matchedBy: "url", finalUrl, matchedText: token, errorText: "", needsInput: false, pauseMessage: "" },
                outputs: { activeTabId: info.tabId, activeUrl: info.url }
            };
        }
    }
    for (const token of successTextIncludes) {
        if (token && pageText.includes(token)) {
            return {
                actionType: "form_verify_submission",
                tabId: info.tabId,
                url: info.url,
                title: info.title,
                data: { matched: true, matchedBy: "text", finalUrl, matchedText: token, errorText: "", needsInput: false, pauseMessage: "" },
                outputs: { activeTabId: info.tabId, activeUrl: info.url }
            };
        }
    }
    const screenshotPath = resolveArtifactPath(undefined, sessionId, "form-verify", "png");
    const screenshotResult = unwrapToolContent(await toolRequest("screenshot", { tabId, path: screenshotPath }, requestOptions));
    const artifactPath = resolvedString(screenshotResult?.path || screenshotPath) || screenshotPath;
    return {
        actionType: "form_verify_submission",
        tabId: info.tabId,
        url: info.url,
        title: info.title,
        data: {
            matched: false,
            matchedBy: "",
            finalUrl,
            matchedText: "",
            errorText: "",
            needsInput: true,
            pauseMessage: "Submission result could not be verified automatically."
        },
        artifacts: [createRpaArtifact("screenshot", { path: artifactPath, value: { verification: "unclear" } })],
        outputs: { activeTabId: info.tabId, activeUrl: info.url }
    };
}
function mergeRpaActionResult(record, action, result, actionIndex) {
    if (result.outputs && typeof result.outputs === "object") {
        record.outputs = { ...record.outputs, ...(cloneJsonSafe(result.outputs) || {}) };
    }
    const outputKey = resolvedString(action.outputKey) || undefined;
    if (outputKey) {
        record.outputs[outputKey] = cloneJsonSafe(result.data ?? result.path ?? result);
    }
    if (Array.isArray(result.artifacts) && result.artifacts.length) {
        record.artifacts.push(...result.artifacts.map((artifact) => cloneJsonSafe(artifact)));
    }
    if (Number.isFinite(result.tabId)) {
        record.outputs.activeTabId = Number(result.tabId);
    }
    if (action.type === "open_list" && Number.isFinite(result.tabId)) {
        record.outputs.listTabId = Number(result.tabId);
    }
    if (action.type === "open_detail" && Number.isFinite(result.tabId)) {
        record.outputs.detailTabId = Number(result.tabId);
    }
    if (Number.isFinite(result.tabId) &&
        ((action.type === "open_list" && action.tabId === undefined) ||
            (action.type === "navigate" && action.tabId === undefined) ||
            resolvedBoolean(result.data?.openedNewTab) === true)) {
        addOwnedRpaTabId(record, Number(result.tabId));
    }
    const storeTabAs = resolvedString(action.storeTabAs);
    if (storeTabAs && Number.isFinite(result.tabId)) {
        const tabs = record.outputs.tabs && typeof record.outputs.tabs === "object" ? cloneJsonSafe(record.outputs.tabs) : {};
        tabs[storeTabAs] = {
            tabId: Number(result.tabId),
            url: result.url ?? null,
            title: result.title ?? null,
            actionType: action.type,
            updatedAt: nowIso(),
        };
        record.outputs.tabs = tabs;
    }
    record.outputs.lastAction = {
        index: actionIndex,
        type: action.type,
        result: cloneJsonSafe(result.data ?? result),
    };
}
async function executeCompiledRpaAction(record, actionRecord, action, actionIndex, options) {
    const resolvedAction = resolveTemplateValue(action, buildRpaRuntimeContext(record, actionIndex), { preserveUnknown: true });
    if (resolvedAction && resolvedAction.tabId !== undefined) {
        const resolvedTabId = resolveRpaTabReference(resolvedAction.tabId, record.outputs);
        if (resolvedTabId === undefined) {
            const rawTabRef = resolvedString(resolvedAction.tabId);
            if (rawTabRef && !/^\d+$/.test(rawTabRef)) {
                throw new Error(`Unknown RPA tab reference: ${rawTabRef}`);
            }
        }
        else {
            resolvedAction.tabId = resolvedTabId;
        }
    }
    if (resolvedAction &&
        resolvedAction.tabId === undefined &&
        Number.isFinite(record.outputs?.activeTabId) &&
        ["filter", "open_detail", "download", "extract", "mark_complete", "click", "type", "wait_for", "select", "press_key", "evaluate", "screenshot", "scroll", "check", "uncheck", "hover", "focus", "set_file_input", "form_fill_semantic", "form_handle_captcha", "form_submit_semantic", "form_verify_submission"].includes(String(resolvedAction.type || ""))) {
        resolvedAction.tabId = Number(record.outputs.activeTabId);
    }
    if (resolvedAction?.type === "save_output" &&
        resolvedAction.value === undefined &&
        resolvedAction.source === undefined &&
        resolvedAction.data === undefined &&
        resolvedAction.output === undefined) {
        resolvedAction.source = cloneJsonSafe(record.outputs);
    }
    const step = buildRpaActionStep(resolvedAction, actionIndex, record.contextId, {
        hostId: options?.hostId || record.hostId || null,
        profileId: options?.profileId || null,
        allowLaunch: false,
    });
    const retryPolicy = getRpaActionRetryPolicy(record.workflow, resolvedAction);
    const deadline = options?.deadline ?? Infinity;
    if (resolvedAction.type === "wait_for" && Number.isFinite(deadline))
        step.args.__rpaDeadline = deadline;
    let attempt = 0;
    let lastError = null;
    while (attempt < retryPolicy.attempts) {
        if (workflowInterruption(record, deadline))
            throw new Error("Workflow interrupted before action attempt");
        attempt += 1;
        actionRecord.attemptCount = attempt;
        try {
            const taskRecord = await runBrowserTask({
                taskId: actionRecord.taskId,
                mode: "workflow",
                goal: `${record.workflowName}: ${resolvedString(resolvedAction.label) || resolvedAction.type}`,
                contextId: record.contextId,
                stopOnError: true,
                memory: {
                    rpaRunId: record.runId,
                    actionId: actionRecord.id,
                    actionType: resolvedAction.type,
                },
                steps: [step],
                nativeRoute: {
                    hostId: options?.hostId || record.hostId || null,
                    profileId: options?.profileId || null,
                    allowLaunch: false,
                },
            });
            const captureKey = step.captureAs || `rpaAction_${actionIndex + 1}`;
            const payload = taskRecord.outputs?.[captureKey];
            return {
                taskRecord,
                result: payload === undefined ? { actionType: resolvedAction.type } : cloneJsonSafe(payload),
                step,
                resolvedAction,
            };
        }
        catch (error) {
            lastError = error;
            if (!shouldRetryRpaAction(resolvedAction, error) || attempt >= retryPolicy.attempts)
                break;
            if (retryPolicy.waitMs > 0) {
                await sleep(Math.min(retryPolicy.waitMs, Math.max(0, deadline - Date.now())));
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
async function resolveRpaExecutionBinding(contextId, options) {
    const normalizedContextId = normalizeContextIdInput(contextId);
    const contextRecord = getCurrentNativeContextRecord(normalizedContextId);
    if (contextRecord?.isolated) {
        throw new Error("RPA v1 only supports the regular foreground Chrome profile.");
    }
    const requestedProfileId = typeof options?.profileId === "string" && options.profileId.trim() ? options.profileId.trim() : null;
    const route = options?.route || await getNativeRoute(normalizedContextId, {
        allowLaunch: options?.allowLaunch === true,
        profileId: requestedProfileId,
    });
    let status = options?.status || await getExtensionBrokerStatus();
    let hosts = Array.isArray(status?.hosts) ? status.hosts : [];
    let foregroundHost = findForegroundRegularHost(hosts, {
        hostId: route.preferredHostId || null,
        profileId: requestedProfileId,
    }) ||
        findForegroundRegularHost(hosts, {
            hostId: route.preferredHostId || null,
            profileId: null,
        }) ||
        null;
    let autoPrepareError = null;
    if (!foregroundHost?.hostId || !getHostProfileId(foregroundHost)) {
        try {
            const prepared = await attemptPrepareRpaForegroundHost(route, status, {
                profileId: requestedProfileId,
            });
            status = prepared.status;
            hosts = Array.isArray(status?.hosts) ? status.hosts : [];
            foregroundHost =
                prepared.host ||
                    findForegroundRegularHost(hosts, {
                        hostId: route.preferredHostId || null,
                        profileId: requestedProfileId,
                    }) ||
                    findForegroundRegularHost(hosts, {
                        hostId: route.preferredHostId || null,
                        profileId: null,
                    }) ||
                    null;
        }
        catch (error) {
            autoPrepareError = error instanceof Error ? error : new Error(String(error));
        }
    }
    if (!foregroundHost?.hostId) {
        const detail = autoPrepareError ? ` ${autoPrepareError.message}` : "";
        throw new Error(`The native backend is connected, but RPA could not bring a regular Chrome window to the foreground automatically.${detail} Put a normal Chrome window in front and retry.`);
    }
    const profileId = getHostProfileId(foregroundHost);
    if (!profileId) {
        const detail = autoPrepareError ? ` ${autoPrepareError.message}` : "";
        throw new Error(`The foreground Chrome profile is not RPA-ready because it does not expose a stable profileId after automatic preparation.${detail}`);
    }
    return {
        hostId: foregroundHost.hostId,
        profileId,
        profileLabel: getHostHumanLabel(foregroundHost),
    };
}
function classifyRpaFailure(action, error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof RpaLoginRequiredError || /login page|sign[_ -]?in|auth/i.test(message)) {
        return "login_required";
    }
    if (/already locked by RPA run/i.test(message)) {
        return "lock_conflict";
    }
    if (/requires input\.|workflow|Unsupported RPA action|resume=true|RPA v1 only supports|RPA v1 requires/i.test(message)) {
        return "validation";
    }
    if ((action?.type === "open_detail" || action?.type === "filter") && /Could not resolve a clickable selector|target/i.test(message)) {
        return "target_not_found";
    }
    if (action?.type === "download")
        return "download";
    if (action?.type === "extract")
        return "extract";
    if (["open_list", "filter", "open_detail", "mark_complete", "navigate", "click", "type", "wait_for", "select", "press_key", "scroll", "check", "uncheck", "hover", "focus", "set_file_input"].includes(String(action?.type || ""))) {
        return "navigation";
    }
    return "internal";
}
function shouldRetryRpaAction(action, error) {
    if (error instanceof RpaLoginRequiredError)
        return false;
    const message = error instanceof Error ? error.message : String(error);
    if (/already locked by RPA run|requires input\.|workflow|Unsupported RPA action|resume=true|RPA v1 only supports/i.test(message)) {
        return false;
    }
    if (action.type === "open_detail" && /Could not resolve a clickable selector|target/i.test(message)) {
        return false;
    }
    if (action.type === "download" && /download requires selector or url/i.test(message)) {
        return false;
    }
    if (action.type === "extract" && /selector/i.test(message)) {
        return false;
    }
    // Generic actions: don't retry missing-arg validation errors
    if (/requires (tabId|selector|locator|url|key|expression|text)\b/i.test(message)) {
        return false;
    }
    return true;
}
function summarizeRpaActionStep(action, actionRecord, resolvedAction, result, failureKind) {
    return {
        index: actionRecord.index,
        actionId: actionRecord.id,
        actionType: actionRecord.type,
        label: actionRecord.label || resolvedString(action.label),
        startedAt: actionRecord.startedAt,
        finishedAt: actionRecord.finishedAt,
        failureKind,
        selector: resolvedString(result?.data?.selector) ||
            resolvedString(resolvedAction?.selector) ||
            resolvedString(resolvedAction?.openSelector),
        url: resolvedString(result?.url) || resolvedString(resolvedAction?.url),
        tabId: Number.isFinite(result?.tabId) ? Number(result?.tabId) : resolvedNumber(resolvedAction?.tabId) ?? null,
        path: result?.path || null,
        filename: resolvedString(result?.data?.item?.filename) || undefined,
        format: result?.format || null,
        matchedText: resolvedString(result?.data?.matchedText) || null,
        openedNewTab: resolvedBoolean(result?.data?.openedNewTab),
        artifacts: Array.isArray(result?.artifacts) ? result?.artifacts.map((artifact) => cloneJsonSafe(artifact)) : [],
        result: cloneJsonSafe(result?.data ?? result ?? null),
    };
}
function setRpaStepArtifact(record, stepArtifact) {
    if (!Array.isArray(record.stepArtifacts)) {
        record.stepArtifacts = [];
    }
    record.stepArtifacts[stepArtifact.index] = cloneJsonSafe(stepArtifact);
}
async function reportRpaActionCompleted(record, action, actionRecord, actionIndex) {
    appendRpaRunEvent(record.runId, {
        type: "action_completed",
        index: actionIndex,
        actionType: action.type,
        result: cloneJsonSafe(actionRecord.result),
    });
    const hookPayload = cloneJsonSafe({
        event: "rpa_run.action_completed",
        runId: record.runId,
        actionIndex,
        action,
        actionRecord,
        result: cloneJsonSafe(actionRecord.result),
        run: record,
    });
    queueBestEffortTask(() => invokeRpaHook("after_action", hookPayload));
}
async function reportRpaActionFailed(record, action, actionRecord, actionIndex, failureKind, message, continued) {
    appendRpaRunEvent(record.runId, {
        type: "action_failed",
        index: actionIndex,
        actionType: action.type,
        failureKind,
        error: message,
        continued,
    });
    const hookPayload = cloneJsonSafe({
        event: "rpa_run.action_failed",
        runId: record.runId,
        actionIndex,
        action,
        actionRecord,
        failureKind,
        error: message,
        run: record,
    });
    queueBestEffortTask(() => invokeRpaHook("on_error", hookPayload));
}
function assertRpaBackend(requestedBackend) {
    const requested = resolvedString(requestedBackend);
    if (requested && !["native", "extension", "profile"].includes(requested.toLowerCase())) {
        throw new Error("RPA v1 only supports backend=native");
    }
    if (useAgentBackend()) {
        throw new Error(`RPA v1 requires ${envName("BACKEND")}=native`);
    }
}
function workflowInterruption(record, deadline) {
    const marker = cancellationMarker(record);
    if (record.cancelRequested || (marker && existsSync(marker)))
        return "cancelled";
    return Date.now() >= deadline ? "timeout" : null;
}
async function stopRpaRun(record, index, reason, timeoutMs) {
    record.cancelRequested = reason === "cancelled";
    record.status = record.cancelRequested ? "cancelled" : "failed";
    record.failureKind = record.cancelRequested ? undefined : "internal";
    record.currentAction = index;
    record.finishedAt = nowIso();
    record.lastError = record.cancelRequested ? "RPA run cancelled by operator." : `Workflow timed out after ${timeoutMs}ms`;
    await cleanupRpaRunTabs(record);
    return saveTerminalRpaRunRecord(record);
}
function getNamedRpaTabId(outputs, name) {
    if (!outputs || typeof outputs !== "object")
        return undefined;
    const tabs = outputs.tabs;
    if (!tabs || typeof tabs !== "object")
        return undefined;
    const direct = tabs[name];
    if (Number.isFinite(direct))
        return Number(direct);
    if (Number.isFinite(direct?.tabId))
        return Number(direct.tabId);
    const lowerName = name.toLowerCase();
    const matchedKey = Object.keys(tabs).find((key) => key.toLowerCase() === lowerName);
    if (!matchedKey)
        return undefined;
    const matched = tabs[matchedKey];
    if (Number.isFinite(matched))
        return Number(matched);
    if (Number.isFinite(matched?.tabId))
        return Number(matched.tabId);
    return undefined;
}
function addOwnedRpaTabId(record, tabId) {
    if (!Number.isFinite(tabId))
        return;
    if (!record.outputs || typeof record.outputs !== "object")
        record.outputs = {};
    const current = Array.isArray(record.outputs._ownedTabIds) ? record.outputs._ownedTabIds : [];
    if (!current.includes(Number(tabId))) {
        record.outputs._ownedTabIds = [...current, Number(tabId)];
    }
}
function resolveRpaTabReference(value, outputs) {
    if (Number.isFinite(value))
        return Number(value);
    const raw = resolvedString(value);
    if (!raw)
        return undefined;
    if (/^\d+$/.test(raw))
        return Number(raw);
    const alias = raw.trim().toLowerCase();
    if (alias === "active" && Number.isFinite(outputs?.activeTabId))
        return Number(outputs.activeTabId);
    if (alias === "list" && Number.isFinite(outputs?.listTabId))
        return Number(outputs.listTabId);
    if (alias === "detail" && Number.isFinite(outputs?.detailTabId))
        return Number(outputs.detailTabId);
    return getNamedRpaTabId(outputs, raw.trim());
}
function collectRpaTrackedTabIds(outputs) {
    if (!outputs || typeof outputs !== "object")
        return [];
    const seen = new Set();
    for (const key of ["listTabId", "detailTabId", "activeTabId"]) {
        const tabId = outputs[key];
        if (Number.isFinite(tabId))
            seen.add(Number(tabId));
    }
    if (outputs.tabs && typeof outputs.tabs === "object") {
        for (const value of Object.values(outputs.tabs)) {
            if (Number.isFinite(value)) {
                seen.add(Number(value));
            }
            else if (Number.isFinite(value?.tabId)) {
                seen.add(Number(value.tabId));
            }
        }
    }
    return Array.from(seen.values());
}
function collectOwnedRpaTabIds(outputs) {
    if (!outputs || typeof outputs !== "object")
        return [];
    const owned = Array.isArray(outputs._ownedTabIds) ? outputs._ownedTabIds : [];
    return owned.filter((tabId) => Number.isFinite(tabId)).map((tabId) => Number(tabId));
}
/**
 * Best-effort close all tabs tracked in an RPA run's outputs.
 * Swallows errors so it never disrupts the terminal-state save path.
 */
async function cleanupRpaRunTabs(record) {
    const outputs = record.outputs;
    if (!outputs || typeof outputs !== "object")
        return;
    const requestOptions = {
        contextId: record.contextId,
        sessionId: record.storageSessionId || undefined,
        hostId: record.hostId || null,
        profileId: record.profileId || null,
        allowLaunch: false,
    };
    for (const tabId of collectOwnedRpaTabIds(outputs)) {
        try {
            await toolRequest("close_tab", { tabId }, requestOptions);
        }
        catch (_ignored) {
            // tab may already be closed or session disconnected — ignore
        }
    }
}
async function runRpaBatchWorkflow({ workflow, inputs, contextId, runId, maxSteps, timeoutMs, backend, dryRun, delayMs, scheduleAt, concurrency, }) {
    if (!Array.isArray(inputs) || inputs.length === 0) {
        throw new Error("inputs must be a non-empty array when running an RPA batch");
    }
    const batchRunId = safeIdPart(runId, "") || generateContextId("rpa-batch");
    const width = Math.max(3, String(inputs.length).length);
    const runs = new Array(inputs.length);
    let completedRuns = 0;
    let completedWithErrorsRuns = 0;
    let failedRuns = 0;
    let cancelledRuns = 0;
    let loginRequiredRuns = 0;
    let needsInputRuns = 0;
    let blockedRuns = 0;
    const requestedConcurrency = Math.max(1, resolvedNumber(concurrency) || 1);
    const effectiveConcurrency = Math.min(inputs.length, requestedConcurrency);
    let cursor = 0;
    let batchPausedByRunId = null;
    const MAX_LOCK_CONFLICT_RETRIES = 60;
    const isLockConflictError = (error) => /already locked by RPA run/i.test(error instanceof Error ? error.message : String(error));
    const runSingle = async (index) => {
        const item = cloneJsonSafe(inputs[index]);
        const childRunId = `${batchRunId}-${String(index + 1).padStart(width, "0")}`;
        let attempts = 0;
        while (true) {
            attempts += 1;
            try {
                const record = await runRpaWorkflow({
                    workflow,
                    input: item,
                    contextId,
                    runId: childRunId,
                    resume: false,
                    maxSteps,
                    timeoutMs,
                    backend,
                    dryRun,
                    delayMs,
                    scheduleAt,
                });
                runs[index] = record;
                if (record.status === "completed")
                    completedRuns += 1;
                else if (record.status === "completed_with_errors")
                    completedWithErrorsRuns += 1;
                else if (record.status === "cancelled")
                    cancelledRuns += 1;
                else if (record.status === "login_required")
                    loginRequiredRuns += 1;
                else if (record.status === "needs_input") {
                    needsInputRuns += 1;
                    batchPausedByRunId = record.runId;
                }
                else
                    failedRuns += 1;
                return;
            }
            catch (error) {
                if (batchPausedByRunId) {
                    blockedRuns += 1;
                    runs[index] = {
                        runId: childRunId,
                        index,
                        input: item,
                        status: "blocked",
                        blockedByRunId: batchPausedByRunId,
                        error: `Batch execution paused by child run ${batchPausedByRunId}.`,
                    };
                    return;
                }
                if (!dryRun && isLockConflictError(error) && attempts < MAX_LOCK_CONFLICT_RETRIES) {
                    await sleep(250);
                    continue;
                }
                if (!dryRun && isLockConflictError(error)) {
                    blockedRuns += 1;
                    runs[index] = {
                        runId: childRunId,
                        index,
                        input: item,
                        status: "blocked",
                        error: error instanceof Error ? error.message : String(error),
                    };
                    return;
                }
                failedRuns += 1;
                runs[index] = {
                    runId: childRunId,
                    index,
                    input: item,
                    status: "failed",
                    error: error instanceof Error ? error.message : String(error),
                };
                return;
            }
        }
    };
    const worker = async () => {
        while (true) {
            if (batchPausedByRunId)
                return;
            const index = cursor;
            cursor += 1;
            if (index >= inputs.length)
                return;
            await runSingle(index);
        }
    };
    await Promise.all(Array.from({ length: effectiveConcurrency }, () => worker()));
    if (batchPausedByRunId) {
        for (let index = 0; index < runs.length; index++) {
            if (runs[index] !== undefined)
                continue;
            blockedRuns += 1;
            runs[index] = {
                runId: `${batchRunId}-${String(index + 1).padStart(width, "0")}`,
                index,
                input: cloneJsonSafe(inputs[index]),
                status: "blocked",
                blockedByRunId: batchPausedByRunId,
                error: `Batch execution paused by child run ${batchPausedByRunId}.`,
            };
        }
    }
    const hasErrors = failedRuns > 0 || cancelledRuns > 0 || loginRequiredRuns > 0 || completedWithErrorsRuns > 0;
    return {
        batch: true,
        runId: batchRunId,
        requestedConcurrency,
        effectiveConcurrency,
        totalRuns: inputs.length,
        completedRuns,
        completedWithErrorsRuns,
        failedRuns,
        blockedRuns,
        cancelledRuns,
        loginRequiredRuns,
        needsInputRuns,
        status: needsInputRuns > 0 ? "needs_input" : hasErrors || blockedRuns > 0 ? "completed_with_errors" : "completed",
        runs,
    };
}
function httpPage(value) {
    const url = new URL(String(value));
    if (!["http:", "https:"].includes(url.protocol))
        throw new Error("Submission checks require HTTP(S) URLs");
    return url.href;
}
function makeSubmission(record, index, action) {
    const tabId = actionTab(record, action);
    if (!Number.isInteger(tabId) || !resolvedString(action.selector) || !resolvedString(action.receipt?.selector) ||
        !resolvedString(action.receipt?.text))
        throw new Error("submit_once requires an active tab, CSS selectors and nonempty receipt text");
    return { id: randomUUID(), index, tabId: tabId, sourceUrl: httpPage(action.sourceUrl), selector: action.selector,
        receipt: { url: httpPage(action.receipt.url), selector: action.receipt.selector,
            text: action.receipt.text.trim(), openHistory: action.receipt.openHistory === true } };
}
async function verifyReceipt(record, checkpoint) {
    const options = { contextId: record.contextId, hostId: record.hostId, allowLaunch: false };
    let historyTab;
    try {
        if (checkpoint.receipt.openHistory) {
            const raw = await toolRequest("open_tab", { url: checkpoint.receipt.url, active: false }, options);
            historyTab = resolvedNumber(raw?.tabId ?? unwrapToolContent(raw)?.tabId);
            if (!historyTab)
                return false;
        }
        const result = await toolRequest("evaluate", {
            tabId: historyTab ?? checkpoint.tabId,
            expression: `(_el, receipt) => location.href === receipt.url &&
        Array.from(document.querySelectorAll(receipt.selector)).some(el =>
          el.getClientRects().length > 0 && el.textContent.trim() === receipt.text)`,
            args: checkpoint.receipt,
        }, options);
        return unwrapToolContent(result) === true;
    }
    catch {
        return false;
    }
    finally {
        if (historyTab)
            await toolRequest("close_tab", { tabId: historyTab }, options).catch(() => { });
    }
}
async function executeSubmission(record, index, action, deadline, timeoutMs, confirmedCheckpoint) {
    const loopIndices = (record.outputs._loopStack || []).map((frame) => frame.index);
    const operationKey = [index, ...loopIndices].join("-");
    const confirmed = record.confirmedSubmissions?.[operationKey];
    if (confirmed) {
        const step = record.actions[index];
        step.status = "completed";
        step.result = confirmed;
        mergeRpaActionResult(record, action, { actionType: "submit_once", data: confirmed }, index);
        saveRpaRunRecord(record);
        return null;
    }
    const saved = record.pendingSubmission;
    const checkpoint = saved || makeSubmission(record, index, resolveTemplateValue(action, buildRpaRuntimeContext(record, index)));
    if (checkpoint.index !== index)
        throw new Error("Submission checkpoint belongs to another step");
    const step = record.actions[index];
    let applied = confirmedCheckpoint === checkpoint.id;
    if (!applied)
        applied = await verifyReceipt(record, checkpoint);
    const beforeDispatch = workflowInterruption(record, deadline);
    if (beforeDispatch)
        return stopRpaRun(record, index, beforeDispatch, timeoutMs);
    if (!saved && !applied) {
        // Persist intent before the only dispatch. A lost reply or process exit always goes to verification.
        record.pendingSubmission = checkpoint;
        step.attemptCount = 1;
        saveRpaRunRecord(record);
        try {
            await toolRequest("click_once", { tabId: checkpoint.tabId, selector: checkpoint.selector, sourceUrl: checkpoint.sourceUrl }, { contextId: record.contextId, hostId: record.hostId, allowLaunch: false });
        }
        catch (error) {
            checkpoint.dispatchError = error instanceof Error ? error.message : String(error);
        }
        applied = await verifyReceipt(record, checkpoint);
    }
    const afterCheck = workflowInterruption(record, deadline);
    if (afterCheck)
        return stopRpaRun(record, index, afterCheck, timeoutMs);
    if (!applied) {
        record.status = "needs_input";
        step.status = "needs_input";
        record.currentAction = index;
        record.outputs._pauseMessage = "Check the transaction receipt. Resume to inspect it again, or pass confirmedCheckpoint after verifying it manually.";
        return saveNeedsInputRpaRunRecord(record, "submission_unconfirmed");
    }
    const result = { applied: true, verification: confirmedCheckpoint === checkpoint.id ? "operator" : "receipt", checkpointId: checkpoint.id };
    step.result = result;
    step.status = "completed";
    step.finishedAt = nowIso();
    mergeRpaActionResult(record, action, { actionType: "submit_once", data: result }, index);
    (record.confirmedSubmissions ??= {})[operationKey] = result;
    delete record.pendingSubmission;
    delete record.outputs._pauseMessage;
    record.currentAction = null;
    saveRpaRunRecord(record);
    await reportRpaActionCompleted(record, action, step, index);
    return null;
}
async function runRpaWorkflow({ workflow, input, contextId, runId, resume = false, confirmedCheckpoint, maxSteps, timeoutMs, backend, dryRun = false, delayMs, scheduleAt, }) {
    assertRpaBackend(backend);
    const normalizedContextId = normalizeContextIdInput(contextId);
    const requestedContext = getCurrentNativeContextRecord(normalizedContextId);
    if (requestedContext?.isolated) {
        throw new Error("RPA v1 only supports the regular foreground Chrome profile.");
    }
    const resolvedRunId = safeIdPart(runId, "") || generateContextId("rpa");
    const normalizedInput = cloneJsonSafe(input) || {};
    let record = loadRpaRunRecord(resolvedRunId, { acrossSessions: true });
    if (record?.pendingSubmission && !resume && !dryRun) {
        throw new Error("This run has an unresolved submission. Resume to check its receipt.");
    }
    if (confirmedCheckpoint !== undefined && (!resume || !confirmedCheckpoint || record?.pendingSubmission?.id !== confirmedCheckpoint)) {
        throw new Error("confirmedCheckpoint must match the pending submission on the resumed run");
    }
    let resolvedWorkflow = null;
    if (resume && (dryRun || delayMs !== undefined || scheduleAt !== undefined)) {
        throw new Error("resume=true cannot be combined with dryRun, delayMs, or scheduleAt");
    }
    if (!record) {
        if (workflow === undefined) {
            throw new Error("workflow is required when creating a new RPA run");
        }
        resolvedWorkflow = resolveRpaWorkflowInput(workflow, normalizedInput);
    }
    else if (!resume) {
        resolvedWorkflow = resolveRpaWorkflowInput(workflow ?? record.workflow, normalizedInput);
    }
    else if (workflow !== undefined) {
        const mergedInput = { ...(record.input || {}), ...(normalizedInput || {}) };
        resolvedWorkflow = resolveRpaWorkflowInput(workflow, mergedInput);
        if (stableJsonStringify(resolvedWorkflow) !== stableJsonStringify(record.workflow)) {
            throw new Error("Cannot change workflow when resume=true. Start a new run or rerun without resume.");
        }
    }
    // Validate input against the workflow's inputSchema (if declared)
    const effectiveWorkflow = resolvedWorkflow || (record ? record.workflow : null);
    if (effectiveWorkflow?.inputSchema) {
        const effectiveInput = record && resume ? { ...(record.input || {}), ...(normalizedInput || {}) } : normalizedInput;
        const validated = validateRpaWorkflowInputSchema(effectiveWorkflow.inputSchema, effectiveInput, effectiveWorkflow.name);
        // Apply defaults back into normalizedInput so they flow into the record
        Object.assign(normalizedInput, validated);
    }
    const normalizedDelayMs = Number.isFinite(delayMs) ? Math.max(0, Number(delayMs)) : 0;
    const scheduledAtMs = resolvedString(scheduleAt) ? Date.parse(String(scheduleAt)) : NaN;
    if (scheduleAt !== undefined && !Number.isFinite(scheduledAtMs)) {
        throw new Error("scheduleAt must be a valid date/time string");
    }
    const effectiveScheduleAtMs = Number.isFinite(scheduledAtMs)
        ? scheduledAtMs
        : normalizedDelayMs > 0
            ? Date.now() + normalizedDelayMs
            : NaN;
    const effectiveScheduleAt = Number.isFinite(effectiveScheduleAtMs) ? new Date(effectiveScheduleAtMs).toISOString() : null;
    if (dryRun) {
        const preview = createRpaDryRunPreview({
            runId: resolvedRunId,
            workflow: effectiveWorkflow,
            input: normalizedInput,
            contextId: normalizedContextId,
            scheduleAt: effectiveScheduleAt,
            delayMs: normalizedDelayMs || null,
        });
        return preview;
    }
    if (Number.isFinite(effectiveScheduleAtMs) && effectiveScheduleAtMs > Date.now()) {
        const scheduledRecord = createRpaRunRecord({
            runId: resolvedRunId,
            workflow: effectiveWorkflow,
            input: normalizedInput,
            contextId: normalizedContextId,
            profileId: null,
            hostId: null,
            profileLabel: null,
            lockId: null,
        });
        scheduledRecord.workflow = effectiveWorkflow;
        scheduledRecord.input = cloneJsonSafe(normalizedInput) || {};
        scheduledRecord.scheduledAt = effectiveScheduleAt;
        scheduledRecord.status = "pending";
        scheduledRecord.currentAction = null;
        record = saveRpaRunRecord(scheduledRecord);
        appendRpaRunEvent(record.runId, {
            type: "run_scheduled",
            scheduledAt: effectiveScheduleAt,
            delayMs: normalizedDelayMs || null,
        });
        const remainingMs = effectiveScheduleAtMs - Date.now();
        if (remainingMs > 0) {
            await sleep(remainingMs);
        }
        const afterWait = loadRpaRunRecord(resolvedRunId, { acrossSessions: true });
        if (afterWait?.status === "cancelled") {
            return afterWait;
        }
    }
    const requestedProfileId = record && resume ? record.profileId || null : null;
    const target = await resolveRpaProfileTarget(normalizedContextId || record?.contextId, {
        allowLaunch: true,
        profileId: requestedProfileId,
    });
    if (record && resume && record.profileId && target.profileId !== record.profileId) {
        throw new Error("Cannot resume the RPA run on a different connected profile.");
    }
    const existingLock = getRpaForegroundLockInfo(target.profileId);
    const hadRunLock = existingLock?.runId === resolvedRunId;
    const lock = acquireRpaProfileLock({
        runId: resolvedRunId,
        profileId: target.profileId,
        hostId: target.hostId,
        profileLabel: target.profileLabel,
        existingLockId: hadRunLock ? record?.lockId : null,
    });
    let binding;
    let initialRecordSaved = false;
    const releaseResumeReservation = () => {
        if (hadRunLock)
            rmSync(join(getRpaProfileLockDirectory(target.profileId), "resuming"), { force: true });
    };
    try {
        binding = await resolveRpaExecutionBinding(normalizedContextId || record?.contextId, {
            allowLaunch: false,
            profileId: target.profileId,
            route: target.route,
            status: target.status,
        });
        if (record && resume && record.profileId && binding.profileId !== record.profileId) {
            throw new Error("Cannot resume the RPA run on a different foreground profile.");
        }
    }
    catch (error) {
        releaseResumeReservation();
        if (!hadRunLock) {
            removeRpaProfileLock(target.profileId, { lockId: lock.lockId });
        }
        throw error;
    }
    try {
        if (resume && record) {
            const latest = loadRpaRunRecord(resolvedRunId, { acrossSessions: true });
            if (!latest || stableJsonStringify(latest) !== stableJsonStringify(record)) {
                throw new Error("Run changed during resume preparation; inspect the latest checkpoint and resume again.");
            }
        }
        else if (loadRawRpaRunRecord(resolvedRunId, { acrossSessions: true })?.pendingSubmission) {
            throw new Error("This run has an unresolved submission. Resume to check its receipt.");
        }
        if (!record) {
            record = createRpaRunRecord({
                runId: resolvedRunId,
                workflow: resolvedWorkflow,
                input: normalizedInput,
                contextId: normalizedContextId,
                profileId: binding.profileId,
                hostId: binding.hostId,
                profileLabel: binding.profileLabel,
                lockId: lock.lockId,
            });
        }
        else if (!resume) {
            record = createRpaRunRecord({
                runId: resolvedRunId,
                workflow: resolvedWorkflow,
                input: normalizedInput,
                contextId: normalizedContextId || record.contextId,
                profileId: binding.profileId,
                hostId: binding.hostId,
                profileLabel: binding.profileLabel,
                lockId: lock.lockId,
            });
        }
        if (!record) {
            throw new Error(`Failed to initialize RPA run: ${resolvedRunId}`);
        }
        if (normalizedContextId)
            record.contextId = normalizedContextId;
        if (resolvedWorkflow && resume) {
            record.workflow = resolvedWorkflow;
        }
        if (!hasCompatibleRpaRunActionRecords(record.runId, record.workflow, record.actions)) {
            record.actions = reconcileRpaRunActionRecords(record.runId, record.workflow, record.actions);
            record.compiledActions = [];
            record.stepArtifacts = [];
        }
        if (input && typeof input === "object") {
            record.input = { ...(record.input || {}), ...(cloneJsonSafe(input) || {}) };
        }
        record.profileId = binding.profileId;
        record.hostId = binding.hostId;
        record.profileLabel = binding.profileLabel;
        record.lockId = lock.lockId;
        if (effectiveScheduleAt) {
            record.scheduledAt = effectiveScheduleAt;
        }
        record.startedAt = record.startedAt || nowIso();
        if (resume && record.status === "cancelled" && record.pendingSubmission)
            record.cancelRequested = false;
        record.status = "running";
        if (!resume)
            record.currentAction = null;
        record.lastError = undefined;
        record.failureKind = undefined;
        record.cancelRequested = record.cancelRequested === true;
        record.needsLogin = false;
        saveRpaRunRecord(record);
        appendRpaRunEvent(record.runId, {
            type: resume ? "run_resumed" : "run_started",
            status: record.status,
            actionCount: record.workflow.actions.length,
            dryRun: record.dryRun === true,
            scheduledAt: record.scheduledAt ?? null,
        });
        const beforeRunHookPayload = cloneJsonSafe({
            event: resume ? "rpa_run.resumed" : "rpa_run.started",
            runId: record.runId,
            status: record.status,
            run: record,
        });
        queueBestEffortTask(() => invokeRpaHook("before_run", beforeRunHookPayload));
        initialRecordSaved = true;
        releaseResumeReservation();
    }
    catch (error) {
        releaseResumeReservation();
        if (!initialRecordSaved && !hadRunLock) {
            removeRpaProfileLock(target.profileId, { lockId: lock.lockId });
        }
        throw error;
    }
    if (!record) {
        throw new Error(`Failed to prepare RPA run: ${resolvedRunId}`);
    }
    let remainingSteps = Number.isFinite(maxSteps) ? Math.max(1, Number(maxSteps)) : Infinity;
    const workflowDeadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Date.now() + timeoutMs : Infinity;
    let continuedErrorCount = getPersistedRpaContinuedErrorCount(record);
    const preparedLoopResumeIndex = record.pendingSubmission?.index ?? (resume ? prepareLoopResumeState(record) : null);
    const startIndex = resume
        ? preparedLoopResumeIndex ?? (Number.isFinite(record.currentAction) ? Math.max(0, Number(record.currentAction)) : 0)
        : 0;
    let skipCheckpointedActions = resume;
    for (let index = startIndex; index < record.workflow.actions.length; index++) {
        const action = record.workflow.actions[index];
        const actionRecord = record.actions[index];
        if (!actionRecord)
            continue;
        if (skipCheckpointedActions && shouldSkipRpaActionOnResume(actionRecord))
            continue;
        const interruption = workflowInterruption(record, workflowDeadline);
        if (interruption)
            return stopRpaRun(record, index, interruption, timeoutMs);
        if (remainingSteps <= 0) {
            record.status = "needs_input";
            record.currentAction = index;
            return saveNeedsInputRpaRunRecord(record, "max_steps_reached");
        }
        record.currentAction = index;
        actionRecord.status = "running";
        actionRecord.startedAt = nowIso();
        actionRecord.lastError = undefined;
        saveRpaRunRecord(record);
        const executedIndex = index;
        appendRpaRunEvent(record.runId, {
            type: "action_started",
            index: executedIndex,
            actionType: action.type,
            label: resolvedString(action.label) || null,
        });
        const beforeActionHookPayload = cloneJsonSafe({
            event: "rpa_run.action_started",
            runId: record.runId,
            actionIndex: executedIndex,
            action,
            actionRecord,
            run: record,
        });
        queueBestEffortTask(() => invokeRpaHook("before_action", beforeActionHookPayload));
        if (action.type === "submit_once") {
            try {
                const stopped = await executeSubmission(record, index, action, workflowDeadline, timeoutMs, confirmedCheckpoint);
                if (stopped)
                    return stopped;
            }
            catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                actionRecord.lastError = message;
                record.lastError = message;
                if (record.pendingSubmission) {
                    record.status = "needs_input";
                    return saveNeedsInputRpaRunRecord(record, "submission_unconfirmed");
                }
                actionRecord.status = "failed";
                record.status = "failed";
                record.failureKind = "validation";
                record.finishedAt = actionRecord.finishedAt = nowIso();
                await cleanupRpaRunTabs(record);
                return saveTerminalRpaRunRecord(record);
            }
            remainingSteps--;
            continue;
        }
        // --- Control-flow actions: handle inline without executeCompiledRpaAction ---
        const actionType = resolvedString(action.type);
        if (RPA_CONTROL_FLOW_TYPES.has(actionType)) {
            const runtimeCtx = buildRpaRuntimeContext(record, index);
            if (actionType === "if") {
                const conditionResult = evaluateRpaCondition(action.condition, runtimeCtx);
                actionRecord.status = "completed";
                actionRecord.finishedAt = nowIso();
                actionRecord.result = { conditionMet: conditionResult };
                setRpaStepArtifact(record, {
                    index, actionId: actionRecord.id, actionType: "if",
                    label: resolvedString(action.label) || "if",
                    startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                    result: { conditionMet: conditionResult },
                });
                if (!conditionResult) {
                    // Skip to matching else or end_if
                    const target = findMatchingElseOrEndIf(record.workflow.actions, index);
                    if (target.index < 0)
                        throw new Error(`Action #${index + 1}: "if" has no matching "end_if"`);
                    markRpaActionRangeSkipped(record, executedIndex + 1, target.type === "else" ? target.index : target.index - 1, "Skipped by false if condition");
                    if (target.type === "else") {
                        markRpaActionSkipped(record, target.index, "Else marker skipped after false if jump");
                    }
                    // Jump to the else (execute its body) or end_if (skip past)
                    index = target.type === "else" ? target.index : target.index - 1;
                }
                record.currentAction = null;
                saveRpaRunRecord(record);
                await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                continue;
            }
            if (actionType === "else") {
                // If we reached else naturally (the true branch was executed), skip to end_if
                actionRecord.status = "completed";
                actionRecord.finishedAt = nowIso();
                setRpaStepArtifact(record, {
                    index, actionId: actionRecord.id, actionType: "else",
                    label: resolvedString(action.label) || "else",
                    startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                });
                const endIfIndex = findMatchingEndIf(record.workflow.actions, index);
                if (endIfIndex < 0)
                    throw new Error(`Action #${index + 1}: "else" has no matching "end_if"`);
                markRpaActionRangeSkipped(record, executedIndex + 1, endIfIndex - 1, "Skipped by completed true branch");
                index = endIfIndex - 1; // will increment to endIfIndex
                record.currentAction = null;
                saveRpaRunRecord(record);
                await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                continue;
            }
            if (actionType === "end_if") {
                // No-op marker
                actionRecord.status = "completed";
                actionRecord.finishedAt = nowIso();
                setRpaStepArtifact(record, {
                    index, actionId: actionRecord.id, actionType: "end_if",
                    label: resolvedString(action.label) || "end_if",
                    startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                });
                record.currentAction = null;
                saveRpaRunRecord(record);
                await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                continue;
            }
            if (actionType === "for_each") {
                if (!record.outputs)
                    record.outputs = {};
                const loopStack = Array.isArray(record.outputs._loopStack) ? record.outputs._loopStack : [];
                // Check if we are re-entering this for_each from end_for_each (loop already active)
                const existingFrame = loopStack.find((f) => f.forEachIndex === index);
                if (!existingFrame) {
                    // First entry: resolve items and push a new loop frame
                    const resolvedItems = resolveTemplateValue(action.items, runtimeCtx, { preserveUnknown: false });
                    const items = Array.isArray(resolvedItems) ? resolvedItems : [];
                    if (items.length === 0) {
                        // Empty collection: skip to end_for_each
                        actionRecord.status = "completed";
                        actionRecord.finishedAt = nowIso();
                        actionRecord.result = { items: 0, skipped: true };
                        setRpaStepArtifact(record, {
                            index, actionId: actionRecord.id, actionType: "for_each",
                            label: resolvedString(action.label) || "for_each",
                            startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                            result: { items: 0, skipped: true },
                        });
                        const endIndex = findMatchingEndForEach(record.workflow.actions, index);
                        if (endIndex < 0)
                            throw new Error(`Action #${index + 1}: "for_each" has no matching "end_for_each"`);
                        markRpaActionRangeSkipped(record, executedIndex + 1, endIndex, "Skipped because for_each items were empty");
                        index = endIndex; // will increment past end_for_each
                        record.currentAction = null;
                        saveRpaRunRecord(record);
                        await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                        continue;
                    }
                    const frame = {
                        forEachIndex: index,
                        items: cloneJsonSafe(items),
                        index: 0,
                        item: cloneJsonSafe(items[0]),
                        as: resolvedString(action.as) || "item",
                    };
                    loopStack.push(frame);
                    record.outputs._loopStack = cloneJsonSafe(loopStack);
                    // Also expose current item via outputKey
                    if (action.as) {
                        record.outputs[resolvedString(action.as) || "item"] = cloneJsonSafe(items[0]);
                    }
                    record.outputs._loopIndex = 0;
                    record.outputs._loopItem = cloneJsonSafe(items[0]);
                    actionRecord.status = "completed";
                    actionRecord.finishedAt = nowIso();
                    actionRecord.result = { items: items.length, index: 0 };
                    setRpaStepArtifact(record, {
                        index, actionId: actionRecord.id, actionType: "for_each",
                        label: resolvedString(action.label) || "for_each",
                        startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                        result: { items: items.length, index: 0 },
                    });
                }
                else {
                    // Re-entry from end_for_each: frame already updated, just mark completed
                    actionRecord.status = "completed";
                    actionRecord.finishedAt = nowIso();
                    actionRecord.result = { items: existingFrame.items.length, index: existingFrame.index };
                    setRpaStepArtifact(record, {
                        index, actionId: actionRecord.id, actionType: "for_each",
                        label: resolvedString(action.label) || "for_each",
                        startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                        result: { items: existingFrame.items.length, index: existingFrame.index },
                    });
                }
                record.currentAction = null;
                saveRpaRunRecord(record);
                await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                continue;
            }
            if (actionType === "end_for_each") {
                if (!record.outputs)
                    record.outputs = {};
                const loopStack = Array.isArray(record.outputs._loopStack) ? record.outputs._loopStack : [];
                const frame = loopStack.length > 0 ? loopStack[loopStack.length - 1] : null;
                if (!frame)
                    throw new Error(`Action #${index + 1}: "end_for_each" with no active loop`);
                const nextIdx = (frame.index ?? 0) + 1;
                if (nextIdx < frame.items.length) {
                    // Advance to next item and jump back to for_each
                    frame.index = nextIdx;
                    frame.item = cloneJsonSafe(frame.items[nextIdx]);
                    record.outputs._loopStack = cloneJsonSafe(loopStack);
                    record.outputs._loopIndex = nextIdx;
                    record.outputs._loopItem = cloneJsonSafe(frame.items[nextIdx]);
                    if (frame.as) {
                        record.outputs[frame.as] = cloneJsonSafe(frame.items[nextIdx]);
                    }
                    actionRecord.status = "completed";
                    actionRecord.finishedAt = nowIso();
                    actionRecord.result = { loopContinue: true, index: nextIdx };
                    setRpaStepArtifact(record, {
                        index, actionId: actionRecord.id, actionType: "end_for_each",
                        label: resolvedString(action.label) || "end_for_each",
                        startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                        result: { loopContinue: true, index: nextIdx },
                    });
                    record.currentAction = null;
                    saveRpaRunRecord(record);
                    await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                    skipCheckpointedActions = false;
                    // Jump back to the for_each action (it will re-enter)
                    index = frame.forEachIndex - 1; // will increment to forEachIndex
                    continue;
                }
                else {
                    // Loop complete: pop the frame
                    loopStack.pop();
                    record.outputs._loopStack = loopStack.length > 0 ? cloneJsonSafe(loopStack) : undefined;
                    // Restore parent loop state if nested
                    if (loopStack.length > 0) {
                        const parentFrame = loopStack[loopStack.length - 1];
                        record.outputs._loopIndex = parentFrame.index;
                        record.outputs._loopItem = cloneJsonSafe(parentFrame.item);
                        if (parentFrame.as) {
                            record.outputs[parentFrame.as] = cloneJsonSafe(parentFrame.item);
                        }
                    }
                    else {
                        delete record.outputs._loopIndex;
                        delete record.outputs._loopItem;
                    }
                    actionRecord.status = "completed";
                    actionRecord.finishedAt = nowIso();
                    actionRecord.result = { loopComplete: true, totalIterations: frame.items.length };
                    setRpaStepArtifact(record, {
                        index, actionId: actionRecord.id, actionType: "end_for_each",
                        label: resolvedString(action.label) || "end_for_each",
                        startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                        result: { loopComplete: true, totalIterations: frame.items.length },
                    });
                    record.currentAction = null;
                    saveRpaRunRecord(record);
                    await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                    continue;
                }
            }
            if (actionType === "transform") {
                try {
                    const transformResult = executeRpaTransform(action, runtimeCtx, record);
                    actionRecord.status = "completed";
                    actionRecord.finishedAt = nowIso();
                    actionRecord.result = cloneJsonSafe(transformResult);
                    setRpaStepArtifact(record, {
                        index, actionId: actionRecord.id, actionType: "transform",
                        label: resolvedString(action.label) || "transform",
                        startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                        result: cloneJsonSafe(transformResult),
                    });
                    record.currentAction = null;
                    saveRpaRunRecord(record);
                    await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    if (action.continueOnError === true) {
                        continuedErrorCount += 1;
                        actionRecord.status = "failed";
                        actionRecord.finishedAt = nowIso();
                        actionRecord.lastError = message;
                        actionRecord.result = { continuedAfterError: true, error: message, failureKind: "internal" };
                        const stepArtifact = {
                            index, actionId: actionRecord.id, actionType: "transform",
                            label: resolvedString(action.label) || "transform",
                            startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                            failureKind: "internal", continuedAfterError: true,
                        };
                        setRpaStepArtifact(record, stepArtifact);
                        record.currentAction = null;
                        if (!record.outputs)
                            record.outputs = {};
                        record.outputs.continuedErrorCount = continuedErrorCount;
                        saveRpaRunRecord(record);
                        await reportRpaActionFailed(record, action, actionRecord, executedIndex, "internal", message, true);
                    }
                    else {
                        actionRecord.status = "failed";
                        actionRecord.finishedAt = nowIso();
                        actionRecord.lastError = message;
                        record.lastError = message;
                        record.failureKind = "internal";
                        record.currentAction = index;
                        record.status = "failed";
                        setRpaStepArtifact(record, {
                            index, actionId: actionRecord.id, actionType: "transform",
                            label: resolvedString(action.label) || "transform",
                            startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                            failureKind: "internal",
                        });
                        record.finishedAt = nowIso();
                        await cleanupRpaRunTabs(record);
                        await reportRpaActionFailed(record, action, actionRecord, executedIndex, "internal", message, false);
                        return saveTerminalRpaRunRecord(record);
                    }
                }
                continue;
            }
            if (actionType === "pause") {
                const message = resolvedString(resolveTemplateValue(action.message, runtimeCtx, { preserveUnknown: false })) || "Paused for human input";
                actionRecord.status = "completed";
                actionRecord.finishedAt = nowIso();
                actionRecord.result = { message, paused: true };
                setRpaStepArtifact(record, {
                    index, actionId: actionRecord.id, actionType: "pause",
                    label: resolvedString(action.label) || "pause",
                    startedAt: actionRecord.startedAt, finishedAt: actionRecord.finishedAt,
                    result: { message },
                });
                record.status = "needs_input";
                record.currentAction = index + 1; // resume from NEXT action
                if (!record.outputs)
                    record.outputs = {};
                record.outputs._pauseMessage = message;
                if (action.expectedInput && typeof action.expectedInput === "object") {
                    record.outputs._expectedInput = cloneJsonSafe(action.expectedInput);
                }
                await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
                const interruption = workflowInterruption(record, workflowDeadline);
                if (interruption)
                    return stopRpaRun(record, index, interruption, timeoutMs);
                return saveNeedsInputRpaRunRecord(record, "pause_action");
            }
            // Unknown control-flow type — should not happen after validation
            continue;
        }
        // --- Regular (browser) actions ---
        const inspectedAction = action.repairHints === true
            ? resolveTemplateValue(action, buildRpaRuntimeContext(record, index)) : null;
        const evidence = inspectedAction ? await captureControlEvidence(record, inspectedAction, index) : undefined;
        try {
            const executed = await executeCompiledRpaAction(record, actionRecord, action, index, {
                hostId: binding.hostId,
                deadline: workflowDeadline,
            });
            actionRecord.status = "completed";
            actionRecord.finishedAt = nowIso();
            actionRecord.result = cloneJsonSafe(executed.result);
            record.compiledActions[index] = { index, step: cloneJsonSafe(executed.step) };
            mergeRpaActionResult(record, action, executed.result, index);
            setRpaStepArtifact(record, summarizeRpaActionStep(action, actionRecord, executed.resolvedAction, executed.result));
            if (evidence)
                actionRecord.evidence = evidence;
            if (executed.resolvedAction.compareBy !== undefined && action.type === "download") {
                if (!executed.result.path)
                    throw new Error("CSV comparison requires a completed download with a local path");
                const csv = parseCsv(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(executed.result.path)));
                const key = executed.resolvedAction.compareBy;
                if (!csv.headers.includes(key))
                    throw new Error("Missing CSV key column: " + key);
                record.outputs.rowChanges = compareRunRows(record, index, csv.rows, key, executed.resolvedAction.series);
            }
            record.currentAction = null;
            saveRpaRunRecord(record);
            await reportRpaActionCompleted(record, action, actionRecord, executedIndex);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const interruption = workflowInterruption(record, workflowDeadline);
            if (interruption) {
                actionRecord.status = "failed";
                actionRecord.finishedAt = nowIso();
                actionRecord.lastError = message;
                return stopRpaRun(record, index, interruption, timeoutMs);
            }
            const failureKind = classifyRpaFailure(action, error);
            actionRecord.status = error instanceof RpaLoginRequiredError ? "login_required" : "failed";
            actionRecord.finishedAt = nowIso();
            actionRecord.lastError = message;
            // Best-effort screenshot on failure
            const failureScreenshot = await captureRpaStepScreenshot(record, index, {
                contextId: record.contextId,
                hostId: binding.hostId || record.hostId || null,
                profileId: binding.profileId || null,
            }, inspectedAction ? actionTab(record, inspectedAction) : undefined);
            if (inspectedAction) {
                try {
                    actionRecord.repair = await suggestControlRepair(record, inspectedAction, index, failureScreenshot?.path);
                }
                catch (error) {
                    actionRecord.repair = { currentScreenshot: failureScreenshot?.path, candidates: [], reason: String(error) };
                }
            }
            if (failureScreenshot) {
                record.artifacts = [...(record.artifacts || []), failureScreenshot];
            }
            await reportRpaActionFailed(record, action, actionRecord, executedIndex, failureKind, message, action.continueOnError === true && !(error instanceof RpaLoginRequiredError));
            // continueOnError: record the failure but keep going
            if (action.continueOnError === true && !(error instanceof RpaLoginRequiredError)) {
                continuedErrorCount += 1;
                actionRecord.result = { continuedAfterError: true, error: message, failureKind };
                const stepArtifact = summarizeRpaActionStep(action, actionRecord, null, null, failureKind);
                stepArtifact.continuedAfterError = true;
                setRpaStepArtifact(record, stepArtifact);
                record.currentAction = null;
                if (!record.outputs)
                    record.outputs = {};
                record.outputs.continuedErrorCount = continuedErrorCount;
                saveRpaRunRecord(record);
                remainingSteps -= 1;
                continue;
            }
            // Hard stop (default behavior)
            record.lastError = message;
            record.failureKind = failureKind;
            record.currentAction = index;
            record.status = error instanceof RpaLoginRequiredError ? "login_required" : "failed";
            if (error instanceof RpaLoginRequiredError) {
                record.needsLogin = true;
            }
            setRpaStepArtifact(record, summarizeRpaActionStep(action, actionRecord, null, null, failureKind));
            record.finishedAt = nowIso();
            await cleanupRpaRunTabs(record);
            return saveTerminalRpaRunRecord(record);
        }
        remainingSteps -= 1;
    }
    const interruption = workflowInterruption(record, workflowDeadline);
    if (interruption)
        return stopRpaRun(record, record.actions.length - 1, interruption, timeoutMs);
    // Clean up any leftover loop state from outputs
    if (record.outputs?._loopStack)
        delete record.outputs._loopStack;
    if (record.outputs?._loopIndex !== undefined)
        delete record.outputs._loopIndex;
    if (record.outputs?._loopItem !== undefined)
        delete record.outputs._loopItem;
    const finalContinuedErrorCount = getPersistedRpaContinuedErrorCount(record);
    record.status = finalContinuedErrorCount > 0 ? "completed_with_errors" : "completed";
    record.currentAction = null;
    record.finishedAt = nowIso();
    record.failureKind = undefined;
    await cleanupRpaRunTabs(record);
    return saveTerminalRpaRunRecord(record);
}
function getRpaRun(runId) {
    const record = loadRpaRunRecord(runId, { acrossSessions: true });
    if (!record) {
        throw new Error(`Unknown RPA run: ${runId}`);
    }
    return record;
}
async function cancelRpaRun(runId) {
    const record = getRpaRun(runId);
    if (isTerminalRpaStatus(record.status)) {
        return record;
    }
    if (record.status === "cancel_requested")
        return record;
    record.cancelRequested = true;
    record.failureKind = undefined;
    if (record.status === "running") {
        record.status = "cancel_requested";
        record.lastError = "Cancellation requested by operator.";
        // Only the executor writes checkpoints and updates the profile lock.
        const marker = cancellationMarker(record);
        if (!marker)
            return saveRpaRunRecord(record);
        try {
            writeFileSync(marker, "");
        }
        catch (error) {
            if (error?.code !== "ENOENT")
                throw error;
        }
        return getRpaRun(runId);
    }
    else {
        record.status = "cancelled";
        record.finishedAt = nowIso();
        record.currentAction = null;
        record.lastError = "RPA run cancelled by operator.";
        await cleanupRpaRunTabs(record);
        return saveTerminalRpaRunRecord(record);
    }
}
const plugin = async (ctx) => {
    await initializeBackendSelection();
    return {
        tool: {
            browser_debug: tool({
                description: "Debug MCP tool bundle loading and connection status.",
                args: {},
                async execute(args, ctx) {
                    const activeAgentBackend = getDefaultAgentBackend();
                    const contextPayload = await performContextList();
                    const metadata = buildBackendSelectionMetadata(activeAgentBackend?.session ?? sessionId);
                    const lines = [
                        "loaded: true",
                        `sessionId: ${sessionId}`,
                        `sessionSource: ${sessionSource}`,
                        `pid: ${process.pid}`,
                        `backend: ${getActiveBackendName()}`,
                        `backendPreference: ${metadata.backendPreference}`,
                        `backendSource: ${metadata.backendSource}`,
                        `selectionReason: ${metadata.selectionReason}`,
                        `brokerSocket: ${SOCKET_PATH}`,
                        `activeContextId: ${contextPayload.activeContextId ?? DEFAULT_AGENT_CONTEXT_ID}`,
                        `contexts: ${JSON.stringify(contextPayload.contexts ?? [])}`,
                        `activeSession: ${metadata.activeSession}`,
                        `agentSession: ${activeAgentBackend?.session ?? ""}`,
                        `agentConnection: ${JSON.stringify(activeAgentBackend?.connection ?? null)}`,
                        `agentBrowserVersion: ${activeAgentBackend?.getVersion?.() ?? ""}`,
                        `packageVersion: ${getPackageVersion()}`,
                        `timestamp: ${new Date().toISOString()}`,
                    ];
                    return lines.join("\n");
                },
            }),
            browser_version: tool({
                description: "Return the installed real-browser-mcp package version.",
                args: {},
                async execute(args, ctx) {
                    await initializeBackendSelection({ force: true });
                    const activeAgentBackend = getDefaultAgentBackend();
                    const contextPayload = await performContextList();
                    return JSON.stringify({
                        name: PACKAGE_NAME,
                        version: getPackageVersion(),
                        sessionId,
                        pid: process.pid,
                        ...buildBackendSelectionMetadata(activeAgentBackend?.session ?? sessionId),
                        activeContextId: contextPayload.activeContextId ?? DEFAULT_AGENT_CONTEXT_ID,
                        contexts: contextPayload.contexts ?? [],
                        agentBrowserVersion: activeAgentBackend?.getVersion?.() ?? null,
                    });
                },
            }),
            browser_status: tool({
                description: "Check backend connection status and current tab claims.",
                args: {},
                async execute(args, ctx) {
                    await initializeBackendSelection({ force: true });
                    let data = null;
                    let statusError = null;
                    try {
                        data = await statusRequest();
                    }
                    catch (err) {
                        statusError = err instanceof Error ? err.message : String(err);
                    }
                    const activeAgentBackend = getDefaultAgentBackend();
                    const metadata = buildBackendSelectionMetadata(activeAgentBackend?.session ?? sessionId);
                    if (useAgentBackend()) {
                        const capabilities = buildAgentCapabilities(data || backendSelection.agentStatus || {});
                        const connected = data?.connected ?? false;
                        return JSON.stringify({
                            ...metadata,
                            ...(data || {}),
                            backendKind: "agent",
                            connected,
                            error: statusError || data?.error || null,
                            nativeReady: false,
                            rpaExecutionReady: false,
                            rpaReady: false,
                            statusSummary: buildAgentStatusSummary(connected),
                            regularHostConnected: false,
                            foregroundHostConnected: false,
                            regularProfileLabel: null,
                            foregroundProfileLabel: null,
                            rpaLock: null,
                            regularHost: null,
                            foregroundHost: null,
                            capabilities,
                            limitations: buildLimitations("agent", capabilities),
                        });
                    }
                    let runtime = null;
                    let runtimeStatusError = null;
                    try {
                        runtime = await toolRequest("status", {}, { allowLaunch: false });
                    }
                    catch (err) {
                        runtimeStatusError = err instanceof Error ? err.message : String(err);
                    }
                    const runtimePayload = runtime ? unwrapToolContent(runtime) : null;
                    const brokerHosts = Array.isArray(data?.hosts) ? data.hosts : [];
                    const regularHostSelection = selectRegularHost({
                        ...data,
                        hosts: brokerHosts,
                    }, {
                        hostId: data?.session?.hostId || envValue("HOST_ID")?.trim() || null,
                    });
                    const regularHost = regularHostSelection.host;
                    const foregroundHost = regularHostSelection.foregroundHost;
                    const regularProfileLabel = getHostHumanLabel(regularHost);
                    const foregroundProfileId = getHostProfileId(foregroundHost);
                    const foregroundProfileLabel = getHostHumanLabel(foregroundHost);
                    const runtimeReady = !!runtimePayload;
                    const brokerNativeReady = !!regularHost;
                    const nativeReady = brokerNativeReady && runtimeReady;
                    const foregroundNativeReady = !!foregroundHost && runtimeReady;
                    const rpaExecutionReady = foregroundNativeReady && !!foregroundProfileId;
                    const ffmpegStatus = getFfmpegStatus({ refresh: true });
                    const capabilities = buildProfileCapabilities(runtimePayload, {
                        nativeReady,
                        rpaExecutionReady,
                        ffmpegStatus,
                    });
                    const contextPayload = await performContextList();
                    const rpaLock = getRpaForegroundLockInfo(foregroundProfileId);
                    const rawRuntimeCapabilities = runtimePayload?.capabilities ?? null;
                    const basicNativeReady = nativeReady;
                    return JSON.stringify({
                        ...metadata,
                        ...(data || {}),
                        backendKind: "profile",
                        hostConnected: !!data?.hostConnected,
                        nativeReady,
                        basicNativeReady,
                        canUseBasicNativeTools: basicNativeReady,
                        foregroundNativeReady,
                        canUseForegroundNativeTools: foregroundNativeReady,
                        rpaExecutionReady,
                        rpaReady: rpaExecutionReady,
                        statusSummary: buildProfileStatusSummary({
                            hostConnected: !!data?.hostConnected,
                            nativeReady,
                            runtimeReady,
                            foregroundHostConnected: foregroundNativeReady,
                            rpaExecutionReady,
                        }),
                        runtimeReady,
                        runtimeStatusError,
                        regularHostConnected: brokerNativeReady,
                        foregroundHostConnected: foregroundNativeReady,
                        regularHostSelectionSource: regularHostSelection.source,
                        regularProfileLabel: regularProfileLabel || null,
                        foregroundProfileLabel: foregroundProfileLabel || null,
                        rpaLock,
                        regularHost: regularHost
                            ? {
                                hostId: regularHost.hostId || null,
                                profileId: getHostProfileId(regularHost),
                                label: regularHost?.metadata?.label || null,
                                profileHint: regularProfileLabel,
                                activeTabTitle: regularHost?.metadata?.activeTabTitle || null,
                                activeTabUrl: regularHost?.metadata?.activeTabUrl || null,
                            }
                            : null,
                        foregroundHost: foregroundHost
                            ? {
                                hostId: foregroundHost.hostId || null,
                                profileId: foregroundProfileId,
                                label: foregroundHost?.metadata?.label || null,
                                profileHint: foregroundProfileLabel,
                                activeTabTitle: foregroundHost?.metadata?.activeTabTitle || null,
                                activeTabUrl: foregroundHost?.metadata?.activeTabUrl || null,
                            }
                            : null,
                        error: statusError || runtimeStatusError || data?.error || null,
                        activeContextId: contextPayload.activeContextId ?? DEFAULT_AGENT_CONTEXT_ID,
                        contexts: contextPayload.contexts ?? [],
                        permissions: runtimePayload?.permissions ?? null,
                        capabilities,
                        effectiveCapabilities: capabilities,
                        capabilitySources: {
                            trace: "runtime+debugger-permission",
                            har: "runtime+debugger-permission",
                            video: ffmpegStatus.path ? `ffmpeg:${ffmpegStatus.source}` : "ffmpeg:missing",
                        },
                        ffmpeg: ffmpegStatus,
                        limitations: buildLimitations("profile", capabilities, { runtimeReady }),
                        runtime: runtimePayload,
                        runtimeCapabilities: rawRuntimeCapabilities,
                    });
                },
            }),
            browser_context_list: tool({
                description: "List available browser contexts for the active backend.",
                args: {},
                async execute(args, ctx) {
                    return JSON.stringify(await performContextList(), null, 2);
                },
            }),
            browser_context_create: tool({
                description: "Create a new browser context for the active backend.",
                args: {
                    contextId: schema.string().optional(),
                    label: schema.string().optional(),
                    activate: schema.boolean().optional(),
                },
                async execute({ contextId, label, activate }, ctx) {
                    return JSON.stringify(await performContextCreate({ contextId, label, activate }), null, 2);
                },
            }),
            browser_context_use: tool({
                description: "Switch the active browser context for subsequent backend actions.",
                args: {
                    contextId: schema.string(),
                },
                async execute({ contextId }, ctx) {
                    return JSON.stringify(await performContextUse({ contextId }), null, 2);
                },
            }),
            browser_context_dispose: tool({
                description: "Dispose an isolated browser context and close its backing session.",
                args: {
                    contextId: schema.string().optional(),
                },
                async execute({ contextId }, ctx) {
                    return JSON.stringify(await performContextDispose({ contextId }), null, 2);
                },
            }),
            browser_get_tabs: tool({
                description: "List all open browser tabs",
                args: {},
                async execute(args, ctx) {
                    const data = await toolRequest("get_tabs", {});
                    return toolResultText(data, "ok");
                },
            }),
            browser_list_claims: tool({
                description: "List tab ownership claims",
                args: {},
                async execute(args, ctx) {
                    const data = await brokerOnlyRequest("list_claims", {});
                    return JSON.stringify(data);
                },
            }),
            browser_claim_tab: tool({
                description: "Claim a browser tab for this session",
                args: {
                    tabId: schema.number(),
                    force: schema.boolean().optional(),
                },
                async execute({ tabId, force }, ctx) {
                    const data = await brokerOnlyRequest("claim_tab", { tabId, force });
                    return JSON.stringify(data);
                },
            }),
            browser_release_tab: tool({
                description: "Release a claimed browser tab",
                args: {
                    tabId: schema.number(),
                },
                async execute({ tabId }, ctx) {
                    const data = await brokerOnlyRequest("release_tab", { tabId });
                    return JSON.stringify(data);
                },
            }),
            browser_open_tab: tool({
                description: "Open a new browser tab",
                args: {
                    url: schema.string().optional(),
                    active: schema.boolean().optional(),
                },
                async execute({ url, active }, ctx) {
                    const data = await recordableRequest("open_tab", { url, active });
                    return toolResultText(data, "Opened new tab");
                },
            }),
            browser_close_tab: tool({
                description: "Close a browser tab owned by this session",
                args: {
                    tabId: schema.number().optional(),
                },
                async execute({ tabId }, ctx) {
                    const data = await toolRequest("close_tab", { tabId });
                    return toolResultText(data, "Closed tab");
                },
            }),
            browser_navigate: tool({
                description: "Navigate to a URL in the browser",
                args: {
                    url: schema.string(),
                    tabId: schema.number().optional(),
                },
                async execute({ url, tabId }, ctx) {
                    const data = await recordableRequest("navigate", { url, tabId });
                    return toolResultText(data, `Navigated to ${url}`);
                },
            }),
            browser_click: tool({
                description: "Click an element on the page using a CSS selector",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await recordableRequest("click", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Clicked ${resolvedSelector}`);
                },
            }),
            browser_hover: tool({
                description: "Hover over an element on the page.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("hover", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Hovered ${resolvedSelector}`);
                },
            }),
            browser_press_key: tool({
                description: "Press a key or key combination in the browser.",
                args: {
                    key: schema.string(),
                    tabId: schema.number().optional(),
                },
                async execute({ key, tabId }, ctx) {
                    const data = await toolRequest("press_key", { key, tabId });
                    return toolResultText(data, `Pressed ${key}`);
                },
            }),
            browser_type: tool({
                description: "Type text into an input element",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    text: schema.string(),
                    clear: schema.boolean().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, text, clear, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await recordableRequest("type", { selector: resolvedSelector, text, clear, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Typed "${text}" into ${resolvedSelector}`);
                },
            }),
            browser_select: tool({
                description: "Select an option in a native select element",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    value: schema.string().optional(),
                    label: schema.string().optional(),
                    optionIndex: schema.number().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, value, label, optionIndex, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await recordableRequest("select", { selector: resolvedSelector, value, label, optionIndex, index, tabId, timeoutMs, pollMs });
                    const summary = value ?? label ?? (optionIndex != null ? String(optionIndex) : "option");
                    return toolResultText(data, `Selected ${summary} in ${resolvedSelector}`);
                },
            }),
            browser_check: tool({
                description: "Check a checkbox or radio input.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("check", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Checked ${resolvedSelector}`);
                },
            }),
            browser_uncheck: tool({
                description: "Uncheck a checkbox input.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("uncheck", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Unchecked ${resolvedSelector}`);
                },
            }),
            browser_focus: tool({
                description: "Focus an element on the page.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("focus", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Focused ${resolvedSelector}`);
                },
            }),
            browser_blur: tool({
                description: "Blur an element on the page.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("blur", { selector: resolvedSelector, index, tabId, timeoutMs, pollMs });
                    return toolResultText(data, `Blurred ${resolvedSelector}`);
                },
            }),
            browser_drag: tool({
                description: "Drag an element onto another element.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    targetSelector: schema.string().optional(),
                    targetLocator: schema.string().optional(),
                    index: schema.number().optional(),
                    targetIndex: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, targetSelector, targetLocator, index, targetIndex, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    const resolvedTargetSelector = normalizeSelectorInput(targetSelector, targetLocator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    if (!resolvedTargetSelector)
                        throw new Error("targetSelector or targetLocator is required");
                    const data = await toolRequest("drag", {
                        selector: resolvedSelector,
                        targetSelector: resolvedTargetSelector,
                        index,
                        targetIndex,
                        tabId,
                        timeoutMs,
                        pollMs,
                    });
                    return toolResultText(data, `Dragged ${resolvedSelector} to ${resolvedTargetSelector}`);
                },
            }),
            browser_evaluate: tool({
                description: "Evaluate JavaScript on the page or against a matched element.",
                args: {
                    expression: schema.string(),
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    args: schema.any().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ expression, selector, locator, args, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    const data = await toolRequest("evaluate", {
                        expression,
                        selector: resolvedSelector,
                        args,
                        index,
                        tabId,
                        timeoutMs,
                        pollMs,
                    });
                    return toolResultText(data, "Evaluate failed");
                },
            }),
            browser_handle_dialog: tool({
                description: "Handle the active alert/confirm/prompt dialog in the page.",
                args: {
                    action: schema.enum(["accept", "dismiss"]),
                    promptText: schema.string().optional(),
                    tabId: schema.number().optional(),
                },
                async execute({ action, promptText, tabId }, ctx) {
                    const data = await toolRequest("handle_dialog", { action, promptText, tabId });
                    return toolResultText(data, `${action}ed dialog`);
                },
            }),
            browser_screenshot: tool({
                description: "Take a screenshot of the current page. Returns a base64 image data URL, or writes an image file when path is provided. " +
                    "width/height/deviceScaleFactor apply as one-shot capture overrides and are restored after the screenshot.",
                args: {
                    tabId: schema.number().optional(),
                    fullPage: schema.boolean().optional(),
                    path: schema.string().optional(),
                    width: schema.number().optional(),
                    height: schema.number().optional(),
                    deviceScaleFactor: schema.number().optional(),
                },
                async execute({ tabId, fullPage, path, width, height, deviceScaleFactor }, ctx) {
                    const wantsViewportOverride = Number.isFinite(width) || Number.isFinite(height) || Number.isFinite(deviceScaleFactor);
                    let restoreEmulation = null;
                    try {
                        if (wantsViewportOverride) {
                            const metricsData = await toolRequest("evaluate", {
                                tabId,
                                expression: "() => ({ width: window.innerWidth, height: window.innerHeight, deviceScaleFactor: window.devicePixelRatio })",
                            });
                            const metrics = unwrapToolContent(metricsData);
                            const currentWidth = Number(metrics?.width);
                            const currentHeight = Number(metrics?.height);
                            const currentDeviceScaleFactor = Number(metrics?.deviceScaleFactor);
                            if (!Number.isFinite(currentWidth) || !Number.isFinite(currentHeight)) {
                                throw new Error("Could not determine the current viewport size for one-shot screenshot overrides");
                            }
                            restoreEmulation = {
                                tabId,
                                width: currentWidth,
                                height: currentHeight,
                                ...(Number.isFinite(currentDeviceScaleFactor)
                                    ? { deviceScaleFactor: currentDeviceScaleFactor }
                                    : {}),
                            };
                            await toolRequest("emulate", {
                                tabId,
                                width: Number.isFinite(width) ? width : currentWidth,
                                height: Number.isFinite(height) ? height : currentHeight,
                                ...(Number.isFinite(deviceScaleFactor)
                                    ? { deviceScaleFactor }
                                    : Number.isFinite(currentDeviceScaleFactor)
                                        ? { deviceScaleFactor: currentDeviceScaleFactor }
                                        : {}),
                            });
                        }
                        const data = await toolRequest("screenshot", { tabId, fullPage });
                        const screenshot = toolResultText(data, "Screenshot failed");
                        if (!path)
                            return screenshot;
                        const written = writeDataUrlArtifact(resolveUploadPath(path), screenshot);
                        return {
                            ...written,
                            tabId: typeof data?.tabId === "number" ? data.tabId : tabId ?? null,
                            fullPage: !!fullPage,
                        };
                    }
                    finally {
                        if (restoreEmulation) {
                            await toolRequest("emulate", restoreEmulation).catch(() => { });
                        }
                    }
                },
            }),
            browser_snapshot: tool({
                description: "Get an accessibility tree snapshot of the page.",
                args: {
                    tabId: schema.number().optional(),
                },
                async execute({ tabId }, ctx) {
                    const data = await toolRequest("snapshot", { tabId });
                    return toolResultText(data, "Snapshot failed");
                },
            }),
            browser_scroll: tool({
                description: "Scroll the page or scroll an element into view",
                args: {
                    selector: schema.string().optional(),
                    x: schema.number().optional(),
                    y: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, x, y, tabId, timeoutMs, pollMs }, ctx) {
                    const data = await toolRequest("scroll", { selector, x, y, tabId, timeoutMs, pollMs });
                    return toolResultText(data, "Scrolled");
                },
            }),
            browser_wait: tool({
                description: "Wait for a specified duration",
                args: {
                    ms: schema.number().optional(),
                    tabId: schema.number().optional(),
                },
                async execute({ ms, tabId }, ctx) {
                    const data = await toolRequest("wait", { ms, tabId });
                    return toolResultText(data, "Waited");
                },
            }),
            browser_query: tool({
                description: "Read data from the page using selectors, optional wait, or page_text extraction (shadow DOM + same-origin iframes).",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    mode: schema.string().optional(),
                    attribute: schema.string().optional(),
                    property: schema.string().optional(),
                    index: schema.number().optional(),
                    limit: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                    pattern: schema.string().optional(),
                    flags: schema.string().optional(),
                    tabId: schema.number().optional(),
                },
                async execute({ selector, locator, mode, attribute, property, index, limit, timeoutMs, pollMs, pattern, flags, tabId }, ctx) {
                    const queryMode = typeof mode === "string" && mode.trim()
                        ? mode
                        : typeof property === "string" && property.trim()
                            ? "property"
                            : typeof attribute === "string" && attribute.trim()
                                ? "attribute"
                                : mode;
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    const data = await toolRequest("query", {
                        selector: resolvedSelector,
                        mode: queryMode,
                        attribute,
                        property,
                        index,
                        limit,
                        timeoutMs,
                        pollMs,
                        pattern,
                        flags,
                        tabId,
                    });
                    return toolResultText(data, "Query failed");
                },
            }),
            browser_extract: tool({
                description: "Extract structured data from the current page or a matched selector, including links, cards, list_items, and detail_fields.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    mode: schema.string().optional(),
                    schema: schema.any().optional(),
                    limit: schema.number().optional(),
                    textLimit: schema.number().optional(),
                    visibleOnly: schema.boolean().optional(),
                    attributes: schema.array(schema.string()).optional(),
                    tabId: schema.number().optional(),
                    contextId: schema.string().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await runBrowserExtract(args), null, 2);
                },
            }),
            browser_download: tool({
                description: "Download a file via URL or by clicking an element on the page.",
                args: {
                    url: schema.string().optional(),
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    filename: schema.string().optional(),
                    conflictAction: schema.string().optional(),
                    saveAs: schema.boolean().optional(),
                    wait: schema.boolean().optional(),
                    downloadTimeoutMs: schema.number().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ url, selector, locator, filename, conflictAction, saveAs, wait, downloadTimeoutMs, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    const data = await recordableRequest("download", {
                        url,
                        selector: resolvedSelector,
                        filename,
                        conflictAction,
                        saveAs,
                        wait,
                        downloadTimeoutMs,
                        index,
                        tabId,
                        timeoutMs,
                        pollMs,
                    });
                    return toolResultText(data, "Download started");
                },
            }),
            browser_list_downloads: tool({
                description: "List recent downloads (Chrome backend) or session downloads (agent backend).",
                args: {
                    limit: schema.number().optional(),
                    state: schema.string().optional(),
                },
                async execute({ limit, state }, ctx) {
                    const data = await toolRequest("list_downloads", { limit, state });
                    return toolResultText(data, "[]");
                },
            }),
            browser_set_file_input: tool({
                description: "Set a file input element's selected file using a local file path.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    filePath: schema.string(),
                    fileName: schema.string().optional(),
                    mimeType: schema.string().optional(),
                    index: schema.number().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, filePath, fileName, mimeType, index, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    if (useAgentBackend()) {
                        const data = await toolRequest("set_file_input", { selector: resolvedSelector, filePath, tabId, index, timeoutMs, pollMs });
                        return toolResultText(data, "Set file input");
                    }
                    const file = buildFileUploadPayload(filePath, fileName, mimeType);
                    const data = await toolRequest("set_file_input", {
                        selector: resolvedSelector,
                        tabId,
                        index,
                        timeoutMs,
                        pollMs,
                        files: [file],
                    });
                    return toolResultText(data, "Set file input");
                },
            }),
            browser_highlight: tool({
                description: "Highlight an element on the page with a colored border for visual debugging.",
                args: {
                    selector: schema.string().optional(),
                    locator: schema.string().optional(),
                    index: schema.number().optional(),
                    duration: schema.number().optional(),
                    color: schema.string().optional(),
                    showInfo: schema.boolean().optional(),
                    tabId: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    pollMs: schema.number().optional(),
                },
                async execute({ selector, locator, index, duration, color, showInfo, tabId, timeoutMs, pollMs }, ctx) {
                    const resolvedSelector = normalizeSelectorInput(selector, locator);
                    if (!resolvedSelector)
                        throw new Error("selector or locator is required");
                    const data = await toolRequest("highlight", {
                        selector: resolvedSelector,
                        index,
                        duration,
                        color,
                        showInfo,
                        tabId,
                        timeoutMs,
                        pollMs,
                    });
                    return toolResultText(data, "Highlight failed");
                },
            }),
            browser_console: tool({
                description: "Read console log messages from the page. Uses chrome.debugger API for complete capture. " +
                    "The debugger attaches lazily on first call and may show a banner in the browser.",
                args: {
                    tabId: schema.number().optional(),
                    clear: schema.boolean().optional(),
                    filter: schema.string().optional(),
                },
                async execute({ tabId, clear, filter }, ctx) {
                    const data = await toolRequest("console", { tabId, clear, filter });
                    return toolResultText(data, "[]");
                },
            }),
            browser_errors: tool({
                description: "Read JavaScript errors from the page. Uses chrome.debugger API for complete capture. " +
                    "The debugger attaches lazily on first call and may show a banner in the browser.",
                args: {
                    tabId: schema.number().optional(),
                    clear: schema.boolean().optional(),
                },
                async execute({ tabId, clear }, ctx) {
                    const data = await toolRequest("errors", { tabId, clear });
                    return toolResultText(data, "[]");
                },
            }),
            browser_cookies_get: tool({
                description: "Read cookies for a URL, domain, or name filter.",
                args: {
                    url: schema.string().optional(),
                    domain: schema.string().optional(),
                    name: schema.string().optional(),
                },
                async execute({ url, domain, name }, ctx) {
                    const data = await toolRequest("cookies_get", { url, domain, name });
                    return toolResultText(data, '{"cookies":[]}');
                },
            }),
            browser_cookies_set: tool({
                description: "Set a cookie in the local browser profile.",
                args: {
                    url: schema.string(),
                    name: schema.string(),
                    value: schema.string().optional(),
                    domain: schema.string().optional(),
                    path: schema.string().optional(),
                    secure: schema.boolean().optional(),
                    httpOnly: schema.boolean().optional(),
                    sameSite: schema.string().optional(),
                    expirationDate: schema.number().optional(),
                },
                async execute({ url, name, value, domain, path, secure, httpOnly, sameSite, expirationDate }, ctx) {
                    const data = await toolRequest("cookies_set", {
                        url,
                        name,
                        value,
                        domain,
                        path,
                        secure,
                        httpOnly,
                        sameSite,
                        expirationDate,
                    });
                    return toolResultText(data, "Cookie set");
                },
            }),
            browser_cookies_clear: tool({
                description: "Clear cookies matching the given URL, domain, or name filter.",
                args: {
                    url: schema.string().optional(),
                    domain: schema.string().optional(),
                    name: schema.string().optional(),
                },
                async execute({ url, domain, name }, ctx) {
                    const data = await toolRequest("cookies_clear", { url, domain, name });
                    return toolResultText(data, '{"removed":0}');
                },
            }),
            browser_storage_state_export: tool({
                description: "Export cookies and storage for the current tab origin.",
                args: {
                    tabId: schema.number().optional(),
                },
                async execute({ tabId }, ctx) {
                    const data = await toolRequest("storage_state_export", { tabId });
                    return toolResultText(data, '{"cookies":[],"origins":[]}');
                },
            }),
            browser_storage_state_import: tool({
                description: "Import cookies and storage into the current tab origin.",
                args: {
                    state: schema.union([schema.string(), schema.any()]),
                    tabId: schema.number().optional(),
                },
                async execute({ state, tabId }, ctx) {
                    const data = await toolRequest("storage_state_import", { state, tabId });
                    return toolResultText(data, "Storage state imported");
                },
            }),
            browser_emulate: tool({
                description: "Apply debugger-backed viewport, user agent, media, network, and geolocation overrides.",
                args: {
                    tabId: schema.number().optional(),
                    viewport: schema
                        .object({
                        width: schema.number().optional(),
                        height: schema.number().optional(),
                        mobile: schema.boolean().optional(),
                    })
                        .optional(),
                    width: schema.number().optional(),
                    height: schema.number().optional(),
                    deviceScaleFactor: schema.number().optional(),
                    mobile: schema.boolean().optional(),
                    userAgent: schema.string().optional(),
                    locale: schema.string().optional(),
                    timezone: schema.string().optional(),
                    geolocation: schema
                        .object({
                        latitude: schema.number(),
                        longitude: schema.number(),
                        accuracy: schema.number().optional(),
                    })
                        .optional(),
                    colorScheme: schema.string().optional(),
                    reducedMotion: schema.string().optional(),
                    offline: schema.boolean().optional(),
                },
                async execute(args, ctx) {
                    const data = await toolRequest("emulate", args);
                    return toolResultText(data, "Emulation applied");
                },
            }),
            browser_network_list: tool({
                description: "List recent network requests captured through the debugger.",
                args: {
                    tabId: schema.number().optional(),
                    clear: schema.boolean().optional(),
                    filter: schema.string().optional(),
                    limit: schema.number().optional(),
                    failedOnly: schema.boolean().optional(),
                },
                async execute({ tabId, clear, filter, limit, failedOnly }, ctx) {
                    const data = await toolRequest("network_list", { tabId, clear, filter, limit, failedOnly });
                    return toolResultText(data, '{"requests":[]}');
                },
            }),
            browser_route: tool({
                description: "Block or mock matching URL patterns for the current tab.",
                args: {
                    tabId: schema.number().optional(),
                    contextId: schema.string().optional(),
                    action: schema.enum(["block", "mock", "clear"]).optional(),
                    pattern: schema.string().optional(),
                    patterns: schema.array(schema.string()).optional(),
                    status: schema.number().optional(),
                    body: schema.string().optional(),
                    responseBody: schema.any().optional(),
                    contentType: schema.string().optional(),
                    headers: schema.any().optional(),
                },
                async execute({ tabId, contextId, action, pattern, patterns, status, body, responseBody, contentType, headers }, ctx) {
                    const data = await toolRequest("route", {
                        tabId,
                        contextId,
                        action,
                        pattern,
                        patterns,
                        status,
                        body,
                        responseBody,
                        contentType,
                        headers,
                    });
                    return toolResultText(data, '{"blockedUrls":[]}');
                },
            }),
            browser_trace_start: tool({
                description: "Start collecting a trace artifact for the active backend.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                    screenshots: schema.boolean().optional(),
                    snapshots: schema.boolean().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserTraceStart(args), null, 2);
                },
            }),
            browser_trace_stop: tool({
                description: "Stop trace collection and write the trace artifact path.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                    path: schema.string().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserTraceStop(args), null, 2);
                },
            }),
            browser_har_start: tool({
                description: "Start HAR capture for the active backend.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserHarStart(args), null, 2);
                },
            }),
            browser_har_stop: tool({
                description: "Stop HAR capture and return the artifact path.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                    path: schema.string().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserHarStop(args), null, 2);
                },
            }),
            browser_video_start: tool({
                description: "Start video capture for the active backend.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                    path: schema.string().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserVideoStart(args), null, 2);
                },
            }),
            browser_video_stop: tool({
                description: "Stop video capture for the active backend.",
                args: {
                    contextId: schema.string().optional(),
                    tabId: schema.number().optional(),
                    path: schema.string().optional(),
                },
                async execute(args, ctx) {
                    return JSON.stringify(await executeBrowserVideoStop(args), null, 2);
                },
            }),
            browser_task: tool({
                description: "Run or resume a deterministic multi-step browser workflow.",
                args: {
                    taskId: schema.string().optional(),
                    mode: schema.enum(["workflow", "agent"]).optional(),
                    goal: schema.string().optional(),
                    constraints: schema.any().optional(),
                    maxSteps: schema.number().optional(),
                    memory: schema.any().optional(),
                    contextId: schema.string().optional(),
                    resume: schema.boolean().optional(),
                    stopOnError: schema.boolean().optional(),
                    steps: schema
                        .array(schema.object({
                        tool: schema.string(),
                        args: schema.any().optional(),
                        label: schema.string().optional(),
                        continueOnError: schema.boolean().optional(),
                        captureAs: schema.string().optional(),
                    }))
                        .optional(),
                },
                async execute({ taskId, mode, goal, constraints, maxSteps, memory, contextId, resume, stopOnError, steps }, ctx) {
                    const record = await runBrowserTask({ taskId, mode, goal, constraints, maxSteps, memory, contextId, resume, stopOnError, steps });
                    return JSON.stringify(record, null, 2);
                },
            }),
            rpa_recording_start: tool({
                description: "Start an in-memory single-tab native recording in this MCP session. Begin with open_tab or navigate. Records successful navigate, click, type, select and download calls; typed values become required inputs.",
                args: {},
                async execute() {
                    assertRpaBackend("native");
                    if (recording)
                        throw new Error("A recording is already active");
                    recording = { actions: [], properties: {}, busy: false };
                    return JSON.stringify({ recording: true, sessionId });
                },
            }),
            rpa_recording_finish: tool({
                description: "Preview a recording or save it as a named custom template with save=true. compareBy adds a keyed comparison to the final CSV download.",
                args: { name: schema.string(), save: schema.boolean().optional(), compareBy: schema.string().optional(), inputNames: schema.any().optional() },
                async execute({ name, save, compareBy, inputNames }) {
                    return JSON.stringify(finishRecording(name, save === true, compareBy, inputNames), null, 2);
                },
            }),
            rpa_recording_discard: tool({
                description: "Discard the current session's in-memory recording.",
                args: {},
                async execute() {
                    if (recording?.busy)
                        throw new Error("Wait for the recorded operation to finish");
                    recording = null;
                    return JSON.stringify({ recording: false });
                },
            }),
            rpa_templates_list: tool({
                description: "List built-in and custom real-browser-mcp RPA workflow templates. Custom templates are loaded from ~/.real-browser-mcp/templates/*.json and can override built-in templates by name.",
                args: {},
                async execute(args, ctx) {
                    return JSON.stringify(listRpaTemplates(), null, 2);
                },
            }),
            rpa_runs_list: tool({
                description: "List saved RPA workflow runs across persisted MCP sessions.",
                args: {},
                async execute(args, ctx) {
                    const runs = listRpaRunRecords()
                        .map((record) => summarizeRpaRunRecord(record))
                        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
                    return JSON.stringify({ currentSessionId: sessionId, count: runs.length, runs }, null, 2);
                },
            }),
            rpa_dashboard: tool({
                description: "Return an aggregated RPA dashboard with status counts, active locks, recent runs, workflows, and runs needing input.",
                args: {
                    limit: schema.number().optional(),
                },
                async execute({ limit }, ctx) {
                    return JSON.stringify(buildRpaDashboard(limit), null, 2);
                },
            }),
            rpa_run_get: tool({
                description: "Read a saved RPA workflow run.",
                args: {
                    runId: schema.string(),
                },
                async execute({ runId }, ctx) {
                    return JSON.stringify(getRpaRun(runId), null, 2);
                },
            }),
            rpa_run_cancel: tool({
                description: "Request cancellation for an RPA workflow run.",
                args: {
                    runId: schema.string(),
                },
                async execute({ runId }, ctx) {
                    return JSON.stringify(await cancelRpaRun(runId), null, 2);
                },
            }),
            rpa_run: tool({
                description: "Use submit_once for a guarded CSS click with sourceUrl and receipt {url,selector,text,openHistory?}. Resume checks evidence only. download.compareBy compares CSVs, transform.compare_rows compares arrays, and repairHints captures selector repair evidence. Run or resume a native real-browser-mcp RPA workflow on the real Chrome profile, auto-preparing the foreground window when possible. Actions support continueOnError to record failures without stopping the workflow. Workflows may declare inputSchema with required fields and type constraints for pre-flight validation. Control-flow actions (if/else/end_if, for_each/end_for_each, transform, pause) enable conditional logic, loops over arrays, in-workflow data manipulation, and human-in-the-loop pauses without invoking browser tools. Workflows may also use call_workflow for inline sub-workflow expansion, set_file_input for file uploads, inputs[] plus concurrency for batch fan-out, tab aliases/storeTabAs for multi-tab workflows, dryRun previews, and delayMs/scheduleAt scheduling. Terminal runs can emit structured event logs, invoke configured webhook hooks, and optionally POST notifications when config.notifications.webhookUrl is set.",
                args: {
                    workflow: schema.any().optional(),
                    input: schema.any().optional(),
                    inputs: schema.array(schema.any()).optional(),
                    concurrency: schema.number().optional(),
                    contextId: schema.string().optional(),
                    runId: schema.string().optional(),
                    resume: schema.boolean().optional(),
                    confirmedCheckpoint: schema.string().optional(),
                    maxSteps: schema.number().optional(),
                    timeoutMs: schema.number().optional(),
                    dryRun: schema.boolean().optional(),
                    delayMs: schema.number().optional(),
                    scheduleAt: schema.string().optional(),
                    backend: schema.string().optional(),
                },
                async execute({ workflow, input, inputs, concurrency, contextId, runId, resume, confirmedCheckpoint, maxSteps, timeoutMs, dryRun, delayMs, scheduleAt, backend }, ctx) {
                    if (inputs !== undefined) {
                        if (confirmedCheckpoint !== undefined)
                            throw new Error("confirmedCheckpoint is only valid on a single resumed run");
                        if (resume) {
                            throw new Error("rpa_run does not support resume=true together with batch inputs");
                        }
                        if (input !== undefined) {
                            throw new Error("rpa_run accepts either input or inputs, not both");
                        }
                        const batch = await runRpaBatchWorkflow({ workflow, inputs, contextId, runId, maxSteps, timeoutMs, backend, dryRun, delayMs, scheduleAt, concurrency });
                        return JSON.stringify(batch, null, 2);
                    }
                    const record = await runRpaWorkflow({ workflow, input, contextId, runId, resume, confirmedCheckpoint, maxSteps, timeoutMs, backend, dryRun, delayMs, scheduleAt });
                    return JSON.stringify(record, null, 2);
                },
            }),
        },
    };
};
export default plugin;
