// The shell: chrome, tabs, history, settings, and the one frame that matters.
//
// The proxied page lives in an iframe on this origin at /sw/<token>/<target>, so
// the service worker can answer its requests. The token is the worker's
// permission for the one document the tab is opening — this shell asks for it
// before it sets the frame, and a page served through it cannot ask for another.
// That also means the shell can read the frame's own location, title and DOM —
// which is how the address bar, the tab title and the back/forward stack stay
// truthful without asking the relay anything.

// build.mjs replaces __RELAY_URL__ from RELAY_URL; empty means this Worker's
// own /wtp route.
const RELAY_URL = typeof __RELAY_URL__ === "string" ? __RELAY_URL__ : "";
const DEFAULT_RELAY = RELAY_URL || `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/wtp`;
const DB_NAME = "demo-proxy";
const DB_VERSION = 1;
const STORE = "shell";
const MAX_HISTORY = 400;
const MAX_TABS = 24;
const PREFIX = "/sw/";

// The URL a frame is given: the token the worker minted for this document, then
// the whole target as one percent-encoded segment, so a relative URL inside the
// page can only move within its own token.
const proxyUrl = (token, url) => `${PREFIX}${token}/${encodeURIComponent(url)}`;

import { bindOrigin } from "./bind.js";

const el = {
  tabs: document.getElementById("tabs"),
  pages: document.getElementById("pages"),
  newTab: document.getElementById("new-tab"),
  url: document.getElementById("url"),
  omni: document.getElementById("omni"),
  favicon: document.getElementById("favicon"),
  security: document.getElementById("security"),
  back: document.getElementById("back"),
  forward: document.getElementById("forward"),
  reload: document.getElementById("reload"),
  stop: document.getElementById("stop"),
  progress: document.getElementById("progress"),
  bookmark: document.getElementById("bookmark-button"),
  star: document.getElementById("star-path"),
  go: document.getElementById("go"),
  omnibox: document.getElementById("omnibox"),
  settings: document.getElementById("settings"),
  settingsToggle: document.getElementById("settings-toggle"),
  settingsClose: document.getElementById("settings-close"),
  relayForm: document.getElementById("relay-form"),
  relayInput: document.getElementById("relay-input"),
  relayStatus: document.getElementById("relay-status"),
  relayReset: document.getElementById("relay-reset"),
  statusBar: document.getElementById("status-text"),
  supportBanner: document.getElementById("support-banner"),
  buildLine: document.getElementById("build-line"),
  tabTemplate: document.getElementById("tab-template"),
  paneTemplate: document.getElementById("pane-template"),
};

const diag = {
  address: document.getElementById("diag-address"),
  carrier: document.getElementById("diag-carrier"),
  protocol: document.getElementById("diag-protocol"),
  status: document.getElementById("diag-status"),
  bytes: document.getElementById("diag-bytes"),
  connect: document.getElementById("diag-connect"),
  first: document.getElementById("diag-first"),
  total: document.getElementById("diag-total"),
  rewrite: document.getElementById("diag-rewrite"),
};

const state = {
  tabs: [],
  activeId: null,
  history: [],
  bookmarks: [],
  settings: { relay: "", theme: "system" },
  closed: [],
  seq: 0,
};

let origins = [];
let swStatus = { build: "—", relay: DEFAULT_RELAY, arrived: false, connected: false };
let saveTimer = null;
let statusTimer = null;
const recentStats = new Map();

// ---- small helpers ---------------------------------------------------------

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
};
const timeAgo = (ts) => {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString();
};
const bytesText = (n) => {
  if (!Number.isFinite(n)) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
};

function setStatus(text, holdMs = 4200) {
  el.statusBar.textContent = text;
  clearTimeout(statusTimer);
  if (text) statusTimer = setTimeout(() => (el.statusBar.textContent = ""), holdMs);
}

function normalizeAddress(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { error: "Type an address first." };
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^https?:/i.test(text)) {
    return { error: "demo-proxy carries http and https only." };
  }
  let candidate = text;
  if (!/^https?:/i.test(candidate)) {
    if (!/[./]/.test(candidate) && !candidate.startsWith("localhost")) {
      return {
        error:
          "That is a search phrase. demo-proxy needs a URL — there is no search engine behind the address bar.",
      };
    }
    candidate = `https://${candidate}`;
  }
  try {
    const url = new URL(candidate);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { error: "demo-proxy carries http and https only." };
    }
    return { url: url.toString() };
  } catch {
    return { error: "The browser cannot parse that address." };
  }
}

