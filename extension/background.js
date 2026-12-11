const NATIVE_HOST_NAME = "com.realbrowser.mcp"
const KEEPALIVE_ALARM = "keepalive"
const PERMISSION_HINT = "Click the Real Browser extension icon and approve requested permissions."
const OPTIONAL_RUNTIME_PERMISSIONS = ["nativeMessaging", "downloads", "debugger"]
const OPTIONAL_RUNTIME_ORIGINS = ["<all_urls>"]

const runtimeManifest = chrome.runtime.getManifest()
const declaredPermissions = new Set(runtimeManifest.permissions || [])
const declaredOrigins = new Set(runtimeManifest.host_permissions || [])
const declaredOptionalPermissions = new Set(runtimeManifest.optional_permissions || [])
const declaredOptionalOrigins = new Set(runtimeManifest.optional_host_permissions || [])

let port = null
let isConnected = false
let connectionAttempts = 0
let nativePermissionHintLogged = false
let connectPromise = null

// Debugger state management for console/error capture
const debuggerState = new Map()
const MAX_LOG_ENTRIES = 1000
const MAX_NETWORK_ENTRIES = 1000
const MAX_DIALOG_ENTRIES = 20
let hostMetadataPromise = null
let hostMetadataSyncTimer = null
let captureVisibleTabQueue = Promise.resolve()
let lastCaptureVisibleTabAt = 0
const CAPTURE_VISIBLE_TAB_MIN_INTERVAL_MS = 1100
const DEBUGGER_COMMAND_TIMEOUT_MS = 4000

function safeString(value) {
  return typeof value === "string" ? value : ""
}

function inferBrowserName() {
  const ua = navigator.userAgent || ""
  if (ua.includes("Edg/")) return "Edge"
  if (ua.includes("Brave/")) return "Brave"
  if (ua.includes("OPR/")) return "Opera"
  if (ua.includes("Chromium")) return "Chromium"
  if (ua.includes("Chrome/")) return "Chrome"
  return "Chromium"
}

async function getOrCreateSharedStorageId(key) {
  const readOrCreate = async () => {
    const stored = await chrome.storage.local.get([key])
    const existing = stored?.[key]
    if (typeof existing === "string" && existing.trim()) {
      return existing.trim()
    }
    const generated = crypto.randomUUID()
    await chrome.storage.local.set({ [key]: generated })
    const confirmed = await chrome.storage.local.get([key])
    const value = confirmed?.[key]
    if (typeof value === "string" && value.trim()) {
      return value.trim()
    }
    return generated
  }

  const locks = globalThis.navigator?.locks
  if (typeof locks?.request === "function") {
    return await locks.request(`real-browser-mcp:${key}`, readOrCreate)
  }
  return await readOrCreate()
}

async function getHostMetadata() {
  if (hostMetadataPromise) return await hostMetadataPromise
  hostMetadataPromise = (async () => {
    const browserName = inferBrowserName()
    const incognito = !!chrome.extension?.inIncognitoContext
    const storageKey = incognito ? "codexBrowserIncognitoHostId" : "codexBrowserHostId"
    const stored = await chrome.storage.local.get([storageKey, "codexBrowserHostId", "codexBrowserProfileId"])
    let hostId = stored?.[storageKey]
    let profileId = stored?.codexBrowserProfileId
    if (incognito && (!hostId || !String(hostId).trim())) {
      // split incognito shares storage.local with the regular profile, so the host id
      // must use a distinct key to avoid both extension contexts overwriting each other.
      hostId = null
    }
    if (typeof hostId !== "string" || !hostId.trim()) {
      hostId = crypto.randomUUID()
      await chrome.storage.local.set({ [storageKey]: hostId })
    }
    if (typeof profileId !== "string" || !profileId.trim()) {
      profileId = await getOrCreateSharedStorageId("codexBrowserProfileId")
    }
    const profileHint = `${browserName} ${incognito ? "incognito" : "profile"} ${profileId.slice(0, 8)}`
    return {
      hostId,
      metadata: {
        browserName,
        label: profileHint,
        userAgent: navigator.userAgent || "",
        incognito,
        profileId,
        profileHint,
      },
    }
  })()
  try {
    return await hostMetadataPromise
  } catch (error) {
    hostMetadataPromise = null
    throw error
  }
}

function normalizeHostMetadataText(value, maxLength = 160) {
  if (typeof value !== "string") return null
  const trimmed = value.replace(/\s+/g, " ").trim()
  if (!trimmed) return null
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed
}

function normalizeHostMetadataUrl(value) {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.length > 400 ? `${trimmed.slice(0, 399)}…` : trimmed
}

function getUrlHostLabel(value) {
  try {
    const url = new URL(value)
    return url.host || null
  } catch {
    return null
  }
}

async function getLiveHostMetadata() {
  try {
    const windows = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] })
    const normalWindows = Array.isArray(windows) ? windows : []
    const focusedWindow = normalWindows.find((entry) => entry?.focused) || null
    const focusedWindowId = Number.isFinite(focusedWindow?.id) ? focusedWindow.id : null
    const activeTab =
      focusedWindow && Array.isArray(focusedWindow.tabs)
        ? focusedWindow.tabs.find((entry) => entry?.active) || focusedWindow.tabs[0] || null
        : null
    const activeTabId = Number.isFinite(activeTab?.id) ? activeTab.id : null
    const activeTabTitle = normalizeHostMetadataText(activeTab?.title)
    const activeTabUrl = normalizeHostMetadataUrl(activeTab?.url)
    const activeTabHost = activeTabUrl ? getUrlHostLabel(activeTabUrl) : null
    return {
      foreground: focusedWindowId !== null,
      windowCount: normalWindows.length,
      focusedWindowId,
      activeTabId,
      activeTabTitle,
      activeTabUrl,
      activeTabHost,
    }
  } catch {
    return {
      foreground: false,
      windowCount: 0,
      focusedWindowId: null,
      activeTabId: null,
      activeTabTitle: null,
      activeTabUrl: null,
      activeTabHost: null,
    }
  }
}

async function buildHostHelloMessage() {
  const hostInfo = await getHostMetadata()
  const liveMetadata = await getLiveHostMetadata()
  return {
    type: "extension_hello",
    hostId: hostInfo.hostId,
    metadata: {
      ...hostInfo.metadata,
      ...liveMetadata,
    },
  }
}

async function syncHostMetadata() {
  if (!port) return false
  return send(await buildHostHelloMessage())
}

function scheduleHostMetadataSync(delayMs = 100) {
  if (hostMetadataSyncTimer) clearTimeout(hostMetadataSyncTimer)
  hostMetadataSyncTimer = setTimeout(() => {
    hostMetadataSyncTimer = null
    syncHostMetadata().catch(() => {})
  }, Math.max(0, delayMs))
}

async function hasPermissions(query) {
  if (!chrome.permissions?.contains) return true
  try {
    return await chrome.permissions.contains(query)
  } catch {
    return false
  }
}

async function hasNativeMessagingPermission() {
  if (declaredPermissions.has("nativeMessaging")) return true
  return await hasPermissions({ permissions: ["nativeMessaging"] })
}

async function hasDebuggerPermission() {
  if (declaredPermissions.has("debugger")) return true
  return await hasPermissions({ permissions: ["debugger"] })
}

async function hasDownloadsPermission() {
  if (declaredPermissions.has("downloads")) return true
  return await hasPermissions({ permissions: ["downloads"] })
}

async function hasHostAccessPermission() {
  if (declaredOrigins.has("<all_urls>")) return true
  return await hasPermissions({ origins: ["<all_urls>"] })
}

async function isIncognitoAccessAllowed() {
  if (!chrome.extension?.isAllowedIncognitoAccess) return false
  return await new Promise((resolve) => {
    try {
      chrome.extension.isAllowedIncognitoAccess((allowed) => resolve(!!allowed))
    } catch {
      resolve(false)
    }
  })
}

async function requestOptionalPermissionsFromClick() {
  if (!chrome.permissions?.contains || !chrome.permissions?.request) {
    return { granted: true, requested: false, permissions: [], origins: [] }
  }

  const permissions = []
  for (const permission of OPTIONAL_RUNTIME_PERMISSIONS) {
    if (!declaredOptionalPermissions.has(permission)) continue
    const granted = await hasPermissions({ permissions: [permission] })
    if (!granted) permissions.push(permission)
  }

  const origins = []
  for (const origin of OPTIONAL_RUNTIME_ORIGINS) {
    if (!declaredOptionalOrigins.has(origin)) continue
    const granted = await hasPermissions({ origins: [origin] })
    if (!granted) origins.push(origin)
  }

  if (!permissions.length && !origins.length) {
    return { granted: true, requested: false, permissions, origins }
  }

  try {
    const granted = await chrome.permissions.request({ permissions, origins })
    return { granted, requested: true, permissions, origins }
  } catch (error) {
    return {
      granted: false,
      requested: true,
      permissions,
      origins,
      error: error?.message || String(error),
    }
  }
}

async function ensureDebuggerAvailable() {
  if (!chrome.debugger?.attach) {
    return {
      ok: false,
      reason: "Debugger API unavailable in this build.",
    }
  }

  const granted = await hasDebuggerPermission()
  if (!granted) {
    return {
      ok: false,
      reason: `Debugger permission not granted. ${PERMISSION_HINT}`,
    }
  }

  return { ok: true }
}

async function ensureDownloadsAvailable() {
  if (!chrome.downloads) {
    throw new Error(`Downloads API unavailable in this build. ${PERMISSION_HINT}`)
  }

  const granted = await hasDownloadsPermission()
  if (!granted) {
    throw new Error(`Downloads permission not granted. ${PERMISSION_HINT}`)
  }
}

async function ensureCookiesAvailable() {
  if (!chrome.cookies) {
    throw new Error(`Cookies API unavailable in this build. ${PERMISSION_HINT}`)
  }
}

async function runDebuggerOperationWithTimeout(operation, label) {
  return await Promise.race([
    Promise.resolve().then(operation),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out waiting for debugger operation: ${label}`)), DEBUGGER_COMMAND_TIMEOUT_MS)
    ),
  ])
}

async function sendDebuggerSetupCommand(tabId, method, params = {}) {
  return await runDebuggerOperationWithTimeout(
    () => chrome.debugger.sendCommand({ tabId }, method, params),
    method
  )
}

async function ensureDebuggerAttached(tabId) {
  const availability = await ensureDebuggerAvailable()
  if (!availability.ok) {
    return {
      attached: false,
      unavailableReason: availability.reason,
      consoleMessages: [],
      pageErrors: [],
      frameContexts: new Map(),
    }
  }

  if (debuggerState.has(tabId)) return debuggerState.get(tabId)

  const state = {
    attached: false,
    consoleMessages: [],
    pageErrors: [],
    frameContexts: new Map(),
    networkRequests: [],
    networkById: new Map(),
    dialogs: [],
    blockedUrls: [],
    routeRules: [],
    fetchEnabled: false,
    emulation: {},
    traceCapture: null,
    harCapture: null,
  }

  try {
    await runDebuggerOperationWithTimeout(() => chrome.debugger.attach({ tabId }, "1.3"), "attach")
    await sendDebuggerSetupCommand(tabId, "Runtime.enable")
    await sendDebuggerSetupCommand(tabId, "Page.enable")
    await sendDebuggerSetupCommand(tabId, "Network.enable").catch(() => {})
    state.attached = true
    debuggerState.set(tabId, state)
  } catch (e) {
    console.warn("[Real Browser MCP] Failed to attach debugger:", e.message || e)
    try {
      await chrome.debugger.detach({ tabId })
    } catch {}
  }

  return state
}

async function sendDebuggerCommand(tabId, method, params = {}) {
  return await Promise.race([
    chrome.debugger.sendCommand({ tabId }, method, params),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timed out waiting for debugger response: ${method}`)), DEBUGGER_COMMAND_TIMEOUT_MS)
    ),
  ])
}

function isDebuggerDetachedError(error) {
  const message = typeof error?.message === "string" ? error.message : String(error || "")
  return /Detached while handling command|No target with given id|Cannot access a chrome-debugger target|Timed out waiting for debugger response|Timed out waiting for debugger operation/i.test(message)
}

function pushLimited(list, limit, value) {
  if (!Array.isArray(list)) return
  list.push(value)
  while (list.length > limit) {
    list.shift()
  }
}

function wildcardPatternToRegExp(pattern) {
  const source = String(pattern || "")
    .split("*")
    .map((part) => part.replace(/[|\\{}()[\]^$+?.]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}$`)
}

function matchesRoutePattern(url, pattern) {
  try {
    return wildcardPatternToRegExp(pattern).test(String(url || ""))
  } catch {
    return false
  }
}

function encodeBase64Utf8(value) {
  const bytes = new TextEncoder().encode(String(value || ""))
  let binary = ""
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

async function syncFetchRouting(tabId, state) {
  const hasRoutes = Array.isArray(state.routeRules) && state.routeRules.length > 0
  if (hasRoutes && !state.fetchEnabled) {
    await sendDebuggerCommand(tabId, "Fetch.enable", { patterns: [{ urlPattern: "*" }] }).catch(() => {})
    state.fetchEnabled = true
    return
  }
  if (!hasRoutes && state.fetchEnabled) {
    await sendDebuggerCommand(tabId, "Fetch.disable", {}).catch(() => {})
    state.fetchEnabled = false
  }
}

async function focusTabWindow(tabId) {
  const tab = await chrome.tabs.get(tabId)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await chrome.windows.update(tab.windowId, { focused: true })
    } catch {}
    try {
      await chrome.tabs.update(tabId, { active: true })
    } catch {}
    try {
      await sendDebuggerCommand(tabId, "Page.bringToFront")
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 75))
    const focused = await chrome.tabs.get(tabId).catch(() => null)
    if (focused?.active) return focused
  }
  return tab
}

async function settleAfterInteraction(tabId, timeoutMs = 1500) {
  const before = await chrome.tabs.get(tabId).catch(() => null)
  await new Promise((resolve) => setTimeout(resolve, 75))
  const after = await chrome.tabs.get(tabId).catch(() => null)
  if (!after) return

  const shouldWait = after.status === "loading" || (before?.url && after.url && before.url !== after.url)
  if (!shouldWait) return

  await new Promise((resolve) => {
    let done = false
    const cleanup = () => {
      if (done) return
      done = true
      chrome.tabs.onUpdated.removeListener(listener)
      clearTimeout(timer)
      resolve()
    }
    const listener = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return
      if (changeInfo.status === "complete") cleanup()
    }
    const timer = setTimeout(cleanup, timeoutMs)
    chrome.tabs.onUpdated.addListener(listener)
  })
}

function normalizeInteractionUrl(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return ""
  try {
    const url = new URL(raw)
    url.hash = ""
    return url.href
  } catch {
    return raw
  }
}

function isDirectNavigableHref(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return false
  return !/^(javascript:|#)/i.test(raw)
}

function isJavascriptHref(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  return /^javascript:/i.test(raw)
}

function parseDoSubmitParamsHref(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!/^javascript:\s*doSubmitParams\(/i.test(raw)) return null
  const match = raw.match(
    /^javascript:\s*doSubmitParams\(\s*this\s*,\s*(\[[\s\S]*\])\s*,\s*(["'])(.*?)\2\s*\)\s*;?\s*$/i
  )
  if (!match) return null
  const paramsSource = match[1]
  const action = match[3] || ""
  let params = []
  try {
    params = _parseDoSubmitParamsSafe(paramsSource)
  } catch {
    return null
  }
  if (params === null) return null
  return { action, params }
}

// Safe, non-executing parser for the [{name:"...", value:"..."},...] literal found
// in doSubmitParams href attributes. Returns an array of {name, value} pairs, or null
// if the source contains anything other than plain string/number/boolean/null literals
// and the expected object shape. No Function() or eval used.
function _parseDoSubmitParamsSafe(src) {
  const s = typeof src === "string" ? src.trim() : ""

  // Fast-path: try JSON.parse after normalising single-quoted strings to double-quoted.
  // Only attempt the normalisation if there are no embedded double-quotes that would
  // make simple substitution unsafe.
  if (!/[`$\\]/.test(s)) {
    try {
      // Allow single-quoted strings: replace only unescaped ' delimiters.
      // We accept the simpler form first (no single quotes involved).
      const jsonCandidate = s
        // Replace bare single-quoted string values/names to double-quoted.
        // This is safe only if the string contains no unescaped double quotes.
        .replace(/'([^'\\]*)'/g, (_, inner) => {
          if (/["]/.test(inner)) throw new Error("unsafe")
          return JSON.stringify(inner)
        })
      const parsed = JSON.parse(jsonCandidate)
      if (!Array.isArray(parsed)) return null
      return _extractNameValuePairs(parsed)
    } catch {
      // fall through to strict tokenizer
    }
  }

  // Strict regex tokenizer: extract ONLY {name: "...", value: "..."} object literals
  // from an array literal. Rejects anything resembling a function call, identifier, or
  // unexpected key.
  return _tokenizeParamArray(s)
}

function _extractNameValuePairs(arr) {
  const result = []
  for (const entry of arr) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return null
    // Only allow known keys: name, value. Reject extra keys.
    const keys = Object.keys(entry)
    for (const k of keys) {
      if (k !== "name" && k !== "value") return null
    }
    const name = typeof entry.name === "string" ? entry.name : ""
    const val = entry.value == null ? "" : String(entry.value)
    if (name) result.push({ name, value: val })
  }
  return result
}

function _tokenizeParamArray(src) {
  // Match the outer array and each object inside it.
  // Objects must contain ONLY name/value keys with string/number/boolean/null values.
  // Any function call syntax (word followed by '(' outside a string) is a hard reject.
  if (/\b\w+\s*\(/.test(src)) return null  // function call detected

  const objPattern =
    /\{\s*(?:"name"|'name'|name)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*,\s*(?:"value"|'value'|value)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?[0-9]+(?:\.[0-9]+)?)|true|false|null)\s*\}|(?:\{\s*(?:"value"|'value'|value)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?[0-9]+(?:\.[0-9]+)?)|true|false|null)\s*,\s*(?:"name"|'name'|name)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\s*\})/g

  const result = []
  // Strip the outer array brackets and check for unexpected tokens between objects.
  const inner = src.replace(/^\s*\[\s*/, "").replace(/\s*\]\s*$/, "")
  // Walk through consuming objects; allow commas and whitespace between them.
  let remaining = inner.trim()
  let safePattern = /^(\{\s*(?:[^{}]*)\s*\})\s*,?\s*/

  let safety = 0
  while (remaining.length > 0 && safety++ < 1000) {
    const m = safePattern.exec(remaining)
    if (!m) return null  // unexpected content

    const objStr = m[1]
    remaining = remaining.slice(m[0].length).trim()

    // Reject objects with function calls inside.
    if (/\b\w+\s*\(/.test(objStr)) return null

    // Extract name and value from the object string.
    const nameMatch = objStr.match(/(?:"name"|'name'|name)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/)
    const valueMatch = objStr.match(/(?:"value"|'value'|value)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)|true|false|null)/)

    if (!nameMatch || !valueMatch) return null  // required keys missing

    const name = nameMatch[1] !== undefined ? nameMatch[1] : (nameMatch[2] !== undefined ? nameMatch[2] : "")
    let val
    if (valueMatch[1] !== undefined) val = valueMatch[1]
    else if (valueMatch[2] !== undefined) val = valueMatch[2]
    else if (valueMatch[3] !== undefined) val = valueMatch[3]
    else val = ""

    // Reject if name or value contains suspicious syntax.
    if (/[`$\\(]/.test(name) || /[`$\\(]/.test(val)) return null

    if (name) result.push({ name, value: String(val) })
  }

  return result
}

async function waitForTabReady(tabId, timeoutMs = 1500) {
  const endAt = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  let lastTab = null
  while (true) {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab) return lastTab
    lastTab = tab
    const hasUrl = typeof tab.url === "string" && tab.url.trim()
    const hasTitle = typeof tab.title === "string" && tab.title.trim()
    if (tab.status === "complete" || (hasUrl && hasTitle)) return tab
    if (!timeoutMs || Date.now() >= endAt) return tab
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function isBlankPlaceholderUrl(url) {
  const normalized = normalizeInteractionUrl(url)
  if (!normalized) return true
  return /^(about:blank|chrome:\/\/newtab\/?|chrome:\/\/new-tab-page\/?)$/i.test(normalized)
}

async function openLinkInNewTab(sourceTabId, url, { timeoutMs = 3000, active = false } = {}) {
  const sourceTab = await chrome.tabs.get(sourceTabId)
  const createOptions = {
    active: !!active,
    openerTabId: sourceTab.id,
    windowId: sourceTab.windowId,
    url,
  }
  if (Number.isFinite(sourceTab.index)) {
    createOptions.index = sourceTab.index + 1
  }

  const created = await chrome.tabs.create(createOptions)
  const finalTab = {
    ...created,
    url: created?.url || url,
  }

  return {
    kind: finalTab?.windowId === sourceTab?.windowId ? "new_tab" : "popup",
    tab: finalTab,
    sourceTab: await chrome.tabs.get(sourceTabId).catch(() => sourceTab),
  }
}

async function openLinkInCurrentTab(tabId, url, { timeoutMs = 3000 } = {}) {
  const sourceTab = await chrome.tabs.get(tabId)
  const updated = await chrome.tabs.update(tabId, { url }).catch(() => null)
  const finalTab = {
    ...(updated || sourceTab),
    id: tabId,
    url,
  }
  return {
    kind: "same_tab",
    tab: finalTab,
    sourceTab: finalTab,
  }
}

async function followDirectLink(tab, target, { selector, index = 0, timeoutMs, pollMs, navigationTimeoutMs } = {}) {
  const href = typeof target?.link?.href === "string" ? target.link.href : ""
  if (!href) return { kind: "none", tab }
  if (!target?.opensNewTab) {
    return await openLinkInCurrentTab(tab.id, href, {
      timeoutMs: navigationTimeoutMs,
    })
  }

  const clickInteraction = await captureInteractionOutcome(
    tab.id,
    async () => {
      const debugState = await ensureDebuggerAttached(tab.id)
      if (debugState.attached && !target.preferDomClick) {
        try {
          await focusTabWindow(tab.id)
          await dispatchTrustedClick(tab.id, target.point)
          return
        } catch (error) {
          if (!isDebuggerDetachedError(error)) throw error
        }
      }
      await dispatchMainWorldClick(tab.id, { selector, index, point: target.point })
    },
    { timeoutMs: navigationTimeoutMs, expectedUrl: href }
  )

  if (clickInteraction?.kind && clickInteraction.kind !== "none") {
    return clickInteraction
  }

  return await openLinkInNewTab(tab.id, href, {
    timeoutMs: navigationTimeoutMs,
  })
}

function chooseInteractionTab(candidates, sourceTabId, expectedUrl) {
  if (!Array.isArray(candidates) || !candidates.length) return null
  const normalizedExpectedUrl = normalizeInteractionUrl(expectedUrl)
  const scored = candidates.map((tab) => {
    const normalizedUrl = normalizeInteractionUrl(tab?.url)
    let score = 0
    if (Number.isFinite(tab?.openerTabId) && tab.openerTabId === sourceTabId) score += 4
    if (normalizedExpectedUrl && normalizedUrl && normalizedUrl === normalizedExpectedUrl) score += 3
    if (tab?.active) score += 2
    if (typeof tab?.title === "string" && tab.title.trim()) score += 1
    return { tab, score }
  })
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return (b.tab?.id || 0) - (a.tab?.id || 0)
  })
  return scored[0]?.tab || null
}

async function captureInteractionOutcome(sourceTabId, executor, { timeoutMs = 1500, expectedUrl = "" } = {}) {
  const sourceBefore = await chrome.tabs.get(sourceTabId).catch(() => null)
  const tabsBefore = await chrome.tabs.query({}).catch(() => [])
  const knownTabIds = new Set(tabsBefore.map((tab) => tab?.id).filter(Number.isFinite))
  const createdTabs = []
  let executorError = null
  const listener = (tab) => {
    if (!Number.isFinite(tab?.id)) return
    createdTabs.push(tab)
  }

  chrome.tabs.onCreated.addListener(listener)
  try {
    try {
      await executor()
    } catch (error) {
      executorError = error
    }
    await settleAfterInteraction(sourceTabId, timeoutMs)
    await new Promise((resolve) => setTimeout(resolve, 125))
  } finally {
    chrome.tabs.onCreated.removeListener(listener)
  }

  const settledCandidates = []
  for (const created of createdTabs) {
    const settled = await waitForTabReady(created.id, timeoutMs)
    if (settled) settledCandidates.push(settled)
  }

  const discoveryDeadline = Date.now() + Math.max(250, Math.min(Number(timeoutMs) || 0, 3000))
  while (Date.now() < discoveryDeadline) {
    const tabsNow = await chrome.tabs.query({}).catch(() => [])
    let foundNew = false
    for (const tab of tabsNow) {
      if (!Number.isFinite(tab?.id) || knownTabIds.has(tab.id)) continue
      knownTabIds.add(tab.id)
      const settled = await waitForTabReady(tab.id, timeoutMs)
      if (settled) settledCandidates.push(settled)
      foundNew = true
    }
    if (settledCandidates.length || foundNew) break
    await new Promise((resolve) => setTimeout(resolve, 125))
  }

  const chosen = chooseInteractionTab(settledCandidates, sourceTabId, expectedUrl)
  if (chosen) {
    return {
      kind: chosen.windowId === sourceBefore?.windowId ? "new_tab" : "popup",
      tab: chosen,
      sourceTab: await chrome.tabs.get(sourceTabId).catch(() => sourceBefore),
    }
  }

  const sourceAfter = await chrome.tabs.get(sourceTabId).catch(() => sourceBefore)
  const beforeUrl = normalizeInteractionUrl(sourceBefore?.url)
  const afterUrl = normalizeInteractionUrl(sourceAfter?.url)
  if (beforeUrl && afterUrl && beforeUrl !== afterUrl) {
    return { kind: "same_tab", tab: sourceAfter, sourceTab: sourceAfter }
  }

  if (executorError) throw executorError

  return { kind: "none", tab: sourceAfter || sourceBefore, sourceTab: sourceAfter || sourceBefore }
}

