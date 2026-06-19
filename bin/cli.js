#!/usr/bin/env node
/**
 * Real Browser MCP - CLI
 *
 * Architecture:
 *   MCP Server <-> Local Broker (unix socket) <-> Native Messaging Host <-> Chrome Extension
 *
 * Commands:
 *   install   - Install extension + native host
 *   uninstall - Remove native host registration
 *   status    - Show installation status
 */

import {
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  copyFileSync,
  readdirSync,
  unlinkSync,
  chmodSync,
  renameSync,
  rmSync,
} from "fs";
import { createServer } from "http";
import { homedir, networkInterfaces, platform, userInfo } from "os";
import { join, dirname, resolve, win32 as winPath } from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { createInterface } from "readline";
import { createConnection } from "net";
import { execSync, spawn, spawnSync } from "child_process";
import { createHash, randomUUID } from "crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PACKAGE_ROOT = join(__dirname, "..");

const PACKAGE_NAME = "real-browser-mcp";
const LEGACY_PACKAGE_NAME = "codex-browser";
const DISPLAY_NAME = "Real Browser MCP";
const SHORT_DISPLAY_NAME = "Real Browser";
const EXTENSION_DISPLAY_NAME = "Real Browser Automation";
const ENV_PREFIX = "REAL_BROWSER_MCP";
const LEGACY_ENV_PREFIX = "CODEX_BROWSER";
const DEFAULT_BACKEND_PREFERENCE = "native";
const BACKEND_POLICY_VERSION = 1;
const DEFAULT_WSL_RUNTIME_TARGET = "windows";
const LOCAL_RUNTIME_TARGET = "local";
const WINDOWS_RUNTIME_TARGET = "windows";
const BASE_DIR = join(homedir(), ".real-browser-mcp");
const LEGACY_BASE_DIR = join(homedir(), ".codex-browser");
const STATE_BASE_DIR = resolveStateDir(BASE_DIR);
const EXTENSION_DIR = join(BASE_DIR, "extension");
const EXTENSION_MANIFEST_PATH = join(PACKAGE_ROOT, "extension", "manifest.json");
const MCP_BIN_DIR = join(BASE_DIR, "bin");
const MCP_DIST_DIR = join(BASE_DIR, "dist");
const HOST_CLI_PROXY_DST = join(MCP_BIN_DIR, "cli.js");
const BROKER_DST = join(BASE_DIR, "broker.cjs");
const NATIVE_HOST_DST = join(BASE_DIR, "native-host.cjs");
const MCP_SERVER_DST = join(MCP_BIN_DIR, "mcp-server.js");
const MCP_PLUGIN_DST = join(MCP_DIST_DIR, "plugin.js");
const MCP_PACKAGE_DST = join(BASE_DIR, "package.json");
const CONFIG_DST = join(BASE_DIR, "config.json");
const CLI_SESSION_ID_PATH = join(STATE_BASE_DIR, "cli-session-id");
const RUNTIME_NODE_MODULES_DIR = join(BASE_DIR, "node_modules");
const RUNTIME_DEPENDENCIES = ["agent-browser", "playwright-core"];
const PORTABLE_WINDOWS_NODE_VERSION = "v22.22.2";
const PORTABLE_WINDOWS_NODE_ARCHIVE = `node-${PORTABLE_WINDOWS_NODE_VERSION}-win-x64.zip`;
const PORTABLE_WINDOWS_NODE_DIRNAME = PORTABLE_WINDOWS_NODE_ARCHIVE.replace(/\.zip$/i, "");
const PORTABLE_WINDOWS_NODE_SHA256 = "7c93e9d92bf68c07182b471aa187e35ee6cd08ef0f24ab060dfff605fcc1c57c";

const NATIVE_HOST_NAME = "com.realbrowser.mcp";
const LEGACY_NATIVE_HOST_NAME = "com.codex.browser_automation";
const OS_NAME = platform();
const OPENCODE_SCHEMA_URL = "https://opencode.ai/config.json";
const NATIVE_HOST_WRAPPER = join(
  BASE_DIR,
  OS_NAME === "win32" ? "host-wrapper.cmd" : "host-wrapper.sh"
);
const MCP_WRAPPER = join(
  BASE_DIR,
  OS_NAME === "win32" ? "mcp-wrapper.cmd" : "mcp-wrapper.sh"
);
const BROKER_SOCKET = getBrokerSocketPath();

const COLORS = {
  reset: "\x1b[0m",
  bright: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
};

function envName(name) {
  return `${ENV_PREFIX}_${name}`;
}

function envValue(name) {
  return process.env[envName(name)];
}

function resolveStateDir(defaultDir) {
  const override = process.env[`${ENV_PREFIX}_STATE_DIR`]?.trim();
  return override ? resolve(override) : defaultDir;
}

function getCliVersion() {
  try {
    const raw = readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8");
    const pkg = JSON.parse(raw);
    return typeof pkg?.version === "string" ? pkg.version : "0.2.0";
  } catch {
    return "0.2.0";
  }
}

function shouldUsePersistentCliSession(command) {
  return command === "tool" || command === "self-test" || command === "tools";
}

function getPersistentCliSessionId() {
  const override = envValue("SESSION_ID")?.trim();
  if (override) return override;

  try {
    if (existsSync(CLI_SESSION_ID_PATH)) {
      const existing = readFileSync(CLI_SESSION_ID_PATH, "utf8").trim();
      if (existing) return existing;
    }
  } catch {
    // ignore
  }

  const generated = `cli-${randomUUID()}`;
  try {
    mkdirSync(STATE_BASE_DIR, { recursive: true });
    writeFileSync(CLI_SESSION_ID_PATH, `${generated}\n`, "utf8");
  } catch {
    // ignore
  }
  return generated;
}

function ensureCliToolSession(command) {
  if (!shouldUsePersistentCliSession(command)) return;
  if (envValue("SESSION_ID")?.trim()) return;
  process.env[envName("SESSION_ID")] = getPersistentCliSessionId();
}

function color(c, text) {
  return `${COLORS[c]}${text}${COLORS.reset}`;
}

function isWindows() {
  return OS_NAME === "win32";
}

function getSafePipeName(usernameOverride = null) {
  try {
    const username = usernameOverride || userInfo().username || "user";
    return `real-browser-mcp-${username}`.replace(/[^a-zA-Z0-9._-]/g, "_");
  } catch {
    return "real-browser-mcp";
  }
}

function hashString(value) {
  let hash = 0;
  for (const char of String(value || "")) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return Math.abs(hash);
}

function getWindowsBrokerTcpEndpoint(seed) {
  const port = 38000 + (hashString(seed || "real-browser-mcp") % 2000);
  return `tcp://127.0.0.1:${port}`;
}

function getBrokerAuthTokenFromConfig(config = null) {
  const value = typeof config?.brokerAuthToken === "string" ? config.brokerAuthToken.trim() : "";
  return value || null;
}

function ensureBrokerAuthToken(config = null, layout = null) {
  const existing = getBrokerAuthTokenFromConfig(config);
  if (existing) return existing;
  if (layout?.runtimeTarget === WINDOWS_RUNTIME_TARGET) return randomUUID();
  return null;
}

function getGatewayAuthTokenFromConfig(config = null) {
  const value = typeof config?.gatewayAuthToken === "string" ? config.gatewayAuthToken.trim() : "";
  return value || null;
}

function ensureGatewayAuthToken(config = null, layout = null) {
  const existing = getGatewayAuthTokenFromConfig(config);
  if (existing) return existing;
  if (layout?.runtimeTarget === WINDOWS_RUNTIME_TARGET) return randomUUID();
  return null;
}