// What the frame is showing, read back from its own path: the token segment is
// the shell's, and the segment after it is either a whole target or a URL the
// page left relative, resolved against where the tab already is.
function targetOf(pathname, search = "", fallback = null) {
  if (!pathname.startsWith(PREFIX)) return null;
  const rest = pathname.slice(PREFIX.length);
  const cut = rest.indexOf("/");
  if (cut <= 0) return null;
  try {
    const tail = decodeURIComponent(rest.slice(cut + 1)) + search;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(tail)) return new URL(tail).toString();
    return new URL(tail, fallback ?? location.href).toString();
  } catch {
    return null;
  }
}

// ---- storage ---------------------------------------------------------------

function openDb() {
  return new Promise((resolve) => {
    let request;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
}

async function loadState() {
  const db = await openDb();
  if (!db) return;
  const stored = await new Promise((resolve) => {
    const tx = db.transaction(STORE, "readonly");
    const get = tx.objectStore(STORE).get("state");
    get.onsuccess = () => resolve(get.result ?? null);
    get.onerror = () => resolve(null);
  });
  db.close();
  if (!stored) return;
  if (Array.isArray(stored.history)) state.history = stored.history.slice(0, MAX_HISTORY);
  if (Array.isArray(stored.bookmarks)) state.bookmarks = stored.bookmarks;
  if (Array.isArray(stored.closed)) state.closed = stored.closed.slice(0, 10);
  if (stored.settings) {
    state.settings.relay = typeof stored.settings.relay === "string" ? stored.settings.relay : "";
    state.settings.theme = ["light", "dark", "system"].includes(stored.settings.theme)
      ? stored.settings.theme
      : "system";
  }
  if (Array.isArray(stored.tabs)) {
    for (const saved of stored.tabs) {
      if (state.tabs.length >= MAX_TABS) break;
      if (typeof saved?.url !== "string") continue;
      const tab = createTab({ url: saved.url || "" });
      tab.stack = Array.isArray(saved.stack) && saved.stack.length ? saved.stack : tab.stack;
      tab.index = Math.min(Math.max(0, Number(saved.index) || 0), tab.stack.length - 1);
      tab.title = typeof saved.title === "string" ? saved.title : tab.title;
    }
  }
  // Tab ids are minted per page load, so the active tab is remembered by
  // position; the id only survives within one load.
  if (Number.isInteger(stored.activeIndex) && state.tabs[stored.activeIndex]) {
    state.activeId = state.tabs[stored.activeIndex].id;
  } else if (typeof stored.activeId === "string" && state.tabs.some((tab) => tab.id === stored.activeId)) {
    state.activeId = stored.activeId;
  }
}

function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const snapshot = {
      tabs: state.tabs.map((tab) => ({
        url: tab.url,
        title: tab.title,
        stack: tab.stack,
        index: tab.index,
      })),
      activeId: state.activeId,
      activeIndex: state.tabs.findIndex((tab) => tab.id === state.activeId),
      history: state.history.slice(0, MAX_HISTORY),
      bookmarks: state.bookmarks,
      closed: state.closed,
      settings: state.settings,
    };
    openDb().then((db) => {
      if (!db) return;
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(snapshot, "state");
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  }, 250);
}

// ---- tabs ------------------------------------------------------------------

function createTab({ url = "" } = {}) {
  const tab = {
    id: `t${Date.now().toString(36)}${(state.seq++).toString(36)}`,
    url,
    title: url ? hostOf(url) : "New tab",
    stack: [],
    index: -1,
    loading: false,
    error: null,
    stats: null,
    icon: null,
  };
  if (url) {
    tab.stack = [{ url, title: hostOf(url) }];
    tab.index = 0;
  }

  const node = el.tabTemplate.content.firstElementChild.cloneNode(true);
  node.id = `tab-${tab.id}`;
  node.dataset.tab = tab.id;
  node.setAttribute("aria-controls", `pane-${tab.id}`);
  node.querySelector(".tab-close").addEventListener("click", (event) => {
    event.stopPropagation();
    closeTab(tab.id);
  });
  node.addEventListener("click", () => activateTab(tab.id));
  node.addEventListener("auxclick", (event) => {
    if (event.button === 1) closeTab(tab.id);
  });
  node.addEventListener("keydown", onTabKeydown);
  el.tabs.append(node);

  const pane = el.paneTemplate.content.firstElementChild.cloneNode(true);
  pane.id = `pane-${tab.id}`;
  pane.dataset.tab = tab.id;
  const frame = pane.querySelector(".frame");

  // The frame's own `load` fires for about:blank the moment it is in the
  // document, so every handle is in place before it is attached.
  Object.assign(tab, {
    node,
    pane,
    frame,
    newtab: pane.querySelector(".newtab"),
    titleEl: node.querySelector(".tab-title"),
    iconEl: node.querySelector(".tab-icon"),
    spinner: node.querySelector(".tab-spinner"),
  });
  frame.addEventListener("load", () => onFrameLoad(tab));
  pane.querySelector("[data-open-settings]").addEventListener("click", () => openSettings());
  el.pages.append(pane);
  state.tabs.push(tab);
  return tab;
}

function activeTab() {
  return state.tabs.find((tab) => tab.id === state.activeId) ?? null;
}

function activateTab(id, { focusAddress = false } = {}) {
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;
  state.activeId = id;
  for (const other of state.tabs) {
    const selected = other.id === id;
    other.node.setAttribute("aria-selected", selected ? "true" : "false");
    other.node.tabIndex = selected ? 0 : -1;
    other.pane.hidden = !selected;
  }
  if (!tab.url) renderNewTab(tab);
  syncPane(tab);
  el.url.value = tab.url;
  syncChrome(tab);
  if (focusAddress) focusAddressBar();
  saveState();
}

function closeTab(id) {
  const at = state.tabs.findIndex((tab) => tab.id === id);
  if (at < 0) return;
  const [tab] = state.tabs.splice(at, 1);
  if (tab.url) state.closed = [{ url: tab.url, title: tab.title }, ...state.closed].slice(0, 10);
  tab.node.remove();
  tab.pane.remove();
  if (state.activeId === id) {
    const next = state.tabs[at] ?? state.tabs[at - 1] ?? null;
    if (next) activateTab(next.id);
    else newTab();
  }
  saveState();
}

function reopenClosedTab() {
  const last = state.closed.shift();
  if (!last) {
    setStatus("No recently closed tab.");
    return;
  }
  const tab = createTab({ url: last.url });
  tab.title = last.title || hostOf(last.url);
  activateTab(tab.id);
  load(tab, last.url, { mode: "none" });
}

function pushStack(tab, url, title) {
  const current = tab.stack[tab.index];
  if (current && current.url === url) {
    if (title) current.title = title;
    return;
  }
  tab.stack = tab.stack.slice(0, tab.index + 1);
  tab.stack.push({ url, title: title || hostOf(url) });
  tab.index = tab.stack.length - 1;
}

function syncPane(tab) {
  const hasPage = Boolean(tab.url);
  tab.newtab.hidden = hasPage;
  tab.frame.hidden = !hasPage;
}

function updateTabNode(tab) {
  tab.titleEl.textContent = tab.title || hostOf(tab.url) || "New tab";
  tab.node.title = tab.title || tab.url;
  tab.spinner.hidden = !tab.loading;
  if (tab.icon) {
    if (tab.iconEl.getAttribute("src") !== tab.icon) {
      tab.node.classList.remove("has-icon");
      tab.iconEl.src = tab.icon;
    }
  } else {
    tab.iconEl.removeAttribute("src");
    tab.node.classList.remove("has-icon");
  }
  const selected = tab.id === state.activeId;
  tab.node.setAttribute("aria-selected", selected ? "true" : "false");
  tab.node.tabIndex = selected ? 0 : -1;
}

function onTabKeydown(event) {
  const index = state.tabs.findIndex((tab) => tab.id === event.currentTarget.dataset.tab);
  if (index < 0) return;
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = state.tabs[(index + delta + state.tabs.length) % state.tabs.length];
    activateTab(next.id);
    next.node.focus();
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    closeTab(state.tabs[index].id);
  } else if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    activateTab(state.tabs[index].id);
  }
}