async function captureVisibleTabWithRetry(windowId, options = {}, retries = 4) {
  const run = async () => {
    let lastError = null
    for (let attempt = 0; attempt <= retries; attempt++) {
      const waitMs = Math.max(0, lastCaptureVisibleTabAt + CAPTURE_VISIBLE_TAB_MIN_INTERVAL_MS - Date.now())
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs))
      }

      try {
        const captured = await chrome.tabs.captureVisibleTab(windowId, options)
        lastCaptureVisibleTabAt = Date.now()
        return captured
      } catch (error) {
        lastError = error
        lastCaptureVisibleTabAt = Date.now()
        const message = typeof error?.message === "string" ? error.message : String(error || "")
        if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota/i.test(message) || attempt >= retries) {
          throw error
        }
        await new Promise((resolve) =>
          setTimeout(resolve, CAPTURE_VISIBLE_TAB_MIN_INTERVAL_MS + 200 * attempt)
        )
      }
    }
    throw lastError || new Error("captureVisibleTab failed")
  }

  const queued = captureVisibleTabQueue.then(run, run)
  captureVisibleTabQueue = queued.catch(() => {})
  return await queued
}

async function dispatchTrustedClick(tabId, point) {
  await ensureDebuggerAttached(tabId)
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: 1,
  })
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  })
  await sendDebuggerCommand(tabId, "Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button: "left",
    buttons: 1,
    clickCount: 1,
  })
}

async function dispatchTrustedText(tabId, point, text, clear) {
  await ensureDebuggerAttached(tabId)
  await dispatchTrustedClick(tabId, point)
  async function dispatchKey(type, key, code, windowsVirtualKeyCode, modifiers = 0) {
    await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
      type,
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    })
  }
  if (clear) {
    for (const modifiers of [4, 2]) {
      await dispatchKey("keyDown", "a", "KeyA", 65, modifiers)
      await dispatchKey("keyUp", "a", "KeyA", 65, modifiers)
    }
    await dispatchKey("keyDown", "Backspace", "Backspace", 8)
    await dispatchKey("keyUp", "Backspace", "Backspace", 8)
    await dispatchKey("keyDown", "Delete", "Delete", 46)
    await dispatchKey("keyUp", "Delete", "Delete", 46)
  }
  await sendDebuggerCommand(tabId, "Input.insertText", { text })
}

async function dispatchPageContextClick(tabId, { selector = "", index = 0, point = null } = {}) {
  const state = await ensureDebuggerAttached(tabId)
  if (!state.attached) {
    throw new Error(state.unavailableReason || "Debugger not attached")
  }
  const evaluated = await sendDebuggerCommand(tabId, "Runtime.evaluate", {
    expression: buildDebuggerEvaluateExpression({
      expression: `(el) => {
        let target = el
        if (!target && args && args.point && Number.isFinite(args.point.x) && Number.isFinite(args.point.y)) {
          target = document.elementFromPoint(args.point.x, args.point.y)
        }
        if (!target) return { ok: false, error: "Element not found" }
        target.click()
        return { ok: true }
      }`,
      selector,
      index,
      args: { point },
    }),
    returnByValue: true,
    awaitPromise: true,
    allowUnsafeEvalBlockedByCSP: true,
  })
  if (evaluated?.exceptionDetails) {
    throw new Error(evaluated.exceptionDetails.text || "Page-context click failed")
  }
  const value = evaluated?.result?.value ?? null
  if (value?.ok) return value
  throw new Error(value?.error || "Page-context click failed")
}

async function dispatchMainWorldClick(tabId, { selector = "", index = 0, point = null } = {}) {
  const hasHostAccess = await hasHostAccessPermission()
  if (!hasHostAccess) {
    throw new Error(`Site access permission not granted. ${PERMISSION_HINT}`)
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (options) => {
      const rawSelector = typeof options?.selector === "string" ? options.selector : ""
      const targetIndex = Number.isFinite(options?.index) ? options.index : 0
      const point = options?.point
      let target = null
      if (rawSelector) {
        try {
          const matches = Array.from(document.querySelectorAll(rawSelector))
          target = matches[targetIndex] || null
        } catch {}
      }
      if (!target && point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
        target = document.elementFromPoint(point.x, point.y)
      }
      if (!target) return { ok: false, error: "Element not found" }
      target.click()
      return { ok: true }
    },
    args: [{ selector, index, point }],
  })
  const value = results?.[0]?.result ?? null
  if (value?.ok) return value
  throw new Error(value?.error || "Main-world click failed")
}

async function dispatchPortalSubmitParamsClick(tabId, { selector = "", index = 0, point = null, action = "", params = [] } = {}) {
  const hasHostAccess = await hasHostAccessPermission()
  if (!hasHostAccess) {
    throw new Error(`Site access permission not granted. ${PERMISSION_HINT}`)
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: (options) => {
      const rawSelector = typeof options?.selector === "string" ? options.selector : ""
      const targetIndex = Number.isFinite(options?.index) ? options.index : 0
      const point = options?.point
      let target = null
      if (rawSelector) {
        try {
          const matches = Array.from(document.querySelectorAll(rawSelector))
          target = matches[targetIndex] || null
        } catch {}
      }
      if (!target && point && Number.isFinite(point.x) && Number.isFinite(point.y)) {
        target = document.elementFromPoint(point.x, point.y)
      }
      if (!target) return { ok: false, error: "Element not found" }

      const form =
        document.querySelector("#emptyForm") ||
        target.closest("form") ||
        document.forms?.emptyForm ||
        null
      if (!form) return { ok: false, error: "emptyForm not found" }

      const buttonName = typeof target.name === "string" ? target.name : ""
      const buttonValue = target.value == null ? "" : String(target.value)
      const action = typeof options?.action === "string" ? options.action : ""
      form.setAttribute("action", `${action}?${buttonName}`)
      form.setAttribute("method", "POST")

      for (const existing of Array.from(form.querySelectorAll("input[type='hidden'][data-codex-temp='1']"))) {
        existing.remove()
      }

      const addHiddenParam = (name, value) => {
        const input = document.createElement("input")
        input.type = "hidden"
        input.name = name == null ? "" : String(name)
        input.value = value == null ? "" : String(value)
        input.setAttribute("data-codex-temp", "1")
        form.appendChild(input)
      }

      const csrf = document.querySelector("meta[name='_csrf']")?.getAttribute("content") || ""
      if (csrf) addHiddenParam("_csrf", csrf)
      addHiddenParam(buttonName, buttonValue)
      for (const entry of Array.isArray(options?.params) ? options.params : []) {
        if (!entry || typeof entry.name !== "string" || !entry.name) continue
        addHiddenParam(entry.name, entry.value)
      }

      if (typeof form.submit === "function") {
        form.submit()
      } else {
        HTMLFormElement.prototype.submit.call(form)
      }
      return { ok: true }
    },
    args: [{ selector, index, point, action, params }],
  })
  const value = results?.[0]?.result ?? null
  if (value?.ok) return value
  throw new Error(value?.error || "Portal submit failed")
}

function buildFrameTextExpression() {
  return `(() => {
    const safeString = (value) => (typeof value === "string" ? value : "")
    const getInputValues = () => {
      const out = []
      const nodes = document.querySelectorAll("input, textarea, [contenteditable='true']")
      nodes.forEach((el) => {
        try {
          const name = el.getAttribute("aria-label") || el.getAttribute("name") || el.id || el.tagName
          const value =
            el.tagName === "INPUT" || el.tagName === "TEXTAREA"
              ? el.value
              : el.textContent
          if (value != null && String(value).trim()) out.push(name + ": " + String(value))
        } catch {}
      })
      return out.join("\\n")
    }
    const getPseudoText = () => {
      const out = []
      const elements = Array.from(document.querySelectorAll("*"))
      for (let i = 0; i < elements.length && out.length < 2000; i++) {
        const el = elements[i]
        try {
          const style = window.getComputedStyle(el)
          if (style.display === "none" || style.visibility === "hidden") continue
          const pushContent = (content) => {
            const raw = String(content || "")
            if (!raw || raw === "none" || raw === "normal") return
            const value = raw.replace(/^"|"$/g, "").replace(/^'|'$/g, "")
            if (value) out.push(value)
          }
          pushContent(window.getComputedStyle(el, "::before").content)
          pushContent(window.getComputedStyle(el, "::after").content)
        } catch {}
      }
      return out.join("\\n")
    }
    const parts = []
    const bodyText = safeString(document.body ? document.body.innerText : "")
    if (bodyText.trim()) parts.push(bodyText)
    const inputValues = getInputValues()
    if (inputValues) parts.push(inputValues)
    const pseudo = getPseudoText()
    if (pseudo) parts.push(pseudo)
    return {
      url: location.href,
      title: document.title,
      text: parts.filter(Boolean).join("\\n\\n"),
    }
  })()`
}

function buildFrameSnapshotExpression() {
  return `(() => {
    function safeText(s) {
      return typeof s === "string" ? s : ""
    }
    function isVisible(el) {
      if (!el) return false
      const rect = el.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const style = window.getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false
      return true
    }
    function pseudoText(el) {
      try {
        const before = window.getComputedStyle(el, "::before").content
        const after = window.getComputedStyle(el, "::after").content
        const norm = (v) => {
          const s = safeText(v)
          if (!s || s === "none") return ""
          return s.replace(/^"|"$/g, "")
        }
        return { before: norm(before), after: norm(after) }
      } catch {
        return { before: "", after: "" }
      }
    }
    function getName(el) {
      const aria = el.getAttribute("aria-label")
      if (aria) return aria
      const alt = el.getAttribute("alt")
      if (alt) return alt
      const title = el.getAttribute("title")
      if (title) return title
      const placeholder = el.getAttribute("placeholder")
      if (placeholder) return placeholder
      const txt = safeText(el.innerText)
      if (txt.trim()) return txt.slice(0, 200)
      const pt = pseudoText(el)
      const combo = (pt.before + " " + pt.after).trim()
      if (combo) return combo.slice(0, 200)
      return ""
    }
    function buildElement(el, depth = 0, uid = 0) {
      if (!el || depth > 12) return { nodes: [], nextUid: uid }
      if (!isVisible(el)) return { nodes: [], nextUid: uid }
      const nodes = []
      const isInteractive =
        ["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) ||
        el.getAttribute("onclick") ||
        el.getAttribute("role") === "button" ||
        el.isContentEditable
      const name = getName(el)
      const pt = pseudoText(el)
      const shouldInclude = isInteractive || name.trim() || pt.before || pt.after
      if (shouldInclude) {
        const node = {
          uid: "e" + uid,
          role: el.getAttribute("role") || el.tagName.toLowerCase(),
          name,
          tag: el.tagName.toLowerCase(),
        }
        if (pt.before) node.before = pt.before
        if (pt.after) node.after = pt.after
        if (el.href) node.href = el.href
        if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
          node.type = el.type
          node.value = el.value
          if (el.readOnly) node.readOnly = true
          if (el.disabled) node.disabled = true
        }
        if (el.id) {
          const escapedId = window.CSS && window.CSS.escape ? window.CSS.escape(el.id) : el.id.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
          node.selector = "#" + escapedId
        }
        else if (el.className && typeof el.className === "string") {
          const cls = el.className.trim().split(/\\s+/).slice(0, 2).join(".")
          if (cls) node.selector = el.tagName.toLowerCase() + "." + cls
        }
        nodes.push(node)
        uid++
      }
      if (el.shadowRoot) {
        const shadowChildren = Array.from(el.shadowRoot.children || [])
        for (const child of shadowChildren) {
          const r = buildElement(child, depth + 1, uid)
          nodes.push(...r.nodes)
          uid = r.nextUid
        }
      }
      for (const child of el.children) {
        const r = buildElement(child, depth + 1, uid)
        nodes.push(...r.nodes)
        uid = r.nextUid
      }
      return { nodes, nextUid: uid }
    }
    function getAllLinks() {
      const links = []
      const seen = new Set()
      document.querySelectorAll("a[href]").forEach((a) => {
        const href = a.href
        if (href && !seen.has(href) && !href.startsWith("javascript:")) {
          seen.add(href)
          const text = a.innerText?.trim().slice(0, 100) || a.getAttribute("aria-label") || ""
          links.push({ href, text })
        }
      })
      return links.slice(0, 200)
    }
    let pageText = ""
    try {
      pageText = safeText(document.body?.innerText || "").slice(0, 20000)
    } catch {}
    return {
      url: location.href,
      title: document.title,
      text: pageText,
      nodes: buildElement(document.body).nodes.slice(0, 800),
      links: getAllLinks(),
    }
  })()`
}

function buildMatches(text, pattern, flags) {
  if (!pattern) return []
  try {
    const re = new RegExp(pattern, flags || "")
    const found = []
    let m
    while ((m = re.exec(text)) && found.length < 50) {
      found.push(m[0])
      if (!re.global) break
    }
    return found
  } catch {
    return []
  }
}

function flattenFrameTree(node, depth = 0, out = []) {
  if (!node?.frame) return out
  out.push({
    frameId: node.frame.id,
    parentFrameId: node.frame.parentId || null,
    url: node.frame.url || "",
    name: node.frame.name || "",
    depth,
  })
  for (const child of node.childFrames || []) {
    flattenFrameTree(child, depth + 1, out)
  }
  return out
}

async function getFrameInfos(tabId) {
  const tree = await sendDebuggerCommand(tabId, "Page.getFrameTree")
  return flattenFrameTree(tree.frameTree || tree)
}

async function evaluateInExecutionContext(tabId, contextId, expression) {
  const result = await sendDebuggerCommand(tabId, "Runtime.evaluate", {
    expression,
    contextId,
    returnByValue: true,
    awaitPromise: true,
    allowUnsafeEvalBlockedByCSP: true,
  })
  if (result?.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || "Debugger evaluation failed")
  }
  return result?.result?.value ?? null
}

async function collectDebuggerFramePayloads(tabId, expression) {
  const state = await ensureDebuggerAttached(tabId)
  if (!state.attached) {
    throw new Error(state.unavailableReason || "Debugger not attached")
  }

  let frameInfos = await getFrameInfos(tabId)
  const expectedFrameIds = new Set(frameInfos.map((frame) => frame.frameId))
  const waitUntil = Date.now() + 500
  while (Date.now() < waitUntil) {
    let ready = 0
    for (const frameId of expectedFrameIds) {
      if (state.frameContexts.has(frameId)) ready++
    }
    if (ready >= expectedFrameIds.size || ready > 0) break
    await new Promise((resolve) => setTimeout(resolve, 50))
    frameInfos = await getFrameInfos(tabId)
  }

  const payloads = []
  for (const frame of frameInfos) {
    const ctx = state.frameContexts.get(frame.frameId)
    if (!ctx?.contextId) continue
    try {
      const value = await evaluateInExecutionContext(tabId, ctx.contextId, expression)
      if (value && typeof value === "object") {
        payloads.push({ ...frame, value })
      }
    } catch {}
  }
  return payloads
}

async function collectCrossOriginFrameText(tabId, limit, pattern, flags) {
  const frames = await collectDebuggerFramePayloads(tabId, buildFrameTextExpression())
  let remaining = Math.max(0, Number.isFinite(limit) ? limit : 20000)
  const summaries = []
  const combinedParts = []

  for (const frame of frames) {
    const value = frame.value || {}
    const header = `[Frame depth=${frame.depth} url=${value.url || frame.url || ""}]`
    const rawText = typeof value.text === "string" ? value.text : ""
    const available = remaining > 0 ? rawText.slice(0, remaining) : ""
    summaries.push({
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      depth: frame.depth,
      url: value.url || frame.url || "",
      title: value.title || "",
      text: available,
    })
    if (available) {
      combinedParts.push(header)
      combinedParts.push(available)
      remaining = Math.max(0, remaining - available.length)
    }
  }

  const text = combinedParts.join("\n\n")
  return {
    url: summaries[0]?.url || "",
    title: summaries[0]?.title || "",
    text,
    matches: buildMatches(text, pattern, flags),
    frames: summaries,
  }
}

async function collectCrossOriginSnapshot(tabId) {
  const frames = await collectDebuggerFramePayloads(tabId, buildFrameSnapshotExpression())
  const frameSummaries = []
  const nodes = []
  const links = []
  const textParts = []

  for (const frame of frames) {
    const value = frame.value || {}
    frameSummaries.push({
      frameId: frame.frameId,
      parentFrameId: frame.parentFrameId,
      depth: frame.depth,
      url: value.url || frame.url || "",
      title: value.title || "",
    })
    if (typeof value.text === "string" && value.text.trim()) {
      textParts.push(`[Frame depth=${frame.depth} url=${value.url || frame.url || ""}]`)
      textParts.push(value.text)
    }
    for (const node of Array.isArray(value.nodes) ? value.nodes : []) {
      nodes.push({
        ...node,
        uid: `${frame.frameId}:${node.uid}`,
        frameId: frame.frameId,
        frameUrl: value.url || frame.url || "",
        frameTitle: value.title || "",
      })
    }
    for (const link of Array.isArray(value.links) ? value.links : []) {
      links.push({
        ...link,
        frameId: frame.frameId,
        frameUrl: value.url || frame.url || "",
      })
    }
  }

  return {
    url: frameSummaries[0]?.url || "",
    title: frameSummaries[0]?.title || "",
    text: textParts.join("\n\n").slice(0, 20000),
    nodes: nodes.slice(0, 2000),
    links: links.slice(0, 500),
    frames: frameSummaries,
  }
}

function normalizeHarHeaderPairs(headers) {
  const out = []
  if (!headers || typeof headers !== "object") return out
  for (const [name, rawValue] of Object.entries(headers)) {
    if (!name) continue
    if (Array.isArray(rawValue)) {
      out.push({ name, value: rawValue.map((entry) => String(entry)).join(", ") })
      continue
    }
    out.push({ name, value: String(rawValue) })
  }
  return out
}

function getHarHeaderValue(headers, name) {
  const lowered = String(name || "").toLowerCase()
  for (const [key, value] of Object.entries(headers || {})) {
    if (String(key || "").toLowerCase() !== lowered) continue
    return Array.isArray(value) ? value.map((entry) => String(entry)).join(", ") : String(value)
  }
  return ""
}

function estimateHarHeaderSize(headers, firstLine) {
  const pairs = normalizeHarHeaderPairs(headers)
  let size = String(firstLine || "").length + 2
  for (const pair of pairs) {
    size += `${pair.name}: ${pair.value}`.length + 2
  }
  return size + 2
}

function utf8ByteLength(value) {
  return new TextEncoder().encode(String(value || "")).length
}

function buildTraceCategories(includeScreenshots) {
  const categories = [
    "-*",
    "devtools.timeline",
    "disabled-by-default-devtools.timeline",
    "disabled-by-default-devtools.timeline.frame",
    "blink.user_timing",
    "latencyInfo",
    "v8.execute",
  ]
  if (includeScreenshots) {
    categories.push("disabled-by-default-devtools.screenshot")
  }
  return categories.join(",")
}

function buildHarTimings(entry) {
  const timing = entry?.responseTiming || null
  if (!timing || typeof timing !== "object") {
    const total = Math.max(0, Number(entry?.finishedAt || 0) - Number(entry?.startedAt || 0))
    return { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: total, receive: 0 }
  }

  const diff = (start, end) => {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < 0 || end < start) return -1
    return end - start
  }
  const send = diff(timing.sendStart, timing.sendEnd)
  const wait = diff(timing.sendEnd, timing.receiveHeadersEnd)
  const dns = diff(timing.dnsStart, timing.dnsEnd)
  const connect = diff(timing.connectStart, timing.connectEnd)
  const ssl = diff(timing.sslStart, timing.sslEnd)
  const receive =
    Number.isFinite(entry?.finishedAt) && Number.isFinite(entry?.startedAt) && Number.isFinite(wait) && Number.isFinite(send)
      ? Math.max(0, Number(entry.finishedAt) - Number(entry.startedAt) - Math.max(0, send) - Math.max(0, wait))
      : 0
  return {
    blocked: -1,
    dns,
    connect,
    ssl,
    send: send < 0 ? 0 : send,
    wait: wait < 0 ? 0 : wait,
    receive,
  }
}

function buildHarEntry(entry, pageRef) {
  const url = String(entry?.url || "")
  let parsedUrl = null
  try {
    parsedUrl = new URL(url)
  } catch {}
  const requestHeaders = entry?.requestHeaders && typeof entry.requestHeaders === "object" ? entry.requestHeaders : {}
  const responseHeaders = entry?.responseHeaders && typeof entry.responseHeaders === "object" ? entry.responseHeaders : {}
  const timings = buildHarTimings(entry)
  const startedDateTime =
    Number.isFinite(entry?.wallTime) && entry.wallTime > 0
      ? new Date(entry.wallTime * 1000).toISOString()
      : Number.isFinite(entry?.startedAt)
        ? new Date(entry.startedAt).toISOString()
        : new Date().toISOString()
  const totalTime =
    [timings.send, timings.wait, timings.receive, timings.dns, timings.connect]
      .filter((value) => Number.isFinite(value) && value >= 0)
      .reduce((sum, value) => sum + value, 0)

  return {
    pageref: pageRef,
    startedDateTime,
    time: totalTime,
    request: {
      method: entry?.method || "GET",
      url,
      httpVersion: entry?.protocol || "HTTP/1.1",
      cookies: [],
      headers: normalizeHarHeaderPairs(requestHeaders),
      queryString: parsedUrl
        ? Array.from(parsedUrl.searchParams.entries()).map(([name, value]) => ({ name, value }))
        : [],
      postData: entry?.postData
        ? {
            mimeType: getHarHeaderValue(requestHeaders, "content-type") || "application/octet-stream",
            text: String(entry.postData),
          }
        : undefined,
      headersSize: estimateHarHeaderSize(requestHeaders, `${entry?.method || "GET"} ${parsedUrl?.pathname || url} HTTP/1.1`),
      bodySize: entry?.hasPostData ? utf8ByteLength(entry.postData || "") : 0,
    },
    response: {
      status: Number.isFinite(entry?.status) ? entry.status : 0,
      statusText: entry?.statusText || "",
      httpVersion: entry?.protocol || "HTTP/1.1",
      cookies: [],
      headers: normalizeHarHeaderPairs(responseHeaders),
      content: {
        size: Number.isFinite(entry?.encodedDataLength) ? entry.encodedDataLength : 0,
        mimeType: entry?.mimeType || "",
      },
      redirectURL: getHarHeaderValue(responseHeaders, "location"),
      headersSize: estimateHarHeaderSize(
        responseHeaders,
        `${entry?.protocol || "HTTP/1.1"} ${Number.isFinite(entry?.status) ? entry.status : 0} ${entry?.statusText || ""}`
      ),
      bodySize: Number.isFinite(entry?.encodedDataLength) ? entry.encodedDataLength : 0,
    },
    cache: {},
    timings,
    serverIPAddress: entry?.remoteIPAddress || undefined,
    _codex: {
      requestId: entry?.requestId || "",
      resourceType: entry?.resourceType || "",
      failed: entry?.failed === true,
      errorText: entry?.errorText || "",
      blockedReason: entry?.blockedReason || "",
      fromServiceWorker: entry?.fromServiceWorker === true,
      fromDiskCache: entry?.fromDiskCache === true,
    },
  }
}