function getBrokerSocketForLayout(layout = null, config = null) {
  if (layout?.runtimeTarget === WINDOWS_RUNTIME_TARGET) {
    const token = getBrokerAuthTokenFromConfig(config);
    return getWindowsBrokerTcpEndpoint(token || layout.baseDirWin || layout.baseDir);
  }
  return layout?.brokerSocket || BROKER_SOCKET;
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

function getBrokerSocketPath() {
  const override = envValue("BROKER_SOCKET");
  if (override) return override;
  if (OS_NAME === "win32") return `\\\\.\\pipe\\${getSafePipeName()}`;
  return join(BASE_DIR, "broker.sock");
}

function getWindowsRegistryTargets() {
  return [
    { name: "Chrome", key: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts" },
    { name: "Chromium", key: "HKCU\\Software\\Chromium\\NativeMessagingHosts" },
    { name: "Brave", key: "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts" },
    { name: "Edge", key: "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts" },
  ];
}

function runRegCommand(args) {
  try {
    const result = spawnSync("reg", args, { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function queryRegistryDefaultValue(key) {
  try {
    const result = spawnSync("reg", ["query", key, "/ve"], { encoding: "utf8" });
    if (result.status !== 0) return null;
    return parseRegistryDefaultValue(result.stdout);
  } catch {
    return null;
  }
}

function parseRegistryDefaultValue(output) {
  const match = String(output || "").match(/REG_SZ\s+(.+)\s*$/m);
  return match ? match[1].trim() : null;
}

function log(msg) {
  console.log(msg);
}

function success(msg) {
  console.log(color("green", "  " + msg));
}

function warn(msg) {
  console.log(color("yellow", "  " + msg));
}

function error(msg) {
  console.error(color("red", "  " + msg));
}

function header(msg) {
  console.log("\n" + color("cyan", color("bright", msg)));
  console.log(color("cyan", "-".repeat(msg.length)));
}

let rl = null;
let delegatedCliRuntimeContextPromise = null;
let delegatedMcpClientPromise = null;

function getReadline() {
  if (!rl) {
    rl = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
  }
  return rl;
}

function ask(question) {
  return new Promise((resolve) => {
    getReadline().question(question, (answer) => resolve(answer.trim()));
  });
}

async function confirm(question) {
  const answer = await ask(`${question} (y/n): `);
  return answer.toLowerCase() === "y" || answer.toLowerCase() === "yes";
}

function getFlagValue(flag) {
  const index = process.argv.findIndex((arg) => arg === flag || arg.startsWith(`${flag}=`));
  if (index === -1) return null;
  const arg = process.argv[index];
  if (arg.includes("=")) return arg.slice(arg.indexOf("=") + 1).trim() || null;
  const next = process.argv[index + 1];
  if (!next || next.startsWith("-")) return null;
  return next.trim();
}

function hasFlag(flag) {
  return process.argv.includes(flag) || process.argv.some((arg) => typeof arg === "string" && arg.startsWith(`${flag}=`));
}

function getExtensionIdOverride() {
  const cliValue = getFlagValue("--extension-id") || getFlagValue("-e");
  if (cliValue) return cliValue;
  const override = envValue("EXTENSION_ID");
  return override ? override.trim() : null;
}

function readExtensionManifest() {
  try {
    if (!existsSync(EXTENSION_MANIFEST_PATH)) return null;
    return JSON.parse(readFileSync(EXTENSION_MANIFEST_PATH, "utf-8"));
  } catch {
    return null;
  }
}

function computeExtensionIdFromKey(key) {
  try {
    const raw = String(key || "").trim();
    if (!raw) return null;
    const buffer = Buffer.from(raw, "base64");
    if (!buffer.length) return null;
    const hash = createHash("sha256").update(buffer).digest();
    const bytes = hash.subarray(0, 16);
    return Array.from(bytes)
      .map((b) => {
        const hi = b >> 4;
        const lo = b & 15;
        return String.fromCharCode(97 + hi) + String.fromCharCode(97 + lo);
      })
      .join("");
  } catch {
    return null;
  }
}

function getExtensionIdFromManifest() {
  const manifest = readExtensionManifest();
  if (!manifest?.key) return null;
  return computeExtensionIdFromKey(manifest.key);
}

async function resolveExtensionId({ allowPrompt = true, preferConfig = false, configPath = CONFIG_DST } = {}) {
  const override = getExtensionIdOverride();
  if (override) return { id: override, source: "override" };

  const config = loadConfig(configPath);
  if (preferConfig && config?.extensionId) {
    return { id: config.extensionId, source: "config" };
  }

  const manifestId = getExtensionIdFromManifest();
  if (manifestId) {
    return { id: manifestId, source: "manifest" };
  }

  if (!preferConfig && config?.extensionId) {
    return { id: config.extensionId, source: "config" };
  }

  if (!allowPrompt) {
    return { id: null, source: "missing" };
  }

  const extensionId = await ask(color("bright", "Paste Extension ID: "));
  return { id: extensionId || null, source: extensionId ? "prompt" : "missing" };
}

function ensureDir(p) {
  mkdirSync(p, { recursive: true });
}

function normalizeRuntimeTarget(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return null;
  if ([LOCAL_RUNTIME_TARGET, "linux", "host", "wsl", "wsl-local"].includes(normalized)) return LOCAL_RUNTIME_TARGET;
  if ([WINDOWS_RUNTIME_TARGET, "win", "win32", "windows-native", "native-windows"].includes(normalized)) return WINDOWS_RUNTIME_TARGET;
  return null;
}

function runtimeTargetLabel(value) {
  const normalized = normalizeRuntimeTarget(value);
  if (normalized === WINDOWS_RUNTIME_TARGET) return "windows-native";
  return LOCAL_RUNTIME_TARGET;
}

function runtimeTargetDescription(target) {
  const normalized = normalizeRuntimeTarget(target);
  if (normalized === WINDOWS_RUNTIME_TARGET) return "Windows native Chrome";
  if (isWsl()) return "Linux/WSL local runtime";
  return OS_NAME === "darwin" ? "macOS local runtime" : OS_NAME === "win32" ? "Windows local runtime" : "Linux local runtime";
}

function getReachableWslHost() {
  try {
    const result = spawnSync("ip", ["-4", "route", "get", "1.1.1.1"], { encoding: "utf8" });
    const match = String(result.stdout || "").match(/\bsrc\s+(\d+\.\d+\.\d+\.\d+)/);
    if (result.status === 0 && match?.[1]) return match[1];
  } catch {
    // ignore route lookup failure and fall back to interface scan
  }

  const interfaces = networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (/^(docker|br-|veth|tailscale|zt|virbr|vEthernet)/i.test(name)) continue;
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue;
      if (entry.family === "IPv4" || entry.family === 4) {
        return entry.address;
      }
    }
  }
  return "127.0.0.1";
}

function isWsl() {
  if (OS_NAME !== "linux") return false;
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(readFileSync("/proc/sys/kernel/osrelease", "utf8"));
  } catch {
    return false;
  }
}

function quoteSh(value) {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

function windowsInteropCwd(layout = null) {
  if (layout?.windowsLaunchCwdWsl) return layout.windowsLaunchCwdWsl;
  return "/mnt/c/Users";
}

function runWindowsInterop(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: options.encoding || "utf8",
    stdio: options.stdio || "pipe",
    cwd: options.cwd || windowsInteropCwd(options.layout),
    windowsHide: true,
  });
}

function extractFirstNonEmptyLine(output) {
  const lines = String(output || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[0] || "";
}

function normalizeWindowsPath(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (value.startsWith("tcp://")) return value;
  if (/^\\\\\.\\pipe\\/i.test(value) || /^\\\\\.\\pipe\\/i.test(value.replace(/\//g, "\\"))) {
    return value.replace(/\//g, "\\");
  }
  if (/^[a-zA-Z]:[\\/]/.test(value)) return value.replace(/\//g, "\\");
  const absolute = resolve(value);
  try {
    const result = runWindowsInterop("wslpath", ["-w", absolute]);
    const resolved = extractFirstNonEmptyLine(result.stdout);
    return result.status === 0 && resolved ? resolved : null;
  } catch {
    return null;
  }
}

function convertDelegatedPathValue(value) {
  if (typeof value !== "string" || !value.trim()) return value;
  return normalizeWindowsPath(value) || value;
}

function isPathLikeKey(key) {
  if (typeof key !== "string" || !key) return false;
  const lower = key.toLowerCase();
  return lower !== "path" && lower.endsWith("path");
}

function convertToolArgsForDelegatedRuntime(value, key = "") {
  if (typeof value === "string" && isPathLikeKey(key)) {
    return convertDelegatedPathValue(value);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => convertToolArgsForDelegatedRuntime(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertToolArgsForDelegatedRuntime(entryValue, entryKey)])
    );
  }
  return value;
}

function prepareDelegatedProcessEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const name of [envName("STATE_DIR"), envName("BROKER_SOCKET")]) {
    if (typeof env[name] !== "string" || !env[name].trim()) continue;
    env[name] = convertDelegatedPathValue(env[name]);
  }
  return env;
}

function getHostVisibleStateDir(runtime = null) {
  const stateOverride = envValue("STATE_DIR")?.trim();
  if (stateOverride) return convertWindowsPathToWsl(stateOverride) || resolve(stateOverride);
  return runtime?.layout?.usesHostProxy ? runtime.layout.baseDir : STATE_BASE_DIR;
}

function hasDelegatedRuntimeInstall(runtime) {
  return Boolean(runtime?.layout?.usesHostProxy && runtime.layout.mcpWrapper && existsSync(runtime.layout.mcpWrapper));
}

function convertWindowsPathToWsl(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  if (!/^[a-zA-Z]:[\\/]/.test(value) && !value.startsWith("\\\\")) return null;
  try {
    const result = runWindowsInterop("wslpath", ["-u", value.replace(/\//g, "\\")]);
    const resolved = extractFirstNonEmptyLine(result.stdout);
    return result.status === 0 && resolved ? resolved : null;
  } catch {
    return null;
  }
}

function escapePowerShellSingleQuoted(value) {
  return String(value || "").replace(/'/g, "''");
}

function getPortableWindowsNodeInfo(layout = null) {
  const windowsBaseDir = layout?.baseDirWin || resolveWindowsBaseDir().baseDirWin;
  const portableDirWin = winPath.join(windowsBaseDir, "portable-node");
  const installDirWin = winPath.join(portableDirWin, PORTABLE_WINDOWS_NODE_DIRNAME);
  return {
    portableDirWin,
    installDirWin,
    archivePathWin: winPath.join(portableDirWin, PORTABLE_WINDOWS_NODE_ARCHIVE),
    nodePathWin: winPath.join(installDirWin, "node.exe"),
    downloadUrl: `https://nodejs.org/dist/${PORTABLE_WINDOWS_NODE_VERSION}/${PORTABLE_WINDOWS_NODE_ARCHIVE}`,
  };
}

function resolveExistingWindowsFile(raw) {
  const normalized = normalizeWindowsPath(raw);
  if (!normalized) return null;
  const wslPath = convertWindowsPathToWsl(normalized);
  return wslPath && existsSync(wslPath) ? normalized : null;
}

function ensureWindowsOverrideFile(raw, label) {
  const normalized = normalizeWindowsPath(raw);
  if (!normalized) return null;
  const existing = resolveExistingWindowsFile(normalized);
  if (existing) return existing;
  throw new Error(`${label} does not exist: ${normalized}`);
}

function installPortableWindowsNode(layout = null) {
  const info = getPortableWindowsNodeInfo(layout);
  const existing = resolveExistingWindowsFile(info.nodePathWin);
  if (existing) {
    success(`Using portable Windows Node.js: ${existing}`);
    return existing;
  }

  log(`\nWindows node.exe was not found. Installing portable Node.js ${PORTABLE_WINDOWS_NODE_VERSION} for the WSL Windows runtime...`);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$downloadUrl = '${escapePowerShellSingleQuoted(info.downloadUrl)}'`,
    `$portableDir = '${escapePowerShellSingleQuoted(info.portableDirWin)}'`,
    `$archivePath = '${escapePowerShellSingleQuoted(info.archivePathWin)}'`,
    `$installDir = '${escapePowerShellSingleQuoted(info.installDirWin)}'`,
    `$nodePath = '${escapePowerShellSingleQuoted(info.nodePathWin)}'`,
    `$expectedSha256 = '${PORTABLE_WINDOWS_NODE_SHA256}'`,
    "New-Item -ItemType Directory -Path $portableDir -Force | Out-Null",
    "if ((Test-Path $archivePath) -and ((Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedSha256)) { Remove-Item -Force $archivePath }",
    "if (-not (Test-Path $archivePath)) { Invoke-WebRequest -Uri $downloadUrl -OutFile $archivePath }",
    "if ((Get-FileHash -Path $archivePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedSha256) { throw 'Downloaded portable Node.js archive checksum mismatch.' }",
    "if (Test-Path $installDir) { Remove-Item -Recurse -Force $installDir }",
    "Expand-Archive -Path $archivePath -DestinationPath $portableDir -Force",
    "if (-not (Test-Path $nodePath)) { throw 'Portable node.exe was not found after extraction.' }",
    "Write-Output $nodePath",
  ].join("; ");
  const result = runWindowsInterop(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
    { layout }
  );
  if (result.status !== 0) {
    const message = extractFirstNonEmptyLine(result.stderr) || extractFirstNonEmptyLine(result.stdout) || "Portable Windows Node.js install failed";
    throw new Error(message);
  }

  const installed = resolveExistingWindowsFile(info.nodePathWin);
  if (!installed) {
    throw new Error(`Portable Windows Node.js install did not produce node.exe at ${info.nodePathWin}`);
  }
  success(`Installed portable Windows Node.js: ${installed}`);
  return installed;
}

function getConfiguredWindowsNodePath(layout = null) {
  const configured = normalizeWindowsPath(loadConfig(layout?.configPath)?.nodePath);
  return configured ? resolveExistingWindowsFile(configured) : null;
}

function sameWindowsPath(a, b) {
  const left = normalizeWindowsPath(a);
  const right = normalizeWindowsPath(b);
  if (!left || !right) return false;
  return winPath.normalize(left).toLowerCase() === winPath.normalize(right).toLowerCase();
}

function getExistingWindowsNodeOverridePath() {
  const normalized = normalizeWindowsPath(envValue("WINDOWS_NODE"));
  if (!normalized) return null;
  return resolveExistingWindowsFile(normalized);
}

function isPortableWindowsNodePath(nodePath, layout = null) {
  const normalized = normalizeWindowsPath(nodePath);
  if (!normalized) return false;
  const portableNodePath = normalizeWindowsPath(getPortableWindowsNodeInfo(layout).nodePathWin);
  if (!portableNodePath) return false;
  return sameWindowsPath(normalized, portableNodePath);
}

function getWindowsPathNodePath(layout = null) {
  const result = runWindowsInterop("where.exe", ["node"], { layout });
  const resolved = extractFirstNonEmptyLine(result.stdout);
  return result.status === 0 ? resolveExistingWindowsFile(resolved) : null;
}

function classifyWindowsNodeSource(nodePath, layout = null) {
  const normalized = normalizeWindowsPath(nodePath);
  if (!normalized) return null;
  const envOverride = getExistingWindowsNodeOverridePath();
  if (sameWindowsPath(normalized, envOverride)) {
    return { id: "env", label: `${envName("WINDOWS_NODE")} override` };
  }
  if (isPortableWindowsNodePath(normalized, layout)) {
    return { id: "portable", label: "portable Windows Node.js under the runtime base directory" };
  }
  const pathNode = getWindowsPathNodePath(layout);
  if (sameWindowsPath(normalized, pathNode)) {
    return { id: "path", label: "Windows PATH lookup" };
  }
  const configured = getConfiguredWindowsNodePath(layout);
  if (sameWindowsPath(normalized, configured)) {
    return { id: "config", label: "persisted config.json nodePath" };
  }
  return { id: "config", label: "persisted config.json nodePath" };
}

function convertRpaWorkflowPathsForDelegatedRuntime(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => convertRpaWorkflowPathsForDelegatedRuntime(entry));
  }
  if (value && typeof value === "object") {
    const converted = Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertRpaWorkflowPathsForDelegatedRuntime(entryValue)])
    );
    if ((converted.type === "save_output" || converted.type === "screenshot") && typeof converted.path === "string") {
      converted.path = convertDelegatedPathValue(converted.path);
    }
    if (converted.type === "set_file_input" && typeof converted.filePath === "string") {
      converted.filePath = convertDelegatedPathValue(converted.filePath);
    }
    return converted;
  }
  return value;
}

function convertRpaWorkflowPathsForHost(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => convertRpaWorkflowPathsForHost(entry));
  }
  if (value && typeof value === "object") {
    const converted = Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertRpaWorkflowPathsForHost(entryValue)])
    );
    if ((converted.type === "save_output" || converted.type === "screenshot") && typeof converted.path === "string") {
      converted.path = convertWindowsPathToWsl(converted.path) || converted.path;
    }
    if (converted.type === "set_file_input" && typeof converted.filePath === "string") {
      converted.filePath = convertWindowsPathToWsl(converted.filePath) || converted.filePath;
    }
    return converted;
  }
  return value;
}

function convertExactPathFieldsForHost(value, key = "") {
  const lowerKey = typeof key === "string" ? key.toLowerCase() : "";
  if (typeof value === "string" && lowerKey === "path") {
    return convertWindowsPathToWsl(value) || value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => convertExactPathFieldsForHost(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertExactPathFieldsForHost(entryValue, entryKey)])
    );
  }
  return value;
}

function normalizeBrowserTaskStepToolName(toolName) {
  if (typeof toolName !== "string" || !toolName.trim()) return toolName;
  const trimmed = toolName.trim();
  return trimmed.startsWith("browser_") || trimmed.startsWith("rpa_") ? trimmed : `browser_${trimmed}`;
}

function convertBrowserTaskStepsForDelegatedRuntime(steps) {
  if (!Array.isArray(steps)) return steps;
  return steps.map((step) => {
    if (!step || typeof step !== "object") return step;
    const normalizedTool = normalizeBrowserTaskStepToolName(step.tool);
    const nextStep = { ...step };
    if (nextStep.args && typeof nextStep.args === "object") {
      nextStep.args = convertToolArgsForDelegatedRuntimeByName(normalizedTool, nextStep.args);
    }
    return nextStep;
  });
}

function convertToolArgsForHost(value, key = "") {
  if (typeof value === "string" && isPathLikeKey(key)) {
    return convertWindowsPathToWsl(value) || value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => convertToolArgsForHost(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertToolArgsForHost(entryValue, entryKey)])
    );
  }
  return value;
}

function convertToolArgsForHostByName(toolName, args = {}) {
  const converted = convertToolArgsForHost(args);
  if (!converted || typeof converted !== "object") return converted;
  if (toolName === "rpa_run") {
    return convertRpaWorkflowPathsForHost(converted);
  }
  if (["browser_screenshot", "browser_trace_stop", "browser_har_stop", "browser_video_start", "browser_video_stop", "rpa_save_output", "rpa_screenshot"].includes(toolName) && typeof converted.path === "string") {
    return { ...converted, path: convertWindowsPathToWsl(converted.path) || converted.path };
  }
  return converted;
}

function convertRpaActionPayloadForHost(actionType, value) {
  const converted = convertToolResultForHost(value);
  if (["download", "save_output", "screenshot"].includes(String(actionType || ""))) {
    return convertExactPathFieldsForHost(converted);
  }
  return converted;
}

function convertBrowserTaskRecordForHost(value) {
  const converted = convertToolResultForHost(value);
  if (!converted || typeof converted !== "object" || Array.isArray(converted)) return converted;
  const next = { ...converted };
  if (Array.isArray(next.plan)) {
    next.plan = next.plan.map((step) => {
      if (!step || typeof step !== "object") return step;
      const normalizedTool = normalizeBrowserTaskStepToolName(step.tool);
      const nextStep = { ...step };
      if (nextStep.args && typeof nextStep.args === "object") {
        nextStep.args = convertToolArgsForHostByName(normalizedTool, nextStep.args);
      }
      return nextStep;
    });
  }
  if (Array.isArray(next.artifacts)) {
    next.artifacts = next.artifacts.map((artifact) => convertExactPathFieldsForHost(artifact));
  }
  if (Array.isArray(next.steps)) {
    next.steps = next.steps.map((step, index) => {
      if (!step || typeof step !== "object") return step;
      const normalizedTool = normalizeBrowserTaskStepToolName(step.tool);
      const nextStep = { ...step };
      if ("result" in nextStep) {
        nextStep.result = convertToolValueForHostByName(normalizedTool, nextStep.result, next.plan?.[index]?.args || null);
      }
      return nextStep;
    });
  }
  if (Array.isArray(next.suggestedActions)) {
    next.suggestedActions = next.suggestedActions.map((action) => {
      if (!action || typeof action !== "object") return action;
      const normalizedTool = normalizeBrowserTaskStepToolName(action.tool);
      const nextAction = { ...action };
      if (nextAction.args && typeof nextAction.args === "object") {
        nextAction.args = convertToolArgsForHostByName(normalizedTool, nextAction.args);
      }
      return nextAction;
    });
  }
  if (next.outputs && typeof next.outputs === "object" && Array.isArray(next.steps)) {
    const outputs = { ...next.outputs };
    for (const step of next.steps) {
      if (!step || typeof step !== "object") continue;
      if (typeof step.captureAs !== "string" || !step.captureAs) continue;
      if (!(step.captureAs in outputs)) continue;
      outputs[step.captureAs] = convertToolValueForHostByName(
        normalizeBrowserTaskStepToolName(step.tool),
        outputs[step.captureAs],
        next.plan?.[step.index]?.args || null
      );
    }
    next.outputs = outputs;
  }
  if (Array.isArray(next.checkpoints) && Array.isArray(next.steps)) {
    next.checkpoints = next.checkpoints.map((checkpoint) => {
      if (!checkpoint || typeof checkpoint !== "object" || !checkpoint.outputsSnapshot || typeof checkpoint.outputsSnapshot !== "object") {
        return checkpoint;
      }
      return {
        ...checkpoint,
        outputsSnapshot: (() => {
          const snapshot = { ...checkpoint.outputsSnapshot };
          for (const step of next.steps) {
            if (!step || typeof step !== "object") continue;
            if (typeof step.captureAs !== "string" || !step.captureAs) continue;
            if (!(step.captureAs in snapshot)) continue;
            snapshot[step.captureAs] = convertToolValueForHostByName(
              normalizeBrowserTaskStepToolName(step.tool),
              snapshot[step.captureAs],
              next.plan?.[step.index]?.args || null
            );
          }
          return snapshot;
        })(),
      };
    });
  }
  return next;
}

function convertRpaRunRecordForHost(value) {
  const converted = convertToolResultForHost(value);
  if (!converted || typeof converted !== "object" || Array.isArray(converted)) return converted;
  const next = { ...converted };
  if (next.workflow && typeof next.workflow === "object") {
    next.workflow = convertRpaWorkflowPathsForHost(next.workflow);
  }
  if (Array.isArray(next.compiledActions)) {
    next.compiledActions = next.compiledActions.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      return {
        ...entry,
        step: entry.step && typeof entry.step === "object" ? convertRpaWorkflowPathsForHost(entry.step) : entry.step,
      };
    });
  }
  if (Array.isArray(next.artifacts)) {
    next.artifacts = next.artifacts.map((artifact) => convertExactPathFieldsForHost(artifact));
  }
  if (Array.isArray(next.stepArtifacts)) {
    next.stepArtifacts = next.stepArtifacts.map((stepArtifact) => {
      if (!stepArtifact || typeof stepArtifact !== "object") return stepArtifact;
      const nextStepArtifact = { ...stepArtifact };
      if (typeof nextStepArtifact.path === "string") {
        nextStepArtifact.path = convertWindowsPathToWsl(nextStepArtifact.path) || nextStepArtifact.path;
      }
      if (Array.isArray(nextStepArtifact.artifacts)) {
        nextStepArtifact.artifacts = nextStepArtifact.artifacts.map((artifact) => convertExactPathFieldsForHost(artifact));
      }
      if ("result" in nextStepArtifact) {
        nextStepArtifact.result = convertRpaActionPayloadForHost(nextStepArtifact.actionType, nextStepArtifact.result);
      }
      return nextStepArtifact;
    });
  }
  if (Array.isArray(next.actions)) {
    next.actions = next.actions.map((action) => {
      if (!action || typeof action !== "object") return action;
      const nextAction = { ...action };
      if ("result" in nextAction) {
        nextAction.result = convertRpaActionPayloadForHost(nextAction.type, nextAction.result);
      }
      return nextAction;
    });
  }
  if (next.outputs && typeof next.outputs === "object") {
    const outputs = { ...next.outputs };
    if (outputs.lastAction && typeof outputs.lastAction === "object") {
      outputs.lastAction = {
        ...outputs.lastAction,
        result: convertRpaActionPayloadForHost(outputs.lastAction.type, outputs.lastAction.result),
      };
    }
    const workflowActions = Array.isArray(next.workflow?.actions) ? next.workflow.actions : [];
    for (const action of workflowActions) {
      if (!action || typeof action !== "object") continue;
      if (!["download", "save_output", "screenshot"].includes(String(action.type || ""))) continue;
      if (typeof action.outputKey !== "string" || !action.outputKey || !(action.outputKey in outputs)) continue;
      outputs[action.outputKey] = convertRpaActionPayloadForHost(action.type, outputs[action.outputKey]);
    }
    next.outputs = outputs;
  }
  return next;
}

function convertToolArgsForDelegatedRuntimeByName(toolName, args = {}) {
  const converted = convertToolArgsForDelegatedRuntime(args);
  if (!converted || typeof converted !== "object") return converted;

  if (["browser_screenshot", "browser_trace_stop", "browser_har_stop", "browser_video_start", "browser_video_stop", "rpa_save_output", "rpa_screenshot"].includes(toolName) && typeof converted.path === "string") {
    return { ...converted, path: convertDelegatedPathValue(converted.path) };
  }
  if (toolName === "browser_task" && Array.isArray(converted.steps)) {
    return { ...converted, steps: convertBrowserTaskStepsForDelegatedRuntime(converted.steps) };
  }
  if (toolName === "rpa_run") {
    return convertRpaWorkflowPathsForDelegatedRuntime(converted);
  }
  return converted;
}

function getWindowsUserProfileDir() {
  const override = normalizeWindowsPath(envValue("WINDOWS_USERPROFILE"));
  if (override) return override;
  const result = runWindowsInterop("cmd.exe", ["/d", "/s", "/c", "echo %USERPROFILE%"]);
  const resolved = extractFirstNonEmptyLine(result.stdout);
  if (result.status === 0 && /^[a-zA-Z]:[\\/]/.test(resolved)) {
    return resolved.replace(/\//g, "\\");
  }
  throw new Error("Could not resolve Windows user profile from WSL. Set REAL_BROWSER_MCP_WINDOWS_USERPROFILE or REAL_BROWSER_MCP_WINDOWS_BASE_DIR.");
}

function resolveWindowsBaseDir() {
  const explicit = normalizeWindowsPath(envValue("WINDOWS_BASE_DIR"));
  const userProfileWin = getWindowsUserProfileDir();
  const windowsUsername = winPath.basename(userProfileWin);
  if (explicit) {
    return {
      baseDirWin: explicit,
      baseDirWsl: convertWindowsPathToWsl(explicit),
      legacyBaseDirWin: null,
      legacyBaseDirWsl: null,
      windowsUsername,
    };
  }

  const baseDirWin = winPath.join(userProfileWin, ".real-browser-mcp");
  const legacyBaseDirWin = winPath.join(userProfileWin, ".codex-browser");
  return {
    baseDirWin,
    baseDirWsl: convertWindowsPathToWsl(baseDirWin),
    legacyBaseDirWin,
    legacyBaseDirWsl: convertWindowsPathToWsl(legacyBaseDirWin),
    windowsUsername,
  };
}

function resolveWindowsNodePath(layout = null) {
  const override = ensureWindowsOverrideFile(envValue("WINDOWS_NODE"), envName("WINDOWS_NODE"));
  if (override) return override;
  const configured = getConfiguredWindowsNodePath(layout);
  if (configured) return configured;
  const portable = resolveExistingWindowsFile(getPortableWindowsNodeInfo(layout).nodePathWin);
  if (portable) {
    success(`Using portable Windows Node.js: ${portable}`);
    return portable;
  }
  const detected = getWindowsPathNodePath(layout);
  if (detected) return detected;
  return installPortableWindowsNode(layout);
}

function buildRuntimeLayout(target) {
  const normalized = normalizeRuntimeTarget(target) || LOCAL_RUNTIME_TARGET;
  if (normalized === WINDOWS_RUNTIME_TARGET) {
    if (!isWsl()) {
      throw new Error("The windows runtime target is only supported from WSL.");
    }
    const windowsBase = resolveWindowsBaseDir();
    if (!windowsBase.baseDirWsl) {
      throw new Error(`Could not map Windows base dir into WSL: ${windowsBase.baseDirWin}`);
    }
    const baseDir = windowsBase.baseDirWsl;
    const baseDirWin = windowsBase.baseDirWin;
    const extensionDir = join(baseDir, "extension");
    const mcpBinDir = join(baseDir, "bin");
    const mcpDistDir = join(baseDir, "dist");
    return {
      runtimeTarget: WINDOWS_RUNTIME_TARGET,
      runtimeOsName: "win32",
      baseDir,
      baseDirWin,
      legacyBaseDir: windowsBase.legacyBaseDirWsl,
      legacyBaseDirWin: windowsBase.legacyBaseDirWin,
      extensionDir,
      extensionDirWin: winPath.join(baseDirWin, "extension"),
      brokerDst: join(baseDir, "broker.cjs"),
      brokerDstWin: winPath.join(baseDirWin, "broker.cjs"),
      nativeHostDst: join(baseDir, "native-host.cjs"),
      nativeHostDstWin: winPath.join(baseDirWin, "native-host.cjs"),
      mcpBinDir,
      mcpDistDir,
      mcpServerDst: join(mcpBinDir, "mcp-server.js"),
      mcpServerDstWin: winPath.join(baseDirWin, "bin", "mcp-server.js"),
      mcpPluginDst: join(mcpDistDir, "plugin.js"),
      mcpPackageDst: join(baseDir, "package.json"),
      configPath: join(baseDir, "config.json"),
      configPathWin: winPath.join(baseDirWin, "config.json"),
      runtimeNodeModulesDir: join(baseDir, "node_modules"),
      nativeHostWrapper: join(baseDir, "host-wrapper.cmd"),
      nativeHostWrapperWin: winPath.join(baseDirWin, "host-wrapper.cmd"),
      mcpWrapper: join(baseDir, "mcp-wrapper.cmd"),
      mcpWrapperWin: winPath.join(baseDirWin, "mcp-wrapper.cmd"),
      clientMcpWrapper: MCP_WRAPPER,
      displayBaseDir: baseDirWin,
      displayExtensionDir: winPath.join(baseDirWin, "extension"),
      windowsUsername: windowsBase.windowsUsername,
      brokerSocket: null,
      windowsLaunchCwdWin: winPath.dirname(baseDirWin),
      windowsLaunchCwdWsl: dirname(baseDir),
      usesHostProxy: true,
    };
  }

  return {
    runtimeTarget: LOCAL_RUNTIME_TARGET,
    runtimeOsName: OS_NAME,
    baseDir: BASE_DIR,
    baseDirWin: null,
    legacyBaseDir: LEGACY_BASE_DIR,
    legacyBaseDirWin: null,
    extensionDir: EXTENSION_DIR,
    extensionDirWin: null,
    brokerDst: BROKER_DST,
    brokerDstWin: null,
    nativeHostDst: NATIVE_HOST_DST,
    nativeHostDstWin: null,
    mcpBinDir: MCP_BIN_DIR,
    mcpDistDir: MCP_DIST_DIR,
    mcpServerDst: MCP_SERVER_DST,
    mcpServerDstWin: null,
    mcpPluginDst: MCP_PLUGIN_DST,
    mcpPackageDst: MCP_PACKAGE_DST,
    configPath: CONFIG_DST,
    configPathWin: null,
    runtimeNodeModulesDir: RUNTIME_NODE_MODULES_DIR,
    nativeHostWrapper: NATIVE_HOST_WRAPPER,
    nativeHostWrapperWin: null,
    mcpWrapper: MCP_WRAPPER,
    mcpWrapperWin: null,
    clientMcpWrapper: MCP_WRAPPER,
    displayBaseDir: BASE_DIR,
    displayExtensionDir: EXTENSION_DIR,
    windowsUsername: null,
    brokerSocket: BROKER_SOCKET,
    windowsLaunchCwdWin: null,
    windowsLaunchCwdWsl: null,
    usesHostProxy: false,
  };
}

function loadHostConfig() {
  return loadConfig(CONFIG_DST);
}

function saveHostConfig(config) {
  return saveConfig(config, CONFIG_DST);
}

async function promptForWslRuntimeTarget() {
  log(`
WSL detected. Choose which browser runtime to install:
- 1: Windows native Chrome (recommended)
- 2: Linux/WSL local runtime
`);
  const answer = (await ask(color("bright", "Select runtime target [1/2] (default 1): "))).trim().toLowerCase();
  if (!answer || answer === "1" || answer === "w" || answer === "win" || answer === "windows") {
    return WINDOWS_RUNTIME_TARGET;
  }
  if (answer === "2" || answer === "l" || answer === "linux" || answer === "local") {
    return LOCAL_RUNTIME_TARGET;
  }
  warn(`Unrecognized runtime target: ${answer}. Using ${DEFAULT_WSL_RUNTIME_TARGET}.`);
  return DEFAULT_WSL_RUNTIME_TARGET;
}

async function resolveRuntimeTarget({ allowPrompt = false } = {}) {
  const override = normalizeRuntimeTarget(getFlagValue("--runtime-target") || envValue("RUNTIME_TARGET"));
  if (override) return { target: override, source: "override" };
  if (!isWsl()) return { target: LOCAL_RUNTIME_TARGET, source: OS_NAME };

  const config = loadHostConfig();
  const configured = normalizeRuntimeTarget(config?.runtimeTarget);
  if (configured) return { target: configured, source: "config" };
  if (allowPrompt) {
    return { target: await promptForWslRuntimeTarget(), source: "prompt" };
  }
  return { target: DEFAULT_WSL_RUNTIME_TARGET, source: "default" };
}

async function resolveRuntimeContext({ allowPrompt = false, persistSelection = false } = {}) {
  const targetInfo = await resolveRuntimeTarget({ allowPrompt });
  const layout = buildRuntimeLayout(targetInfo.target);
  if (persistSelection && isWsl()) {
    saveHostConfig({ runtimeTarget: targetInfo.target });
  }
  return { ...targetInfo, layout };
}

function resolveNodePath(layout = null) {
  if (layout?.runtimeTarget === WINDOWS_RUNTIME_TARGET && isWsl()) {
    return resolveWindowsNodePath(layout);
  }
  if (envValue("NODE")) return envValue("NODE");
  if (process.execPath && /node(\.exe)?$/.test(process.execPath)) return process.execPath;
  try {
    const command = isWindows() ? "where node" : "which node";
    const output = execSync(command, { stdio: ["ignore", "pipe", "ignore"] })
      .toString("utf8")
      .trim();
    if (output) return output;
  } catch {}
  return process.execPath;
}

function buildWindowsWrapperEnvScript({ baseDir, brokerSocket, brokerAuthToken = null, gatewayAuthToken = null }) {
  const lines = [
    `set "${envName("BASE_DIR")}=${baseDir}"`,
    `set "${envName("BROKER_SOCKET")}=${brokerSocket}"`,
  ];
  if (brokerAuthToken) {
    lines.push(`set "${envName("BROKER_AUTH_TOKEN")}=${brokerAuthToken}"`);
  }
  if (gatewayAuthToken) {
    lines.push(`set "${envName("AGENT_GATEWAY_TOKEN")}=${gatewayAuthToken}"`);
  }
  return `${lines.join("\r\n")}\r\n`;
}

function writeHostWrapper(nodePath, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET), config = null) {
  ensureDir(layout.baseDir);
  if (layout.runtimeOsName === "win32") {
    const wrapperEnv = buildWindowsWrapperEnvScript({
      baseDir: layout.baseDirWin || layout.baseDir,
      brokerSocket: getBrokerSocketForLayout(layout, config),
      brokerAuthToken: getBrokerAuthTokenFromConfig(config),
      gatewayAuthToken: getGatewayAuthTokenFromConfig(config),
    });
    const script = `@echo off\r\n${wrapperEnv}"${nodePath}" "${layout.nativeHostDstWin || layout.nativeHostDst}"\r\n`;
    writeFileSync(layout.nativeHostWrapper, script);
    return layout.nativeHostWrapper;
  }
  const script = `#!/bin/sh\nexec "${nodePath}" "${layout.nativeHostDst}"\n`;
  writeFileSync(layout.nativeHostWrapper, script, { mode: 0o755 });
  chmodSync(layout.nativeHostWrapper, 0o755);
  return layout.nativeHostWrapper;
}

function writeMcpWrapper(nodePath, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET), config = null) {
  ensureDir(layout.baseDir);
  ensureDir(layout.mcpBinDir);
  ensureDir(layout.mcpDistDir);
  copyFileWithFallback(join(PACKAGE_ROOT, "bin", "mcp-server.js"), layout.mcpServerDst);
  syncDirRecursive(join(PACKAGE_ROOT, "dist"), layout.mcpDistDir);
  copyFileWithFallback(join(PACKAGE_ROOT, "package.json"), layout.mcpPackageDst);
  syncRuntimeDependencies(layout);

  if (layout.runtimeOsName === "win32") {
    const wrapperEnv = buildWindowsWrapperEnvScript({
      baseDir: layout.baseDirWin || layout.baseDir,
      brokerSocket: getBrokerSocketForLayout(layout, config),
      brokerAuthToken: getBrokerAuthTokenFromConfig(config),
      gatewayAuthToken: getGatewayAuthTokenFromConfig(config),
    });
    const script = `@echo off\r\n${wrapperEnv}"${nodePath}" "${layout.mcpServerDstWin || layout.mcpServerDst}"\r\n`;
    writeFileSync(layout.mcpWrapper, script);
    return layout.mcpWrapper;
  }

  const script = `#!/bin/sh\nexec "${nodePath}" "${layout.mcpServerDst}"\n`;
  writeFileSync(layout.mcpWrapper, script, { mode: 0o755 });
  chmodSync(layout.mcpWrapper, 0o755);
  return layout.mcpWrapper;
}

function writeClientMcpWrapper(layout) {
  if (!layout?.usesHostProxy) {
    return layout?.mcpWrapper || MCP_WRAPPER;
  }

  ensureDir(BASE_DIR);
  ensureDir(MCP_BIN_DIR);
  copyFileWithFallback(join(PACKAGE_ROOT, "bin", "cli.js"), HOST_CLI_PROXY_DST);
  copyFileWithFallback(join(PACKAGE_ROOT, "package.json"), MCP_PACKAGE_DST);
  const stateEnv = envName("STATE_DIR");
  const brokerSocketEnv = envName("BROKER_SOCKET");
  const hostNodePath = resolveNodePath();
  const script = `#!/bin/sh
set -eu
if [ -n "\${${stateEnv}:-}" ]; then
  converted_state_dir="$(wslpath -w "\${${stateEnv}}" 2>/dev/null || true)"
  if [ -n "$converted_state_dir" ]; then
    ${stateEnv}="$converted_state_dir"
    export ${stateEnv}
  fi
fi
if [ -n "\${${brokerSocketEnv}:-}" ]; then
  converted_broker_socket="$(wslpath -w "\${${brokerSocketEnv}}" 2>/dev/null || true)"
  if [ -n "$converted_broker_socket" ]; then
    ${brokerSocketEnv}="$converted_broker_socket"
    export ${brokerSocketEnv}
  fi
fi
cd ${quoteSh(layout.windowsLaunchCwdWsl)}
exec ${quoteSh(hostNodePath)} ${quoteSh(HOST_CLI_PROXY_DST)} mcp --runtime-target windows
`;
  writeFileSync(MCP_WRAPPER, script, { mode: 0o755 });
  chmodSync(MCP_WRAPPER, 0o755);
  return MCP_WRAPPER;
}

function syncRuntimeDependencies(layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET)) {
  ensureDir(layout.runtimeNodeModulesDir);
  const desired = new Set(RUNTIME_DEPENDENCIES);
  for (const entry of readdirSync(layout.runtimeNodeModulesDir)) {
    if (!desired.has(entry)) {
      rmSync(join(layout.runtimeNodeModulesDir, entry), { recursive: true, force: true });
    }
  }
  for (const name of RUNTIME_DEPENDENCIES) {
    const src = join(PACKAGE_ROOT, "node_modules", name);
    const dst = join(layout.runtimeNodeModulesDir, name);
    if (!existsSync(src)) {
      warn(`Runtime dependency not found locally: ${name}`);
      continue;
    }
    syncDirRecursive(src, dst);
  }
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

async function getBrokerStatus(timeoutMs = 2000, options = {}) {
  return await new Promise((resolve) => {
    let done = false;
    const endpointValue = options.endpoint || BROKER_SOCKET;
    const endpoint = parseBrokerEndpoint(endpointValue);
    const socket = endpoint.type === "tcp"
      ? createConnection({ host: endpoint.host, port: endpoint.port })
      : createConnection(endpoint.path);

    const finish = (result) => {
      if (done) return;
      done = true;
      try {
        socket.end();
      } catch {}
      resolve(result);
    };

    const timeout = setTimeout(() => {
      finish({ ok: false, error: "Timed out waiting for broker" });
    }, timeoutMs);

    socket.once("error", (err) => {
      clearTimeout(timeout);
      finish({ ok: false, error: err.message || "Broker connection failed" });
    });

    socket.once("connect", () => {
      socket.write(JSON.stringify({
        type: "request",
        id: 1,
        op: "status",
        ...(options.authToken ? { authToken: options.authToken } : {}),
      }) + "\n");
    });

    socket.on(
      "data",
      createJsonLineParser((msg) => {
        if (msg && msg.type === "response" && msg.id === 1) {
          clearTimeout(timeout);
          if (msg.ok) {
            finish({ ok: true, data: msg.data });
          } else {
            finish({ ok: false, error: msg.error || "Broker status error" });
          }
        }
      })
    );
  });
}

function copyDirRecursive(srcDir, destDir) {
  ensureDir(destDir);
  const entries = readdirSync(srcDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);

    try {
      readdirSync(srcPath);
      ensureDir(destPath);
    } catch {
      ensureDir(dirname(destPath));
      copyFileWithFallback(srcPath, destPath);
    }
  }
}

function mergeDirRecursive(srcDir, destDir) {
  ensureDir(destDir);
  const entries = readdirSync(srcDir, { recursive: true });
  for (const entry of entries) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);

    try {
      readdirSync(srcPath);
      if (existsSync(destPath) && !statSync(destPath).isDirectory()) {
        rmSync(destPath, { recursive: true, force: true });
      }
      ensureDir(destPath);
    } catch {
      if (existsSync(destPath) && statSync(destPath).isDirectory()) {
        rmSync(destPath, { recursive: true, force: true });
      }
      if (existsSync(destPath)) continue;
      ensureDir(dirname(destPath));
      copyFileWithFallback(srcPath, destPath);
    }
  }
}

function syncDirRecursive(srcDir, destDir) {
  ensureDir(destDir);
  const srcEntries = new Set(readdirSync(srcDir));
  for (const entry of readdirSync(destDir)) {
    if (!srcEntries.has(entry)) {
      rmSync(join(destDir, entry), { recursive: true, force: true });
    }
  }
  for (const entry of srcEntries) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const srcStats = statSync(srcPath);
    const destExists = existsSync(destPath);
    if (srcStats.isDirectory()) {
      if (destExists && !statSync(destPath).isDirectory()) {
        rmSync(destPath, { recursive: true, force: true });
      }
      syncDirRecursive(srcPath, destPath);
      continue;
    }
    if (destExists && statSync(destPath).isDirectory()) {
      rmSync(destPath, { recursive: true, force: true });
    } else {
      ensureDir(dirname(destPath));
    }
    copyFileWithFallback(srcPath, destPath);
  }
}

function copyFileWithFallback(srcPath, destPath) {
  try {
    copyFileSync(srcPath, destPath);
    return;
  } catch (err) {
    const fallbackCodes = new Set(["EPERM", "EINVAL", "EXDEV"]);
    if (!fallbackCodes.has(err?.code)) throw err;
  }

  const payload = readFileSync(srcPath);
  writeFileSync(destPath, payload);
  try {
    chmodSync(destPath, statSync(srcPath).mode & 0o777);
  } catch {
    // ignore platform-specific chmod failures
  }
}

function migrateLegacyBaseDirIfNeeded(baseDir = BASE_DIR, legacyBaseDir = LEGACY_BASE_DIR) {
  if (!legacyBaseDir || baseDir === legacyBaseDir) return false;
  if (!existsSync(legacyBaseDir)) return false;

  if (existsSync(baseDir)) {
    mergeDirRecursive(legacyBaseDir, baseDir);
    try {
      rmSync(legacyBaseDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return true;
  }

  try {
    renameSync(legacyBaseDir, baseDir);
    return true;
  } catch {
    ensureDir(baseDir);
    copyDirRecursive(legacyBaseDir, baseDir);
    try {
      rmSync(legacyBaseDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return true;
  }
}

function removePathIfExists(targetPath) {
  if (!existsSync(targetPath)) return false;
  try {
    rmSync(targetPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function getNativeHostDirs(osName) {
  if (osName === "win32") return [];
  if (osName === "darwin") {
    const base = join(homedir(), "Library", "Application Support");
    return [
      join(base, "Google", "Chrome", "NativeMessagingHosts"),
      join(base, "Chromium", "NativeMessagingHosts"),
      join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
      join(base, "Microsoft Edge", "NativeMessagingHosts"),
    ];
  }

  // linux
  const base = join(homedir(), ".config");
  return [
    join(base, "google-chrome", "NativeMessagingHosts"),
    join(base, "chromium", "NativeMessagingHosts"),
    join(base, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"),
    join(base, "microsoft-edge", "NativeMessagingHosts"),
  ];
}

function nativeHostManifestPath(dir, hostName = NATIVE_HOST_NAME) {
  return join(dir, `${hostName}.json`);
}

function writeNativeHostManifest(dir, extensionId, hostPath, hostName = NATIVE_HOST_NAME) {
  ensureDir(dir);

  const manifest = {
    name: hostName,
    description: `${DISPLAY_NAME} native messaging host`,
    path: hostPath || NATIVE_HOST_DST,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };

  writeFileSync(nativeHostManifestPath(dir, hostName), JSON.stringify(manifest, null, 2) + "\n");
}

function writeWindowsNativeHostManifest(extensionId, hostPath, hostName = NATIVE_HOST_NAME, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET)) {
  const manifestPath = nativeHostManifestPath(layout.baseDir, hostName);
  writeNativeHostManifest(layout.baseDir, extensionId, hostPath, hostName);
  return manifestPath;
}

function registerWindowsNativeHost(manifestPath, hostName = NATIVE_HOST_NAME, layout = null) {
  for (const target of getWindowsRegistryTargets()) {
    const key = `${target.key}\\${hostName}`;
    const ok = isWsl()
      ? runWindowsInterop("reg.exe", ["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"], { stdio: "ignore", layout }).status === 0
      : runRegCommand(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
    if (ok) {
      success(`Registered native host for ${target.name}: ${key}`);
    } else {
      warn(`Could not register native host for ${target.name}: ${key}`);
    }
  }
}

function unregisterWindowsNativeHost(hostName = NATIVE_HOST_NAME, layout = null) {
  for (const target of getWindowsRegistryTargets()) {
    const key = `${target.key}\\${hostName}`;
    const ok = isWsl()
      ? runWindowsInterop("reg.exe", ["delete", key, "/f"], { stdio: "ignore", layout }).status === 0
      : runRegCommand(["delete", key, "/f"]);
    if (ok) {
      success(`Removed native host registry: ${key}`);
    } else {
      warn(`Could not remove native host registry: ${key}`);
    }
  }
}

function reportWindowsNativeHostStatus(hostName = NATIVE_HOST_NAME, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET)) {
  const manifestPath = nativeHostManifestPath(layout.baseDir, hostName);
  const displayManifestPath = layout.baseDirWin ? nativeHostManifestPath(layout.baseDirWin, hostName) : manifestPath;
  if (existsSync(manifestPath)) {
    success(`Native host manifest: ${displayManifestPath}`);
  } else {
    warn(`Native host manifest missing: ${displayManifestPath}`);
  }

  let foundAny = false;
  for (const target of getWindowsRegistryTargets()) {
    const key = `${target.key}\\${hostName}`;
    const value = isWsl()
      ? parseRegistryDefaultValue(runWindowsInterop("reg.exe", ["query", key, "/ve"], { layout }).stdout)
      : queryRegistryDefaultValue(key);
    if (value) {
      foundAny = true;
      success(`Registry (${target.name}): ${key}`);
    }
  }
  if (!foundAny) {
    warn(`No native host registry entries found. Run: npx ${PACKAGE_NAME} install`);
  }
}

function removeLegacyNativeHostRegistration(osName = OS_NAME, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET)) {
  if (osName === "win32") {
    unregisterWindowsNativeHost(LEGACY_NATIVE_HOST_NAME, layout);
    removePathIfExists(nativeHostManifestPath(layout.baseDir, LEGACY_NATIVE_HOST_NAME));
    if (layout.legacyBaseDir) {
      removePathIfExists(nativeHostManifestPath(layout.legacyBaseDir, LEGACY_NATIVE_HOST_NAME));
    }
    return;
  }

  for (const dir of getNativeHostDirs(osName)) {
    const removed = removePathIfExists(nativeHostManifestPath(dir, LEGACY_NATIVE_HOST_NAME));
    if (removed) {
      success(`Removed legacy native host manifest: ${nativeHostManifestPath(dir, LEGACY_NATIVE_HOST_NAME)}`);
    }
  }
}

function loadConfig(configPath = CONFIG_DST) {
  try {
    if (!existsSync(configPath)) return null;
    return JSON.parse(readFileSync(configPath, "utf-8"));
  } catch {
    return null;
  }
}

function normalizeBackendPreference(value) {
  const normalized = String(value || "").trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === "auto") return "auto";
  if (["agent", "agent-browser", "agentbrowser"].includes(normalized)) return "agent";
  if (["native", "extension", "profile", "chrome"].includes(normalized)) return "native";
  return null;
}

function backendPreferenceLabel(value) {
  return normalizeBackendPreference(value) || DEFAULT_BACKEND_PREFERENCE;
}

function getConfiguredBackendPreference(config = loadConfig()) {
  if (getBackendPolicyVersion(config) < BACKEND_POLICY_VERSION) return null;
  return normalizeBackendPreference(config?.browser?.backend ?? config?.backend);
}

function getBackendPolicyVersion(config = loadConfig()) {
  const raw = Number(config?.backendPolicyVersion);
  return Number.isFinite(raw) ? raw : 0;
}

function saveConfig(config, configPath = CONFIG_DST) {
  ensureDir(dirname(configPath));
  const existing = loadConfig(configPath) || {};
  const merged = {
    ...existing,
    ...config,
    browser: {
      ...(existing.browser || {}),
      ...(config?.browser || {}),
    },
  };
  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n");
}

async function loadPluginTools() {
  const pluginPath = join(PACKAGE_ROOT, "dist", "plugin.js");
  if (!existsSync(pluginPath)) {
    throw new Error("dist/plugin.js is missing.");
  }

  const mod = await import(pathToFileURL(pluginPath).href);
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
}

function getMcpLaunchArgs(nodePath = process.execPath, preferInstalled = false, layout = buildRuntimeLayout(LOCAL_RUNTIME_TARGET)) {
  const preferredWrapper = layout?.clientMcpWrapper || MCP_WRAPPER;
  if (preferInstalled && existsSync(preferredWrapper)) {
    return [preferredWrapper];
  }
  return [nodePath, join(PACKAGE_ROOT, "bin", "cli.js"), "mcp"];
}

function formatCommand(parts) {
  return parts
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

function hasCodexCli() {
  try {
    const result = spawnSync("codex", ["--version"], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function hasCodexMcpEntry(name) {
  try {
    const result = spawnSync("codex", ["mcp", "get", name], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function removeCodexMcpEntry(name) {
  try {
    const result = spawnSync("codex", ["mcp", "remove", name], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function addCodexMcpEntry(name, mcpArgs) {
  try {
    const result = spawnSync("codex", ["mcp", "add", name, "--", ...mcpArgs], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function ensureCodexMcpEntry(name, mcpArgs) {
  if (hasCodexMcpEntry(name) && !removeCodexMcpEntry(name)) {
    return false;
  }
  return addCodexMcpEntry(name, mcpArgs);
}

function hasOpenCodeCli() {
  try {
    const result = spawnSync("opencode", ["--version"], { stdio: "ignore" });
    return result.status === 0;
  } catch {
    return false;
  }
}

function getOpenCodeConfigBaseDir() {
  return process.env.XDG_CONFIG_HOME?.trim() ? resolve(process.env.XDG_CONFIG_HOME) : join(homedir(), ".config");
}

function getOpenCodeConfigPaths() {
  const override = process.env.OPENCODE_CONFIG?.trim();
  if (override) return [resolve(override)];
  const baseDir = join(getOpenCodeConfigBaseDir(), "opencode");
  const jsonPath = join(baseDir, "opencode.json");
  const jsoncPath = join(baseDir, "opencode.jsonc");
  const existingPaths = [jsoncPath, jsonPath].filter((path) => existsSync(path));
  return existingPaths.length ? existingPaths : [jsonPath];
}

function getPrimaryOpenCodeConfigPath() {
  return getOpenCodeConfigPaths()[0];
}

function warnOnMultipleOpenCodeConfigs(configPaths = getOpenCodeConfigPaths(), targetPath = getPrimaryOpenCodeConfigPath()) {
  if (process.env.OPENCODE_CONFIG?.trim()) return;
  if (!Array.isArray(configPaths) || configPaths.length <= 1) return;
  warn(`Multiple OpenCode config files detected. Updating only: ${targetPath}`);
}

function stripJsonComments(text) {
  let output = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];

    if (inLineComment) {
      if (char === "\n" || char === "\r") {
        inLineComment = false;
        output += char;
      }
      continue;
    }
    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
        continue;
      }
      if (char === "\n" || char === "\r") output += char;
      continue;
    }
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === "/" && next === "/") {
      inLineComment = true;
      index += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }
    output += char;
  }
  return output;
}

function stripTrailingCommas(text) {
  let output = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === ",") {
      let nextIndex = index + 1;
      while (nextIndex < text.length && /\s/.test(text[nextIndex])) nextIndex += 1;
      if (text[nextIndex] === "}" || text[nextIndex] === "]") {
        continue;
      }
    }
    output += char;
  }
  return output;
}

function parseJsonLikeConfig(raw) {
  return JSON.parse(stripTrailingCommas(stripJsonComments(raw)));
}

function readOpenCodeConfig(configPath = getPrimaryOpenCodeConfigPath()) {
  if (!existsSync(configPath)) {
    return { ok: true, exists: false, path: configPath, config: {} };
  }

  try {
    const parsed = parseJsonLikeConfig(readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, exists: true, path: configPath, error: "OpenCode config root must be a JSON object" };
    }
    return { ok: true, exists: true, path: configPath, config: parsed };
  } catch (err) {
    return {
      ok: false,
      exists: true,
      path: configPath,
      error: `Could not parse OpenCode config: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function shouldManageOpenCodeConfig(configPaths = getOpenCodeConfigPaths()) {
  return Boolean(process.env.OPENCODE_CONFIG?.trim()) || configPaths.some((path) => existsSync(path)) || hasOpenCodeCli();
}

function ensureOpenCodeMcpEntry(configPaths = getOpenCodeConfigPaths(), command = [MCP_WRAPPER]) {
  const paths = Array.isArray(configPaths) ? configPaths : [configPaths];
  const results = [];

  for (const configPath of paths) {
    const loaded = readOpenCodeConfig(configPath);
    if (!loaded.ok) return loaded;

    const baseConfig = loaded.config || {};
    const existingMcp = baseConfig.mcp == null
      ? {}
      : (baseConfig.mcp && typeof baseConfig.mcp === "object" && !Array.isArray(baseConfig.mcp) ? baseConfig.mcp : null);
    if (!existingMcp) {
      return { ok: false, exists: loaded.exists, path: configPath, error: 'OpenCode "mcp" config must be a JSON object' };
    }

    const existingEntry = existingMcp[PACKAGE_NAME];
    const existingLocalEntry = existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry) && existingEntry.type === "local"
      ? existingEntry
      : {};
    const nextEntry = {
      ...existingLocalEntry,
      type: "local",
      command: Array.from(command),
      enabled: typeof existingEntry?.enabled === "boolean" ? existingEntry.enabled : true,
    };
    const nextConfig = {
      ...baseConfig,
      $schema: typeof baseConfig.$schema === "string" && baseConfig.$schema.trim() ? baseConfig.$schema : OPENCODE_SCHEMA_URL,
      mcp: {
        ...existingMcp,
        [PACKAGE_NAME]: nextEntry,
      },
    };
    const changed = !loaded.exists || JSON.stringify(baseConfig) !== JSON.stringify(nextConfig);
    if (changed) {
      ensureDir(dirname(configPath));
      writeFileSync(configPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");
    }
    results.push({ ok: true, exists: loaded.exists, path: configPath, created: !loaded.exists, changed });
  }

  return {
    ok: true,
    results,
    paths,
    createdCount: results.filter((result) => result.created).length,
    changedCount: results.filter((result) => result.changed).length,
  };
}

function reportOpenCodeRegistration(result) {
  if (!result?.ok) {
    warn(`Could not update OpenCode config automatically: ${result?.path || getPrimaryOpenCodeConfigPath()}`);
    warn(result?.error || "Register the MCP server manually if you use OpenCode.");
    return;
  }
  for (const entry of result.results || []) {
    if (entry.created) {
      success(`Created OpenCode config: ${entry.path}`);
    } else if (entry.changed) {
      success(`Refreshed OpenCode MCP server: ${entry.path}`);
    } else {
      success(`OpenCode MCP server already configured: ${entry.path}`);
    }
  }
}

function parseJsonArg(raw, fallback = {}) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Expected JSON args. Received: ${raw}`);
  }
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function getToolArgJson() {
  const byFlag = getFlagValue("--args");
  if (byFlag != null) return byFlag;
  const argv = process.argv.slice(4);
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (typeof value !== "string" || !value.trim()) continue;
    if (value === "--backend" || value === "-b" || value === "--args" || value === "--runtime-target") {
      index += 1;
      continue;
    }
    if (value === "--json" || value === "--quiet") continue;
    if (value.startsWith("--backend=") || value.startsWith("-b=") || value.startsWith("--args=") || value.startsWith("--runtime-target=") || value.startsWith("--json=") || value.startsWith("--quiet=")) {
      continue;
    }
    if (value.startsWith("-")) continue;
    return value;
  }
  return null;
}

function isToolJsonOutputEnabled() {
  return hasFlag("--json") || hasFlag("--quiet");
}

function applyBackendOverrideFromFlags() {
  const override = normalizeBackendPreference(getFlagValue("--backend") || getFlagValue("-b"));
  if (!override) return null;
  process.env[envName("BACKEND")] = override;
  return override;
}

function getInitializeRequest() {
  return {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: {
      name: PACKAGE_NAME,
      version: getCliVersion(),
    },
  };
}

async function getDelegatedCliRuntimeContext() {
  if (!delegatedCliRuntimeContextPromise) {
    delegatedCliRuntimeContextPromise = resolveRuntimeContext({ allowPrompt: false, persistSelection: false });
  }
  return await delegatedCliRuntimeContextPromise;
}

async function shouldDelegateCliTooling() {
  const runtime = await getDelegatedCliRuntimeContext();
  return hasDelegatedRuntimeInstall(runtime);
}

function unwrapMcpToolCallResult(result) {
  if (!result || typeof result !== "object") return result;
  const content = Array.isArray(result.content) ? result.content : [];
  if (result.isError === true) {
    const message = content
      .map((entry) => (entry?.type === "text" ? entry.text : JSON.stringify(entry)))
      .filter(Boolean)
      .join("\n") || "Delegated MCP tool call failed";
    throw new Error(message);
  }
  if (!content.length) return result;
  if (content.length === 1 && content[0]?.type === "text") {
    return content[0].text;
  }
  return content;
}

function convertToolResultForHost(value, key = "") {
  const lowerKey = typeof key === "string" ? key.toLowerCase() : "";
  if (typeof value === "string" && (isPathLikeKey(key) || lowerKey === "filename")) {
    return convertWindowsPathToWsl(value) || value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => convertToolResultForHost(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([entryKey, entryValue]) => [entryKey, convertToolResultForHost(entryValue, entryKey)])
    );
  }
  return value;
}

function convertToolResultForHostByName(toolName, value) {
  if (toolName === "browser_task") {
    return convertBrowserTaskRecordForHost(value);
  }
  if (toolName === "rpa_run") {
    const converted = convertToolResultForHost(value);
    if (converted && typeof converted === "object" && !Array.isArray(converted) && Array.isArray(converted.runs)) {
      return {
        ...converted,
        runs: converted.runs.map((run) => convertRpaRunRecordForHost(run)),
      };
    }
    return convertRpaRunRecordForHost(value);
  }
  if (toolName === "rpa_run_get" || toolName === "rpa_run_cancel") {
    return convertRpaRunRecordForHost(value);
  }
  const converted = convertToolResultForHost(value);
  if (toolName === "browser_download" || toolName === "rpa_download" || toolName === "rpa_save_output" || toolName === "rpa_screenshot") {
    return convertExactPathFieldsForHost(converted);
  }
  if (
    converted &&
    typeof converted === "object" &&
    !Array.isArray(converted) &&
    ["browser_screenshot", "browser_trace_stop", "browser_har_stop", "browser_video_stop"].includes(toolName) &&
    typeof converted.path === "string"
  ) {
    return {
      ...converted,
      path: convertWindowsPathToWsl(converted.path) || converted.path,
    };
  }
  return converted;
}

function normalizeToolResultPath(toolName, payload, originalArgs = null) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  if (!["browser_screenshot", "browser_trace_stop", "browser_har_stop", "browser_video_stop"].includes(toolName)) {
    return payload;
  }
  if (typeof payload.path === "string" && payload.path.trim()) {
    return payload;
  }
  if (typeof originalArgs?.path !== "string" || !originalArgs.path.trim()) {
    return payload;
  }
  return {
    ...payload,
    path: originalArgs.path,
  };
}

function convertToolValueForHostByName(toolName, value, originalArgs = null) {
  return convertToolResultForHostByName(toolName, normalizeToolResultPath(toolName, value, originalArgs));
}

function convertToolCallResponseForHost(toolName, result, originalArgs = null) {
  if (!result || typeof result !== "object" || !Array.isArray(result.content)) return result;
  return {
    ...result,
    content: result.content.map((entry) => {
      if (entry?.type !== "text" || typeof entry.text !== "string") return entry;
      try {
        const parsed = JSON.parse(entry.text);
        return {
          ...entry,
          text: JSON.stringify(convertToolValueForHostByName(toolName, parsed, originalArgs), null, 2),
        };
      } catch {
        return entry;
      }
    }),
  };
}

async function createDelegatedMcpClient() {
  const runtime = await getDelegatedCliRuntimeContext();
  if (!hasDelegatedRuntimeInstall(runtime) || !runtime.layout.mcpWrapperWin) {
    throw new Error("Delegated MCP client is only available for the WSL windows runtime target.");
  }

  return await new Promise((resolveClient, rejectClient) => {
    const child = spawn("cmd.exe", ["/d", "/c", runtime.layout.mcpWrapperWin], {
      stdio: ["pipe", "pipe", "inherit"],
      env: prepareDelegatedProcessEnv(process.env),
      cwd: runtime.layout.windowsLaunchCwdWsl,
    });
    let nextId = 1;
    let closed = false;
    const pending = new Map();
    let initializeCompleted = false;
    let resolveExit = null;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const failPending = (error) => {
      for (const entry of pending.values()) {
        entry.reject(error);
      }
      pending.clear();
    };

    const parser = createJsonLineParser((message) => {
      const id = message?.id;
      if (id == null) return;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      if (message.error) {
        entry.reject(new Error(message.error?.message || message.error || `MCP request failed: ${entry.method}`));
        return;
      }
      entry.resolve(message.result);
    });

    child.stdout.on("data", parser);
    child.stdin.on("error", (error) => {
      if (closed) return;
      closed = true;
      failPending(error);
      resolveExit?.(error);
      rejectClient(error);
    });
    child.once("error", (error) => {
      if (closed) return;
      closed = true;
      failPending(error);
      resolveExit?.(error);
      rejectClient(error);
    });
    child.once("exit", (code, signal) => {
      if (closed) return;
      closed = true;
      const error = new Error(`Delegated MCP wrapper exited (${signal || code || 0})`);
      failPending(error);
      resolveExit?.(error);
      if (initializeCompleted) return;
      rejectClient(error);
    });

    const send = (payload) => {
      if (closed) return false;
      try {
        child.stdin.write(JSON.stringify(payload) + "\n");
        return true;
      } catch {
        return false;
      }
    };

    const request = (method, params = {}) => {
      if (closed) return Promise.reject(new Error("Delegated MCP client is closed"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        if (!send({ jsonrpc: "2.0", id, method, params })) {
          pending.delete(id);
          reject(new Error(`Failed to write MCP request: ${method}`));
        }
      });
    };

    const notify = (method, params = {}) => {
      if (closed) return false;
      return send({ jsonrpc: "2.0", method, params });
    };

    const close = () => {
      if (closed) return;
      closed = true;
      failPending(new Error("Delegated MCP client closed"));
      resolveExit?.(null);
      try {
        child.stdin.end();
      } catch {}
      try {
        child.kill();
      } catch {}
    };

    request("initialize", getInitializeRequest())
      .then((initializeResult) => {
        initializeCompleted = true;
        resolveClient({ request, notify, close, initializeResult, exitPromise });
      })
      .catch((error) => {
        close();
        rejectClient(error);
      });
  });
}

async function getDelegatedMcpClient() {
  if (!delegatedMcpClientPromise) {
    delegatedMcpClientPromise = createDelegatedMcpClient().catch((error) => {
      delegatedMcpClientPromise = null;
      throw error;
    });
  }
  return await delegatedMcpClientPromise;
}

async function closeDelegatedMcpClient() {
  if (!delegatedMcpClientPromise) return;
  try {
    const client = await delegatedMcpClientPromise;
    client?.close?.();
  } catch {
    // ignore
  } finally {
    delegatedMcpClientPromise = null;
  }
}

async function startDelegatedMcpProxy() {
  const runtime = await resolveRuntimeContext({ allowPrompt: false, persistSelection: false });
  if (!hasDelegatedRuntimeInstall(runtime)) return false;

  const client = await getDelegatedMcpClient();
  const parser = createJsonLineParser((message) => {
    void (async () => {
      if (!message || typeof message !== "object") return;
      const method = typeof message.method === "string" ? message.method : "";
      const id = message.id;
      if (!method) return;

      if (id == null) {
        client.notify(method, message.params || {});
        return;
      }

      try {
        let params = message.params || {};
        let hostOriginalArguments = null;
        if (method === "initialize") {
          const result = client.initializeResult || getInitializeRequest();
          process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
          return;
        } else if (method === "tools/call" && params && typeof params === "object") {
          hostOriginalArguments = params.arguments || {};
          params = {
            ...params,
            arguments: convertToolArgsForDelegatedRuntimeByName(params.name, hostOriginalArguments),
          };
        }

        let result = await client.request(method, params);
        if (method === "tools/call") {
          result = convertToolCallResponseForHost(params.name, result, hostOriginalArguments);
        }
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: messageText } })}\n`);
      }
    })();
  });

  const stdinClosed = new Promise((resolve, reject) => {
    process.stdin.on("data", parser);
    process.stdin.once("end", resolve);
    process.stdin.once("error", reject);
  });
  await Promise.race([
    stdinClosed,
    client.exitPromise.then((error) => {
      if (error) throw error;
    }),
  ]);
  return true;
}

async function executeTool(toolName, args = {}) {
  if (await shouldDelegateCliTooling()) {
    const client = await getDelegatedMcpClient();
    const convertedArgs = convertToolArgsForDelegatedRuntimeByName(toolName, args);
    return unwrapMcpToolCallResult(
      convertToolCallResponseForHost(toolName, await client.request("tools/call", { name: toolName, arguments: convertedArgs }), args)
    );
  }

  const tools = await loadPluginTools();
  const tool = tools?.[toolName];
  if (!tool || typeof tool.execute !== "function") {
    const available = Object.keys(tools || {})
      .sort()
      .join(", ");
    throw new Error(`Unknown tool: ${toolName}. Available: ${available}`);
  }

  return await tool.execute(args, {});
}



async function listTools() {
  header("Browser Tools");

  if (await shouldDelegateCliTooling()) {
    const client = await getDelegatedMcpClient();
    const response = await client.request("tools/list", {});
    const tools = Array.isArray(response?.tools) ? response.tools : [];
    if (!tools.length) {
      warn("No tools found in the delegated MCP bundle.");
      return;
    }

    log(`Found ${tools.length} tools:\n`);
    for (const tool of tools.sort((a, b) => String(a?.name || "").localeCompare(String(b?.name || "")))) {
      log(`- ${tool.name}: ${tool.description || "(no description)"}`);
    }
    return;
  }

  const tools = await loadPluginTools();
  const names = Object.keys(tools).sort();
  if (!names.length) {
    warn("No tools found in the MCP bundle.");
    return;
  }

  log(`Found ${names.length} tools:\n`);
  for (const name of names) {
    const description = tools[name]?.description || "(no description)";
    log(`- ${name}: ${description}`);
  }
}

async function runToolCommand() {
  const toolName = process.argv[3];
  if (!toolName) {
    throw new Error(`Usage: npx ${PACKAGE_NAME} tool <toolName> [argsJson]`);
  }

  const args = parseJsonArg(getToolArgJson(), {});
  const result = await executeTool(toolName, args);

  if (isToolJsonOutputEnabled()) {
    const parsed = parseMaybeJson(result);
    const payload = parsed === result ? result : parsed;
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  if (typeof result === "string") {
    log(result);
    return;
  }
  log(JSON.stringify(result, null, 2));
}

function readTabId(value) {
  const parsed = parseMaybeJson(value);
  if (parsed && Number.isFinite(parsed.tabId)) return parsed.tabId;
  if (parsed?.content && Number.isFinite(parsed.content.tabId)) return parsed.content.tabId;
  return null;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parsePngBuffer(buffer) {
  assert(buffer.toString("ascii", 12, 16) === "IHDR", "Screenshot PNG is missing IHDR header");
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function parsePngDimensions(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/png;base64,")) {
    throw new Error("Screenshot did not return a PNG data URL");
  }
  return parsePngBuffer(Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"));
}

function toLocalReadablePath(filePath) {
  if (typeof filePath !== "string" || !filePath) return filePath;
  return convertWindowsPathToWsl(filePath) || filePath;
}

function parsePngFileDimensions(filePath) {
  return parsePngBuffer(readFileSync(toLocalReadablePath(filePath)));
}

async function readDownloadText(item, timeoutMs = 4000) {
  const filename = typeof item?.filename === "string" ? item.filename : "";
  const localFilename = toLocalReadablePath(filename);
  assert(localFilename, "Download item did not expose a filename");

  const endAt = Date.now() + timeoutMs;
  let lastStableSize = -1
  while (Date.now() <= endAt) {
    if (existsSync(localFilename)) {
      try {
        const size = statSync(localFilename).size
        const text = readFileSync(localFilename, "utf8")
        if (size > 0 && text.trim()) return text
        if (size > 0 && size === lastStableSize) return text
        lastStableSize = size
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Downloaded file was not found on disk: ${localFilename}`);
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(toLocalReadablePath(filePath), "utf8"));
}

function hasExpectedArtifactPath(actualPath, localPath, requestedPath = localPath) {
  const normalizedActual = toLocalReadablePath(actualPath);
  const normalizedLocal = toLocalReadablePath(localPath);
  const normalizedRequested = toLocalReadablePath(requestedPath);
  return Boolean(
    typeof normalizedActual === "string" &&
      normalizedActual &&
      (normalizedActual === normalizedLocal || normalizedActual === normalizedRequested)
  );
}

function readFilePrefixHex(filePath, length = 4) {
  const buffer = readFileSync(toLocalReadablePath(filePath));
  return buffer.subarray(0, Math.max(0, length)).toString("hex");
}

function isTransientForegroundError(error) {
  const message = String(error instanceof Error ? error.message : error || "").toLowerCase();
  return message.includes("no foreground chrome window") || message.includes("native host disconnected");
}

async function executeToolWithForegroundRetry(toolName, args = {}, retries = 1) {
  let attempt = 0;
  while (true) {
    try {
      return await executeTool(toolName, args);
    } catch (error) {
      if (!isTransientForegroundError(error) || attempt >= retries) throw error;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

async function startSelfTestServer({ bindHost = "127.0.0.1", originHost = bindHost } = {}) {
  const fixtureHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Real Browser MCP Self-Test</title>
    <style>
      body {
        margin: 0;
        font-family: ui-sans-serif, system-ui, sans-serif;
        background:
          linear-gradient(180deg, #f5f7fb 0%, #dfe8ff 45%, #fdf6e3 100%);
        color: #10203a;
      }
      header {
        position: sticky;
        top: 0;
        padding: 20px 24px;
        background: rgba(255, 255, 255, 0.9);
        backdrop-filter: blur(8px);
        border-bottom: 1px solid rgba(16, 32, 58, 0.12);
      }
      main {
        padding: 24px;
      }
      .hero {
        min-height: 1100px;
        border-radius: 24px;
        padding: 32px;
        background:
          radial-gradient(circle at top left, rgba(59, 130, 246, 0.28), transparent 32%),
          linear-gradient(135deg, #ffffff, #d6e4ff);
        box-shadow: 0 18px 50px rgba(16, 32, 58, 0.12);
      }
      .grid {
        display: grid;
        gap: 12px;
        grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
        margin-top: 20px;
      }
      .stack {
        display: grid;
        gap: 16px;
      }
      a.button {
        display: inline-flex;
        justify-content: center;
        align-items: center;
        padding: 14px 18px;
        border-radius: 999px;
        background: #10203a;
        color: #fff;
        text-decoration: none;
        font-weight: 700;
      }
      input.button {
        border: 0;
        cursor: pointer;
      }
      .card {
        margin-top: 24px;
        padding: 24px;
        border-radius: 24px;
        background: rgba(255, 255, 255, 0.78);
        box-shadow: 0 18px 50px rgba(16, 32, 58, 0.08);
      }
      .custom-radio {
        position: relative;
        display: flex;
        align-items: center;
        gap: 12px;
        cursor: pointer;
        font-weight: 600;
      }
      .custom-radio input {
        position: absolute;
        width: 1px;
        height: 1px;
        opacity: 0;
        pointer-events: none;
      }
      .custom-radio i {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        border: 2px solid #10203a;
        background: #fff;
        box-shadow: inset 0 0 0 0 #10203a;
        transition: box-shadow 120ms ease;
      }
      .custom-radio input:checked + i {
        box-shadow: inset 0 0 0 6px #10203a;
      }
      .form-grid {
        display: grid;
        gap: 12px;
        grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
        margin-top: 16px;
      }
      .field {
        display: grid;
        gap: 6px;
        font-weight: 600;
      }
      .field input {
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px solid rgba(16, 32, 58, 0.2);
        font: inherit;
      }
      #portal-status {
        min-height: 1.5em;
        margin-top: 12px;
        font-weight: 700;
      }
      #hover-status,
      #dialog-status,
      #drag-status,
      #checkbox-status {
        min-height: 1.5em;
        font-weight: 700;
      }
      #drag-source {
        width: fit-content;
        padding: 12px 18px;
        border-radius: 12px;
        background: #10203a;
        color: white;
        cursor: grab;
      }
      #drop-target {
        min-height: 72px;
        display: grid;
        place-items: center;
        border-radius: 16px;
        border: 2px dashed rgba(16, 32, 58, 0.3);
        background: rgba(255, 255, 255, 0.8);
      }
      .spacer {
        height: 1800px;
        margin-top: 24px;
        border-radius: 24px;
        background:
          repeating-linear-gradient(
            180deg,
            rgba(16, 32, 58, 0.08),
            rgba(16, 32, 58, 0.08) 40px,
            rgba(255, 255, 255, 0.18) 40px,
            rgba(255, 255, 255, 0.18) 80px
          );
      }
    </style>
  </head>
  <body>
    <header>
      <strong id="visible-marker">Visible screenshot marker</strong>
    </header>
    <main>
      <section class="hero">
        <h1>Real Browser MCP Runtime Self-Test</h1>
        <p>This fixture is intentionally tall so full-page screenshots differ from visible captures.</p>
        <div class="grid">
          <a class="button" id="download-selector" href="/files/selector.txt" download="selector.txt">Selector download</a>
          <a class="button" id="download-slow" href="/files/slow.txt" download="slow.txt">Slow selector download</a>
          <a class="button" id="download-concurrent-a" href="/files/concurrent-a.txt" download="concurrent-a.txt">Concurrent selector</a>
          <a class="button" id="download-concurrent-b" href="/files/concurrent-b.txt" download="concurrent-b.txt">Concurrent noise</a>
          <a class="button" id="public-doc-link" href="/public-flow" target="_blank" rel="noopener">Public flow download</a>
        </div>
        <section class="card stack">
          <h2>Portal-style Public Download Flow</h2>
          <label class="custom-radio">
            <input id="contact-mode-1" type="radio" name="contact-mode" value="saved" checked />
            <i></i>
            <span>Use saved contact info</span>
          </label>
          <label class="custom-radio">
            <input id="contact-mode-2" type="radio" name="contact-mode" value="manual" />
            <i></i>
            <span>Enter contact info manually</span>
          </label>
          <input class="button" id="contact-next" type="button" value="Next" />
          <div id="contact-panel" hidden>
            <div class="form-grid">
              <label class="field">
                Company
                <input id="contact-company" type="text" />
              </label>
              <label class="field">
                Name
                <input id="contact-name" type="text" />
              </label>
              <label class="field">
                Email
                <input id="contact-email" type="email" />
              </label>
              <label class="field">
                Phone
                <input id="contact-phone" type="tel" />
              </label>
            </div>
            <input class="button" id="contact-download" type="button" value="Download public file" />
          </div>
          <p id="portal-status">Waiting</p>
        </section>
        <section class="card stack">
          <h2>Interaction Primitives</h2>
          <div id="hover-target" data-testid="hover-target" style="padding: 18px; border-radius: 16px; background: rgba(59, 130, 246, 0.14);">
            Hover target
          </div>
          <p id="hover-status">Waiting for hover</p>
          <label class="field">
            Keyboard target
            <input id="keyboard-target" type="text" />
          </label>
          <label class="custom-radio" style="cursor: pointer;">
            <input id="checkbox-target" type="checkbox" />
            <i></i>
            <span>Checkbox target</span>
          </label>
          <p id="checkbox-status">Unchecked</p>
        </section>
        <section class="card stack" id="locator-fixture">
          <h2>Locator DSL Fixture</h2>
          <div class="grid">
            <button id="role-button" type="button" aria-label="Role Primary Action" style="padding: 14px 18px; border-radius: 14px; border: 0; background: rgba(16, 32, 58, 0.08); cursor: pointer; font: inherit; text-align: left;">
              Role-driven action
            </button>
            <p id="role-status">Waiting for role action</p>
          </div>
          <div id="nth-list" class="grid">
            <button class="nth-item" type="button">First item</button>
            <button class="nth-item" type="button">Second item</button>
            <button class="nth-item" type="button">Third item</button>
          </div>
          <iframe
            id="locator-frame"
            name="locator-frame"
            title="Locator Frame"
            src="/frame-fixture"
            style="width: 100%; min-height: 220px; border: 1px solid rgba(16, 32, 58, 0.12); border-radius: 18px; background: white;"
          ></iframe>
        </section>
        <section class="card stack" id="extract-fixture">
          <h2>Structured Extraction Fixture</h2>
          <p>Use this section to verify links, headings, forms, cards, and tables.</p>
          <div class="grid" id="extract-links">
            <a href="/docs/one" data-kind="doc">Documentation One</a>
            <a href="/docs/two" data-kind="doc">Documentation Two</a>
            <a href="/pricing" data-kind="nav">Pricing</a>
          </div>
          <div class="grid" id="extract-cards">
            <article class="card" data-card data-kind="feature">
              <h3>Fast Session Handoff</h3>
              <p>Keep the same browser ownership across repeated CLI calls.</p>
              <a href="/features/session">Learn session model</a>
            </article>
            <article class="card" data-card data-kind="feature">
              <h3>Download Correlation</h3>
              <p>Match the correct download even when other transfers are happening.</p>
              <a href="/features/downloads">Learn download matching</a>
            </article>
          </div>
          <div class="grid" id="extract-detail-fields">
            <div class="detail-row"><div class="label">Budget</div>20万円〜30万円</div>
            <div class="detail-row"><div class="label">Timeline</div>2 months</div>
            <div class="detail-row"><div class="label">Category</div>Landing page</div>
          </div>
          <table id="extract-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Mode</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>Extension backend</td>
                <td>Profile</td>
              </tr>
              <tr>
                <td>Agent backend</td>
                <td>Context</td>
              </tr>
            </tbody>
          </table>
        </section>
        <section class="card stack">
          <h2>Dialog + Drag</h2>
          <div class="grid">
            <input class="button" id="dialog-button" type="button" value="Open prompt" />
            <input class="button" id="dialog-clear" type="button" value="Clear dialog status" />
          </div>
          <p id="dialog-status">No dialog handled yet</p>
          <div class="grid">
            <div id="drag-source" draggable="true">Drag me</div>
            <div id="drop-target">Drop target</div>
          </div>
          <p id="drag-status">Waiting for drop</p>
        </section>
      </section>
      <div class="spacer" id="full-page-tail"></div>
    </main>
    <script>
      const status = document.getElementById("portal-status");
      const panel = document.getElementById("contact-panel");
      const hoverStatus = document.getElementById("hover-status");
      const roleStatus = document.getElementById("role-status");
      const dialogStatus = document.getElementById("dialog-status");
      const dragStatus = document.getElementById("drag-status");
      const checkboxStatus = document.getElementById("checkbox-status");
      document.getElementById("hover-target").addEventListener("mouseenter", () => {
        hoverStatus.textContent = "Hovered";
      });
      document.getElementById("role-button").addEventListener("click", () => {
        roleStatus.textContent = "Role button activated";
      });
      document.getElementById("checkbox-target").addEventListener("change", (event) => {
        checkboxStatus.textContent = event.target.checked ? "Checked" : "Unchecked";
      });
      document.getElementById("dialog-button").addEventListener("click", () => {
        const value = window.prompt("Enter dialog value", "default-value");
        dialogStatus.textContent = value == null ? "Dialog dismissed" : "Dialog accepted: " + value;
      });
      document.getElementById("dialog-clear").addEventListener("click", () => {
        dialogStatus.textContent = "No dialog handled yet";
      });
      const dragSource = document.getElementById("drag-source");
      const dropTarget = document.getElementById("drop-target");
      dragSource.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("text/plain", "drag-source");
      });
      dropTarget.addEventListener("dragover", (event) => {
        event.preventDefault();
      });
      dropTarget.addEventListener("drop", (event) => {
        event.preventDefault();
        const value = event.dataTransfer.getData("text/plain") || "unknown";
        dragStatus.textContent = "Dropped: " + value;
      });
      document.getElementById("contact-next").addEventListener("click", () => {
        const manual = document.getElementById("contact-mode-2").checked;
        if (!manual) {
          status.textContent = "Choose manual contact entry";
          window.location.hash = "blocked";
          return;
        }
        panel.hidden = false;
        status.textContent = "Manual form ready";
        window.location.hash = "contact";
      });
      document.getElementById("contact-download").addEventListener("click", () => {
        const fields = [
          document.getElementById("contact-company"),
          document.getElementById("contact-name"),
          document.getElementById("contact-email"),
          document.getElementById("contact-phone"),
        ];
        if (fields.some((field) => !field.value.trim())) {
          status.textContent = "Fill all contact fields";
          return;
        }
        status.textContent = "Download triggered";
        const anchor = document.createElement("a");
        anchor.href = "/files/contact.txt";
        anchor.download = "contact.txt";
        anchor.click();
      });
    </script>
  </body>
</html>`;

  const frameFixtureHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Frame Fixture</title>
    <style>
      body { margin: 0; padding: 20px; font-family: sans-serif; background: #ffffff; color: #10203a; }
      .stack { display: grid; gap: 12px; }
      label { display: grid; gap: 8px; font-weight: 600; }
      input { padding: 10px 12px; border-radius: 12px; border: 1px solid rgba(16, 32, 58, 0.2); }
    </style>
  </head>
  <body>
    <main class="stack">
      <h2>Frame Fixture</h2>
      <label>
        Frame input
        <input id="frame-input" type="text" placeholder="Type in frame" />
      </label>
      <p id="frame-status">Waiting for frame input</p>
    </main>
    <script>
      document.getElementById("frame-input").addEventListener("input", (event) => {
        document.getElementById("frame-status").textContent = "Frame value: " + event.target.value;
      });
    </script>
  </body>
</html>`;

  const publicFlowHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Public Flow</title>
    <style>
      body { font-family: sans-serif; padding: 32px; background: #f4f7fb; color: #10203a; }
      .stack { display: grid; gap: 16px; max-width: 640px; }
      input { padding: 12px 14px; border-radius: 10px; border: 1px solid rgba(16, 32, 58, 0.2); }
      .button {
        appearance: none;
        border: none;
        background: #10203a;
        color: white;
        font: inherit;
        padding: 12px 16px;
        border-radius: 999px;
        cursor: pointer;
      }
      #public-status { min-height: 1.5em; font-weight: 700; }
    </style>
  </head>
  <body>
    <main class="stack">
      <h1>Public Document Flow</h1>
      <input id="downloadUser.companyName" type="text" placeholder="Company" />
      <input id="downloadUser.name" type="text" placeholder="Name" />
      <input id="downloadUser.telephoneNum" type="tel" placeholder="Phone" />
      <input id="downloadUser.mailAddress" type="email" placeholder="Email" />
      <input class="button" id="Next" type="button" value="Next" />
      <input class="button" id="public-download" type="button" value="Download file" hidden />
      <p id="public-status">Waiting</p>
    </main>
    <script>
      const status = document.getElementById("public-status");
      const next = document.getElementById("Next");
      const download = document.getElementById("public-download");
      next.addEventListener("click", () => {
        const fields = [
          document.getElementById("downloadUser.companyName"),
          document.getElementById("downloadUser.name"),
          document.getElementById("downloadUser.telephoneNum"),
          document.getElementById("downloadUser.mailAddress"),
        ];
        if (fields.some((field) => !field.value.trim())) {
          status.textContent = "Fill all fields";
          return;
        }
        download.hidden = false;
        status.textContent = "Ready to download";
      });
      download.addEventListener("click", () => {
        const anchor = document.createElement("a");
        anchor.href = "/files/public-flow.txt";
        anchor.download = "public-flow.txt";
        anchor.click();
      });
    </script>
  </body>
</html>`;

  const rpaListHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>RPA List Fixture</title>
    <style>
      body { font-family: sans-serif; padding: 32px; background: #f4f7fb; color: #10203a; }
      table { width: 100%; border-collapse: collapse; background: white; border-radius: 16px; overflow: hidden; }
      th, td { padding: 14px 16px; border-bottom: 1px solid rgba(16, 32, 58, 0.12); text-align: left; }
      th { background: #10203a; color: white; }
      .detail-link { color: #1f4a73; font-weight: 700; }
    </style>
  </head>
  <body>
    <main>
      <h1>RPA List Fixture</h1>
      <table id="rpa-jobs">
        <thead>
          <tr>
            <th>Title</th>
            <th>Team</th>
            <th>Open</th>
          </tr>
        </thead>
        <tbody>
          <tr data-job="manifest">
            <td class="title">Vendor manifest</td>
            <td class="team">Operations</td>
            <td><a class="detail-link" href="/rpa-detail/manifest" target="_blank" rel="noopener">Open detail</a></td>
          </tr>
          <tr data-job="report">
            <td class="title">Quarterly report</td>
            <td class="team">Finance</td>
            <td><a class="detail-link" href="/rpa-detail/report" target="_blank" rel="noopener">Open detail</a></td>
          </tr>
        </tbody>
      </table>
    </main>
  </body>
</html>`;

  const rpaDetailPages = {
    "/rpa-detail/report": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Quarterly report</title>
    <style>
      body { font-family: sans-serif; padding: 32px; background: #f8fbff; color: #10203a; }
      .button { display: inline-block; padding: 12px 16px; border-radius: 999px; background: #10203a; color: white; text-decoration: none; }
      #detail-metadata { display: grid; gap: 8px; margin-top: 20px; }
    </style>
  </head>
  <body>
    <main>
      <h1>Quarterly report</h1>
      <a class="button" id="download-artifact" href="/files/rpa-report.txt" download="rpa-report.txt">Download artifact</a>
      <section id="detail-metadata" data-kind="report">
        <div data-field="owner">Finance</div>
        <div data-field="status">Ready</div>
      </section>
    </main>
  </body>
</html>`,
    "/rpa-detail/manifest": `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Vendor manifest</title>
    <style>
      body { font-family: sans-serif; padding: 32px; background: #f8fbff; color: #10203a; }
      .button { display: inline-block; padding: 12px 16px; border-radius: 999px; background: #10203a; color: white; text-decoration: none; }
      #detail-metadata { display: grid; gap: 8px; margin-top: 20px; }
    </style>
  </head>
  <body>
    <main>
      <h1>Vendor manifest</h1>
      <a class="button" id="download-artifact" href="/files/rpa-manifest.txt" download="rpa-manifest.txt">Download artifact</a>
      <section id="detail-metadata" data-kind="manifest">
        <div data-field="owner">Operations</div>
        <div data-field="status">Pending</div>
      </section>
    </main>
  </body>
</html>`,
  };

  const fileBodies = {
    "/files/direct.txt": "DIRECT DOWNLOAD\n",
    "/files/selector.txt": "SELECTOR DOWNLOAD\n",
    "/files/slow.txt": "SLOW DOWNLOAD\n",
    "/files/concurrent-a.txt": "CONCURRENT A\n",
    "/files/concurrent-b.txt": "CONCURRENT B\n",
    "/files/contact.txt": "CONTACT DOWNLOAD\n",
    "/files/public-flow.txt": "PUBLIC FLOW DOWNLOAD\n",
    "/files/rpa-report.txt": "RPA REPORT\n",
    "/files/rpa-manifest.txt": "RPA MANIFEST\n",
  };

  const sockets = new Set();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (pathname === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(fixtureHtml);
      return;
    }

    if (pathname === "/public-flow") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(publicFlowHtml);
      return;
    }

    if (pathname === "/rpa-list") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(rpaListHtml);
      return;
    }

    if (pathname === "/sign_in") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end("<!doctype html><html><body><main><h1>Sign in required</h1></main></body></html>");
      return;
    }

    if (pathname in rpaDetailPages) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(rpaDetailPages[pathname]);
      return;
    }

    if (pathname === "/frame-fixture") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(frameFixtureHtml);
      return;
    }

    if (pathname === "/api/ping" || pathname === "/api/blocked") {
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(JSON.stringify({ ok: true, path: pathname, message: pathname === "/api/ping" ? "PONG" : "BLOCKED ENDPOINT" }));
      return;
    }

    if (pathname in fileBodies) {
      if (pathname === "/files/slow.txt") {
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      const body = fileBodies[pathname];
      const filename = pathname.split("/").pop();
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(body);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    res.end("Not found");
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed to determine self-test server address");
  }

  return {
    origin: `http://${originHost}:${address.port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function selfTest({ portalOnly = false } = {}) {
  header("CLI Self-Test");
  log("Running extension-backed E2E verification via bundled browser tools...");

  const runtime = await getDelegatedCliRuntimeContext();
  const usesDelegatedRuntime = runtime?.layout?.usesHostProxy === true;
  const hostVisibleStateDir = getHostVisibleStateDir(runtime);
  const selfTestArtifactsDir = join(hostVisibleStateDir, "artifacts");
  const selfTestTemplatesDir = usesDelegatedRuntime ? join(runtime.layout.baseDir, "templates") : join(BASE_DIR, "templates");
  const selfTestConfigPath = usesDelegatedRuntime ? runtime.layout.configPath : CONFIG_DST;
  const toToolPath = (filePath) => (usesDelegatedRuntime ? (normalizeWindowsPath(filePath) || filePath) : filePath);
  const callbackBindHost = usesDelegatedRuntime ? "0.0.0.0" : "127.0.0.1";
  const callbackReachableHost = usesDelegatedRuntime ? getReachableWslHost() : "127.0.0.1";
  ensureDir(selfTestArtifactsDir);
  ensureDir(selfTestTemplatesDir);

  const previousBackend = envValue("BACKEND");
  const previousSessionId = envValue("SESSION_ID");
  process.env[envName("BACKEND")] = "native";
  process.env[envName("SESSION_ID")] = `self-test-${randomUUID()}`;
  const fixture = await startSelfTestServer({
    bindHost: usesDelegatedRuntime ? "0.0.0.0" : "127.0.0.1",
    originHost: usesDelegatedRuntime ? callbackReachableHost : "127.0.0.1",
  });
  let tabId = null;
  const extraTabIds = new Set();

  try {
    const statusRaw = await executeTool("browser_status", {});
    const status = parseMaybeJson(statusRaw);
    if (!status || status.broker !== true || status.hostConnected !== true) {
      throw new Error(
        `browser_status indicates the extension is not connected. Run \`npx ${PACKAGE_NAME} install\` and click the extension icon in Chrome.`
      );
    }
    assert(status.backendKind === "profile", `browser_status did not report the profile backend: ${JSON.stringify(status)}`);
    assert(
      Array.isArray(status.capabilities?.locators) &&
        status.capabilities.locators.includes("role") &&
        status.capabilities.locators.includes("frame") &&
        status.capabilities.locators.includes("nth"),
      `browser_status did not expose the expected locator capabilities: ${JSON.stringify(status)}`
    );
    assert(
      status.capabilities?.trace === true && status.capabilities?.har === true,
      `browser_status did not expose native trace/HAR support: ${JSON.stringify(status)}`
    );
    assert(status.capabilities?.video === true, `browser_status did not expose native video support: ${JSON.stringify(status)}`);

    const openRaw = await executeTool("browser_open_tab", { url: `${fixture.origin}/`, active: true });
    tabId = readTabId(openRaw);
    if (!Number.isFinite(tabId)) {
      throw new Error("Failed to read tabId from browser_open_tab output");
    }
    log("  Fixture tab opened");
    await executeTool("browser_wait", { ms: 500, tabId });

    const markerRaw = await executeTool("browser_query", {
      selector: "#visible-marker",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(
      String(parseMaybeJson(markerRaw) || "").includes("Visible screenshot marker"),
      "Fixture page did not load as expected"
    );
    log("  Fixture page loaded");

    await executeTool("browser_scroll", {
      selector: "#role-button",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeTool("browser_click", {
      locator: 'role=button[name="Role Primary Action"]',
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const roleStatusRaw = await executeTool("browser_query", {
      selector: "#role-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(roleStatusRaw) || "").includes("Role button activated"), "Role locator click did not update the page state");
    const nthItemRaw = await executeTool("browser_query", {
      locator: "css=#nth-list .nth-item >> nth=1",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(nthItemRaw) || "").includes("Second item"), `Nth locator did not resolve the expected element: ${JSON.stringify(nthItemRaw)}`);
    await executeTool("browser_type", {
      locator: "frame=#locator-frame >> label=Frame input",
      text: "frame-typed",
      clear: true,
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const frameValueRaw = await executeTool("browser_query", {
      locator: "frame=#locator-frame >> label=Frame input",
      mode: "value",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(frameValueRaw) || "") === "frame-typed", `Frame locator did not resolve the expected input: ${JSON.stringify(frameValueRaw)}`);
    log("  Locator DSL passed");

    const hoverRaw = await executeTool("browser_hover", {
      locator: "testid=hover-target",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(hoverRaw).includes("hover-target") || String(hoverRaw).includes("hovered"), "Hover tool did not return a result");
    const hoverStatusRaw = await executeTool("browser_query", {
      selector: "#hover-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(hoverStatusRaw) || "").includes("Hovered"), "Hover did not trigger the expected page state");
    log("  Hover passed");

    await executeTool("browser_focus", { selector: "#keyboard-target", tabId, timeoutMs: 3000, pollMs: 100 });
    await executeTool("browser_press_key", { key: "x", tabId });
    await executeTool("browser_press_key", { key: "y", tabId });
    const keyValueRaw = await executeTool("browser_query", {
      selector: "#keyboard-target",
      mode: "value",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(keyValueRaw) || "") === "xy", `Key press did not update the focused input: ${JSON.stringify(keyValueRaw)}`);
    log("  Keyboard focus + press passed");

    await executeTool("browser_check", { selector: "#checkbox-target", tabId, timeoutMs: 3000, pollMs: 100 });
    const checkboxCheckedRaw = await executeTool("browser_query", {
      selector: "#checkbox-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(checkboxCheckedRaw) || "").includes("Checked"), "Check did not toggle the checkbox");
    await executeTool("browser_uncheck", { selector: "#checkbox-target", tabId, timeoutMs: 3000, pollMs: 100 });
    const checkboxUncheckedRaw = await executeTool("browser_query", {
      selector: "#checkbox-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(checkboxUncheckedRaw) || "").includes("Unchecked"), "Uncheck did not toggle the checkbox");
    log("  Check/uncheck passed");

    const evaluatedRaw = await executeTool("browser_evaluate", {
      expression: "() => ({ title: document.title, marker: document.getElementById('visible-marker').textContent.trim() })",
      tabId,
    });
    const evaluated = parseMaybeJson(evaluatedRaw);
    assert(
      evaluated?.title === "Real Browser MCP Self-Test",
      `Evaluate did not return the expected title: ${JSON.stringify(evaluated)}`
    );
    assert(String(evaluated?.marker || "").includes("Visible screenshot marker"), "Evaluate did not read the page marker");
    log("  Evaluate passed");

    const extractLinksRaw = await executeTool("browser_extract", {
      selector: "#extract-links",
      mode: "links",
      attributes: ["data-kind"],
      limit: 10,
      tabId,
    });
    const extractLinks = parseMaybeJson(extractLinksRaw);
    assert(
      Array.isArray(extractLinks?.items) &&
        extractLinks.items.some((item) => item.text === "Documentation One" && String(item.href).includes("/docs/one")),
      `Structured link extraction failed: ${JSON.stringify(extractLinks)}`
    );
    const extractCardsRaw = await executeTool("browser_extract", {
      selector: "#extract-cards article",
      mode: "cards",
      limit: 10,
      tabId,
    });
    const extractCards = parseMaybeJson(extractCardsRaw);
    assert(
      Array.isArray(extractCards?.items) &&
        extractCards.items.some((item) => String(item.text || "").includes("Fast Session Handoff")),
      `Structured card extraction failed: ${JSON.stringify(extractCards)}`
    );
    const extractListItemsRaw = await executeTool("browser_extract", {
      selector: "#extract-cards article",
      mode: "list_items",
      limit: 10,
      tabId,
    });
    const extractListItems = parseMaybeJson(extractListItemsRaw);
    assert(
      Array.isArray(extractListItems?.items) &&
        extractListItems.items.some((item) => item.title === "Fast Session Handoff" && String(item.primaryLink?.href || "").includes("/features/session")),
      `Structured list_items extraction failed: ${JSON.stringify(extractListItems)}`
    );
    const extractDetailFieldsRaw = await executeTool("browser_extract", {
      selector: "#extract-detail-fields",
      mode: "detail_fields",
      limit: 10,
      tabId,
    });
    const extractDetailFields = parseMaybeJson(extractDetailFieldsRaw);
    assert(
      extractDetailFields?.fieldMap?.Budget === "20万円〜30万円" && extractDetailFields?.fieldMap?.Timeline === "2 months",
      `Structured detail_fields extraction failed: ${JSON.stringify(extractDetailFields)}`
    );
    const extractPairsRaw = await executeTool("browser_extract", {
      selector: "#extract-detail-fields",
      mode: "pairs",
      limit: 10,
      tabId,
    });
    const extractPairs = parseMaybeJson(extractPairsRaw);
    assert(
      extractPairs?.fieldMap?.Category === "Landing page" && Array.isArray(extractPairs?.items),
      `Structured pairs extraction failed: ${JSON.stringify(extractPairs)}`
    );
    const extractTablesRaw = await executeTool("browser_extract", {
      selector: "#extract-table",
      mode: "tables",
      limit: 10,
      tabId,
    });
    const extractTables = parseMaybeJson(extractTablesRaw);
    assert(
      Array.isArray(extractTables?.items?.[0]?.rows) &&
        extractTables.items[0].rows.some((row) => Array.isArray(row) && row.join(" ").includes("Agent backend Context")),
      `Structured table extraction failed: ${JSON.stringify(extractTables)}`
    );
    const extractSchemaRaw = await executeTool("browser_extract", {
      selector: "#extract-links",
      mode: "links",
      schema: {
        type: "object",
        required: ["pageTitle", "docs"],
        properties: {
          pageTitle: { type: "string", "x-source": "page.title" },
          docs: {
            type: "array",
            "x-source": "items",
            items: {
              type: "object",
              properties: {
                text: { type: "string", "x-source": "text" },
                href: { type: "string", "x-source": "href" },
              },
            },
          },
        },
      },
      tabId,
    });
    const extractSchema = parseMaybeJson(extractSchemaRaw);
    assert(extractSchema?.mode === "schema", `Schema extract did not return schema mode: ${JSON.stringify(extractSchema)}`);
    assert(
      extractSchema?.object?.pageTitle === "Real Browser MCP Self-Test",
      `Schema extract did not project the expected page title: ${JSON.stringify(extractSchema)}`
    );
    assert(
      Array.isArray(extractSchema?.object?.docs) &&
        extractSchema.object.docs.some((item) => item.text === "Documentation One" && String(item.href).includes("/docs/one")),
      `Schema extract did not project the expected links: ${JSON.stringify(extractSchema)}`
    );
    const extractMissRaw = await executeTool("browser_extract", {
      selector: "#extract-missing-target",
      mode: "links",
      limit: 5,
      tabId,
    });
    const extractMiss = parseMaybeJson(extractMissRaw);
    assert(
      extractMiss?.selectorMatched === false && Array.isArray(extractMiss?.items) && extractMiss.items.length === 0,
      `Explicit selector miss should return an empty structured result: ${JSON.stringify(extractMiss)}`
    );
    const extractSchemaMissRaw = await executeTool("browser_extract", {
      selector: "#extract-missing-target",
      mode: "links",
      schema: {
        type: "object",
        properties: {
          docs: { type: "array", "x-source": "items", items: { type: "object", properties: { text: { type: "string", "x-source": "text" } } } },
        },
      },
      tabId,
    });
    const extractSchemaMiss = parseMaybeJson(extractSchemaMissRaw);
    assert(
      extractSchemaMiss?.selectorMatched === false && Array.isArray(extractSchemaMiss?.warnings) && extractSchemaMiss.warnings.some((warning) => String(warning).includes("No elements matched selector")),
      `Schema extract should preserve selector miss metadata: ${JSON.stringify(extractSchemaMiss)}`
    );
    log("  Structured extract passed");

    await executeTool("browser_click", {
      selector: "#dialog-button",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeTool("browser_handle_dialog", {
      action: "accept",
      promptText: "codex-dialog",
      tabId,
    });
    const dialogStatusRaw = await executeTool("browser_query", {
      selector: "#dialog-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(dialogStatusRaw) || "").includes("codex-dialog"), "Dialog handling did not update the page state");
    log("  Dialog handling passed");

    await executeTool("browser_drag", {
      selector: "#drag-source",
      targetSelector: "#drop-target",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const dragStatusRaw = await executeTool("browser_query", {
      selector: "#drag-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(String(parseMaybeJson(dragStatusRaw) || "").includes("drag-source"), "Drag and drop did not update the drop target");
    log("  Drag and drop passed");

    await executeTool("browser_evaluate", {
      expression: "() => { localStorage.setItem('codex-self-test', 'stored'); return localStorage.getItem('codex-self-test'); }",
      tabId,
    });
    await executeTool("browser_cookies_set", {
      url: `${fixture.origin}/`,
      name: "codex-self-test",
      value: "cookie-value",
    });
    const storageStateRaw = await executeTool("browser_storage_state_export", { tabId });
    const storageState = parseMaybeJson(storageStateRaw);
    assert(
      Array.isArray(storageState?.origins?.[0]?.localStorage) &&
        storageState.origins[0].localStorage.some((entry) => entry.name === "codex-self-test" && entry.value === "stored"),
      "Storage state export did not include localStorage"
    );
    await executeTool("browser_evaluate", {
      expression: "() => { localStorage.removeItem('codex-self-test'); return localStorage.getItem('codex-self-test'); }",
      tabId,
    });
    await executeTool("browser_cookies_clear", {
      url: `${fixture.origin}/`,
      name: "codex-self-test",
    });
    await executeTool("browser_storage_state_import", {
      tabId,
      state: storageState,
    });
    const restoredStorageRaw = await executeTool("browser_evaluate", {
      expression: "() => localStorage.getItem('codex-self-test')",
      tabId,
    });
    assert(parseMaybeJson(restoredStorageRaw) === "stored", "Storage state import did not restore localStorage");
    const restoredCookiesRaw = await executeTool("browser_cookies_get", {
      url: `${fixture.origin}/`,
      name: "codex-self-test",
    });
    const restoredCookies = parseMaybeJson(restoredCookiesRaw);
    assert(
      Array.isArray(restoredCookies?.cookies) &&
        restoredCookies.cookies.some((cookie) => cookie.name === "codex-self-test" && cookie.value === "cookie-value"),
      "Storage state import did not restore cookies"
    );
    log("  Cookies + storage state passed");

    await executeTool("browser_network_list", { tabId, clear: true });
    const fetchOkRaw = await executeTool("browser_evaluate", {
      expression: "() => fetch('/api/ping').then((response) => response.json()).then((data) => data.message)",
      tabId,
    });
    assert(String(parseMaybeJson(fetchOkRaw) || "").includes("PONG"), "Fetch via evaluate did not return the expected body");
    const networkOkRaw = await executeTool("browser_network_list", {
      tabId,
      filter: "/api/ping",
      limit: 20,
    });
    const networkOk = parseMaybeJson(networkOkRaw);
    assert(
      Array.isArray(networkOk?.requests) && networkOk.requests.some((entry) => entry.url.includes("/api/ping") && entry.status === 200),
      `Network list did not capture the successful request: ${JSON.stringify(networkOk)}`
    );
    const fixtureHost = new URL(fixture.origin).host;
    const blockedPattern = `*://${fixtureHost}/api/blocked*`;
    await executeTool("browser_route", { tabId, action: "block", pattern: blockedPattern });
    await executeTool("browser_evaluate", {
      expression: "() => fetch('/api/blocked').then(() => 'unexpected-success').catch((error) => String(error && error.message || error))",
      tabId,
    });
    const networkBlockedRaw = await executeTool("browser_network_list", {
      tabId,
      filter: "/api/blocked",
      failedOnly: true,
      limit: 20,
    });
    const networkBlocked = parseMaybeJson(networkBlockedRaw);
    assert(
      Array.isArray(networkBlocked?.requests) && networkBlocked.requests.some((entry) => entry.url.includes("/api/blocked") && entry.failed),
      `Network route blocking did not produce a failed request: ${JSON.stringify(networkBlocked)}`
    );
    await executeTool("browser_route", { tabId, action: "clear" });
    const mockPattern = `*://${fixtureHost}/api/mock*`;
    await executeTool("browser_route", {
      tabId,
      action: "mock",
      pattern: mockPattern,
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ ok: true, mocked: true, source: "route" }),
    });
    const fetchMockRaw = await executeTool("browser_evaluate", {
      expression: "() => fetch('/api/mock').then((response) => response.json())",
      tabId,
    });
    const fetchMock = parseMaybeJson(fetchMockRaw);
    assert(fetchMock?.mocked === true && fetchMock?.source === "route", `Network route mock did not intercept: ${JSON.stringify(fetchMock)}`);
    await executeTool("browser_route", { tabId, action: "clear" });
    log("  Network list + route block/mock passed");

    const tracePath = join(selfTestArtifactsDir, "self-test-trace.json");
    removePathIfExists(tracePath);
    await executeTool("browser_trace_start", { tabId, screenshots: true });
    await executeTool("browser_hover", { selector: "#hover-target", tabId, timeoutMs: 3000, pollMs: 100 });
    await executeTool("browser_wait", { ms: 150, tabId });
    const traceRequestedPath = toToolPath(tracePath);
    const traceRaw = await executeTool("browser_trace_stop", { tabId, path: traceRequestedPath });
    const trace = parseMaybeJson(traceRaw);
    assert(hasExpectedArtifactPath(trace?.path, tracePath, traceRequestedPath) && existsSync(tracePath), `Trace artifact was not written: ${JSON.stringify(trace)}`);
    const traceJson = readJsonFile(tracePath);
    assert(Array.isArray(traceJson?.traceEvents) && traceJson.traceEvents.length >= 1, "Trace artifact did not contain trace events");
    log("  Native trace capture passed");

    const harPath = join(selfTestArtifactsDir, "self-test.har");
    removePathIfExists(harPath);
    await executeTool("browser_har_start", { tabId });
    await executeTool("browser_evaluate", {
      expression: "() => Promise.allSettled([fetch('/api/ping'), fetch('/missing')]).then((values) => values.map((entry) => entry.status))",
      tabId,
    });
    const harRequestedPath = toToolPath(harPath);
    const harRaw = await executeTool("browser_har_stop", { tabId, path: harRequestedPath });
    const harResult = parseMaybeJson(harRaw);
    assert(hasExpectedArtifactPath(harResult?.path, harPath, harRequestedPath) && existsSync(harPath), `HAR artifact was not written: ${JSON.stringify(harResult)}`);
    const harJson = readJsonFile(harPath);
    assert(
      Array.isArray(harJson?.log?.entries) &&
        harJson.log.entries.some((entry) => String(entry?.request?.url || "").includes("/api/ping")) &&
        harJson.log.entries.some((entry) => String(entry?.request?.url || "").includes("/missing")),
      `HAR artifact did not contain the expected requests: ${JSON.stringify(harJson)}`
    );
    log("  Native HAR capture passed");

    await executeTool("browser_emulate", {
      tabId,
      width: 900,
      height: 700,
      colorScheme: "dark",
    });
    await executeTool("browser_wait", { ms: 100, tabId });
    const emulatedRaw = await executeTool("browser_evaluate", {
      expression: "() => ({ width: window.innerWidth, dark: matchMedia('(prefers-color-scheme: dark)').matches })",
      tabId,
    });
    const emulated = parseMaybeJson(emulatedRaw);
    assert(Number(emulated?.width) === 900, `Viewport emulation did not apply: ${JSON.stringify(emulated)}`);
    assert(emulated?.dark === true, `Color scheme emulation did not apply: ${JSON.stringify(emulated)}`);
    log("  Emulation passed");

    const taskId = `self-test-${Date.now()}`;
    const taskRaw = await executeTool("browser_task", {
      taskId,
      mode: "workflow",
      goal: "Verify deterministic multi-step flow",
      constraints: { suite: "self-test", style: "workflow" },
      memory: { seed: "workflow-memory" },
      steps: [
        { tool: "browser_type", args: { selector: "#keyboard-target", text: "task-runner", clear: true, tabId } },
        { tool: "browser_query", args: { selector: "#keyboard-target", mode: "value", tabId }, captureAs: "keyboardValue" },
        { tool: "browser_extract", args: { selector: "#extract-links", mode: "links", limit: 5, tabId }, captureAs: "links" },
        { tool: "browser_screenshot", args: { tabId }, captureAs: "visibleShot" },
      ],
    });
    const task = parseMaybeJson(taskRaw);
    assert(task?.status === "completed", `browser_task did not complete: ${JSON.stringify(task)}`);
    assert(task?.mode === "workflow", `browser_task did not preserve workflow mode: ${JSON.stringify(task)}`);
    assert(task?.outputs?.keyboardValue === "task-runner", `browser_task did not capture keyboard value: ${JSON.stringify(task)}`);
    assert(Array.isArray(task?.outputs?.links?.items) && task.outputs.links.items.length >= 2, `browser_task did not capture extract output: ${JSON.stringify(task)}`);
    assert(task?.memory?.seed === "workflow-memory", `browser_task did not persist memory: ${JSON.stringify(task)}`);
    assert(task?.memory?.lastCompletedStep?.index === 3, `browser_task did not record the last completed step: ${JSON.stringify(task)}`);
    assert(Array.isArray(task?.checkpoints) && task.checkpoints.length >= 4, `browser_task did not create checkpoints: ${JSON.stringify(task)}`);
    assert(Array.isArray(task?.artifacts) && task.artifacts.some((artifact) => artifact.kind === "screenshot"), `browser_task did not capture artifacts: ${JSON.stringify(task)}`);
    assert(task?.currentStep === null, `browser_task should clear currentStep after completion: ${JSON.stringify(task)}`);
    const taskResumeRaw = await executeTool("browser_task", { taskId, resume: true });
    const taskResume = parseMaybeJson(taskResumeRaw);
    assert(taskResume?.status === "completed", `browser_task resume did not return a completed record: ${JSON.stringify(taskResume)}`);

    const rpaOutputPath = join(selfTestArtifactsDir, "self-test-rpa.json");
    removePathIfExists(rpaOutputPath);
    const rpaRunId = `self-test-rpa-${Date.now()}`;
    const rpaRaw = await executeTool("rpa_run", {
      runId: rpaRunId,
      workflow: "business_list_detail_download_and_extract",
      backend: "native",
      input: {
        entryUrl: `${fixture.origin}/rpa-list`,
        rowSelector: "#rpa-jobs tbody tr",
        columnSelector: ".title",
        targetText: "Quarterly report",
        openSelector: "a.detail-link",
        downloadSelector: "#download-artifact",
        extractSelector: "#detail-metadata",
        extractMode: "auto",
        outputPath: toToolPath(rpaOutputPath),
      },
    });
    const rpaRun = parseMaybeJson(rpaRaw);
    for (const k of ["listTabId", "detailTabId", "activeTabId"]) {
      if (Number.isFinite(rpaRun?.outputs?.[k])) extraTabIds.add(rpaRun.outputs[k]);
    }
    assert(rpaRun?.status === "completed", `rpa_run did not complete: ${JSON.stringify(rpaRun)}`);
    assert(rpaRun?.backend === "native", `rpa_run did not preserve native backend metadata: ${JSON.stringify(rpaRun)}`);
    assert(typeof rpaRun?.lockId === "string" && rpaRun.lockId, `rpa_run did not record a foreground lockId: ${JSON.stringify(rpaRun)}`);
    assert(typeof rpaRun?.profileId === "string" && rpaRun.profileId, `rpa_run did not capture the foreground profileId: ${JSON.stringify(rpaRun)}`);
    assert(Number.isFinite(rpaRun?.outputs?.detailTabId), `rpa_run did not capture detailTabId: ${JSON.stringify(rpaRun)}`);
    assert(
      Array.isArray(rpaRun?.artifacts) && rpaRun.artifacts.some((artifact) => artifact.kind === "download"),
      `rpa_run did not persist download artifacts: ${JSON.stringify(rpaRun)}`
    );
    assert(
      hasExpectedArtifactPath(rpaRun?.outputs?.savedOutput?.path, rpaOutputPath, toToolPath(rpaOutputPath)) && existsSync(rpaOutputPath),
      `rpa_run did not save the final output file: ${JSON.stringify(rpaRun)}`
    );
    const rpaOutput = readJsonFile(rpaOutputPath);
    assert(
      String(rpaOutput?.extract?.items?.[0]?.text || rpaOutput?.extract?.cards?.[0]?.text || "").includes("Finance"),
      `rpa_run saved output did not contain extracted detail data: ${JSON.stringify(rpaOutput)}`
    );
    const listedRunsRaw = await executeTool("rpa_runs_list", {});
    const listedRuns = parseMaybeJson(listedRunsRaw);
    assert(Array.isArray(listedRuns?.runs) && listedRuns.runs.some((entry) => entry.runId === rpaRunId), `rpa_runs_list did not include the saved run: ${JSON.stringify(listedRuns)}`);
    const fetchedRunRaw = await executeTool("rpa_run_get", { runId: rpaRunId });
    const fetchedRun = parseMaybeJson(fetchedRunRaw);
    assert(fetchedRun?.runId === rpaRunId, `rpa_run_get did not return the expected run: ${JSON.stringify(fetchedRun)}`);
    const postRpaStatus = parseMaybeJson(await executeTool("browser_status", {}));
    assert(postRpaStatus?.rpaReady === true, `browser_status did not report native RPA readiness: ${JSON.stringify(postRpaStatus)}`);
    assert(postRpaStatus?.rpaLock == null, `Completed rpa_run should release the foreground lock: ${JSON.stringify(postRpaStatus)}`);
    const templatesRaw = await executeTool("rpa_templates_list", {});
    const templates = parseMaybeJson(templatesRaw);
    assert(
      Array.isArray(templates) && templates.some((entry) => entry.name === "business_list_detail_download_and_extract"),
      `rpa_templates_list did not expose the built-in workflow templates: ${JSON.stringify(templates)}`
    );
    assert(
      templates.every((entry) => entry.source === "builtin" || entry.source === "custom"),
      `rpa_templates_list entries should have a source field: ${JSON.stringify(templates.map((t) => t.source))}`
    );

    // --- Custom templates test ---
    const customTemplatesDir = selfTestTemplatesDir;
    mkdirSync(customTemplatesDir, { recursive: true });
    const customTemplatePath = join(customTemplatesDir, "self-test-custom.json");
    writeFileSync(
      customTemplatePath,
      JSON.stringify({
        name: "self_test_custom_template",
        title: "Self-Test Custom Template",
        description: "Custom template for self-test validation.",
        inputs: [{ name: "suffix", description: "Suffix", required: true }],
        inputSchema: { required: ["suffix"], properties: { suffix: { type: "string" } } },
        workflow: {
          name: "Self-Test Custom",
          actions: [{ type: "transform", operation: "set", value: "{{run.outputs.parentValue}}-{{input.suffix}}", outputKey: "childValue" }],
        },
      }),
      "utf-8"
    );
    try {
      const customListRaw = await executeTool("rpa_templates_list", {});
      const customList = parseMaybeJson(customListRaw);
      assert(
        Array.isArray(customList) && customList.some((e) => e.name === "self_test_custom_template" && e.source === "custom"),
        `Custom template not found in rpa_templates_list after writing JSON file: ${JSON.stringify(customList.map((t) => ({ name: t.name, source: t.source })))}`
      );

      const customRunRaw = await executeTool("rpa_run", {
        workflow: {
          name: "Parent call_workflow custom template",
          actions: [
            { type: "transform", operation: "set", value: "from-parent", outputKey: "parentValue" },
            { type: "call_workflow", workflow: "self_test_custom_template", input: { suffix: "child" } },
          ],
        },
        backend: "native",
      });
      const customRun = parseMaybeJson(customRunRaw);
      assert(customRun?.outputs?.childValue === "from-parent-child", `Named call_workflow template did not preserve runtime placeholders: ${JSON.stringify(customRun?.outputs)}`);

      let customTemplateInputError = "";
      try {
        await executeTool("rpa_run", {
          workflow: {
            name: "Parent invalid call_workflow custom template",
            actions: [
              { type: "call_workflow", workflow: "self_test_custom_template", input: {} },
            ],
          },
          backend: "native",
        });
      } catch (error) {
        customTemplateInputError = error instanceof Error ? error.message : String(error);
      }
      assert(customTemplateInputError.includes("requires input.suffix"), `Named call_workflow template did not validate required inputs: ${customTemplateInputError}`);
    } finally {
      try { unlinkSync(customTemplatePath); } catch (_) {}
    }
    log("  Custom templates from filesystem passed");

    // --- Input schema validation test ---
    let schemaValidationError = "";
    try {
      await executeTool("rpa_run", {
        workflow: {
          name: "Schema validation test",
          inputSchema: {
            required: ["targetUrl", "count"],
            properties: {
              targetUrl: { type: "string" },
              count: { type: "number" },
            },
          },
          actions: [{ type: "navigate", url: "{{input.targetUrl}}" }],
        },
        input: { targetUrl: "https://example.com" },
        backend: "native",
      });
    } catch (error) {
      schemaValidationError = error instanceof Error ? error.message : String(error);
    }
    assert(
      schemaValidationError.includes("requires input fields") && schemaValidationError.includes("count"),
      `Input schema validation did not reject missing required field: ${schemaValidationError}`
    );
    let schemaTypeError = "";
    try {
      await executeTool("rpa_run", {
        workflow: {
          name: "Schema type test",
          inputSchema: {
            required: ["name"],
            properties: {
              name: { type: "string" },
              count: { type: "number" },
            },
          },
          actions: [{ type: "navigate", url: "{{input.name}}" }],
        },
        input: { name: "ok", count: "not-a-number" },
        backend: "native",
      });
    } catch (error) {
      schemaTypeError = error instanceof Error ? error.message : String(error);
    }
    assert(
      schemaTypeError.includes("must be of type") && schemaTypeError.includes("count"),
      `Input schema validation did not reject type mismatch: ${schemaTypeError}`
    );
    log("  Input schema validation passed");

    // --- continueOnError test ---
    const continueOnErrorRaw = await executeTool("rpa_run", {
      workflow: {
        name: "continueOnError test",
        actions: [
          { type: "navigate", url: `${fixture.origin}/rpa-list`, tabId },
          { type: "click", selector: "#nonexistent-element-for-self-test", continueOnError: true, retryPolicy: { attempts: 1, waitMs: 100 } },
          { type: "evaluate", expression: "document.title", tabId },
        ],
      },
      backend: "native",
    });
    const continueOnErrorResult = parseMaybeJson(continueOnErrorRaw);
    assert(
      continueOnErrorResult?.status === "completed_with_errors",
      `continueOnError workflow should finish as completed_with_errors, got: ${continueOnErrorResult?.status}`
    );
    assert(
      continueOnErrorResult?.outputs?.continuedErrorCount === 1,
      `continueOnError should record 1 continued error, got: ${continueOnErrorResult?.outputs?.continuedErrorCount}`
    );
    const failedStep = Array.isArray(continueOnErrorResult?.stepArtifacts)
      ? continueOnErrorResult.stepArtifacts.find((s) => s?.continuedAfterError === true)
      : null;
    assert(failedStep != null, `continueOnError should mark the failed step with continuedAfterError=true`);
    const completedActions = (continueOnErrorResult?.actions || []).filter((a) => a?.status === "completed");
    assert(
      completedActions.length >= 2,
      `continueOnError workflow should have at least 2 completed actions (navigate + evaluate), got: ${completedActions.length}`
    );
    log("  continueOnError passed");

    // --- if/else conditional test ---
    const ifElseRaw = await executeTool("rpa_run", {
      workflow: {
        name: "if/else test",
        actions: [
          { type: "transform", operation: "set", value: 42, outputKey: "theAnswer" },
          { type: "if", condition: "{{run.outputs.theAnswer}}" },
          { type: "transform", operation: "set", value: "true-branch", outputKey: "branchResult" },
          { type: "else" },
          { type: "transform", operation: "set", value: "false-branch", outputKey: "branchResult" },
          { type: "end_if" },
          { type: "if", condition: "{{run.outputs.nonexistent}}" },
          { type: "transform", operation: "set", value: "should-not-run", outputKey: "falseBranch" },
          { type: "else" },
          { type: "transform", operation: "set", value: "else-ran", outputKey: "falseBranch" },
          { type: "end_if" },
        ],
      },
      backend: "native",
    });
    const ifElseResult = parseMaybeJson(ifElseRaw);
    assert(
      ifElseResult?.status === "completed",
      `if/else workflow should complete, got: ${ifElseResult?.status}`
    );
    assert(
      ifElseResult?.outputs?.branchResult === "true-branch",
      `if/else true condition should take true branch, got: ${ifElseResult?.outputs?.branchResult}`
    );
    assert(
      ifElseResult?.outputs?.falseBranch === "else-ran",
      `if/else false condition should take else branch, got: ${ifElseResult?.outputs?.falseBranch}`
    );
    log("  if/else conditional passed");

    const resumeSkipRunId = `self-test-rpa-resume-skip-${Date.now()}`;
    const resumeSkipPartialRaw = await executeTool("rpa_run", {
      runId: resumeSkipRunId,
      workflow: {
        name: "resume skip test",
        actions: [
          { type: "transform", operation: "set", value: false, outputKey: "flag" },
          { type: "if", condition: "{{run.outputs.flag}}" },
          { type: "transform", operation: "set", value: "should-not-run", outputKey: "skippedTrueBranch" },
          { type: "else" },
          { type: "transform", operation: "set", value: "else-ran", outputKey: "selectedBranch" },
          { type: "pause", message: "pause after else branch" },
          { type: "end_if" },
          { type: "transform", operation: "set", value: "after-resume", outputKey: "tailValue" },
        ],
      },
      backend: "native",
    });
    const resumeSkipPartial = parseMaybeJson(resumeSkipPartialRaw);
    assert(resumeSkipPartial?.status === "needs_input", `resume skip test should pause in the else branch: ${JSON.stringify(resumeSkipPartial)}`);
    const resumeSkipFinalRaw = await executeTool("rpa_run", { runId: resumeSkipRunId, resume: true, backend: "native" });
    const resumeSkipFinal = parseMaybeJson(resumeSkipFinalRaw);
    assert(resumeSkipFinal?.outputs?.selectedBranch === "else-ran", `resume skip test should preserve else branch output: ${JSON.stringify(resumeSkipFinal?.outputs)}`);
    assert(resumeSkipFinal?.outputs?.skippedTrueBranch === undefined, `resume skip test should not replay skipped true branch after resume: ${JSON.stringify(resumeSkipFinal?.outputs)}`);
    const resumeSkipEvents = readFileSync(toLocalReadablePath(resumeSkipFinal.eventLogPath), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const resumeSkipEventTypes = resumeSkipEvents.map((entry) => entry.type);
    assert(resumeSkipEventTypes.includes("action_skipped"), `resume skip test should emit action_skipped events: ${JSON.stringify(resumeSkipEvents)}`);
    assert(resumeSkipEventTypes.includes("run_needs_input"), `pause/resume test should emit run_needs_input event: ${JSON.stringify(resumeSkipEvents)}`);
    log("  resume skip state passed");

    // --- for_each loop test ---
    const forEachRaw = await executeTool("rpa_run", {
      workflow: {
        name: "for_each test",
        actions: [
          { type: "transform", operation: "set", value: ["alpha", "beta", "gamma"], outputKey: "items" },
          { type: "transform", operation: "set", value: [], outputKey: "collected" },
          { type: "for_each", items: "{{run.outputs.items}}", as: "currentItem" },
          { type: "transform", operation: "append", source: "{{run.outputs.collected}}", value: "{{currentItem}}", outputKey: "collected" },
          { type: "end_for_each" },
          { type: "transform", operation: "count", source: "{{run.outputs.collected}}", outputKey: "total" },
        ],
      },
      backend: "native",
    });
    const forEachResult = parseMaybeJson(forEachRaw);
    assert(
      forEachResult?.status === "completed",
      `for_each workflow should complete, got: ${forEachResult?.status}`
    );
    assert(
      forEachResult?.outputs?.total === 3,
      `for_each should iterate 3 times, got total: ${forEachResult?.outputs?.total}`
    );
    const collected = forEachResult?.outputs?.collected;
    assert(
      Array.isArray(collected) && collected.length === 3 && collected[0] === "alpha" && collected[2] === "gamma",
      `for_each should collect all items in order: ${JSON.stringify(collected)}`
    );
    log("  for_each loop passed");

    // --- transform operations test ---
    const transformRaw = await executeTool("rpa_run", {
      workflow: {
        name: "transform test",
        actions: [
          { type: "transform", operation: "set", value: [3, 1, 4, 1, 5, 9], outputKey: "nums" },
          { type: "transform", operation: "unique", source: "{{run.outputs.nums}}", outputKey: "uniq" },
          { type: "transform", operation: "sort", source: "{{run.outputs.uniq}}", outputKey: "sorted" },
          { type: "transform", operation: "filter", source: "{{run.outputs.sorted}}", field: null, outputKey: "filtered" },
          { type: "transform", operation: "count", source: "{{run.outputs.uniq}}", outputKey: "uniqCount" },
          { type: "transform", operation: "join", source: "{{run.outputs.sorted}}", separator: "-", outputKey: "joined" },
          { type: "transform", operation: "set", value: { a: 1, b: 2, c: 3 }, outputKey: "obj" },
          { type: "transform", operation: "pick", source: "{{run.outputs.obj}}", fields: ["a", "c"], outputKey: "picked" },
        ],
      },
      backend: "native",
    });
    const transformResult = parseMaybeJson(transformRaw);
    assert(
      transformResult?.status === "completed",
      `transform workflow should complete, got: ${transformResult?.status}`
    );
    assert(
      transformResult?.outputs?.uniqCount === 5,
      `unique [3,1,4,1,5,9] should have 5 items, got: ${transformResult?.outputs?.uniqCount}`
    );
    assert(
      transformResult?.outputs?.joined === "1-3-4-5-9",
      `sorted unique should join as "1-3-4-5-9", got: ${transformResult?.outputs?.joined}`
    );
    const picked = transformResult?.outputs?.picked;
    assert(
      picked && picked.a === 1 && picked.c === 3 && picked.b === undefined,
      `pick should select only a and c: ${JSON.stringify(picked)}`
    );
    log("  transform operations passed");

    // --- Structural validation: unbalanced if should fail ---
    let unbalancedIfError = "";
    try {
      await executeTool("rpa_run", {
        workflow: {
          name: "Unbalanced if",
          actions: [
            { type: "if", condition: "true" },
            { type: "navigate", url: "https://example.com" },
          ],
        },
        backend: "native",
      });
    } catch (error) {
      unbalancedIfError = error instanceof Error ? error.message : String(error);
    }
    assert(
      unbalancedIfError.includes("no closing") || unbalancedIfError.includes("end_if"),
      `Unbalanced if should fail validation: ${unbalancedIfError}`
    );
    log("  Control-flow structural validation passed");

    // --- call_workflow: inline expansion of sub-workflows ---
    const callWorkflowRunRaw = await executeTool("rpa_run", {
      runId: `self-test-rpa-call-wf-${Date.now()}`,
      workflow: {
        name: "Parent workflow",
        actions: [
          { type: "transform", operation: "set", outputKey: "parentData", value: "from-parent" },
          {
            type: "call_workflow",
            label: "sub",
            workflow: {
              name: "Child workflow",
              actions: [
                { type: "transform", operation: "set", outputKey: "childData", value: "from-child" },
              ],
            },
          },
          { type: "transform", operation: "set", outputKey: "afterCall", value: "back-in-parent" },
        ],
      },
      backend: "native",
    });
    const callWorkflowRun = parseMaybeJson(callWorkflowRunRaw);
    assert(callWorkflowRun?.status === "completed", `call_workflow run did not complete: ${callWorkflowRun?.status}`);
    assert(callWorkflowRun?.outputs?.parentData === "from-parent", `call_workflow: parentData not set: ${JSON.stringify(callWorkflowRun?.outputs)}`);
    assert(callWorkflowRun?.outputs?.childData === "from-child", `call_workflow: childData not set: ${JSON.stringify(callWorkflowRun?.outputs)}`);
    assert(callWorkflowRun?.outputs?.afterCall === "back-in-parent", `call_workflow: afterCall not set: ${JSON.stringify(callWorkflowRun?.outputs)}`);
    // The expanded run should have 3 actions (transform + child's transform + transform), not 3 original ones
    assert(callWorkflowRun?.workflow?.actions?.length === 3, `call_workflow: expected 3 expanded actions, got ${callWorkflowRun?.workflow?.actions?.length}`);
    assert(callWorkflowRun?.workflow?.actions?.every((a) => a.type === "transform"), `call_workflow: all expanded actions should be transform`);
    log("  call_workflow inline expansion passed");

    // --- call_workflow with recursion depth limit ---
    let recursionError = "";
    try {
      const recursiveWorkflow = {
        name: "Recursive",
        actions: [
          { type: "call_workflow", workflow: { name: "Self", actions: [{ type: "call_workflow", workflow: { name: "Deep", actions: [{ type: "call_workflow", workflow: { name: "Deeper", actions: [{ type: "call_workflow", workflow: { name: "Deepest", actions: [{ type: "call_workflow", workflow: { name: "TooDeep", actions: [{ type: "call_workflow", workflow: { name: "Way", actions: [{ type: "call_workflow", workflow: { name: "Too", actions: [{ type: "call_workflow", workflow: { name: "Many", actions: [{ type: "call_workflow", workflow: { name: "Levels", actions: [{ type: "call_workflow", workflow: { name: "Boom", actions: [{ type: "call_workflow", workflow: { name: "Final", actions: [{ type: "transform", operation: "set", outputKey: "x", value: 1 }] } }] } }] } }] } }] } }] } }] } }] } }] } }] } }] } }],
      };
      await executeTool("rpa_run", { workflow: recursiveWorkflow, backend: "native" });
    } catch (error) {
      recursionError = error instanceof Error ? error.message : String(error);
    }
    assert(
      recursionError.includes("recursion depth"),
      `call_workflow did not enforce recursion limit: ${recursionError}`
    );
    log("  call_workflow recursion depth limit passed");

    // --- pause action: human-in-the-loop ---
    const pauseRunId = `self-test-rpa-pause-hitl-${Date.now()}`;
    const pauseRunRaw = await executeTool("rpa_run", {
      runId: pauseRunId,
      workflow: {
        name: "Pause test",
        actions: [
          { type: "transform", operation: "set", outputKey: "before", value: "step1" },
          { type: "pause", message: "Please review before continuing", expectedInput: { approval: "yes or no" } },
          { type: "transform", operation: "set", outputKey: "after", value: "step3" },
        ],
      },
      backend: "native",
    });
    const pauseRun = parseMaybeJson(pauseRunRaw);
    assert(pauseRun?.status === "needs_input", `pause action did not set needs_input: ${pauseRun?.status}`);
    assert(pauseRun?.outputs?.before === "step1", `pause: step before pause did not execute`);
    assert(pauseRun?.outputs?._pauseMessage === "Please review before continuing", `pause: message not stored: ${pauseRun?.outputs?._pauseMessage}`);
    assert(pauseRun?.outputs?._expectedInput?.approval === "yes or no", `pause: expectedInput not stored`);
    assert(pauseRun?.outputs?.after === undefined, `pause: step after pause should not have executed yet`);
    // Resume after pause
    const resumePauseRaw = await executeTool("rpa_run", {
      runId: pauseRunId,
      backend: "native",
      resume: true,
    });
    const resumePause = parseMaybeJson(resumePauseRaw);
    assert(resumePause?.status === "completed", `resumed pause run did not complete: ${resumePause?.status}`);
    assert(resumePause?.outputs?.after === "step3", `resumed pause run did not execute remaining steps: ${JSON.stringify(resumePause?.outputs)}`);
    log("  pause (human-in-the-loop) passed");

    // --- set_file_input action test ---
    const uploadFilePath = join(selfTestArtifactsDir, "self-test-upload.txt");
    writeFileSync(uploadFilePath, "upload-ok\n", "utf8");
    const uploadTabRaw = await executeTool("browser_open_tab", {
      url: `${fixture.origin}/rpa-list`,
      active: true,
    });
    const uploadTab = parseMaybeJson(uploadTabRaw);
    const uploadTabId = Number(uploadTab?.tabId || uploadTab?.id);
    assert(Number.isFinite(uploadTabId), `set_file_input test did not get tabId: ${JSON.stringify(uploadTab)}`);
    extraTabIds.add(uploadTabId);
    await executeTool("browser_evaluate", {
      tabId: uploadTabId,
      expression: `(() => {
        if (!document.querySelector("#upload-self-test")) {
          const input = document.createElement("input");
          input.type = "file";
          input.id = "upload-self-test";
          document.body.appendChild(input);
        }
        return document.querySelector("#upload-self-test")?.id || null;
      })()`,
    });
    const uploadRunRaw = await executeTool("rpa_run", {
      workflow: {
        name: "set_file_input test",
        actions: [
          { type: "set_file_input", tabId: uploadTabId, selector: "#upload-self-test", filePath: toToolPath(uploadFilePath) },
          { type: "evaluate", tabId: uploadTabId, expression: "(() => { const input = document.querySelector(\"#upload-self-test\"); return input && input.files && input.files[0] ? input.files[0].name : null; })()", outputKey: "uploadedName" },
        ],
      },
      backend: "native",
    });
    const uploadRun = parseMaybeJson(uploadRunRaw);
    assert(uploadRun?.status === "completed", `set_file_input workflow did not complete: ${uploadRun?.status}`);
    assert(uploadRun?.outputs?.uploadedName === "self-test-upload.txt", `set_file_input did not populate file input: ${JSON.stringify(uploadRun?.outputs)}`);
    const uploadTabStillOpen = parseMaybeJson(await executeTool("browser_query", { tabId: uploadTabId, selector: "#upload-self-test", mode: "attribute", attribute: "id" }));
    assert((uploadTabStillOpen?.value || uploadTabStillOpen) === "upload-self-test", `set_file_input run should not close an existing tab: ${JSON.stringify(uploadTabStillOpen)}`);
    log("  set_file_input passed");

    // --- batch execution test ---
    const batchRaw = await executeTool("rpa_run", {
      runId: `self-test-rpa-batch-${Date.now()}`,
      workflow: {
        name: "batch test",
        inputSchema: {
          required: ["name"],
          properties: {
            name: { type: "string" },
            count: { type: "number" },
          },
        },
        actions: [
          { type: "transform", operation: "set", value: "{{input.name}}", outputKey: "name" },
          { type: "transform", operation: "set", value: "{{input.count}}", outputKey: "count" },
        ],
      },
      inputs: [
        { name: "alpha", count: 1 },
        { name: "beta", count: 2 },
      ],
      backend: "native",
    });
    const batchResult = parseMaybeJson(batchRaw);
    assert(batchResult?.batch === true, `rpa_run batch mode did not identify itself as a batch: ${JSON.stringify(batchResult)}`);
    assert(batchResult?.status === "completed", `rpa_run batch should complete, got: ${batchResult?.status}`);
    assert(batchResult?.totalRuns === 2, `rpa_run batch should report 2 runs, got: ${batchResult?.totalRuns}`);
    assert(Array.isArray(batchResult?.runs) && batchResult.runs.length === 2, `rpa_run batch should return 2 child runs: ${JSON.stringify(batchResult)}`);
    assert(batchResult?.runs?.[0]?.outputs?.name === "alpha" && batchResult?.runs?.[1]?.outputs?.name === "beta", `rpa_run batch did not preserve per-run outputs: ${JSON.stringify(batchResult?.runs)}`);
    log("  batch execution passed");

    const pausedBatchRaw = await executeTool("rpa_run", {
      runId: `self-test-rpa-batch-pause-${Date.now()}`,
      workflow: {
        name: "batch pause test",
        actions: [
          { type: "if", condition: "{{input.pause}}" },
          { type: "pause", message: "pause child" },
          { type: "else" },
          { type: "transform", operation: "set", value: "ok", outputKey: "result" },
          { type: "end_if" },
        ],
      },
      inputs: [{ pause: true }, { pause: false }],
      concurrency: 2,
      backend: "native",
    });
    const pausedBatch = parseMaybeJson(pausedBatchRaw);
    assert(pausedBatch?.status === "needs_input", `batch pause test should surface needs_input: ${JSON.stringify(pausedBatch)}`);
    assert(pausedBatch?.needsInputRuns === 1, `batch pause test should count one needs_input child: ${JSON.stringify(pausedBatch)}`);
    assert(pausedBatch?.runs?.some((run) => run?.status === "blocked" || run?.status === "needs_input"), `batch pause test should report blocked/paused children: ${JSON.stringify(pausedBatch?.runs)}`);
    const pausedChild = Array.isArray(pausedBatch?.runs) ? pausedBatch.runs.find((run) => run?.status === "needs_input") : null;
    assert(pausedChild?.runId, `batch pause test should expose paused child runId: ${JSON.stringify(pausedBatch?.runs)}`);
    await executeTool("rpa_run_cancel", { runId: pausedChild.runId });
    log("  batch needs_input handling passed");

    // --- parallel batch fan-out test ---
    const parallelBatchRaw = await executeTool("rpa_run", {
      runId: `self-test-rpa-parallel-${Date.now()}`,
      workflow: {
        name: "parallel batch test",
        actions: [
          { type: "transform", operation: "set", value: "{{input.name}}", outputKey: "name" },
        ],
      },
      inputs: [{ name: "one" }, { name: "two" }, { name: "three" }],
      concurrency: 2,
      dryRun: true,
      backend: "native",
    });
    const parallelBatchResult = parseMaybeJson(parallelBatchRaw);
    assert(parallelBatchResult?.batch === true, `parallel batch should return batch output: ${JSON.stringify(parallelBatchResult)}`);
    assert(parallelBatchResult?.requestedConcurrency === 2, `parallel batch should report requestedConcurrency=2: ${JSON.stringify(parallelBatchResult)}`);
    assert(parallelBatchResult?.effectiveConcurrency === 2, `parallel batch should report effectiveConcurrency=2: ${JSON.stringify(parallelBatchResult)}`);
    assert(Array.isArray(parallelBatchResult?.runs) && parallelBatchResult.runs.length === 3, `parallel batch should return 3 child runs: ${JSON.stringify(parallelBatchResult)}`);
    assert(parallelBatchResult?.runs?.every((run) => run?.dryRun === true), `parallel batch dryRun should propagate to child runs: ${JSON.stringify(parallelBatchResult?.runs)}`);
    log("  parallel batch fan-out passed");

    // --- multi-tab alias/storeTabAs test ---
    const multiTabRaw = await executeTool("rpa_run", {
      workflow: {
        name: "multi-tab test",
        actions: [
          { type: "navigate", url: `${fixture.origin}/`, storeTabAs: "home" },
          { type: "navigate", url: `${fixture.origin}/public-flow`, storeTabAs: "public" },
          { type: "evaluate", tabId: "home", expression: "document.title", outputKey: "homeTitle" },
          { type: "evaluate", tabId: "public", expression: "document.title", outputKey: "publicTitle" },
          { type: "evaluate", tabId: "active", expression: "location.pathname", outputKey: "activePath" },
        ],
      },
      backend: "native",
    });
    const multiTabResult = parseMaybeJson(multiTabRaw);
    assert(multiTabResult?.status === "completed", `multi-tab workflow should complete, got: ${multiTabResult?.status}`);
    assert(multiTabResult?.outputs?.homeTitle === "Real Browser MCP Self-Test", `multi-tab alias 'home' did not resolve correctly: ${JSON.stringify(multiTabResult?.outputs)}`);
    assert(multiTabResult?.outputs?.publicTitle === "Public Flow", `multi-tab alias 'public' did not resolve correctly: ${JSON.stringify(multiTabResult?.outputs)}`);
    assert(multiTabResult?.outputs?.activePath === "/public-flow", `multi-tab alias 'active' did not resolve correctly: ${JSON.stringify(multiTabResult?.outputs)}`);
    assert(Number.isFinite(multiTabResult?.outputs?.tabs?.home?.tabId) && Number.isFinite(multiTabResult?.outputs?.tabs?.public?.tabId), `storeTabAs did not persist named tab metadata: ${JSON.stringify(multiTabResult?.outputs?.tabs)}`);
    log("  multi-tab aliases passed");

    // --- webhook notification test ---
    const originalConfigRaw = existsSync(selfTestConfigPath) ? readFileSync(selfTestConfigPath, "utf8") : null;
    const webhookEvents = [];
    const webhookServer = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          webhookEvents.push(JSON.parse(body));
        } catch (_) {
          webhookEvents.push({ invalid: true, raw: body });
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      webhookServer.once("error", reject);
      webhookServer.listen(0, callbackBindHost, () => resolve());
    });
    const webhookAddress = webhookServer.address();
    assert(webhookAddress && typeof webhookAddress === "object", `Failed to determine webhook server address: ${JSON.stringify(webhookAddress)}`);
    const webhookUrl = `http://${callbackReachableHost}:${webhookAddress.port}/rpa-webhook`;
    try {
      const existingConfig = originalConfigRaw ? JSON.parse(originalConfigRaw) : {};
      const nextConfig = {
        ...existingConfig,
        notifications: {
          ...(existingConfig.notifications || {}),
          webhookUrl,
          timeoutMs: 5000,
        },
      };
      writeFileSync(selfTestConfigPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");

      await executeTool("rpa_run", {
        workflow: {
          name: "webhook success",
          actions: [{ type: "transform", operation: "set", value: "ok", outputKey: "result" }],
        },
        backend: "native",
      });
      await executeTool("rpa_run", {
        workflow: {
          name: "webhook failure",
          actions: [
            { type: "navigate", url: `${fixture.origin}/` },
            { type: "click", selector: "#missing-webhook-selector" },
          ],
        },
        backend: "native",
      });

      const deadline = Date.now() + 5000;
      while (webhookEvents.length < 2 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    assert(webhookEvents.length >= 2, `Expected at least 2 webhook events, got ${webhookEvents.length}`);
      const statuses = webhookEvents.map((event) => event?.status).filter(Boolean);
      assert(statuses.includes("completed"), `Webhook notifications did not include a completed event: ${JSON.stringify(webhookEvents)}`);
      assert(statuses.includes("failed"), `Webhook notifications did not include a failed event: ${JSON.stringify(webhookEvents)}`);
      log("  webhook notifications passed");
    } finally {
      if (originalConfigRaw != null) {
        writeFileSync(selfTestConfigPath, originalConfigRaw, "utf8");
      } else {
        try { unlinkSync(selfTestConfigPath); } catch (_) {}
      }
      await new Promise((resolve) => webhookServer.close(() => resolve()));
    }

    // --- dry-run preview test ---
    const dryRunRaw = await executeTool("rpa_run", {
      workflow: {
        name: "dry-run test",
        actions: [
          { type: "navigate", url: `${fixture.origin}/` },
          { type: "transform", operation: "set", value: "preview", outputKey: "value" },
        ],
      },
      dryRun: true,
      backend: "native",
    });
    const dryRunResult = parseMaybeJson(dryRunRaw);
    assert(dryRunResult?.dryRun === true, `dryRun should mark the run as dryRun: ${JSON.stringify(dryRunResult)}`);
    assert(dryRunResult?.outputs?.previewOnly === true, `dryRun should return preview-only outputs: ${JSON.stringify(dryRunResult?.outputs)}`);
    assert(dryRunResult?.eventLogPath == null, `dryRun should not expose a persisted event log path: ${JSON.stringify(dryRunResult)}`);
    assert(parseMaybeJson(await executeTool("browser_status", {}))?.rpaLock == null, `dryRun should not hold an RPA lock: ${JSON.stringify(dryRunResult)}`);
    log("  dry-run preview passed");

    // --- event log + hooks test ---
    const originalHookConfigRaw = existsSync(selfTestConfigPath) ? readFileSync(selfTestConfigPath, "utf8") : null;
    const hookEvents = [];
    const hookServer = createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        try {
          hookEvents.push(JSON.parse(body));
        } catch (_) {
          hookEvents.push({ invalid: true, raw: body });
        }
        res.writeHead(204);
        res.end();
      });
    });
    await new Promise((resolve, reject) => {
      hookServer.once("error", reject);
      hookServer.listen(0, callbackBindHost, () => resolve());
    });
    const hookAddress = hookServer.address();
    assert(hookAddress && typeof hookAddress === "object", `Failed to determine hook server address: ${JSON.stringify(hookAddress)}`);
    const hookUrl = `http://${callbackReachableHost}:${hookAddress.port}/rpa-hook`;
    try {
      const existingConfig = originalHookConfigRaw ? JSON.parse(originalHookConfigRaw) : {};
      const nextConfig = {
        ...existingConfig,
        rpa: {
          ...(existingConfig.rpa || {}),
          hooks: {
            ...((existingConfig.rpa && existingConfig.rpa.hooks) || {}),
            beforeRunUrl: hookUrl,
            afterRunUrl: hookUrl,
            beforeActionUrl: hookUrl,
            afterActionUrl: hookUrl,
            onErrorUrl: hookUrl,
            timeoutMs: 5000,
          },
        },
      };
      writeFileSync(selfTestConfigPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");

      const eventLogRunRaw = await executeTool("rpa_run", {
        workflow: {
          name: "event-log test",
          actions: [
            { type: "navigate", url: `${fixture.origin}/` },
            { type: "evaluate", expression: "document.title", outputKey: "title" },
          ],
        },
        backend: "native",
      });
      const eventLogRun = parseMaybeJson(eventLogRunRaw);
      const eventLogPath = toLocalReadablePath(eventLogRun?.eventLogPath);
      assert(typeof eventLogRun?.eventLogPath === "string" && existsSync(eventLogPath), `eventLogPath should exist: ${JSON.stringify(eventLogRun)}`);
      const eventLines = readFileSync(eventLogPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
      const eventTypes = eventLines.map((entry) => entry.type);
      assert(eventTypes.includes("run_started"), `event log should include run_started: ${JSON.stringify(eventLines)}`);
      assert(eventTypes.includes("action_started"), `event log should include action_started: ${JSON.stringify(eventLines)}`);
      assert(eventTypes.includes("action_completed"), `event log should include action_completed: ${JSON.stringify(eventLines)}`);
      assert(eventTypes.includes("run_terminal"), `event log should include run_terminal: ${JSON.stringify(eventLines)}`);

      await executeTool("rpa_run", {
        workflow: {
          name: "hook failure test",
          actions: [
            { type: "navigate", url: `${fixture.origin}/` },
            { type: "click", selector: "#missing-hook-selector" },
          ],
        },
        backend: "native",
      }).catch(() => {});

      const hookPauseRunId = `self-test-rpa-hook-pause-${Date.now()}`;
      const hookPauseRaw = await executeTool("rpa_run", {
        runId: hookPauseRunId,
        workflow: {
          name: "hook skip + pause test",
          actions: [
            { type: "transform", operation: "set", value: false, outputKey: "flag" },
            { type: "if", condition: "{{run.outputs.flag}}" },
            { type: "transform", operation: "set", value: "should-skip", outputKey: "skipped" },
            { type: "else" },
            { type: "pause", message: "wait for operator" },
            { type: "end_if" },
          ],
        },
        backend: "native",
      });
      const hookPauseRun = parseMaybeJson(hookPauseRaw);
      assert(hookPauseRun?.status === "needs_input", `hook skip + pause test should stop in needs_input: ${JSON.stringify(hookPauseRun)}`);

      const hookDeadline = Date.now() + 5000;
      while (hookEvents.filter((event) => event?.runId === hookPauseRunId).length < 4 && Date.now() < hookDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await executeTool("rpa_run_cancel", { runId: hookPauseRunId });

      while (hookEvents.length < 8 && Date.now() < hookDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const hookNames = hookEvents.map((event) => event?.hook).filter(Boolean);
      assert(hookNames.includes("before_run"), `hooks should include before_run: ${JSON.stringify(hookEvents)}`);
      assert(hookNames.includes("after_run"), `hooks should include after_run: ${JSON.stringify(hookEvents)}`);
      assert(hookNames.includes("before_action"), `hooks should include before_action: ${JSON.stringify(hookEvents)}`);
      assert(hookNames.includes("after_action"), `hooks should include after_action: ${JSON.stringify(hookEvents)}`);
      assert(hookNames.includes("on_error"), `hooks should include on_error: ${JSON.stringify(hookEvents)}`);
      const hookPauseEvents = hookEvents.filter((event) => event?.runId === hookPauseRunId);
      assert(hookPauseEvents.some((event) => event?.event === "rpa_run.action_skipped"), `hooks should include action_skipped callback payloads: ${JSON.stringify(hookPauseEvents)}`);
      assert(hookPauseEvents.some((event) => event?.event === "rpa_run.needs_input"), `hooks should include needs_input after_run payloads: ${JSON.stringify(hookPauseEvents)}`);
      log("  event logging + hooks passed");
    } finally {
      if (originalHookConfigRaw != null) {
        writeFileSync(selfTestConfigPath, originalHookConfigRaw, "utf8");
      } else {
        try { unlinkSync(selfTestConfigPath); } catch (_) {}
      }
      await new Promise((resolve) => hookServer.close(() => resolve()));
    }

    // --- scheduled execution test ---
    const scheduledStartedAt = Date.now();
    const scheduledRaw = await executeTool("rpa_run", {
      workflow: {
        name: "scheduled test",
        actions: [{ type: "transform", operation: "set", value: "scheduled", outputKey: "result" }],
      },
      delayMs: 300,
      backend: "native",
    });
    const scheduledElapsed = Date.now() - scheduledStartedAt;
    const scheduledResult = parseMaybeJson(scheduledRaw);
    assert(scheduledResult?.status === "completed", `scheduled run should complete: ${JSON.stringify(scheduledResult)}`);
    assert(scheduledResult?.outputs?.result === "scheduled", `scheduled run should execute after delay: ${JSON.stringify(scheduledResult?.outputs)}`);
    assert(typeof scheduledResult?.scheduledAt === "string", `scheduled run should record scheduledAt: ${JSON.stringify(scheduledResult)}`);
    assert(scheduledElapsed >= 250, `scheduled run should wait before execution, elapsed=${scheduledElapsed}`);
    log("  scheduled execution passed");

    // --- dashboard test ---
    const dashboardRaw = await executeTool("rpa_dashboard", { limit: 10 });
    const dashboard = parseMaybeJson(dashboardRaw);
    assert(typeof dashboard?.totalRuns === "number" && dashboard.totalRuns >= 1, `dashboard should report totalRuns: ${JSON.stringify(dashboard)}`);
    assert(Array.isArray(dashboard?.recentRuns) && dashboard.recentRuns.length >= 1, `dashboard should include recentRuns: ${JSON.stringify(dashboard)}`);
    assert(Array.isArray(dashboard?.workflows) && dashboard.workflows.length >= 1, `dashboard should include workflow aggregates: ${JSON.stringify(dashboard)}`);
    assert(dashboard?.statusCounts && typeof dashboard.statusCounts === "object", `dashboard should include statusCounts: ${JSON.stringify(dashboard)}`);
    assert(dashboard.recentRuns.some((run) => run?.runId === scheduledResult?.runId), `dashboard should include the scheduled test run: ${JSON.stringify(dashboard?.recentRuns)}`);
    log("  dashboard summary passed");

    let invalidActionError = "";
    try {
      await executeTool("rpa_run", {
        workflow: {
          name: "Invalid RPA action",
          actions: [{ type: "typo_action" }],
        },
        backend: "native",
      });
    } catch (error) {
      invalidActionError = error instanceof Error ? error.message : String(error);
    }
    assert(
      invalidActionError.includes("Unsupported RPA action type"),
      `rpa_run did not reject invalid action types before execution: ${invalidActionError}`
    );
    let missingTemplateInputError = "";
    try {
      await executeTool("rpa_run", {
        workflow: "business_list_detail_download_and_extract",
        backend: "native",
        input: {
          entryUrl: `${fixture.origin}/rpa-list`,
          rowSelector: "#rpa-jobs tbody tr",
          targetText: "Quarterly report",
          openSelector: "a.detail-link",
          downloadSelector: "#download-artifact",
          extractSelector: "#detail-metadata",
        },
      });
    } catch (error) {
      missingTemplateInputError = error instanceof Error ? error.message : String(error);
    }
    assert(
      missingTemplateInputError.includes("requires input.outputPath"),
      `rpa_run did not reject missing built-in template inputs: ${missingTemplateInputError}`
    );
    let resumeWorkflowMismatchError = "";
    try {
      await executeTool("rpa_run", {
        runId: rpaRunId,
        workflow: {
          name: "Changed workflow",
          actions: [
            { type: "open_list", url: `${fixture.origin}/rpa-list` },
            { type: "save_output", format: "json", path: toToolPath(join(selfTestArtifactsDir, "self-test-rpa-resume.json")), value: { ok: true } },
          ],
        },
        backend: "native",
        resume: true,
      });
    } catch (error) {
      resumeWorkflowMismatchError = error instanceof Error ? error.message : String(error);
    }
    assert(
      resumeWorkflowMismatchError.includes("Cannot change workflow when resume=true"),
      `rpa_run resume allowed a workflow change: ${resumeWorkflowMismatchError}`
    );
    const pausedRunId = `self-test-rpa-pause-${Date.now()}`;
    const pausedRunRaw = await executeTool("rpa_run", {
      runId: pausedRunId,
      workflow: {
        name: "Pause and resume",
        actions: [
          { type: "open_list", url: `${fixture.origin}/rpa-list`, active: true },
          { type: "save_output", format: "json", path: toToolPath(join(selfTestArtifactsDir, "self-test-rpa-pause.json")), value: { resumed: true } },
        ],
      },
      backend: "native",
      maxSteps: 1,
    });
    const pausedRun = parseMaybeJson(pausedRunRaw);
    assert(pausedRun?.status === "needs_input", `rpa_run did not pause at the max step budget: ${JSON.stringify(pausedRun)}`);
    const lockedStatus = parseMaybeJson(await executeTool("browser_status", {}));
    assert(lockedStatus?.rpaLock?.runId === pausedRunId, `browser_status did not expose the active RPA lock: ${JSON.stringify(lockedStatus)}`);
    let lockConflictError = "";
    try {
      await executeTool("rpa_run", {
        runId: `self-test-rpa-lock-${Date.now()}`,
        workflow: {
          name: "Conflicting run",
          actions: [{ type: "open_list", url: `${fixture.origin}/rpa-list`, active: true }],
        },
        backend: "native",
      });
    } catch (error) {
      lockConflictError = error instanceof Error ? error.message : String(error);
    }
    assert(lockConflictError.includes("already locked by RPA run"), `rpa_run did not reject a conflicting foreground lock: ${lockConflictError}`);
    const resumedRunRaw = await executeTool("rpa_run", {
      runId: pausedRunId,
      backend: "native",
      resume: true,
    });
    const resumedRun = parseMaybeJson(resumedRunRaw);
    for (const k of ["listTabId", "detailTabId", "activeTabId"]) {
      if (Number.isFinite(resumedRun?.outputs?.[k])) extraTabIds.add(resumedRun.outputs[k]);
    }
    assert(resumedRun?.status === "completed", `Paused rpa_run did not resume to completion: ${JSON.stringify(resumedRun)}`);
    assert(parseMaybeJson(await executeTool("browser_status", {}))?.rpaLock == null, "Resumed rpa_run did not release the foreground lock");
    const loginRunRaw = await executeTool("rpa_run", {
      runId: `self-test-rpa-login-${Date.now()}`,
      workflow: {
        name: "Login required",
        actions: [{ type: "open_list", url: `${fixture.origin}/sign_in`, active: true }],
      },
      backend: "native",
    });
    const loginRun = parseMaybeJson(loginRunRaw);
    for (const k of ["listTabId", "detailTabId", "activeTabId"]) {
      if (Number.isFinite(loginRun?.outputs?.[k])) extraTabIds.add(loginRun.outputs[k]);
    }
    assert(loginRun?.status === "login_required", `rpa_run did not fail fast on a login redirect: ${JSON.stringify(loginRun)}`);
    assert(loginRun?.failureKind === "login_required", `rpa_run did not classify login redirects: ${JSON.stringify(loginRun)}`);
    const cancelledRunId = `self-test-rpa-cancel-${Date.now()}`;
    await executeTool("rpa_run", {
      runId: cancelledRunId,
      workflow: {
        name: "Cancelable run",
        actions: [
          { type: "save_output", format: "json", path: toToolPath(join(selfTestArtifactsDir, "self-test-rpa-cancel.json")), value: { ok: true } },
          { type: "mark_complete", selector: "#missing-selector", tabId },
        ],
      },
      backend: "native",
      maxSteps: 1,
    });
    const cancelRaw = await executeTool("rpa_run_cancel", { runId: cancelledRunId });
    const cancelled = parseMaybeJson(cancelRaw);
    assert(["cancelled", "cancel_requested"].includes(String(cancelled?.status || "")), `rpa_run_cancel did not change the run state: ${JSON.stringify(cancelled)}`);
    assert(parseMaybeJson(await executeTool("browser_status", {}))?.rpaLock == null, "rpa_run_cancel did not release the foreground lock");
    log("  RPA workflow layer passed");

    const agentTaskId = `self-test-agent-${Date.now()}`;
    const agentTaskInitRaw = await executeTool("browser_task", {
      taskId: agentTaskId,
      mode: "agent",
      goal: "Inspect the extraction fixture and resume later",
      maxSteps: 1,
      memory: { seed: "agent-memory" },
    });
    const agentTaskInit = parseMaybeJson(agentTaskInitRaw);
    assert(agentTaskInit?.status === "needs_input", `Agent browser_task did not request input on initialization: ${JSON.stringify(agentTaskInit)}`);
    assert(agentTaskInit?.handoffRequired === true, `Agent browser_task did not flag handoffRequired: ${JSON.stringify(agentTaskInit)}`);
    assert(Array.isArray(agentTaskInit?.suggestedActions) && agentTaskInit.suggestedActions.length >= 1, `Agent browser_task did not suggest next actions: ${JSON.stringify(agentTaskInit)}`);
    const agentTaskPartialRaw = await executeTool("browser_task", {
      taskId: agentTaskId,
      mode: "agent",
      resume: true,
      maxSteps: 2,
      steps: [
        { tool: "browser_navigate", args: { url: `${fixture.origin}/` } },
        { tool: "browser_extract", args: { selector: "#extract-links", mode: "links", limit: 2 }, captureAs: "links" },
        { tool: "browser_query", args: { selector: "#hover-status", mode: "text" }, captureAs: "hoverStatus" },
      ],
    });
    const agentTaskPartial = parseMaybeJson(agentTaskPartialRaw);
    assert(agentTaskPartial?.status === "needs_input", `Agent browser_task did not pause at the max step budget: ${JSON.stringify(agentTaskPartial)}`);
    assert(agentTaskPartial?.handoffRequired === true, `Agent browser_task did not keep handoffRequired after the partial run: ${JSON.stringify(agentTaskPartial)}`);
    assert(Array.isArray(agentTaskPartial?.outputs?.links?.items) && agentTaskPartial.outputs.links.items.length >= 2, `Agent browser_task did not retain outputs across the partial run: ${JSON.stringify(agentTaskPartial)}`);
    assert(Array.isArray(agentTaskPartial?.checkpoints) && agentTaskPartial.checkpoints.length >= 1, `Agent browser_task did not checkpoint the partial run: ${JSON.stringify(agentTaskPartial)}`);
    const agentTaskFinalRaw = await executeTool("browser_task", {
      taskId: agentTaskId,
      mode: "agent",
      resume: true,
      maxSteps: 5,
    });
    const agentTaskFinal = parseMaybeJson(agentTaskFinalRaw);
    assert(agentTaskFinal?.status === "completed", `Agent browser_task did not complete after resume: ${JSON.stringify(agentTaskFinal)}`);
    assert(agentTaskFinal?.memory?.seed === "agent-memory", `Agent browser_task did not preserve memory across resumes: ${JSON.stringify(agentTaskFinal)}`);
    assert(String(agentTaskFinal?.outputs?.hoverStatus || "").includes("Waiting for hover"), `Agent browser_task did not finish the remaining step: ${JSON.stringify(agentTaskFinal)}`);
    log("  Workflow + agent browser task passed");

    try {
      await executeTool("browser_query", { selector: "#visible-marker", mode: "text", tabId, timeoutMs: 1000, pollMs: 100 });
    } catch {
      const reopenRaw = await executeTool("browser_open_tab", { url: `${fixture.origin}/`, active: true });
      tabId = readTabId(reopenRaw);
      assert(Number.isFinite(tabId), `Failed to reopen fixture tab after agent browser_task: ${String(reopenRaw)}`);
      extraTabIds.add(tabId);
      await executeTool("browser_wait", { ms: 500, tabId });
    }

    if (!portalOnly) {
      const visibleShot = await executeTool("browser_screenshot", { tabId });
      const visibleSize = parsePngDimensions(String(visibleShot));

      const hiResShotPath = join(selfTestArtifactsDir, "self-test-hires.png");
      removePathIfExists(hiResShotPath);
      const hiResShotRaw = await executeTool("browser_screenshot", {
        tabId,
        path: toToolPath(hiResShotPath),
        width: 1600,
        height: 1200,
        deviceScaleFactor: 2,
      });
      const hiResShot = parseMaybeJson(hiResShotRaw);
      assert(
        hasExpectedArtifactPath(hiResShot?.path, hiResShotPath, toToolPath(hiResShotPath)) && existsSync(hiResShotPath),
        `High-resolution screenshot was not written: ${JSON.stringify(hiResShot)}`
      );
      const hiResSize = parsePngFileDimensions(hiResShotPath);
      assert(hiResSize.width >= 1600, `One-shot screenshot width override did not reach the requested size: ${JSON.stringify(hiResSize)}`);
      assert(hiResSize.height >= 1200, `One-shot screenshot height override did not reach the requested size: ${JSON.stringify(hiResSize)}`);

      const fullShotPath = join(selfTestArtifactsDir, "self-test-full.png");
      removePathIfExists(fullShotPath);
      const fullShotRaw = await executeTool("browser_screenshot", { tabId, fullPage: true, path: toToolPath(fullShotPath) });
      const fullShot = parseMaybeJson(fullShotRaw);
      assert(
        hasExpectedArtifactPath(fullShot?.path, fullShotPath, toToolPath(fullShotPath)) && existsSync(fullShotPath),
        `Full-page screenshot was not written: ${JSON.stringify(fullShot)}`
      );
      const fullSize = parsePngFileDimensions(fullShotPath);
      assert(fullSize.height > visibleSize.height, "Full-page screenshot height did not exceed visible screenshot height");
      log(
        `  Screenshot checks passed (visible=${visibleSize.width}x${visibleSize.height}, ` +
          `hires=${hiResSize.width}x${hiResSize.height}, full=${fullSize.width}x${fullSize.height})`
      );

      const directRaw = await executeTool("browser_download", {
        url: `${fixture.origin}/files/direct.txt`,
        wait: true,
        downloadTimeoutMs: 10000,
      });
      const direct = parseMaybeJson(directRaw);
      assert(direct?.item?.state === "complete", "Direct URL download did not complete");
      assert(String(direct?.item?.url || "").includes("/files/direct.txt"), "Direct URL download was mis-associated");
      assert((await readDownloadText(direct.item)).includes("DIRECT DOWNLOAD"), "Direct URL download contents were wrong");
      log("  Direct URL download passed");

      const selectorRaw = await executeTool("browser_download", {
        selector: "#download-selector",
        tabId,
        wait: true,
        downloadTimeoutMs: 10000,
        timeoutMs: 3000,
        pollMs: 100,
      });
      const selectorDownload = parseMaybeJson(selectorRaw);
      assert(selectorDownload?.item?.state === "complete", `Selector-triggered download did not complete: ${JSON.stringify(selectorDownload)}`);
      assert(
        String(selectorDownload?.item?.url || "").includes("/files/selector.txt"),
        "Selector-triggered download was mis-associated"
      );
      assert(
        (await readDownloadText(selectorDownload.item)).includes("SELECTOR DOWNLOAD"),
        "Selector-triggered download contents were wrong"
      );
      log("  Selector-triggered download passed");

      const slowStartedAt = Date.now();
      const slowRaw = await executeTool("browser_download", {
        selector: "#download-slow",
        tabId,
        wait: true,
        downloadTimeoutMs: 5000,
        timeoutMs: 3000,
        pollMs: 100,
      });
      const slowElapsed = Date.now() - slowStartedAt;
      const slow = parseMaybeJson(slowRaw);
      assert(slow?.item?.state === "complete", "Slow download with wait=true did not complete");
      assert(slowElapsed >= 1000, "wait=true returned before the slow download had time to finish");
      log(`  Slow wait=true download passed (${slowElapsed}ms)`);

      const [concurrentNoise, concurrentSelector] = await Promise.all([
        executeTool("browser_download", {
          url: `${fixture.origin}/files/concurrent-b.txt`,
          wait: true,
          downloadTimeoutMs: 5000,
        }),
        executeTool("browser_download", {
          selector: "#download-concurrent-a",
          tabId,
          wait: true,
          downloadTimeoutMs: 5000,
          timeoutMs: 3000,
          pollMs: 100,
        }),
      ]);

      const downloadNoise = parseMaybeJson(concurrentNoise);
      const downloadSelectorConcurrent = parseMaybeJson(concurrentSelector);
      assert(
        String(downloadSelectorConcurrent?.item?.url || "").includes("/files/concurrent-a.txt"),
        "Selector download was attached to the wrong concurrent download"
      );
      assert(
        String(downloadNoise?.item?.url || "").includes("/files/concurrent-b.txt"),
        "Noise download did not complete with the expected URL"
      );
      assert(
        (await readDownloadText(downloadSelectorConcurrent.item)).includes("CONCURRENT A"),
        "Selector concurrent download contents were wrong"
      );
      assert((await readDownloadText(downloadNoise.item)).includes("CONCURRENT B"), "Noise concurrent download contents were wrong");
      log("  Concurrent download association passed");

      const videoPath = join(selfTestArtifactsDir, "self-test.webm");
      removePathIfExists(videoPath);
      await executeTool("browser_video_start", { tabId });
      await executeTool("browser_hover", { selector: "#hover-target", tabId, timeoutMs: 3000, pollMs: 100 });
      await executeTool("browser_wait", { ms: 1200, tabId });
      const videoRaw = await executeTool("browser_video_stop", { tabId, path: toToolPath(videoPath) });
      const video = parseMaybeJson(videoRaw);
      assert(
        hasExpectedArtifactPath(video?.path, videoPath, toToolPath(videoPath)) && existsSync(videoPath),
        `Video artifact was not written: ${JSON.stringify(video)}`
      );
      assert(statSync(videoPath).size > 0, "Video artifact was empty");
      assert(readFilePrefixHex(videoPath, 4) === "1a45dfa3", "Video artifact did not look like WebM/EBML");
      log("  Native video capture passed");
    }

    log("  Portal flow: selecting manual contact radio");
    await executeToolWithForegroundRetry("browser_click", {
      selector: "#contact-mode-2 ~ span",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    log("  Portal flow: clicking next");
    await executeToolWithForegroundRetry("browser_click", {
      selector: "#contact-next",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    log("  Portal flow: verifying manual form");
    const statusReadyRaw = await executeToolWithForegroundRetry("browser_query", {
      selector: "#portal-status",
      mode: "text",
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(
      String(parseMaybeJson(statusReadyRaw) || "").includes("Manual form ready"),
      "Custom radio + Next flow did not advance to the contact form"
    );
    log("  Portal flow: filling contact fields");
    await executeToolWithForegroundRetry("browser_type", {
      selector: "#contact-company",
      text: "Test Corp",
      clear: true,
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: "#contact-name",
      text: "Test User",
      clear: true,
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: "#contact-email",
      text: "test@example.com",
      clear: true,
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: "#contact-phone",
      text: "555-0100",
      clear: true,
      tabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    log("  Portal flow: downloading contact file");
    const contactRaw = await executeToolWithForegroundRetry("browser_download", {
      selector: "#contact-download",
      tabId,
      wait: true,
      downloadTimeoutMs: 5000,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const contactDownload = parseMaybeJson(contactRaw);
    assert(contactDownload?.item?.state === "complete", "Portal-style contact download did not complete");
    const contactText = await readDownloadText(contactDownload.item);
    if (!contactText.includes("CONTACT DOWNLOAD")) {
      throw new Error(
        `Portal-style contact download contents were wrong (url=${contactDownload?.item?.url || ""} finalUrl=${contactDownload?.item?.finalUrl || ""} filename=${contactDownload?.item?.filename || ""} text=${JSON.stringify(contactText.slice(0, 120))})`
      );
    }
    log("  Portal-style radio/button/form download passed");

    log("  Public flow: opening intermediate document gate");
    const publicFlowRaw = await executeToolWithForegroundRetry("browser_download", {
      selector: "#public-doc-link",
      tabId,
      wait: true,
      downloadTimeoutMs: 5000,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const publicFlow = parseMaybeJson(publicFlowRaw);
    assert(
      publicFlow?.outcome === "popup" || publicFlow?.outcome === "navigated" || publicFlow?.outcome === "new_tab",
      `Public flow did not return a navigation outcome: ${JSON.stringify(publicFlow)}`
    );
    const publicTabId = readTabId(publicFlow);
    assert(Number.isFinite(publicTabId), "Public flow did not return a follow-up tabId");
    await executeToolWithForegroundRetry("browser_type", {
      selector: '[id="downloadUser.companyName"]',
      text: "株式会社テスト",
      clear: true,
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: '[id="downloadUser.name"]',
      text: "テスト太郎",
      clear: true,
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: '[id="downloadUser.telephoneNum"]',
      text: "555-0100",
      clear: true,
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_type", {
      selector: '[id="downloadUser.mailAddress"]',
      text: "test@example.com",
      clear: true,
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    await executeToolWithForegroundRetry("browser_click", {
      selector: "#Next",
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    const publicStatusRaw = await executeToolWithForegroundRetry("browser_query", {
      selector: "#public-status",
      mode: "text",
      tabId: publicTabId,
      timeoutMs: 3000,
      pollMs: 100,
    });
    assert(
      String(parseMaybeJson(publicStatusRaw) || "").includes("Ready to download"),
      "Public flow form did not advance after typing"
    );
    const publicDownloadRaw = await executeToolWithForegroundRetry("browser_download", {
      selector: "#public-download",
      tabId: publicTabId,
      wait: true,
      downloadTimeoutMs: 5000,
      pollMs: 100,
    });
    const publicDownload = parseMaybeJson(publicDownloadRaw);
    assert(publicDownload?.item?.state === "complete", "Public flow final download did not complete");
    assert(
      (await readDownloadText(publicDownload.item)).includes("PUBLIC FLOW DOWNLOAD"),
      "Public flow final download contents were wrong"
    );
    await executeTool("browser_close_tab", { tabId: publicTabId }).catch(() => {});
    log("  Public flow popup/navigation/new-tab + dotted-id typing passed");

    if (status.permissions?.incognitoAccess === true) {
      const contextCreateRaw = await executeToolWithForegroundRetry("browser_context_create", {
        contextId: "self-test-incognito",
        activate: true,
      });
      const contextCreate = parseMaybeJson(contextCreateRaw);
      assert(contextCreate?.active === true, `Native isolated context did not activate: ${JSON.stringify(contextCreate)}`);
      const isolatedTabRaw = await executeToolWithForegroundRetry("browser_open_tab", {
        url: `${fixture.origin}/`,
        active: false,
      });
      const isolatedTabId = readTabId(isolatedTabRaw);
      assert(Number.isFinite(isolatedTabId), `Native isolated context did not open a tab: ${JSON.stringify(isolatedTabRaw)}`);
      await executeToolWithForegroundRetry("browser_query", {
        selector: "#drag-source",
        mode: "exists",
        tabId: isolatedTabId,
        timeoutMs: 5000,
        pollMs: 100,
      });
      await executeToolWithForegroundRetry("browser_storage_state_import", {
        tabId: isolatedTabId,
        state: {
          cookies: [],
          origins: [
            {
              origin: fixture.origin,
              localStorage: [{ name: "isolated-self-test", value: "incognito" }],
              sessionStorage: [],
            },
          ],
        },
      });
      await executeToolWithForegroundRetry("browser_cookies_set", {
        url: `${fixture.origin}/`,
        name: "isolated-self-test",
        value: "incognito",
      });
      const isolatedStorageRaw = await executeToolWithForegroundRetry("browser_storage_state_export", { tabId: isolatedTabId });
      const isolatedStorage = parseMaybeJson(isolatedStorageRaw);
      assert(
        Array.isArray(isolatedStorage?.origins?.[0]?.localStorage) &&
          isolatedStorage.origins[0].localStorage.some((entry) => entry.name === "isolated-self-test" && entry.value === "incognito"),
        `Native isolated context did not persist localStorage: ${JSON.stringify(isolatedStorage)}`
      );
      await executeToolWithForegroundRetry("browser_context_use", { contextId: "default" });
      const defaultStorageRaw = await executeToolWithForegroundRetry("browser_storage_state_export", { tabId });
      const defaultStorage = parseMaybeJson(defaultStorageRaw);
      assert(
        !Array.isArray(defaultStorage?.origins?.[0]?.localStorage) ||
          !defaultStorage.origins[0].localStorage.some((entry) => entry.name === "isolated-self-test"),
        `Native isolated context leaked localStorage into the default profile: ${JSON.stringify(defaultStorage)}`
      );
      const defaultCookiesRaw = await executeToolWithForegroundRetry("browser_cookies_get", {
        url: `${fixture.origin}/`,
        name: "isolated-self-test",
      });
      const defaultCookies = parseMaybeJson(defaultCookiesRaw);
      assert(
        Array.isArray(defaultCookies?.cookies) && defaultCookies.cookies.length === 0,
        `Native isolated context leaked cookies into the default profile: ${JSON.stringify(defaultCookies)}`
      );
      await executeToolWithForegroundRetry("browser_context_dispose", { contextId: "self-test-incognito" });
      log("  Native isolated context passed");
    } else {
      log("  Native isolated context skipped (incognito access not enabled)");
    }

    success(
      portalOnly
        ? "Self-test passed: portal-style public flows are working."
        : "Self-test passed: screenshots, downloads, and public flows are working."
    );
  } finally {
    if (Number.isFinite(tabId)) {
      await executeTool("browser_close_tab", { tabId }).catch(() => {});
    }
    for (const extraId of extraTabIds) {
      if (extraId !== tabId) {
        await executeTool("browser_close_tab", { tabId: extraId }).catch(() => {});
      }
    }
    await fixture.close();
    if (previousBackend) process.env[envName("BACKEND")] = previousBackend;
    else delete process.env[envName("BACKEND")];
    if (previousSessionId) process.env[envName("SESSION_ID")] = previousSessionId;
    else delete process.env[envName("SESSION_ID")];
  }
}

async function main() {
  const command = process.argv[2];
  const cliVersion = getCliVersion();

  ensureCliToolSession(command);
  applyBackendOverrideFromFlags();

  if (command !== "mcp" && !(command === "tool" && isToolJsonOutputEnabled())) {
    console.log(`
${color("cyan", color("bright", `${DISPLAY_NAME} v${cliVersion}`))}
${color("cyan", "Browser automation MCP server (native messaging + per-tab ownership)")}
`);
  }

  if (command === "install") {
    await install();
  } else if (command === "update") {
    await update();
  } else if (command === "tools") {
    await listTools();
  } else if (command === "tool") {
    await runToolCommand();
  } else if (command === "mcp") {
    if (!(await startDelegatedMcpProxy())) {
      const { startServer } = await import(pathToFileURL(join(PACKAGE_ROOT, "bin", "mcp-server.js")).href);
      await startServer();
      return;
    }
  } else if (command === "self-test") {
    await selfTest({ portalOnly: process.argv.includes("--portal-only") });
  } else if (command === "uninstall") {
    await uninstall();
  } else if (command === "status") {
    await status();
  } else if (command === "backend") {
    await backendPreferenceCommand();
  } else if (command === "agent-install") {
    await agentInstall();
  } else if (command === "agent-gateway") {
    await agentGateway();
  } else {
    log(`
${color("bright", "Usage:")}
  npx real-browser-mcp install
  npx real-browser-mcp update
  npx real-browser-mcp status
  npx real-browser-mcp backend [native|agent|auto]
  npx real-browser-mcp uninstall
  npx real-browser-mcp mcp
  npx real-browser-mcp tools
  npx real-browser-mcp tool <toolName> [argsJson]
  npx real-browser-mcp self-test [--portal-only]
  npx real-browser-mcp agent-install
  npx real-browser-mcp agent-gateway

${color("bright", "Options:")}
  --extension-id <id> (or REAL_BROWSER_MCP_EXTENSION_ID)
  --backend <native|agent|auto> (or REAL_BROWSER_MCP_BACKEND)
  --runtime-target <local|windows> (or REAL_BROWSER_MCP_RUNTIME_TARGET)
  --args '{"selector":"text:Inbox"}' (for tool command)
  --json (emit machine-readable JSON for tool command)
  --quiet (alias for --json on tool command)

${color("bright", "Quick Start:")}
  1. Run: npx real-browser-mcp install
  2. Run: codex mcp add real-browser-mcp -- ${MCP_WRAPPER}
  3. Restart Codex and use: browser_navigate / browser_click / browser_snapshot

 ${color("bright", "WSL:")}
  - WSL defaults to ${runtimeTargetDescription(WINDOWS_RUNTIME_TARGET)} on first install/update
  - Windows-target install/update auto-installs a portable official Node.js under your Windows profile .real-browser-mcp directory when node.exe is missing
  - Use --runtime-target local to keep everything inside WSL/Linux
  - \`tool\`, \`tools\`, and \`self-test\` reuse the selected runtime target

${color("bright", "Agent Mode (Opt-In):")}
  1. Run: npx real-browser-mcp agent-install
  2. Run: npx real-browser-mcp backend agent
  3. Optionally run: npx real-browser-mcp agent-gateway
`);
  }

  await closeDelegatedMcpClient();
  if (rl) rl.close();
  process.exit(0);
}

async function install() {
  header("Step 1: Check Platform");

  const osName = OS_NAME;
  if (osName !== "darwin" && osName !== "linux" && osName !== "win32") {
    error(`Unsupported platform: ${osName}`);
    error(`${DISPLAY_NAME} currently supports macOS, Linux, and Windows only.`);
    process.exit(1);
  }
  success(`Platform: ${osName === "darwin" ? "macOS" : osName === "win32" ? "Windows" : "Linux"}`);

  const runtime = await resolveRuntimeContext({ allowPrompt: true, persistSelection: true });
  const layout = runtime.layout;
  success(`Runtime target: ${runtimeTargetDescription(runtime.target)}`);

  const migratedLegacyRuntime = migrateLegacyBaseDirIfNeeded(layout.baseDir, layout.legacyBaseDir);
  if (migratedLegacyRuntime) {
    const fromPath = layout.legacyBaseDirWin || layout.legacyBaseDir;
    success(`Migrated legacy runtime: ${fromPath} -> ${layout.displayBaseDir}`);
  }

  header("Step 2: Copy Extension Files");

  ensureDir(layout.baseDir);
  const srcExtensionDir = join(PACKAGE_ROOT, "extension");
  syncDirRecursive(srcExtensionDir, layout.extensionDir);
  success(`Extension files copied to: ${layout.displayExtensionDir}`);

  header("Step 3: Load & Pin Extension");

  log(`
To load the extension:

1. Open ${color("cyan", "chrome://extensions")}
2. Enable ${color("bright", "Developer mode")}
3. Click ${color("bright", "Load unpacked")}
4. Select:
   ${color("cyan", layout.displayExtensionDir)}

After loading, ${color("bright", "pin the extension")}: open the Extensions menu (puzzle icon) and click the pin.
`);

  await ask(color("bright", "Press Enter when you've loaded and pinned the extension..."));

  header("Step 4: Extension ID");

  let resolved = await resolveExtensionId({ allowPrompt: false, preferConfig: false, configPath: layout.configPath });
  let extensionId = resolved.id;

  if (!extensionId) {
    log(`
We need the extension ID to register the native messaging host.

Find it at ${color("cyan", "chrome://extensions")}:
- Locate ${color("bright", EXTENSION_DISPLAY_NAME)}
- Click ${color("bright", "Details")}
- Copy the ${color("bright", "ID")}
`);

    resolved = await resolveExtensionId({ allowPrompt: true, preferConfig: false, configPath: layout.configPath });
    extensionId = resolved.id;
  } else if (resolved.source === "manifest") {
    success(`Using fixed extension ID from manifest: ${extensionId}`);
    log(`If you already loaded a different ID, rerun with --extension-id to override.`);
  } else if (resolved.source === "config") {
    success(`Using extension ID from config.json: ${extensionId}`);
  } else if (resolved.source === "override") {
    success(`Using extension ID override: ${extensionId}`);
  }

  if (!extensionId) {
    error("Extension ID is required to continue.");
    process.exit(1);
  }

  if (!/^[a-p]{32}$/i.test(extensionId)) {
    warn("That doesn't look like a Chrome extension ID (expected 32 chars a-p). Continuing anyway.");
  }

  header("Step 5: Install Local Host + Broker");

  const brokerSrc = join(PACKAGE_ROOT, "bin", "broker.cjs");
  const nativeHostSrc = join(PACKAGE_ROOT, "bin", "native-host.cjs");

  copyFileWithFallback(brokerSrc, layout.brokerDst);
  copyFileWithFallback(nativeHostSrc, layout.nativeHostDst);

  try {
    chmodSync(layout.brokerDst, 0o755);
  } catch {}
  try {
    chmodSync(layout.nativeHostDst, 0o755);
  } catch {}

  success(`Installed broker: ${layout.baseDirWin ? layout.brokerDstWin : layout.brokerDst}`);
  success(`Installed native host: ${layout.baseDirWin ? layout.nativeHostDstWin : layout.nativeHostDst}`);

  const nodePath = resolveNodePath(layout);
  if (!/node(\.exe)?$/.test(nodePath)) {
    warn(`Node not detected; using ${nodePath}. Set ${envName("NODE")} if needed.`);
  }
  const existingConfig = loadConfig(layout.configPath);
  const brokerAuthToken = ensureBrokerAuthToken(existingConfig, layout);
  const gatewayAuthToken = ensureGatewayAuthToken(existingConfig, layout);
  const shouldResetBackendPreference = getBackendPolicyVersion(existingConfig) < BACKEND_POLICY_VERSION;
  const runtimeConfigUpdate = {
    extensionId,
    installedAt: new Date().toISOString(),
    nodePath,
    backendPolicyVersion: BACKEND_POLICY_VERSION,
    ...(brokerAuthToken ? { brokerAuthToken } : {}),
    ...(gatewayAuthToken ? { gatewayAuthToken } : {}),
    ...(shouldResetBackendPreference
      ? {
          browser: {
            backend: DEFAULT_BACKEND_PREFERENCE,
          },
        }
      : {}),
  };
  saveConfig(runtimeConfigUpdate, layout.configPath);
  const runtimeConfig = {
    ...(existingConfig || {}),
    ...runtimeConfigUpdate,
    browser: {
      ...((existingConfig && existingConfig.browser) || {}),
      ...((runtimeConfigUpdate && runtimeConfigUpdate.browser) || {}),
    },
  };
  const hostPath = writeHostWrapper(nodePath, layout, runtimeConfig);
  success(`Installed host wrapper: ${layout.baseDirWin ? layout.nativeHostWrapperWin : hostPath}`);
  const mcpPath = writeMcpWrapper(nodePath, layout, runtimeConfig);
  const clientMcpPath = writeClientMcpWrapper(layout);
  if (layout.usesHostProxy) {
    success(`Installed Windows MCP wrapper: ${layout.mcpWrapperWin}`);
    success(`Installed WSL MCP proxy: ${clientMcpPath}`);
  } else {
    success(`Installed MCP wrapper: ${mcpPath}`);
  }
  if (shouldResetBackendPreference) {
    success(`Reset saved backend preference to ${DEFAULT_BACKEND_PREFERENCE} (policy v${BACKEND_POLICY_VERSION}).`);
  }

  header("Step 6: Register Native Messaging Host");

  if (layout.runtimeOsName === "win32") {
    const manifestPath = writeWindowsNativeHostManifest(extensionId, layout.nativeHostWrapperWin || hostPath, NATIVE_HOST_NAME, layout);
    const displayManifestPath = layout.baseDirWin ? nativeHostManifestPath(layout.baseDirWin) : manifestPath;
    success(`Wrote native host manifest: ${displayManifestPath}`);
    registerWindowsNativeHost(displayManifestPath, NATIVE_HOST_NAME, layout);
  } else {
    const hostDirs = getNativeHostDirs(layout.runtimeOsName);
    for (const dir of hostDirs) {
      try {
        writeNativeHostManifest(dir, extensionId, hostPath);
        success(`Wrote native host manifest: ${nativeHostManifestPath(dir)}`);
      } catch (e) {
        warn(`Could not write native host manifest to: ${dir}`);
      }
    }
  }

  removeLegacyNativeHostRegistration(layout.runtimeOsName, layout);

  header("Step 7: Register With Your MCP Client");

  const mcpArgs = getMcpLaunchArgs(nodePath, true, layout);
  const addCommand = ["codex", "mcp", "add", PACKAGE_NAME, "--", ...mcpArgs];
  const openCodeConfigPaths = getOpenCodeConfigPaths();
  const openCodeConfigPath = getPrimaryOpenCodeConfigPath();
  const openCodeConfigSnippet = JSON.stringify({
    $schema: OPENCODE_SCHEMA_URL,
    mcp: {
      [PACKAGE_NAME]: {
        type: "local",
        command: mcpArgs,
        enabled: true,
      },
    },
  }, null, 2);

  log(`
This package exposes a stdio MCP server through the stable wrapper:
  ${color("cyan", MCP_WRAPPER)}

Codex command:
  ${color("cyan", formatCommand(addCommand))}

OpenCode config:
  Add this to ${openCodeConfigPath}:
${color("cyan", openCodeConfigSnippet)}
`);

  let codexRegistered = false;
  if (hasCodexCli()) {
    if (hasCodexMcpEntry(LEGACY_PACKAGE_NAME)) {
      if (removeCodexMcpEntry(LEGACY_PACKAGE_NAME)) {
        success(`Removed legacy Codex MCP entry: ${LEGACY_PACKAGE_NAME}`);
      } else {
        warn(`Could not remove legacy Codex MCP entry: ${LEGACY_PACKAGE_NAME}`);
      }
    }

    if (hasCodexMcpEntry(PACKAGE_NAME)) {
      const replaced = ensureCodexMcpEntry(PACKAGE_NAME, mcpArgs);
      if (replaced) {
        success(`Refreshed Codex MCP server entry: ${PACKAGE_NAME}`);
        codexRegistered = true;
      } else {
        warn(`Could not refresh Codex MCP entry: ${PACKAGE_NAME}`);
      }
    } else if (await confirm(`Run \`codex mcp add ${PACKAGE_NAME}\` now?`)) {
      const result = spawnSync("codex", ["mcp", "add", PACKAGE_NAME, "--", ...mcpArgs], {
        stdio: "inherit",
      });
      if (result.status === 0) {
        success(`Registered Codex MCP server: ${PACKAGE_NAME}`);
        codexRegistered = true;
      } else {
        warn("Automatic Codex MCP registration failed.");
      }
    }
  } else {
    warn("Codex CLI not found on PATH. Register the MCP server manually after install.");
  }

  if (!codexRegistered) {
    log(`Run later: ${color("cyan", formatCommand(addCommand))}`);
  }

  if (shouldManageOpenCodeConfig(openCodeConfigPaths)) {
    warnOnMultipleOpenCodeConfigs(openCodeConfigPaths, openCodeConfigPath);
    reportOpenCodeRegistration(ensureOpenCodeMcpEntry(openCodeConfigPath, mcpArgs));
  }

  header("Step 8: Verify Extension Connection (optional)");

  const shouldCheck = !layout.usesHostProxy && await confirm("Check broker + extension connection now?");
  if (layout.usesHostProxy) {
    warn("Direct broker checks are skipped from WSL when using Windows native Chrome. Restart your MCP client and run browser_status instead.");
  } else if (shouldCheck) {
    while (true) {
      const status = await getBrokerStatus();
      if (status.ok && status.data?.hostConnected) {
        success("Broker is running and extension is connected.");
        break;
      }

      if (status.ok && !status.data?.hostConnected) {
        warn("Broker is running but extension is not connected.");
      } else {
        warn(`Could not connect to local broker (${status.error || "unknown error"}).`);
      }

      log(`
Open Chrome and:
- Verify the extension is loaded in chrome://extensions
- Click the Real Browser extension icon to connect
`);

      const retry = await confirm("Retry broker check?");
      if (!retry) break;
    }
  }

  header("Installation Complete!");

  log(`
${color("bright", "What happens now:")}
  - The extension connects to the native host automatically.
  - Your MCP client launches the MCP server, which talks to the broker.
  - The broker enforces ${color("bright", "per-tab ownership")}. First touch auto-claims.

 ${color("bright", "Try it:")}
  Restart your MCP client and run: ${color("cyan", "browser_get_tabs")}
 ${migratedLegacyRuntime ? `\n ${color("bright", "Migration note:")}\n  - Open ${color("cyan", "chrome://extensions")}\n  - Load unpacked again from ${color("cyan", layout.displayExtensionDir)}\n  - The old unpacked path (${color("cyan", (layout.legacyBaseDirWin || layout.legacyBaseDir) + (layout.runtimeOsName === "win32" ? "\\extension" : "/extension"))}) is no longer used\n` : ""}
 `);
}

async function update() {
  header("Update: Check Platform");

  const osName = OS_NAME;
  if (osName !== "darwin" && osName !== "linux" && osName !== "win32") {
    error(`Unsupported platform: ${osName}`);
    error(`${DISPLAY_NAME} currently supports macOS, Linux, and Windows only.`);
    process.exit(1);
  }
  success(`Platform: ${osName === "darwin" ? "macOS" : osName === "win32" ? "Windows" : "Linux"}`);

  const runtime = await resolveRuntimeContext({ allowPrompt: true, persistSelection: true });
  const layout = runtime.layout;
  success(`Runtime target: ${runtimeTargetDescription(runtime.target)}`);

  const migratedLegacyRuntime = migrateLegacyBaseDirIfNeeded(layout.baseDir, layout.legacyBaseDir);
  if (migratedLegacyRuntime) {
    const fromPath = layout.legacyBaseDirWin || layout.legacyBaseDir;
    success(`Migrated legacy runtime: ${fromPath} -> ${layout.displayBaseDir}`);
  }

  header("Step 1: Copy Extension Files");

  ensureDir(layout.baseDir);
  const srcExtensionDir = join(PACKAGE_ROOT, "extension");
  syncDirRecursive(srcExtensionDir, layout.extensionDir);
  success(`Extension files copied to: ${layout.displayExtensionDir}`);

  header("Step 2: Resolve Extension ID");

  let resolved = await resolveExtensionId({ allowPrompt: false, preferConfig: false, configPath: layout.configPath });
  let extensionId = resolved.id;

  if (!extensionId) {
    log(`
We need the extension ID to register the native messaging host.

Find it at ${color("cyan", "chrome://extensions")}:
- Locate ${color("bright", EXTENSION_DISPLAY_NAME)}
- Click ${color("bright", "Details")}
- Copy the ${color("bright", "ID")}
`);

    resolved = await resolveExtensionId({ allowPrompt: true, preferConfig: false, configPath: layout.configPath });
    extensionId = resolved.id;
  } else if (resolved.source === "manifest") {
    success(`Using fixed extension ID from manifest: ${extensionId}`);
  } else if (resolved.source === "config") {
    success(`Using extension ID from config.json: ${extensionId}`);
  } else if (resolved.source === "override") {
    success(`Using extension ID override: ${extensionId}`);
  }

  if (!extensionId) {
    error("Extension ID is required to continue.");
    process.exit(1);
  }

  if (!/^[a-p]{32}$/i.test(extensionId)) {
    warn("That doesn't look like a Chrome extension ID (expected 32 chars a-p). Continuing anyway.");
  }

  const manifestId = getExtensionIdFromManifest();
  if (resolved.source === "config" && manifestId && manifestId !== extensionId) {
    warn(`Manifest key implies ${manifestId}, but config.json uses ${extensionId}. Run update with --extension-id ${manifestId} to switch.`);
  }

  header("Step 3: Install Local Host + Broker");

  const brokerSrc = join(PACKAGE_ROOT, "bin", "broker.cjs");
  const nativeHostSrc = join(PACKAGE_ROOT, "bin", "native-host.cjs");

  copyFileWithFallback(brokerSrc, layout.brokerDst);
  copyFileWithFallback(nativeHostSrc, layout.nativeHostDst);

  try {
    chmodSync(layout.brokerDst, 0o755);
  } catch {}
  try {
    chmodSync(layout.nativeHostDst, 0o755);
  } catch {}

  success(`Updated broker: ${layout.baseDirWin ? layout.brokerDstWin : layout.brokerDst}`);
  success(`Updated native host: ${layout.baseDirWin ? layout.nativeHostDstWin : layout.nativeHostDst}`);

  const nodePath = resolveNodePath(layout);
  if (!/node(\.exe)?$/.test(nodePath)) {
    warn(`Node not detected; using ${nodePath}. Set ${envName("NODE")} if needed.`);
  }
  const existingConfig = loadConfig(layout.configPath);
  const brokerAuthToken = ensureBrokerAuthToken(existingConfig, layout);
  const gatewayAuthToken = ensureGatewayAuthToken(existingConfig, layout);
  const shouldResetBackendPreference = getBackendPolicyVersion(existingConfig) < BACKEND_POLICY_VERSION;
  const runtimeConfigUpdate = {
    extensionId,
    installedAt: new Date().toISOString(),
    nodePath,
    backendPolicyVersion: BACKEND_POLICY_VERSION,
    ...(brokerAuthToken ? { brokerAuthToken } : {}),
    ...(gatewayAuthToken ? { gatewayAuthToken } : {}),
    ...(shouldResetBackendPreference
      ? {
          browser: {
            backend: DEFAULT_BACKEND_PREFERENCE,
          },
        }
      : {}),
  };
  saveConfig(runtimeConfigUpdate, layout.configPath);
  const runtimeConfig = {
    ...(existingConfig || {}),
    ...runtimeConfigUpdate,
    browser: {
      ...((existingConfig && existingConfig.browser) || {}),
      ...((runtimeConfigUpdate && runtimeConfigUpdate.browser) || {}),
    },
  };
  const hostPath = writeHostWrapper(nodePath, layout, runtimeConfig);
  success(`Updated host wrapper: ${layout.baseDirWin ? layout.nativeHostWrapperWin : hostPath}`);
  const mcpPath = writeMcpWrapper(nodePath, layout, runtimeConfig);
  const clientMcpPath = writeClientMcpWrapper(layout);
  if (layout.usesHostProxy) {
    success(`Updated Windows MCP wrapper: ${layout.mcpWrapperWin}`);
    success(`Updated WSL MCP proxy: ${clientMcpPath}`);
  } else {
    success(`Updated MCP wrapper: ${mcpPath}`);
  }
  if (shouldResetBackendPreference) {
    success(`Reset saved backend preference to ${DEFAULT_BACKEND_PREFERENCE} (policy v${BACKEND_POLICY_VERSION}).`);
  }

  header("Step 4: Register Native Messaging Host");

  if (layout.runtimeOsName === "win32") {
    const manifestPath = writeWindowsNativeHostManifest(extensionId, layout.nativeHostWrapperWin || hostPath, NATIVE_HOST_NAME, layout);
    const displayManifestPath = layout.baseDirWin ? nativeHostManifestPath(layout.baseDirWin) : manifestPath;
    success(`Wrote native host manifest: ${displayManifestPath}`);
    registerWindowsNativeHost(displayManifestPath, NATIVE_HOST_NAME, layout);
  } else {
    const hostDirs = getNativeHostDirs(layout.runtimeOsName);
    for (const dir of hostDirs) {
      try {
        writeNativeHostManifest(dir, extensionId, hostPath);
        success(`Wrote native host manifest: ${nativeHostManifestPath(dir)}`);
      } catch {
        warn(`Could not write native host manifest to: ${dir}`);
      }
    }
  }

  removeLegacyNativeHostRegistration(layout.runtimeOsName, layout);

  header("Step 5: Refresh MCP Client Registration");

  const mcpArgs = getMcpLaunchArgs(nodePath, true, layout);

  if (hasCodexCli()) {
    if (hasCodexMcpEntry(LEGACY_PACKAGE_NAME)) {
      if (removeCodexMcpEntry(LEGACY_PACKAGE_NAME)) {
        success(`Removed legacy Codex MCP entry: ${LEGACY_PACKAGE_NAME}`);
      } else {
        warn(`Could not remove legacy Codex MCP entry: ${LEGACY_PACKAGE_NAME}`);
      }
    }

    if (ensureCodexMcpEntry(PACKAGE_NAME, mcpArgs)) {
      success(`Refreshed Codex MCP server: ${PACKAGE_NAME}`);
    } else {
      warn(`Could not refresh Codex MCP server automatically. Run: codex mcp add ${PACKAGE_NAME} -- ${formatCommand(mcpArgs)}`);
    }
  }

  const openCodeConfigPaths = getOpenCodeConfigPaths();
  const openCodeConfigPath = getPrimaryOpenCodeConfigPath();
  if (shouldManageOpenCodeConfig(openCodeConfigPaths)) {
    warnOnMultipleOpenCodeConfigs(openCodeConfigPaths, openCodeConfigPath);
    reportOpenCodeRegistration(ensureOpenCodeMcpEntry(openCodeConfigPath, mcpArgs));
  }

  header("Update Complete!");

  log(`
 Reload the extension in ${color("cyan", "chrome://extensions")} and restart your MCP client.
 ${migratedLegacyRuntime ? `If you were previously loading the unpacked extension from ${(layout.legacyBaseDirWin || layout.legacyBaseDir) + (layout.runtimeOsName === "win32" ? "\\extension" : "/extension")}, load it again from ${layout.displayExtensionDir}.` : ""}
 `);
}


async function status() {
  header("Status");

  const runtime = await resolveRuntimeContext({ allowPrompt: false, persistSelection: false });
  const layout = runtime.layout;
  const runtimeConfig = loadConfig(layout.configPath);

  success(`Host base dir: ${BASE_DIR}`);
  if (STATE_BASE_DIR !== BASE_DIR) {
    success(`State dir: ${STATE_BASE_DIR}`);
  }
  success(`Runtime target: ${runtimeTargetDescription(runtime.target)}`);
  success(`Runtime base dir: ${layout.displayBaseDir}`);
  success(`Extension dir present: ${existsSync(layout.extensionDir)} (${layout.displayExtensionDir})`);
  success(`Broker installed: ${existsSync(layout.brokerDst)}`);
  success(`Native host installed: ${existsSync(layout.nativeHostDst)}`);
  success(`Host wrapper installed: ${existsSync(layout.nativeHostWrapper)}`);
  success(`MCP server installed: ${existsSync(layout.mcpServerDst)}`);
  if (layout.usesHostProxy) {
    success(`Windows MCP wrapper installed: ${existsSync(layout.mcpWrapper)} (${layout.mcpWrapperWin})`);
    success(`WSL MCP proxy installed: ${existsSync(MCP_WRAPPER)} (${MCP_WRAPPER})`);
  } else {
    success(`MCP wrapper installed: ${existsSync(layout.mcpWrapper)} (${layout.mcpWrapper})`);
  }
  const runtimeBrokerSocket = getBrokerSocketForLayout(layout, runtimeConfig);
  success(`Broker transport: ${runtimeBrokerSocket}`);

  if (runtimeConfig?.extensionId) {
    success(`Configured extension ID: ${runtimeConfig.extensionId}`);
  } else {
    warn("No config.json found (run install)");
  }

  if (!existsSync(layout.baseDir) && layout.legacyBaseDir && existsSync(layout.legacyBaseDir)) {
    warn(`Legacy runtime found at ${layout.legacyBaseDirWin || layout.legacyBaseDir}. Run: npx ${PACKAGE_NAME} update`);
  }

  const configuredBackend = getConfiguredBackendPreference(runtimeConfig);
  success(`Configured backend preference: ${backendPreferenceLabel(configuredBackend)}`);
  const envBackend = normalizeBackendPreference(envValue("BACKEND") ?? envValue("MODE"));
  if (envBackend) {
    success(`Environment backend override: ${backendPreferenceLabel(envBackend)}`);
  }

  const manifestId = getExtensionIdFromManifest();
  if (manifestId) {
    success(`Fixed extension ID (manifest): ${manifestId}`);
  }

  if (runtimeConfig?.nodePath) {
    success(`Node path: ${runtimeConfig.nodePath}`);
    if (layout.runtimeTarget === WINDOWS_RUNTIME_TARGET) {
      const nodeSource = classifyWindowsNodeSource(runtimeConfig.nodePath, layout);
      if (nodeSource?.label) {
        success(`Node source: ${nodeSource.id} (${nodeSource.label})`);
      }
    }
  }

  for (const openCodeConfigPath of getOpenCodeConfigPaths()) {
    const openCodeConfig = readOpenCodeConfig(openCodeConfigPath);
    if (openCodeConfig.ok && openCodeConfig.exists) {
      const entry = openCodeConfig.config?.mcp?.[PACKAGE_NAME];
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        success(`OpenCode MCP config: ${openCodeConfig.path}`);
      } else {
        warn(`OpenCode config found but missing MCP entry: ${openCodeConfig.path}`);
      }
    } else if (!openCodeConfig.ok) {
      warn(`OpenCode config check failed: ${openCodeConfig.error}`);
    }
  }

  if (layout.runtimeOsName === "win32") {
    reportWindowsNativeHostStatus(NATIVE_HOST_NAME, layout);
  } else {
    const hostDirs = getNativeHostDirs(layout.runtimeOsName);
    let foundAny = false;
    for (const dir of hostDirs) {
      const p = nativeHostManifestPath(dir);
      if (existsSync(p)) {
        foundAny = true;
        success(`Native host manifest: ${p}`);
      }
    }
    if (!foundAny) {
      warn(`No native host manifest found. Run: npx ${PACKAGE_NAME} install`);
    }
  }

  if (layout.usesHostProxy) {
    warn("Direct broker/backend probes are skipped from WSL when targeting Windows native Chrome. Use browser_status from your MCP client to confirm runtime connectivity.");
    return;
  }

  const brokerStatus = await getBrokerStatus(1000, {
    endpoint: runtimeBrokerSocket,
    authToken: getBrokerAuthTokenFromConfig(runtimeConfig),
  });
  if (brokerStatus.ok) {
    success(`Broker status: ok (hostConnected=${!!brokerStatus.data?.hostConnected})`);
    const hosts = Array.isArray(brokerStatus.data?.hosts) ? brokerStatus.data.hosts : [];
    if (hosts.length) {
      for (const host of hosts) {
        const label = host?.metadata?.label || host?.hostId;
        success(`Browser host: ${label} (${host.hostId})`);
      }
    }
  } else {
    warn(`Broker status: ${brokerStatus.error || "unavailable"}`);
  }

  try {
    const runtimeVersion = parseMaybeJson(await executeTool("browser_version", {}));
    if (runtimeVersion?.backend) {
      success(`Resolved backend: ${runtimeVersion.backend}`);
    }
    if (runtimeVersion?.backendPreference) {
      success(`Backend preference in effect: ${runtimeVersion.backendPreference}`);
    }
    if (runtimeVersion?.selectionReason) {
      success(`Backend selection reason: ${runtimeVersion.selectionReason}`);
    }
  } catch (err) {
    warn(`Backend probe: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function backendPreferenceCommand() {
  const next = normalizeBackendPreference(process.argv[3]);
  const runtime = await resolveRuntimeContext({ allowPrompt: false, persistSelection: false });
  const cfg = loadConfig(runtime.layout.configPath);
  if (!process.argv[3]) {
    const configuredBackend = getConfiguredBackendPreference(cfg);
    const envBackend = normalizeBackendPreference(envValue("BACKEND") ?? envValue("MODE"));
    header("Backend Preference");
    success(`Runtime target: ${runtimeTargetDescription(runtime.target)}`);
    success(`Configured default: ${backendPreferenceLabel(configuredBackend)}`);
    if (envBackend) {
      success(`Environment override: ${backendPreferenceLabel(envBackend)}`);
    } else {
      success("Environment override: none");
    }
    return;
  }

  if (!next) {
    throw new Error("Expected one of: native, agent, auto");
  }

  saveConfig({
    backendPolicyVersion: BACKEND_POLICY_VERSION,
    browser: {
      backend: next,
    },
  }, runtime.layout.configPath);
  success(`Saved backend preference: ${next} (${runtimeTargetDescription(runtime.target)})`);
}

async function agentInstall() {
  header("Agent Browser Install");

  const extraArgs = process.argv.slice(3);
  try {
    spawnSync("npx", ["agent-browser", "install", ...extraArgs], { stdio: "inherit" });
    success("agent-browser install completed.");
  } catch (err) {
    error(`agent-browser install failed: ${err?.message || err}`);
  }
}

async function agentGateway() {
  header("Agent Browser Gateway");

  const gatewayPath = join(PACKAGE_ROOT, "bin", "agent-gateway.cjs");
  success(`Starting gateway: ${gatewayPath}`);

  const existingConfig = loadConfig();
  const gatewayAuthToken = ensureGatewayAuthToken(existingConfig);
  if (gatewayAuthToken && !getGatewayAuthTokenFromConfig(existingConfig)) {
    saveConfig({ gatewayAuthToken });
  }

  const env = { ...process.env };
  if (gatewayAuthToken) {
    env[envName("AGENT_GATEWAY_TOKEN")] = gatewayAuthToken;
    log(`Gateway auth token injected from config (share with remote clients as REAL_BROWSER_MCP_AGENT_GATEWAY_TOKEN).`);
  }

  await new Promise((resolve) => {
    const child = spawn(process.execPath, [gatewayPath], { stdio: "inherit", env });
    child.on("exit", resolve);
  });
}

async function uninstall() {
  header("Uninstall");

  const runtime = await resolveRuntimeContext({ allowPrompt: false, persistSelection: false });
  const layout = runtime.layout;

  if (layout.runtimeOsName === "win32") {
    unregisterWindowsNativeHost(NATIVE_HOST_NAME, layout);
    unregisterWindowsNativeHost(LEGACY_NATIVE_HOST_NAME, layout);
    const manifestPath = nativeHostManifestPath(layout.baseDir);
    const displayManifestPath = layout.baseDirWin ? nativeHostManifestPath(layout.baseDirWin) : manifestPath;
    if (existsSync(manifestPath)) {
      try {
        unlinkSync(manifestPath);
        success(`Removed native host manifest: ${displayManifestPath}`);
      } catch {
        warn(`Could not remove: ${displayManifestPath}`);
      }
    }
    removePathIfExists(nativeHostManifestPath(layout.baseDir, LEGACY_NATIVE_HOST_NAME));
    if (layout.legacyBaseDir) {
      removePathIfExists(nativeHostManifestPath(layout.legacyBaseDir, LEGACY_NATIVE_HOST_NAME));
    }
  } else {
    const hostDirs = getNativeHostDirs(layout.runtimeOsName);
    for (const dir of hostDirs) {
      for (const p of [nativeHostManifestPath(dir), nativeHostManifestPath(dir, LEGACY_NATIVE_HOST_NAME)]) {
        if (!existsSync(p)) continue;
        try {
          unlinkSync(p);
          success(`Removed native host manifest: ${p}`);
        } catch {
          warn(`Could not remove: ${p}`);
        }
      }
    }
  }

  const runtimeSocketPath = layout.runtimeOsName === "win32" ? null : join(layout.baseDir, "broker.sock");
  for (const p of [
    layout.brokerDst,
    layout.nativeHostDst,
    layout.mcpServerDst,
    layout.mcpPluginDst,
    layout.mcpPackageDst,
    layout.nativeHostWrapper,
    layout.mcpWrapper,
    layout.configPath,
    runtimeSocketPath,
  ]) {
    if (!existsSync(p)) continue;
    try {
      unlinkSync(p);
      success(`Removed: ${p}`);
    } catch {
      // ignore
    }
  }

  if (layout.usesHostProxy) {
    for (const p of [MCP_WRAPPER, CONFIG_DST, NATIVE_HOST_WRAPPER, BROKER_DST, NATIVE_HOST_DST, MCP_SERVER_DST, MCP_PLUGIN_DST, MCP_PACKAGE_DST, BROKER_SOCKET]) {
      if (!existsSync(p)) continue;
      try {
        unlinkSync(p);
        success(`Removed host-side artifact: ${p}`);
      } catch {
        // ignore
      }
    }
  }

  log(`
${color("bright", "Note:")}
- The unpacked extension folder remains at: ${layout.displayExtensionDir}
- Remove it manually in ${color("cyan", "chrome://extensions")}
- Remove the MCP entry with: ${color("cyan", `codex mcp remove ${PACKAGE_NAME}`)}
- Remove or disable the OpenCode MCP entry in: ${color("cyan", getOpenCodeConfigPaths().join(", "))}
`);
}

main().catch(async (e) => {
  await closeDelegatedMcpClient();
  error(e.message || String(e));
  process.exit(1);
});