function newTab({ focus = true } = {}) {
  if (state.tabs.length >= MAX_TABS) {
    setStatus(`That is ${MAX_TABS} tabs. Close one first.`);
    return null;
  }
  const tab = createTab();
  activateTab(tab.id);
  if (focus) focusAddressBar();
  return tab;
}

// ---- navigation ------------------------------------------------------------

async function load(tab, url, { mode = "push", replace = false } = {}) {
  if (!url) return;
  // One document, one token: the worker mints it for this target, and the frame
  // is only ever given a URL this tab holds the permission for.
  const bound = await bindOrigin(url);
  if (!bound.ok) {
    setStatus(`This shell cannot open ${hostOf(url)}: ${bound.reason}`, 8000);
    tab.error = "address";
    updateTabNode(tab);
    return;
  }
  tab.token = bound.token;
  tab.loading = true;
  tab.error = null;
  if (mode === "push") {
    if (replace) tab.stack[tab.index] = { url, title: tab.title };
    else pushStack(tab, url);
  }
  tab.url = url;
  tab.title = hostOf(url);
  syncPane(tab);
  updateTabNode(tab);
  syncChrome(tab);
  armWatchdog(tab);
  tab.frame.src = proxyUrl(tab.token, url);
  saveState();
}

// A worker whose thread has stopped cannot answer, and nothing in the page can
// make it start again. So a navigation that produces no page in WATCHDOG_MS
// unregisters the worker and reloads the tab - once, with a line that says what
// happened and that it is a known defect. A second time it says so and stops:
// a tab that reloads its way around a bug is worse than one that reports it.
const WATCHDOG_MS = 20_000;
const WATCHDOG_KEY = "wayfarer-watchdog";