if (chrome.debugger?.onEvent) {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const state = debuggerState.get(source.tabId)
    if (!state) return

    if (method === "Runtime.executionContextCreated") {
      const context = params?.context
      const auxData = context?.auxData || {}
      if (auxData?.frameId && auxData?.isDefault) {
        state.frameContexts.set(auxData.frameId, {
          contextId: context.id,
          frameId: auxData.frameId,
          origin: context.origin || "",
          name: context.name || "",
        })
      }
      return
    }

    if (method === "Runtime.executionContextDestroyed") {
      const executionContextId = params?.executionContextId
      if (executionContextId != null) {
        for (const [frameId, ctx] of state.frameContexts.entries()) {
          if (ctx.contextId === executionContextId) {
            state.frameContexts.delete(frameId)
          }
        }
      }
      return
    }

    if (method === "Runtime.executionContextsCleared") {
      state.frameContexts.clear()
      return
    }

    if (method === "Tracing.dataCollected") {
      const traceCapture = state.traceCapture
      if (!traceCapture || !Array.isArray(params?.value)) return
      traceCapture.events.push(...params.value)
      return
    }

    if (method === "Tracing.tracingComplete") {
      const traceCapture = state.traceCapture
      if (!traceCapture) return
      traceCapture.phase = "completed"
      if (typeof traceCapture.resolve === "function") {
        traceCapture.resolve()
      }
      return
    }

    if (method === "Runtime.consoleAPICalled") {
      if (state.consoleMessages.length >= MAX_LOG_ENTRIES) {
        state.consoleMessages.shift()
      }
      state.consoleMessages.push({
        type: params.type,
        text: params.args.map((a) => a.value ?? a.description ?? "").join(" "),
        timestamp: Date.now(),
        source: params.stackTrace?.callFrames?.[0]?.url,
        line: params.stackTrace?.callFrames?.[0]?.lineNumber,
      })
    }

    if (method === "Runtime.exceptionThrown") {
      if (state.pageErrors.length >= MAX_LOG_ENTRIES) {
        state.pageErrors.shift()
      }
      state.pageErrors.push({
        message: params.exceptionDetails.text,
        source: params.exceptionDetails.url,
        line: params.exceptionDetails.lineNumber,
        column: params.exceptionDetails.columnNumber,
        stack: params.exceptionDetails.exception?.description,
        timestamp: Date.now(),
      })
      return
    }

    if (method === "Network.requestWillBeSent") {
      const requestId = params?.requestId
      if (!requestId) return
      let entry = state.networkById.get(requestId)
      if (params?.redirectResponse && entry) {
        entry.status = params.redirectResponse.status
        entry.statusText = params.redirectResponse.statusText
        entry.mimeType = params.redirectResponse.mimeType || entry.mimeType || ""
        entry.remoteIPAddress = params.redirectResponse.remoteIPAddress || entry.remoteIPAddress || ""
        entry.responseHeaders = params.redirectResponse.headers || entry.responseHeaders || {}
        entry.encodedDataLength = params.redirectResponse.encodedDataLength ?? entry.encodedDataLength
        entry.protocol = params.redirectResponse.protocol || entry.protocol || ""
        entry.responseTiming = params.redirectResponse.timing || entry.responseTiming || null
        entry.finished = true
        entry.failed = false
        entry.finishedAt = Date.now()
      }
      if (!entry) {
        entry = {
          requestId,
          startedAt: Date.now(),
        }
        state.networkById.set(requestId, entry)
        pushLimited(state.networkRequests, MAX_NETWORK_ENTRIES, entry)
        while (state.networkRequests.length > MAX_NETWORK_ENTRIES) {
          const removed = state.networkRequests.shift()
          if (removed?.requestId) state.networkById.delete(removed.requestId)
        }
      }
      entry.url = params?.request?.url || entry.url || ""
      entry.method = params?.request?.method || entry.method || ""
      entry.resourceType = params?.type || entry.resourceType || ""
      entry.frameId = params?.frameId || entry.frameId || ""
      entry.documentURL = params?.documentURL || entry.documentURL || ""
      entry.hasPostData = !!params?.request?.hasPostData
      entry.postData = typeof params?.request?.postData === "string" ? params.request.postData : entry.postData
      entry.requestHeaders = params?.request?.headers || entry.requestHeaders || {}
      entry.timestamp = params?.timestamp || entry.timestamp || 0
      entry.wallTime = params?.wallTime || entry.wallTime || 0
      if (params?.redirectResponse) {
        entry.redirectedFrom = {
          status: params.redirectResponse.status,
          statusText: params.redirectResponse.statusText,
          url: params.redirectResponse.url,
        }
      }
      if (state.harCapture?.active) {
        let harEntry = state.harCapture.entriesById.get(requestId)
        if (params?.redirectResponse && harEntry) {
          harEntry.status = params.redirectResponse.status
          harEntry.statusText = params.redirectResponse.statusText
          harEntry.mimeType = params.redirectResponse.mimeType || harEntry.mimeType || ""
          harEntry.remoteIPAddress = params.redirectResponse.remoteIPAddress || harEntry.remoteIPAddress || ""
          harEntry.responseHeaders = params.redirectResponse.headers || harEntry.responseHeaders || {}
          harEntry.encodedDataLength = params.redirectResponse.encodedDataLength ?? harEntry.encodedDataLength
          harEntry.protocol = params.redirectResponse.protocol || harEntry.protocol || ""
          harEntry.responseTiming = params.redirectResponse.timing || harEntry.responseTiming || null
          harEntry.finished = true
          harEntry.failed = false
          harEntry.finishedAt = Date.now()
          state.harCapture.completedEntries.push(harEntry)
          state.harCapture.entriesById.delete(requestId)
          harEntry = null
        }
        if (!harEntry) {
          harEntry = {
            requestId,
            startedAt: Date.now(),
          }
          state.harCapture.entriesById.set(requestId, harEntry)
        }
        harEntry.url = params?.request?.url || harEntry.url || ""
        harEntry.method = params?.request?.method || harEntry.method || ""
        harEntry.resourceType = params?.type || harEntry.resourceType || ""
        harEntry.frameId = params?.frameId || harEntry.frameId || ""
        harEntry.documentURL = params?.documentURL || harEntry.documentURL || ""
        harEntry.hasPostData = !!params?.request?.hasPostData
        harEntry.postData = typeof params?.request?.postData === "string" ? params.request.postData : harEntry.postData
        harEntry.requestHeaders = params?.request?.headers || harEntry.requestHeaders || {}
        harEntry.timestamp = params?.timestamp || harEntry.timestamp || 0
        harEntry.wallTime = params?.wallTime || harEntry.wallTime || 0
      }
      return
    }

    if (method === "Network.responseReceived") {
      const requestId = params?.requestId
      if (!requestId) return
      const entry = state.networkById.get(requestId)
      if (!entry) return
      entry.status = params?.response?.status
      entry.statusText = params?.response?.statusText
      entry.mimeType = params?.response?.mimeType || ""
      entry.protocol = params?.response?.protocol || ""
      entry.remoteIPAddress = params?.response?.remoteIPAddress || ""
      entry.fromDiskCache = !!params?.response?.fromDiskCache
      entry.fromServiceWorker = !!params?.response?.fromServiceWorker
      entry.responseHeaders = params?.response?.headers || {}
      entry.responseTiming = params?.response?.timing || entry.responseTiming || null
      entry.encodedDataLength = params?.response?.encodedDataLength ?? entry.encodedDataLength
      if (state.harCapture?.active) {
        const harEntry = state.harCapture.entriesById.get(requestId)
        if (harEntry) {
          harEntry.status = params?.response?.status
          harEntry.statusText = params?.response?.statusText
          harEntry.mimeType = params?.response?.mimeType || ""
          harEntry.protocol = params?.response?.protocol || ""
          harEntry.remoteIPAddress = params?.response?.remoteIPAddress || ""
          harEntry.fromDiskCache = !!params?.response?.fromDiskCache
          harEntry.fromServiceWorker = !!params?.response?.fromServiceWorker
          harEntry.responseHeaders = params?.response?.headers || {}
          harEntry.responseTiming = params?.response?.timing || harEntry.responseTiming || null
          harEntry.encodedDataLength = params?.response?.encodedDataLength ?? harEntry.encodedDataLength
        }
      }
      return
    }

    if (method === "Network.loadingFinished") {
      const requestId = params?.requestId
      if (!requestId) return
      const entry = state.networkById.get(requestId)
      if (!entry) return
      entry.finished = true
      entry.failed = false
      entry.encodedDataLength = params?.encodedDataLength ?? entry.encodedDataLength
      entry.finishedAt = Date.now()
      if (state.harCapture?.active) {
        const harEntry = state.harCapture.entriesById.get(requestId)
        if (harEntry) {
          harEntry.finished = true
          harEntry.failed = false
          harEntry.encodedDataLength = params?.encodedDataLength ?? harEntry.encodedDataLength
          harEntry.finishedAt = Date.now()
          state.harCapture.completedEntries.push(harEntry)
          state.harCapture.entriesById.delete(requestId)
        }
      }
      return
    }

    if (method === "Network.loadingFailed") {
      const requestId = params?.requestId
      if (!requestId) return
      const entry = state.networkById.get(requestId)
      if (!entry) return
      entry.finished = true
      entry.failed = true
      entry.errorText = params?.errorText || ""
      entry.canceled = !!params?.canceled
      entry.blockedReason = params?.blockedReason || ""
      entry.finishedAt = Date.now()
      if (state.harCapture?.active) {
        const harEntry = state.harCapture.entriesById.get(requestId)
        if (harEntry) {
          harEntry.finished = true
          harEntry.failed = true
          harEntry.errorText = params?.errorText || ""
          harEntry.canceled = !!params?.canceled
          harEntry.blockedReason = params?.blockedReason || ""
          harEntry.finishedAt = Date.now()
          state.harCapture.completedEntries.push(harEntry)
          state.harCapture.entriesById.delete(requestId)
        }
      }
      return
    }

    if (method === "Fetch.requestPaused") {
      const pausedRequestId = params?.requestId
      if (!pausedRequestId) return
      const requestUrl = params?.request?.url || ""
      const matchedRule = Array.isArray(state.routeRules)
        ? state.routeRules.find((rule) => matchesRoutePattern(requestUrl, rule.pattern))
        : null

      if (!matchedRule) {
        sendDebuggerCommand(source.tabId, "Fetch.continueRequest", { requestId: pausedRequestId }).catch(() => {})
        return
      }

      if (matchedRule.action === "mock") {
        const headers = []
        if (matchedRule.contentType) {
          headers.push({ name: "Content-Type", value: String(matchedRule.contentType) })
        }
        if (matchedRule.headers && typeof matchedRule.headers === "object") {
          for (const [name, value] of Object.entries(matchedRule.headers)) {
            if (!name) continue
            headers.push({ name, value: String(value) })
          }
        }
        const bodyText =
          typeof matchedRule.body === "string"
            ? matchedRule.body
            : JSON.stringify(matchedRule.responseBody ?? {})
        sendDebuggerCommand(source.tabId, "Fetch.fulfillRequest", {
          requestId: pausedRequestId,
          responseCode: Number.isFinite(matchedRule.status) ? matchedRule.status : 200,
          responseHeaders: headers,
          body: encodeBase64Utf8(bodyText),
        }).catch(() => {
          sendDebuggerCommand(source.tabId, "Fetch.continueRequest", { requestId: pausedRequestId }).catch(() => {})
        })
        return
      }

      sendDebuggerCommand(source.tabId, "Fetch.failRequest", {
        requestId: pausedRequestId,
        errorReason: "Aborted",
      }).catch(() => {
        sendDebuggerCommand(source.tabId, "Fetch.continueRequest", { requestId: pausedRequestId }).catch(() => {})
      })
      return
    }

    if (method === "Page.javascriptDialogOpening") {
      pushLimited(state.dialogs, MAX_DIALOG_ENTRIES, {
        type: params?.type || "alert",
        message: params?.message || "",
        defaultPrompt: params?.defaultPrompt || "",
        hasBrowserHandler: !!params?.hasBrowserHandler,
        timestamp: Date.now(),
      })
    }
  })
}

if (chrome.debugger?.onDetach) {
  chrome.debugger.onDetach.addListener((source) => {
    if (debuggerState.has(source.tabId)) {
      const state = debuggerState.get(source.tabId)
      state.attached = false
      if (state.traceCapture?.reject) {
        state.traceCapture.reject(new Error("Debugger detached while trace capture was active"))
      }
      state.traceCapture = null
      state.harCapture = null
      state.frameContexts.clear()
      state.networkById.clear()
      state.dialogs = []
    }
  })
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (debuggerState.has(tabId)) {
    if (chrome.debugger?.detach) chrome.debugger.detach({ tabId }).catch(() => {})
    debuggerState.delete(tabId)
  }
})

if (chrome.windows?.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener(() => {
    scheduleHostMetadataSync(0)
  })
}

if (chrome.windows?.onCreated) {
  chrome.windows.onCreated.addListener(() => {
    scheduleHostMetadataSync()
  })
}

if (chrome.windows?.onRemoved) {
  chrome.windows.onRemoved.addListener(() => {
    scheduleHostMetadataSync()
  })
}

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => {
    scheduleHostMetadataSync(0)
  })
}

if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
    if (!changeInfo || (!("status" in changeInfo) && !("title" in changeInfo) && !("url" in changeInfo))) return
    scheduleHostMetadataSync()
  })
}

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.25 })

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!isConnected) connect().catch(() => {})
    else scheduleHostMetadataSync()
  }
})

async function connect() {
  if (connectPromise) return await connectPromise

  connectPromise = (async () => {
    if (port && isConnected) {
      if (await syncHostMetadata()) {
        return true
      }
      try {
        port.disconnect()
      } catch {}
      port = null
      isConnected = false
    }

    if (port) {
      try {
        port.disconnect()
      } catch {}
      port = null
    }

    const nativeMessagingAllowed = await hasNativeMessagingPermission()
    if (!nativeMessagingAllowed) {
      isConnected = false
      updateBadge(false)
      if (!nativePermissionHintLogged) {
        nativePermissionHintLogged = true
        console.log(`[Real Browser MCP] Native messaging permission not granted. ${PERMISSION_HINT}`)
      }
      return false
    }

    nativePermissionHintLogged = false

    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME)

      port.onMessage.addListener((message) => {
        handleMessage(message).catch((e) => {
          console.error("[Real Browser MCP] Message handler error:", e)
        })
      })

      port.onDisconnect.addListener(() => {
        isConnected = false
        port = null
        updateBadge(false)

        const err = chrome.runtime.lastError
        if (err?.message) {
          connectionAttempts++
          if (connectionAttempts === 1) {
            console.log("[Real Browser MCP] Native host not available. Run: npx real-browser-mcp install")
          } else if (connectionAttempts % 20 === 0) {
            console.log("[Real Browser MCP] Still waiting for native host...")
          }
        }
      })

      const helloSent = await syncHostMetadata()
      if (!helloSent) {
        throw new Error("Failed to send extension hello to native host")
      }
      isConnected = true
      connectionAttempts = 0
      updateBadge(true)
      return true
    } catch (e) {
      isConnected = false
      if (port) {
        try {
          port.disconnect()
        } catch {}
      }
      port = null
      updateBadge(false)
      console.error("[Real Browser MCP] connectNative failed:", e)
      return false
    }
  })()

  try {
    return await connectPromise
  } finally {
    connectPromise = null
  }
}

function updateBadge(connected) {
  chrome.action.setBadgeText({ text: connected ? "▶" : "" })
  chrome.action.setBadgeBackgroundColor({ color: connected ? "#1f4a73" : "#ef4444" })
}

function send(message) {
  if (!port) return false
  try {
    port.postMessage(message)
    return true
  } catch {
    return false
  }
}

async function handleMessage(message) {
  if (!message || typeof message !== "object") return

  if (message.type === "tool_request") {
    await handleToolRequest(message)
  } else if (message.type === "ping") {
    send({ type: "pong" })
  }
}

async function handleToolRequest(request) {
  const { id, tool, args } = request

  try {
    const result = await executeTool(tool, args || {})
    send({ type: "tool_response", id, result })
  } catch (error) {
    send({
      type: "tool_response",
      id,
      error: { content: error?.message || String(error) },
    })
  }
}

async function executeTool(toolName, args) {
  const tools = {
    status: toolStatus,
    get_active_tab: toolGetActiveTab,
    get_tabs: toolGetTabs,
    focus_tab_window: toolFocusTabWindow,
    open_tab: toolOpenTab,
    close_tab: toolCloseTab,
    navigate: toolNavigate,
    click: toolClick,
    click_once: async ({ tabId, selector, sourceUrl }) => {
      if (!Number.isInteger(tabId)) throw new Error("click_once requires a tab");
      const result = await runInPage(tabId, "click_once", { selector, sourceUrl })
      if (!result?.ok) throw new Error(result?.error || "Submission click failed")
      return { tabId, content: result }
    },
    hover: toolHover,
    type: toolType,
    press_key: toolPressKey,
    select: toolSelect,
    check: toolCheck,
    uncheck: toolUncheck,
    focus: toolFocus,
    blur: toolBlur,
    drag: toolDrag,
    evaluate: toolEvaluate,
    handle_dialog: toolHandleDialog,
    screenshot: toolScreenshot,
    snapshot: toolSnapshot,
    query: toolQuery,
    extract: toolExtract,
    scroll: toolScroll,
    wait: toolWait,
    download: toolDownload,
    list_downloads: toolListDownloads,
    set_file_input: toolSetFileInput,
    highlight: toolHighlight,
    console: toolConsole,
    errors: toolErrors,
    cookies_get: toolCookiesGet,
    cookies_set: toolCookiesSet,
    cookies_clear: toolCookiesClear,
    storage_state_export: toolStorageStateExport,
    storage_state_import: toolStorageStateImport,
    emulate: toolEmulate,
    network_list: toolNetworkList,
    route: toolRoute,
    trace_start: toolTraceStart,
    trace_stop: toolTraceStop,
    har_start: toolHarStart,
    har_stop: toolHarStop,
  }

  const fn = tools[toolName]
  if (!fn) throw new Error(`Unknown tool: ${toolName}`)
  return await fn(args)
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error("No active tab found")
  return tab
}

async function getTabById(tabId) {
  return tabId ? await chrome.tabs.get(tabId) : await getActiveTab()
}

async function runInPage(tabId, command, args) {
  const hasHostAccess = await hasHostAccessPermission()
  if (!hasHostAccess) {
    throw new Error(`Site access permission not granted. ${PERMISSION_HINT}`)
  }

  try {
    const result = await chrome.scripting.executeScript({
      target: { tabId },
      func: pageOps,
      args: [command, args || {}],
      world: "ISOLATED",
    })
    return result[0]?.result
  } catch (error) {
    const message = error?.message || String(error)
    if (message.includes("Cannot access contents of the page")) {
      throw new Error(`Site access permission not granted for this page. ${PERMISSION_HINT}`)
    }
    throw error
  }
}

