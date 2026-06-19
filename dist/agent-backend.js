import net from "net";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { spawn } from "child_process";
import { createRequire } from "module";
import { createHash } from "crypto";
const agentRequire = createRequire(import.meta.url);
const REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_PAGE_TEXT_LIMIT = 20000;
const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_POLL_MS = 200;
const ENV_PREFIX = "REAL_BROWSER_MCP";
const BASE_DIR = join(homedir(), ".real-browser-mcp");
const DEFAULT_DOWNLOADS_DIR = join(BASE_DIR, "downloads");
function envName(name) {
    return `${ENV_PREFIX}_${name}`;
}
function envValue(name) {
    return process.env[envName(name)];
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
    socket.write(JSON.stringify(msg) + "\n");
}
async function sleep(ms) {
    return await new Promise((resolve) => setTimeout(resolve, ms));
}
function parseEnvNumber(value) {
    if (!value)
        return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}
function safeAgentSessionPart(value, fallback = "session") {
    const trimmed = String(value || "").trim();
    const safe = trimmed.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^_+|_+$/g, "");
    return safe || fallback;
}
function shortenAgentSession(value, maxLength = 24) {
    const safe = safeAgentSessionPart(value, "session");
    if (safe.length <= maxLength)
        return safe;
    return `codex-${createHash("sha1").update(safe).digest("hex").slice(0, 16)}`;
}
function getAgentSession(sessionId, explicitSession) {
    const explicit = explicitSession?.trim();
    if (explicit)
        return shortenAgentSession(explicit);
    const override = envValue("AGENT_SESSION")?.trim();
    if (override)
        return shortenAgentSession(override);
    return shortenAgentSession(`codex-${sessionId}`);
}
function getAgentPortForSession(session) {
    let hash = 0;
    for (let i = 0; i < session.length; i++) {
        hash = (hash << 5) - hash + session.charCodeAt(i);
        hash |= 0;
    }
    return 49152 + (Math.abs(hash) % 16383);
}
function getAgentConnectionInfo(session) {
    const socketOverride = envValue("AGENT_SOCKET")?.trim();
    if (socketOverride) {
        return { type: "unix", path: socketOverride };
    }
    const hostOverride = envValue("AGENT_HOST")?.trim();
    const portOverride = parseEnvNumber(envValue("AGENT_PORT"));
    const transportOverride = envValue("AGENT_TRANSPORT")?.toLowerCase();
    const forceTcp = transportOverride === "tcp" || envValue("AGENT_TCP") === "1";
    if (hostOverride || portOverride !== null || forceTcp || process.platform === "win32") {
        const host = hostOverride || "127.0.0.1";
        const port = portOverride ?? getAgentPortForSession(session);
        return { type: "tcp", host, port };
    }
    return { type: "unix", path: join(tmpdir(), `agent-browser-${session}.sock`) };
}
function isLocalHost(host) {
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
function resolveAgentDaemonPath() {
    const override = envValue("AGENT_DAEMON")?.trim();
    if (override)
        return override;
    try {
        return agentRequire.resolve("agent-browser/dist/daemon.js");
    }
    catch {
        return null;
    }
}
function resolveAgentNodePath() {
    const override = envValue("AGENT_NODE")?.trim();
    return override || process.execPath;
}
export function getAgentPackageVersion() {
    try {
        const pkgPath = agentRequire.resolve("agent-browser/package.json");
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        return typeof pkg?.version === "string" ? pkg.version : null;
    }
    catch {
        return null;
    }
}
function shouldAutoStartAgent(connection) {
    const autoStart = envValue("AGENT_AUTOSTART")?.toLowerCase();
    if (autoStart && ["0", "false", "no"].includes(autoStart))
        return false;
    if (connection.type === "unix")
        return true;
    return connection.type === "tcp" && process.platform === "win32" && isLocalHost(connection.host);
}
async function maybeStartAgentDaemon(connection, session) {
    if (!shouldAutoStartAgent(connection))
        return;
    const daemonPath = resolveAgentDaemonPath();
    if (!daemonPath) {
        throw new Error(`agent-browser dependency not found. Install agent-browser or set ${envName("AGENT_DAEMON")}.`);
    }
    try {
        const child = spawn(resolveAgentNodePath(), [daemonPath], {
            detached: true,
            stdio: "ignore",
            env: {
                ...process.env,
                AGENT_BROWSER_SESSION: session,
                AGENT_BROWSER_DAEMON: "1",
            },
        });
        child.unref();
    }
    catch {
        // ignore
    }
}
function buildEvalScript(body) {
    return `(async () => { ${body} })()`;
}
function buildAgentTypeScript(selector, indexValue, text, clear) {
    const payload = { selector, index: indexValue, text, clear };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let matches = [];
    try {
      matches = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = matches[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    const tag = element.tagName ? element.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (payload.clear) element.value = "";
      element.value = (element.value || "") + payload.text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true };
    }
    if (element.isContentEditable) {
      if (payload.clear) element.textContent = "";
      element.textContent = (element.textContent || "") + payload.text;
      element.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true };
    }
    return { ok: false, error: "Element is not typable" };
  `);
}
function buildAgentSelectScript(selector, indexValue, value, label, optionIndex) {
    const payload = {
        selector,
        index: indexValue,
        value: value ?? null,
        label: label ?? null,
        optionIndex: Number.isFinite(optionIndex) ? optionIndex : null,
    };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let matches = [];
    try {
      matches = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = matches[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    if (!element.tagName || element.tagName.toUpperCase() !== "SELECT") {
      return { ok: false, error: "Element is not a select" };
    }
    const options = Array.from(element.options || []);
    let chosen = null;
    if (payload.value !== null) {
      chosen = options.find((option) => option.value === payload.value) || null;
    }
    if (!chosen && payload.label !== null) {
      const target = payload.label.trim();
      chosen = options.find((option) => (option.label || option.textContent || "").trim() === target) || null;
    }
    if (!chosen && payload.optionIndex !== null) {
      chosen = options[payload.optionIndex] || null;
    }
    if (!chosen) return { ok: false, error: "Option not found" };
    element.value = chosen.value;
    chosen.selected = true;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ok: true,
      value: element.value,
      label: (chosen.label || chosen.textContent || "").trim(),
    };
  `);
}
function buildAgentPageTextScript(limit, pattern, flags) {
    const payload = { limit, pattern, flags };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    const safeString = (value) => (typeof value === "string" ? value : "");
    const bodyText = safeString(document.body ? document.body.innerText : "");
    const inputText = Array.from(document.querySelectorAll("input, textarea, [contenteditable='true']"))
      .map((element) => {
        if (element.tagName === "INPUT" || element.tagName === "TEXTAREA") {
          return safeString(element.value);
        }
        return safeString(element.textContent);
      })
      .filter(Boolean)
      .join("\n");
    const combined = [bodyText, inputText].filter(Boolean).join("\n\n");
    const maxSize = Number.isFinite(payload.limit) ? payload.limit : ${DEFAULT_PAGE_TEXT_LIMIT};
    const text = combined.slice(0, Math.max(0, maxSize));
    let matches = [];
    if (payload.pattern) {
      try {
        const re = new RegExp(payload.pattern, payload.flags || "i");
        let match;
        while ((match = re.exec(text)) && matches.length < 50) {
          matches.push(match[0]);
          if (!re.global) break;
        }
      } catch {
        matches = [];
      }
    }
    return {
      url: location.href,
      title: document.title,
      text,
      matches,
    };
  `);
}
function buildAgentListScript(selector, limit) {
    const payload = { selector, limit };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const maxItems = Math.min(Math.max(1, payload.limit || ${DEFAULT_LIST_LIMIT}), 200);
    const items = nodes.slice(0, maxItems).map((element) => ({
      text: (element.innerText || element.textContent || "").trim().slice(0, 200),
      tag: (element.tagName || "").toLowerCase(),
      ariaLabel: element.getAttribute ? element.getAttribute("aria-label") : null,
    }));
    return { ok: true, value: { items, count: nodes.length } };
  `);
}
function buildAgentNthValueScript(selector, indexValue) {
    const payload = { selector, index: indexValue };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    const value = element.value !== undefined ? element.value : "";
    return { ok: true, value: typeof value === "string" ? value : String(value ?? "") };
  `);
}
function buildAgentNthAttributeScript(selector, indexValue, attribute) {
    const payload = { selector, index: indexValue, attribute };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    const value = element.getAttribute ? element.getAttribute(payload.attribute) : null;
    return { ok: true, value };
  `);
}
function buildAgentNthPropertyScript(selector, indexValue, property) {
    const payload = { selector, index: indexValue, property };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    return { ok: true, value: element[payload.property] };
  `);
}
function buildAgentOuterHtmlScript(selector, indexValue) {
    const payload = { selector, index: indexValue };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    return { ok: true, value: element.outerHTML };
  `);
}
function ensureEvalResult(result, fallback) {
    if (!result || typeof result !== "object" || result.ok !== true) {
        const message = typeof result?.error === "string" ? result.error : fallback;
        throw new Error(message);
    }
    return result.value;
}
function safeSessionFilePart(value) {
    return String(value || "session").replace(/[^a-zA-Z0-9._-]/g, "_");
}
function makeTempArtifactPath(session, prefix, ext) {
    const dir = join(BASE_DIR, "artifacts", safeSessionFilePart(session));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${prefix}-${Date.now()}-${process.pid}.${ext.replace(/^\./, "")}`);
}
function buildAgentGenericEvaluateScript(expression, selector, indexValue = 0, argsValue = null) {
    const payload = {
        selector: selector ?? null,
        index: Number.isFinite(indexValue) ? indexValue : 0,
        args: argsValue ?? null,
        expression,
    };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let element = null;
    if (payload.selector) {
      const matches = Array.from(document.querySelectorAll(payload.selector));
      element = matches[payload.index] || null;
    }
    const candidate = (${expression});
    if (typeof candidate === "function") {
      return await candidate(element, payload.args);
    }
    return candidate;
  `);
}
function buildAgentResolveIndexedDragScript(sourceSelector, sourceIndex, targetSelector, targetIndex, attributeName, sourceToken, targetToken) {
    const payload = {
        sourceSelector,
        sourceIndex,
        targetSelector,
        targetIndex,
        attributeName,
        sourceToken,
        targetToken,
    };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    const cleanup = () => {
      document.querySelectorAll(\`[\${payload.attributeName}]\`).forEach((element) => {
        element.removeAttribute(payload.attributeName);
      });
    };
    cleanup();
    let sources = [];
    let targets = [];
    try {
      sources = Array.from(document.querySelectorAll(payload.sourceSelector));
    } catch {
      return { ok: false, error: "Invalid source selector" };
    }
    try {
      targets = Array.from(document.querySelectorAll(payload.targetSelector));
    } catch {
      return { ok: false, error: "Invalid target selector" };
    }
    const source = sources[payload.sourceIndex];
    if (!source) return { ok: false, error: "Source element not found" };
    const target = targets[payload.targetIndex];
    if (!target) return { ok: false, error: "Target element not found" };
    source.setAttribute(payload.attributeName, payload.sourceToken);
    target.setAttribute(payload.attributeName, payload.targetToken);
    return {
      ok: true,
      value: {
        sourceSelector: \`[\${payload.attributeName}="\${payload.sourceToken}"]\`,
        targetSelector: \`[\${payload.attributeName}="\${payload.targetToken}"]\`,
      },
    };
  `);
}
function buildAgentMarkIndexedElementScript(selector, indexValue, attributeName, token) {
    const payload = { selector, index: indexValue, attributeName, token };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    let nodes = [];
    try {
      nodes = Array.from(document.querySelectorAll(payload.selector));
    } catch {
      return { ok: false, error: "Invalid selector" };
    }
    const element = nodes[payload.index];
    if (!element) return { ok: false, error: "Element not found" };
    element.setAttribute(payload.attributeName, payload.token);
    return { ok: true, selector: \`[\${payload.attributeName}="\${payload.token}"]\` };
  `);
}
function buildAgentClearMarkedElementsScript(attributeName) {
    const payload = { attributeName };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    for (const element of Array.from(document.querySelectorAll(\`[\${payload.attributeName}]\`))) {
      element.removeAttribute(payload.attributeName);
    }
    return { ok: true };
  `);
}
function dedupeAgentRequests(requests) {
    const out = [];
    let previousKey = null;
    let previousTimestamp = null;
    for (const entry of Array.isArray(requests) ? requests : []) {
        const timestamp = Number.isFinite(entry?.timestamp) ? Number(entry.timestamp) : null;
        const key = JSON.stringify({
            url: typeof entry?.url === "string" ? entry.url : "",
            method: typeof entry?.method === "string" ? entry.method : "",
            resourceType: typeof entry?.resourceType === "string" ? entry.resourceType : "",
            status: Number.isFinite(entry?.status) ? Number(entry.status) : null,
            failed: entry?.failed === true,
            failure: typeof entry?.failure === "string" ? entry.failure : "",
            errorText: typeof entry?.errorText === "string" ? entry.errorText : "",
        });
        if (key === previousKey &&
            timestamp !== null &&
            previousTimestamp !== null &&
            Math.abs(timestamp - previousTimestamp) <= 25) {
            continue;
        }
        out.push(entry);
        previousKey = key;
        previousTimestamp = timestamp;
    }
    return out;
}
function buildAgentClearIndexedDragScript(attributeName) {
    const payload = { attributeName };
    return buildEvalScript(`
    const payload = ${JSON.stringify(payload)};
    document.querySelectorAll(\`[\${payload.attributeName}]\`).forEach((element) => {
      element.removeAttribute(payload.attributeName);
    });
    return { ok: true };
  `);
}
export function createAgentBackend(sessionId, options) {
    const session = getAgentSession(sessionId, options?.agentSession);
    const connection = getAgentConnectionInfo(session);
    const downloadsDir = (() => {
        const raw = envValue("AGENT_DOWNLOADS_DIR")?.trim();
        if (!raw)
            return DEFAULT_DOWNLOADS_DIR;
        return isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
    })();
    mkdirSync(downloadsDir, { recursive: true });
    const downloads = [];
    function resolveDownloadPath(filename, urlValue) {
        let name = typeof filename === "string" ? filename.trim() : "";
        if (!name && typeof urlValue === "string") {
            try {
                const u = new URL(urlValue);
                name = basename(u.pathname) || "";
            }
            catch {
                // ignore
            }
        }
        if (!name)
            name = `download-${Date.now()}`;
        const fullPath = isAbsolute(name) ? name : join(downloadsDir, name);
        mkdirSync(dirname(fullPath), { recursive: true });
        return fullPath;
    }
    function recordDownload(entry) {
        downloads.unshift({ ...entry, timestamp: new Date().toISOString() });
        if (downloads.length > 50)
            downloads.length = 50;
    }
    let agentSocket = null;
    let agentReqId = 0;
    const agentPending = new Map();
    function rejectPendingAgentRequests(error) {
        for (const [messageId, pending] of agentPending.entries()) {
            pending.reject(error);
            agentPending.delete(messageId);
        }
    }
    function getAgentLaunchPrerequisiteError() {
        const installHint = "Run `npx real-browser-mcp agent-install` or `npx playwright install chromium`.";
        const explicitExecutable = process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
        if (explicitExecutable) {
            return existsSync(explicitExecutable)
                ? null
                : `Configured agent browser executable is missing at ${explicitExecutable}. ${installHint}`;
        }
        try {
            const playwright = agentRequire("playwright-core");
            const executablePath = typeof playwright?.chromium?.executablePath === "function" ? playwright.chromium.executablePath() : "";
            if (typeof executablePath === "string" && executablePath.trim()) {
                return existsSync(executablePath)
                    ? null
                    : `Playwright browser executable is missing at ${executablePath}. ${installHint}`;
            }
        }
        catch {
            // ignore and fall through
        }
        return `Could not resolve a Playwright browser executable for agent-browser. ${installHint}`;
    }
    async function connectToAgent() {
        const gatewayToken = envValue("AGENT_GATEWAY_TOKEN")?.trim();
        return await new Promise((resolve, reject) => {
            const socket = connection.type === "unix"
                ? net.createConnection(connection.path)
                : net.createConnection({ host: connection.host, port: connection.port });
            socket.once("connect", () => {
                // Send auth handshake first when connecting via TCP with a token.
                if (connection.type === "tcp" && gatewayToken) {
                    socket.write(JSON.stringify({ authToken: gatewayToken }) + "\n");
                }
                resolve(socket);
            });
            socket.once("error", (err) => reject(err));
        });
    }
    async function ensureAgentSocket() {
        if (agentSocket && !agentSocket.destroyed)
            return agentSocket;
        try {
            agentSocket = await connectToAgent();
        }
        catch {
            await maybeStartAgentDaemon(connection, session);
            for (let attempt = 0; attempt < 20; attempt++) {
                await sleep(100);
                try {
                    agentSocket = await connectToAgent();
                    break;
                }
                catch { }
            }
        }
        if (!agentSocket || agentSocket.destroyed) {
            const target = connection.type === "unix" ? connection.path : `${connection.host}:${connection.port}`;
            throw new Error(`Could not connect to agent-browser daemon at ${target}.`);
        }
        agentSocket.setNoDelay(true);
        agentSocket.on("data", createJsonLineParser((msg) => {
            if (!msg || msg.id === undefined)
                return;
            const messageId = typeof msg.id === "string" ? msg.id : String(msg.id);
            const pending = agentPending.get(messageId);
            if (!pending) {
                if (msg.success === false && typeof msg.error === "string" && agentPending.size > 0) {
                    rejectPendingAgentRequests(new Error(msg.error));
                }
                return;
            }
            agentPending.delete(messageId);
            const res = msg;
            if (!res.success)
                pending.reject(new Error(res.error || "Agent browser error"));
            else
                pending.resolve(res.data);
        }));
        agentSocket.on("close", () => {
            rejectPendingAgentRequests(new Error("Agent browser connection closed"));
            agentSocket = null;
        });
        agentSocket.on("error", () => {
            agentSocket = null;
        });
        return agentSocket;
    }
    async function agentRequest(action, payload) {
        const socket = await ensureAgentSocket();
        const id = `a${++agentReqId}`;
        return await new Promise((resolve, reject) => {
            agentPending.set(id, { action, resolve, reject });
            writeJsonLine(socket, { id, action, ...payload });
            setTimeout(() => {
                if (!agentPending.has(id))
                    return;
                agentPending.delete(id);
                reject(new Error("Timed out waiting for agent-browser response"));
            }, REQUEST_TIMEOUT_MS);
        });
    }
    async function agentCommand(action, payload) {
        return await agentRequest(action, payload);
    }
    async function withTab(tabId, action) {
        if (!Number.isFinite(tabId))
            return await action();
        await agentCommand("tab_switch", { index: tabId });
        return await action();
    }
    async function agentEvaluate(script) {
        const data = await agentCommand("evaluate", { script });
        return data?.result;
    }
    async function waitForCount(selector, minimum, timeoutMs, pollMs) {
        const timeout = Math.max(0, timeoutMs);
        const poll = Math.max(0, pollMs || DEFAULT_POLL_MS);
        const start = Date.now();
        while (true) {
            const data = await agentCommand("count", { selector });
            const count = Number(data?.count ?? 0);
            if (count >= minimum)
                return count;
            if (!timeout || Date.now() - start >= timeout)
                return count;
            await sleep(poll);
        }
    }
    async function agentQuery(args) {
        const selector = typeof args.selector === "string" ? args.selector : undefined;
        const mode = typeof args.mode === "string" && args.mode ? args.mode : "text";
        const indexValue = Number.isFinite(args.index) ? args.index : 0;
        const limitValue = Number.isFinite(args.limit)
            ? args.limit
            : mode === "page_text"
                ? DEFAULT_PAGE_TEXT_LIMIT
                : DEFAULT_LIST_LIMIT;
        const timeoutValue = Number.isFinite(args.timeoutMs) ? args.timeoutMs : 0;
        const pollValue = Number.isFinite(args.pollMs) ? args.pollMs : DEFAULT_POLL_MS;
        const pattern = typeof args.pattern === "string" ? args.pattern : null;
        const flags = typeof args.flags === "string" ? args.flags : "i";
        if (mode === "page_text") {
            if (selector && timeoutValue > 0) {
                await waitForCount(selector, 1, timeoutValue, pollValue);
            }
            const pageText = await agentEvaluate(buildAgentPageTextScript(limitValue, pattern, flags));
            return { content: JSON.stringify({ ok: true, value: pageText }, null, 2) };
        }
        if (!selector)
            throw new Error("selector is required");
        if (mode === "exists") {
            const count = await waitForCount(selector, 1, timeoutValue, pollValue);
            return {
                content: JSON.stringify({ ok: true, value: { exists: count > 0, count } }, null, 2),
            };
        }
        const count = await waitForCount(selector, indexValue + 1, timeoutValue, pollValue);
        if (count <= indexValue) {
            throw new Error(`No matches for selector: ${selector}`);
        }
        if (mode === "text") {
            const data = indexValue > 0
                ? await agentCommand("nth", { selector, index: indexValue, subaction: "text" })
                : await agentCommand("innertext", { selector });
            return { content: typeof data?.text === "string" ? data.text : "" };
        }
        if (mode === "value") {
            if (indexValue > 0) {
                const result = ensureEvalResult(await agentEvaluate(buildAgentNthValueScript(selector, indexValue)), "Value lookup failed");
                return { content: typeof result === "string" ? result : JSON.stringify(result) };
            }
            const data = await agentCommand("inputvalue", { selector });
            return { content: typeof data?.value === "string" ? data.value : "" };
        }
        if (mode === "attribute") {
            if (!args.attribute)
                throw new Error("attribute is required");
            if (indexValue > 0) {
                const result = ensureEvalResult(await agentEvaluate(buildAgentNthAttributeScript(selector, indexValue, args.attribute)), "Attribute lookup failed");
                return { content: typeof result === "string" ? result : JSON.stringify(result) };
            }
            const data = await agentCommand("getattribute", { selector, attribute: args.attribute });
            return { content: typeof data?.value === "string" ? data.value : JSON.stringify(data?.value) };
        }
        if (mode === "property") {
            if (!args.property)
                throw new Error("property is required");
            const result = ensureEvalResult(await agentEvaluate(buildAgentNthPropertyScript(selector, indexValue, args.property)), "Property lookup failed");
            return { content: typeof result === "string" ? result : JSON.stringify(result) };
        }
        if (mode === "html") {
            const result = ensureEvalResult(await agentEvaluate(buildAgentOuterHtmlScript(selector, indexValue)), "HTML lookup failed");
            return { content: typeof result === "string" ? result : JSON.stringify(result) };
        }
        if (mode === "list") {
            const listResult = ensureEvalResult(await agentEvaluate(buildAgentListScript(selector, limitValue)), "List lookup failed");
            return { content: JSON.stringify({ ok: true, value: listResult }, null, 2) };
        }
        throw new Error(`Unknown mode: ${mode}`);
    }
    async function agentConsoleLike(tool, clear = false) {
        const data = await agentCommand(tool, { clear });
        return { content: JSON.stringify(data ?? [], null, 2) };
    }
    async function saveAgentStateToJson() {
        const path = makeTempArtifactPath(session, "storage-state", "json");
        await agentCommand("state_save", { path });
        try {
            return JSON.parse(readFileSync(path, "utf8"));
        }
        finally {
            if (existsSync(path))
                unlinkSync(path);
        }
    }
    async function loadAgentStateFromJson(state) {
        const path = makeTempArtifactPath(session, "storage-state-load", "json");
        writeFileSync(path, JSON.stringify(state, null, 2), "utf8");
        try {
            await agentCommand("state_load", { path });
        }
        finally {
            if (existsSync(path))
                unlinkSync(path);
        }
    }
    function tryParseUrl(value) {
        if (typeof value !== "string" || !value.trim())
            return null;
        try {
            return new URL(value.trim());
        }
        catch {
            return null;
        }
    }
    function normalizeCookieDomain(value) {
        return String(value || "")
            .trim()
            .replace(/^\./, "")
            .toLowerCase();
    }
    function cookieHostnameMatches(hostname, cookieDomain) {
        if (!cookieDomain)
            return true;
        const host = hostname.toLowerCase();
        return host === cookieDomain || host.endsWith(`.${cookieDomain}`);
    }
    function cookiePathMatches(pathname, cookiePathValue) {
        const requestPath = pathname || "/";
        const cookiePath = typeof cookiePathValue === "string" && cookiePathValue.startsWith("/") ? cookiePathValue : "/";
        if (cookiePath === "/")
            return true;
        if (requestPath === cookiePath)
            return true;
        if (!requestPath.startsWith(cookiePath))
            return false;
        return cookiePath.endsWith("/") || requestPath.charAt(cookiePath.length) === "/";
    }
    function cookieMatchesUrl(cookie, url) {
        const cookieUrl = tryParseUrl(cookie?.url);
        if (cookieUrl) {
            if (!cookieHostnameMatches(url.hostname, normalizeCookieDomain(cookieUrl.hostname)))
                return false;
            if (cookieUrl.protocol === "https:" && url.protocol !== "https:")
                return false;
            return cookiePathMatches(url.pathname || "/", cookieUrl.pathname);
        }
        const cookieDomain = normalizeCookieDomain(cookie?.domain);
        if (!cookieHostnameMatches(url.hostname, cookieDomain))
            return false;
        if (cookie?.secure && url.protocol !== "https:")
            return false;
        return cookiePathMatches(url.pathname || "/", cookie?.path);
    }
    function cookieMatchesOrigin(cookie, url) {
        const cookieUrl = tryParseUrl(cookie?.url);
        if (cookieUrl) {
            return cookieUrl.origin === url.origin;
        }
        const cookieDomain = normalizeCookieDomain(cookie?.domain);
        if (!cookieHostnameMatches(url.hostname, cookieDomain))
            return false;
        if (cookie?.secure && url.protocol !== "https:")
            return false;
        return true;
    }
    function cookieMatchesQuery(cookie, query) {
        if (typeof query.name === "string" && query.name.trim() && cookie?.name !== query.name.trim()) {
            return false;
        }
        if (typeof query.domain === "string" && query.domain.trim()) {
            const domain = normalizeCookieDomain(query.domain);
            if (normalizeCookieDomain(cookie?.domain) !== domain)
                return false;
        }
        const url = tryParseUrl(query.url);
        if (url && !cookieMatchesUrl(cookie, url))
            return false;
        return true;
    }
    function filterAgentCookies(cookies, query) {
        return cookies.filter((cookie) => cookieMatchesQuery(cookie, query));
    }
    function getAgentCookieKey(cookie) {
        return JSON.stringify([String(cookie?.name || ""), String(cookie?.domain || ""), String(cookie?.path || "/")]);
    }
    function toAgentCookie(cookie) {
        const agentCookie = {
            name: String(cookie?.name || ""),
            value: String(cookie?.value ?? ""),
        };
        if (typeof cookie?.url === "string" && cookie.url.trim()) {
            agentCookie.url = cookie.url.trim();
        }
        if (typeof cookie?.domain === "string" && cookie.domain) {
            agentCookie.domain = cookie.domain;
        }
        if (typeof cookie?.path === "string" && cookie.path) {
            agentCookie.path = cookie.path;
        }
        const expires = Number(cookie?.expirationDate ?? cookie?.expires);
        if (Number.isFinite(expires)) {
            agentCookie.expires = expires;
        }
        if (typeof cookie?.httpOnly === "boolean") {
            agentCookie.httpOnly = cookie.httpOnly;
        }
        if (typeof cookie?.secure === "boolean") {
            agentCookie.secure = cookie.secure;
        }
        if (typeof cookie?.sameSite === "string" && cookie.sameSite) {
            agentCookie.sameSite = cookie.sameSite;
        }
        return agentCookie;
    }
    async function replaceAgentCookies(cookies) {
        await agentCommand("cookies_clear", {});
        const nextCookies = cookies.map((cookie) => toAgentCookie(cookie)).filter((cookie) => cookie.name);
        if (!nextCookies.length)
            return;
        await agentCommand("cookies_set", { cookies: nextCookies });
    }
    async function getCurrentAgentUrl() {
        const current = await agentCommand("url", {}).catch(() => ({ url: "" }));
        return tryParseUrl(current?.url);
    }
    async function getAgentCookies(query) {
        const url = tryParseUrl(query.url);
        const data = await agentCommand("cookies_get", url ? { urls: [url.toString()] } : {});
        const cookies = Array.isArray(data?.cookies) ? data.cookies : Array.isArray(data) ? data : [];
        return filterAgentCookies(cookies, query);
    }
    async function requestTool(tool, args) {
        switch (tool) {
            case "get_tabs": {
                const data = await agentCommand("tab_list", {});
                const tabs = Array.isArray(data?.tabs) ? data.tabs : [];
                const mapped = tabs.map((tab) => ({
                    id: tab.index,
                    url: tab.url,
                    title: tab.title,
                    active: tab.active,
                    windowId: tab.windowId ?? 0,
                }));
                return { content: JSON.stringify(mapped, null, 2) };
            }
            case "list_downloads": {
                return { content: JSON.stringify({ downloads }, null, 2) };
            }
            case "open_tab": {
                const active = args.active;
                let previousActive = null;
                if (active === false) {
                    const list = await agentCommand("tab_list", {});
                    if (Number.isFinite(list?.active))
                        previousActive = list.active;
                }
                const created = await agentCommand("tab_new", {});
                if (args.url) {
                    await agentCommand("navigate", { url: args.url });
                }
                if (active === false && previousActive !== null) {
                    await agentCommand("tab_switch", { index: previousActive });
                }
                return { content: { tabId: created.index, url: args.url, active: active !== false } };
            }
            case "close_tab": {
                const payload = {};
                if (Number.isFinite(args.tabId))
                    payload.index = args.tabId;
                const result = await agentCommand("tab_close", payload);
                const closed = Number.isFinite(result?.closed) ? result.closed : args.tabId;
                return { content: { tabId: closed, remaining: result?.remaining } };
            }
            case "navigate": {
                return await withTab(args.tabId, async () => {
                    if (!args.url)
                        throw new Error("URL is required");
                    await agentCommand("navigate", { url: args.url });
                    return { content: `Navigated to ${args.url}` };
                });
            }
            case "hover": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (indexValue) {
                        await agentCommand("nth", { selector: args.selector, index: indexValue, subaction: "hover" });
                    }
                    else {
                        await agentCommand("hover", { selector: args.selector });
                    }
                    return { content: JSON.stringify({ hovered: true, selector: args.selector }, null, 2) };
                });
            }
            case "press_key": {
                return await withTab(args.tabId, async () => {
                    if (!args.key)
                        throw new Error("key is required");
                    await agentCommand("press", { key: String(args.key) });
                    return { content: JSON.stringify({ key: String(args.key) }, null, 2) };
                });
            }
            case "download": {
                return await withTab(args.tabId, async () => {
                    const url = typeof args.url === "string" ? args.url.trim() : "";
                    const selector = typeof args.selector === "string" ? args.selector.trim() : "";
                    const filename = typeof args.filename === "string" ? args.filename.trim() : "";
                    const waitValue = args.wait === undefined ? false : !!args.wait;
                    const timeoutValue = Number.isFinite(args.downloadTimeoutMs) ? args.downloadTimeoutMs : undefined;
                    if (!url && !selector)
                        throw new Error("url or selector is required");
                    if (url && selector)
                        throw new Error("Provide either url or selector, not both");
                    if (!waitValue) {
                        if (selector) {
                            await agentCommand("click", { selector });
                            return { content: JSON.stringify({ ok: true, started: true, selector }, null, 2) };
                        }
                        await agentCommand("navigate", { url });
                        return { content: JSON.stringify({ ok: true, started: true, url }, null, 2) };
                    }
                    if (selector) {
                        const path = resolveDownloadPath(filename || undefined);
                        const data = await agentCommand("download", { selector, path });
                        const entry = {
                            path: String(data?.path || path),
                            filename: typeof data?.suggestedFilename === "string" ? data.suggestedFilename : undefined,
                            url: url || undefined,
                        };
                        recordDownload({ path: entry.path, filename: entry.filename, url: entry.url });
                        return { content: JSON.stringify({ ok: true, ...entry }, null, 2) };
                    }
                    const path = resolveDownloadPath(filename || undefined, url);
                    const waitForDownload = agentCommand("waitfordownload", { path, timeout: timeoutValue });
                    let navigateError = null;
                    await agentCommand("navigate", { url }).catch((error) => {
                        navigateError = error instanceof Error ? error : new Error(String(error));
                    });
                    let data;
                    try {
                        data = await waitForDownload;
                    }
                    catch (error) {
                        if (navigateError)
                            throw navigateError;
                        throw error;
                    }
                    const entry = {
                        path: String(data?.path || path),
                        filename: typeof data?.filename === "string" ? data.filename : undefined,
                        url: typeof data?.url === "string" ? data.url : url,
                    };
                    recordDownload({ path: entry.path, filename: entry.filename, url: entry.url });
                    return { content: JSON.stringify({ ok: true, ...entry }, null, 2) };
                });
            }
            case "click": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (indexValue) {
                        await agentCommand("nth", { selector: args.selector, index: indexValue, subaction: "click" });
                    }
                    else {
                        await agentCommand("click", { selector: args.selector });
                    }
                    return { content: `Clicked ${args.selector}` };
                });
            }
            case "check": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (indexValue) {
                        await agentCommand("nth", { selector: args.selector, index: indexValue, subaction: "check" });
                    }
                    else {
                        await agentCommand("check", { selector: args.selector });
                    }
                    return { content: JSON.stringify({ checked: true, selector: args.selector }, null, 2) };
                });
            }
            case "uncheck": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (!indexValue) {
                        await agentCommand("uncheck", { selector: args.selector });
                    }
                    else {
                        const attributeName = "data-real-browser-agent-indexed";
                        const token = `uncheck-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                        const resolvedSelector = ensureEvalResult(await agentEvaluate(buildAgentMarkIndexedElementScript(args.selector, indexValue, attributeName, token)), "Uncheck target resolution failed");
                        try {
                            await agentCommand("uncheck", { selector: resolvedSelector });
                        }
                        finally {
                            await agentEvaluate(buildAgentClearMarkedElementsScript(attributeName)).catch(() => null);
                        }
                    }
                    return { content: JSON.stringify({ checked: false, selector: args.selector }, null, 2) };
                });
            }
            case "focus": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (!indexValue) {
                        await agentCommand("focus", { selector: args.selector });
                    }
                    else {
                        const attributeName = "data-real-browser-agent-indexed";
                        const token = `focus-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                        const resolvedSelector = ensureEvalResult(await agentEvaluate(buildAgentMarkIndexedElementScript(args.selector, indexValue, attributeName, token)), "Focus target resolution failed");
                        try {
                            await agentCommand("focus", { selector: resolvedSelector });
                        }
                        finally {
                            await agentEvaluate(buildAgentClearMarkedElementsScript(attributeName)).catch(() => null);
                        }
                    }
                    return { content: JSON.stringify({ focused: true, selector: args.selector }, null, 2) };
                });
            }
            case "blur": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const result = await agentEvaluate(buildAgentGenericEvaluateScript("(element) => { if (!element) return { ok: false, error: 'Element not found' }; element.blur(); return { ok: true, focused: document.activeElement === element }; }", args.selector, Number.isFinite(args.index) ? args.index : 0));
                    if (!result?.ok)
                        throw new Error(result?.error || "Blur failed");
                    return { content: JSON.stringify({ focused: result.focused, selector: args.selector }, null, 2) };
                });
            }
            case "type": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    if (args.text === undefined)
                        throw new Error("Text is required");
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    if (!indexValue) {
                        await agentCommand("type", {
                            selector: args.selector,
                            text: String(args.text),
                            clear: args.clear,
                        });
                    }
                    else {
                        const result = await agentEvaluate(buildAgentTypeScript(args.selector, indexValue, String(args.text), !!args.clear));
                        if (!result?.ok) {
                            throw new Error(result?.error || "Type failed");
                        }
                    }
                    return { content: `Typed "${args.text}" into ${args.selector}` };
                });
            }
            case "select": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    if (args.value === undefined && args.label === undefined && args.optionIndex === undefined) {
                        throw new Error("value, label, or optionIndex is required");
                    }
                    const indexValue = Number.isFinite(args.index) ? args.index : 0;
                    let selectedValue = args.value;
                    let selectedLabel = args.label;
                    if (indexValue || args.label !== undefined || args.optionIndex !== undefined) {
                        const result = await agentEvaluate(buildAgentSelectScript(args.selector, indexValue, args.value, args.label, args.optionIndex));
                        if (!result?.ok) {
                            throw new Error(result?.error || "Select failed");
                        }
                        selectedValue = result.value;
                        selectedLabel = result.label;
                    }
                    else if (args.value !== undefined) {
                        await agentCommand("select", { selector: args.selector, values: args.value });
                    }
                    const valueText = selectedValue ? String(selectedValue) : "";
                    const labelText = selectedLabel ? String(selectedLabel) : "";
                    const summary = labelText && valueText && labelText !== valueText
                        ? `${labelText} (${valueText})`
                        : labelText || valueText || "option";
                    return { content: `Selected ${summary} in ${args.selector}` };
                });
            }
            case "drag": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector || !args.targetSelector)
                        throw new Error("selector and targetSelector are required");
                    const sourceIndex = Number.isFinite(args.index) ? Number(args.index) : 0;
                    const targetIndex = Number.isFinite(args.targetIndex) ? Number(args.targetIndex) : 0;
                    if (sourceIndex === 0 && targetIndex === 0) {
                        await agentCommand("drag", { source: args.selector, target: args.targetSelector });
                    }
                    else {
                        const attributeName = "data-codex-agent-drag-target";
                        const tokenBase = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                        const resolved = ensureEvalResult(await agentEvaluate(buildAgentResolveIndexedDragScript(args.selector, sourceIndex, args.targetSelector, targetIndex, attributeName, `source-${tokenBase}`, `target-${tokenBase}`)), "Drag target resolution failed");
                        try {
                            await agentCommand("drag", { source: resolved.sourceSelector, target: resolved.targetSelector });
                        }
                        finally {
                            await agentEvaluate(buildAgentClearIndexedDragScript(attributeName)).catch(() => null);
                        }
                    }
                    return {
                        content: JSON.stringify({
                            source: args.selector,
                            target: args.targetSelector,
                            index: sourceIndex,
                            targetIndex,
                            dragged: true,
                        }, null, 2),
                    };
                });
            }
            case "evaluate": {
                return await withTab(args.tabId, async () => {
                    if (!args.expression)
                        throw new Error("expression is required");
                    const result = await agentEvaluate(buildAgentGenericEvaluateScript(String(args.expression), typeof args.selector === "string" ? args.selector : undefined, Number.isFinite(args.index) ? args.index : 0, args.args ?? null));
                    return { content: typeof result === "string" ? result : JSON.stringify(result, null, 2) };
                });
            }
            case "handle_dialog": {
                return await withTab(args.tabId, async () => {
                    const action = typeof args.action === "string" ? args.action : "";
                    if (!action)
                        throw new Error("action is required");
                    await agentCommand("dialog", {
                        response: action === "accept" ? "accept" : "dismiss",
                        promptText: typeof args.promptText === "string" ? args.promptText : undefined,
                    });
                    return { content: JSON.stringify({ handled: true, action }, null, 2) };
                });
            }
            case "set_file_input": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    if (!args.filePath)
                        throw new Error("filePath is required");
                    const rawPath = String(args.filePath).trim();
                    if (!rawPath)
                        throw new Error("filePath is required");
                    const absPath = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
                    const data = await agentCommand("upload", { selector: args.selector, files: absPath });
                    return {
                        content: JSON.stringify({ ok: true, selector: args.selector, uploaded: data?.uploaded ?? [absPath] }, null, 2),
                    };
                });
            }
            case "screenshot": {
                return await withTab(args.tabId, async () => {
                    const data = await agentCommand("screenshot", {
                        format: "png",
                        fullPage: !!args.fullPage,
                        selector: typeof args.selector === "string" ? args.selector : undefined,
                    });
                    const base64 = data?.base64 ? String(data.base64) : "";
                    if (!base64)
                        throw new Error("Screenshot failed");
                    return { content: `data:image/png;base64,${base64}` };
                });
            }
            case "snapshot": {
                return await withTab(args.tabId, async () => {
                    const data = await agentCommand("snapshot", {
                        interactive: args.interactive,
                        compact: args.compact,
                        maxDepth: args.maxDepth,
                        selector: args.selector,
                    });
                    const payload = {
                        snapshot: data?.snapshot ?? "",
                        refs: data?.refs ?? {},
                    };
                    return { content: JSON.stringify(payload, null, 2) };
                });
            }
            case "query": {
                return await withTab(args.tabId, async () => {
                    return await agentQuery(args);
                });
            }
            case "scroll": {
                return await withTab(args.tabId, async () => {
                    const x = Number.isFinite(args.x) ? args.x : 0;
                    const y = Number.isFinite(args.y) ? args.y : 0;
                    await agentCommand("scroll", {
                        selector: args.selector,
                        x,
                        y,
                    });
                    const target = args.selector ? `to ${args.selector}` : `by (${x}, ${y})`;
                    return { content: `Scrolled ${target}` };
                });
            }
            case "highlight": {
                return await withTab(args.tabId, async () => {
                    if (!args.selector)
                        throw new Error("Selector is required");
                    const data = await agentCommand("highlight", { selector: args.selector });
                    return { content: JSON.stringify({ highlighted: !!data?.highlighted, selector: args.selector }, null, 2) };
                });
            }
            case "console": {
                return await withTab(args.tabId, async () => {
                    return await agentConsoleLike("console", !!args.clear);
                });
            }
            case "errors": {
                return await withTab(args.tabId, async () => {
                    return await agentConsoleLike("errors", !!args.clear);
                });
            }
            case "cookies_get": {
                return await withTab(args.tabId, async () => {
                    const cookies = await getAgentCookies(args);
                    return { content: JSON.stringify({ cookies }, null, 2) };
                });
            }
            case "cookies_set": {
                return await withTab(args.tabId, async () => {
                    if (!args.url || !args.name)
                        throw new Error("url and name are required");
                    const cookie = toAgentCookie({
                        name: String(args.name),
                        value: String(args.value ?? ""),
                        url: String(args.url),
                        domain: typeof args.domain === "string" ? args.domain : undefined,
                        path: typeof args.path === "string" ? args.path : undefined,
                        expirationDate: Number.isFinite(args.expirationDate) ? args.expirationDate : undefined,
                        httpOnly: typeof args.httpOnly === "boolean" ? args.httpOnly : undefined,
                        secure: typeof args.secure === "boolean" ? args.secure : undefined,
                        sameSite: typeof args.sameSite === "string" ? args.sameSite : undefined,
                    });
                    await agentCommand("cookies_set", { cookies: [cookie] });
                    return { content: JSON.stringify({ cookie }, null, 2) };
                });
            }
            case "cookies_clear": {
                return await withTab(args.tabId, async () => {
                    const allCookies = await getAgentCookies({});
                    const removedCookies = filterAgentCookies(allCookies, args);
                    if (!removedCookies.length) {
                        return { content: JSON.stringify({ removed: 0, attempted: 0 }, null, 2) };
                    }
                    const removedKeys = new Set(removedCookies.map((cookie) => getAgentCookieKey(cookie)));
                    const keptCookies = allCookies.filter((cookie) => !removedKeys.has(getAgentCookieKey(cookie)));
                    await replaceAgentCookies(keptCookies);
                    return { content: JSON.stringify({ removed: removedCookies.length, attempted: removedCookies.length }, null, 2) };
                });
            }
            case "storage_state_export": {
                return await withTab(args.tabId, async () => {
                    const currentUrl = await getCurrentAgentUrl();
                    const cookies = currentUrl ? await getAgentCookies({ url: currentUrl.toString() }) : [];
                    const local = await agentCommand("storage_get", { type: "local" });
                    const sessionData = await agentCommand("storage_get", { type: "session" });
                    const title = await agentCommand("title", {}).catch(() => ({ title: "" }));
                    const origin = currentUrl?.origin || "";
                    return {
                        content: JSON.stringify({
                            cookies,
                            origins: [
                                {
                                    origin,
                                    title: title?.title || "",
                                    localStorage: Object.entries(local?.data || {}).map(([name, value]) => ({ name, value })),
                                    sessionStorage: Object.entries(sessionData?.data || {}).map(([name, value]) => ({ name, value })),
                                },
                            ],
                        }, null, 2),
                    };
                });
            }
            case "storage_state_import": {
                return await withTab(args.tabId, async () => {
                    const raw = typeof args.state === "string" ? JSON.parse(args.state) : args.state;
                    if (!raw || typeof raw !== "object")
                        throw new Error("state is required");
                    const currentUrl = await getCurrentAgentUrl();
                    const currentOrigin = currentUrl?.origin || "";
                    if (currentUrl) {
                        const allCookies = await getAgentCookies({});
                        const scopedCookies = await getAgentCookies({ url: currentUrl.toString() });
                        const scopedKeys = new Set(scopedCookies.map((cookie) => getAgentCookieKey(cookie)));
                        const retainedCookies = allCookies.filter((cookie) => !scopedKeys.has(getAgentCookieKey(cookie)));
                        const importedCookies = Array.isArray(raw.cookies)
                            ? raw.cookies.map((cookie) => toAgentCookie(cookie)).filter((cookie) => cookieMatchesOrigin(cookie, currentUrl))
                            : [];
                        await replaceAgentCookies([...retainedCookies, ...importedCookies]);
                    }
                    const origins = Array.isArray(raw.origins) ? raw.origins : [];
                    const originEntry = currentOrigin ? origins.find((entry) => entry?.origin === currentOrigin) || null : null;
                    if (originEntry) {
                        await agentCommand("storage_clear", { type: "local" });
                        await agentCommand("storage_clear", { type: "session" });
                        for (const item of Array.isArray(originEntry.localStorage) ? originEntry.localStorage : []) {
                            if (!item?.name)
                                continue;
                            await agentCommand("storage_set", { type: "local", key: item.name, value: String(item.value ?? "") });
                        }
                        for (const item of Array.isArray(originEntry.sessionStorage) ? originEntry.sessionStorage : []) {
                            if (!item?.name)
                                continue;
                            await agentCommand("storage_set", { type: "session", key: item.name, value: String(item.value ?? "") });
                        }
                    }
                    return { content: JSON.stringify({ imported: true, origin: currentOrigin, storageImported: !!originEntry }, null, 2) };
                });
            }
            case "emulate": {
                return await withTab(args.tabId, async () => {
                    const applied = {};
                    const ignored = {};
                    if (Number.isFinite(args.width) && Number.isFinite(args.height)) {
                        await agentCommand("viewport", { width: args.width, height: args.height });
                        applied.viewport = { width: args.width, height: args.height };
                    }
                    else if (args.viewport && Number.isFinite(args.viewport.width) && Number.isFinite(args.viewport.height)) {
                        await agentCommand("viewport", { width: args.viewport.width, height: args.viewport.height });
                        applied.viewport = { width: args.viewport.width, height: args.viewport.height };
                    }
                    const requestedMobile = typeof args?.viewport?.mobile === "boolean" ? args.viewport.mobile : typeof args.mobile === "boolean" ? args.mobile : undefined;
                    if (requestedMobile !== undefined) {
                        ignored.mobile = {
                            requested: requestedMobile,
                            note: "agent-browser viewport emulation supports width/height only; mobile mode is not applied at runtime.",
                        };
                    }
                    if (Number.isFinite(args.deviceScaleFactor)) {
                        ignored.deviceScaleFactor = {
                            requested: Number(args.deviceScaleFactor),
                            note: "agent-browser runtime emulation does not support deviceScaleFactor overrides.",
                        };
                    }
                    if (typeof args.userAgent === "string" && args.userAgent.trim()) {
                        const result = await agentCommand("useragent", { userAgent: args.userAgent.trim() });
                        if (typeof result?.note === "string" && result.note) {
                            ignored.userAgent = { requested: args.userAgent.trim(), note: result.note };
                        }
                        else {
                            applied.userAgent = args.userAgent.trim();
                        }
                    }
                    if (args.geolocation && Number.isFinite(args.geolocation.latitude) && Number.isFinite(args.geolocation.longitude)) {
                        await agentCommand("geolocation", {
                            latitude: Number(args.geolocation.latitude),
                            longitude: Number(args.geolocation.longitude),
                            accuracy: Number.isFinite(args.geolocation.accuracy) ? args.geolocation.accuracy : undefined,
                        });
                        applied.geolocation = args.geolocation;
                    }
                    if (typeof args.locale === "string" && args.locale.trim()) {
                        const result = await agentCommand("locale", { locale: args.locale.trim() });
                        if (typeof result?.note === "string" && result.note) {
                            ignored.locale = { requested: args.locale.trim(), note: result.note };
                        }
                        else {
                            applied.locale = args.locale.trim();
                        }
                    }
                    if (typeof args.timezone === "string" && args.timezone.trim()) {
                        const result = await agentCommand("timezone", { timezone: args.timezone.trim() });
                        if (typeof result?.note === "string" && result.note) {
                            ignored.timezone = { requested: args.timezone.trim(), note: result.note };
                        }
                        else {
                            applied.timezone = args.timezone.trim();
                        }
                    }
                    if (typeof args.colorScheme === "string" || typeof args.reducedMotion === "string") {
                        await agentCommand("emulatemedia", {
                            colorScheme: typeof args.colorScheme === "string" ? args.colorScheme : undefined,
                            reducedMotion: typeof args.reducedMotion === "string" ? args.reducedMotion : undefined,
                        });
                        if (args.colorScheme)
                            applied.colorScheme = args.colorScheme;
                        if (args.reducedMotion)
                            applied.reducedMotion = args.reducedMotion;
                    }
                    if (typeof args.offline === "boolean") {
                        await agentCommand("offline", { offline: args.offline });
                        applied.offline = args.offline;
                    }
                    const payload = Object.keys(ignored).length ? { applied, ignored } : { applied };
                    return { content: JSON.stringify(payload, null, 2) };
                });
            }
            case "network_list": {
                return await withTab(args.tabId, async () => {
                    const data = await agentCommand("requests", {
                        filter: typeof args.filter === "string" ? args.filter : undefined,
                        clear: !!args.clear,
                    });
                    let requests = dedupeAgentRequests(Array.isArray(data?.requests) ? data.requests : []);
                    if (args.failedOnly) {
                        requests = requests.filter((entry) => entry?.failure || entry?.failed || entry?.errorText || entry?.status >= 400);
                    }
                    const limit = Number.isFinite(args.limit) ? Math.max(1, Number(args.limit)) : requests.length;
                    return { content: JSON.stringify({ requests: requests.slice(-limit) }, null, 2) };
                });
            }
            case "route": {
                return await withTab(args.tabId, async () => {
                    const action = typeof args.action === "string" ? args.action : "block";
                    const urls = [];
                    if (typeof args.pattern === "string" && args.pattern.trim()) {
                        urls.push(args.pattern.trim());
                    }
                    if (Array.isArray(args.patterns)) {
                        for (const entry of args.patterns) {
                            const value = typeof entry === "string" ? entry.trim() : "";
                            if (value)
                                urls.push(value);
                        }
                    }
                    const uniqueUrls = Array.from(new Set(urls));
                    if (action === "clear") {
                        if (!uniqueUrls.length) {
                            await agentCommand("unroute", {});
                            return { content: JSON.stringify({ action: "clear", urls: [] }, null, 2) };
                        }
                        for (const url of uniqueUrls) {
                            await agentCommand("unroute", { url });
                        }
                        return { content: JSON.stringify({ action: "clear", urls: uniqueUrls }, null, 2) };
                    }
                    if (!uniqueUrls.length)
                        throw new Error("pattern or patterns is required");
                    if (action === "block") {
                        for (const url of uniqueUrls) {
                            await agentCommand("route", { url, abort: true });
                        }
                        return { content: JSON.stringify({ action: "block", urls: uniqueUrls }, null, 2) };
                    }
                    if (action === "mock") {
                        const response = {
                            status: Number.isFinite(args.status) ? args.status : 200,
                            body: typeof args.body === "string" ? args.body : JSON.stringify(args.responseBody ?? {}),
                            contentType: typeof args.contentType === "string" ? args.contentType : "application/json",
                            headers: args.headers && typeof args.headers === "object" ? args.headers : undefined,
                        };
                        for (const url of uniqueUrls) {
                            await agentCommand("route", { url, response });
                        }
                        return { content: JSON.stringify({ action: "mock", urls: uniqueUrls, response }, null, 2) };
                    }
                    throw new Error(`Unsupported route action for agent backend: ${action}`);
                });
            }
            case "trace_start": {
                return await withTab(args.tabId, async () => {
                    const data = await agentCommand("trace_start", {
                        screenshots: args.screenshots,
                        snapshots: args.snapshots,
                    });
                    return { content: JSON.stringify(data ?? { started: true }, null, 2) };
                });
            }
            case "trace_stop": {
                return await withTab(args.tabId, async () => {
                    const path = typeof args.path === "string" && args.path.trim()
                        ? (isAbsolute(args.path) ? args.path : resolve(process.cwd(), args.path))
                        : makeTempArtifactPath(session, "trace", "zip");
                    const data = await agentCommand("trace_stop", { path });
                    return { content: JSON.stringify({ ...(data ?? {}), path }, null, 2) };
                });
            }
            case "har_start": {
                throw new Error("HAR artifacts are not supported on the agent backend yet.");
            }
            case "har_stop": {
                throw new Error("HAR artifacts are not supported on the agent backend yet.");
            }
            case "video_start": {
                throw new Error("Video artifacts are not supported on the agent backend yet.");
            }
            case "video_stop": {
                throw new Error("Video artifacts are not supported on the agent backend yet.");
            }
            case "wait": {
                return await withTab(args.tabId, async () => {
                    const ms = Number.isFinite(args.ms) ? args.ms : 1000;
                    await agentCommand("wait", { timeout: ms });
                    return { content: `Waited ${ms}ms` };
                });
            }
            default:
                throw new Error(`Unsupported tool for agent backend: ${tool}`);
        }
    }
    async function status() {
        let connected = false;
        let error;
        const prerequisiteError = getAgentLaunchPrerequisiteError();
        try {
            if (prerequisiteError) {
                error = prerequisiteError;
            }
            else {
                await ensureAgentSocket();
                connected = true;
            }
        }
        catch (err) {
            error = err instanceof Error ? err.message : String(err);
        }
        return {
            backend: "agent-browser",
            session,
            connection,
            connected,
            error,
            agentBrowserVersion: getAgentPackageVersion(),
            capabilities: {
                contexts: true,
                isolatedContexts: true,
                extract: true,
                task: true,
                routeMock: true,
                trace: true,
                har: false,
                video: false,
                cookies: true,
                storageState: true,
                emulate: true,
            },
        };
    }
    async function close() {
        try {
            if (agentSocket && !agentSocket.destroyed) {
                await agentCommand("close", {});
            }
        }
        catch {
            // ignore shutdown failures
        }
        if (agentSocket && !agentSocket.destroyed) {
            agentSocket.destroy();
        }
        agentSocket = null;
        for (const pending of agentPending.values()) {
            pending.reject(new Error("Agent backend closed"));
        }
        agentPending.clear();
    }
    return {
        mode: "agent",
        session,
        connection,
        getVersion: getAgentPackageVersion,
        status,
        requestTool,
        close,
    };
}