function armWatchdog(tab) {
  clearTimeout(tab.watchdog);
  tab.watchdog = setTimeout(() => {
    const runs = Number(sessionStorage.getItem(WATCHDOG_KEY) ?? "0");
    sessionStorage.setItem(WATCHDOG_KEY, String(runs + 1));
    if (runs >= 1) {
      setStatus("The proxy worker stopped responding again. Reload the page to try once more - this is a known defect.", 60_000);
      return;
    }
    setStatus("The proxy worker stopped responding, so this tab is reloading once. This is a known defect, not your connection.", 60_000);
    const done = () => location.reload();
    navigator.serviceWorker.getRegistration().then((registration) => registration && registration.unregister()).then(done, done);
  }, WATCHDOG_MS);
}

function navigateFromAddress(raw) {
  const tab = activeTab();
  if (!tab) return;
  const parsed = normalizeAddress(raw);
  if (parsed.error) {
    setStatus(parsed.error, 6000);
    focusAddressBar();
    return;
  }
  load(tab, parsed.url, { mode: "push" });
}

function onFrameLoad(tab) {
  if (!tab.titleEl) return;
  let loc;
  let doc;
  try {
    loc = tab.frame.contentWindow.location;
    doc = tab.frame.contentDocument;
  } catch {
    tab.loading = false;
    updateTabNode(tab);
    return;
  }
  if (!loc.pathname.startsWith(PREFIX)) return;

  const target = targetOf(loc.pathname, loc.search, tab.url);
  clearTimeout(tab.watchdog);
  tab.loading = false;
  if (!target) {
    tab.error = "address";
    updateTabNode(tab);
    return;
  }
  const failing = doc?.documentElement?.dataset?.wayfarerError ?? null;
  const title = (doc?.title || "").trim() || hostOf(target);

  if (tab.url !== target) {
    tab.url = target;
    pushStack(tab, target, title);
  } else if (tab.stack[tab.index]) {
    tab.stack[tab.index].title = title;
  }
  tab.title = title;
  tab.error = failing;
  pickIcon(tab, doc);
  updateTabNode(tab);
  if (tab.id === state.activeId) syncChrome(tab);
  if (failing) setStatus("This page did not load. Settings → This page has the reason.", 8000);
  else recordHistory(target, title);
  saveState();
}

function pickIcon(tab, doc) {
  let icon = null;
  try {
    const link = doc?.querySelector('link[rel~="icon"], link[rel="shortcut icon"]');
    const href = link?.getAttribute("href");
    if (href) {
      const absolute = new URL(href, tab.url);
      if (absolute.origin === originOf(tab.url) && tab.token) icon = proxyUrl(tab.token, absolute.toString());
    }
  } catch {}
  if (!icon && tab.url && tab.token) icon = proxyUrl(tab.token, `${originOf(tab.url)}/favicon.ico`);
  tab.icon = icon;
  tab.iconEl.onload = () => tab.node.classList.add("has-icon");
  tab.iconEl.onerror = () => {
    tab.icon = null;
    tab.node.classList.remove("has-icon");
  };
}

function reloadTab(tab, { hard = false } = {}) {
  if (!tab.url) return;
  if (hard) {
    navigator.serviceWorker?.controller?.postMessage({ type: "reconnect" });
    setStatus("Reopening the relay session and reloading…");
  }
  tab.loading = true;
  updateTabNode(tab);
  syncChrome(tab);
  try {
    tab.frame.contentWindow.location.reload();
  } catch {
    tab.frame.src = proxyUrl(tab.token, tab.url);
  }
}

function goBack(tab) {
  if (tab.index <= 0) return;
  tab.index -= 1;
  load(tab, tab.stack[tab.index].url, { mode: "none" });
}

function goForward(tab) {
  if (tab.index >= tab.stack.length - 1) return;
  tab.index += 1;
  load(tab, tab.stack[tab.index].url, { mode: "none" });
}

function recordHistory(url, title) {
  if (!url) return;
  state.history = state.history.filter((entry) => entry.url !== url);
  state.history.unshift({ url, title: title || hostOf(url), ts: Date.now() });
  state.history = state.history.slice(0, MAX_HISTORY);
}

function isBookmarked(url) {
  return Boolean(url) && state.bookmarks.some((entry) => entry.url === url);
}