async function pageOps(command, args) {
  const options = args || {}
  if (command === "click_once") {
    if (location.href !== options.sourceUrl) return { ok: false, error: "Submission page URL changed" }
    const targets = document.querySelectorAll(options.selector)
    const target = targets[0]
    if (targets.length !== 1 || !(target instanceof HTMLElement) || !target.getClientRects().length || target.matches(":disabled")) {
      return { ok: false, error: "Expected one visible, enabled submission control" }
    }
    target.click()
    return { ok: true }
  }
  const MAX_DEPTH = 6
  const DEFAULT_TIMEOUT_MS = 2000

  function safeString(value) {
    return typeof value === "string" ? value : ""
  }

  function normalizeSelectorList(selector) {
    if (Array.isArray(selector)) {
      return selector.map((s) => safeString(s).trim()).filter(Boolean)
    }
    if (typeof selector !== "string") return []
    const parts = selector
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    return parts.length ? parts : [selector.trim()].filter(Boolean)
  }

  function stripQuotes(value) {
    return safeString(value).replace(/^['"]|['"]$/g, "")
  }

  function normalizeText(value) {
    return safeString(value).replace(/\s+/g, " ").trim().toLowerCase()
  }

  function matchesText(value, target) {
    if (!target) return false
    const normTarget = normalizeText(target)
    if (!normTarget) return false
    const normValue = normalizeText(value)
    return normValue === normTarget || normValue.includes(normTarget)
  }

  function normalizeLocatorKey(key) {
    if (key === "css") return "css"
    if (key === "label" || key === "field") return "label"
    if (key === "aria" || key === "aria-label") return "aria"
    if (key === "placeholder") return "placeholder"
    if (key === "name") return "name"
    if (key === "role") return "role"
    if (key === "text") return "text"
    if (key === "id") return "id"
    if (key === "testid" || key === "test-id" || key === "data-testid") return "testid"
    if (key === "frame") return "frame"
    if (key === "nth") return "nth"
    return null
  }

  function splitLocatorChain(raw) {
    const input = safeString(raw)
    const parts = []
    let current = ""
    let quote = ""
    for (let i = 0; i < input.length; i++) {
      const char = input[i]
      const next = input[i + 1]
      if (quote) {
        current += char
        if (char === quote && input[i - 1] !== "\\") quote = ""
        continue
      }
      if ((char === '"' || char === "'") && input[i - 1] !== "\\") {
        quote = char
        current += char
        continue
      }
      if (char === ">" && next === ">") {
        if (current.trim()) parts.push(current.trim())
        current = ""
        i += 1
        continue
      }
      current += char
    }
    if (current.trim()) parts.push(current.trim())
    return parts
  }

  function parseLocator(raw) {
    const trimmed = safeString(raw).trim()
    if (!trimmed) return { kind: "css", value: "", raw: "" }
    const match = trimmed.match(/^([a-zA-Z_-]+)\s*(=|:)\s*(.+)$/)
    if (match) {
      const key = match[1].toLowerCase()
      const kind = normalizeLocatorKey(key)
      if (kind) {
        return { kind, value: stripQuotes(match[3]), raw: trimmed }
      }
    }
    return { kind: "css", value: trimmed, raw: trimmed }
  }

  function parseRoleLocator(value) {
    const trimmed = safeString(value).trim()
    if (!trimmed) return { role: "", name: "" }
    const match = trimmed.match(/^([a-z0-9_-]+)\s*(?:\[\s*name\s*=\s*(["'])(.*?)\2\s*\])?$/i)
    if (match) {
      return {
        role: safeString(match[1]).trim().toLowerCase(),
        name: safeString(match[3]).trim(),
      }
    }
    return { role: trimmed.toLowerCase(), name: "" }
  }

  function getOwnerDocument(node) {
    if (!node) return document
    if (node.nodeType === Node.DOCUMENT_NODE) return node
    return node.ownerDocument || document
  }

  function getOwnerWindow(node) {
    const doc = getOwnerDocument(node)
    return doc.defaultView || window
  }

  function queryIncludingSelf(root, selector) {
    const out = []
    if (!root || !selector) return out
    try {
      if (root.nodeType === Node.ELEMENT_NODE && typeof root.matches === "function" && root.matches(selector)) {
        out.push(root)
      }
    } catch {}
    try {
      if (typeof root.querySelectorAll === "function") {
        out.push(...root.querySelectorAll(selector))
      }
    } catch {}
    return out
  }

  function isFrameElement(el) {
    const tag = safeString(el?.tagName).toUpperCase()
    return tag === "IFRAME" || tag === "FRAME"
  }

  function getFrameDocument(frameEl) {
    if (!isFrameElement(frameEl)) return null
    try {
      return frameEl.contentDocument || frameEl.contentWindow?.document || null
    } catch {
      return null
    }
  }

  function isVisible(el) {
    if (!el) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const view = getOwnerWindow(el)
    const style = view.getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false
    return true
  }

  function deepQuerySelectorAll(sel, rootDoc) {
    const out = []
    const seen = new Set()

    function addAll(nodeList) {
      for (const el of nodeList) {
        if (!el || seen.has(el)) continue
        seen.add(el)
        out.push(el)
      }
    }

    function walkRoot(root, depth) {
      if (!root || depth > MAX_DEPTH) return
      try {
        addAll(queryIncludingSelf(root, sel))
      } catch {
        return
      }

      const tree = root.querySelectorAll ? root.querySelectorAll("*") : []
      for (const el of tree) {
        if (el.shadowRoot) {
          walkRoot(el.shadowRoot, depth + 1)
        }
      }

      const frames = root.querySelectorAll ? root.querySelectorAll("iframe, frame") : []
      for (const frame of frames) {
        const doc = getFrameDocument(frame)
        if (doc) walkRoot(doc, depth + 1)
      }
    }

    walkRoot(rootDoc || document, 0)
    return out
  }

  function getAriaLabelledByText(el, root) {
    const ids = safeString(el?.getAttribute?.("aria-labelledby")).split(/\s+/).filter(Boolean)
    if (!ids.length) return ""
    const ownerDoc = getOwnerDocument(root || el)
    const parts = []
    for (const id of ids) {
      const ref = ownerDoc.getElementById(id)
      if (ref) parts.push(ref.innerText || ref.textContent || "")
    }
    return parts.join(" ")
  }

  function findByAttribute(attr, target, allowedTags, root) {
    if (!target) return []
    const nodes = deepQuerySelectorAll(`[${attr}]`, root || document)
    return nodes.filter((el) => {
      if (Array.isArray(allowedTags) && allowedTags.length && !allowedTags.includes(el.tagName)) return false
      return matchesText(el.getAttribute(attr), target)
    })
  }

  function findByLabelText(target, root) {
    if (!target) return []
    const results = []
    const seen = new Set()
    const labels = deepQuerySelectorAll("label", root || document)
    for (const label of labels) {
      if (!matchesText(label.innerText || label.textContent || "", target)) continue
      const control = label.control || label.querySelector("input, textarea, select")
      if (control && !seen.has(control)) {
        seen.add(control)
        results.push(control)
      }
    }
    const labelled = deepQuerySelectorAll("[aria-labelledby]", root || document)
    for (const el of labelled) {
      if (!matchesText(getAriaLabelledByText(el, root), target)) continue
      if (!seen.has(el)) {
        seen.add(el)
        results.push(el)
      }
    }
    return results
  }

  function getImplicitRole(el) {
    if (!el) return ""
    const explicit = safeString(el.getAttribute?.("role")).trim().toLowerCase()
    if (explicit) return explicit.split(/\s+/)[0]
    const tag = safeString(el.tagName).toLowerCase()
    if (!tag) return ""
    if (tag === "a" && safeString(el.getAttribute?.("href")).trim()) return "link"
    if (tag === "button" || tag === "summary") return "button"
    if (tag === "textarea") return "textbox"
    if (tag === "select") return el.multiple || Number(el.size || 0) > 1 ? "listbox" : "combobox"
    if (tag === "option") return "option"
    if (tag === "li") return "listitem"
    if (tag === "tr") return "row"
    if (tag === "td") return "cell"
    if (tag === "th") return "columnheader"
    if (tag === "img") return "img"
    if (tag !== "input") return ""
    const type = safeString(el.type).toLowerCase()
    if (["button", "submit", "reset", "image"].includes(type)) return "button"
    if (type === "checkbox") return "checkbox"
    if (type === "radio") return "radio"
    if (["email", "number", "password", "search", "tel", "text", "url"].includes(type) || !type) return "textbox"
    return ""
  }

  function getAccessibleName(el, root) {
    if (!el) return ""
    const ariaLabel = safeString(el.getAttribute?.("aria-label")).trim()
    if (ariaLabel) return ariaLabel
    const labelled = getAriaLabelledByText(el, root)
    if (labelled) return labelled
    if (el.labels && el.labels.length) {
      const text = Array.from(el.labels)
        .map((label) => safeString(label.innerText || label.textContent || ""))
        .join(" ")
        .trim()
      if (text) return text
    }
    const tag = safeString(el.tagName).toLowerCase()
    if (tag === "input") {
      const type = safeString(el.type).toLowerCase()
      if (["button", "submit", "reset"].includes(type)) return safeString(el.value).trim()
      if (type === "image") {
        const alt = safeString(el.getAttribute?.("alt")).trim()
        if (alt) return alt
      }
    }
    if (tag === "img") {
      const alt = safeString(el.getAttribute?.("alt")).trim()
      if (alt) return alt
    }
    return safeString(el.innerText || el.textContent || "").trim()
  }

  function findByRole(target, root) {
    if (!target) return []
    const query = parseRoleLocator(target)
    if (!query.role) return []
    const nodes = deepQuerySelectorAll("*", root || document)
    return nodes.filter((el) => {
      if (!matchesText(getImplicitRole(el), query.role)) return false
      if (query.name && !matchesText(getAccessibleName(el, root), query.name)) return false
      return true
    })
  }

  function findByName(target, root) {
    return findByAttribute("name", target, null, root)
  }

  function findByTestId(target, root) {
    if (!target) return []
    const attrs = ["data-testid", "data-test-id", "data-qa", "testid"]
    const results = []
    const seen = new Set()
    for (const attr of attrs) {
      for (const el of findByAttribute(attr, target, null, root)) {
        if (seen.has(el)) continue
        seen.add(el)
        results.push(el)
      }
    }
    return results
  }

  function findByText(target, root) {
    if (!target) return []
    const results = []
    const seen = new Set()
    const candidates = deepQuerySelectorAll(
      "button, a, label, option, summary, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='option'], [role='listitem'], [role='row'], [tabindex]",
      root || document
    )
    for (const el of candidates) {
      if (!matchesText(el.innerText || el.textContent || "", target)) continue
      if (!seen.has(el)) {
        seen.add(el)
        results.push(el)
      }
    }

    const generic = deepQuerySelectorAll("div, span, li, article", root || document)
    for (const el of generic) {
      if (!matchesText(el.innerText || el.textContent || "", target)) continue
      const style = getOwnerWindow(el).getComputedStyle(el)
      const likelyInteractive =
        !!el.getAttribute("onclick") ||
        !!el.getAttribute("role") ||
        el.tabIndex >= 0 ||
        style.cursor === "pointer"
      if (!likelyInteractive) continue
      if (!seen.has(el)) {
        seen.add(el)
        results.push(el)
      }
    }

    const inputs = deepQuerySelectorAll("input[type='button'], input[type='submit'], input[type='reset']", root || document)
    for (const el of inputs) {
      if (!matchesText(el.value || "", target)) continue
      if (!seen.has(el)) {
        seen.add(el)
        results.push(el)
      }
    }
    return results
  }

  function resolveLocator(locator, root) {
    if (locator.kind === "css") {
      const value = safeString(locator.value)
      if (!value) return []
      const direct = deepQuerySelectorAll(value, root || document)
      if (direct.length) return direct
      if (/^#[^\s>+~,[\]]+$/.test(value)) {
        const rawId = value.slice(1)
        const escaped = window.CSS && window.CSS.escape ? window.CSS.escape(rawId) : rawId.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
        if (escaped && escaped !== rawId) {
          return deepQuerySelectorAll(`#${escaped}`, root || document)
        }
      }
      return direct
    }

    if (locator.kind === "label") return findByLabelText(locator.value, root)
    if (locator.kind === "aria") return findByAttribute("aria-label", locator.value, null, root)
    if (locator.kind === "placeholder") return findByAttribute("placeholder", locator.value, ["INPUT", "TEXTAREA"], root)
    if (locator.kind === "name") return findByName(locator.value, root)
    if (locator.kind === "role") return findByRole(locator.value, root)
    if (locator.kind === "text") return findByText(locator.value, root)
    if (locator.kind === "testid") return findByTestId(locator.value, root)

    if (locator.kind === "id") {
      const idValue = safeString(locator.value).trim()
      if (!idValue) return []
      const escaped = window.CSS && window.CSS.escape ? window.CSS.escape(idValue) : idValue.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
      return deepQuerySelectorAll(`#${escaped}`, root || document)
    }

    return []
  }

  function uniqueElements(elements) {
    const seen = new Set()
    const out = []
    for (const el of elements || []) {
      if (!el || seen.has(el)) continue
      seen.add(el)
      out.push(el)
    }
    return out
  }

  function resolveLocatorChain(selector) {
    const chain = splitLocatorChain(selector).map(parseLocator).filter((step) => step && step.value)
    if (!chain.length) {
      const locator = parseLocator(selector)
      return { selectorUsed: locator.raw, matches: resolveLocator(locator, document) }
    }

    let contexts = [document]
    let matches = []
    for (const locator of chain) {
      if (locator.kind === "nth") {
        const rawIndex = Number.parseInt(locator.value, 10)
        const normalizedIndex = Number.isFinite(rawIndex) ? rawIndex : -1
        const offset = normalizedIndex >= 0 ? normalizedIndex : matches.length + normalizedIndex
        const chosen = offset >= 0 ? matches[offset] : null
        matches = chosen ? [chosen] : []
        contexts = matches.length ? matches : contexts
        continue
      }

      if (locator.kind === "frame") {
        const innerLocator = parseLocator(locator.value)
        const frameMatches = uniqueElements(
          contexts.flatMap((root) =>
            resolveLocator(innerLocator, root).filter((candidate) => isFrameElement(candidate))
          )
        )
        matches = frameMatches
        contexts = frameMatches.map((frame) => getFrameDocument(frame)).filter(Boolean)
        continue
      }

      matches = uniqueElements(contexts.flatMap((root) => resolveLocator(locator, root)))
      contexts = matches.length ? matches : []
    }

    return { selectorUsed: selector, matches }
  }

  function resolveMatchesOnce(selectors, index) {
    for (const sel of selectors) {
      const locator = parseLocator(sel)
      if (!locator.value) continue
      const resolved = resolveLocatorChain(sel)
      const matches = resolved.matches
      if (!matches.length) continue
      const visible = matches.filter(isVisible)
      const chosen = visible[index] || matches[index] || null
      return { selectorUsed: resolved.selectorUsed || locator.raw, matches, chosen }
    }
    return { selectorUsed: selectors[0] || "", matches: [], chosen: null }
  }

  async function resolveMatches(selectors, index, timeoutMs, pollMs) {
    let match = resolveMatchesOnce(selectors, index)
    if (timeoutMs > 0) {
      const start = Date.now()
      while (!match.matches.length && Date.now() - start < timeoutMs) {
        await new Promise((r) => setTimeout(r, pollMs))
        match = resolveMatchesOnce(selectors, index)
      }
    }
    return match
  }

  function getClickablePoint(el) {
    const target = resolveClickTarget(el) || el
    const ownerDoc = getOwnerDocument(target)
    const ownerView = getOwnerWindow(target)
    const rect = target.getBoundingClientRect()
    const clampPoint = (x, y) => ({
      x: Math.min(Math.max(x, 0), Math.max(0, ownerView.innerWidth - 1)),
      y: Math.min(Math.max(y, 0), Math.max(0, ownerView.innerHeight - 1)),
    })
    const candidates = [
      clampPoint(rect.left + rect.width / 2, rect.top + rect.height / 2),
      clampPoint(rect.left + rect.width * 0.25, rect.top + rect.height * 0.5),
      clampPoint(rect.left + rect.width * 0.75, rect.top + rect.height * 0.5),
      clampPoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.25),
      clampPoint(rect.left + rect.width * 0.5, rect.top + rect.height * 0.75),
    ]
    const chosen =
      candidates.find((point) => {
        try {
          const hit = ownerDoc.elementFromPoint(point.x, point.y)
          return hit === target || target.contains(hit) || (typeof hit?.contains === "function" && hit.contains(target))
        } catch {
          return false
        }
      }) || candidates[0]
    return {
      x: chosen.x,
      y: chosen.y,
      rect: {
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      },
      retargeted: target !== el,
    }
  }

  function getAssociatedLabel(el) {
    if (!el) return null
    const ownerDoc = getOwnerDocument(el)
    if (el.labels && el.labels.length) return el.labels[0]
    if (typeof el.closest === "function") {
      const wrappingLabel = el.closest("label")
      if (wrappingLabel) return wrappingLabel
    }
    const id = safeString(el.id).trim()
    if (!id) return null
    const escaped = window.CSS && window.CSS.escape ? window.CSS.escape(id) : id.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
    return ownerDoc.querySelector(`label[for="${escaped}"]`)
  }

  function isTinyRect(el) {
    if (!el) return true
    const rect = el.getBoundingClientRect()
    return rect.width < 8 || rect.height < 8
  }

  function isSemanticClickTarget(el) {
    if (!el) return false
    if (["A", "BUTTON", "SUMMARY", "SELECT", "TEXTAREA"].includes(el.tagName)) return true
    if (el.tagName === "INPUT") {
      const type = safeString(el.type).toLowerCase()
      return !["hidden"].includes(type)
    }
    const role = safeString(el.getAttribute?.("role")).toLowerCase()
    return ["button", "link", "tab", "menuitem", "option", "switch", "checkbox", "radio"].includes(role)
  }

  function resolveClickTarget(el) {
    if (!el) return null
    const label = getAssociatedLabel(el)
    const ancestor =
      typeof el.closest === "function"
        ? el.closest(
            "label, button, a[href], summary, [role='button'], [role='link'], [role='radio'], [role='checkbox'], [role='switch']"
          )
        : null

    if ((el.tagName === "SPAN" || el.tagName === "I" || el.tagName === "STRONG") && ancestor && ancestor !== el && isVisible(ancestor)) {
      return ancestor
    }

    if (el.tagName === "INPUT") {
      const type = safeString(el.type).toLowerCase()
      if ((type === "radio" || type === "checkbox") && label && isVisible(label)) {
        return label
      }
      if (type === "file" && ancestor && ancestor !== el && isVisible(ancestor)) {
        return ancestor
      }
    }

    if (!isVisible(el) || isTinyRect(el)) {
      if (label && isVisible(label)) return label
      if (ancestor && ancestor !== el && isVisible(ancestor)) return ancestor
    }

    if (!isSemanticClickTarget(el) && ancestor && ancestor !== el && isVisible(ancestor)) {
      return ancestor
    }

    return el
  }

  function getDownloadMetadata(el) {
    if (!el) return { href: "", download: "", text: "" }
    const resolved = resolveClickTarget(el) || el
    const link =
      (typeof resolved.closest === "function" && resolved.closest("a[href]")) ||
      (resolved.tagName === "A" ? resolved : null) ||
      (typeof el.closest === "function" && el.closest("a[href]")) ||
      (el.tagName === "A" ? el : null)
    const source = link || el
    return {
      href: safeString(source?.href || source?.getAttribute?.("href") || ""),
      download: safeString(source?.getAttribute?.("download") || ""),
      target: safeString(source?.target || source?.getAttribute?.("target") || ""),
      tag: safeString(source?.tagName).toLowerCase(),
      text: safeString(source?.innerText || source?.textContent || "").trim().slice(0, 200),
    }
  }

  function isEnabled(el) {
    if (!el) return false
    if (el.disabled) return false
    const ariaDisabled = safeString(el.getAttribute?.("aria-disabled")).toLowerCase()
    return ariaDisabled !== "true"
  }

  function isEditable(el) {
    if (!el || !isEnabled(el)) return false
    if (el.isContentEditable) return true
    if (el.tagName === "TEXTAREA") return !el.readOnly
    if (el.tagName !== "INPUT") return false
    const type = safeString(el.type).toLowerCase()
    if (["button", "submit", "reset", "checkbox", "radio", "file", "hidden", "image"].includes(type)) return false
    return !el.readOnly
  }

  async function waitForStabilityTick(timeoutMs = 120) {
    await new Promise((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        resolve()
      }
      const timer = setTimeout(done, Math.max(16, Number(timeoutMs) || 120))
      try {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          clearTimeout(timer)
          done()
        }))
      } catch {
        clearTimeout(timer)
        setTimeout(done, 32)
      }
    })
  }

  async function isStable(el) {
    if (!el || !el.isConnected) return false
    const first = el.getBoundingClientRect()
    await waitForStabilityTick()
    if (!el.isConnected) return false
    const second = el.getBoundingClientRect()
    const delta =
      Math.abs(first.left - second.left) +
      Math.abs(first.top - second.top) +
      Math.abs(first.width - second.width) +
      Math.abs(first.height - second.height)
    return delta < 1
  }

  function receivesPointerEvents(el) {
    if (!el || !isVisible(el)) return false
    try {
      const ownerDoc = getOwnerDocument(el)
      const point = getClickablePoint(el)
      const hit = ownerDoc.elementFromPoint(point.x, point.y)
      return hit === el || el.contains(hit) || (typeof hit?.contains === "function" && hit.contains(el))
    } catch {
      return false
    }
  }

  async function buildActionability(el, intent) {
    const resolved = intent === "type" ? el : resolveClickTarget(el) || el
    try {
      resolved?.scrollIntoView?.({ block: "center", inline: "center" })
    } catch {}
    const attached = !!resolved?.isConnected
    const visible = attached ? isVisible(resolved) : false
    const enabled = attached ? isEnabled(resolved) : false
    const editable = intent === "type" ? isEditable(resolved) : true
    const stable = attached && visible ? await isStable(resolved) : false
    const receivesEvents = intent === "type" ? true : attached && visible ? receivesPointerEvents(resolved) : false
    const tag = safeString(resolved?.tagName).toLowerCase()
    const inputType = safeString(resolved?.type).toLowerCase()
    const isSubmitLike =
      tag === "button" || (tag === "input" && ["button", "submit", "reset", "image"].includes(inputType))
    const clickReady = stable && (receivesEvents || isSubmitLike)
    const ok = attached && visible && enabled && editable && (intent === "type" ? true : clickReady)
    return {
      ok,
      attached,
      visible,
      enabled,
      editable,
      stable,
      receivesEvents,
      tag,
    }
  }

  function actionabilityError(selectorUsed, actionability, intent) {
    if (!actionability) return `Element not actionable for ${intent}: ${selectorUsed}`
    const failed = []
    if (!actionability.attached) failed.push("detached")
    if (!actionability.visible) failed.push("hidden")
    if (!actionability.enabled) failed.push("disabled")
    if (!actionability.editable && intent === "type") failed.push("readonly")
    if (!actionability.stable && intent !== "type") failed.push("unstable")
    if (!actionability.receivesEvents && intent !== "type") failed.push("obscured")
    return `Element not actionable for ${intent}: ${selectorUsed} (${failed.join(", ") || "unknown"})`
  }

  async function resolveActionableMatch(selectors, index, timeoutMs, pollMs, intent) {
    const startedAt = Date.now()
    let last = { selectorUsed: selectors[0] || "", matches: [], chosen: null, actionability: null }

    while (true) {
      const match = resolveMatchesOnce(selectors, index)
      if (match.chosen) {
        const actionability = await buildActionability(match.chosen, intent)
        last = { ...match, actionability }
        if (actionability.ok) return last
      } else {
        last = { ...match, actionability: null }
      }

      if (!timeoutMs || Date.now() - startedAt >= timeoutMs) return last
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }

  function buildDirectLinkActionability(el) {
    const resolved = resolveClickTarget(el) || el
    try {
      resolved?.scrollIntoView?.({ block: "center", inline: "center" })
    } catch {}
    const attached = !!resolved?.isConnected
    const visible = attached ? isVisible(resolved) : false
    const enabled = attached ? isEnabled(resolved) : false
    return {
      ok: attached && visible && enabled,
      attached,
      visible,
      enabled,
      editable: true,
      stable: true,
      receivesEvents: true,
      tag: safeString(resolved?.tagName).toLowerCase(),
    }
  }

  function selectElementContents(el) {
    if (!el) return
    if (typeof el.select === "function") {
      try {
        el.select()
        return
      } catch {}
    }
    if (el.isContentEditable) {
      try {
        const selection = window.getSelection()
        const range = document.createRange()
        range.selectNodeContents(el)
        selection.removeAllRanges()
        selection.addRange(range)
      } catch {}
    }
  }

  function clickElement(el) {
    const target = resolveClickTarget(el) || el
    const control =
      target?.tagName === "LABEL"
        ? target.control || target.querySelector("input, textarea, select")
        : target?.matches?.("input, textarea, select")
          ? target
          : null
    const controlType = safeString(control?.type).toLowerCase()
    const beforeChecked =
      control && (controlType === "checkbox" || controlType === "radio") ? !!control.checked : null
    try {
      target.scrollIntoView({ block: "center", inline: "center" })
    } catch {}

    const point = getClickablePoint(target)
    const x = point.x
    const y = point.y
    const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y }

    try {
      target.dispatchEvent(new MouseEvent("mouseover", opts))
      target.dispatchEvent(new MouseEvent("mousemove", opts))
      target.dispatchEvent(new MouseEvent("mousedown", opts))
      target.dispatchEvent(new MouseEvent("mouseup", opts))
      target.dispatchEvent(new MouseEvent("click", opts))
    } catch {}

    try {
      if (typeof target.focus === "function") target.focus({ preventScroll: true })
    } catch {}

    try {
      target.click()
    } catch {}

    if (control && beforeChecked !== null && beforeChecked === !!control.checked) {
      try {
        control.click()
      } catch {}
    }

    if (control && beforeChecked !== null && beforeChecked === !!control.checked) {
      try {
        control.checked = controlType === "radio" ? true : !beforeChecked
        control.dispatchEvent(new Event("input", { bubbles: true }))
        control.dispatchEvent(new Event("change", { bubbles: true }))
      } catch {}
    }
  }

  function hoverElement(el) {
    const target = resolveClickTarget(el) || el
    try {
      target.scrollIntoView({ block: "center", inline: "center" })
    } catch {}
    const point = getClickablePoint(target)
    const opts = { bubbles: true, cancelable: true, view: window, clientX: point.x, clientY: point.y }
    try {
      target.dispatchEvent(new MouseEvent("pointerover", opts))
      target.dispatchEvent(new MouseEvent("mouseover", opts))
      target.dispatchEvent(new MouseEvent("pointerenter", opts))
      target.dispatchEvent(new MouseEvent("mouseenter", opts))
      target.dispatchEvent(new MouseEvent("pointermove", opts))
      target.dispatchEvent(new MouseEvent("mousemove", opts))
    } catch {}
    return point
  }

  function getToggleControl(el) {
    if (!el) return null
    if (el.matches?.("input[type='checkbox'], input[type='radio']")) return el
    if (el.tagName === "LABEL") return el.control || el.querySelector("input[type='checkbox'], input[type='radio']")
    const target = resolveClickTarget(el) || el
    if (target.tagName === "LABEL") return target.control || target.querySelector("input[type='checkbox'], input[type='radio']")
    if (target.matches?.("input[type='checkbox'], input[type='radio']")) return target
    return null
  }

  function setToggleControl(control, desired) {
    if (!control) return false
    if (!!control.checked === !!desired) return true
    try {
      control.checked = !!desired
      control.dispatchEvent(new Event("input", { bubbles: true }))
      control.dispatchEvent(new Event("change", { bubbles: true }))
    } catch {}
    return !!control.checked === !!desired
  }

  function dispatchDomKey(keySpec) {
    const active = document.activeElement || document.body
    const raw = safeString(keySpec).trim()
    if (!raw) return { key: "", targetTag: safeString(active?.tagName).toLowerCase() }
    const parts = raw.split("+").map((part) => part.trim()).filter(Boolean)
    const last = parts.pop() || raw
    const lowered = last.toLowerCase()
    const key =
      lowered === "space"
        ? " "
        : lowered === "esc"
          ? "Escape"
          : lowered === "return"
            ? "Enter"
            : lowered.length === 1
              ? last
              : last
    const ctrlKey = parts.some((part) => /^(ctrl|control)$/i.test(part))
    const metaKey = parts.some((part) => /^(meta|cmd|command)$/i.test(part))
    const altKey = parts.some((part) => /^(alt|option)$/i.test(part))
    const shiftKey = parts.some((part) => /^shift$/i.test(part))
    const code = key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key
    const eventInit = { bubbles: true, cancelable: true, key, code, ctrlKey, metaKey, altKey, shiftKey }
    try {
      active.dispatchEvent(new KeyboardEvent("keydown", eventInit))
      if (key.length === 1 && !ctrlKey && !metaKey && !altKey && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) {
        if (active.isContentEditable) {
          active.textContent = `${active.textContent || ""}${key}`
        } else {
          const start = Number.isFinite(active.selectionStart) ? active.selectionStart : active.value.length
          const end = Number.isFinite(active.selectionEnd) ? active.selectionEnd : active.value.length
          const nextValue = `${active.value.slice(0, start)}${key}${active.value.slice(end)}`
          setNativeValue(active, nextValue)
        }
        active.dispatchEvent(new Event("input", { bubbles: true }))
      }
      active.dispatchEvent(new KeyboardEvent("keyup", eventInit))
    } catch {}
    return { key, targetTag: safeString(active?.tagName).toLowerCase() }
  }

  function setNativeValue(el, value) {
    const tag = el.tagName
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const proto = tag === "INPUT" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set
      if (setter) setter.call(el, value)
      else el.value = value
      return true
    }
    return false
  }

  function getTypableValue(el) {
    if (!el) return ""
    const tag = el.tagName
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      return safeString(el.value)
    }
    if (el.isContentEditable) {
      return safeString(el.textContent || "")
    }
    return ""
  }

  function setSelectValue(el, value) {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value")?.set
    if (setter) setter.call(el, value)
    else el.value = value
  }

  function getInputValues() {
    const out = []
    const nodes = document.querySelectorAll("input, textarea")
    nodes.forEach((el) => {
      try {
        const name = el.getAttribute("aria-label") || el.getAttribute("name") || el.id || el.className || el.tagName
        const value = el.value
        if (value != null && String(value).trim()) out.push(`${name}: ${value}`)
      } catch {}
    })
    return out.join("\n")
  }

  function getPseudoText() {
    const out = []
    const elements = Array.from(document.querySelectorAll("*"))
    for (let i = 0; i < elements.length && out.length < 2000; i++) {
      const el = elements[i]
      try {
        const style = window.getComputedStyle(el)
        if (style.display === "none" || style.visibility === "hidden") continue
        const before = window.getComputedStyle(el, "::before").content
        const after = window.getComputedStyle(el, "::after").content
        const pushContent = (content) => {
          if (!content) return
          const c = String(content)
          if (!c || c === "none" || c === "normal") return
          const unquoted = c.replace(/^"|"$/g, "").replace(/^'|'$/g, "")
          if (unquoted && unquoted !== "none" && unquoted !== "normal") out.push(unquoted)
        }
        pushContent(before)
        pushContent(after)
      } catch {}
    }
    return out.join("\n")
  }

  function buildMatches(text, pattern, flags) {
    if (!pattern) return []
    try {
      const re = new RegExp(pattern, flags || "")
      const found = []
      let m
      while ((m = re.exec(text)) && found.length < 50) {
        found.push(m[0])
        if (!re.global) break
      }
      return found
    } catch {
      return []
    }
  }

  function getPageText(limit, pattern, flags) {
    const parts = []
    const bodyText = safeString(document.body?.innerText || "")
    if (bodyText.trim()) parts.push(bodyText)
    const inputValues = getInputValues()
    if (inputValues) parts.push(inputValues)
    const pseudo = getPseudoText()
    if (pseudo) parts.push(pseudo)
    const text = parts.filter(Boolean).join("\n\n").slice(0, Math.max(0, limit))
    return {
      url: location.href,
      title: document.title,
      text,
      matches: buildMatches(text, pattern, flags),
    }
  }

  const mode = typeof options.mode === "string" && options.mode ? options.mode : "text"
  const selectors = normalizeSelectorList(options.selector)
  const index = Number.isFinite(options.index) ? options.index : 0
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 200
  const limit = Number.isFinite(options.limit) ? options.limit : mode === "page_text" ? 20000 : 50
  const pattern = typeof options.pattern === "string" ? options.pattern : null
  const flags = typeof options.flags === "string" ? options.flags : "i"

  function getFixedTopOverlayHeight() {
    let maxBottom = 0
    const limit = 2000
    const nodes = document.querySelectorAll("body *")
    for (let i = 0; i < nodes.length && i < limit; i++) {
      const el = nodes[i]
      try {
        if (!isVisible(el)) continue
        const style = window.getComputedStyle(el)
        if (style.position !== "fixed" && style.position !== "sticky") continue
        const rect = el.getBoundingClientRect()
        if (rect.height <= 0 || rect.width <= 0) continue
        if (rect.top > 2 || rect.bottom <= 0) continue
        maxBottom = Math.max(maxBottom, rect.bottom)
      } catch {}
    }
    return Math.max(0, Math.min(window.innerHeight / 2, Math.ceil(maxBottom)))
  }

  if (command === "click") {
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "click")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "click") }
    }
    const target = resolveClickTarget(match.chosen) || match.chosen
    clickElement(target)
    return { ok: true, selectorUsed: match.selectorUsed }
  }

  if (command === "resolve_click_target") {
    const initialMatch = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!initialMatch.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    const initialTarget = resolveClickTarget(initialMatch.chosen) || initialMatch.chosen
    const initialTargetTag = safeString(initialTarget.tagName).toLowerCase()
    const initialHref = safeString(initialTarget?.href || initialTarget?.getAttribute?.("href") || "")
    const match =
      initialTargetTag === "a" && initialHref.trim()
        ? { ...initialMatch, actionability: buildDirectLinkActionability(initialTarget) }
        : await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "click")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "click") }
    }
    const target = resolveClickTarget(match.chosen) || match.chosen
    const control =
      target?.tagName === "LABEL"
        ? target.control || target.querySelector("input, textarea, select")
        : target?.matches?.("input, textarea, select")
          ? target
          : null
    const targetTag = safeString(target.tagName).toLowerCase()
    const targetType = safeString(target?.type).toLowerCase()
    const controlType = safeString(control?.type).toLowerCase()
    const isToggleControl = controlType === "radio" || controlType === "checkbox"
    const isSubmitLike =
      targetTag === "button" || (targetTag === "input" && ["button", "submit", "reset", "image"].includes(targetType))
    const linkHref = safeString(target?.href || target?.getAttribute?.("href") || "")
    const link = getDownloadMetadata(target)
    const opensNewTab =
      (targetTag === "a" && safeString(target?.target).toLowerCase() === "_blank" && !!linkHref.trim()) ||
      (safeString(link.target).toLowerCase() === "_blank" && !!safeString(link.href).trim())
    try {
      target.scrollIntoView({ block: "center", inline: "center" })
    } catch {}
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      point: getClickablePoint(target),
      targetTag,
      targetType,
      controlType,
      isToggleControl,
      isSubmitLike,
      opensNewTab,
      preferDomClick: isToggleControl,
      actionability: match.actionability,
      link,
    }
  }

  if (command === "resolve_download_target") {
    const initialMatch = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!initialMatch.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    const initialTarget = resolveClickTarget(initialMatch.chosen) || initialMatch.chosen
    const initialTargetTag = safeString(initialTarget.tagName).toLowerCase()
    const initialHref = safeString(initialTarget?.href || initialTarget?.getAttribute?.("href") || "")
    const match =
      initialTargetTag === "a" && initialHref.trim()
        ? { ...initialMatch, actionability: buildDirectLinkActionability(initialTarget) }
        : await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "click")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "download") }
    }
    const target = resolveClickTarget(match.chosen) || match.chosen
    const control =
      target?.tagName === "LABEL"
        ? target.control || target.querySelector("input, textarea, select")
        : target?.matches?.("input, textarea, select")
          ? target
          : null
    const targetTag = safeString(target.tagName).toLowerCase()
    const targetType = safeString(target?.type).toLowerCase()
    const controlType = safeString(control?.type).toLowerCase()
    const isToggleControl = controlType === "radio" || controlType === "checkbox"
    const isSubmitLike =
      targetTag === "button" || (targetTag === "input" && ["button", "submit", "reset", "image"].includes(targetType))
    const linkHref = safeString(target?.href || target?.getAttribute?.("href") || "")
    const download = getDownloadMetadata(target)
    const opensNewTab =
      (targetTag === "a" && safeString(target?.target).toLowerCase() === "_blank" && !!linkHref.trim()) ||
      (safeString(download.target).toLowerCase() === "_blank" && !!safeString(download.href).trim())
    try {
      target.scrollIntoView({ block: "center", inline: "center" })
    } catch {}
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      point: getClickablePoint(target),
      targetTag,
      targetType,
      controlType,
      isToggleControl,
      isSubmitLike,
      opensNewTab,
      preferDomClick: isToggleControl,
      actionability: match.actionability,
      download,
    }
  }

  if (command === "get_full_page_metrics") {
    const doc = document.documentElement
    const body = document.body
    const pageWidth = Math.max(
      window.innerWidth,
      doc?.scrollWidth || 0,
      doc?.offsetWidth || 0,
      body?.scrollWidth || 0,
      body?.offsetWidth || 0
    )
    const pageHeight = Math.max(
      window.innerHeight,
      doc?.scrollHeight || 0,
      doc?.offsetHeight || 0,
      body?.scrollHeight || 0,
      body?.offsetHeight || 0
    )
    return {
      ok: true,
      value: {
        pageWidth,
        pageHeight,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        devicePixelRatio: window.devicePixelRatio || 1,
        fixedTopOverlayHeight: getFixedTopOverlayHeight(),
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
      },
    }
  }

  if (command === "set_scroll_position") {
    const x = Number.isFinite(options.x) ? options.x : 0
    const y = Number.isFinite(options.y) ? options.y : 0
    window.scrollTo({ left: x, top: y, behavior: "instant" })
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    return {
      ok: true,
      value: {
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
      },
    }
  }

  if (command === "type") {
    const text = options.text
    const shouldClear = !!options.clear
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "type")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "type") }
    }

    try {
      match.chosen.scrollIntoView({ block: "center", inline: "center" })
    } catch {}

    try {
      match.chosen.focus()
    } catch {}

    const tag = match.chosen.tagName
    const isTextInput = tag === "INPUT" || tag === "TEXTAREA"

    if (isTextInput) {
      if (shouldClear) setNativeValue(match.chosen, "")
      setNativeValue(match.chosen, (match.chosen.value || "") + text)
      match.chosen.dispatchEvent(new Event("input", { bubbles: true }))
      match.chosen.dispatchEvent(new Event("change", { bubbles: true }))
      return { ok: true, selectorUsed: match.selectorUsed, value: getTypableValue(match.chosen) }
    }

    if (match.chosen.isContentEditable) {
      if (shouldClear) match.chosen.textContent = ""
      try {
        document.execCommand("insertText", false, text)
      } catch {
        match.chosen.textContent = (match.chosen.textContent || "") + text
      }
      match.chosen.dispatchEvent(new Event("input", { bubbles: true }))
      return { ok: true, selectorUsed: match.selectorUsed, value: getTypableValue(match.chosen) }
    }

    return { ok: false, error: `Element is not typable: ${match.selectorUsed} (${tag.toLowerCase()})` }
  }

  if (command === "prepare_type") {
    const shouldClear = !!options.clear
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "type")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "type") }
    }

    try {
      match.chosen.scrollIntoView({ block: "center", inline: "center" })
    } catch {}

    try {
      match.chosen.focus()
    } catch {}

    if (shouldClear) selectElementContents(match.chosen)

    const tag = match.chosen.tagName
    const isTypable = tag === "INPUT" || tag === "TEXTAREA" || match.chosen.isContentEditable
    if (!isTypable) {
      return { ok: false, error: `Element is not typable: ${match.selectorUsed} (${tag.toLowerCase()})` }
    }

    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      point: getClickablePoint(match.chosen),
      isContentEditable: !!match.chosen.isContentEditable,
      tag: tag.toLowerCase(),
      currentValue: getTypableValue(match.chosen),
      actionability: match.actionability,
    }
  }

  if (command === "verify_type") {
    const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      value: getTypableValue(match.chosen),
      tag: safeString(match.chosen.tagName).toLowerCase(),
      isContentEditable: !!match.chosen.isContentEditable,
    }
  }

  if (command === "select") {
    const value = typeof options.value === "string" ? options.value : null
    const label = typeof options.label === "string" ? options.label : null
    const optionIndex = Number.isFinite(options.optionIndex) ? options.optionIndex : null
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "select")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "select") }
    }

    const tag = match.chosen.tagName
    if (tag !== "SELECT") {
      return { ok: false, error: `Element is not a select: ${match.selectorUsed} (${tag.toLowerCase()})` }
    }

    if (value === null && label === null && optionIndex === null) {
      return { ok: false, error: "value, label, or optionIndex is required" }
    }

    const selectEl = match.chosen
    const optionList = Array.from(selectEl.options || [])
    let option = null

    if (value !== null) {
      option = optionList.find((opt) => opt.value === value)
    }

    if (!option && label !== null) {
      const target = label.trim()
      option = optionList.find((opt) => (opt.label || opt.textContent || "").trim() === target)
    }

    if (!option && optionIndex !== null) {
      option = optionList[optionIndex]
    }

    if (!option) {
      return { ok: false, error: "Option not found" }
    }

    try {
      selectEl.scrollIntoView({ block: "center", inline: "center" })
    } catch {}

    try {
      selectEl.focus()
    } catch {}

    setSelectValue(selectEl, option.value)
    option.selected = true
    selectEl.dispatchEvent(new Event("input", { bubbles: true }))
    selectEl.dispatchEvent(new Event("change", { bubbles: true }))

    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      value: selectEl.value,
      label: (option.label || option.textContent || "").trim(),
    }
  }

  if (command === "set_file_input") {
    const rawFiles = Array.isArray(options.files) ? options.files : options.files ? [options.files] : []
    if (!rawFiles.length) return { ok: false, error: "files is required" }

    const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }

    const tag = match.chosen.tagName
    if (tag !== "INPUT" || match.chosen.type !== "file") {
      return { ok: false, error: `Element is not a file input: ${match.selectorUsed} (${tag.toLowerCase()})` }
    }

    function decodeBase64(value) {
      const raw = safeString(value)
      const b64 = raw.includes(",") ? raw.split(",").pop() : raw
      const binary = atob(b64)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return bytes
    }

    const dt = new DataTransfer()
    const names = []

    for (const fileInfo of rawFiles) {
      const name = safeString(fileInfo?.name) || "upload.bin"
      const mimeType = safeString(fileInfo?.mimeType) || "application/octet-stream"
      const base64 = safeString(fileInfo?.base64)
      if (!base64) return { ok: false, error: "file.base64 is required" }
      const bytes = decodeBase64(base64)
      const file = new File([bytes], name, { type: mimeType, lastModified: Date.now() })
      dt.items.add(file)
      names.push(name)
    }

    try {
      match.chosen.scrollIntoView({ block: "center", inline: "center" })
    } catch {}

    try {
      match.chosen.focus()
    } catch {}

    try {
      match.chosen.files = dt.files
    } catch {
      try {
        Object.defineProperty(match.chosen, "files", { value: dt.files, writable: false })
      } catch {
        return { ok: false, error: "Failed to set file input" }
      }
    }

    match.chosen.dispatchEvent(new Event("input", { bubbles: true }))
    match.chosen.dispatchEvent(new Event("change", { bubbles: true }))

    return { ok: true, selectorUsed: match.selectorUsed, count: dt.files.length, names }
  }

  if (command === "scroll") {
    const scrollX = Number.isFinite(options.x) ? options.x : 0
    const scrollY = Number.isFinite(options.y) ? options.y : 0
    if (selectors.length) {
      const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
      if (!match.chosen) {
        return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
      }
      if (scrollX || scrollY) {
        try {
          if (typeof match.chosen.scrollBy === "function") {
            match.chosen.scrollBy({ left: scrollX, top: scrollY, behavior: "smooth" })
          } else {
            match.chosen.scrollLeft = Number(match.chosen.scrollLeft || 0) + scrollX
            match.chosen.scrollTop = Number(match.chosen.scrollTop || 0) + scrollY
          }
        } catch {
          match.chosen.scrollLeft = Number(match.chosen.scrollLeft || 0) + scrollX
          match.chosen.scrollTop = Number(match.chosen.scrollTop || 0) + scrollY
        }
        return { ok: true, selectorUsed: match.selectorUsed, elementScroll: { x: scrollX, y: scrollY } }
      }

      try {
        match.chosen.scrollIntoView({ behavior: "smooth", block: "center" })
      } catch {}
      return { ok: true, selectorUsed: match.selectorUsed }
    }
    window.scrollBy(scrollX, scrollY)
    return { ok: true }
  }

  if (command === "highlight") {
    const duration = Number.isFinite(options.duration) ? options.duration : 3000
    const color = typeof options.color === "string" ? options.color : "#ff0000"
    const showInfo = !!options.showInfo

    const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }

    const el = match.chosen
    const rect = el.getBoundingClientRect()

    // Remove any existing highlight overlay
    const existing = document.getElementById("__opc_highlight_overlay")
    if (existing) existing.remove()

    // Create overlay
    const overlay = document.createElement("div")
    overlay.id = "__opc_highlight_overlay"
    overlay.style.cssText = `
      position: fixed;
      top: ${rect.top}px;
      left: ${rect.left}px;
      width: ${rect.width}px;
      height: ${rect.height}px;
      border: 3px solid ${color};
      box-shadow: 0 0 10px ${color};
      pointer-events: none;
      z-index: 2147483647;
      transition: opacity 0.3s;
    `

    if (showInfo) {
      const info = document.createElement("div")
      info.style.cssText = `
        position: absolute;
        top: -25px;
        left: 0;
        background: ${color};
        color: white;
        padding: 2px 8px;
        font-size: 12px;
        font-family: monospace;
        border-radius: 3px;
        white-space: nowrap;
      `
      info.textContent = `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}`
      overlay.appendChild(info)
    }

    document.body.appendChild(overlay)

    setTimeout(() => {
      overlay.style.opacity = "0"
      setTimeout(() => overlay.remove(), 300)
    }, duration)

    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      highlighted: true,
      tag: el.tagName,
      id: el.id || null,
    }
  }

  if (command === "hover") {
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "hover")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "hover") }
    }
    const point = hoverElement(match.chosen)
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      point,
      tag: safeString(match.chosen.tagName).toLowerCase(),
    }
  }

  if (command === "focus") {
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "focus")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, "focus") }
    }
    try {
      match.chosen.focus({ preventScroll: true })
    } catch {
      match.chosen.focus()
    }
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      tag: safeString(match.chosen.tagName).toLowerCase(),
      focused: document.activeElement === match.chosen,
    }
  }

  if (command === "blur") {
    const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    try {
      match.chosen.blur()
    } catch {}
    return {
      ok: true,
      selectorUsed: match.selectorUsed,
      tag: safeString(match.chosen.tagName).toLowerCase(),
      focused: document.activeElement === match.chosen,
    }
  }

  if (command === "check" || command === "uncheck") {
    const desired = command === "check"
    const match = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "check")
    if (!match.chosen) {
      return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    }
    if (!match.actionability?.ok) {
      return { ok: false, error: actionabilityError(match.selectorUsed, match.actionability, command) }
    }
    const control = getToggleControl(match.chosen)
    if (!control) {
      return { ok: false, error: `Element is not a checkbox or radio: ${match.selectorUsed}` }
    }
    if (!!control.checked !== desired) {
      clickElement(match.chosen)
    }
    if (!!control.checked !== desired) {
      setToggleControl(control, desired)
    }
    return {
      ok: !!control.checked === desired,
      selectorUsed: match.selectorUsed,
      checked: !!control.checked,
      type: safeString(control.type).toLowerCase(),
    }
  }

  if (command === "press_key") {
    const pressed = dispatchDomKey(options.key)
    return {
      ok: true,
      ...pressed,
    }
  }

  if (command === "drag") {
    const targetSelector = safeString(options.targetSelector || options.to || options.destination)
    if (!targetSelector) return { ok: false, error: "targetSelector is required" }
    const source = await resolveActionableMatch(selectors, index, timeoutMs, pollMs, "drag")
    if (!source.chosen) return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
    if (!source.actionability?.ok) {
      return { ok: false, error: actionabilityError(source.selectorUsed, source.actionability, "drag") }
    }
    const target = await resolveActionableMatch(normalizeSelectorList(targetSelector), Number.isFinite(options.targetIndex) ? options.targetIndex : 0, timeoutMs, pollMs, "drag")
    if (!target.chosen) return { ok: false, error: `Element not found for selectors: ${targetSelector}` }
    if (!target.actionability?.ok) {
      return { ok: false, error: actionabilityError(target.selectorUsed, target.actionability, "drop") }
    }
    const sourceEl = source.chosen
    const targetEl = target.chosen
    try {
      sourceEl.scrollIntoView({ block: "center", inline: "center" })
      targetEl.scrollIntoView({ block: "center", inline: "center" })
    } catch {}
    const dt = typeof DataTransfer === "function" ? new DataTransfer() : null
    const srcPoint = getClickablePoint(sourceEl)
    const dstPoint = getClickablePoint(targetEl)
    const sourceInit = { bubbles: true, cancelable: true, clientX: srcPoint.x, clientY: srcPoint.y, dataTransfer: dt }
    const targetInit = { bubbles: true, cancelable: true, clientX: dstPoint.x, clientY: dstPoint.y, dataTransfer: dt }
    try {
      sourceEl.dispatchEvent(new DragEvent("dragstart", sourceInit))
      targetEl.dispatchEvent(new DragEvent("dragenter", targetInit))
      targetEl.dispatchEvent(new DragEvent("dragover", targetInit))
      targetEl.dispatchEvent(new DragEvent("drop", targetInit))
      sourceEl.dispatchEvent(new DragEvent("dragend", sourceInit))
    } catch {
      try {
        targetEl.appendChild(sourceEl)
      } catch {}
    }
    return {
      ok: true,
      selectorUsed: source.selectorUsed,
      targetSelectorUsed: target.selectorUsed,
    }
  }

  if (command === "evaluate") {
    const expression = safeString(options.expression)
    if (!expression) return { ok: false, error: "expression is required" }
    let element = null
    let selectorUsed = null
    if (selectors.length) {
      const match = await resolveMatches(selectors, index, timeoutMs, pollMs)
      if (!match.chosen) {
        return { ok: false, error: `Element not found for selectors: ${selectors.join(", ")}` }
      }
      element = match.chosen
      selectorUsed = match.selectorUsed
    }
    try {
      let value
      if (/^\s*(async\s*)?(\(|function\b)/.test(expression)) {
        const fn = (0, eval)(expression)
        value = await fn(element, options.args ?? null)
      } else {
        const fn = new Function("element", "args", `return (${expression});`)
        value = await fn(element, options.args ?? null)
      }
      return { ok: true, selectorUsed, value }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  }

  if (command === "storage_state_export") {
    const localStorageItems = []
    const sessionStorageItems = []
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i)
        if (key != null) localStorageItems.push({ name: key, value: window.localStorage.getItem(key) ?? "" })
      }
    } catch {}
    try {
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const key = window.sessionStorage.key(i)
        if (key != null) sessionStorageItems.push({ name: key, value: window.sessionStorage.getItem(key) ?? "" })
      }
    } catch {}
    return {
      ok: true,
      value: {
        origin: location.origin,
        localStorage: localStorageItems,
        sessionStorage: sessionStorageItems,
      },
    }
  }

  if (command === "storage_state_import") {
    const localItems = Array.isArray(options.localStorage) ? options.localStorage : []
    const sessionItems = Array.isArray(options.sessionStorage) ? options.sessionStorage : []
    for (const item of localItems) {
      try {
        window.localStorage.setItem(safeString(item?.name), safeString(item?.value))
      } catch {}
    }
    for (const item of sessionItems) {
      try {
        window.sessionStorage.setItem(safeString(item?.name), safeString(item?.value))
      } catch {}
    }
    return {
      ok: true,
      value: {
        origin: location.origin,
        localStorageCount: localItems.length,
        sessionStorageCount: sessionItems.length,
      },
    }
  }

  if (command === "query") {
    if (mode === "page_text") {
      if (selectors.length && timeoutMs > 0) {
        await resolveMatches(selectors, index, timeoutMs, pollMs)
      }
      return { ok: true, value: getPageText(limit, pattern, flags) }
    }

    if (!selectors.length) {
      return { ok: false, error: "Selector is required" }
    }

    const match = await resolveMatches(selectors, index, timeoutMs, pollMs)

    if (mode === "exists") {
      return {
        ok: true,
        selectorUsed: match.selectorUsed,
        value: { exists: match.matches.length > 0, count: match.matches.length },
      }
    }

    if (!match.chosen) {
      return { ok: false, error: `No matches for selectors: ${selectors.join(", ")}` }
    }

    if (mode === "text") {
      const text = (match.chosen.innerText || match.chosen.textContent || "").trim()
      return { ok: true, selectorUsed: match.selectorUsed, value: text }
    }

    if (mode === "value") {
      const value = match.chosen.value
      return { ok: true, selectorUsed: match.selectorUsed, value: typeof value === "string" ? value : String(value ?? "") }
    }

    if (mode === "attribute") {
      const value = options.attribute ? match.chosen.getAttribute(options.attribute) : null
      return { ok: true, selectorUsed: match.selectorUsed, value }
    }

    if (mode === "property") {
      if (!options.property) return { ok: false, error: "property is required" }
      return { ok: true, selectorUsed: match.selectorUsed, value: match.chosen[options.property] }
    }

    if (mode === "html") {
      return { ok: true, selectorUsed: match.selectorUsed, value: match.chosen.outerHTML }
    }

    if (mode === "list") {
      const maxItems = Math.min(Math.max(1, limit), 200)
      const items = match.matches.slice(0, maxItems).map((el) => ({
        text: (el.innerText || el.textContent || "").trim().slice(0, 200),
        tag: (el.tagName || "").toLowerCase(),
        ariaLabel: el.getAttribute ? el.getAttribute("aria-label") : null,
      }))
      return {
        ok: true,
        selectorUsed: match.selectorUsed,
        value: { items, count: match.matches.length },
      }
    }

    return { ok: false, error: `Unknown mode: ${mode}` }
  }

  if (command === "extract") {
    try {
      const visibleOnly = options.visibleOnly !== false
      const textLimit = clampNumber(options.textLimit, 50, 20000, 4000)
      const attributeNames = Array.isArray(options.attributes)
        ? options.attributes.filter((name) => typeof name === "string" && name)
        : []
      const clipText = (value) => safeString(value || "").replace(/\s+/g, " ").trim().slice(0, textLimit)
      const includeNode = (node) => !visibleOnly || isVisible(node)
      const uniqueBy = (items, keyFn) => {
        const seen = new Set()
        const out = []
        for (const item of items) {
          const key = keyFn(item)
          if (!key || seen.has(key)) continue
          seen.add(key)
          out.push(item)
        }
        return out
      }
      const queryAll = (root, selectorText) => {
        if (!root || typeof root.querySelectorAll !== "function") return []
        try {
          return Array.from(root.querySelectorAll(selectorText))
        } catch {
          return []
        }
      }
      const queryIncludingSelf = (root, selectorText) => {
        const nested = queryAll(root, selectorText)
        if (root && root instanceof Element) {
          try {
            if (root.matches(selectorText)) return [root, ...nested]
          } catch {}
        }
        return nested
      }
      const applyAttrs = (node) => {
        if (!attributeNames.length || !(node instanceof Element)) return undefined
        const values = {}
        for (const name of attributeNames) {
          const value = node.getAttribute(name)
          if (value != null) values[name] = value
        }
        return Object.keys(values).length ? values : undefined
      }

      const rootSet = new Set()
      const roots = []
      for (const selectorText of selectors) {
        for (const node of queryAll(document, selectorText)) {
          if (rootSet.has(node)) continue
          rootSet.add(node)
          roots.push(node)
        }
      }
      if (!roots.length) roots.push(document)

      const page = {
        title: document.title || "",
        url: location.href,
        text: clipText(document.body ? document.body.innerText || document.body.textContent || "" : ""),
      }

      const links = uniqueBy(
        roots.flatMap((root) =>
          queryIncludingSelf(root, "a[href]")
            .filter(includeNode)
            .map((node) => ({
              text: clipText(node.innerText || node.textContent || node.getAttribute("aria-label") || ""),
              href: node.href || node.getAttribute("href") || "",
              title: clipText(node.getAttribute("title") || ""),
              target: node.getAttribute("target") || "",
              rel: node.getAttribute("rel") || "",
              attributes: applyAttrs(node),
            }))
        ),
        (item) => `${item.href}|${item.text}`
      ).slice(0, limit)

      const headings = roots
        .flatMap((root) =>
          queryIncludingSelf(root, "h1,h2,h3,h4,h5,h6")
            .filter(includeNode)
            .map((node) => ({
              level: Number(String(node.tagName || "H0").replace(/^H/i, "")) || 0,
              text: clipText(node.innerText || node.textContent || ""),
              id: node.id || "",
              attributes: applyAttrs(node),
            }))
        )
        .slice(0, limit)

      const forms = roots
        .flatMap((root) =>
          queryIncludingSelf(root, "input,select,textarea,button")
            .filter(includeNode)
            .map((node) => {
              const tag = safeString(node.tagName).toLowerCase()
              let labelNode = null
              if (node.id) {
                try {
                  labelNode = document.querySelector(`label[for="${node.id}"]`)
                } catch {}
              }
              return {
                tag,
                type: clipText(node.getAttribute ? node.getAttribute("type") : "") || tag,
                name: node.getAttribute ? node.getAttribute("name") || "" : "",
                id: node.id || "",
                label: clipText(labelNode ? labelNode.textContent : node.getAttribute ? node.getAttribute("aria-label") : ""),
                placeholder: clipText(node.getAttribute ? node.getAttribute("placeholder") : ""),
                value:
                  tag === "input" || tag === "textarea" || tag === "select"
                    ? String(node.value ?? "")
                    : clipText(node.innerText || node.textContent || ""),
                checked: "checked" in node ? !!node.checked : undefined,
                disabled: "disabled" in node ? !!node.disabled : undefined,
                attributes: applyAttrs(node),
              }
            })
        )
        .slice(0, limit)

      const tables = roots
        .flatMap((root) =>
          queryIncludingSelf(root, "table")
            .filter(includeNode)
            .map((table) => {
              const rows = Array.from(table.querySelectorAll("tr")).slice(0, limit)
              return {
                headers: Array.from(table.querySelectorAll("th"))
                  .slice(0, limit)
                  .map((cell) => clipText(cell.innerText || cell.textContent || "")),
                rows: rows.map((row) =>
                  Array.from(row.querySelectorAll("th,td"))
                    .slice(0, limit)
                    .map((cell) => clipText(cell.innerText || cell.textContent || ""))
                ),
                attributes: applyAttrs(table),
              }
            })
        )
        .slice(0, limit)

      const cardRoots = selectors.length
        ? roots
        : uniqueBy(
            roots.flatMap((root) =>
              queryAll(root, "article,[data-card],[data-testid*='card'],.card,li")
                .filter(includeNode)
                .slice(0, limit * 2)
            ),
            (node) => node.outerHTML.slice(0, 120)
          )
      const cards = cardRoots.slice(0, limit).map((node) => ({
        text: clipText(node.innerText || node.textContent || ""),
        links: queryAll(node, "a[href]").slice(0, 5).map((link) => ({
          text: clipText(link.innerText || link.textContent || ""),
          href: link.href || link.getAttribute("href") || "",
        })),
        headings: queryAll(node, "h1,h2,h3,h4,h5,h6,strong,b")
          .slice(0, 3)
          .map((child) => clipText(child.innerText || child.textContent || "")),
        attributes: applyAttrs(node),
      }))

      const jsonld = queryAll(document, 'script[type="application/ld+json"]')
        .slice(0, limit)
        .map((node) => {
          try {
            return JSON.parse(node.textContent || "null")
          } catch {
            return { raw: clipText(node.textContent || "") }
          }
        })

      if (mode === "text") {
        const target = roots[0] || document.body || document.documentElement
        return { ok: true, value: { mode, value: clipText(target.innerText || target.textContent || ""), page } }
      }
      if (mode === "links") return { ok: true, value: { mode, items: links, count: links.length, page } }
      if (mode === "headings") return { ok: true, value: { mode, items: headings, count: headings.length, page } }
      if (mode === "forms") return { ok: true, value: { mode, items: forms, count: forms.length, page } }
      if (mode === "tables") return { ok: true, value: { mode, items: tables, count: tables.length, page } }
      if (mode === "cards") return { ok: true, value: { mode, items: cards, count: cards.length, page } }
      if (mode === "jsonld") return { ok: true, value: { mode, items: jsonld, count: jsonld.length, page } }

      return {
        ok: true,
        value: {
          mode: "auto",
          page,
          headings: headings.slice(0, Math.min(limit, 10)),
          links: links.slice(0, Math.min(limit, 10)),
          forms: forms.slice(0, Math.min(limit, 10)),
          tables: tables.slice(0, Math.min(limit, 5)),
          cards: cards.slice(0, Math.min(limit, 10)),
          jsonld: jsonld.slice(0, Math.min(limit, 5)),
        },
      }
    } catch (error) {
      return { ok: false, error: error?.message || String(error) }
    }
  }

  return { ok: false, error: `Unknown command: ${String(command)}` }
}

async function toolStatus() {
  const hostInfo = await getHostMetadata()
  const [nativeMessaging, debuggerPermission, downloadsPermission, hostAccess, incognitoAccess] = await Promise.all([
    hasNativeMessagingPermission(),
    hasDebuggerPermission(),
    hasDownloadsPermission(),
    hasHostAccessPermission(),
    isIncognitoAccessAllowed(),
  ])

  return {
    content: {
      backendKind: "profile",
      browserName: hostInfo.metadata.browserName,
      hostId: hostInfo.hostId,
      incognitoContext: !!chrome.extension?.inIncognitoContext,
      permissions: {
        nativeMessaging,
        debugger: debuggerPermission,
        downloads: downloadsPermission,
        hostAccess,
        cookies: !!chrome.cookies,
        incognitoAccess,
      },
      capabilities: {
        locators: ["css", "text", "label", "aria", "placeholder", "name", "id", "testid", "role", "frame", "nth"],
        evaluate: true,
        hover: true,
        pressKey: true,
        drag: true,
        dialogs: debuggerPermission,
        cookies: !!chrome.cookies,
        storageState: hostAccess,
        emulation: debuggerPermission,
        networkList: debuggerPermission,
        networkRouteBlock: debuggerPermission,
        networkMock: debuggerPermission,
        trace: debuggerPermission,
        har: debuggerPermission,
        video: false,
        isolatedContexts: incognitoAccess,
        browserExtract: true,
        browserTasks: true,
      },
    },
  }
}