function toggleBookmark() {
  const tab = activeTab();
  if (!tab?.url) return;
  if (isBookmarked(tab.url)) {
    state.bookmarks = state.bookmarks.filter((entry) => entry.url !== tab.url);
    setStatus("Bookmark removed.");
  } else {
    state.bookmarks.unshift({ url: tab.url, title: tab.title || hostOf(tab.url), ts: Date.now() });
    state.bookmarks = state.bookmarks.slice(0, 200);
    setStatus("Bookmarked.");
  }
  syncChrome(tab);
  saveState();
}

// ---- chrome ----------------------------------------------------------------

function syncChrome(tab) {
  const url = tab?.url ?? "";
  if (document.activeElement !== el.url) el.url.value = url;

  el.security.dataset.secure = !url ? "none" : url.startsWith("https:") ? "true" : "false";
  el.security.title = !url
    ? ""
    : url.startsWith("https:")
      ? "https — TLS 1.3 inside the service worker, ciphertext through the relay"
      : "http — plaintext through the relay";

  const holder = el.favicon.parentElement;
  // The glyph stays until the image actually decodes, so a 404 favicon shows a
  // globe rather than an empty square.
  if (tab?.icon && el.favicon.getAttribute("src") !== tab.icon) {
    holder.classList.remove("has-icon");
    el.favicon.src = tab.icon;
  } else if (!tab?.icon) {
    el.favicon.removeAttribute("src");
    holder.classList.remove("has-icon");
  }

  el.back.disabled = !tab || tab.index <= 0;
  el.forward.disabled = !tab || tab.index >= tab.stack.length - 1;
  el.reload.hidden = Boolean(tab?.loading);
  el.stop.hidden = !tab?.loading;
  el.progress.hidden = !tab?.loading;
  el.bookmark.setAttribute("aria-pressed", isBookmarked(url) ? "true" : "false");
  el.bookmark.disabled = !url;
  el.star.setAttribute("fill", isBookmarked(url) ? "currentColor" : "none");
  el.bookmark.style.color = isBookmarked(url) ? "var(--accent)" : "";
}

function focusAddressBar(select = true) {
  el.url.focus();
  if (select) el.url.select();
}

// ---- new tab ---------------------------------------------------------------

function renderNewTab(tab) {
  const pane = tab.newtab;
  const grid = pane.querySelector(".origin-grid");
  grid.replaceChildren(
    ...origins.map((entry) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "origin-card";
      const name = document.createElement("span");
      name.className = "origin-name";
      name.textContent = entry.name;
      const url = document.createElement("span");
      url.className = "origin-url";
      url.textContent = hostOf(entry.url);
      const note = document.createElement("span");
      note.className = "origin-note";
      note.textContent = entry.note;
      const kind = document.createElement("span");
      kind.className = "origin-kind";
      kind.textContent = entry.kind;
      button.append(name, url, note, kind);
      button.addEventListener("click", () => load(tab, entry.url, { mode: "push" }));
      return button;
    }),
  );

  const section = pane.querySelector(".recent-section");
  const list = pane.querySelector(".recent-list");
  const recent = state.history.slice(0, 6);
  section.hidden = recent.length === 0;
  list.replaceChildren(
    ...recent.map((entry) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "recent-item";
      const title = document.createElement("span");
      title.className = "recent-title";
      title.textContent = entry.title || entry.url;
      const host = document.createElement("span");
      host.className = "recent-host";
      host.textContent = `${hostOf(entry.url)} · ${timeAgo(entry.ts)}`;
      button.append(title, host);
      button.addEventListener("click", () => load(tab, entry.url, { mode: "push" }));
      li.append(button);
      return li;
    }),
  );
}

function refreshNewTabs() {
  for (const tab of state.tabs) if (!tab.url) renderNewTab(tab);
}

// ---- settings --------------------------------------------------------------

function applyTheme(theme) {
  state.settings.theme = theme;
  if (theme === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = theme;
  for (const button of document.querySelectorAll(".segmented button")) {
    button.setAttribute("aria-checked", button.dataset.theme === theme ? "true" : "false");
  }
}

function openSettings() {
  el.settings.hidden = false;
  el.settingsToggle.setAttribute("aria-expanded", "true");
  el.relayInput.value = state.settings.relay || "";
  el.relayInput.placeholder = DEFAULT_RELAY;
  el.relayReset.textContent = RELAY_URL ? "Use this deployment's relay" : "Use this Worker's relay";
  const defaultLine = document.getElementById("relay-default");
  if (defaultLine) defaultLine.textContent = RELAY_URL || "this Worker's own /wtp route";
  renderDiagnostics();
  el.settingsClose.focus();
}

function closeSettings({ restoreFocus = true } = {}) {
  if (el.settings.hidden) return;
  el.settings.hidden = true;
  el.settingsToggle.setAttribute("aria-expanded", "false");
  if (restoreFocus) el.settingsToggle.focus();
}

function setRelayStatus(text, kind) {
  el.relayStatus.textContent = text;
  el.relayStatus.dataset.state = kind ?? "";
}

function saveRelay(raw) {
  const text = String(raw ?? "").trim();
  if (text === "") {
    state.settings.relay = "";
    postToWorker({ type: "config", relay: "" });
    setRelayStatus(`Using ${RELAY_URL ? "this deployment's relay" : "this Worker's relay"}: ${DEFAULT_RELAY}`, "ok");
    saveState();
    return;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    setRelayStatus("That is not a URL. A relay is ws://host/path or wss://host/path.", "bad");
    return;
  }
  if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)) {
    setRelayStatus("A relay endpoint is ws:// or wss:// (http and https are accepted too).", "bad");
    return;
  }
  state.settings.relay = url.toString();
  postToWorker({ type: "config", relay: state.settings.relay });
  setRelayStatus("Saved. The next page opens a session to this relay.", "ok");
  saveState();
}

function statsFor(tab) {
  if (!tab) return null;
  if (tab.stats) return tab.stats;
  for (const entry of recentStats.values()) {
    if (tab.url && entry.target && entry.target.startsWith(tab.url.split("#")[0])) return entry;
  }
  return null;
}

function renderDiagnostics() {
  const tab = activeTab();
  const stats = statsFor(tab);
  diag.address.textContent = tab?.url || "—";
  diag.carrier.textContent = "WebSocket";
  diag.protocol.textContent = "WTP 1";
  diag.status.textContent = !tab?.url
    ? "No page in this tab"
    : tab.loading
      ? "loading"
      : tab.error
        ? `failed (${tab.error})`
        : stats?.status
          ? `${stats.status}`
          : "loaded";
  diag.bytes.textContent = stats ? `${bytesText(stats.bytesOut)} up / ${bytesText(stats.bytesIn)} down` : "—";
  diag.connect.textContent = stats?.connectMs != null ? `${stats.connectMs} ms` : "—";
  diag.first.textContent = stats?.firstByteMs != null ? `${stats.firstByteMs} ms` : "—";
  diag.total.textContent = stats?.totalMs != null ? `${stats.totalMs} ms` : "—";
  diag.rewrite.textContent = stats?.rewrite ?? "—";
  el.buildLine.textContent = `build ${swStatus.build} · relay ${swStatus.relay} · ${
    swStatus.arrived ? "session open" : "no session yet"
  }`;
}

function diagnosticsText() {
  const tab = activeTab();
  return JSON.stringify(
    {
      build: swStatus.build,
      relay: swStatus.relay,
      defaultRelay: DEFAULT_RELAY,
      carrier: "websocket",
      protocol: "WTP 1",
      sessionOpen: swStatus.arrived,
      page: tab ? { url: tab.url, title: tab.title, error: tab.error } : null,
      stats: statsFor(tab),
    },
    null,
    2,
  );
}

async function checkRelay() {
  setRelayStatus("Checking the relay…");
  const relay = swStatus.relay || DEFAULT_RELAY;
  let info = null;
  try {
    const target = new URL(relay);
    target.protocol = target.protocol === "wss:" ? "https:" : target.protocol === "ws:" ? "http:" : target.protocol;
    target.pathname = "/api/info";
    target.search = "";
    const response = await fetch(target, { signal: AbortSignal.timeout(6000) });
    if (response.ok) info = await response.json();
  } catch {}
  if (info) {
    setRelayStatus(
      `Reachable · ${info.name} · WTP ${info.protocol} · ${(info.carriers ?? []).join(", ") || "ws"} · ports ${
        (info.policy?.ports ?? []).join(",") || "?"
      }${info.policy?.hostListPinned ? " · host list pinned" : ""}`,
      "ok",
    );
  } else if (swStatus.arrived) {
    setRelayStatus("Session open. This relay does not answer /api/info.", "ok");
  } else {
    setRelayStatus("No answer yet. It opens on the first page; a relay without /api/info still works.", "");
  }
  renderDiagnostics();
}

// ---- service worker --------------------------------------------------------

function postToWorker(message) {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return false;
  worker.postMessage(message);
  return true;
}