function parseKeySpec(raw) {
  const tokens = String(raw || "")
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
  const keyToken = tokens.pop() || ""
  const modifiers = {
    alt: false,
    control: false,
    meta: false,
    shift: false,
  }
  for (const token of tokens) {
    if (/^(alt|option)$/i.test(token)) modifiers.alt = true
    else if (/^(ctrl|control)$/i.test(token)) modifiers.control = true
    else if (/^(meta|cmd|command)$/i.test(token)) modifiers.meta = true
    else if (/^shift$/i.test(token)) modifiers.shift = true
  }
  return {
    key: keyToken || String(raw || ""),
    modifiers,
  }
}

function keyDescriptor(keyToken) {
  const raw = String(keyToken || "").trim()
  const lowered = raw.toLowerCase()
  const special = {
    enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
    return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
    tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
    escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
    esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
    backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
    delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
    space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
    arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
    arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
    arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
    arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
    home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
    end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
    pageup: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
    pagedown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  }
  if (special[lowered]) return special[lowered]
  if (raw.length === 1 && /[a-z]/i.test(raw)) {
    const upper = raw.toUpperCase()
    return {
      key: upper,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      text: raw,
    }
  }
  if (raw.length === 1 && /[0-9]/.test(raw)) {
    return {
      key: raw,
      code: `Digit${raw}`,
      windowsVirtualKeyCode: raw.charCodeAt(0),
      text: raw,
    }
  }
  return {
    key: raw || "Unidentified",
    code: raw || "Unidentified",
    windowsVirtualKeyCode: raw ? raw.toUpperCase().charCodeAt(0) : 0,
  }
}

function keyModifiersMask(modifiers) {
  let mask = 0
  if (modifiers.alt) mask |= 1
  if (modifiers.control) mask |= 2
  if (modifiers.meta) mask |= 4
  if (modifiers.shift) mask |= 8
  return mask
}

async function dispatchTrustedKey(tabId, rawKey) {
  const parsed = parseKeySpec(rawKey)
  const descriptor = keyDescriptor(parsed.key)
  const modifiers = keyModifiersMask(parsed.modifiers)
  const modifierKeys = [
    parsed.modifiers.alt ? { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18 } : null,
    parsed.modifiers.control ? { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 } : null,
    parsed.modifiers.meta ? { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 } : null,
    parsed.modifiers.shift ? { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 } : null,
  ].filter(Boolean)

  for (const modifier of modifierKeys) {
    await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: modifier.key,
      code: modifier.code,
      windowsVirtualKeyCode: modifier.windowsVirtualKeyCode,
      nativeVirtualKeyCode: modifier.windowsVirtualKeyCode,
      modifiers,
    })
  }

  const keyDownType = descriptor.text && !modifierKeys.length ? "keyDown" : "rawKeyDown"
  await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
    type: keyDownType,
    key: descriptor.key,
    code: descriptor.code,
    text: descriptor.text,
    windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    modifiers,
  })

  await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: descriptor.key,
    code: descriptor.code,
    windowsVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    nativeVirtualKeyCode: descriptor.windowsVirtualKeyCode,
    modifiers,
  })

  for (const modifier of modifierKeys.reverse()) {
    await sendDebuggerCommand(tabId, "Input.dispatchKeyEvent", {
      type: "keyUp",
      key: modifier.key,
      code: modifier.code,
      windowsVirtualKeyCode: modifier.windowsVirtualKeyCode,
      nativeVirtualKeyCode: modifier.windowsVirtualKeyCode,
      modifiers,
    })
  }

  return {
    key: descriptor.key,
    modifiers: parsed.modifiers,
  }
}

function buildDebuggerEvaluateExpression({ expression, selector, index = 0, args = null }) {
  const rawExpression = String(expression || "").trim()
  const serializedSelector = typeof selector === "string" ? selector : ""
  const serializedArgs = JSON.stringify(args ?? null)
  const serializedIndex = Number.isFinite(index) ? index : 0
  return `(async () => {
    const selector = ${JSON.stringify(serializedSelector)};
    const index = ${JSON.stringify(serializedIndex)};
    const args = ${serializedArgs};
    let element = null;
    if (selector) {
      const matches = Array.from(document.querySelectorAll(selector));
      element = matches[index] || null;
    }
    const candidate = (${rawExpression});
    if (typeof candidate === "function") {
      return await candidate(element, args);
    }
    return candidate;
  })()`
}

async function toolGetActiveTab() {
  const tab = await getActiveTab()
  return { tabId: tab.id, content: { tabId: tab.id, url: tab.url, title: tab.title } }
}

function isProvisionalTabUrl(url) {
  const value = safeString(url).trim()
  if (!value) return true
  return value === "about:blank" || value === "chrome://newtab/" || value === "chrome://new-tab-page/"
}

function snapshotHasContent(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false
  if (safeString(snapshot.url).trim() || safeString(snapshot.title).trim() || safeString(snapshot.text).trim()) return true
  if (Array.isArray(snapshot.nodes) && snapshot.nodes.length) return true
  if (Array.isArray(snapshot.links) && snapshot.links.length) return true
  if (Array.isArray(snapshot.frames) && snapshot.frames.length) return true
  return false
}

async function waitForTabNavigationSettle(tabId, { requestedUrl, timeoutMs = 15000 } = {}) {
  const targetUrl = safeString(requestedUrl).trim()
  const deadline = Date.now() + Math.max(500, timeoutMs)
  let lastSeenTab = null

  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => null)
    if (!tab?.id) break
    lastSeenTab = tab
    if (!targetUrl) return tab
    if (!isProvisionalTabUrl(tab.url) && (tab.status === "complete" || safeString(tab.title).trim())) {
      return tab
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  return lastSeenTab
}

async function toolOpenTab({ url, active = true, incognito = false }) {
  const createOptions = {}
  if (typeof url === "string" && url.trim()) createOptions.url = url.trim()
  if (typeof active === "boolean") createOptions.active = active
  if (incognito) {
    const windowsBefore = await chrome.windows.getAll({ populate: false }).catch(() => [])
    const existingWindowIds = new Set(
      windowsBefore.map((entry) => (Number.isFinite(entry?.id) ? entry.id : null)).filter((entry) => entry !== null)
    )
    const tabsBefore = await chrome.tabs.query({}).catch(() => [])
    const existingTabIds = new Set(
      tabsBefore
        .filter((entry) => entry?.incognito && Number.isFinite(entry?.id))
        .map((entry) => entry.id)
    )
    const window = await chrome.windows.create({
      url: createOptions.url,
      focused: typeof active === "boolean" ? active : true,
      incognito: true,
    })
    let windowId = Number.isFinite(window?.id) ? window.id : null
    let tab = Array.isArray(window?.tabs) ? window.tabs.find((entry) => !!entry?.id) : null
    const resolveIncognitoTab = async () => {
      if (!tab?.id && Number.isFinite(windowId)) {
        const tabs = await chrome.tabs.query({ windowId }).catch(() => [])
        tab =
          tabs.find((entry) => !!entry?.id && !existingTabIds.has(entry.id)) ||
          tabs.find((entry) => !!entry?.id) ||
          null
      }
      if (!tab?.id) {
        const windowsAfter = await chrome.windows.getAll({ populate: true }).catch(() => [])
        const fallbackWindow =
          windowsAfter.find((entry) => entry?.incognito && Number.isFinite(entry?.id) && !existingWindowIds.has(entry.id)) ||
          windowsAfter.find(
            (entry) =>
              entry?.incognito &&
              Array.isArray(entry?.tabs) &&
              entry.tabs.some((item) => Number.isFinite(item?.id) && !existingTabIds.has(item.id))
          ) ||
          null
        if (fallbackWindow) {
          windowId = Number.isFinite(fallbackWindow.id) ? fallbackWindow.id : windowId
          tab = Array.isArray(fallbackWindow.tabs)
            ? fallbackWindow.tabs.find((entry) => !!entry?.id && !existingTabIds.has(entry.id)) ||
              fallbackWindow.tabs.find((entry) => !!entry?.id) ||
              null
            : null
        }
      }
    }
    await resolveIncognitoTab()
    const deadline = Date.now() + 4000
    while (!tab?.id && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
      await resolveIncognitoTab()
    }
    if (!tab?.id) {
      return {
        tabId: null,
        content: {
          tabId: null,
          url: createOptions.url || null,
          active: typeof active === "boolean" ? active : false,
          windowId,
          incognito: true,
          pending: true,
        },
      }
    }
    const settledTab = await waitForTabNavigationSettle(tab.id, { requestedUrl: createOptions.url })
    return {
      tabId: tab.id,
      content: {
        tabId: tab.id,
        url: settledTab?.url || tab.url,
        active: !!(settledTab?.active ?? tab.active),
        windowId: windowId ?? settledTab?.windowId ?? tab.windowId,
        incognito: true,
        status: settledTab?.status || null,
        title: settledTab?.title || "",
      },
    }
  }

  const tab = await chrome.tabs.create(createOptions)
  const settledTab = await waitForTabNavigationSettle(tab.id, { requestedUrl: createOptions.url })
  return {
    tabId: tab.id,
    content: {
      tabId: tab.id,
      url: settledTab?.url || tab.url,
      active: !!(settledTab?.active ?? tab.active),
      windowId: settledTab?.windowId ?? tab.windowId,
      incognito: !!(settledTab?.incognito ?? tab.incognito),
      status: settledTab?.status || null,
      title: settledTab?.title || "",
    },
  }
}

async function toolCloseTab({ tabId }) {
  if (!Number.isFinite(tabId)) throw new Error("tabId is required")
  await chrome.tabs.remove(tabId)
  return { tabId, content: { tabId, closed: true } }
}

async function toolNavigate({ url, tabId }) {
  if (!url) throw new Error("URL is required")
  const tab = await getTabById(tabId)

  await new Promise((resolve) => {
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tab.id && info.status === "complete") {
        chrome.tabs.onUpdated.removeListener(listener)
        resolve()
      }
    }
    chrome.tabs.onUpdated.addListener(listener)
    chrome.tabs.update(tab.id, { url }).catch(() => {
      chrome.tabs.onUpdated.removeListener(listener)
      resolve()
    })
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener)
      resolve()
    }, 30000)
  })

  return { tabId: tab.id, content: `Navigated to ${url}` }
}