async function startWorker() {
  if (!("serviceWorker" in navigator)) {
    el.supportBanner.hidden = false;
    return false;
  }
  try {
    // Which document may mint: the worker refuses every client but this one, and
    // its path is how the worker knows. A proxied page can create `/sw` and
    // `/swx` clients; it is not this one.
    const script = new URL("/sw.js", location.href);
    script.searchParams.set("shell", location.pathname);
    // The ABI breadcrumbs are a debug instrument, so they are asked for in this
    // page's own URL and carried into the registration; a visitor never has one.
    if (new URL(location.href).searchParams.get("crumbs") === "1") {
      script.searchParams.set("crumbs", "1");
    }
    await navigator.serviceWorker.register(script, { scope: "/", updateViaCache: "none" });
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        navigator.serviceWorker.addEventListener(
          "controllerchange",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    await navigator.serviceWorker.ready;
    // Measurement only: the worker posts a breadcrumb ring every second, and a
    // worker that has stopped posting is a worker whose thread is blocked. The
    // last entry with no `exit` beside it is the call that never returned.
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data && event.data.type === "crumbs") window.__crumbs = event.data;
    });
    postToWorker({ type: "config", relay: state.settings.relay });
    postToWorker({ type: "status" });
    return true;
  } catch (error) {
    el.supportBanner.hidden = false;
    setStatus(`The service worker did not start: ${error.message}`, 12000);
    return false;
  }
}

navigator.serviceWorker?.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "stats") {
    const entry = data.entry;
    if (!entry) return;
    recentStats.set(entry.target, entry);
    recentStats.set(entry.id, entry);
    if (recentStats.size > 120) {
      const first = recentStats.keys().next().value;
      recentStats.delete(first);
    }
    for (const tab of state.tabs) {
      if (tab.url && entry.target && entry.target.startsWith(tab.url.split("#")[0])) tab.stats = entry;
    }
    if (activeTab()) renderDiagnostics();
  } else if (data.type === "status") {
    swStatus = {
      build: data.build ?? "—",
      relay: data.relay ?? DEFAULT_RELAY,
      defaultRelay: data.defaultRelay ?? DEFAULT_RELAY,
      arrived: Boolean(data.arrived),
      connected: Boolean(data.connected),
    };
    setRelayStatus(
      swStatus.arrived
        ? `Session open to ${swStatus.relay}`
        : swStatus.connected
          ? `Connecting to ${swStatus.relay}…`
          : `Ready. The relay ${swStatus.relay} opens on the first page.`,
      swStatus.arrived ? "ok" : "",
    );
    renderDiagnostics();
  }
});

// ---- wiring ----------------------------------------------------------------

el.omnibox.addEventListener("submit", (event) => {
  event.preventDefault();
  navigateFromAddress(el.url.value);
  el.url.blur();
});

el.url.addEventListener("focus", () => {
  const tab = activeTab();
  if (tab?.url) el.url.select();
});

el.url.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    el.url.value = activeTab()?.url ?? "";
    el.url.blur();
  }
});

el.back.addEventListener("click", () => {
  const tab = activeTab();
  if (tab) goBack(tab);
});
el.forward.addEventListener("click", () => {
  const tab = activeTab();
  if (tab) goForward(tab);
});
el.reload.addEventListener("click", () => {
  const tab = activeTab();
  if (tab) reloadTab(tab, { hard: false });
});
el.stop.addEventListener("click", () => {
  const tab = activeTab();
  if (!tab) return;
  try {
    tab.frame.contentWindow.stop();
  } catch {}
  tab.loading = false;
  updateTabNode(tab);
  syncChrome(tab);
});
el.newTab.addEventListener("click", () => newTab());
el.bookmark.addEventListener("click", toggleBookmark);
el.favicon.addEventListener("load", () => el.favicon.parentElement.classList.add("has-icon"));
el.favicon.addEventListener("error", () => el.favicon.parentElement.classList.remove("has-icon"));
el.settingsToggle.addEventListener("click", () => {
  if (el.settings.hidden) openSettings();
  else closeSettings();
});
el.settingsClose.addEventListener("click", () => closeSettings());

el.relayForm.addEventListener("submit", (event) => {
  event.preventDefault();
  saveRelay(el.relayInput.value);
});
el.relayReset.addEventListener("click", () => {
  el.relayInput.value = "";
  saveRelay("");
});

for (const button of document.querySelectorAll(".segmented button")) {
  button.addEventListener("click", () => {
    applyTheme(button.dataset.theme);
    saveState();
  });
}

document.getElementById("diag-refresh").addEventListener("click", checkRelay);
document.getElementById("diag-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(diagnosticsText());
    setStatus("Diagnostics copied.");
  } catch {
    setStatus("The clipboard is not available in this context.");
  }
});

function armButton(button, armedLabel, idleLabel, action) {
  button.addEventListener("click", () => {
    if (button.dataset.armed === "true") {
      button.dataset.armed = "";
      button.textContent = idleLabel;
      action();
      return;
    }
    button.dataset.armed = "true";
    button.textContent = armedLabel;
    setTimeout(() => {
      button.dataset.armed = "";
      button.textContent = idleLabel;
    }, 4000);
  });
}