async function toolClick({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const navigationTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(1000, timeoutMs) : 4000

  let result = null
  let interaction = null
  let dialogInteraction = null
  const target = await runInPage(tab.id, "resolve_click_target", { selector, index, timeoutMs, pollMs })
  if (!target?.ok) throw new Error(target?.error || "Click failed")
  if (target?.link?.href && isDirectNavigableHref(target.link.href)) {
    interaction = await followDirectLink(tab, target, {
      selector,
      index,
      timeoutMs,
      pollMs,
      navigationTimeoutMs,
    })
    result = target
  } else if (target?.link?.href && isJavascriptHref(target.link.href)) {
    const parsedSubmit = parseDoSubmitParamsHref(target.link.href)
    interaction = await captureInteractionOutcome(
      tab.id,
      async () => {
        await dispatchMainWorldClick(tab.id, { selector, index, point: target.point })
      },
      { timeoutMs, expectedUrl: target?.link?.href }
    )
    if (parsedSubmit && (!interaction?.kind || interaction.kind === "none")) {
      interaction = await captureInteractionOutcome(
        tab.id,
        async () => {
          await dispatchPortalSubmitParamsClick(tab.id, {
            selector,
            index,
            point: target.point,
            action: parsedSubmit.action,
            params: parsedSubmit.params,
          })
        },
        { timeoutMs, expectedUrl: parsedSubmit.action || target?.link?.href }
      )
    }
    result = result || target
  } else if (target.opensNewTab && target?.link?.href) {
    interaction = await openLinkInNewTab(tab.id, target.link.href, {
      timeoutMs: navigationTimeoutMs,
    })
    result = target
  } else {
    const debugState = await ensureDebuggerAttached(tab.id)
    if (debugState.attached && !target.preferDomClick) {
      const dialogWatcher = watchForNextDialogOpen(tab.id, timeoutMs || 2000)
      interaction = await captureInteractionOutcome(
        tab.id,
        async () => {
          try {
            await focusTabWindow(tab.id)
            const trustedClick = dispatchTrustedClick(tab.id, target.point)
            const dialog = await Promise.race([
              trustedClick.then(() => null),
              dialogWatcher.promise.catch(() => null),
            ])
            if (dialog) {
              dialogInteraction = { kind: "dialog", tab, sourceTab: tab, dialog }
              return
            }
            await trustedClick
          } catch (error) {
            if (!isDebuggerDetachedError(error)) throw error
            result = await runInPage(tab.id, "click", { selector, index, timeoutMs, pollMs })
            if (!result?.ok) throw new Error(result?.error || "Click failed")
          } finally {
            dialogWatcher.promise.catch(() => {})
            dialogWatcher.cancel()
          }
        },
        { timeoutMs, expectedUrl: target?.link?.href }
      )
      if (dialogInteraction) {
        interaction = dialogInteraction
      }
      result = result || target
      if (target.isSubmitLike && (!interaction?.kind || interaction.kind === "none")) {
        interaction = await captureInteractionOutcome(
          tab.id,
          async () => {
            result = await runInPage(tab.id, "click", { selector, index, timeoutMs, pollMs })
            if (!result?.ok) throw new Error(result?.error || "Click failed")
          },
          { timeoutMs, expectedUrl: target?.link?.href }
        )
        result = result || target
      }
    } else {
      interaction = await captureInteractionOutcome(
        tab.id,
        async () => {
          result = await runInPage(tab.id, "click", { selector, index, timeoutMs, pollMs })
          if (!result?.ok) throw new Error(result?.error || "Click failed")
        },
        { timeoutMs, expectedUrl: target?.link?.href }
      )
    }
  }
  const used = result.selectorUsed || selector
  const content = buildInteractionContent(used, interaction, tab.id)
  return { tabId: content.tabId, content }
}

async function toolHover({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const target = await runInPage(tab.id, "resolve_click_target", { selector, index, timeoutMs, pollMs })
  if (!target?.ok) throw new Error(target?.error || "Hover failed")

  const debugState = await ensureDebuggerAttached(tab.id)
  if (debugState.attached) {
    try {
      await focusTabWindow(tab.id)
      await sendDebuggerCommand(tab.id, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: target.point.x,
        y: target.point.y,
        button: "none",
        buttons: 0,
      })
      return { tabId: tab.id, content: JSON.stringify({ selector: target.selectorUsed || selector, hovered: true, point: target.point }) }
    } catch (error) {
      if (!isDebuggerDetachedError(error)) throw error
    }
  }

  const result = await runInPage(tab.id, "hover", { selector, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Hover failed")
  return { tabId: tab.id, content: JSON.stringify({ selector: result.selectorUsed || selector, hovered: true, point: result.point }) }
}

async function toolPressKey({ key, tabId }) {
  if (!key) throw new Error("key is required")
  const tab = await getTabById(tabId)
  const debugState = await ensureDebuggerAttached(tab.id)
  if (debugState.attached) {
    try {
      await focusTabWindow(tab.id)
      const result = await dispatchTrustedKey(tab.id, key)
      return { tabId: tab.id, content: JSON.stringify({ ok: true, ...result }) }
    } catch (error) {
      if (!isDebuggerDetachedError(error)) throw error
    }
  }

  const result = await runInPage(tab.id, "press_key", { key })
  if (!result?.ok) throw new Error(result?.error || "Key press failed")
  return { tabId: tab.id, content: JSON.stringify(result) }
}

async function toolType({ selector, text, tabId, clear = false, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  if (text === undefined) throw new Error("Text is required")
  const tab = await getTabById(tabId)
  const typedText = String(text)

  let result = null
  const debugState = await ensureDebuggerAttached(tab.id)
  if (debugState.attached) {
    const prepared = await runInPage(tab.id, "prepare_type", { selector, clear, index, timeoutMs, pollMs })
    if (!prepared?.ok) throw new Error(prepared?.error || "Type failed")
    const expectedValue = `${clear ? "" : String(prepared.currentValue || "")}${typedText}`

    const verifyTypedValue = async () => {
      const verified = await runInPage(tab.id, "verify_type", { selector, index, timeoutMs, pollMs })
      if (!verified?.ok) throw new Error(verified?.error || "Type verification failed")
      return verified
    }

    const tryDomType = async () => {
      const domTyped = await runInPage(tab.id, "type", { selector, text, clear, index, timeoutMs, pollMs })
      if (!domTyped?.ok) throw new Error(domTyped?.error || "Type failed")
      const verified = await verifyTypedValue()
      if (String(verified.value || "") !== expectedValue) {
        throw new Error(
          `Type verification failed for ${verified.selectorUsed || selector}: expected=${JSON.stringify(expectedValue)} actual=${JSON.stringify(String(verified.value || ""))}`
        )
      }
      return { ...domTyped, selectorUsed: verified.selectorUsed || domTyped.selectorUsed }
    }

    const tryTrustedType = async () => {
      await focusTabWindow(tab.id)
      await dispatchTrustedText(tab.id, prepared.point, typedText, clear)
      const verified = await verifyTypedValue()
      if (String(verified.value || "") !== expectedValue) {
        throw new Error(
          `Type verification failed for ${verified.selectorUsed || selector}: expected=${JSON.stringify(expectedValue)} actual=${JSON.stringify(String(verified.value || ""))}`
        )
      }
      return { ...prepared, selectorUsed: verified.selectorUsed || prepared.selectorUsed }
    }

    const preferDomType = prepared.tag === "input" || prepared.tag === "textarea"
    try {
      result = preferDomType ? await tryDomType() : await tryTrustedType()
    } catch (error) {
      if (!preferDomType && !isDebuggerDetachedError(error)) {
        result = await tryDomType()
      } else if (preferDomType) {
        try {
          result = await tryTrustedType()
        } catch (trustedError) {
          if (!isDebuggerDetachedError(trustedError)) throw trustedError
          result = await tryDomType()
        }
      } else {
        throw error
      }
    }
  } else {
    result = await runInPage(tab.id, "type", { selector, text, clear, index, timeoutMs, pollMs })
    if (!result?.ok) throw new Error(result?.error || "Type failed")
  }
  const used = result.selectorUsed || selector
  return { tabId: tab.id, content: `Typed "${typedText}" into ${used}` }
}

async function toolCheck({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const result = await runInPage(tab.id, "check", { selector, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Check failed")
  return { tabId: tab.id, content: JSON.stringify({ selector: result.selectorUsed || selector, checked: result.checked, type: result.type }) }
}

async function toolUncheck({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const result = await runInPage(tab.id, "uncheck", { selector, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Uncheck failed")
  return { tabId: tab.id, content: JSON.stringify({ selector: result.selectorUsed || selector, checked: result.checked, type: result.type }) }
}

async function toolFocus({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const result = await runInPage(tab.id, "focus", { selector, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Focus failed")
  return { tabId: tab.id, content: JSON.stringify(result) }
}

async function toolBlur({ selector, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)
  const result = await runInPage(tab.id, "blur", { selector, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Blur failed")
  return { tabId: tab.id, content: JSON.stringify(result) }
}

async function toolDrag({ selector, targetSelector, tabId, index = 0, targetIndex = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("selector is required")
  if (!targetSelector) throw new Error("targetSelector is required")
  const tab = await getTabById(tabId)
  const result = await runInPage(tab.id, "drag", {
    selector,
    targetSelector,
    index,
    targetIndex,
    timeoutMs,
    pollMs,
  })
  if (!result?.ok) throw new Error(result?.error || "Drag failed")
  return { tabId: tab.id, content: JSON.stringify(result) }
}

async function toolEvaluate({ expression, selector, tabId, index = 0, timeoutMs, pollMs, args = null }) {
  if (!expression) throw new Error("expression is required")
  const tab = await getTabById(tabId)
  const debugState = await ensureDebuggerAttached(tab.id)
  if (debugState.attached) {
    try {
      const value = await sendDebuggerCommand(tab.id, "Runtime.evaluate", {
        expression: buildDebuggerEvaluateExpression({ expression, selector, index, args }),
        returnByValue: true,
        awaitPromise: true,
        allowUnsafeEvalBlockedByCSP: true,
      })
      if (value?.exceptionDetails) {
        throw new Error(value.exceptionDetails.text || "Evaluate failed")
      }
      const out = value?.result?.value ?? null
      return { tabId: tab.id, content: typeof out === "string" ? out : JSON.stringify(out, null, 2) }
    } catch (error) {
      if (!isDebuggerDetachedError(error)) throw error
    }
  }

  const result = await runInPage(tab.id, "evaluate", {
    expression,
    selector,
    index,
    timeoutMs,
    pollMs,
    args,
  })
  if (!result?.ok) throw new Error(result?.error || "Evaluate failed")
  return { tabId: tab.id, content: typeof result.value === "string" ? result.value : JSON.stringify(result.value, null, 2) }
}

async function toolHandleDialog({ action, promptText, tabId }) {
  if (!action) throw new Error("action is required")
  const normalized = String(action).trim().toLowerCase()
  if (!["accept", "dismiss"].includes(normalized)) {
    throw new Error("action must be accept or dismiss")
  }
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) {
    throw new Error(state.unavailableReason || "Debugger not attached")
  }
  const dialog = state.dialogs[state.dialogs.length - 1]
  if (!dialog) throw new Error("No pending dialog for this tab")
  await sendDebuggerCommand(tab.id, "Page.handleJavaScriptDialog", {
    accept: normalized === "accept",
    promptText: typeof promptText === "string" ? promptText : undefined,
  })
  state.dialogs.pop()
  return {
    tabId: tab.id,
    content: JSON.stringify({
      handled: true,
      action: normalized,
      type: dialog.type,
      message: dialog.message,
    }),
  }
}

async function toolSelect({ selector, value, label, optionIndex, tabId, index = 0, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  if (value === undefined && label === undefined && optionIndex === undefined) {
    throw new Error("value, label, or optionIndex is required")
  }
  const tab = await getTabById(tabId)

  const result = await runInPage(tab.id, "select", { selector, value, label, optionIndex, index, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Select failed")
  const used = result.selectorUsed || selector
  const valueText = result.value ? String(result.value) : ""
  const labelText = result.label ? String(result.label) : ""
  const summary = labelText && valueText && labelText !== valueText ? `${labelText} (${valueText})` : labelText || valueText
  return { tabId: tab.id, content: `Selected ${summary || "option"} in ${used}` }
}

async function toolScreenshot({ tabId, fullPage = false }) {
  const tab = await getTabById(tabId)

  if (fullPage) {
    const [previousActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
    try {
      if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true })
        await new Promise((resolve) => setTimeout(resolve, 75))
      }

      const metrics = await runInPage(tab.id, "get_full_page_metrics", {})
      if (!metrics?.ok || !metrics?.value) throw new Error("Failed to read full-page metrics")

      const info = metrics.value
      const dpr = Math.max(1, Number(info.devicePixelRatio) || 1)
      const viewportWidth = Math.max(1, Math.ceil(Number(info.viewportWidth) || 1))
      const viewportHeight = Math.max(1, Math.ceil(Number(info.viewportHeight) || 1))
      const pageHeight = Math.max(viewportHeight, Math.ceil(Number(info.pageHeight) || viewportHeight))
      const pageWidth = Math.max(viewportWidth, Math.ceil(Number(info.pageWidth) || viewportWidth))
      const fixedTopOverlayHeight = Math.max(0, Math.min(viewportHeight - 1, Math.ceil(Number(info.fixedTopOverlayHeight) || 0)))
      const originalScrollX = Math.max(0, Math.ceil(Number(info.scrollX) || 0))
      const originalScrollY = Math.max(0, Math.ceil(Number(info.scrollY) || 0))
      const maxScrollY = Math.max(0, pageHeight - viewportHeight)
      const step = Math.max(1, viewportHeight - fixedTopOverlayHeight)
      const canvasWidth = Math.max(1, Math.round(viewportWidth * dpr))
      const canvasHeight = Math.max(1, Math.round(pageHeight * dpr))
      const canvas = new OffscreenCanvas(canvasWidth, canvasHeight)
      const context = canvas.getContext("2d")
      if (!context) throw new Error("Failed to create screenshot canvas")

      async function decodeCapture(dataUrl) {
        const response = await fetch(dataUrl)
        const blob = await response.blob()
        return await createImageBitmap(blob)
      }

      function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onloadend = () => resolve(String(reader.result || ""))
          reader.onerror = () => reject(reader.error || new Error("Failed to read screenshot blob"))
          reader.readAsDataURL(blob)
        })
      }

      try {
        for (let targetY = 0; targetY <= maxScrollY; targetY += step) {
          const y = Math.min(targetY, maxScrollY)
          const scrolled = await runInPage(tab.id, "set_scroll_position", { x: 0, y })
          const actualY = Math.max(0, Math.ceil(Number(scrolled?.value?.scrollY) || y))
          await new Promise((resolve) => setTimeout(resolve, 120))

          const png = await captureVisibleTabWithRetry(tab.windowId, { format: "png" })
          const image = await decodeCapture(png)

          const cropTopCss = actualY === 0 ? 0 : Math.min(fixedTopOverlayHeight, actualY)
          const cropTopPx = Math.max(0, Math.round(cropTopCss * dpr))
          const destY = Math.max(0, Math.round((actualY + cropTopCss) * dpr))
          const srcHeight = Math.max(1, image.height - cropTopPx)
          const destHeight = Math.min(srcHeight, canvasHeight - destY)
          if (destHeight > 0) {
            context.drawImage(
              image,
              0,
              cropTopPx,
              Math.min(image.width, canvasWidth),
              destHeight,
              0,
              destY,
              Math.min(image.width, canvasWidth),
              destHeight
            )
          }
          image.close()

          if (actualY >= maxScrollY) break
        }
      } finally {
        await runInPage(tab.id, "set_scroll_position", { x: originalScrollX, y: originalScrollY }).catch(() => {})
      }

      const blob = await canvas.convertToBlob({ type: "image/png" })
      const dataUrl = await blobToDataUrl(blob)
      return { tabId: tab.id, content: dataUrl }
    } finally {
      if (previousActive?.id && previousActive.id !== tab.id) {
        await chrome.tabs.update(previousActive.id, { active: true }).catch(() => {})
      }
    }
  }

  const [previousActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId })
  try {
    if (!tab.active) {
      await chrome.tabs.update(tab.id, { active: true })
      await new Promise((resolve) => setTimeout(resolve, 75))
    }
    const png = await captureVisibleTabWithRetry(tab.windowId, { format: "png" })
    return { tabId: tab.id, content: png }
  } finally {
    if (previousActive?.id && previousActive.id !== tab.id) {
      await chrome.tabs.update(previousActive.id, { active: true }).catch(() => {})
    }
  }
}

async function toolSnapshot({ tabId }) {
  const tab = await getTabById(tabId)

  const debugState = await ensureDebuggerAttached(tab.id)
  if (debugState.attached) {
    try {
      const snapshot = await collectCrossOriginSnapshot(tab.id)
      if (snapshotHasContent(snapshot)) {
        return { tabId: tab.id, content: JSON.stringify(snapshot, null, 2) }
      }
    } catch {}
  }

  const result = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      function safeText(s) {
        return typeof s === "string" ? s : ""
      }

      function isVisible(el) {
        if (!el) return false
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        const style = window.getComputedStyle(el)
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false
        return true
      }

      function pseudoText(el) {
        try {
          const before = window.getComputedStyle(el, "::before").content
          const after = window.getComputedStyle(el, "::after").content
          const norm = (v) => {
            const s = safeText(v)
            if (!s || s === "none") return ""
            return s.replace(/^"|"$/g, "")
          }
          return { before: norm(before), after: norm(after) }
        } catch {
          return { before: "", after: "" }
        }
      }

      function getName(el) {
        const aria = el.getAttribute("aria-label")
        if (aria) return aria
        const alt = el.getAttribute("alt")
        if (alt) return alt
        const title = el.getAttribute("title")
        if (title) return title
        const placeholder = el.getAttribute("placeholder")
        if (placeholder) return placeholder
        const txt = safeText(el.innerText)
        if (txt.trim()) return txt.slice(0, 200)
        const pt = pseudoText(el)
        const combo = `${pt.before} ${pt.after}`.trim()
        if (combo) return combo.slice(0, 200)
        return ""
      }

      function buildElement(el, depth = 0, uid = 0) {
        if (!el || depth > 12) return { nodes: [], nextUid: uid }
        if (!isVisible(el)) return { nodes: [], nextUid: uid }

        const nodes = []
        const isInteractive =
          ["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) ||
          el.getAttribute("onclick") ||
          el.getAttribute("role") === "button" ||
          el.isContentEditable

        const name = getName(el)
        const pt = pseudoText(el)
        const shouldInclude = isInteractive || name.trim() || pt.before || pt.after

        if (shouldInclude) {
          const node = {
            uid: `e${uid}`,
            role: el.getAttribute("role") || el.tagName.toLowerCase(),
            name: name,
            tag: el.tagName.toLowerCase(),
          }

          if (pt.before) node.before = pt.before
          if (pt.after) node.after = pt.after
          if (el.href) node.href = el.href

          if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
            node.type = el.type
            node.value = el.value
            if (el.readOnly) node.readOnly = true
            if (el.disabled) node.disabled = true
          }

          if (el.id) {
            const escapedId =
              window.CSS && window.CSS.escape ? window.CSS.escape(el.id) : el.id.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
            node.selector = `#${escapedId}`
          }
          else if (el.className && typeof el.className === "string") {
            const cls = el.className.trim().split(/\s+/).slice(0, 2).join(".")
            if (cls) node.selector = `${el.tagName.toLowerCase()}.${cls}`
          }

          nodes.push(node)
          uid++
        }

        if (el.shadowRoot) {
          const shadowChildren = Array.from(el.shadowRoot.children || [])
          for (const child of shadowChildren) {
            const r = buildElement(child, depth + 1, uid)
            nodes.push(...r.nodes)
            uid = r.nextUid
          }
        }

        if (el.tagName === "IFRAME") {
          try {
            const frameBody = el.contentDocument?.body
            if (frameBody) {
              const r = buildElement(frameBody, depth + 1, uid)
              nodes.push(...r.nodes)
              uid = r.nextUid
            }
          } catch {}
        }

        for (const child of el.children) {
          const r = buildElement(child, depth + 1, uid)
          nodes.push(...r.nodes)
          uid = r.nextUid
        }

        return { nodes, nextUid: uid }
      }

      function getAllLinks() {
        const links = []
        const seen = new Set()
        document.querySelectorAll("a[href]").forEach((a) => {
          const href = a.href
          if (href && !seen.has(href) && !href.startsWith("javascript:")) {
            seen.add(href)
            const text = a.innerText?.trim().slice(0, 100) || a.getAttribute("aria-label") || ""
            links.push({ href, text })
          }
        })
        return links.slice(0, 200)
      }

      let pageText = ""
      try {
        pageText = safeText(document.body?.innerText || "").slice(0, 20000)
      } catch {}

      const built = buildElement(document.body).nodes.slice(0, 800)

      return {
        url: location.href,
        title: document.title,
        text: pageText,
        nodes: built,
        links: getAllLinks(),
      }
    },
    world: "ISOLATED",
  })

  return { tabId: tab.id, content: JSON.stringify(result[0]?.result, null, 2) }
}

async function toolGetTabs() {
  const tabs = await chrome.tabs.query({})
  const out = tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active, windowId: t.windowId }))
  return { content: JSON.stringify(out, null, 2) }
}

async function toolFocusTabWindow({ tabId }) {
  const tab = await getTabById(tabId)
  const focused = await focusTabWindow(tab.id)
  await syncHostMetadata().catch(() => {})
  return {
    content: {
      tabId: focused?.id || tab.id,
      windowId: focused?.windowId ?? tab.windowId ?? null,
      active: !!(focused?.active ?? tab.active),
      url: focused?.url || tab.url || null,
      title: focused?.title || tab.title || "",
    },
  }
}

async function toolQuery({
  tabId,
  selector,
  mode = "text",
  attribute,
  property,
  limit,
  index = 0,
  timeoutMs,
  pollMs,
  pattern,
  flags,
}) {
  if (!selector && mode !== "page_text") throw new Error("selector is required")
  const tab = await getTabById(tabId)

  if (mode === "page_text") {
    const debugState = await ensureDebuggerAttached(tab.id)
    if (debugState.attached) {
      try {
        const value = await collectCrossOriginFrameText(tab.id, limit, pattern, flags)
        if (safeString(value?.text).trim() || safeString(value?.url).trim() || safeString(value?.title).trim()) {
          return { tabId: tab.id, content: JSON.stringify({ ok: true, value }, null, 2) }
        }
      } catch {}
    }
  }

  const result = await runInPage(tab.id, "query", {
    selector,
    mode,
    attribute,
    property,
    limit,
    index,
    timeoutMs,
    pollMs,
    pattern,
    flags,
  })

  if (!result?.ok) throw new Error(result?.error || "Query failed")

  if (mode === "list" || mode === "property" || mode === "exists" || mode === "page_text") {
    return { tabId: tab.id, content: JSON.stringify(result, null, 2) }
  }

  return { tabId: tab.id, content: typeof result.value === "string" ? result.value : JSON.stringify(result.value) }
}

async function toolExtract({ tabId, selector, mode = "auto", limit, textLimit, visibleOnly = true, attributes, index = 0, timeoutMs, pollMs }) {
  const tab = await getTabById(tabId)
  const hasHostAccess = await hasHostAccessPermission()
  if (!hasHostAccess) {
    throw new Error(`Site access permission not granted. ${PERMISSION_HINT}`)
  }

  const execResult = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: (options) => {
      try {
        const safeString = (value) => (typeof value === "string" ? value : "")
        const normalizeSelectorList = (raw) => {
          if (Array.isArray(raw)) return raw.map((entry) => safeString(entry).trim()).filter(Boolean)
          const text = safeString(raw).trim()
          if (!text) return []
          const parts = text.split(",").map((entry) => entry.trim()).filter(Boolean)
          return parts.length ? parts : [text]
        }
        const clamp = (value, min, max, fallback) => {
          const num = Number(value)
          if (!Number.isFinite(num)) return fallback
          return Math.min(max, Math.max(min, num))
        }
        const selectors = normalizeSelectorList(options.selector)
        const mode = safeString(options.mode || "auto") || "auto"
        const limit = clamp(options.limit, 1, 200, 25)
        const textLimit = clamp(options.textLimit, 50, 20000, 4000)
        const visibleOnly = options.visibleOnly !== false
        const attributeNames = Array.isArray(options.attributes)
          ? options.attributes.filter((name) => typeof name === "string" && name)
          : []
        const clip = (value) => safeString(value || "").replace(/\s+/g, " ").trim().slice(0, textLimit)
        const isVisible = (node) => {
          if (!node || !(node instanceof Element)) return true
          const style = window.getComputedStyle(node)
          if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") === 0) return false
          const rect = node.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        }
        const includeNode = (node) => !visibleOnly || isVisible(node)
        const uniqueBy = (items, keyFn) => {
          const seen = new Set()
          const out = []
          for (const item of items) {
            const key = keyFn(item)
            if (!key || seen.has(key)) continue
            seen.add(key)
            out.push(item)
          }
          return out
        }
        const queryAll = (root, selectorText) => {
          if (!root || typeof root.querySelectorAll !== "function") return []
          try {
            return Array.from(root.querySelectorAll(selectorText))
          } catch {
            return []
          }
        }
        const queryIncludingSelf = (root, selectorText) => {
          const nested = queryAll(root, selectorText)
          if (root && root instanceof Element) {
            try {
              if (root.matches(selectorText)) return [root, ...nested]
            } catch {}
          }
          return nested
        }
        const applyAttrs = (node) => {
          if (!attributeNames.length || !(node instanceof Element)) return undefined
          const values = {}
          for (const name of attributeNames) {
            const value = node.getAttribute(name)
            if (value != null) values[name] = value
          }
          return Object.keys(values).length ? values : undefined
        }

        const roots = selectors.length
          ? uniqueBy(
              selectors.flatMap((selectorText) => queryAll(document, selectorText)),
              (node) => node
            )
          : [document]
        const effectiveRoots = roots.length ? roots : [document]
        const page = {
          title: document.title || "",
          url: location.href,
          text: clip(document.body ? document.body.innerText || document.body.textContent || "" : ""),
        }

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
          (item) => `${item.href}|${item.text}`
        ).slice(0, limit)

        const headings = effectiveRoots
          .flatMap((root) =>
            queryIncludingSelf(root, "h1,h2,h3,h4,h5,h6")
              .filter(includeNode)
              .map((node) => ({
                level: Number(String(node.tagName || "H0").replace(/^H/i, "")) || 0,
                text: clip(node.innerText || node.textContent || ""),
                id: node.id || "",
                attributes: applyAttrs(node),
              }))
          )
          .slice(0, limit)

        const forms = effectiveRoots
          .flatMap((root) =>
            queryIncludingSelf(root, "input,select,textarea,button")
              .filter(includeNode)
              .map((node) => {
                let labelNode = null
                if (node.id) {
                  try {
                    labelNode = document.querySelector(`label[for="${node.id}"]`)
                  } catch {}
                }
                const tag = String(node.tagName || "").toLowerCase()
                return {
                  tag,
                  type: clip(node.getAttribute && node.getAttribute("type")) || tag,
                  name: node.getAttribute && node.getAttribute("name") || "",
                  id: node.id || "",
                  label: clip(labelNode ? labelNode.textContent : node.getAttribute && node.getAttribute("aria-label")),
                  placeholder: clip(node.getAttribute && node.getAttribute("placeholder")),
                  value: tag === "input" || tag === "textarea" || tag === "select" ? String(node.value ?? "") : clip(node.innerText || node.textContent || ""),
                  checked: "checked" in node ? !!node.checked : undefined,
                  disabled: "disabled" in node ? !!node.disabled : undefined,
                  attributes: applyAttrs(node),
                }
              })
          )
          .slice(0, limit)

        const tables = effectiveRoots
          .flatMap((root) =>
            queryIncludingSelf(root, "table")
              .filter(includeNode)
              .map((table) => {
                const rows = Array.from(table.querySelectorAll("tr")).slice(0, limit)
                return {
                  headers: Array.from(table.querySelectorAll("th")).slice(0, limit).map((cell) => clip(cell.innerText || cell.textContent || "")),
                  rows: rows.map((row) => Array.from(row.querySelectorAll("th,td")).slice(0, limit).map((cell) => clip(cell.innerText || cell.textContent || ""))),
                  attributes: applyAttrs(table),
                }
              })
          )
          .slice(0, limit)

        const cardRoots = selectors.length
          ? effectiveRoots
          : uniqueBy(
              effectiveRoots.flatMap((root) =>
                queryAll(root, "article,[data-card],[data-testid*='card'],.card,li")
                  .filter(includeNode)
                  .slice(0, limit * 2)
              ),
              (node) => node
            )
        const cards = cardRoots.slice(0, limit).map((node) => ({
          text: clip(node.innerText || node.textContent || ""),
          links: queryAll(node, "a[href]").slice(0, 5).map((link) => ({
            text: clip(link.innerText || link.textContent || ""),
            href: link.href || link.getAttribute("href") || "",
          })),
          headings: queryAll(node, "h1,h2,h3,h4,h5,h6,strong,b").slice(0, 3).map((child) => clip(child.innerText || child.textContent || "")),
          attributes: applyAttrs(node),
        }))

        const jsonld = queryAll(document, 'script[type="application/ld+json"]')
          .slice(0, limit)
          .map((node) => {
            try {
              return JSON.parse(node.textContent || "null")
            } catch {
              return { raw: clip(node.textContent || "") }
            }
          })

        if (mode === "text") {
          const target = effectiveRoots[0] || document.body || document.documentElement
          return { ok: true, value: { mode, value: clip(target.innerText || target.textContent || ""), page } }
        }
        if (mode === "links") return { ok: true, value: { mode, items: links, count: links.length, page } }
        if (mode === "headings") return { ok: true, value: { mode, items: headings, count: headings.length, page } }
        if (mode === "forms") return { ok: true, value: { mode, items: forms, count: forms.length, page } }
        if (mode === "tables") return { ok: true, value: { mode, items: tables, count: tables.length, page } }
        if (mode === "cards") return { ok: true, value: { mode, items: cards, count: cards.length, page } }
        if (mode === "jsonld") return { ok: true, value: { mode, items: jsonld, count: jsonld.length, page } }
        return {
          ok: true,
          value: {
            mode: "auto",
            page,
            headings: headings.slice(0, Math.min(limit, 10)),
            links: links.slice(0, Math.min(limit, 10)),
            forms: forms.slice(0, Math.min(limit, 10)),
            tables: tables.slice(0, Math.min(limit, 5)),
            cards: cards.slice(0, Math.min(limit, 10)),
            jsonld: jsonld.slice(0, Math.min(limit, 5)),
          },
        }
      } catch (error) {
        return { ok: false, error: error?.message || String(error) }
      }
    },
    args: [{
      selector,
      mode,
      limit,
      textLimit,
      visibleOnly,
      attributes,
      index,
      timeoutMs,
      pollMs,
    }],
  })
  const result = execResult?.[0]?.result
  if (!result?.ok) throw new Error(result?.error || "Extract failed")
  return { tabId: tab.id, content: JSON.stringify(result.value, null, 2) }
}

async function toolScroll({ x = 0, y = 0, selector, tabId, timeoutMs, pollMs }) {
  const tab = await getTabById(tabId)

  const result = await runInPage(tab.id, "scroll", { x, y, selector, timeoutMs, pollMs })
  if (!result?.ok) throw new Error(result?.error || "Scroll failed")
  const target = result.selectorUsed ? `to ${result.selectorUsed}` : `by (${x}, ${y})`
  return { tabId: tab.id, content: `Scrolled ${target}` }
}

async function toolWait({ ms = 1000, tabId }) {
  await new Promise((resolve) => setTimeout(resolve, ms))
  return { tabId, content: `Waited ${ms}ms` }
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

function normalizeDownloadTimeoutMs(value) {
  return clampNumber(value, 0, 60000, 60000)
}

function getBasename(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return ""
  return raw.split(/[\\/]/).pop() || ""
}

function normalizeDownloadUrl(value) {
  const raw = typeof value === "string" ? value.trim() : ""
  if (!raw) return ""
  try {
    const url = new URL(raw)
    url.hash = ""
    return url.href
  } catch {
    return raw
  }
}

function deriveFilenameFromUrl(value) {
  const normalized = normalizeDownloadUrl(value)
  if (!normalized) return ""
  try {
    const url = new URL(normalized)
    return getBasename(decodeURIComponent(url.pathname))
  } catch {
    return ""
  }
}

function normalizeFilenameForMatch(value) {
  const base = getBasename(value)
  if (!base) return ""
  return base.replace(/ \(\d+\)(\.[^.]+)?$/, "$1").toLowerCase()
}

function buildDownloadMatcher({ startedAt, expectedUrl, expectedFilename }) {
  const normalizedUrl = normalizeDownloadUrl(expectedUrl)
  const filenameHint = getBasename(expectedFilename) || deriveFilenameFromUrl(expectedUrl)
  const lowerFilenameHint = normalizeFilenameForMatch(filenameHint)
  const lowerUrlHint = normalizedUrl.toLowerCase()
  const timeFloor = Number.isFinite(startedAt) ? startedAt - 1000 : 0

  return (item) => {
    if (!item || typeof item !== "object") return false

    if (timeFloor > 0 && item.startTime) {
      const itemStart = Date.parse(item.startTime)
      if (Number.isFinite(itemStart) && itemStart < timeFloor) return false
    }

    if (lowerUrlHint) {
      const itemUrls = [item.finalUrl, item.url]
        .map((value) => normalizeDownloadUrl(value).toLowerCase())
        .filter(Boolean)
      if (!itemUrls.includes(lowerUrlHint)) return false
    }

    if (lowerFilenameHint) {
      const filenameCandidates = [item.filename, item.finalUrl, item.url]
        .map((value) => normalizeFilenameForMatch(typeof value === "string" ? value : ""))
        .filter(Boolean)
      if (!filenameCandidates.includes(lowerFilenameHint)) return false
    }

    return true
  }
}

function watchForNextDownloadCreated(timeoutMs, matcher = null, existingIds = null) {
  const timeout = normalizeDownloadTimeoutMs(timeoutMs)
  const pollMs = 100
  const excludedIds = existingIds instanceof Set ? new Set(existingIds) : new Set(Array.isArray(existingIds) ? existingIds : [])
  let cancelled = false
  let rejectOnce = null
  let pollingTimer = null
  let listener = null

  const promise = new Promise((resolve, reject) => {
    rejectOnce = reject

    const maybeResolve = (item) => {
      if (cancelled) return false
      if (Number.isFinite(item?.id) && excludedIds.has(item.id)) return false
      if (typeof matcher === "function" && !matcher(item)) return false
      cleanup()
      resolve(item)
      return true
    }

    listener = (item) => {
      maybeResolve(item)
    }

    const endAt = timeout ? Date.now() + timeout : Number.POSITIVE_INFINITY

    function cleanup() {
      chrome.downloads.onCreated.removeListener(listener)
      if (pollingTimer) clearTimeout(pollingTimer)
      pollingTimer = null
    }

    async function pollRecentDownloads() {
      try {
        const recent = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 20 })
        for (const item of recent) {
          if (maybeResolve(item)) return
        }
      } catch {}

      if (Date.now() >= endAt) {
        cleanup()
        reject(new Error("Timed out waiting for download to start"))
        return
      }

      pollingTimer = setTimeout(() => {
        pollRecentDownloads().catch(() => {})
      }, pollMs)
    }

    chrome.downloads.onCreated.addListener(listener)
    pollRecentDownloads().catch(() => {})
  })

  const cancel = () => {
    cancelled = true
    if (listener) chrome.downloads.onCreated.removeListener(listener)
    if (pollingTimer) clearTimeout(pollingTimer)
    if (rejectOnce) {
      const reject = rejectOnce
      rejectOnce = null
      reject(new Error("Cancelled waiting for download to start"))
    }
  }

  return { promise, cancel }
}

function waitForNextDownloadCreated(timeoutMs, matcher = null, existingIds = null) {
  return watchForNextDownloadCreated(timeoutMs, matcher, existingIds).promise
}

function watchForNextDialogOpen(tabId, timeoutMs = 3000) {
  const timeout = normalizeDownloadTimeoutMs(timeoutMs || 3000)
  let cancelled = false
  let timer = null
  let timeoutTimer = null
  let rejectOnce = null
  const existingCount = debuggerState.get(tabId)?.dialogs?.length || 0

  const promise = new Promise((resolve, reject) => {
    rejectOnce = reject
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      if (timeoutTimer) clearTimeout(timeoutTimer)
      timer = null
      timeoutTimer = null
    }
    const poll = () => {
      if (cancelled) return
      const dialogs = debuggerState.get(tabId)?.dialogs || []
      if (dialogs.length > existingCount) {
        cleanup()
        resolve(dialogs[dialogs.length - 1])
        return
      }
      timer = setTimeout(poll, 50)
    }

    if (timeout > 0) {
      timeoutTimer = setTimeout(() => {
        cleanup()
        reject(new Error("Timed out waiting for dialog"))
      }, timeout)
    }
    poll()
  })

  return {
    promise,
    cancel() {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (timeoutTimer) clearTimeout(timeoutTimer)
      if (rejectOnce) {
        const reject = rejectOnce
        rejectOnce = null
        reject(new Error("Cancelled waiting for dialog"))
      }
    },
  }
}

function buildInteractionContent(selectorUsed, outcome, fallbackTabId) {
  const tab = outcome?.tab || outcome?.sourceTab || null
  const resolvedTabId = Number.isFinite(tab?.id) ? tab.id : fallbackTabId
  const content = {
    selector: selectorUsed,
    outcome: "clicked",
    tabId: resolvedTabId,
  }

  if (outcome?.kind === "same_tab") {
    content.outcome = "navigated"
  } else if (outcome?.kind === "new_tab") {
    content.outcome = "new_tab"
  } else if (outcome?.kind === "popup") {
    content.outcome = "popup"
  } else if (outcome?.kind === "dialog") {
    content.outcome = "dialog"
  }

  if (tab?.url) content.url = tab.url
  if (tab?.title) content.title = tab.title
  if (Number.isFinite(tab?.windowId)) content.windowId = tab.windowId
  if (outcome?.dialog) content.dialog = outcome.dialog
  return content
}

async function getDownloadById(downloadId) {
  const items = await chrome.downloads.search({ id: downloadId })
  return items && items.length ? items[0] : null
}

async function findRecentDownloadMatch(matcher, existingIds = null, timeoutMs = 0) {
  const excludedIds = existingIds instanceof Set ? existingIds : new Set(Array.isArray(existingIds) ? existingIds : [])
  const timeout = Math.max(0, Number(timeoutMs) || 0)
  const endAt = Date.now() + timeout

  while (true) {
    let recent = []
    try {
      recent = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 20 })
    } catch {}

    for (const item of recent) {
      if (Number.isFinite(item?.id) && excludedIds.has(item.id)) continue
      if (typeof matcher === "function" && !matcher(item)) continue
      return item
    }

    if (!timeout || Date.now() >= endAt) return null
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function waitForDownloadCompletion(downloadId, timeoutMs) {
  const timeout = normalizeDownloadTimeoutMs(timeoutMs)
  const pollMs = 200
  const endAt = Date.now() + timeout
  const finalizeGraceMs = 10000
  let finalizeGraceEndAt = null
  let progressGraceEndAt = null

  while (true) {
    const item = await getDownloadById(downloadId)
    if (item?.state === "complete") return item
    if (item?.state === "interrupted") {
      const details = item.error ? `: ${item.error}` : ""
      throw new Error(`Download ${downloadId} was interrupted${details}`)
    }
    const bytesReceived = Number(item?.bytesReceived)
    const totalBytes = Number(item?.totalBytes)
    const fileSize = Number(item?.fileSize)
    const transferFinished =
      Number.isFinite(bytesReceived) &&
      Number.isFinite(totalBytes) &&
      totalBytes > 0 &&
      bytesReceived >= totalBytes
    const downloadStarted =
      typeof item?.filename === "string" && item.filename.trim()
        ? true
        : (Number.isFinite(bytesReceived) && bytesReceived > 0) ||
          (Number.isFinite(fileSize) && fileSize > 0)
    if (transferFinished) {
      if (!Number.isFinite(finalizeGraceEndAt)) {
        finalizeGraceEndAt = Date.now() + finalizeGraceMs
      }
    } else {
      finalizeGraceEndAt = null
    }
    if (downloadStarted && item?.state === "in_progress") {
      if (!Number.isFinite(progressGraceEndAt)) {
        progressGraceEndAt = Date.now() + finalizeGraceMs
      }
    } else {
      progressGraceEndAt = null
    }
    if (!timeout || Date.now() >= endAt) {
      if (Number.isFinite(finalizeGraceEndAt) && Date.now() < finalizeGraceEndAt) {
        await new Promise((resolve) => setTimeout(resolve, pollMs))
        continue
      }
      if (Number.isFinite(progressGraceEndAt) && Date.now() < progressGraceEndAt) {
        await new Promise((resolve) => setTimeout(resolve, pollMs))
        continue
      }
      const state = item?.state || "unknown"
      throw new Error(`Timed out waiting for download ${downloadId} to complete (lastState=${state})`)
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

async function toolDownload({
  url,
  selector,
  filename,
  conflictAction,
  saveAs = false,
  wait = false,
  downloadTimeoutMs,
  tabId,
  index = 0,
  timeoutMs,
  pollMs,
}) {
  const hasUrl = typeof url === "string" && url.trim()
  const hasSelector = typeof selector === "string" && selector.trim()

  await ensureDownloadsAvailable()

  if (!hasUrl && !hasSelector) throw new Error("url or selector is required")
  if (hasUrl && hasSelector) throw new Error("Provide either url or selector, not both")

  const interactionTimeoutMs = Number.isFinite(timeoutMs) ? clampNumber(timeoutMs, 0, 10000, 2000) : 2000
  let downloadId = null

  if (hasUrl) {
    const options = { url: url.trim() }
    if (typeof filename === "string" && filename.trim()) options.filename = filename.trim()
    if (typeof conflictAction === "string" && conflictAction.trim()) options.conflictAction = conflictAction.trim()
    if (typeof saveAs === "boolean") options.saveAs = saveAs

    downloadId = await chrome.downloads.download(options)
  } else {
    const tab = await getTabById(tabId)
    const target = await runInPage(tab.id, "resolve_download_target", { selector, index, timeoutMs, pollMs })
    if (!target?.ok) throw new Error(target?.error || "Click failed")
    const hasExplicitDownload = !!safeString(target?.download?.download).trim()
    if (target?.download?.href && isDirectNavigableHref(target.download.href) && !hasExplicitDownload) {
      const opened = await followDirectLink(tab, {
        ...target,
        link: target.download,
      }, {
        selector,
        index,
        timeoutMs,
        pollMs,
        navigationTimeoutMs: Number.isFinite(downloadTimeoutMs) ? Math.max(1000, downloadTimeoutMs) : 5000,
      })
      const navigatedTab = opened.tab || opened.sourceTab || tab
      return {
        tabId: Number.isFinite(navigatedTab?.id) ? navigatedTab.id : tab.id,
        content: {
          outcome: opened.kind === "same_tab" ? "navigated" : opened.kind === "popup" ? "popup" : "new_tab",
          selector: target.selectorUsed || selector,
          tabId: Number.isFinite(navigatedTab?.id) ? navigatedTab.id : tab.id,
          url: navigatedTab?.url || "",
          title: navigatedTab?.title || "",
          windowId: navigatedTab?.windowId,
        },
      }
    }
    const recentBeforeClick = await chrome.downloads.search({ orderBy: ["-startTime"], limit: 50 }).catch(() => [])
    const existingIds = new Set(
      recentBeforeClick.map((item) => item?.id).filter((id) => Number.isFinite(id))
    )

    const downloadMatcher = buildDownloadMatcher({
      startedAt: Date.now(),
      expectedUrl: target?.download?.href,
      expectedFilename: target?.download?.download,
    })
    const created = watchForNextDownloadCreated(downloadTimeoutMs, downloadMatcher, existingIds)

    const debugState = await ensureDebuggerAttached(tab.id)
    const interaction = await captureInteractionOutcome(
      tab.id,
      async () => {
        if (debugState.attached && !target.preferDomClick) {
          try {
            await focusTabWindow(tab.id)
            await dispatchTrustedClick(tab.id, target.point)
            return
          } catch (error) {
            if (!isDebuggerDetachedError(error)) throw error
          }
        }
        const clicked = await runInPage(tab.id, "click", { selector, index, timeoutMs, pollMs })
        if (!clicked?.ok) throw new Error(clicked?.error || "Click failed")
      },
      { timeoutMs: interactionTimeoutMs, expectedUrl: target?.download?.href }
    )

    async function readCreatedDownloadWithin(graceMs) {
      try {
        const createdOrTimedOut = await Promise.race([
          created.promise,
          new Promise((resolve) => setTimeout(() => resolve(null), Math.max(0, Number(graceMs) || 0))),
        ])
        if (createdOrTimedOut) return createdOrTimedOut
      } catch (error) {
        if (!/Timed out waiting for download to start|Cancelled waiting for download to start/i.test(error?.message || String(error || ""))) {
          throw error
        }
      }
      return await findRecentDownloadMatch(downloadMatcher, existingIds, 0)
    }

    let finalInteraction = interaction
    let createdItem = await readCreatedDownloadWithin(200)
    if (!createdItem && target.isSubmitLike && (!finalInteraction?.kind || finalInteraction.kind === "none")) {
      finalInteraction = await captureInteractionOutcome(
        tab.id,
        async () => {
          const clicked = await runInPage(tab.id, "click", { selector, index, timeoutMs, pollMs })
          if (!clicked?.ok) throw new Error(clicked?.error || "Click failed")
        },
        { timeoutMs: interactionTimeoutMs, expectedUrl: target?.download?.href }
      )
    }

    if (!createdItem) {
      createdItem = await readCreatedDownloadWithin(750)
    }

    if (!createdItem && finalInteraction?.kind && finalInteraction.kind !== "none") {
      created.promise.catch(() => {})
      created.cancel()
      const outcome = finalInteraction.kind === "same_tab" ? "navigated" : "popup"
      const navigatedTab = finalInteraction.tab || finalInteraction.sourceTab || tab
      return {
        tabId: Number.isFinite(navigatedTab?.id) ? navigatedTab.id : tab.id,
        content: {
          outcome,
          selector: target.selectorUsed || selector,
          tabId: Number.isFinite(navigatedTab?.id) ? navigatedTab.id : tab.id,
          url: navigatedTab?.url || "",
          title: navigatedTab?.title || "",
          windowId: navigatedTab?.windowId,
        },
      }
    }

    if (!createdItem) {
      createdItem = await created.promise
    }
    downloadId = createdItem?.id
  }

  if (!Number.isFinite(downloadId)) throw new Error("Download did not start")

  if (!wait) {
    const item = await getDownloadById(downloadId)
    return { content: { downloadId, item } }
  }

  const item = await waitForDownloadCompletion(downloadId, downloadTimeoutMs)
  return { content: { downloadId, item } }
}

async function toolListDownloads({ limit = 20, state } = {}) {
  await ensureDownloadsAvailable()

  const limitValue = clampNumber(limit, 1, 200, 20)
  const query = { orderBy: ["-startTime"], limit: limitValue }
  if (typeof state === "string" && state.trim()) query.state = state.trim()

  const downloads = await chrome.downloads.search(query)
  const out = downloads.map((d) => ({
    id: d.id,
    url: d.url,
    filename: d.filename,
    state: d.state,
    bytesReceived: d.bytesReceived,
    totalBytes: d.totalBytes,
    startTime: d.startTime,
    endTime: d.endTime,
    error: d.error,
    mime: d.mime,
  }))

  return { content: JSON.stringify({ downloads: out }, null, 2) }
}

async function toolSetFileInput({ selector, tabId, index = 0, timeoutMs, pollMs, files }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)

  const result = await runInPage(tab.id, "set_file_input", { selector, index, timeoutMs, pollMs, files })
  if (!result?.ok) throw new Error(result?.error || "Failed to set file input")
  const used = result.selectorUsed || selector
  return { tabId: tab.id, content: JSON.stringify({ selector: used, ...result }, null, 2) }
}

async function toolHighlight({ selector, tabId, index = 0, duration, color, showInfo, timeoutMs, pollMs }) {
  if (!selector) throw new Error("Selector is required")
  const tab = await getTabById(tabId)

  const result = await runInPage(tab.id, "highlight", {
    selector,
    index,
    duration,
    color,
    showInfo,
    timeoutMs,
    pollMs,
  })
  if (!result?.ok) throw new Error(result?.error || "Highlight failed")
  return {
    tabId: tab.id,
    content: JSON.stringify({
      highlighted: true,
      tag: result.tag,
      id: result.id,
      selectorUsed: result.selectorUsed,
    }),
  }
}

async function toolConsole({ tabId, clear = false, filter } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)

  if (!state.attached) {
    return {
      tabId: tab.id,
      content: JSON.stringify({
        error: state.unavailableReason || "Debugger not attached. DevTools may be open or another debugger is active.",
        messages: [],
      }),
    }
  }

  let messages = [...state.consoleMessages]

  if (filter && typeof filter === "string") {
    const filterType = filter.toLowerCase()
    messages = messages.filter((m) => m.type === filterType)
  }

  if (clear) {
    state.consoleMessages = []
  }

  return {
    tabId: tab.id,
    content: JSON.stringify(messages, null, 2),
  }
}

async function toolErrors({ tabId, clear = false } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)

  if (!state.attached) {
    return {
      tabId: tab.id,
      content: JSON.stringify({
        error: state.unavailableReason || "Debugger not attached. DevTools may be open or another debugger is active.",
        errors: [],
      }),
    }
  }

  const errors = [...state.pageErrors]

  if (clear) {
    state.pageErrors = []
  }

  return {
    tabId: tab.id,
    content: JSON.stringify(errors, null, 2),
  }
}

function toCookieDetails(cookie) {
  if (!cookie || typeof cookie !== "object") return null
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    hostOnly: cookie.hostOnly,
    path: cookie.path,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    session: cookie.session,
    expirationDate: cookie.expirationDate,
    storeId: cookie.storeId,
  }
}

function tryParseCookieUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    return new URL(value.trim())
  } catch {
    return null
  }
}

function normalizeCookieDomain(value) {
  return String(value || "")
    .trim()
    .replace(/^\./, "")
    .toLowerCase()
}

function cookieHostnameMatches(hostname, cookieDomain) {
  if (!cookieDomain) return true
  const host = String(hostname || "").toLowerCase()
  return host === cookieDomain || host.endsWith(`.${cookieDomain}`)
}

function cookieMatchesOrigin(cookie, currentUrl) {
  if (!currentUrl) return false
  const cookieUrl = tryParseCookieUrl(cookie?.url)
  if (cookieUrl) {
    return cookieUrl.origin === currentUrl.origin
  }
  const cookieDomain = normalizeCookieDomain(cookie?.domain)
  if (!cookieHostnameMatches(currentUrl.hostname, cookieDomain)) return false
  if (cookie?.secure && currentUrl.protocol !== "https:") return false
  return true
}

async function toolCookiesGet({ url, domain, name } = {}) {
  await ensureCookiesAvailable()
  const query = {}
  if (typeof url === "string" && url.trim()) query.url = url.trim()
  if (typeof domain === "string" && domain.trim()) query.domain = domain.trim()
  if (typeof name === "string" && name.trim()) query.name = name.trim()
  const cookies = await chrome.cookies.getAll(query)
  return { content: JSON.stringify({ cookies: cookies.map(toCookieDetails) }, null, 2) }
}

async function toolCookiesSet({ url, name, value = "", domain, path, secure, httpOnly, sameSite, expirationDate }) {
  await ensureCookiesAvailable()
  if (!url) throw new Error("url is required")
  if (!name) throw new Error("name is required")
  const cookie = await chrome.cookies.set({
    url: String(url).trim(),
    name: String(name).trim(),
    value: String(value),
    domain: typeof domain === "string" && domain.trim() ? domain.trim() : undefined,
    path: typeof path === "string" && path.trim() ? path.trim() : undefined,
    secure: typeof secure === "boolean" ? secure : undefined,
    httpOnly: typeof httpOnly === "boolean" ? httpOnly : undefined,
    sameSite: typeof sameSite === "string" && sameSite.trim() ? sameSite.trim() : undefined,
    expirationDate: Number.isFinite(expirationDate) ? expirationDate : undefined,
  })
  return { content: JSON.stringify({ cookie: toCookieDetails(cookie) }, null, 2) }
}

async function toolCookiesClear({ url, domain, name } = {}) {
  await ensureCookiesAvailable()
  const query = {}
  if (typeof url === "string" && url.trim()) query.url = url.trim()
  if (typeof domain === "string" && domain.trim()) query.domain = domain.trim()
  if (typeof name === "string" && name.trim()) query.name = name.trim()
  const cookies = await chrome.cookies.getAll(query)
  let removed = 0
  for (const cookie of cookies) {
    const prefix = cookie.secure ? "https://" : "http://"
    const host = String(cookie.domain || "").replace(/^\./, "")
    const cookieUrl = typeof url === "string" && url.trim() ? url.trim() : `${prefix}${host}${cookie.path || "/"}`
    try {
      const result = await chrome.cookies.remove({ url: cookieUrl, name: cookie.name, storeId: cookie.storeId })
      if (result) removed++
    } catch {}
  }
  return { content: JSON.stringify({ removed, attempted: cookies.length }, null, 2) }
}

async function toolStorageStateExport({ tabId } = {}) {
  const tab = await getTabById(tabId)
  const pageState = await runInPage(tab.id, "storage_state_export", {})
  if (!pageState?.ok) throw new Error(pageState?.error || "Storage state export failed")
  let cookies = []
  try {
    cookies = await chrome.cookies.getAll({ url: tab.url }).catch(() => [])
  } catch {}
  return {
    tabId: tab.id,
    content: JSON.stringify(
      {
        cookies: cookies.map(toCookieDetails),
        origins: [pageState.value],
      },
      null,
      2
    ),
  }
}

async function toolStorageStateImport({ tabId, state }) {
  const tab = await getTabById(tabId)
  const parsed = typeof state === "string" ? JSON.parse(state) : state
  if (!parsed || typeof parsed !== "object") throw new Error("state is required")
  const currentUrl = (() => {
    try {
      return new URL(tab.url)
    } catch {
      return null
    }
  })()
  const origins = Array.isArray(parsed.origins) ? parsed.origins : []
  const currentOrigin = currentUrl?.origin || ""
  const matchingOrigin = currentOrigin ? origins.find((entry) => entry?.origin === currentOrigin) || null : null
  if (matchingOrigin) {
    const imported = await runInPage(tab.id, "storage_state_import", {
      localStorage: Array.isArray(matchingOrigin.localStorage) ? matchingOrigin.localStorage : [],
      sessionStorage: Array.isArray(matchingOrigin.sessionStorage) ? matchingOrigin.sessionStorage : [],
    })
    if (!imported?.ok) throw new Error(imported?.error || "Storage state import failed")
  }
  if (Array.isArray(parsed.cookies) && currentUrl) {
    for (const cookie of parsed.cookies) {
      if (!cookie?.name) continue
      if (!cookieMatchesOrigin(cookie, currentUrl)) continue
      const host = String(cookie.domain || "").replace(/^\./, "")
      const cookieUrl =
        typeof cookie.url === "string" && cookie.url.trim()
          ? cookie.url.trim()
          : `${cookie.secure ? "https" : "http"}://${host || currentUrl.hostname}${cookie.path || "/"}`
      try {
        await chrome.cookies.set({
          url: cookieUrl,
          name: cookie.name,
          value: cookie.value || "",
          domain: cookie.domain,
          path: cookie.path,
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
          sameSite: cookie.sameSite,
          expirationDate: cookie.expirationDate,
        })
      } catch {}
    }
  }
  return { tabId: tab.id, content: JSON.stringify({ imported: true, origin: currentOrigin }, null, 2) }
}

async function toolEmulate({
  tabId,
  viewport,
  width,
  height,
  deviceScaleFactor,
  mobile,
  userAgent,
  locale,
  timezone,
  geolocation,
  colorScheme,
  reducedMotion,
  offline,
} = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")

  const metrics = await runInPage(tab.id, "get_full_page_metrics", {}).catch(() => null)
  const currentViewport = metrics?.value || {}
  const viewportValue = viewport && typeof viewport === "object" ? viewport : {}
  const applied = {}
  const currentMobile = typeof state.emulation?.viewport?.mobile === "boolean" ? state.emulation.viewport.mobile : false

  const deviceMetrics = {
    width: clampNumber(viewportValue.width ?? width ?? currentViewport.viewportWidth, 1, 10000, 1280),
    height: clampNumber(viewportValue.height ?? height ?? currentViewport.viewportHeight, 1, 10000, 800),
    deviceScaleFactor: clampNumber(deviceScaleFactor ?? currentViewport.devicePixelRatio, 0, 8, 1),
    mobile: typeof viewportValue.mobile === "boolean" ? viewportValue.mobile : typeof mobile === "boolean" ? mobile : currentMobile,
  }
  await sendDebuggerCommand(tab.id, "Emulation.setDeviceMetricsOverride", deviceMetrics)
  applied.viewport = deviceMetrics

  if (typeof userAgent === "string" && userAgent.trim()) {
    await sendDebuggerCommand(tab.id, "Emulation.setUserAgentOverride", {
      userAgent: userAgent.trim(),
      acceptLanguage: typeof locale === "string" && locale.trim() ? locale.trim() : undefined,
      platform: inferBrowserName(),
    })
    applied.userAgent = userAgent.trim()
  }

  if (typeof timezone === "string" && timezone.trim()) {
    await sendDebuggerCommand(tab.id, "Emulation.setTimezoneOverride", { timezoneId: timezone.trim() }).catch(() => {})
    applied.timezone = timezone.trim()
  }

  if (geolocation && Number.isFinite(geolocation.latitude) && Number.isFinite(geolocation.longitude)) {
    await sendDebuggerCommand(tab.id, "Emulation.setGeolocationOverride", {
      latitude: Number(geolocation.latitude),
      longitude: Number(geolocation.longitude),
      accuracy: clampNumber(geolocation.accuracy, 0, 10000, 100),
    }).catch(() => {})
    applied.geolocation = {
      latitude: Number(geolocation.latitude),
      longitude: Number(geolocation.longitude),
      accuracy: clampNumber(geolocation.accuracy, 0, 10000, 100),
    }
  }

  if ((typeof colorScheme === "string" && colorScheme.trim()) || (typeof reducedMotion === "string" && reducedMotion.trim())) {
    const features = []
    if (typeof colorScheme === "string" && colorScheme.trim()) {
      features.push({ name: "prefers-color-scheme", value: colorScheme.trim() })
      applied.colorScheme = colorScheme.trim()
    }
    if (typeof reducedMotion === "string" && reducedMotion.trim()) {
      features.push({ name: "prefers-reduced-motion", value: reducedMotion.trim() })
      applied.reducedMotion = reducedMotion.trim()
    }
    await sendDebuggerCommand(tab.id, "Emulation.setEmulatedMedia", { features }).catch(() => {})
  }

  if (typeof offline === "boolean") {
    await sendDebuggerCommand(tab.id, "Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
      connectionType: "wifi",
    }).catch(() => {})
    applied.offline = offline
  }

  state.emulation = { ...state.emulation, ...applied }
  return { tabId: tab.id, content: JSON.stringify({ applied }, null, 2) }
}

async function toolNetworkList({ tabId, clear = false, filter, limit = 100, failedOnly = false } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) {
    return {
      tabId: tab.id,
      content: JSON.stringify({
        error: state.unavailableReason || "Debugger not attached",
        requests: [],
      }),
    }
  }

  let requests = [...state.networkRequests]
  if (typeof filter === "string" && filter.trim()) {
    const lowered = filter.trim().toLowerCase()
    requests = requests.filter((entry) => String(entry.url || "").toLowerCase().includes(lowered))
  }
  if (failedOnly) {
    requests = requests.filter((entry) => entry.failed)
  }
  const limited = requests.slice(-clampNumber(limit, 1, 1000, 100)).map((entry) => ({
    requestId: entry.requestId,
    url: entry.url,
    method: entry.method,
    resourceType: entry.resourceType,
    status: entry.status,
    statusText: entry.statusText,
    mimeType: entry.mimeType,
    failed: !!entry.failed,
    errorText: entry.errorText || "",
    blockedReason: entry.blockedReason || "",
    finished: !!entry.finished,
    fromDiskCache: !!entry.fromDiskCache,
    fromServiceWorker: !!entry.fromServiceWorker,
    encodedDataLength: entry.encodedDataLength,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
  }))
  if (clear) {
    state.networkRequests = []
    state.networkById.clear()
  }
  return { tabId: tab.id, content: JSON.stringify({ requests: limited }, null, 2) }
}

async function toolRoute({ tabId, action = "block", pattern, patterns, status, body, responseBody, contentType, headers } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")

  const normalizedAction = String(action || "block").trim().toLowerCase()
  if (normalizedAction === "clear") {
    state.blockedUrls = []
    state.routeRules = []
    await sendDebuggerCommand(tab.id, "Network.setBlockedURLs", { urls: [] }).catch(() => {})
    await syncFetchRouting(tab.id, state)
    return {
      tabId: tab.id,
      content: JSON.stringify({ action: "clear", blockedUrls: [], routeRules: [] }, null, 2),
    }
  }
  if (!["block", "mock"].includes(normalizedAction)) {
    throw new Error("Only action=block, action=mock, or action=clear is currently supported")
  }

  const urls = []
  if (typeof pattern === "string" && pattern.trim()) urls.push(pattern.trim())
  if (Array.isArray(patterns)) {
    for (const value of patterns) {
      if (typeof value === "string" && value.trim()) urls.push(value.trim())
    }
  }
  if (!urls.length) throw new Error("pattern or patterns is required")
  const blockedUrls =
    normalizedAction === "block"
      ? Array.from(new Set([...(Array.isArray(state.blockedUrls) ? state.blockedUrls : []), ...urls]))
      : Array.isArray(state.blockedUrls)
        ? state.blockedUrls
        : []
  const existingRules = Array.isArray(state.routeRules) ? state.routeRules : []
  const nextRules = existingRules.filter((rule) => !urls.includes(rule.pattern))
  for (const url of urls) {
    nextRules.push({
      pattern: url,
      action: normalizedAction,
      status: Number.isFinite(status) ? status : 200,
      body: typeof body === "string" ? body : undefined,
      responseBody,
      contentType: typeof contentType === "string" ? contentType : undefined,
      headers: headers && typeof headers === "object" ? headers : undefined,
    })
  }
  state.blockedUrls = blockedUrls
  state.routeRules = nextRules
  await sendDebuggerCommand(tab.id, "Network.setBlockedURLs", { urls: blockedUrls }).catch(() => {})
  await syncFetchRouting(tab.id, state)
  return {
    tabId: tab.id,
    content: JSON.stringify(
      {
        action: normalizedAction,
        blockedUrls,
        routeRules: nextRules.map((rule) => ({
          pattern: rule.pattern,
          action: rule.action,
          status: rule.status,
          contentType: rule.contentType || "",
        })),
      },
      null,
      2
    ),
  }
}

async function toolTraceStart({ tabId, screenshots = false, snapshots = false } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")
  if (state.traceCapture?.phase === "recording" || state.traceCapture?.phase === "stopping") {
    throw new Error("Trace capture is already active for this tab")
  }

  state.traceCapture = {
    phase: "recording",
    startedAt: Date.now(),
    screenshots: screenshots === true,
    snapshots: snapshots === true,
    categories: buildTraceCategories(screenshots === true),
    events: [],
    resolve: null,
    reject: null,
  }

  try {
    await sendDebuggerCommand(tab.id, "Tracing.start", {
      transferMode: "ReportEvents",
      categories: state.traceCapture.categories,
      options: "sampling-frequency=10000",
    })
  } catch (error) {
    state.traceCapture = null
    throw error
  }

  return {
    tabId: tab.id,
    content: JSON.stringify({
      started: true,
      tabId: tab.id,
      screenshots: screenshots === true,
      ignored: snapshots ? ["snapshots"] : [],
    }, null, 2),
  }
}

async function toolTraceStop({ tabId } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")
  const traceCapture = state.traceCapture
  if (!traceCapture || traceCapture.phase !== "recording") {
    throw new Error("Trace capture is not active for this tab")
  }

  traceCapture.phase = "stopping"
  try {
    const completion = new Promise((resolve, reject) => {
      traceCapture.resolve = resolve
      traceCapture.reject = reject
    })
    await sendDebuggerCommand(tab.id, "Tracing.end", {})
    await Promise.race([
      completion,
      new Promise((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for trace completion")), 10000)),
    ])

    const endedAt = Date.now()
    const trace = {
      traceEvents: Array.isArray(traceCapture.events) ? traceCapture.events : [],
      metadata: {
        source: "real-browser-mcp",
        tabId: tab.id,
        startedAt: new Date(traceCapture.startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        screenshots: traceCapture.screenshots === true,
        snapshots: false,
        categories: traceCapture.categories,
      },
    }

    return {
      tabId: tab.id,
      content: JSON.stringify({
        format: "trace.json",
        eventCount: trace.traceEvents.length,
        trace,
      }, null, 2),
    }
  } finally {
    state.traceCapture = null
  }
}

async function toolHarStart({ tabId } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")
  const currentTab = await chrome.tabs.get(tab.id).catch(() => tab)
  state.harCapture = {
    active: true,
    startedAt: Date.now(),
    pageRef: `page_${tab.id}_${Date.now().toString(36)}`,
    pageTitle: currentTab?.title || "",
    pageUrl: currentTab?.url || "",
    entriesById: new Map(),
    completedEntries: [],
  }
  return {
    tabId: tab.id,
    content: JSON.stringify({
      started: true,
      tabId: tab.id,
      pageRef: state.harCapture.pageRef,
    }, null, 2),
  }
}

async function toolHarStop({ tabId } = {}) {
  const tab = await getTabById(tabId)
  const state = await ensureDebuggerAttached(tab.id)
  if (!state.attached) throw new Error(state.unavailableReason || "Debugger not attached")
  const harCapture = state.harCapture
  if (!harCapture?.active) {
    throw new Error("HAR capture is not active for this tab")
  }

  harCapture.active = false
  for (const entry of harCapture.entriesById.values()) {
    harCapture.completedEntries.push(entry)
  }
  harCapture.entriesById.clear()

  const currentTab = await chrome.tabs.get(tab.id).catch(() => tab)
  const entries = harCapture.completedEntries
    .slice()
    .sort((a, b) => Number(a.startedAt || 0) - Number(b.startedAt || 0))
    .map((entry) => buildHarEntry(entry, harCapture.pageRef))
  const har = {
    log: {
      version: "1.2",
      creator: {
        name: "real-browser-mcp",
        version: runtimeManifest.version || "0.1.0",
      },
      browser: {
        name: inferBrowserName(),
        version: navigator.userAgent || "",
      },
      pages: [
        {
          id: harCapture.pageRef,
          startedDateTime: new Date(harCapture.startedAt).toISOString(),
          title: currentTab?.title || harCapture.pageTitle || "",
          pageTimings: {},
        },
      ],
      entries,
    },
  }
  state.harCapture = null

  return {
    tabId: tab.id,
    content: JSON.stringify({
      format: "har",
      entryCount: entries.length,
      har,
    }, null, 2),
  }
}

chrome.runtime.onInstalled.addListener(() => connect().catch(() => {}))
chrome.runtime.onStartup.addListener(() => connect().catch(() => {}))

if (chrome.permissions?.onAdded) {
  chrome.permissions.onAdded.addListener(() => connect().catch(() => {}))
}

chrome.action.onClicked.addListener(async () => {
  const permissionResult = await requestOptionalPermissionsFromClick()
  if (!permissionResult.granted) {
    updateBadge(false)
    if (permissionResult.error) {
      console.warn("[Real Browser MCP] Permission request failed:", permissionResult.error)
    } else {
      console.warn("[Real Browser MCP] Permission request denied.")
    }
    return
  }

  if (permissionResult.requested) {
    const requestedPermissions = permissionResult.permissions.join(", ") || "none"
    const requestedOrigins = permissionResult.origins.join(", ") || "none"
    console.log(`[Real Browser MCP] Requested permissions -> permissions: ${requestedPermissions}; origins: ${requestedOrigins}`)
  }

  await connect()
})

connect().catch(() => {})