armButton(document.getElementById("clear-history"), "Press again to clear", "Clear history", () => {
  state.history = [];
  saveState();
  refreshNewTabs();
  setStatus("History cleared.");
});

armButton(document.getElementById("clear-all"), "Press again to erase", "Clear everything", () => {
  openDb().then((db) => {
    if (db) {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = () => db.close();
    }
    state.tabs = [];
    state.history = [];
    state.bookmarks = [];
    state.settings = { relay: "", theme: "system" };
    location.reload();
  });
});

document.addEventListener("click", (event) => {
  if (event.target.closest("[data-open-settings]")) openSettings();
  if (event.target.closest(".clear-recent")) {
    state.history = [];
    saveState();
    refreshNewTabs();
    setStatus("History cleared.");
  }
});

document.addEventListener("keydown", (event) => {
  const mod = event.ctrlKey || event.metaKey;
  const key = event.key.toLowerCase();
  const tab = activeTab();

  if (event.key === "Escape" && !el.settings.hidden) {
    event.preventDefault();
    closeSettings();
    return;
  }
  if (event.altKey && event.key === "ArrowLeft") {
    event.preventDefault();
    if (tab) goBack(tab);
    return;
  }
  if (event.altKey && event.key === "ArrowRight") {
    event.preventDefault();
    if (tab) goForward(tab);
    return;
  }
  if (!mod) return;

  if (key === "t") {
    event.preventDefault();
    if (event.shiftKey) reopenClosedTab();
    else newTab();
  } else if (key === "w") {
    event.preventDefault();
    if (state.activeId) closeTab(state.activeId);
  } else if (key === "l") {
    event.preventDefault();
    focusAddressBar();
  } else if (key === "r") {
    event.preventDefault();
    if (tab) reloadTab(tab, { hard: event.shiftKey });
  } else if (key === "d") {
    event.preventDefault();
    toggleBookmark();
  } else if (event.key === ",") {
    event.preventDefault();
    if (el.settings.hidden) openSettings();
    else closeSettings();
  } else if (event.key === "Tab") {
    event.preventDefault();
    if (state.tabs.length < 2) return;
    const at = state.tabs.findIndex((t) => t.id === state.activeId);
    const delta = event.shiftKey ? -1 : 1;
    activateTab(state.tabs[(at + delta + state.tabs.length) % state.tabs.length].id);
  } else if (/^[1-9]$/.test(event.key)) {
    event.preventDefault();
    const index = event.key === "9" ? state.tabs.length - 1 : Number(event.key) - 1;
    if (state.tabs[index]) activateTab(state.tabs[index].id);
  }
});

window.addEventListener("beforeunload", () => saveState());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveState();
});

// A title can change after `load` on a single-page app; poll the active tab
// once a second rather than guessing from history events.
setInterval(() => {
  const tab = activeTab();
  if (!tab?.url || tab.loading) return;
  try {
    const doc = tab.frame.contentDocument;
    const title = (doc?.title || "").trim();
    if (title && title !== tab.title) {
      tab.title = title;
      if (tab.stack[tab.index]) tab.stack[tab.index].title = title;
      updateTabNode(tab);
      saveState();
    }
  } catch {}
}, 1000);

// ---- boot ------------------------------------------------------------------

async function boot() {
  applyTheme(state.settings.theme);

  try {
    const response = await fetch("/known-origins.json");
    if (response.ok) origins = (await response.json()).origins ?? [];
  } catch {}

  await loadState();
  if (state.tabs.length === 0) createTab();
  if (!state.activeId) state.activeId = state.tabs[0].id;

  for (const tab of state.tabs) updateTabNode(tab);
  activateTab(state.activeId);

  const worker = await startWorker();

  // Restore what the session remembered, now that the worker can answer.
  for (const tab of state.tabs) {
    if (tab.url && !tab.frame.src.includes(PREFIX)) {
      tab.loading = true;
      updateTabNode(tab);
      // A restored tab has no token: tokens live in the worker's memory and do
      // not survive either the reload or the worker being stopped. So a restored
      // tab asks again, which is the same call a navigation makes.
      const bound = await bindOrigin(tab.url);
      if (bound.ok) {
        tab.token = bound.token;
        tab.frame.src = proxyUrl(tab.token, tab.url);
      } else {
        tab.loading = false;
        tab.error = "address";
        updateTabNode(tab);
      }
    }
  }
  const current = activeTab();
  if (current) syncChrome(current);
  for (const tab of state.tabs) {
    if (!tab.url) renderNewTab(tab);
    syncPane(tab);
  }

  renderDiagnostics();
  checkRelay();
  if (!worker) el.url.placeholder = "A URL (the proxy needs a service worker)";
  document.documentElement.dataset.demoProxy = "ready";
}

boot();
